// The files a job session starts from (spec §4.2 step 3). The explainer brief matches the Phase 0
// test job that ran successfully (test-explainer-001's BRIEF.md); the shorts brief is what
// runner/scripts/shorts.mjs reads. The first message is the format runner/CLAUDE.md expects.

import { CUSTOM_BRAND, DEFAULT_SHORTS_GUIDANCE, EMPTY_SLIDE_SECONDS, WORDS_PER_SECOND, deliveryFor, type Framing } from '../../shared/constants.js';
import { readScript } from '../../shared/narration.js';
import type { TalkTrackEntry } from '../../shared/schema.js';

/** Aspect → HyperFrames destination and pixel size. */
export const ASPECT_TARGETS: Record<string, { destination: string; size: string }> = {
  '16:9': { destination: 'youtube', size: '1920x1080' },
  '9:16': { destination: 'reels', size: '1080x1920' },
  '4:5': { destination: 'facebook', size: '1080x1350' },
};

export const VOICE_MODEL = 'eleven_v4';

export interface ExplainerBriefInput {
  jobId: string;
  title: string;
  message: string;
  audience: string | null;
  lengthSeconds: number;
  aspect: string;
  brand: string;
  /** The saved brand's name and pinned version, copied to JOB_DIR/brand/ (absent for `custom`). */
  brandName?: string | null;
  brandVersion?: number | null;
  voiceId: string;
  voiceName: string | null;
  captureUrl: string | null;
  script: string | null;
  scriptMode: string | null;
  /** True when the request has art direction (written to JOB_DIR/art_direction.md). */
  hasArtDirection?: boolean;
  skipStoryboard: boolean;
  requester: { name: string | null; email: string };
  /** Paths relative to the job folder, e.g. assets/01-screenshot.png. */
  assetPaths: string[];
  /** Extra lines for the Notes section. */
  extraNotes?: string[];
}

/** A YAML double-quoted scalar (JSON strings are valid YAML). */
const q = (s: string) => JSON.stringify(s.replace(/\s+/g, ' ').trim());

/**
 * The skill's VO_MODE. A production script is `verbatim` too (its narration is read word for word);
 * `script_format: production` in the brief says which lines are narration. The skill only knows
 * verbatim and restructured, so a new vo_mode value would leave it guessing.
 */
export function voModeFor(script: string | null, scriptMode: string | null): 'verbatim' | 'restructured' | 'none' {
  if (!script?.trim()) return 'none';
  return scriptMode === 'tighten' ? 'restructured' : 'verbatim';
}

/** narration.txt: the app's reading of a production script's narration, one scene per paragraph. */
export function narrationText(passages: string[]): string {
  return `${passages.map((p, i) => `Scene ${i + 1}: ${p}`).join('\n\n')}\n`;
}

/** Front-matter lines naming the job's brand folder (runner/CLAUDE.md "Brand"). */
function brandLines(brand: string, version: number | null | undefined): string[] {
  if (brand === CUSTOM_BRAND || !version) return [];
  return ['brand_dir: brand', `brand_version: ${version}`];
}

/**
 * The voice's delivery profile as front-matter lines (runner/scripts/voice.mjs reads them), so a profile
 * change never needs a runner change and the job records what it was voiced with. None for other voices.
 */
export function voiceDeliveryLines(voiceId: string): string[] {
  const d = deliveryFor(voiceId);
  if (!d) return [];
  return [`voice_settings: ${JSON.stringify(d.settings)}`, ...(d.direction ? [`voice_direction: ${JSON.stringify(d.direction)}`] : [])];
}

function requesterLine(r: { name: string | null; email: string }): string {
  return r.name ? `${r.name} (${r.email})` : r.email;
}

