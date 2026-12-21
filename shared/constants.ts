// Shared vocabulary for Video Studio. Used by the database schema, the API and the UI,
// so every layer agrees on the same statuses and form options (spec §3.2–§3.4).

/**
 * `brand` is not a video: it's the job that makes or edits a saved brand (sample stills to approve,
 * then a new brand version goes live). It runs through the same queue and approvals as the videos,
 * but never shows in the Videos list, the gallery or the MCP video tools.
 */
export const REQUEST_KINDS = ['explainer', 'shorts', 'narrated_slides', 'brand'] as const;
export type RequestKind = (typeof REQUEST_KINDS)[number];
export type VideoKind = Exclude<RequestKind, 'brand'>;
export const VIDEO_KINDS: readonly VideoKind[] = ['explainer', 'shorts', 'narrated_slides'];

export const KIND_LABELS: Record<RequestKind, string> = {
  explainer: 'Explainer',
  shorts: 'Shorts',
  narrated_slides: 'Narrated slides',
  brand: 'Brand',
};

/** Kinds that end in one video per version (shorts end in a batch). */
export const isSingleVideoKind = (k: RequestKind): boolean => k !== 'shorts' && k !== 'brand';

export const REQUEST_STATUSES = [
  'queued',
  'planning',
  'waiting_for_approval',
  'building',
  'rendering',
  'ready_for_review',
  'approved',
  'needs_attention',
  'cancelled',
] as const;
export type RequestStatus = (typeof REQUEST_STATUSES)[number];

export const STATUS_LABELS: Record<RequestStatus, string> = {
  queued: 'Queued',
  planning: 'Planning',
  waiting_for_approval: 'Waiting for approval',
  building: 'Building',
  rendering: 'Rendering',
  ready_for_review: 'Ready for review',
  approved: 'Approved',
  needs_attention: 'Needs attention',
  cancelled: 'Cancelled',
};

/** Statuses where a person (not the machine) has to do something. Pinned to the top of the list. */
export const NEEDS_ACTION_STATUSES: readonly RequestStatus[] = [
  'waiting_for_approval',
  'ready_for_review',
  'needs_attention',
];

/** What a running job can be waiting on (mirrors status.json `waiting`, Phase 2). */
export const WAITING_FOR = ['plan_approval', 'clip_approval', 'final_review', 'question'] as const;
export type WaitingFor = (typeof WAITING_FOR)[number];

export const EXPLAINER_LENGTHS = [
  { seconds: 15, label: '15 s' },
  { seconds: 30, label: '30 s' },
  { seconds: 60, label: '60 s' },
  { seconds: 90, label: '90 s' },
  { seconds: 120, label: '2 min' },
  { seconds: 180, label: '3 min' },
  { seconds: 300, label: '5 min' },
] as const;

export const ASPECTS = [
  { value: '16:9', label: '16:9 (YouTube/web)' },
  { value: '9:16', label: '9:16 (Reels/Shorts)' },
  { value: '4:5', label: '4:5 (feed)' },
] as const;
export type Aspect = (typeof ASPECTS)[number]['value'];

/**
 * Saved brands live in the database (`brands` / `brand_versions`); a request's
 * `brand` is a brand's slug, or `custom`. `custom` ("Use my art direction", explainers only) is not a
 * saved brand: the video takes its whole look from the art direction.
 */
export type Brand = string;
export const CUSTOM_BRAND = 'custom';
export const CUSTOM_BRAND_LABEL = 'Use my art direction';
export const DEFAULT_BRAND: Brand = 'example';
/** Slugs a saved brand can never take. */
export const RESERVED_BRAND_SLUGS: readonly string[] = [CUSTOM_BRAND, 'new', 'jobs', 'sources', 'choices'];
export const MAX_BRAND_NAME = 60;
export const MAX_BRAND_CHANGES = 4000;

export const SCRIPT_MODES = [
  { value: 'word_for_word', label: 'Read it word for word' },
  { value: 'tighten', label: 'Tighten it up' },
  { value: 'production', label: "It's a full production script" },
] as const;
export type ScriptMode = (typeof SCRIPT_MODES)[number]['value'];

/** Longest art direction the explainer form takes. */
export const MAX_ART_DIRECTION_CHARS = 20_000;
/** Longest pasted explainer script (a production script with all its direction). */
export const MAX_SCRIPT_CHARS = 100_000;

/**
 * The house default voice: what owners (OWNER_EMAILS) start on when they haven't saved a default, and
 * what the voice list offers when ElevenLabs isn't connected. A stock ElevenLabs voice every account
 * has; change it to your team's own voice if you have one.
 */
export const DEFAULT_VOICE_ID = 'nPczCjzI2devNBz1zQrb';
export const DEFAULT_VOICE_NAME = 'Brian';

/** ElevenLabs voice_settings sent with every narration request for a voice that has a delivery profile. */
export interface VoiceSettings {
  stability: number;
  similarity_boost: number;
  style: number;
  use_speaker_boost: boolean;
}

