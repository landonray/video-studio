// What happens when someone asks for a video, looks at one, or acts on one. Shared by the web
// routes (server/routes/*.ts) and the MCP server (server/mcp/), so both follow exactly the same
// validation, privacy and job-engine rules. Throws HttpError / InvalidInputError; the
// callers turn those into HTTP answers or tool errors.

import { mkdir, readFile, rename, rm, stat } from 'node:fs/promises';
import path from 'node:path';
import {
  DEFAULT_BRAND,
  DEFAULT_FRAMING,
  DEFAULT_SHORTS_GUIDANCE,
  DEFAULT_VOICE_ID,
  DEFAULT_VOICE_NAME,
  NEEDS_ACTION_STATUSES,
  type UploadPurpose,
} from '../shared/constants.js';
import { brands, brandVersions, type Asset, type User, type VideoRequest } from '../shared/schema.js';
import { eq } from 'drizzle-orm';
import type {
  ActionInput,
  AssetDto,
  CreateExplainerInput,
  CreateNarratedSlidesInput,
  CreateShortsInput,
  RequestDetail,
  RequestSummary,
} from '../shared/types.js';
import { readScript } from '../shared/narration.js';
import { validateExplainerInput, validateNarratedSlidesInput, validateShortsInput } from '../shared/validation.js';
import type { AuthedUser } from './auth.js';
import { isOwner } from './config.js';
import type { Db } from './db.js';
import { deckWorkDir, type DeckManifest } from './decks.js';
import { collapseRepeats } from './jobs/activity.js';
import type { JobEngine } from './jobs/engine.js';
import {
  createRequest,
  findVisibleRequest,
  getRequest,
  listRequests,
  newRequestId,
  queueOrder,
  setRequestPrivate,
  type NewRequestFields,
} from './repo.js';
import { buildReview } from './routes/review.js';
import { assertCanActOnBrandJob, brandChoices, pinBrand } from './brands.js';
import { HttpError, type ClaimedFile, type Uploads } from './uploads.js';
import type { ElevenLabs } from './elevenlabs.js';
import { lookUpVoice, UNKNOWN_VOICE } from './voices.js';

/** The form's answers didn't pass validation: one plain-English problem per field. */
export class InvalidInputError extends Error {
  constructor(public fields: Record<string, string>) {
    super(Object.values(fields).join(' '));
  }
}

export interface RequestServiceDeps {
  db: Db;
  uploads: Uploads;
  dataDir: string;
  owners: Set<string>;
  /** For checking voice ids against the account; unset or not connected = not checked. */
  elevenLabs?: ElevenLabs | null;
}

/**
 * Adds a voiceId error when the account doesn't have the chosen voice, and returns the name to
 * store: the account's own name for it, else what the caller sent.
 */
async function checkVoice(deps: RequestServiceDeps, voiceId: string | undefined, sentName: string | undefined, errors: Record<string, string>) {
  if (!voiceId || errors.voiceId) return sentName ?? null;
  const found = await lookUpVoice(deps.elevenLabs, voiceId);
  if (!found.ok) errors.voiceId = UNKNOWN_VOICE;
  return found.name ?? sentName ?? (voiceId === DEFAULT_VOICE_ID ? DEFAULT_VOICE_NAME : null);
}

const str = (v: unknown): string | undefined => (typeof v === 'string' && v.trim() ? v.trim() : undefined);

function person(u: User) {
  return { email: u.email, name: u.name };
}

function assetUrl(id: number): string {
  return `/api/files/assets/${id}`;
}

/**
 * The private flag goes only to owners, and only on owners' own requests (the only ones that can be
 * private). Teammates never receive the field at all.
 */
function privacyField(r: VideoRequest, requester: User, owners: Set<string>, viewerIsOwner: boolean): { private?: boolean } {
  // A brand job's privacy is its brand's (switched on the brand page), so it has no switch of its own.
  if (r.kind === 'brand') return {};
  return viewerIsOwner && isOwner(owners, requester.email) ? { private: r.private } : {};
}