export function buildExplainerBrief(b: ExplainerBriefInput): string {
  const target = ASPECT_TARGETS[b.aspect];
  if (!target) throw new Error(`Unknown aspect: ${b.aspect}`);
  const voMode = voModeFor(b.script, b.scriptMode);
  const production = voMode === 'verbatim' && b.scriptMode === 'production';
  const custom = b.brand === CUSTOM_BRAND;
  const brandName = b.brandName ?? b.brand;
  const voice = `ElevenLabs ${b.voiceName ?? 'voice'} (${b.voiceId}), model ${VOICE_MODEL}`;

  const intent = [
    `Video Studio request "${b.title.trim()}" (job ${b.jobId}).`,
    b.message.trim(),
    b.audience?.trim() ? `Audience: ${b.audience.trim()}.` : null,
  ]
    .filter(Boolean)
    .join(' ');

  const assets = b.assetPaths.length
    ? b.assetPaths.map((p) => `- ${p}`)
    : custom
      ? ['- (none uploaded — follow the art direction; no saved brand logo)']
      : [`- (none uploaded — use the ${brandName} brand frame and its logos in brand/logos/, else the official-source logo)`];

  const notes = [`- Requested by: ${requesterLine(b.requester)}`];
  if (production) {
    const reading = readScript(b.script, b.scriptMode);
    notes.push(
      '- user_script.txt is a full production script. Read ONLY its narration lines (the passages labelled VO:, Voiceover: or Narrator:), word for word and in order: never trim, reword, reorder or summarise them. Everything else in it (on-screen notes, look and motion, sound, editing and claim rules) is art direction: follow it, never speak it.',
      `- narration.txt is the app's own reading of those narration lines (${reading?.passages.length ?? 0} scenes, ${reading?.words ?? 0} words), to check your reading against. user_script.txt is the source; if they differ, say so on the plan.`,
    );
  } else if (voMode === 'verbatim') {
    notes.push('- Script is in user_script.txt and is read word for word.');
  }
  if (voMode === 'verbatim') notes.push('- The length above is worked out from the narration. If they disagree, the narration wins: never cut words to hit the length.');
  if (voMode === 'restructured') notes.push('- Script is in user_script.txt. Tighten it up; keep its meaning and key phrases.');
  if (b.hasArtDirection) notes.push("- Art direction (look and feel) is in art_direction.md. Follow it.");
  if (custom) {
    const from = [b.hasArtDirection && 'art_direction.md', production && "the script's own direction"].filter(Boolean).join(' and ');
    notes.push(`- Brand: custom. This video doesn't use a saved brand: no saved brand's branding, logos or colours. Take the whole look from ${from || 'the brief'}.`);
  }
  if (b.captureUrl) notes.push(`- Capture this page for the product visuals: ${b.captureUrl}`);
  if (b.skipStoryboard) notes.push('- The requester skipped the storyboard stop: go straight to the final render.');
  for (const n of b.extraNotes ?? []) notes.push(`- ${n}`);

  return [
    '---',
    'workflow: product-launch-video',
    'flow: automation',
    `storyboard: ${b.skipStoryboard ? 'no' : 'yes'}`,
    `brand: ${b.brand}`,
    ...brandLines(b.brand, b.brandVersion),
    `message: ${q(b.message)}`,
    `destination: ${target.destination}`,
    `aspect: ${target.size}`,
    'language: en',
    `length: ${b.lengthSeconds}s`,
    'angle: feature-reveal',
    `vo_mode: ${voMode}`,
    ...(production ? ['script_format: production'] : []),
    `capture: ${b.captureUrl ?? 'none'}`,
    `voice: ${q(voice)}`,
    `voice_id: ${b.voiceId}`,
    `voice_model: ${VOICE_MODEL}`,
    ...voiceDeliveryLines(b.voiceId),
    '---',
    '',
    '## Intent',
    '',
    intent,
    '',
    '## Assets',
    '',
    ...assets,
    '',
    '## Notes',
    '',
    ...notes,
    '',
  ].join('\n');
}

export interface ShortsBriefInput {
  jobId: string;
  title: string;
  brand: string;
  brandVersion?: number | null;
  framing: Framing;
  /** The source video's path inside the job folder, e.g. source/webinar.mp4. */
  sourcePath: string;
  guidance: string | null;
  requester: { name: string | null; email: string };
}