/**
 * How a voice should deliver its lines. `direction` is an eleven_v4
 * audio tag put before the text of each request: a direction, never spoken, and never a caption word.
 * Voices without a profile send nothing extra, so ElevenLabs uses the voice's saved defaults.
 */
export interface VoiceDelivery {
  settings: VoiceSettings;
  direction?: string;
}

export const VOICE_DELIVERY: Record<string, VoiceDelivery> = {
  // An example profile for the house default voice: no extra style, and a calm, conversational read.
  // Add an entry for any voice whose saved defaults sound wrong for narration.
  [DEFAULT_VOICE_ID]: {
    settings: { stability: 0.5, similarity_boost: 0.8, style: 0, use_speaker_boost: true },
    direction: '[calm, relaxed, conversational]',
  },
};

export const deliveryFor = (voiceId: string): VoiceDelivery | null => VOICE_DELIVERY[voiceId] ?? null;
export const FRAMINGS = [
  { value: 'speaker', label: 'Speaker / camera', hint: 'The frame is cropped to vertical around the speaker.' },
  { value: 'slides', label: 'Slides / screen share', hint: 'The whole frame is fitted in, over a blurred copy, with captions below.' },
] as const;
export type Framing = (typeof FRAMINGS)[number]['value'];
export const DEFAULT_FRAMING: Framing = 'speaker';

/** Request statuses where a job is actively using the machine. These hold a MAX_CONCURRENT_JOBS slot. */
export const WORKING_STATUSES: readonly RequestStatus[] = ['planning', 'building', 'rendering'];
/** Request statuses with a live job session the app keeps watching. */
export const ACTIVE_STATUSES: readonly RequestStatus[] = [
  'planning',
  'waiting_for_approval',
  'building',
  'rendering',
  'ready_for_review',
];

export const DEFAULT_SHORTS_GUIDANCE = 'best 5–10';

export const UPLOAD_PURPOSES = ['explainer_asset', 'shorts_source', 'slides_deck', 'brand_asset'] as const;
export type UploadPurpose = (typeof UPLOAD_PURPOSES)[number];
/** What an asset row can be: an upload, or a slide image the app made from an uploaded deck. */
export const ASSET_PURPOSES = [...UPLOAD_PURPOSES, 'slide_image'] as const;
export type AssetPurpose = (typeof ASSET_PURPOSES)[number];

export const GB = 1024 * 1024 * 1024;
export const MB = 1024 * 1024;

export const UPLOAD_RULES: Record<
  UploadPurpose,
  { extensions: readonly string[]; maxBytes: number; maxFiles: number; minFiles: number; describe: string }
> = {
  explainer_asset: {
    extensions: ['png', 'jpg', 'jpeg', 'gif', 'webp', 'svg'],
    maxBytes: 50 * MB,
    maxFiles: 20,
    minFiles: 0,
    describe: 'images (PNG, JPG, GIF, WebP or SVG), up to 50 MB each',
  },
  shorts_source: {
    extensions: ['mp4', 'mov'],
    maxBytes: 10 * GB,
    maxFiles: 1,
    minFiles: 1,
    describe: 'one MP4 or MOV video, up to 10 GB',
  },
  slides_deck: {
    extensions: ['pdf', 'pptx'],
    maxBytes: 300 * MB,
    maxFiles: 1,
    minFiles: 1,
    describe: 'one PDF or PowerPoint (.pptx) deck, up to 300 MB',
  },
  brand_asset: {
    extensions: ['png', 'jpg', 'jpeg', 'gif', 'webp', 'svg', 'woff', 'woff2', 'ttf', 'otf'],
    maxBytes: 50 * MB,
    maxFiles: 20,
    minFiles: 0,
    describe: 'logos, reference images (PNG, JPG, GIF, WebP, SVG) or fonts (WOFF, WOFF2, TTF, OTF), up to 50 MB each',
  },
};

// ---------------------------------------------------------------- narrated slides

export const SLIDE_LOOKS = [
  { value: 'exact', label: 'Keep my slides exactly', hint: 'Your slides as they are, with gentle push-ins and crossfades.' },
  { value: 'redesign', label: 'Redesign in motion', hint: 'The deck and talk track become a full motion-designed explainer. You approve a storyboard first.' },
] as const;
export type SlideLook = (typeof SLIDE_LOOKS)[number]['value'];
export const DEFAULT_SLIDE_LOOK: SlideLook = 'exact';
/** Decks longer than this are refused (a narrated video of 60+ slides is a different project). */
export const MAX_SLIDES = 60;
/** A slide with no narration stays on screen this long, with music only. */
export const EMPTY_SLIDE_SECONDS = 3;
/** Rough speaking rate, for length estimates (narrated slides, and explainer scripts read word for word). */
export const WORDS_PER_SECOND = 2.5;


/** Chunk size for resumable uploads. Must stay well under Cloudflare's 100 MB per-request limit. */
export const UPLOAD_CHUNK_BYTES = 50 * MB;
