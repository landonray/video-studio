// The MCP server: other systems and AI agents ask for videos, steer them and
// download them without the web pages. Streamable HTTP at POST /mcp, stateless (a fresh server per
// request, bound to whoever that request's verified Cloudflare Access token says it is). Every tool
// goes through the same code as the web routes (request-service.ts, the job engine), so validation,
// privacy and the approval rules are identical. No tool call waits more than ~20 s.

import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import type { RequestHandler } from 'express';
import { z } from 'zod';
import {
  ASPECTS,
  CUSTOM_BRAND,
  DEFAULT_BRAND,
  DEFAULT_FRAMING,
  DEFAULT_SHORTS_GUIDANCE,
  DEFAULT_SLIDE_LOOK,
  DEFAULT_VOICE_ID,
  DEFAULT_VOICE_NAME,
  EXPLAINER_LENGTHS,
  FRAMINGS,
  KIND_LABELS,
  MAX_ART_DIRECTION_CHARS,
  MAX_SCRIPT_CHARS,
  MAX_SLIDES,
  SCRIPT_MODES,
  SLIDE_LOOKS,
  STATUS_LABELS,
  UPLOAD_RULES,
  type UploadPurpose,
} from '../../shared/constants.js';
import { MAX_EXPLAINER_SECONDS } from '../../shared/narration.js';
import type { ActionInput, RequestDetail } from '../../shared/types.js';
import type { AuthedUser } from '../auth.js';
import { isOwner, type Config } from '../config.js';
import type { Db } from '../db.js';
import { brandChoices } from '../brands.js';
import type { ElevenLabs } from '../elevenlabs.js';
import type { JobEngine } from '../jobs/engine.js';
import {
  createExplainer,
  createNarratedSlides,
  createShorts,
  listSummaries,
  performAction,
  requestDetail,
  setVisibility,
  type RequestServiceDeps,
} from '../request-service.js';
import { HttpError, type Uploads } from '../uploads.js';
import { defaultVoiceFor, setDefaultVoice } from '../voices.js';
import { registerBrandTools } from './brands.js';
import { guarded, NOT_FOUND } from './common.js';
import { FileIntake, MAX_INLINE_BYTES, type IntakeRecord } from './intake.js';

export { NOT_FOUND } from './common.js';

export interface McpDeps {
  db: Db;
  uploads: Uploads;
  config: Config;
  engine: JobEngine | null;
  elevenLabs: ElevenLabs | null;
  intake: FileIntake;
}

/** How a request was made through MCP when it wasn't a service token: a person signed in via an MCP client. */
export const CONNECTOR_LABEL = 'MCP connector';
/** create_* without voice_id from someone with no default voice. */
export const NO_VOICE =
  'Choose a voice: you have no default voice. Call get_options, offer the person the voices (play or share each preview_url), then pass their choice as voice_id. ' +
  'To skip this next time, save it with set_default_voice.';
const VOICE_ID_HELP = "An ElevenLabs voice id from get_options voices. Left out: the person's default voice (get_options default_voice_id); with none, the call fails and you should ask the person which voice.";
/** The longest a tool waits for a file before answering with its progress. */
const FILE_WAIT_MS = 20_000;
/** Plans and storyboards longer than this are cut in the answer (the full text is on the request page). */
const MAX_PLAN_CHARS = 30_000;

const PURPOSES = { image: 'explainer_asset', webinar: 'shorts_source', deck: 'slides_deck', brand: 'brand_asset' } as const satisfies Record<string, UploadPurpose>;
const PURPOSE_NAMES = Object.fromEntries(Object.entries(PURPOSES).map(([k, v]) => [v, k])) as Record<UploadPurpose, keyof typeof PURPOSES>;