/** BRIEF.md for webinar → shorts (runner/CLAUDE.md "Shorts"). */
export function buildShortsBrief(b: ShortsBriefInput): string {
  return [
    '---',
    'workflow: shorts',
    `framing: ${b.framing}`,
    `brand: ${b.brand}`,
    ...brandLines(b.brand, b.brandVersion),
    `source: ${q(b.sourcePath)}`,
    'aspect: 1080x1920',
    'captions: yes',
    '---',
    '',
    '## Intent',
    '',
    `Video Studio request "${b.title.trim()}" (job ${b.jobId}). Find the strongest standalone moments in the recording and turn each into a captioned vertical short.`,
    '',
    '## Guidance',
    '',
    b.guidance?.trim() || DEFAULT_SHORTS_GUIDANCE,
    '',
    '## Notes',
    '',
    `- Requested by: ${requesterLine(b.requester)}`,
    b.framing === 'slides'
      ? '- Framing: slides. Keep the whole frame visible (fitted over a blurred copy) so no slide text is cut off.'
      : '- Framing: speaker. Crop to 9:16 around the person speaking.',
    '',
  ].join('\n');
}

export interface NarratedSlidesBriefInput {
  jobId: string;
  title: string;
  brand: string;
  brandVersion?: number | null;
  aspect: string;
  voiceId: string;
  voiceName: string | null;
  captions: boolean;
  music: boolean;
  slideCount: number;
  requester: { name: string | null; email: string };
}

/** BRIEF.md for "Keep my slides exactly" (spec §4.3b step 2; runner/CLAUDE.md "Narrated slides"). */
export function buildNarratedSlidesBrief(b: NarratedSlidesBriefInput): string {
  const target = ASPECT_TARGETS[b.aspect];
  if (!target) throw new Error(`Unknown aspect: ${b.aspect}`);
  const last = String(b.slideCount).padStart(2, '0');
  return [
    '---',
    'workflow: narrated-slides',
    `brand: ${b.brand}`,
    ...brandLines(b.brand, b.brandVersion),
    `format: ${q(b.aspect)}`,
    `aspect: ${target.size}`,
    `slides: ${b.slideCount}`,
    `voice: ${q(`ElevenLabs ${b.voiceName ?? 'voice'} (${b.voiceId}), model ${VOICE_MODEL}`)}`,
    `voice_id: ${b.voiceId}`,
    `voice_model: ${VOICE_MODEL}`,
    ...voiceDeliveryLines(b.voiceId),
    `captions: ${b.captions ? 'yes' : 'no'}`,
    `music: ${b.music ? 'yes' : 'no'}`,
    '---',
    '',
    '## Intent',
    '',
    `Video Studio request "${b.title.trim()}" (job ${b.jobId}). Turn the requester's slide deck into a narrated video: each slide stays on screen exactly as long as its narration plus a short breath, with gentle push-ins and crossfades. No plan approval: the slides and the talk track are the plan.`,
    '',
    '## Files',
    '',
    `- slides/01.png … slides/${last}.png: the deck, one image per slide, 1920 px wide`,
    `- talk-track.json: the narration for each slide. An empty text means ${EMPTY_SLIDE_SECONDS} seconds on screen with music only.`,
    '',
    '## Notes',
    '',
    `- Requested by: ${requesterLine(b.requester)}`,
    b.aspect === '16:9' ? '- Format 16:9: the slides fill the frame.' : `- Format ${b.aspect}: fit each slide over a blurred copy of itself.`,
    '',
  ].join('\n');
}

/** talk-track.json, the one source of each slide's narration (the session updates it on changes). */
export function talkTrackJson(track: TalkTrackEntry[]): string {
  return `${JSON.stringify({ slides: track.map((t) => ({ slide: t.slide, image: `slides/${String(t.slide).padStart(2, '0')}.png`, text: t.text })) }, null, 2)}\n`;
}

/** The talk track read word for word, for the "Redesign in motion" explainer (user_script.txt). */
export function joinTalkTrack(track: TalkTrackEntry[]): string {
  return track
    .map((t) => t.text.trim())
    .filter(Boolean)
    .join('\n\n');
}