function summarize(r: VideoRequest, requester: User, queue: string[], thumbAssetId: number | null): RequestSummary {
  const pos = queue.indexOf(r.id);
  // A real video thumbnail (made when a version is delivered) wins over the first uploaded image.
  const thumbnailUrl = r.thumbnailPath
    ? `/api/files/requests/${r.id}/thumbnail?v=${encodeURIComponent(path.basename(r.thumbnailPath))}`
    : thumbAssetId
      ? assetUrl(thumbAssetId)
      : null;
  return {
    id: r.id,
    kind: r.kind,
    title: r.title,
    status: r.status,
    queuePosition: pos === -1 ? null : pos + 1,
    needsAction: NEEDS_ACTION_STATUSES.includes(r.status),
    requester: person(requester),
    createdVia: r.createdVia,
    thumbnailUrl,
    createdAt: r.createdAt.toISOString(),
    updatedAt: r.updatedAt.toISOString(),
    revision: r.revision ? { fromVersion: r.revision.fromVersion, summary: r.revision.summary, requestedAt: r.revision.requestedAt } : null,
  };
}

function assetDto(a: Asset): AssetDto {
  return {
    id: a.id,
    purpose: a.purpose,
    originalName: a.originalName,
    mimeType: a.mimeType,
    sizeBytes: a.sizeBytes,
    url: assetUrl(a.id),
  };
}

// ---------------------------------------------------------------- reading

export async function listSummaries(
  db: Db,
  viewer: AuthedUser,
  owners: Set<string>,
  opts: { mine?: boolean; needsAction?: boolean },
): Promise<RequestSummary[]> {
  const owner = isOwner(owners, viewer.email);
  const [rows, queue] = await Promise.all([
    listRequests(db, { requesterId: opts.mine ? viewer.id : undefined, needsAction: !!opts.needsAction, owner }),
    // Private jobs still take their turn, so a teammate's position may count one (accepted).
    queueOrder(db),
  ]);
  const items = rows.map((r) => ({
    ...summarize(r.request, r.requester, queue, r.thumbnailAssetId),
    ...privacyField(r.request, r.requester, owners, owner),
  }));
  // Requests needing a person are pinned to the top; otherwise newest first (already sorted).
  items.sort((a, b) => Number(b.needsAction) - Number(a.needsAction));
  return items;
}

/**
 * Everything the request page shows, or null when this viewer can't see it (private looks missing).
 */
export async function requestDetail(
  db: Db,
  id: string,
  viewerEmail: string,
  owners: Set<string>,
): Promise<RequestDetail | null> {
  const owner = isOwner(owners, viewerEmail);
  const bundle = await getRequest(db, id, owner);
  if (!bundle) return null;
  const { request: r, requester } = bundle;
  const queue = await queueOrder(db);
  const firstImage = bundle.assets.find((a) => a.purpose === 'explainer_asset' || a.purpose === 'slide_image');
  const slideImages = bundle.assets.filter((a) => a.purpose === 'slide_image');
  const [brand] = r.brandId != null ? await db.select({ name: brands.name }).from(brands).where(eq(brands.id, r.brandId)) : [];
  const [version] = r.brandVersionId != null ? await db.select({ version: brandVersions.version }).from(brandVersions).where(eq(brandVersions.id, r.brandVersionId)) : [];
  return {
    ...summarize(r, requester, queue, firstImage?.id ?? null),
    ...privacyField(r, requester, owners, owner),
    message: r.message,
    audience: r.audience,
    lengthSeconds: r.lengthSeconds,
    aspect: r.aspect,
    brand: r.brand,
    brandName: brand?.name ?? null,
    brandVersion: version?.version ?? null,
    sourceRequestId: r.sourceRequestId,
    voiceId: r.voiceId,
    voiceName: r.voiceName,
    captureUrl: r.captureUrl,
    script: r.script,
    scriptMode: r.scriptMode,
    artDirection: r.artDirection,
    skipStoryboard: r.skipStoryboard,
    guidance: r.guidance,
    framing: r.framing,
    look: r.look,
    captions: r.captions,
    music: r.music,
    // Slide images were stored in slide order, so the nth image is slide n.
    talkTrack: r.talkTrack ? r.talkTrack.map((t) => ({ ...t, imageUrl: slideImages[t.slide - 1] ? assetUrl(slideImages[t.slide - 1].id) : null })) : null,
    stage: r.stage,
    activity: r.activity,
    waitingFor: r.waitingFor,
    error: r.error,
    // Not while an approval is still wrapping up (the session isn't closed yet): it would be refused.
    canRequestChanges: r.status === 'approved' && r.kind !== 'brand' && r.sessionClosedAt !== null,
    assets: bundle.assets.map(assetDto),
    // Comments have their own thread on the page; everything else is the activity feed.
    comments: bundle.events
      .filter(({ event }) => event.type === 'comment')
      .map(({ event, actor }) => ({
        id: event.id,
        message: event.message,
        author: actor ? person(actor) : null,
        createdAt: event.createdAt.toISOString(),
      })),
    // Back-to-back repeats (the job's line and the app's milestone) show once, including old rows.
    events: collapseRepeats(
      bundle.events.filter(({ event }) => event.type !== 'comment').map(({ event, actor }) => ({ ...event, actor })),
    ).map((event) => ({
      id: event.id,
      type: event.type,
      message: event.message,
      actor: event.actor ? person(event.actor) : null,
      createdAt: event.createdAt.toISOString(),
    })),
    review: await buildReview(db, r),
  };
}

