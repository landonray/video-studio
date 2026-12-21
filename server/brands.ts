// Saved, versioned brands. A brand is a row in `brands`; each approved look is
// a row in `brand_versions` (frame.md text, captions style, and a folder of logos, fonts and sample
// stills under VIDEO_STUDIO_DATA_DIR/brands/<slug>/v<N>/). Making or editing a brand is a job of kind
// "brand" that runs through the normal queue and approvals (engine.ts); approving its samples calls
// publishBrandVersion. Videos pin the exact version at submit and get its files in JOB_DIR/brand/.
// Private brands are owners' alone: for anyone else every function here
// treats one exactly like a brand that doesn't exist, and its brand jobs are private requests.

import { copyFile, mkdir, readdir, readFile, stat, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { and, asc, desc, eq, inArray, isNull, sql } from 'drizzle-orm';
import {
  ACTIVE_STATUSES,
  CUSTOM_BRAND,
  RESERVED_BRAND_SLUGS,
  type RequestStatus,
  type VideoKind,
  type WaitingFor,
} from '../shared/constants.js';
import {
  brands,
  brandVersions,
  deliverables,
  requests,
  users,
  type BrandCaptions,
  type BrandRow,
  type BrandSample,
  type BrandVersion,
  type User,
  type VideoRequest,
} from '../shared/schema.js';
import type {
  BrandChoice,
  BrandDetailDto,
  BrandJobDto,
  BrandSourceDto,
  BrandSummaryDto,
  BrandVersionDto,
  CreateBrandInput,
  EditBrandInput,
} from '../shared/types.js';
import { brandSlug, validateCreateBrandInput, validateEditBrandInput } from '../shared/validation.js';
import type { AuthedUser } from './auth.js';
import { isOwner } from './config.js';
import type { Db } from './db.js';
import { insideRoot, sampleLabel } from './jobs/files.js';
import { visibleTo } from './repo.js';
import { createWithUploads, InvalidInputError, type RequestServiceDeps } from './request-service.js';
import { HttpError } from './uploads.js';

/** Statuses where a brand job is still going (or stuck): only one per brand at a time. */
const OPEN_JOB_STATUSES: RequestStatus[] = ['queued', ...ACTIVE_STATUSES, 'needs_attention'];
const FONT_EXTS = new Set(['woff', 'woff2', 'ttf', 'otf']);
const IMAGE_EXTS = new Set(['png', 'jpg', 'jpeg', 'gif', 'webp', 'svg']);
/** The fonts every runner copy ships with (runner/fonts), usable by name in captions.json. */
export const RUNNER_FONTS = ['Inter-800.woff2'];

const ext = (f: string) => path.extname(f).slice(1).toLowerCase();
const person = (u: User | null | undefined) => (u ? { email: u.email, name: u.name } : null);

// ---------------------------------------------------------------- permissions

/** Every query that hands a brand to a viewer adds this: non-owners never see private brands. */
export function brandVisibleTo(owner: boolean) {
  return owner ? undefined : eq(brands.private, false);
}

/** Only brands no teammate made can be private (a teammate's brand is never hidden from them). */
export function canBePrivate(owners: Set<string>, creator: Pick<User, 'email'> | null | undefined): boolean {
  return !creator || isOwner(owners, creator.email);
}

/** Slugs of private brands, for leaving out videos made with them (only needed for non-owners). */
async function privateSlugs(db: Db): Promise<Set<string>> {
  const rows = await db.select({ slug: brands.slug }).from(brands).where(eq(brands.private, true));
  return new Set(rows.map((r) => r.slug));
}

/** Owners can edit or retire any brand; a creator only their own, and only while it isn't official. */
export function canEditBrand(owners: Set<string>, user: AuthedUser, b: Pick<BrandRow, 'official' | 'createdBy'>): boolean {
  if (isOwner(owners, user.email)) return true;
  return !b.official && b.createdBy === user.id;
}

/** Which kinds of video a version works for. Shorts burn captions, so they need a captions style. */
export function kindsFor(v: Pick<BrandVersion, 'captions'> | null): VideoKind[] {
  if (!v) return [];
  return v.captions ? ['explainer', 'narrated_slides', 'shorts'] : ['explainer', 'narrated_slides'];
}

// ---------------------------------------------------------------- reading

async function latestVersions(db: Db, brandIds: number[]): Promise<Map<number, BrandVersion>> {
  if (!brandIds.length) return new Map();
  const rows = await db
    .selectDistinctOn([brandVersions.brandId])
    .from(brandVersions)
    .where(inArray(brandVersions.brandId, brandIds))
    .orderBy(brandVersions.brandId, desc(brandVersions.version));
  return new Map(rows.map((v) => [v.brandId, v]));
}

/** The brand job that's currently open for each brand (newest first wins). */
async function openJobs(db: Db, brandIds: number[]): Promise<Map<number, VideoRequest>> {
  if (!brandIds.length) return new Map();
  const rows = await db
    .select()
    .from(requests)
    .where(and(eq(requests.kind, 'brand'), inArray(requests.brandId, brandIds), inArray(requests.status, OPEN_JOB_STATUSES)))
    .orderBy(desc(requests.createdAt));
  const out = new Map<number, VideoRequest>();
  for (const r of rows) if (r.brandId != null && !out.has(r.brandId)) out.set(r.brandId, r);
  return out;
}

/** Active brands this viewer may use that have an approved version: what the forms and the MCP tools offer. */
export async function brandChoices(db: Db, owner: boolean): Promise<BrandChoice[]> {
  const rows = await db
    .select()
    .from(brands)
    .where(and(isNull(brands.retiredAt), brandVisibleTo(owner)))
    .orderBy(desc(brands.official), asc(brands.name));
  const latest = await latestVersions(db, rows.map((b) => b.id));
  return rows
    .filter((b) => latest.has(b.id))
    .map((b) => ({ slug: b.slug, name: b.name, official: b.official, kinds: kindsFor(latest.get(b.id)!), ...(b.private ? { private: true as const } : {}) }));
}

/**
 * The version a new video pins, or null for `custom`. Throws InvalidInputError when the brand can't be
 * used for this kind (the same rule as the forms; validation normally catches it first).
 */
export async function pinBrand(db: Db, slug: string, kind: VideoKind, owner: boolean): Promise<{ brandId: number; brandVersionId: number } | null> {
  if (kind === 'explainer' && slug === CUSTOM_BRAND) return null;
  const [b] = await db.select().from(brands).where(and(eq(brands.slug, slug), isNull(brands.retiredAt), brandVisibleTo(owner)));
  const v = b ? (await latestVersions(db, [b.id])).get(b.id) : undefined;
  if (!b || !v || !kindsFor(v).includes(kind)) throw new InvalidInputError({ brand: "That brand isn't available. Pick another." });
  return { brandId: b.id, brandVersionId: v.id };
}

export function sampleUrl(slug: string, version: number, index: number): string {
  return `/api/brands/${encodeURIComponent(slug)}/versions/${version}/samples/${index}`;
}

async function listFiles(dataDir: string, dir: string | null): Promise<string[]> {
  if (!dir) return [];
  const out: string[] = [];
  for (const sub of ['logos', 'fonts']) {
    const names = await readdir(path.join(dataDir, dir, sub)).catch(() => [] as string[]);
    for (const n of names.sort()) out.push(`${sub}/${n}`);
  }
  return out;
}

function jobDto(r: VideoRequest | undefined): BrandJobDto | null {
  return r ? { requestId: r.id, status: r.status, activity: r.activity, waitingFor: r.waitingFor as WaitingFor | null } : null;
}

function summary(b: BrandRow, creator: User | null, v: BrandVersion | undefined, job: VideoRequest | undefined, owners: Set<string>, viewer: AuthedUser): BrandSummaryDto {
  return {
    // Only owners ever receive the field (its presence shows the Private badge).
    ...(isOwner(owners, viewer.email) ? { private: b.private } : {}),
    slug: b.slug,
    name: b.name,
    official: b.official,
    retired: !!b.retiredAt,
    createdBy: person(creator),
    currentVersion: v?.version ?? null,
    coverUrl: v && v.samples.length ? sampleUrl(b.slug, v.version, 0) : null,
    kinds: b.retiredAt ? [] : kindsFor(v ?? null),
    job: jobDto(job),
    canEdit: canEditBrand(owners, viewer, b),
    updatedAt: b.updatedAt.toISOString(),
  };
}

export async function listBrands(db: Db, viewer: AuthedUser, owners: Set<string>): Promise<BrandSummaryDto[]> {
  const rows = await db
    .select({ b: brands, u: users })
    .from(brands)
    .leftJoin(users, eq(users.id, brands.createdBy))
    .where(brandVisibleTo(isOwner(owners, viewer.email)))
    .orderBy(asc(brands.retiredAt), desc(brands.official), asc(brands.name));
  const ids = rows.map((r) => r.b.id);
  const [latest, jobs] = await Promise.all([latestVersions(db, ids), openJobs(db, ids)]);
  return rows.map(({ b, u }) => summary(b, u, latest.get(b.id), jobs.get(b.id), owners, viewer));
}

/** Any brand, private or not: only for the app's own bookkeeping, never for answering a viewer. */
export async function findBrand(db: Db, slug: string): Promise<BrandRow | null> {
  const [b] = await db.select().from(brands).where(eq(brands.slug, slug));
  return b ?? null;
}

/** The brand if this viewer may see it, else null (a private one looks exactly like a missing one). */
export async function findVisibleBrand(db: Db, slug: string, owner: boolean): Promise<BrandRow | null> {
  const [b] = await db.select().from(brands).where(and(eq(brands.slug, slug), brandVisibleTo(owner)));
  return b ?? null;
}

export async function brandDetail(db: Db, dataDir: string, slug: string, viewer: AuthedUser, owners: Set<string>): Promise<BrandDetailDto | null> {
  const owner = isOwner(owners, viewer.email);
  const [row] = await db
    .select({ b: brands, u: users })
    .from(brands)
    .leftJoin(users, eq(users.id, brands.createdBy))
    .where(and(eq(brands.slug, slug), brandVisibleTo(owner)));
  if (!row) return null;
  const { b, u } = row;
  const versions = await db
    .select({ v: brandVersions, u: users })
    .from(brandVersions)
    .leftJoin(users, eq(users.id, brandVersions.createdBy))
    .where(eq(brandVersions.brandId, b.id))
    .orderBy(desc(brandVersions.version));
  const jobs = await openJobs(db, [b.id]);
  const versionDtos: BrandVersionDto[] = [];
  for (const { v, u: by } of versions) {
    versionDtos.push({
      id: v.id,
      version: v.version,
      frameMd: v.frameMd,
      captions: v.captions ? { font: v.captions.font, text: v.captions.text, highlight: v.captions.highlight } : null,
      samples: v.samples.map((s, i) => ({ label: s.label, url: sampleUrl(b.slug, v.version, i) })),
      sourceNotes: v.sourceNotes,
      createdBy: person(by),
      requestId: v.requestId,
      createdAt: v.createdAt.toISOString(),
      files: await listFiles(dataDir, v.dir),
    });
  }
  return {
    ...summary(b, u, versions[0]?.v, jobs.get(b.id), owners, viewer),
    versions: versionDtos,
    canSetOfficial: owner,
    ...(owner ? { canSetPrivate: canBePrivate(owners, u) } : {}),
  };
}

/** The absolute path of one version's sample still, or null (also for a brand this viewer can't see). */
export async function samplePath(db: Db, dataDir: string, slug: string, version: number, index: number, owner: boolean): Promise<string | null> {
  const [row] = await db
    .select({ v: brandVersions })
    .from(brandVersions)
    .innerJoin(brands, eq(brands.id, brandVersions.brandId))
    .where(and(eq(brands.slug, slug), eq(brandVersions.version, version), brandVisibleTo(owner)));
  const s = row?.v.samples[index];
  if (!row?.v.dir || !s) return null;
  return insideRoot(path.join(dataDir, row.v.dir), s.file);
}

// ---------------------------------------------------------------- "start from a finished video"

async function hasFrame(r: Pick<VideoRequest, 'jobDir'>): Promise<boolean> {
  if (!r.jobDir) return false;
  return stat(path.join(r.jobDir, 'frame.md')).then((s) => s.isFile(), () => false);
}

/** Finished explainers / redesigned slide videos this viewer can see that left a frame.md behind. */
export async function brandSources(db: Db, viewer: AuthedUser, owners: Set<string>): Promise<BrandSourceDto[]> {
  const owner = isOwner(owners, viewer.email);
  const rows = await db
    .select()
    .from(requests)
    .where(and(inArray(requests.kind, ['explainer', 'narrated_slides']), eq(requests.status, 'approved'), visibleTo(owner)))
    .orderBy(desc(requests.createdAt))
    .limit(100);
  // A shared video made with a private brand would name that brand: leave it out for non-owners.
  const hidden = owner ? new Set<string>() : await privateSlugs(db);
  const out: BrandSourceDto[] = [];
  for (const r of rows) {
    if (!hidden.has(r.brand) && (await hasFrame(r))) out.push({ requestId: r.id, title: r.title, brand: r.brand, createdAt: r.createdAt.toISOString() });
  }
  return out;
}

// ---------------------------------------------------------------- creating and editing (both queue a brand job)

const str = (v: unknown): string | undefined => (typeof v === 'string' && v.trim() ? v.trim() : undefined);

async function uniqueSlug(db: Db, name: string): Promise<string> {
  const base = brandSlug(name);
  for (let n = 1; n < 100; n++) {
    const slug = n === 1 ? base : `${base}-${n}`;
    if (RESERVED_BRAND_SLUGS.includes(slug)) continue;
    if (!(await findBrand(db, slug))) return slug;
  }
  throw new HttpError(409, 'Choose a different name for the brand.');
}

export async function createBrand(deps: RequestServiceDeps, user: AuthedUser, body: unknown, createdVia: string | null = null): Promise<{ slug: string; requestId: string }> {
  const { db, owners } = deps;
  const b = (body ?? {}) as Partial<CreateBrandInput>;
  const input = {
    name: str(b.name),
    websiteUrl: str(b.websiteUrl),
    artDirection: str(b.artDirection),
    uploadIds: Array.isArray(b.uploadIds) ? b.uploadIds : [],
    sourceRequestId: str(b.sourceRequestId),
  };
  const owner = isOwner(owners, user.email);
  const errors = validateCreateBrandInput(input);
  if (!errors.name) {
    // A private brand's name doesn't count for non-owners: saying it's taken would reveal it.
    const [dup] = await db
      .select({ id: brands.id })
      .from(brands)
      .where(and(sql`lower(${brands.name}) = ${input.name!.toLowerCase()}`, isNull(brands.retiredAt), brandVisibleTo(owner)));
    if (dup) errors.name = 'A brand with that name already exists. Edit it instead, or pick another name.';
  }
  let source: VideoRequest | null = null;
  if (input.sourceRequestId) {
    const [r] = await db
      .select()
      .from(requests)
      .where(and(eq(requests.id, input.sourceRequestId), visibleTo(owner)));
    const hiddenBrand = r && !owner && (await privateSlugs(db)).has(r.brand);
    source = r && !hiddenBrand && r.kind !== 'brand' && r.kind !== 'shorts' && (await hasFrame(r)) ? r : null;
    if (!source) errors.sourceRequestId = "That video can't be used as a starting point (it has no finished look to copy). Pick another.";
  }
  if (Object.keys(errors).length) throw new InvalidInputError(errors);

  const slug = await uniqueSlug(db, input.name!);
  const [brand] = await db.insert(brands).values({ slug, name: input.name!, createdBy: user.id }).returning();
  try {
    const requestId = await createWithUploads(
      deps,
      user,
      'brand_asset',
      {},
      input.uploadIds,
      {
        kind: 'brand',
        title: `New brand: ${brand.name}`,
        brand: slug,
        brandId: brand.id,
        captureUrl: input.websiteUrl ?? null,
        artDirection: input.artDirection ?? null,
        sourceRequestId: source?.id ?? null,
      },
      createdVia,
      undefined,
      // New brands start shared; an owner makes one private on its page once it exists.
      { private: false },
    );
    return { slug, requestId };
  } catch (err) {
    // The uploads couldn't be claimed: no job, so no brand either.
    await db.delete(brands).where(eq(brands.id, brand.id));
    throw err;
  }
}

async function openJobFor(db: Db, brandId: number): Promise<VideoRequest | undefined> {
  return (await openJobs(db, [brandId])).get(brandId);
}

export async function editBrand(deps: RequestServiceDeps, user: AuthedUser, slug: string, body: unknown, createdVia: string | null = null): Promise<{ slug: string; requestId: string }> {
  const { db, owners } = deps;
  const brand = await findVisibleBrand(db, slug, isOwner(owners, user.email));
  if (!brand) throw new HttpError(404, 'This brand does not exist.');
  if (!canEditBrand(owners, user, brand)) {
    throw new HttpError(403, brand.official ? 'Only an owner can change an official brand.' : 'Only the person who made this brand (or an owner) can change it.');
  }
  if (brand.retiredAt) throw new HttpError(409, 'This brand is retired. Bring it back first.');
  if (await openJobFor(db, brand.id)) throw new HttpError(409, 'This brand is already being worked on. Finish or cancel that first.');
  const current = (await latestVersions(db, [brand.id])).get(brand.id);
  if (!current) throw new HttpError(409, "This brand has no finished version to edit yet.");
  const b = (body ?? {}) as Partial<EditBrandInput>;
  const input = { changes: str(b.changes), websiteUrl: str(b.websiteUrl), uploadIds: Array.isArray(b.uploadIds) ? b.uploadIds : [] };
  const requestId = await createWithUploads(
    deps,
    user,
    'brand_asset',
    validateEditBrandInput(input),
    input.uploadIds,
    {
      kind: 'brand',
      title: `Brand edit: ${brand.name}`,
      brand: brand.slug,
      brandId: brand.id,
      brandVersionId: current.id,
      message: input.changes!,
      captureUrl: input.websiteUrl ?? null,
    },
    createdVia,
    undefined,
    // A private brand's job is private too, so its request page, files and Slack posts stay hidden.
    { private: brand.private },
  );
  return { slug: brand.slug, requestId };
}

export async function setBrandOfficial(db: Db, owners: Set<string>, user: AuthedUser, slug: string, official: unknown): Promise<void> {
  const brand = await findVisibleBrand(db, slug, isOwner(owners, user.email));
  if (!brand) throw new HttpError(404, 'This brand does not exist.');
  if (!isOwner(owners, user.email)) throw new HttpError(403, 'Only an owner can make a brand official.');
  if (typeof official !== 'boolean') throw new HttpError(400, 'Say whether it should be official.');
  await db.update(brands).set({ official, updatedAt: new Date() }).where(eq(brands.id, brand.id));
}

/**
 * Private ↔ shared (owners only). Only brands no teammate made can be private. The brand's jobs follow
 * it, so a private brand's request pages, files and Slack posts are hidden like any private request.
 */
export async function setBrandPrivate(db: Db, owners: Set<string>, user: AuthedUser, slug: string, want: unknown): Promise<boolean> {
  const owner = isOwner(owners, user.email);
  const brand = await findVisibleBrand(db, slug, owner);
  if (!brand) throw new HttpError(404, 'This brand does not exist.');
  if (!owner) throw new HttpError(403, 'Only an owner can change who sees a brand.');
  if (typeof want !== 'boolean') throw new HttpError(400, 'Say whether it should be private.');
  if (want) {
    const [creator] = brand.createdBy != null ? await db.select().from(users).where(eq(users.id, brand.createdBy)) : [];
    if (!canBePrivate(owners, creator)) throw new HttpError(409, "A brand a teammate made stays shared, so it can't be private.");
  }
  await db.transaction(async (tx) => {
    await tx.update(brands).set({ private: want, updatedAt: new Date() }).where(eq(brands.id, brand.id));
    await tx.update(requests).set({ private: want }).where(and(eq(requests.kind, 'brand'), eq(requests.brandId, brand.id)));
  });
  return want;
}

export async function setBrandRetired(db: Db, owners: Set<string>, user: AuthedUser, slug: string, retired: unknown): Promise<void> {
  const brand = await findVisibleBrand(db, slug, isOwner(owners, user.email));
  if (!brand) throw new HttpError(404, 'This brand does not exist.');
  if (!canEditBrand(owners, user, brand)) {
    throw new HttpError(403, brand.official ? 'Only an owner can retire an official brand.' : 'Only the person who made this brand (or an owner) can retire it.');
  }
  if (typeof retired !== 'boolean') throw new HttpError(400, 'Say whether it should be retired.');
  await db.update(brands).set({ retiredAt: retired ? new Date() : null, updatedAt: new Date() }).where(eq(brands.id, brand.id));
}

/** Brand jobs are acted on (approve, changes, retry, cancel) only by people who may edit that brand. */
export async function assertCanActOnBrandJob(db: Db, owners: Set<string>, user: AuthedUser, r: VideoRequest): Promise<void> {
  const [brand] = r.brandId != null ? await db.select().from(brands).where(eq(brands.id, r.brandId)) : [];
  if (!brand || !canEditBrand(owners, user, brand)) {
    throw new HttpError(403, brand?.official ? 'Only an owner can approve changes to an official brand.' : 'Only the person who made this brand (or an owner) can approve its samples.');
  }
}

// ---------------------------------------------------------------- files into job folders

/** JOB_DIR/brand/ for a version: frame.md, captions.json (if it has a style), logos/, fonts/. */
export async function writeBrandFolder(db: Db, dataDir: string, brandVersionId: number, dest: string): Promise<BrandVersion | null> {
  const [v] = await db.select().from(brandVersions).where(eq(brandVersions.id, brandVersionId));
  if (!v) return null;
  await mkdir(dest, { recursive: true });
  await writeFile(path.join(dest, 'frame.md'), v.frameMd, 'utf8');
  if (v.captions) await writeFile(path.join(dest, 'captions.json'), `${JSON.stringify(v.captions, null, 2)}\n`, 'utf8');
  if (v.dir) {
    for (const sub of ['logos', 'fonts']) {
      const from = path.join(dataDir, v.dir, sub);
      const names = await readdir(from).catch(() => [] as string[]);
      if (!names.length) continue;
      await mkdir(path.join(dest, sub), { recursive: true });
      for (const n of names) await copyFile(path.join(from, n), path.join(dest, sub, n));
    }
  }
  return v;
}

/** The version a video job uses: the one pinned at submit, else (old requests) the brand's current one. */
export async function versionForJob(db: Db, r: Pick<VideoRequest, 'brand' | 'brandVersionId'>): Promise<number | null> {
  if (r.brandVersionId) return r.brandVersionId;
  if (r.brand === CUSTOM_BRAND) return null;
  const b = await findBrand(db, r.brand);
  return b ? ((await latestVersions(db, [b.id])).get(b.id)?.id ?? null) : null;
}

/** A finished video's frame.md, for "start from a finished video". */
export async function sourceFrame(db: Db, sourceRequestId: string | null): Promise<string | null> {
  if (!sourceRequestId) return null;
  const [r] = await db.select().from(requests).where(eq(requests.id, sourceRequestId));
  if (!r?.jobDir) return null;
  return readFile(path.join(r.jobDir, 'frame.md'), 'utf8').catch(() => null);
}

// ---------------------------------------------------------------- publishing a version

export class BrandFilesError extends Error {}

/** Reads and checks what a brand job left in JOB_DIR/brand/ before anything is claimed. */
export async function readBrandOutput(jobDir: string): Promise<{ frameMd: string; captions: BrandCaptions | null; notes: string | null }> {
  const dir = path.join(jobDir, 'brand');
  const frameMd = await readFile(path.join(dir, 'frame.md'), 'utf8').catch(() => '');
  if (!frameMd.trim()) throw new BrandFilesError("The brand's frame.md is missing, so there's nothing to save yet. Ask for changes, or retry the job.");
  let captions: BrandCaptions | null = null;
  const capText = await readFile(path.join(dir, 'captions.json'), 'utf8').catch(() => null);
  if (capText) {
    let raw: Record<string, unknown>;
    try {
      raw = JSON.parse(capText);
    } catch {
      throw new BrandFilesError("The brand's captions style (captions.json) isn't valid. Ask for changes.");
    }
    const hex = (v: unknown) => typeof v === 'string' && /^#[0-9a-fA-F]{6}$/.test(v);
    const font = typeof raw.font === 'string' ? path.basename(raw.font) : '';
    const fontOk = RUNNER_FONTS.includes(font) || (await stat(path.join(dir, 'fonts', font)).then((s) => s.isFile(), () => false));
    if (!font || !fontOk || !hex(raw.text) || !hex(raw.highlight)) {
      throw new BrandFilesError("The brand's captions style needs a font file (in brand/fonts/) and text and highlight colours like #1A7CFF. Ask for changes.");
    }
    const fixes = raw.fixes && typeof raw.fixes === 'object' && !Array.isArray(raw.fixes)
      ? Object.fromEntries(Object.entries(raw.fixes as Record<string, unknown>).filter(([, v]) => typeof v === 'string')) as Record<string, string>
      : {};
    captions = { font, text: raw.text as string, highlight: raw.highlight as string, fixes };
  }
  const notes = await readFile(path.join(dir, 'NOTES.md'), 'utf8').catch(() => null);
  return { frameMd, captions, notes: notes?.trim() ? notes.trim().slice(0, 20_000) : null };
}

/**
 * Approving a brand job's samples: copies JOB_DIR/brand/ (logos, fonts) and the approved sample stills
 * into VIDEO_STUDIO_DATA_DIR/brands/<slug>/v<N>/ and writes the new version. Returns its number.
 */
export async function publishBrandVersion(db: Db, dataDir: string, r: VideoRequest, jobVersion: number, approvedBy: number): Promise<number> {
  if (!r.jobDir || r.brandId == null) throw new BrandFilesError('This brand job has no folder or brand.');
  const out = await readBrandOutput(r.jobDir);
  const [brand] = await db.select().from(brands).where(eq(brands.id, r.brandId));
  if (!brand) throw new BrandFilesError('The brand for this job no longer exists.');
  const [{ next }] = await db
    .select({ next: sql<number>`coalesce(max(${brandVersions.version}), 0)::int + 1` })
    .from(brandVersions)
    .where(eq(brandVersions.brandId, brand.id));
  const rel = path.join('brands', brand.slug, `v${next}`);
  const abs = path.join(dataDir, rel);
  await mkdir(path.join(abs, 'samples'), { recursive: true });

  for (const [sub, allowed] of [['logos', IMAGE_EXTS], ['fonts', FONT_EXTS]] as const) {
    const from = path.join(r.jobDir, 'brand', sub);
    const names = (await readdir(from).catch(() => [] as string[])).filter((n) => allowed.has(ext(n)) && !n.startsWith('.'));
    if (!names.length) continue;
    await mkdir(path.join(abs, sub), { recursive: true });
    for (const n of names) await copyFile(path.join(from, n), path.join(abs, sub, n));
  }

  // The samples the reviewer approved are the ones the app already copied for review.
  const shots = await db
    .select()
    .from(deliverables)
    .where(and(eq(deliverables.requestId, r.id), eq(deliverables.version, jobVersion)))
    .orderBy(asc(deliverables.id));
  const samples: BrandSample[] = [];
  for (const [i, d] of shots.entries()) {
    const name = `${String(i + 1).padStart(2, '0')}${path.extname(d.path).toLowerCase()}`;
    await copyFile(path.join(dataDir, d.path), path.join(abs, 'samples', name));
    samples.push({ file: `samples/${name}`, label: d.label ?? sampleLabel(d.path) });
  }

  await db.insert(brandVersions).values({
    brandId: brand.id,
    version: next,
    frameMd: out.frameMd,
    captions: out.captions,
    dir: rel,
    samples,
    sourceNotes: out.notes,
    createdBy: approvedBy,
    requestId: r.id,
  });
  await db.update(brands).set({ updatedAt: new Date() }).where(eq(brands.id, brand.id));
  return next;
}