function fileView(rec: IntakeRecord) {
  return {
    file_id: rec.fileId,
    kind: PURPOSE_NAMES[rec.purpose],
    state: rec.state,
    filename: rec.filename,
    bytes_received: rec.bytes,
    total_bytes: rec.totalBytes,
    error: rec.error,
    ...(rec.slides ? { slide_count: rec.slides.length, slides: rec.slides } : {}),
    next:
      rec.state === 'ready'
        ? rec.purpose === 'slides_deck'
          ? `Ready. Pass file_id to create_narrated_slides with exactly ${rec.slides?.length ?? 0} talk_track entries, one per slide in order.`
          : `Ready. Pass file_id to ${
              rec.purpose === 'shorts_source' ? 'create_shorts' : rec.purpose === 'brand_asset' ? 'create_brand or edit_brand (file_ids)' : 'create_explainer (image_file_ids)'
            }.`
        : rec.state === 'failed'
          ? 'This file failed; fix the cause and call add_file again.'
          : 'Still working. Call get_file with this file_id again in a little while.',
  };
}

/** What an agent should do next, in one sentence. */
function nextStep(d: RequestDetail): string {
  switch (d.status) {
    case 'queued':
      return `${d.revision ? `An edit of approved version ${d.revision.fromVersion} is waiting` : 'Waiting'} in the queue${d.queuePosition ? ` (position ${d.queuePosition})` : ''}. Check back later with get_video.`;
    case 'planning':
    case 'building':
    case 'rendering':
      return d.revision
        ? `The studio is making a new version with the requested changes; version ${d.revision.fromVersion} stays approved meanwhile. Check back in a few minutes with get_video.`
        : 'The studio is working on it. Check back in a few minutes with get_video.';
    case 'waiting_for_approval':
      if (d.waitingFor === 'question') return 'The studio asked a question (see `question`). Reply with answer_question.';
      if (d.waitingFor === 'clip_approval') return 'Review `clip_list`, then call approve_plan (optionally with drop_clips) or request_plan_changes.';
      return 'Read `plan`, then call approve_plan or request_plan_changes.';
    case 'ready_for_review':
      return 'Watch the latest version (versions[0]), then call approve_video or request_video_changes.';
    case 'needs_attention':
      return 'The job is stuck (see `error`). Call retry_video once whatever it reports is resolved, or cancel_video.';
    case 'approved':
      return 'Done. Download the approved version from `versions`. To change it later, call request_video_changes: that makes a new version, and this one stays approved until the new one is.';
    case 'cancelled':
      return 'Cancelled. Nothing more happens.';
  }
}

function clip(text: string | null | undefined): string | null {
  if (text == null) return null;
  return text.length > MAX_PLAN_CHARS ? `${text.slice(0, MAX_PLAN_CHARS)}\n\n[… cut here; the full text is on the request page]` : text;
}

function videoView(d: RequestDetail, publicUrl: string) {
  const abs = (u: string | null) => (u ? `${publicUrl}${u}` : null);
  const versions = new Map<number, RequestDetail['review']['deliverables']>();
  for (const v of d.review.deliverables) versions.set(v.version, [...(versions.get(v.version) ?? []), v]);
  return {
    id: d.id,
    title: d.title,
    kind: d.kind,
    kind_label: KIND_LABELS[d.kind],
    status: d.status,
    status_label: STATUS_LABELS[d.status],
    stage: d.stage,
    activity: d.activity,
    waiting_for: d.waitingFor,
    needs_action: d.needsAction,
    next: nextStep(d),
    queue_position: d.queuePosition,
    requester: d.requester,
    created_via: d.createdVia,
    ...(d.private !== undefined ? { private: d.private } : {}),
    page_url: `${publicUrl}/requests/${d.id}`,
    error: d.error,
    question: d.review.question,
    plan: d.review.plan ? { script: clip(d.review.plan.script), storyboard: clip(d.review.plan.storyboard) } : null,
    clip_list: d.review.moments,
    current_version: d.review.version,
    can_request_changes: d.canRequestChanges,
    edit_in_progress: d.revision ? { from_version: d.revision.fromVersion, changes: d.revision.summary, requested_at: d.revision.requestedAt } : null,
    versions: [...versions].map(([version, items]) => ({
      version,
      approved: items.some((i) => i.approved),
      videos: items.map((i) => ({
        label: i.label,
        download_url: abs(i.downloadUrl),
        thumbnail_url: abs(i.thumbnailUrl),
        duration_seconds: i.durationSeconds,
        size_bytes: i.sizeBytes,
      })),
    })),
    zip_url: abs(d.review.zipUrl),
    brief: {
      message: d.message,
      audience: d.audience,
      length_seconds: d.lengthSeconds,
      format: d.aspect,
      brand: d.brand,
      voice: d.voiceName ?? d.voiceId,
      capture_url: d.captureUrl,
      script_mode: d.scriptMode,
      has_script: !!d.script,
      has_art_direction: !!d.artDirection,
      guidance: d.guidance,
      framing: d.framing,
      look: d.look,
      slides: d.talkTrack?.length ?? null,
    },
    recent_activity: d.events.slice(-15).map((e) => ({ at: e.createdAt, by: e.actor?.name ?? e.actor?.email ?? 'Video Studio', message: e.message })),
    created_at: d.createdAt,
    updated_at: d.updatedAt,
  };
}