// ---------------------------------------------------------------- acting

const KNOWN_ACTIONS = ['approve_plan', 'change_plan', 'approve_clips', 'change_clips', 'approve_final', 'change_final', 'change_approved', 'answer', 'retry', 'cancel'];

/**
 * Approve, request changes, answer, retry or cancel: the same job-engine path the request page uses
 * (it claims the exact status.json once). A request this viewer can't see is "missing".
 */
export async function performAction(
  db: Db,
  engine: JobEngine | null,
  owners: Set<string>,
  user: AuthedUser,
  id: string,
  action: ActionInput,
  /** The MCP token's label or "MCP connector" when an agent acts for `user`; null on the web. */
  via: string | null = null,
): Promise<{ approvalId?: string }> {
  if (!engine) throw new HttpError(503, 'Jobs are not connected to Mission Control on this server.');
  if (!KNOWN_ACTIONS.includes(action?.type)) throw new HttpError(400, 'Unknown action.');
  const r = await findVisibleRequest(db, id, isOwner(owners, user.email));
  if (!r) throw new HttpError(404, 'This request does not exist.');
  // Brands have their own Edit: refused before the brand's edit-right check.
  if (r.kind === 'brand' && action.type === 'change_approved') return engine.act(id, user, action);
  // Approving a brand's samples makes a new version live: only people who may edit that brand.
  if (r.kind === 'brand') await assertCanActOnBrandJob(db, owners, user, r);
  return engine.act(id, user, action, via);
}

/**
 * Private ↔ shared. Owners only, and only for an owner's request. Anyone who can't see the request
 * gets what a missing one gives; a teammate who can see it is refused.
 */
export async function setVisibility(
  db: Db,
  owners: Set<string>,
  viewerEmail: string,
  id: string,
  want: unknown,
): Promise<boolean> {
  const owner = isOwner(owners, viewerEmail);
  const r = await findVisibleRequest(db, id, owner);
  if (!r) throw new HttpError(404, 'This request does not exist.');
  if (!owner) throw new HttpError(403, 'Only an owner can change who sees a request.');
  if (typeof want !== 'boolean') throw new HttpError(400, 'Say whether it should be private.');
  if (r.kind === 'brand') throw new HttpError(409, "A brand job is private exactly when its brand is. Change it on the brand's page.");
  if (!(await setRequestPrivate(db, r.id, want, owners))) throw new HttpError(409, "Only an owner's own requests can be private.");
  return want;
}

// ---------------------------------------------------------------- creating

interface ExtraFiles {
  moveIn: (id: string) => Promise<ClaimedFile[]>;
  moveBack: (files: ClaimedFile[]) => Promise<void>;
}

/**
 * Validates, claims the uploads and writes the request. Brand jobs pass `private`: a brand job is
 * private exactly when its brand is, whoever asked for it.
 */