/** A rough video length for the redesign brief: speaking time plus a beat per slide. */
export function estimateSeconds(track: TalkTrackEntry[]): number {
  const words = track.reduce((n, t) => n + (t.text.trim() ? t.text.trim().split(/\s+/).length : 0), 0);
  const empty = track.filter((t) => !t.text.trim()).length;
  return Math.max(15, Math.round(words / WORDS_PER_SECOND + track.length + empty * EMPTY_SLIDE_SECONDS));
}

export interface BrandBriefInput {
  jobId: string;
  brandName: string;
  slug: string;
  /** Editing: the version JOB_DIR/brand/ was copied from. Null for a new brand. */
  baseVersion: number | null;
  /** Editing: what should change. */
  changes: string | null;
  websiteUrl: string | null;
  hasArtDirection: boolean;
  /** A finished video's frame.md was copied to JOB_DIR/brand/frame.md as the starting point. */
  startFrom: { requestId: string; title: string } | null;
  /** Uploaded logos, fonts and reference images, relative to the job folder (sources/…). */
  sourcePaths: string[];
  requester: { name: string | null; email: string };
}

/** BRIEF.md for making or editing a saved brand (runner/CLAUDE.md "Brands"). Stills only, no voice. */
export function buildBrandBrief(b: BrandBriefInput): string {
  const editing = b.baseVersion != null;
  const sources: string[] = [];
  if (editing) sources.push(`- brand/: version ${b.baseVersion} of ${b.brandName} (frame.md, captions.json, logos/, fonts/). Start from it and change only what's asked.`);
  if (b.startFrom) sources.push(`- brand/frame.md: copied from the finished video "${b.startFrom.title}" (job ${b.startFrom.requestId}). Start from its look.`);
  if (b.websiteUrl) sources.push(`- Website: ${b.websiteUrl} (capture it for colours, type and logo).`);
  if (b.hasArtDirection) sources.push('- art_direction.md: written art direction. Follow it.');
  for (const p of b.sourcePaths) sources.push(`- ${p}`);
  if (!sources.length) sources.push('- (none — make a clean, neutral brand from the name)');
  return [
    '---',
    'workflow: brand',
    `brand: ${b.slug}`,
    `brand_name: ${q(b.brandName)}`,
    `mode: ${editing ? 'edit' : 'new'}`,
    ...(editing ? [`base_version: ${b.baseVersion}`] : []),
    `capture: ${b.websiteUrl ?? 'none'}`,
    'samples: cover, data, quote, cta',
    '---',
    '',
    '## Intent',
    '',
    editing
      ? `Video Studio brand edit for "${b.brandName}" (job ${b.jobId}). Revise the saved brand as asked below, then show sample stills for approval.`
      : `Video Studio new brand "${b.brandName}" (job ${b.jobId}). Build a saved brand from the sources below, then show sample stills for approval.`,
    '',
    ...(editing ? ['## Changes requested', '', b.changes?.trim() || '(none given)', ''] : []),
    '## Sources',
    '',
    ...sources,
    '',
    '## Notes',
    '',
    `- Requested by: ${requesterLine(b.requester)}`,
    '- Stills only: no voiceover, music or video render (no ElevenLabs spend).',
    '',
  ].join('\n');
}

export interface StartMessageInput {
  kind: 'explainer' | 'shorts' | 'narrated-slides' | 'brand';
  jobId: string;
  jobDir: string;
  framing?: Framing | null;
  /** Set when the session runs on another Mac: it does its media work on this host (runner/CLAUDE.md). */
  mediaHost?: string | null;
  notes: string;
}

export function buildStartMessage(m: StartMessageInput): string {
  const head = ['[Video Studio] NEW JOB', `KIND: ${m.kind}`, `JOB_ID: ${m.jobId}`, `JOB_DIR: ${m.jobDir}`];
  if (m.kind === 'shorts') head.push(`FRAMING: ${m.framing ?? 'speaker'}`);
  if (m.mediaHost) head.push(`MEDIA_HOST: ${m.mediaHost}`);
  return [
    ...head,
    '',
    "Follow this project's CLAUDE.md (the runner rules) exactly. Start by writing status.json.",
    '',
    `Requester notes: ${m.notes.trim() || 'none'}`,
  ].join('\n');
}

