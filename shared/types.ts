import type { Aspect, AssetPurpose, Brand, Framing, RequestKind, RequestStatus, ScriptMode, SlideLook, VideoKind, WaitingFor } from './constants.js';

/** API payloads. Dates travel as ISO strings. */

export interface Me {
  email: string;
  name: string | null;
  avatarUrl: string | null;
}

export type MeResponse =
  /** `signOutUrl`: Cloudflare Access's logout page when signed in through Access; null for the dev login. */
  | { state: 'signed_in'; user: Me; devLogin: boolean; signOutUrl: string | null }
  | { state: 'signed_out'; devLogin: boolean };

export interface CreateExplainerInput {
  title: string;
  message: string;
  audience?: string;
  lengthSeconds: number;
  aspect: Aspect;
  brand: Brand;
  voiceId: string;
  voiceName?: string;
  captureUrl?: string;
  script?: string;
  scriptMode?: ScriptMode;
  /** Look-and-feel notes (palette, type, motion, sound, rules), written to the job's art_direction.md. */
  artDirection?: string;
  skipStoryboard: boolean;
  uploadIds: string[];
}

export interface CreateShortsInput {
  title: string;
  guidance?: string;
  brand: Brand;
  framing: Framing;
  uploadIds: string[];
}

export interface CreateNarratedSlidesInput {
  title: string;
  look: SlideLook;
  voiceId: string;
  voiceName?: string;
  aspect: Aspect;
  captions: boolean;
  music: boolean;
  /** One narration per slide, in slide order. An empty string means "music only for 3 seconds". */
  talkTrack: string[];
  /** A saved brand's slug. Optional: DEFAULT_BRAND when left out. */
  brand?: Brand;
  /** The one uploaded deck. */
  uploadIds: string[];
}

/** One slide of an uploaded deck, as the form shows it. */
export interface DeckSlideDto {
  slide: number;
  imageUrl: string;
  /** Speaker notes from a .pptx, used to pre-fill the slide's narration box. */
  notes: string;
}

export interface DeckDto {
  uploadId: string;
  source: 'pdf' | 'pptx';
  slides: DeckSlideDto[];
}

/** A voice in the ElevenLabs account. */
export interface VoiceDto {
  id: string;
  name: string;
  category: string | null;
  previewUrl: string | null;
}

export interface VoicesResponse {
  voices: VoiceDto[];
  /** Set when the live list couldn't be loaded; the default voice is still offered. */
  error: string | null;
}

/**
 * The voice a person's forms start on: their own saved default (`saved: true`), or for
 * OWNER_EMAILS with none saved the house default voice (`saved: false`). Null = choose one every time.
 */
export interface DefaultVoiceDto {
  id: string;
  name: string | null;
  saved: boolean;
}

/** GET /api/voices: the account's voices plus the signed-in person's default. */
export interface VoiceListResponse extends VoicesResponse {
  defaultVoice: DefaultVoiceDto | null;
}

export interface CommentDto {
  id: number;
  message: string;
  author: { email: string; name: string | null } | null;
  createdAt: string;
}

export interface GalleryItemDto {
  deliverableId: number;
  requestId: string;
  kind: RequestKind;
  title: string;
  label: string;
  version: number;
  requester: { email: string; name: string | null };
  url: string;
  downloadUrl: string;
  thumbnailUrl: string | null;
  durationSeconds: number | null;
  approvedAt: string | null;
  /** Sent to owners only, on owners' requests. Never present for teammates. */
  private?: boolean;
}

export interface AlertDto {
  id: number;
  kind: string;
  message: string;
  requestId: string | null;
  createdAt: string;
}

export interface RequestSummary {
  id: string;
  kind: RequestKind;
  title: string;
  status: RequestStatus;
  queuePosition: number | null;
  needsAction: boolean;
  requester: { email: string; name: string | null };
  /** Made through the MCP server: a service token's label, or "MCP connector". Null = the web app. */
  createdVia: string | null;
  thumbnailUrl: string | null;
  createdAt: string;
  updatedAt: string;
  /** An edit of the approved video in progress: version `fromVersion` stays approved meanwhile. */
  revision: { fromVersion: number; summary: string; requestedAt: string } | null;
  /**
   * Present only for owners (OWNER_EMAILS) viewing an owner's request: whether it's hidden from the
   * team. Its presence is what shows the Private / Make public switch.
   */
  private?: boolean;
}

export interface AssetDto {
  id: number;
  purpose: AssetPurpose;
  originalName: string;
  mimeType: string;
  sizeBytes: number;
  url: string;
}

export interface EventDto {
  id: number;
  type: string;
  message: string;
  actor: { email: string; name: string | null } | null;
  createdAt: string;
}