export async function createWithUploads(
  deps: RequestServiceDeps,
  user: AuthedUser,
  purpose: UploadPurpose,
  errors: Record<string, string>,
  uploadIds: string[],
  fields: NewRequestFields,
  createdVia: string | null,
  /** Extra files to move in alongside the uploads (narrated slides: the slide images). */
  extra?: ExtraFiles,
  opts: { private?: boolean } = {},
): Promise<string> {
  if (Object.keys(errors).length) throw new InvalidInputError(errors);
  const { db, uploads, owners } = deps;
  const inspected = await uploads.inspect(uploadIds, user.email, purpose);
  const id = newRequestId();
  let moved: ClaimedFile[] = [];
  let extraMoved: ClaimedFile[] = [];
  try {
    moved = await uploads.moveIntoRequest(inspected, id);
    if (extra) extraMoved = await extra.moveIn(id);
    // An owner's request starts private; anyone else's is always shared.
    const makePrivate = opts.private ?? isOwner(owners, user.email);
    await createRequest(db, id, user, { ...fields, createdVia, private: makePrivate }, [...moved, ...extraMoved]);
  } catch (err) {
    if (extra) await extra.moveBack(extraMoved).catch(() => undefined);
    await uploads.restore(moved);
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') {
      throw new HttpError(409, 'One of the uploads was already used for another request. Please upload it again.');
    }
    throw err;
  }
  await uploads.finalize(moved);
  return id;
}

export async function createExplainer(deps: RequestServiceDeps, user: AuthedUser, body: unknown, createdVia: string | null = null): Promise<string> {
  const b = (body ?? {}) as Partial<CreateExplainerInput>;
  const uploadIds = Array.isArray(b.uploadIds) ? b.uploadIds : [];
  const script = str(b.script);
  const scriptMode = script ? b.scriptMode : undefined;
  // A script read word for word sets the length; the server works it out itself, never trusting the form's number.
  const reading = typeof script === 'string' && typeof scriptMode === 'string' ? readScript(script, scriptMode) : null;
  const input = {
    title: str(b.title),
    message: str(b.message),
    audience: str(b.audience),
    lengthSeconds: reading ? reading.seconds : Number(b.lengthSeconds),
    aspect: b.aspect,
    brand: b.brand,
    voiceId: str(b.voiceId),
    voiceName: str(b.voiceName),
    captureUrl: str(b.captureUrl),
    script,
    scriptMode,
    artDirection: typeof b.artDirection === 'string' ? str(b.artDirection) : undefined,
    skipStoryboard: b.skipStoryboard === true,
    uploadIds,
  };
  // A private brand isn't among a teammate's choices, so it fails exactly like an unknown one.
  const owner = isOwner(deps.owners, user.email);
  const choices = await brandChoices(deps.db, owner);
  const errors = validateExplainerInput(input, choices);
  const voiceName = await checkVoice(deps, input.voiceId, input.voiceName, errors);
  const pin = errors.brand ? null : await pinBrand(deps.db, input.brand!, 'explainer', owner);
  return createWithUploads(
    deps,
    user,
    'explainer_asset',
    errors,
    uploadIds,
    {
      kind: 'explainer',
      title: input.title!,
      message: input.message!,
      audience: input.audience ?? null,
      lengthSeconds: input.lengthSeconds,
      aspect: input.aspect!,
      brand: input.brand!,
      brandId: pin?.brandId ?? null,
      brandVersionId: pin?.brandVersionId ?? null,
      voiceId: input.voiceId!,
      voiceName,
      captureUrl: input.captureUrl ?? null,
      script: input.script ?? null,
      scriptMode: input.scriptMode ?? null,
      artDirection: input.artDirection ?? null,
      skipStoryboard: input.skipStoryboard,
    },
    createdVia,
  );
}

export async function createShorts(deps: RequestServiceDeps, user: AuthedUser, body: unknown, createdVia: string | null = null): Promise<string> {
  const b = (body ?? {}) as Partial<CreateShortsInput>;
  const uploadIds = Array.isArray(b.uploadIds) ? b.uploadIds : [];
  const input = { title: str(b.title), guidance: str(b.guidance), brand: b.brand, framing: b.framing ?? DEFAULT_FRAMING, uploadIds };
  const owner = isOwner(deps.owners, user.email);
  const errors = validateShortsInput(input, await brandChoices(deps.db, owner));
  const pin = errors.brand ? null : await pinBrand(deps.db, input.brand!, 'shorts', owner);
  return createWithUploads(
    deps,
    user,
    'shorts_source',
    errors,
    uploadIds,
    {
      kind: 'shorts',
      title: input.title!,
      brand: input.brand!,
      brandId: pin?.brandId ?? null,
      brandVersionId: pin?.brandVersionId ?? null,
      guidance: input.guidance ?? DEFAULT_SHORTS_GUIDANCE,
      framing: input.framing,
    },
    createdVia,
  );
}