export interface RevisionMessageInput {
  kind: 'explainer' | 'shorts' | 'narrated-slides';
  jobId: string;
  jobDir: string;
  framing?: Framing | null;
  mediaHost?: string | null;
  approvedVersion: number;
  newVersion: number;
  /** The CHANGES message exactly as it would be relayed at final review (it carries the approval id). */
  change: string;
}

/**
 * The first message of a session that edits an approved video (runner/CLAUDE.md "Revisions of
 * approved videos"): the job folder is kept, the change is the one a CHANGES message would carry.
 */
export function buildRevisionMessage(m: RevisionMessageInput): string {
  const head = ['[Video Studio] REVISION', `KIND: ${m.kind}`, `JOB_ID: ${m.jobId}`, `JOB_DIR: ${m.jobDir}`];
  if (m.kind === 'shorts') head.push(`FRAMING: ${m.framing ?? 'speaker'}`);
  if (m.mediaHost) head.push(`MEDIA_HOST: ${m.mediaHost}`);
  head.push(`APPROVED_VERSION: ${m.approvedVersion}`, `NEW_VERSION: ${m.newVersion}`);
  return [
    ...head,
    '',
    `Version ${m.approvedVersion} of this job was approved and its session closed. Make version ${m.newVersion} with the change below. Follow "Revisions of approved videos" in this project's CLAUDE.md exactly. Start by writing status.json.`,
    '',
    m.change,
  ].join('\n');
}

export interface ContinueMessageInput {
  kind: StartMessageInput['kind'];
  jobId: string;
  jobDir: string;
  framing?: Framing | null;
  mediaHost?: string | null;
  /** The last APPROVAL / CHANGES / ANSWER relayed to the job, when status.json doesn't list its id as handled. */
  pending?: string | null;
}

/**
 * Retry's message (runner/CLAUDE.md "Messages from the app"). It names the job and repeats the last relayed
 * message because Mission Control can revive a session without its conversation (a login expiry, a usage-limit
 * pause): a bare CONTINUE then left it with no job and no change to make, and it did nothing.
 */
export function buildContinueMessage(m: ContinueMessageInput): string {
  const head = ['[Video Studio] CONTINUE', `KIND: ${m.kind}`, `JOB_ID: ${m.jobId}`, `JOB_DIR: ${m.jobDir}`];
  if (m.kind === 'shorts') head.push(`FRAMING: ${m.framing ?? 'speaker'}`);
  if (m.mediaHost) head.push(`MEDIA_HOST: ${m.mediaHost}`);
  const lines = [
    ...head,
    '',
    "You were interrupted, and this session may have lost its memory of the job: the job above is yours. Follow this project's CLAUDE.md (the runner rules) for it exactly. Read status.json, BRIEF.md and the files on disk to see where you are, then pick up where you left off.",
  ];
  if (m.pending) {
    lines.push(
      '',
      "The last message the app sent this job is repeated below, exactly as it was sent. If its id is already in handled_approvals, it was handled: don't act on it again. Otherwise act on it now.",
      '',
      m.pending,
    );
  }
  return lines.join('\n');
}

export function sessionName(title: string, jobId: string, prefix = 'Video'): string {
  const t = title.replace(/\s+/g, ' ').trim();
  const max = 120 - `${prefix}:  (${jobId})`.length;
  return `${prefix}: ${t.length > max ? `${t.slice(0, max - 1)}…` : t} (${jobId})`;
}

export function explainerNotes(b: { requester: { name: string | null; email: string } }): string {
  return `Requested by ${requesterLine(b.requester)} through Video Studio. Everything else is in BRIEF.md.`;
}

export function shortsNotes(b: { requester: { name: string | null; email: string }; guidance: string | null }): string {
  const g = b.guidance?.trim();
  return `Requested by ${requesterLine(b.requester)}. Guidance: ${g || 'best 5–10'}`;
}