export interface RequestDetail extends RequestSummary {
  message: string | null;
  audience: string | null;
  lengthSeconds: number | null;
  aspect: string | null;
  brand: string;
  /** The saved brand's name (kept even after it's retired), or null for `custom`. */
  brandName: string | null;
  /** Videos: the brand version pinned at submit. Brand jobs: the version an edit started from. */
  brandVersion: number | null;
  /** Brand jobs: "start from a finished video". */
  sourceRequestId: string | null;
  voiceId: string | null;
  voiceName: string | null;
  captureUrl: string | null;
  script: string | null;
  scriptMode: string | null;
  artDirection: string | null;
  skipStoryboard: boolean;
  guidance: string | null;
  framing: string | null;
  look: string | null;
  captions: boolean | null;
  music: boolean | null;
  talkTrack: { slide: number; text: string; imageUrl: string | null }[] | null;
  stage: string | null;
  activity: string | null;
  waitingFor: string | null;
  error: string | null;
  /** Approved, its session closed, and not a brand job: "Request changes" can make a new version. */
  canRequestChanges: boolean;
  assets: AssetDto[];
  events: EventDto[];
  comments: CommentDto[];
  review: ReviewDto;
}

export interface DeliverableDto {
  id: number;
  version: number;
  label: string;
  url: string;
  downloadUrl: string;
  thumbnailUrl: string | null;
  durationSeconds: number | null;
  sizeBytes: number | null;
  approved: boolean;
}

export interface MomentDto {
  id: string;
  title: string;
  start: number;
  end: number;
  hook: string | null;
  excerpt: string | null;
}

/** What the approval and review panels show. */
export interface ReviewDto {
  waitingFor: WaitingFor | null;
  /** The version the job is on (status.json `version`). */
  version: number | null;
  plan: { script: string | null; storyboard: string | null } | null;
  moments: MomentDto[] | null;
  question: string | null;
  /** Every delivered video, newest version first. */
  deliverables: DeliverableDto[];
  /** Zip of a shorts version: "Download all". */
  zipUrl: string | null;
}

export type ActionInput =
  | { type: 'approve_plan'; comment?: string }
  | { type: 'change_plan'; comment: string }
  | { type: 'approve_clips'; drop: string[]; comment?: string }
  | { type: 'change_clips'; comment: string }
  | { type: 'approve_final' }
  /** `slides` (narrated slides): slide number → its new narration. */
  | { type: 'change_final'; comment?: string; perClip?: Record<string, string>; slides?: Record<string, string> }
  /** Changes to an approved video: same payload as change_final; makes the next version. */
  | { type: 'change_approved'; comment?: string; perClip?: Record<string, string>; slides?: Record<string, string> }
  | { type: 'answer'; text: string }
  | { type: 'retry' }
  | { type: 'cancel' };

// ---------------------------------------------------------------- saved brands

/** A brand a form (or an MCP agent) can pick: active, with at least one approved version. */
export interface BrandChoice {
  slug: string;
  name: string;
  official: boolean;
  /** Which kinds of video it works for. Shorts need a captions style. */
  kinds: VideoKind[];
  /** Sent only to owners, only when true: everyone else never receives private brands at all. */
  private?: true;
}

export interface BrandSampleDto {
  label: string;
  url: string;
}

export interface BrandVersionDto {
  id: number;
  version: number;
  frameMd: string;
  captions: { font: string; text: string; highlight: string } | null;
  samples: BrandSampleDto[];
  sourceNotes: string | null;
  createdBy: { email: string; name: string | null } | null;
  /** The brand job that made it (its request page), null for the imported originals. */
  requestId: string | null;
  createdAt: string;
  /** Files that come with it (logos, fonts), by name. */
  files: string[];
}

/** The brand job currently making or editing a brand, if any. */
export interface BrandJobDto {
  requestId: string;
  status: RequestStatus;
  activity: string | null;
  waitingFor: WaitingFor | null;
}

export interface BrandSummaryDto {
  slug: string;
  name: string;
  official: boolean;
  retired: boolean;
  createdBy: { email: string; name: string | null } | null;
  currentVersion: number | null;
  /** The current version's first sample still. */
  coverUrl: string | null;
  kinds: VideoKind[];
  job: BrandJobDto | null;
  canEdit: boolean;
  updatedAt: string;
  /** Owners only (the field is left out for everyone else): whether only owners can see it. */
  private?: boolean;
}

export interface BrandDetailDto extends BrandSummaryDto {
  /** Newest first. */
  versions: BrandVersionDto[];
  /** Only owners (OWNER_EMAILS) can make a brand official. */
  canSetOfficial: boolean;
  /** Owners only, on brands no teammate made: the Private / Make public switch. */
  canSetPrivate?: boolean;
}

export interface CreateBrandInput {
  name: string;
  websiteUrl?: string;
  artDirection?: string;
  /** Logos, reference images and fonts (upload purpose brand_asset). */
  uploadIds: string[];
  /** "Start from a finished video": a request whose frame.md becomes the starting point. */
  sourceRequestId?: string;
}

export interface EditBrandInput {
  /** What should change, in plain words. */
  changes: string;
  websiteUrl?: string;
  uploadIds: string[];
}

/** A finished video whose look a new brand can start from. */
export interface BrandSourceDto {
  requestId: string;
  title: string;
  brand: string;
  createdAt: string;
}