/** The deck's slides, once it has been read (POST /api/decks/:id or the MCP file intake). */
export async function readDeckManifest(dataDir: string, uploadId: unknown): Promise<{ workDir: string; manifest: DeckManifest } | null> {
  if (typeof uploadId !== 'string' || !/^[a-f0-9]{16,64}$/.test(uploadId)) return null;
  const workDir = deckWorkDir(dataDir, uploadId);
  const manifest = await readFile(path.join(workDir, 'manifest.json'), 'utf8')
    .then((t) => JSON.parse(t) as DeckManifest)
    .catch(() => null);
  return manifest ? { workDir, manifest } : null;
}

export async function createNarratedSlides(deps: RequestServiceDeps, user: AuthedUser, body: unknown, createdVia: string | null = null): Promise<string> {
  const { dataDir } = deps;
  const b = (body ?? {}) as Partial<CreateNarratedSlidesInput>;
  const uploadIds = Array.isArray(b.uploadIds) ? b.uploadIds : [];
  const input = {
    title: str(b.title),
    look: b.look,
    voiceId: str(b.voiceId),
    voiceName: str(b.voiceName),
    aspect: b.aspect,
    captions: b.captions === true,
    music: b.music !== false,
    talkTrack: Array.isArray(b.talkTrack) ? b.talkTrack.map((t) => (typeof t === 'string' ? t.trim() : (t as unknown as string))) : [],
    brand: typeof b.brand === 'string' && b.brand.trim() ? b.brand.trim() : DEFAULT_BRAND,
    uploadIds,
  };
  // The deck must have been read so the talk track lines up with its slides.
  const deck = uploadIds.length === 1 ? await readDeckManifest(dataDir, uploadIds[0]) : null;
  const manifest = deck?.manifest ?? null;
  const workDir = deck?.workDir ?? null;
  const owner = isOwner(deps.owners, user.email);
  const errors = validateNarratedSlidesInput(input, manifest?.slides.length, await brandChoices(deps.db, owner));
  const voiceName = await checkVoice(deps, input.voiceId, input.voiceName, errors);
  const pin = errors.brand ? null : await pinBrand(deps.db, input.brand, 'narrated_slides', owner);
  if (!errors.uploads && !manifest) errors.uploads = "The deck hasn't been read yet. Wait for the slides to appear, or upload it again.";

  // The slide images move from uploads/.decks/<upload>/slides/ to uploads/<request>/slides/.
  const moveIn = async (id: string): Promise<ClaimedFile[]> => {
    const relDir = path.join('uploads', id, 'slides');
    await mkdir(path.join(dataDir, relDir), { recursive: true });
    const out: ClaimedFile[] = [];
    for (const s of manifest!.slides) {
      const relPath = path.join(relDir, s.file);
      await rename(path.join(workDir!, 'slides', s.file), path.join(dataDir, relPath));
      out.push({
        uploadId: `${uploadIds[0]}#${s.slide}`,
        originalName: `Slide ${s.slide}`,
        relPath,
        mimeType: 'image/png',
        sizeBytes: (await stat(path.join(dataDir, relPath))).size,
        purpose: 'slide_image',
      });
    }
    return out;
  };
  const moveBack = async (files: ClaimedFile[]) => {
    for (const f of files) await rename(path.join(dataDir, f.relPath), path.join(workDir!, 'slides', path.basename(f.relPath)));
  };

  const id = await createWithUploads(
    deps,
    user,
    'slides_deck',
    errors,
    uploadIds,
    {
      kind: 'narrated_slides',
      title: input.title!,
      brand: input.brand,
      brandId: pin?.brandId ?? null,
      brandVersionId: pin?.brandVersionId ?? null,
      look: input.look!,
      voiceId: input.voiceId!,
      voiceName,
      aspect: input.aspect!,
      captions: input.captions,
      music: input.music,
      talkTrack: input.talkTrack.map((text, i) => ({ slide: i + 1, text })),
    },
    createdVia,
    { moveIn, moveBack },
  );
  if (workDir) await rm(workDir, { recursive: true, force: true });
  return id;
}
