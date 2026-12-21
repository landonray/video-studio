// Brand tools for the MCP server agents list, read, make, edit and approve saved
// brands with exactly the Brands page's rules. Every tool calls the same functions as the web routes
// (server/brands.ts) and approvals go through performAction → engine.act, which checks the brand's
// edit right (assertCanActOnBrandJob). get_brand attaches the sample stills as images so a person in
// claude.ai can look at them before an agent approves anything.

import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { and, asc, eq } from 'drizzle-orm';
import { z } from 'zod';
import { MAX_ART_DIRECTION_CHARS, STATUS_LABELS, UPLOAD_RULES } from '../../shared/constants.js';
import { deliverables } from '../../shared/schema.js';
import type { ActionInput, BrandDetailDto, RequestDetail } from '../../shared/types.js';
import type { AuthedUser } from '../auth.js';
import {
  brandDetail,
  brandSources,
  createBrand,
  editBrand,
  listBrands,
  samplePath,
  setBrandOfficial,
  setBrandPrivate,
  setBrandRetired,
} from '../brands.js';
import { isOwner } from '../config.js';
import { insideRoot } from '../jobs/files.js';
import { performAction, requestDetail, type RequestServiceDeps } from '../request-service.js';
import { HttpError } from '../uploads.js';
import { guarded, guardedResult, ok, type GuardOptions, type ToolContent } from './common.js';
import { previewCacheDir, previewImage } from './previews.js';
import type { McpDeps } from './server.js';

export interface BrandToolsContext {
  deps: McpDeps;
  /** Who the call is from, and the same person named "<name> via <label>" for the activity feed. */
  user: AuthedUser;
  actor: AuthedUser;
  via: string;
  /** Ready "brand" files from add_file → staged upload ids (throws a readable error otherwise). */
  uploadIds: (fileIds: string[] | undefined) => string[];
}

/**
 * Brand errors name the tool's arguments, and a missing brand says so. A private brand (owners only)
 * is answered for anyone else exactly like a missing one, so the message reveals nothing.
 */
const BRAND_GUARD: GuardOptions = {
  keep404Message: true,
  rename: { websiteUrl: 'website_url', artDirection: 'art_direction', uploads: 'file_ids', sourceRequestId: 'source_video_id' },
};
const MAX_FRAME_CHARS = 30_000;
const MAX_NOTES_CHARS = 4_000;
const APPROVE_RULE =
  'Before calling approve_brand_samples, show the person the sample stills (get_brand attaches them as images; each also has a download_url) and get their explicit OK. Approving makes the look live for every new video.';

const brandId = z.string().min(1).max(80).describe('The brand id, e.g. "example", from list_brands or get_options brands.');
const cut = (t: string | null | undefined, n: number) => (t == null ? null : t.length > n ? `${t.slice(0, n)}\n\n[… cut here; the full text is on the brand page]` : t);