const videoId = z.string().min(1).max(32).describe('The video request id, e.g. from list_videos or a create_* tool.');

/** One MCP server for one HTTP request, acting as `user` (via `via`). */
export function buildMcpServer(deps: McpDeps, user: AuthedUser, via: string): McpServer {
  const { db, uploads, config, engine, intake } = deps;
  const owners = config.ownerEmails;
  const service: RequestServiceDeps = { db, uploads, dataDir: config.dataDir, owners, elevenLabs: deps.elevenLabs };
  // Actions show in the activity feed and Slack as "Sam via <label> approved the plan."
  const actor: AuthedUser = { ...user, name: `${user.name ?? user.email.split('@')[0]} via ${via}` };
  const server = new McpServer(
    { name: 'video-studio', version: '1.0.0' },
    {
      instructions:
        `Video Studio makes videos for a team: narrated explainers, shorts from webinars and narrated slide decks. You act as ${user.email}. ` +
        'Typical flow: get_options → (add_file / get_file for any images, deck or recording) → create_explainer | create_narrated_slides | create_shorts → poll get_video every few minutes → approve_plan or request_plan_changes when it waits for approval → approve_video or request_video_changes when a version is ready → download from versions[].videos[].download_url ' +
        '(send the same Cloudflare Access headers you use for this server). People can also step in on the request page (page_url) at any time; if an action says the step was already answered, call get_video again. ' +
        'Narrated videos need a voice: if get_options shows default_voice_id null, ask the person which voice they want (offer the voices\' preview_url samples to listen to), pass voice_id, and offer to save it with set_default_voice. ' +
        'Brands: list_brands / get_brand show the saved looks; create_brand or edit_brand starts a brand job that returns four sample stills. Always show the person those stills (get_brand attaches them as images) and get their OK before approve_brand_samples. ',
    },
  );

  const uploadIds = (fileIds: string[] | undefined, purpose: UploadPurpose): string[] =>
    (fileIds ?? []).map((id) => {
      const rec = intake.get(id, user.email);
      if (!rec) throw new HttpError(400, `Unknown file ${id}. Add it with add_file first (files are forgotten when the server restarts).`);
      if (rec.purpose !== purpose) throw new HttpError(400, `File ${id} was added as "${PURPOSE_NAMES[rec.purpose]}", not "${PURPOSE_NAMES[purpose]}".`);
      if (rec.state === 'failed') throw new HttpError(400, `File ${id} failed: ${rec.error}`);
      const uploadId = intake.uploadIdFor(rec);
      if (!uploadId) throw new HttpError(409, `File ${id} isn't ready yet (${rec.state}). Call get_file until its state is "ready".`);
      return uploadId;
    });

  const detail = async (id: string) => {
    const d = await requestDetail(db, id, user.email, owners);
    // Brand jobs aren't videos; they're steered on the Brands page.
    if (!d || d.kind === 'brand') throw new HttpError(404, NOT_FOUND);
    return videoView(d, config.publicUrl);
  };

  // The voice a create_* call narrates with: the one asked for, else the person's default.
  const voiceFor = async (asked: string | undefined): Promise<string> => {
    if (asked) return asked;
    const d = await defaultVoiceFor(db, owners, user);
    if (d) return d.id;
    throw new HttpError(400, NO_VOICE);
  };

  const act = async (id: string, action: ActionInput) => {
    // Brand jobs are acted on only through the brand tools (which check the brand's edit right first).
    const r = await requestDetail(db, id, user.email, owners);
    if (!r || r.kind === 'brand') throw new HttpError(404, NOT_FOUND);
    await performAction(db, engine, owners, actor, id, action, via);
    return detail(id);
  };

  // ------------------------------------------------------------ options

  server.registerTool(
    'get_options',
    {
      title: 'Form options',
      description:
        'Everything you can choose when asking for a video: the three kinds, lengths, formats, brands, script modes, voices (each with a preview_url sample to play to the person), the caller\'s default_voice_id, shorts framings, slide looks and file rules. Call this first.',
      annotations: { readOnlyHint: true },
    },
    () =>
      guarded(async () => {
        const voices = deps.elevenLabs?.configured
          ? await deps.elevenLabs.voices()
          : { voices: [{ id: DEFAULT_VOICE_ID, name: DEFAULT_VOICE_NAME, category: 'professional', previewUrl: null }], error: 'ElevenLabs is not connected on this server, so only the default voice is offered.' };
        const brands = await brandChoices(db, isOwner(owners, user.email));
        const myVoice = await defaultVoiceFor(db, owners, user);
        return {
          you_are: user.email,
          brands: brands.map((b) => ({ id: b.slug, name: b.name, official: b.official, kinds: b.kinds, ...(b.private ? { private: true } : {}) })),
          brand_note: `Pass a brand's id as \`brand\` to any create_* tool (default "${DEFAULT_BRAND}"). Only brands whose kinds include that kind of video are accepted (shorts need a captions style). Explainers also take "${CUSTOM_BRAND}": no saved brand, the look comes from art_direction or a production script.`,
          kinds: {
            explainer: 'A narrated, captioned product video from a message, a page to capture and/or a script. A plan (script + storyboard) is shown for approval first unless skip_storyboard.',
            narrated_slides: 'A PDF or PowerPoint deck plus one narration per slide, voiced slide by slide.',
            shorts: 'A webinar recording cut into captioned 9:16 clips. A clip list is shown for approval first.',
          },
          explainer: {
            lengths_seconds: EXPLAINER_LENGTHS.map((l) => l.seconds),
            length_note: `Only used when there's no script or script_mode is "tighten". A script read word for word ("word_for_word" or "production") sets its own length (up to ${MAX_EXPLAINER_SECONDS / 60} minutes).`,
            formats: ASPECTS.map((a) => ({ value: a.value, label: a.label })),
            brands: [...brands.filter((b) => b.kinds.includes('explainer')).map((b) => b.slug), CUSTOM_BRAND],
            script_modes: SCRIPT_MODES.map((m) => ({ value: m.value, label: m.label })),
            production_script_format:
              'For script_mode "production": start each spoken passage with "VO:", "Voiceover:" or "Narrator:" on its own line; the passage runs until a blank line, another label (e.g. "On screen:", "SFX:") or a heading. Everything else is direction.',
            max_script_chars: MAX_SCRIPT_CHARS,
            max_art_direction_chars: MAX_ART_DIRECTION_CHARS,
          },
          narrated_slides: {
            brands: brands.filter((b) => b.kinds.includes('narrated_slides')).map((b) => b.slug),
            looks: SLIDE_LOOKS.map((l) => ({ value: l.value, label: l.label, hint: l.hint })),
            default_look: DEFAULT_SLIDE_LOOK,
            formats: ASPECTS.map((a) => a.value),
            max_slides: MAX_SLIDES,
          },
          shorts: {
            brands: brands.filter((b) => b.kinds.includes('shorts')).map((b) => b.slug),
            framings: FRAMINGS.map((f) => ({ value: f.value, label: f.label, hint: f.hint })),
            default_framing: DEFAULT_FRAMING,
            default_guidance: DEFAULT_SHORTS_GUIDANCE,
          },
          voices: voices.voices.map((v) => ({ id: v.id, name: v.name, category: v.category, preview_url: v.previewUrl })),
          default_voice_id: myVoice?.id ?? null,
          default_voice_note: myVoice
            ? myVoice.saved
              ? 'Your saved default voice. create_explainer and create_narrated_slides use it when voice_id is left out.'
              : `No default saved, so as an owner you get ${DEFAULT_VOICE_NAME} when voice_id is left out. Save another with set_default_voice.`
            : 'No default voice. Ask the person which voice to use (play or link the preview_url samples), then pass voice_id; offer to save it with set_default_voice so they are not asked again.',
          voices_error: voices.error,
          files: Object.fromEntries(
            Object.entries(PURPOSES).map(([name, purpose]) => [name, { accepts: UPLOAD_RULES[purpose].describe, max_files: UPLOAD_RULES[purpose].maxFiles }]),
          ),
          inline_file_limit_bytes: MAX_INLINE_BYTES,
        };
      }),
  );

  server.registerTool(
    'set_default_voice',
    {
      title: 'Save my default voice',
      description:
        'Saves the narration voice the person wants by default, so create_explainer and create_narrated_slides use it when voice_id is left out (the web forms preselect it too). ' +
        'voice_id must be one of get_options voices; ask the person first. Pass null to clear it.',
      inputSchema: { voice_id: z.string().min(1).max(100).nullable().describe('A voice id from get_options voices, or null to clear.') },
      annotations: { idempotentHint: true },
    },
    ({ voice_id }) =>
      guarded(async () => {
        await setDefaultVoice(db, deps.elevenLabs, user, voice_id);
        const d = await defaultVoiceFor(db, owners, user);
        return { default_voice_id: d?.id ?? null, default_voice_name: d?.name ?? null, saved: d?.saved ?? false };
      }),
  );

  // ------------------------------------------------------------ files

  server.registerTool(
    'add_file',
    {
      title: 'Add a file',
      description:
        'Gives the studio a file: images for an explainer ("image"), a slide deck for narrated slides ("deck", PDF or .pptx), a webinar recording for shorts ("webinar", MP4/MOV up to 10 GB), ' +
        'or a logo, reference image or font for create_brand / edit_brand ("brand": PNG, JPG, GIF, WebP, SVG, WOFF, WOFF2, TTF, OTF). ' +
        'Pass an https url (Google Drive/Slides and Dropbox share links work if shared with "anyone with the link"; S3 presigned links too) or, for small files only, base64 content plus a filename. ' +
        'Big downloads continue in the background: if the answer says "downloading", call get_file until it is "ready". A deck that is ready lists its slides and speaker notes.',
      inputSchema: {
        kind: z.enum(['image', 'deck', 'webinar', 'brand']).describe('What the file is for.'),
        url: z.string().url().max(4000).optional().describe('An https link the server can download without signing in.'),
        base64: z.string().max(12_000_000).optional().describe(`The file itself, base64-encoded (up to ${MAX_INLINE_BYTES / 1024 / 1024} MB). Use url for anything bigger.`),
        filename: z.string().max(200).optional().describe('The file name with its extension, e.g. "launch-deck.pdf". Required with base64; optional with url.'),
      },
    },
    ({ kind, url, base64, filename }) =>
      guarded(async () => {
        const rec = intake.start({ owner: user.email, purpose: PURPOSES[kind], url, base64, filename });
        return fileView(await intake.wait(rec, FILE_WAIT_MS));
      }),
  );

  server.registerTool(
    'get_file',
    {
      title: 'Check a file',
      description: 'The progress of a file added with add_file: downloading, reading_deck, ready or failed (with the reason). Waits up to 20 seconds for it to finish.',
      inputSchema: { file_id: z.string().min(1).max(64) },
      annotations: { readOnlyHint: true },
    },
    ({ file_id }) =>
      guarded(async () => {
        const rec = intake.get(file_id, user.email);
        if (!rec) throw new HttpError(400, `Unknown file ${file_id}. Add it with add_file (files are forgotten when the server restarts).`);
        return fileView(await intake.wait(rec, FILE_WAIT_MS));
      }),
  );

  // ------------------------------------------------------------ creating

  const created = async (id: string) => ({ ...(await detail(id)), created: true });

  server.registerTool(
    'create_explainer',
    {
      title: 'Ask for an explainer',
      description:
        'Asks for a narrated, captioned explainer. Needs a capture_url, a script, or both. With script_mode "word_for_word" or "production" the narration is read exactly and sets the length (up to 15 minutes); otherwise pick length_seconds from get_options. ' +
        `brand is a saved brand id from get_options (default "${DEFAULT_BRAND}"), or "custom" to use your art_direction instead of a saved brand. The studio shows a plan for approval first unless skip_storyboard is true.`,
      inputSchema: {
        title: z.string().min(1).max(200),
        message: z.string().min(1).max(5000).describe('What the video is for: the one thing viewers should take away.'),
        audience: z.string().max(1000).optional(),
        length_seconds: z.number().int().optional().describe('One of get_options explainer.lengths_seconds. Ignored when the script is read word for word.'),
        format: z.enum(['16:9', '9:16', '4:5']).default('16:9'),
        brand: z.string().min(1).max(60).default(DEFAULT_BRAND).describe('A brand id from get_options brands, or "custom".'),
        voice_id: z.string().max(100).optional().describe(VOICE_ID_HELP),
        capture_url: z.string().url().max(2000).optional().describe('A web page for the studio to capture and show.'),
        script: z.string().max(MAX_SCRIPT_CHARS).optional(),
        script_mode: z.enum(['word_for_word', 'tighten', 'production']).optional().describe('Required with a script.'),
        art_direction: z.string().max(MAX_ART_DIRECTION_CHARS).optional().describe('Look and feel: palette, type, motion, sound, rules.'),
        skip_storyboard: z.boolean().default(false).describe('Build straight away without a plan to approve.'),
        image_file_ids: z.array(z.string()).max(UPLOAD_RULES.explainer_asset.maxFiles).optional().describe('Ready "image" files from add_file.'),
      },
    },
    (a) =>
      guarded(async () => {
        const voiceId = await voiceFor(a.voice_id);
        const id = await createExplainer(
          service,
          user,
          {
            title: a.title,
            message: a.message,
            audience: a.audience,
            lengthSeconds: a.length_seconds,
            aspect: a.format,
            brand: a.brand,
            voiceId,
            captureUrl: a.capture_url,
            script: a.script,
            scriptMode: a.script_mode,
            artDirection: a.art_direction,
            skipStoryboard: a.skip_storyboard,
            uploadIds: uploadIds(a.image_file_ids, 'explainer_asset'),
          },
          via,
        );
        return created(id);
      }),
  );

  server.registerTool(
    'create_narrated_slides',
    {
      title: 'Ask for narrated slides',
      description:
        'Asks for a narrated video of a slide deck. First add the deck with add_file (kind "deck") and wait until get_file says "ready": it tells you slide_count and each slide\'s speaker notes. ' +
        'talk_track must have exactly slide_count entries, in slide order: what the narrator says on each slide (an empty string means 3 seconds with music only). ' +
        'Look "exact" keeps the slides as they are (no plan step); "redesign" turns them into a motion-designed explainer with a storyboard to approve.',
      inputSchema: {
        title: z.string().min(1).max(200),
        deck_file_id: z.string().min(1).max(64).describe('A ready "deck" file from add_file.'),
        talk_track: z.array(z.string().max(5000)).min(1).max(MAX_SLIDES),
        look: z.enum(['exact', 'redesign']).default(DEFAULT_SLIDE_LOOK),
        format: z.enum(['16:9', '9:16', '4:5']).default('16:9'),
        voice_id: z.string().max(100).optional().describe(VOICE_ID_HELP),
        captions: z.boolean().default(false),
        music: z.boolean().default(true),
        brand: z.string().min(1).max(60).default(DEFAULT_BRAND).describe('A brand id from get_options brands (its captions style and, for "redesign", its whole look).'),
      },
    },
    (a) =>
      guarded(async () => {
        const voiceId = await voiceFor(a.voice_id);
        const id = await createNarratedSlides(
          service,
          user,
          {
            title: a.title,
            look: a.look,
            voiceId,
            aspect: a.format,
            captions: a.captions,
            music: a.music,
            talkTrack: a.talk_track,
            brand: a.brand,
            uploadIds: uploadIds([a.deck_file_id], 'slides_deck'),
          },
          via,
        );
        return created(id);
      }),
  );

  server.registerTool(
    'create_shorts',
    {
      title: 'Ask for shorts',
      description:
        'Cuts a webinar recording into captioned 9:16 clips. First add the recording with add_file (kind "webinar") and wait until it is "ready". The studio proposes a clip list for approval before cutting.',
      inputSchema: {
        title: z.string().min(1).max(200),
        recording_file_id: z.string().min(1).max(64).describe('A ready "webinar" file from add_file.'),
        guidance: z.string().max(2000).optional().describe(`What to look for, e.g. "the pricing Q&A, 3 clips". Default: "${DEFAULT_SHORTS_GUIDANCE}".`),
        framing: z.enum(['speaker', 'slides']).default(DEFAULT_FRAMING).describe('"speaker": crop to the speaker; "slides": fit the whole screen share over a blurred copy.'),
        brand: z.string().min(1).max(60).default(DEFAULT_BRAND).describe('A brand id from get_options whose kinds include "shorts" (its captions style).'),
      },
    },
    (a) =>
      guarded(async () => {
        const id = await createShorts(
          service,
          user,
          { title: a.title, guidance: a.guidance, brand: a.brand, framing: a.framing, uploadIds: uploadIds([a.recording_file_id], 'shorts_source') },
          via,
        );
        return created(id);
      }),
  );

  // ------------------------------------------------------------ reading

  server.registerTool(
    'list_videos',
    {
      title: 'List videos',
      description: 'Video requests you can see, newest first, with the ones waiting on a person at the top.',
      inputSchema: {
        scope: z.enum(['mine', 'all']).default('mine').describe('"mine" = requests you (this token\'s owner) made.'),
        needs_action: z.boolean().default(false).describe('Only those waiting for approval, review or help.'),
      },
      annotations: { readOnlyHint: true },
    },
    ({ scope, needs_action }) =>
      guarded(async () => {
        const items = await listSummaries(db, user, owners, { mine: scope === 'mine', needsAction: needs_action });
        return {
          videos: items.map((i) => ({
            id: i.id,
            title: i.title,
            kind: i.kind,
            status: i.status,
            status_label: STATUS_LABELS[i.status],
            needs_action: i.needsAction,
            queue_position: i.queuePosition,
            requester: i.requester.email,
            created_via: i.createdVia,
            ...(i.private !== undefined ? { private: i.private } : {}),
            page_url: `${config.publicUrl}/requests/${i.id}`,
            updated_at: i.updatedAt,
          })),
        };
      }),
  );

  server.registerTool(
    'get_video',
    {
      title: 'Get a video',
      description:
        'Everything about one request: status and stage, what to do next, the plan (script and storyboard) or clip list while it waits for approval, any question, every version with download URLs, and the request page URL.',
      inputSchema: { video_id: videoId },
      annotations: { readOnlyHint: true },
    },
    ({ video_id }) => guarded(() => detail(video_id)),
  );

  // ------------------------------------------------------------ acting

  server.registerTool(
    'approve_plan',
    {
      title: 'Approve the plan',
      description:
        'Approves the plan (explainers: script and storyboard) or the clip list (shorts) so the studio starts building. For shorts you can drop clips by id (from get_video clip_list). Only works while the video is waiting for that approval.',
      inputSchema: {
        video_id: videoId,
        comment: z.string().max(4000).optional().describe('Optional notes passed to the studio with the approval.'),
        drop_clips: z.array(z.string()).optional().describe('Shorts only: clip ids to leave out.'),
      },
    },
    ({ video_id, comment, drop_clips }) =>
      guarded(async () => {
        const d = await detail(video_id);
        return act(video_id, d.waiting_for === 'clip_approval' ? { type: 'approve_clips', drop: drop_clips ?? [], comment } : { type: 'approve_plan', comment });
      }),
  );

  server.registerTool(
    'request_plan_changes',
    {
      title: 'Change the plan',
      description: 'Sends the plan (or the shorts clip list) back with what should change. The studio revises it and asks for approval again.',
      inputSchema: { video_id: videoId, changes: z.string().min(1).max(4000).describe('What should change, in plain words.') },
    },
    ({ video_id, changes }) =>
      guarded(async () => {
        const d = await detail(video_id);
        return act(video_id, d.waiting_for === 'clip_approval' ? { type: 'change_clips', comment: changes } : { type: 'change_plan', comment: changes });
      }),
  );

  server.registerTool(
    'answer_question',
    {
      title: 'Answer the studio',
      description: "Answers the question the studio asked (get_video `question`). Only works while it's waiting for an answer.",
      inputSchema: { video_id: videoId, answer: z.string().min(1).max(4000) },
    },
    ({ video_id, answer }) => guarded(() => act(video_id, { type: 'answer', text: answer })),
  );

  server.registerTool(
    'approve_video',
    {
      title: 'Approve the video',
      description:
        'Approves the version that is ready for review: the request is marked approved and its scratch files are cleaned up. Approval can be reopened later with request_video_changes, which makes a new version (this one stays approved until that one is).',
      inputSchema: { video_id: videoId },
      annotations: { destructiveHint: true },
    },
    ({ video_id }) => guarded(() => act(video_id, { type: 'approve_final' })),
  );

  server.registerTool(
    'request_video_changes',
    {
      title: 'Ask for changes to the video',
      description:
        'Sends the version under review back with changes, or reopens an approved video (can_request_changes in get_video); either way the studio makes a new version. ' +
        'On an approved video the edit waits in the queue and the approved version stays approved and downloadable until the new one is approved (cancel_video stops the edit and keeps it). ' +
        'Explainers: describe the changes. Shorts: changes and/or clip_changes (clip label → what to change). ' +
        'Narrated slides: slide_narration (slide number → its new narration, e.g. {"2": "New words"}) re-voices just those slides; changes is optional notes.',
      inputSchema: {
        video_id: videoId,
        changes: z.string().max(4000).optional(),
        clip_changes: z.record(z.string(), z.string().max(2000)).optional(),
        slide_narration: z.record(z.string(), z.string().max(5000)).optional(),
      },
    },
    ({ video_id, changes, clip_changes, slide_narration }) =>
      guarded(async () => {
        const d = await detail(video_id);
        // An approved video is reopened explicitly; anything else is a change at final review.
        const type = d.status === 'approved' ? 'change_approved' : 'change_final';
        return act(video_id, { type, comment: changes, perClip: clip_changes, slides: slide_narration });
      }),
  );

  server.registerTool(
    'cancel_video',
    {
      title: 'Cancel',
      description:
        'Cancels the request and stops its job. Cannot be undone. During an edit of an approved video it cancels only the edit: the request goes back to approved with the version that was approved.',
      inputSchema: { video_id: videoId },
      annotations: { destructiveHint: true },
    },
    ({ video_id }) => guarded(() => act(video_id, { type: 'cancel' })),
  );

  server.registerTool(
    'retry_video',
    {
      title: 'Retry a stuck job',
      description: 'Restarts a job whose status is needs_attention (stuck or failed), picking up where it stopped.',
      inputSchema: { video_id: videoId },
    },
    ({ video_id }) => guarded(() => act(video_id, { type: 'retry' })),
  );

  server.registerTool(
    'set_video_privacy',
    {
      title: 'Private or shared',
      description:
        "Owners only (OWNER_EMAILS): makes one of the owner's requests private (hidden from the team) or shared. Everyone else's requests are always shared.",
      inputSchema: { video_id: videoId, private: z.boolean() },
    },
    ({ video_id, private: want }) =>
      guarded(async () => {
        await setVisibility(db, owners, user.email, video_id, want);
        return detail(video_id);
      }),
  );

  registerBrandTools(server, { deps, user, actor, via, uploadIds: (ids) => uploadIds(ids, 'brand_asset') });

  return server;
}

/**
 * POST /mcp. Mounted behind the sign-in guard, which has already verified the Cloudflare Access token
 * (a person's, or a service token listed in SERVICE_TOKENS) and set res.locals.user.
 */
export function mcpHandler(deps: McpDeps): RequestHandler {
  return async (req, res, next) => {
    try {
      const server = buildMcpServer(deps, res.locals.user!, res.locals.via ?? CONNECTOR_LABEL);
      // Stateless, with plain JSON answers (no event stream to keep open through Cloudflare).
      const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
      res.on('close', () => {
        void transport.close();
        void server.close();
      });
      await server.connect(transport);
      await transport.handleRequest(req, res, req.body);
    } catch (err) {
      next(err);
    }
  };
}

export function createIntake(o: { uploads: Uploads; config: Config }): FileIntake {
  return new FileIntake({ uploads: o.uploads, dataDir: o.config.dataDir, tools: o.config.tools });
}