export function registerBrandTools(server: McpServer, ctx: BrandToolsContext): void {
  const { deps, user, actor, via } = ctx;
  const { db, config, engine } = deps;
  const owners = config.ownerEmails;
  const service: RequestServiceDeps = { db, uploads: deps.uploads, dataDir: config.dataDir, owners, elevenLabs: deps.elevenLabs };
  const abs = (u: string) => `${config.publicUrl}${u}`;

  const loadBrand = async (slug: string): Promise<BrandDetailDto> => {
    const b = await brandDetail(db, config.dataDir, slug, user, owners);
    if (!b) throw new HttpError(404, `There is no brand "${slug}". Call list_brands for the ids.`);
    return b;
  };

  /** The open brand job's request detail (status, question, the sample rounds), if there is one. */
  const loadJob = async (b: BrandDetailDto): Promise<RequestDetail | null> =>
    b.job ? requestDetail(db, b.job.requestId, user.email, owners) : null;

  /** The newest round of the job's sample stills, with the file each one is on disk. */
  const jobSamples = async (job: RequestDetail) => {
    if (!job.review.deliverables.length) return { round: null as number | null, items: [] as { label: string; url: string; abs: string | null }[] };
    const round = Math.max(...job.review.deliverables.map((d) => d.version));
    const rows = await db
      .select()
      .from(deliverables)
      .where(and(eq(deliverables.requestId, job.id), eq(deliverables.version, round)))
      .orderBy(asc(deliverables.id));
    const byId = new Map(rows.map((r) => [r.id, r]));
    return {
      round,
      items: job.review.deliverables
        .filter((d) => d.version === round)
        .map((d) => {
          const row = byId.get(d.id);
          return { label: d.label, url: abs(d.url), abs: row ? insideRoot(config.dataDir, row.path) : null };
        }),
    };
  };

  const nextFor = (b: BrandDetailDto, job: RequestDetail | null): string => {
    if (!job) {
      if (b.retired) return b.canEdit ? 'Retired: nobody can pick it. retire_brand with retired false brings it back.' : 'Retired: nobody can pick it.';
      if (b.currentVersion == null) return 'This brand has no approved version and no job open. Make a new one with create_brand.';
      return b.canEdit
        ? 'Live. Pass its id as `brand` to any create_* tool, or change it with edit_brand.'
        : 'Live. Pass its id as `brand` to any create_* tool. Only ' + (b.official ? 'an owner' : 'its creator or an owner') + ' can change it.';
    }
    switch (job.status) {
      case 'queued':
        return `The brand job is in the queue${job.queuePosition ? ` (position ${job.queuePosition})` : ''}. Check back later with get_brand.`;
      case 'planning':
      case 'building':
      case 'rendering':
        return 'The studio is making the sample stills. Check back in a few minutes with get_brand.';
      case 'waiting_for_approval':
        return job.waitingFor === 'question'
          ? 'The studio asked a question (job.question). Ask the person, then reply with answer_brand_question.'
          : 'Waiting on a person. Open job.page_url.';
      case 'ready_for_review':
        return b.canEdit
          ? `Sample stills are ready. ${APPROVE_RULE} Then call approve_brand_samples, or request_brand_changes with what should change.`
          : `Sample stills are ready, but only ${b.official ? 'an owner' : 'the brand\'s creator or an owner'} can approve them. Show them to the person and point them to job.page_url.`;
      case 'needs_attention':
        return 'The brand job is stuck (job.error). Call retry_brand_job once the cause is fixed, or cancel_brand_job.';
      default:
        return 'Check get_brand again.';
    }
  };

  /** One brand as an agent sees it, plus the stills to attach (the open round's, else the live version's). */
  const brandView = async (slug: string) => {
    const b = await loadBrand(slug);
    const job = await loadJob(b);
    const current = b.versions[0] ?? null;
    const pending = job ? await jobSamples(job) : null;
    let shown: { label: string; abs: string | null }[];
    let shownWhat: string;
    if (pending?.items.length) {
      shown = pending.items;
      shownWhat = `The attached images are the brand job's sample stills, round ${pending.round} (job.samples), in order.`;
    } else if (current?.samples.length) {
      shown = await Promise.all(
        current.samples.map(async (s, i) => ({ label: s.label, abs: await samplePath(db, config.dataDir, b.slug, current.version, i, isOwner(owners, user.email)) })),
      );
      shownWhat = `The attached images are the live version ${current.version}'s sample stills (versions[0].samples), in order.`;
    } else {
      shown = [];
      shownWhat = 'There are no sample stills to show yet.';
    }
    const view = {
      id: b.slug,
      name: b.name,
      official: b.official,
      retired: b.retired,
      ...(b.private !== undefined ? { private: b.private } : {}),
      created_by: b.createdBy,
      can_edit: b.canEdit,
      can_set_official: b.canSetOfficial,
      kinds: b.kinds,
      current_version: b.currentVersion,
      caption_style: current?.captions ?? null,
      page_url: `${config.publicUrl}/brands/${encodeURIComponent(b.slug)}`,
      next: nextFor(b, job),
      job: job
        ? {
            id: job.id,
            status: job.status,
            status_label: STATUS_LABELS[job.status],
            waiting_for: job.waitingFor,
            activity: job.activity,
            question: job.review.question,
            error: job.error,
            round: pending?.round ?? null,
            samples: (pending?.items ?? []).map((s) => ({ label: s.label, download_url: s.url })),
            created_via: job.createdVia,
            page_url: `${config.publicUrl}/requests/${job.id}`,
          }
        : null,
      frame_md: cut(current?.frameMd, MAX_FRAME_CHARS),
      versions: b.versions.map((v) => ({
        version: v.version,
        created_at: v.createdAt,
        created_by: v.createdBy,
        made_by_job: v.requestId,
        caption_style: v.captions,
        files: v.files,
        source_notes: cut(v.sourceNotes, MAX_NOTES_CHARS),
        samples: v.samples.map((s) => ({ label: s.label, download_url: abs(s.url) })),
      })),
      images: shownWhat,
      download_note: 'Download URLs need the same Cloudflare Access headers you use for this server.',
    };
    return { view, shown };
  };

  /** The view as JSON, then each still as an image with a caption line before it. */
  const brandAnswer = async (slug: string, withImages: boolean, extra: Record<string, unknown> = {}) => {
    const { view, shown } = await brandView(slug);
    const content: ToolContent[] = ok({ ...extra, ...view }).content;
    if (withImages) {
      const cache = previewCacheDir(config.dataDir);
      for (const [i, s] of shown.entries()) {
        const img = s.abs ? await previewImage(s.abs, cache) : null;
        content.push({ type: 'text', text: `Sample ${i + 1}: ${s.label}${img ? '' : ' (no preview; use its download_url)'}` });
        if (img) content.push({ type: 'image', data: img.data, mimeType: img.mimeType });
      }
    }
    return { content };
  };

  /** Acts on the brand's open job through the same path as the brand job's request page. */
  const actOnJob = async (slug: string, action: ActionInput) => {
    const b = await loadBrand(slug);
    if (!b.job) throw new HttpError(409, `No brand job is open for "${b.name}". Start one with edit_brand.`);
    await performAction(db, engine, owners, actor, b.job.requestId, action);
    return b.job.requestId;
  };

  // ------------------------------------------------------------ reading

  server.registerTool(
    'list_brands',
    {
      title: 'List brands',
      description:
        'Every saved brand (retired ones too): id, name, official, what kinds of video it works for, its live version, whether a brand job is open and what it waits for, and whether you may change it. ' +
        'Also lists source_videos: finished videos you can see whose look create_brand can start from.',
      annotations: { readOnlyHint: true },
    },
    () =>
      guarded(async () => {
        const [items, sources] = await Promise.all([listBrands(db, user, owners), brandSources(db, user, owners)]);
        return {
          brands: items.map((b) => ({
            id: b.slug,
            name: b.name,
            official: b.official,
            retired: b.retired,
            ...(b.private !== undefined ? { private: b.private } : {}),
            kinds: b.kinds,
            current_version: b.currentVersion,
            created_by: b.createdBy?.email ?? null,
            can_edit: b.canEdit,
            job: b.job ? { id: b.job.requestId, status: b.job.status, waiting_for: b.job.waitingFor, activity: b.job.activity } : null,
            cover_url: b.coverUrl ? abs(b.coverUrl) : null,
          })),
          source_videos: sources.map((s) => ({ id: s.requestId, title: s.title, brand: s.brand, created_at: s.createdAt })),
          note: 'get_brand shows one brand with its sample stills as images. Anyone can create_brand; only owners change official brands; a creator changes their own unofficial ones.',
        };
      }, BRAND_GUARD),
  );

  server.registerTool(
    'get_brand',
    {
      title: 'Get a brand',
      description:
        'One brand: live version, caption style, version history, its frame.md (the written look), any open brand job (status, question, sample stills under review) and what to do next. ' +
        'The sample stills come back as images (the open job\'s newest round, else the live version\'s). Show them to the person; never approve samples they haven\'t seen and OK\'d.',
      inputSchema: {
        brand_id: brandId,
        include_images: z.boolean().default(true).describe('Attach the sample stills as images (small JPEGs). False for just the JSON.'),
      },
      annotations: { readOnlyHint: true },
    },
    ({ brand_id, include_images }) => guardedResult(() => brandAnswer(brand_id, include_images), BRAND_GUARD),
  );

  // ------------------------------------------------------------ making and changing

  server.registerTool(
    'create_brand',
    {
      title: 'Make a new brand',
      description:
        'Starts a brand job that works out a new look and returns four sample stills (cover, data, quote, call to action). Give it at least one of: website_url (the studio reads the site), art_direction, ' +
        'file_ids (logos, reference images, fonts added with add_file kind "brand"), or source_video_id (a finished video from list_brands source_videos whose look to start from). ' +
        `Then poll get_brand until the samples are ready. ${APPROVE_RULE}`,
      inputSchema: {
        name: z.string().min(1).max(200).describe('The brand\'s name, e.g. "Acme Events". Its id is made from it.'),
        website_url: z.string().max(2000).optional().describe('A site whose look to use.'),
        art_direction: z.string().max(MAX_ART_DIRECTION_CHARS).optional().describe('Palette, type, mood, rules, in plain words.'),
        file_ids: z.array(z.string()).max(UPLOAD_RULES.brand_asset.maxFiles).optional().describe('Ready "brand" files from add_file.'),
        source_video_id: z.string().max(32).optional().describe('A finished video id from list_brands source_videos.'),
      },
    },
    (a) =>
      guardedResult(async () => {
        const { slug, requestId } = await createBrand(
          service,
          user,
          { name: a.name, websiteUrl: a.website_url, artDirection: a.art_direction, uploadIds: ctx.uploadIds(a.file_ids), sourceRequestId: a.source_video_id },
          via,
        );
        return brandAnswer(slug, false, { created: true, job_id: requestId });
      }, BRAND_GUARD),
  );

  server.registerTool(
    'edit_brand',
    {
      title: 'Change a brand',
      description:
        'Starts a brand job that changes an existing brand from its live version and returns new sample stills. Only an owner can change an official brand; a creator can change their own unofficial one (list_brands can_edit). ' +
        `One job per brand at a time. Videos already asked for keep the version they started with. ${APPROVE_RULE}`,
      inputSchema: {
        brand_id: brandId,
        changes: z.string().min(1).max(4000).describe('What should change, e.g. "use cobalt #1e2bfa for headlines, bigger logo on the cover".'),
        website_url: z.string().max(2000).optional(),
        file_ids: z.array(z.string()).max(UPLOAD_RULES.brand_asset.maxFiles).optional().describe('Ready "brand" files from add_file (new logos, fonts, references).'),
      },
    },
    (a) =>
      guardedResult(async () => {
        const { slug, requestId } = await editBrand(
          service,
          user,
          a.brand_id,
          { changes: a.changes, websiteUrl: a.website_url, uploadIds: ctx.uploadIds(a.file_ids) },
          via,
        );
        return brandAnswer(slug, false, { created: true, job_id: requestId });
      }, BRAND_GUARD),
  );

  // ------------------------------------------------------------ the open brand job

  server.registerTool(
    'approve_brand_samples',
    {
      title: 'Approve brand samples',
      description:
        `Approves the sample stills under review: they become the brand's next version, live for every new video from now on. Needs the right to change the brand. ${APPROVE_RULE}`,
      inputSchema: { brand_id: brandId },
      annotations: { destructiveHint: true },
    },
    ({ brand_id }) =>
      guardedResult(async () => {
        await actOnJob(brand_id, { type: 'approve_final' });
        return brandAnswer(brand_id, false, { approved: true });
      }, BRAND_GUARD),
  );

  server.registerTool(
    'request_brand_changes',
    {
      title: 'Change the brand samples',
      description: 'Sends the sample stills under review back with what should change; the studio makes a new round and nothing goes live. Needs the right to change the brand.',
      inputSchema: { brand_id: brandId, changes: z.string().min(1).max(4000).describe('What should change, in plain words.') },
    },
    ({ brand_id, changes }) =>
      guardedResult(async () => {
        await actOnJob(brand_id, { type: 'change_final', comment: changes });
        return brandAnswer(brand_id, false);
      }, BRAND_GUARD),
  );

  server.registerTool(
    'answer_brand_question',
    {
      title: 'Answer the brand studio',
      description: "Answers the question a brand job asked (get_brand job.question). Only while it's waiting for an answer. Needs the right to change the brand.",
      inputSchema: { brand_id: brandId, answer: z.string().min(1).max(4000) },
    },
    ({ brand_id, answer }) =>
      guardedResult(async () => {
        await actOnJob(brand_id, { type: 'answer', text: answer });
        return brandAnswer(brand_id, false);
      }, BRAND_GUARD),
  );

  server.registerTool(
    'retry_brand_job',
    {
      title: 'Retry a stuck brand job',
      description: 'Restarts the brand job when its status is needs_attention (stuck or failed). Needs the right to change the brand.',
      inputSchema: { brand_id: brandId },
    },
    ({ brand_id }) =>
      guardedResult(async () => {
        await actOnJob(brand_id, { type: 'retry' });
        return brandAnswer(brand_id, false);
      }, BRAND_GUARD),
  );

  server.registerTool(
    'cancel_brand_job',
    {
      title: 'Cancel the brand job',
      description: "Stops the brand's open job. Nothing goes live; the brand keeps its current version (a brand that never had one stays unpickable). Cannot be undone. Needs the right to change the brand.",
      inputSchema: { brand_id: brandId },
      annotations: { destructiveHint: true },
    },
    ({ brand_id }) =>
      guardedResult(async () => {
        await actOnJob(brand_id, { type: 'cancel' });
        return brandAnswer(brand_id, false, { cancelled: true });
      }, BRAND_GUARD),
  );

  // ------------------------------------------------------------ owners and creators

  server.registerTool(
    'set_brand_official',
    {
      title: 'Official or not',
      description: 'Owners only (OWNER_EMAILS): marks a brand official (then only owners can change or retire it) or not.',
      inputSchema: { brand_id: brandId, official: z.boolean() },
      annotations: { idempotentHint: true },
    },
    ({ brand_id, official }) =>
      guardedResult(async () => {
        await setBrandOfficial(db, owners, user, brand_id, official);
        return brandAnswer(brand_id, false);
      }, BRAND_GUARD),
  );

  server.registerTool(
    'set_brand_privacy',
    {
      title: 'Private or shared brand',
      description:
        "Owners only (OWNER_EMAILS): makes a brand private (only owners can see or use it; for the team it doesn't exist, and its brand jobs are hidden too) or shared. A brand a teammate made always stays shared.",
      inputSchema: { brand_id: brandId, private: z.boolean() },
      annotations: { idempotentHint: true },
    },
    ({ brand_id, private: want }) =>
      guardedResult(async () => {
        await setBrandPrivate(db, owners, user, brand_id, want);
        return brandAnswer(brand_id, false);
      }, BRAND_GUARD),
  );

  server.registerTool(
    'retire_brand',
    {
      title: 'Retire or bring back a brand',
      description:
        'Retires a brand so nobody can pick it for new videos (videos already asked for keep it), or brings it back with retired false. Same right as changing it: an owner for official brands, the creator or an owner for unofficial ones.',
      inputSchema: { brand_id: brandId, retired: z.boolean().default(true) },
      annotations: { idempotentHint: true },
    },
    ({ brand_id, retired }) =>
      guardedResult(async () => {
        await setBrandRetired(db, owners, user, brand_id, retired);
        return brandAnswer(brand_id, false);
      }, BRAND_GUARD),
  );
}
