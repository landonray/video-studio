import {
  ASPECTS,
  CUSTOM_BRAND,
  FRAMINGS,
  EXPLAINER_LENGTHS,
  MAX_ART_DIRECTION_CHARS,
  MAX_SCRIPT_CHARS,
  MAX_SLIDES,
  SLIDE_LOOKS,
  SCRIPT_MODES,
  MAX_BRAND_CHANGES,
  MAX_BRAND_NAME,
  UPLOAD_PURPOSES,
  UPLOAD_RULES,
  type UploadPurpose,
} from './constants.js';
import { formatLength, MAX_EXPLAINER_SECONDS, readScript } from './narration.js';
import type { BrandChoice, CreateBrandInput, CreateExplainerInput, CreateNarratedSlidesInput, CreateShortsInput, EditBrandInput } from './types.js';

export function fileExtension(filename: string): string {
  const dot = filename.lastIndexOf('.');
  return dot === -1 ? '' : filename.slice(dot + 1).toLowerCase();
}

/**
 * Checks one file before its upload starts. Returns a plain-English problem, or null if it's fine.
 * Runs in the browser (instant feedback) and on the server (the real gate).
 */
export function validateUploadFile(
  purpose: string | null | undefined,
  filename: string | null | undefined,
  sizeBytes: number | null | undefined,
): string | null {
  if (!purpose || !(UPLOAD_PURPOSES as readonly string[]).includes(purpose)) return 'Unknown upload type.';
  const rules = UPLOAD_RULES[purpose as UploadPurpose];
  if (!filename || !filename.trim()) return 'The file has no name.';
  if (!rules.extensions.includes(fileExtension(filename))) {
    return `"${filename}" isn't allowed here. Upload ${rules.describe}.`;
  }
  if (sizeBytes == null || !Number.isFinite(sizeBytes) || sizeBytes <= 0) return `"${filename}" is empty.`;
  if (sizeBytes > rules.maxBytes) return `"${filename}" is too big. Upload ${rules.describe}.`;
  return null;
}

export function validateUploadCount(purpose: UploadPurpose, count: number): string | null {
  const rules = UPLOAD_RULES[purpose];
  const one = ({ shorts_source: 'source video', slides_deck: 'deck' } as Record<string, string>)[purpose];
  if (count < rules.minFiles) return one ? `Upload the ${one}.` : 'Add at least one file.';
  if (count > rules.maxFiles) return one ? `Upload just one ${one}.` : `Up to ${rules.maxFiles} files, please.`;
  return null;
}

type Errors = Record<string, string>;

function isHttpUrl(value: string): boolean {
  try {
    const u = new URL(value);
    return u.protocol === 'http:' || u.protocol === 'https:';
  } catch {
    return false;
  }
}

export const NO_NARRATION_FOUND =
  'No narration lines found. In a full production script, start each spoken passage with "VO:", "Voiceover:" or "Narrator:" on its own line; everything else is treated as direction. Or choose "Read it word for word".';

/**
 * The brand check shared by the three forms. `brands` is the list of active brands (from the database
 * on the server, from /api/brands in the browser); while the browser is still loading it, it's
 * undefined and any non-empty value passes (the server is the real gate).
 */
function brandError(brand: unknown, kind: 'explainer' | 'shorts' | 'narrated_slides', brands: BrandChoice[] | undefined): string | null {
  if (kind === 'explainer' && brand === CUSTOM_BRAND) return null;
  if (typeof brand !== 'string' || !brand.trim()) return 'Pick a brand.';
  if (!brands) return null;
  const b = brands.find((x) => x.slug === brand);
  if (!b) return "That brand isn't available (it may have been retired). Pick another.";
  if (!b.kinds.includes(kind)) return `${b.name} has no captions style yet, so it can't be used for shorts. Pick another brand, or edit ${b.name} to add one.`;
  return null;
}

export function validateExplainerInput(input: Partial<CreateExplainerInput>, brands?: BrandChoice[]): Errors {
  const errors: Errors = {};
  if (!input.title?.trim()) errors.title = 'Give the video a title.';
  if (!input.message?.trim()) errors.message = "Say what the video is for.";
  if (!ASPECTS.some((a) => a.value === input.aspect)) errors.aspect = 'Pick a format.';
  const brandProblem = brandError(input.brand, 'explainer', brands);
  if (brandProblem) errors.brand = brandProblem;
  if (!input.voiceId?.trim()) errors.voiceId = 'Pick a voice.';
  const url = input.captureUrl?.trim();
  const script = input.script?.trim();
  if (!url && !script) errors.source = 'Give a URL to capture, a script, or both.';
  if (url && !isHttpUrl(url)) errors.captureUrl = 'That URL should start with http:// or https://.';
  if (script && !SCRIPT_MODES.some((m) => m.value === input.scriptMode)) {
    errors.scriptMode = 'Choose how to use the script.';
  }
  // A script read word for word sets the length itself; otherwise the length comes from the picker.
  const reading = errors.scriptMode ? null : readScript(script, input.scriptMode);
  if (script && script.length > MAX_SCRIPT_CHARS) {
    errors.script = `Keep the script under ${MAX_SCRIPT_CHARS.toLocaleString('en-US')} characters.`;
  } else if (reading && !reading.passages.length) {
    errors.script = NO_NARRATION_FOUND;
  } else if (reading && reading.seconds > MAX_EXPLAINER_SECONDS) {
    errors.script = `This script runs about ${formatLength(reading.seconds)}. Explainers can be up to ${MAX_EXPLAINER_SECONDS / 60} minutes: trim the narration or split it into two videos.`;
  }
  if (!reading && !EXPLAINER_LENGTHS.some((l) => l.seconds === input.lengthSeconds)) errors.lengthSeconds = 'Pick a length.';
  const art = input.artDirection?.trim() ?? '';
  if (art.length > MAX_ART_DIRECTION_CHARS) {
    errors.artDirection = `Keep the art direction under ${MAX_ART_DIRECTION_CHARS.toLocaleString('en-US')} characters.`;
  } else if (input.brand === CUSTOM_BRAND && !art && !(script && input.scriptMode === 'production')) {
    errors.artDirection = 'Describe the look here (or paste a full production script) when the video uses your own art direction.';
  }
  const countError = validateUploadCount('explainer_asset', input.uploadIds?.length ?? 0);
  if (countError) errors.uploads = countError;
  return errors;
}

export function validateShortsInput(input: Partial<CreateShortsInput>, brands?: BrandChoice[]): Errors {
  const errors: Errors = {};
  if (!input.title?.trim()) errors.title = 'Give the batch a title.';
  const brandProblem = brandError(input.brand, 'shorts', brands);
  if (brandProblem) errors.brand = brandProblem;
  if (!FRAMINGS.some((f) => f.value === input.framing)) errors.framing = "Say what's in the recording.";
  const countError = validateUploadCount('shorts_source', input.uploadIds?.length ?? 0);
  if (countError) errors.uploads = countError;
  return errors;
}

/**
 * Splits a pasted script into per-slide passages (spec §3.4b). Slides are found by, in order:
 *   1. "Slide 3:" lines (any case, optional text after the colon, also "## Slide 3"), and "---" lines
 *      that start the next slide;
 *   2. otherwise numbered Markdown headings, e.g. "### 3 · Why it matters" or "## 3. Pricing": the
 *      number is the slide. Text before the first one (a title, date, notes) and under unnumbered
 *      headings ("## Part 2 · …") is not narration and is dropped;
 *   3. otherwise, when the script has exactly one Markdown heading per slide at some level, those
 *      headings in order.
 * Narration is cleaned for speaking: a whole italic sentence ("*Pause.*") is a stage direction and is
 * removed; other **bold** / *italic* markers keep their words. `found` is false when no slide markers
 * were recognised, in which case all the text goes to slide 1.
 */
export function splitTalkTrackDetailed(script: string, slideCount: number): { texts: string[]; found: boolean } {
  const lines = script.replace(/\r\n?/g, '\n').split('\n');
  const out: string[][] = Array.from({ length: slideCount }, () => []);
  const finish = (found: boolean) => ({ texts: out.map((l) => cleanNarration(l.join('\n'))), found });
  const put = (i: number, line: string) => {
    if (i >= 0 && i < slideCount) out[i].push(line);
  };

  // 1. "Slide 3:" / "Slide 3 -" / "## Slide 3" / a bare "Slide 3" line. "Slide 3 shows…" is narration, not a marker.
  const marker = /^\s*(?:#+\s*)?\**slide\s+(\d+)\**\s*(?:[:.)\-–—]\**\s*(.*)|$)/i;
  const rule = /^\s*-{3,}\s*$/;
  if (lines.some((l) => marker.test(l) || rule.test(l))) {
    let current = 0;
    for (const line of lines) {
      const m = marker.exec(line);
      if (m) {
        current = Number(m[1]) - 1;
        if (m[2]?.trim()) put(current, m[2].trim());
      } else if (rule.test(line)) current += 1;
      else put(current, line);
    }
    return finish(true);
  }

  const heading = /^\s{0,3}(#{1,6})\s+(.*?)\s*#*\s*$/;
  // 2. Numbered headings: "### 3 · Title", "## 3. Title", "# 3) Title", "### 3 — Title", "### 3".
  const numbered = /^\**(\d{1,3})\**\s*(?:[·.:)\-–—|]|\s|$)/;
  if (lines.some((l) => numbered.test(heading.exec(l)?.[2] ?? ''))) {
    let current = -1;
    for (const line of lines) {
      const h = heading.exec(line);
      if (h) {
        const n = numbered.exec(h[2]);
        current = n ? Number(n[1]) - 1 : -1;
      } else put(current, line);
    }
    return finish(true);
  }

  // 3. One heading per slide at some level, in order.
  const levels = new Map<number, number>();
  for (const l of lines) {
    const h = heading.exec(l);
    if (h) levels.set(h[1].length, (levels.get(h[1].length) ?? 0) + 1);
  }
  const level = [...levels].find(([, count]) => count === slideCount)?.[0];
  if (level != null && slideCount > 1) {
    let current = -1;
    let seen = 0;
    for (const line of lines) {
      const h = heading.exec(line);
      if (h) current = h[1].length === level ? seen++ : h[1].length < level ? -1 : current;
      else put(current, line);
    }
    return finish(true);
  }

  lines.forEach((l) => put(0, l));
  return finish(false);
}

/** Text for the narrator: stage directions out, Markdown emphasis markers off, tidy blank lines. */
export function cleanNarration(text: string): string {
  return text
    .split('\n')
    .map((line) =>
      line
        // An italic label with a colon covers the rest of its sentence: "*If asked:* most searches…"
        .replace(/(^|[.!?…]\s+|^\s*)(\*(?!\*)[^*\n]+?:\*(?!\*)|_(?!_)[^_\n]+?:_(?!_))[^.!?…\n]*[.!?…]?/g, '$1')
        // A whole italic sentence is a stage direction: "*Pause.*", "_Click to the chart._"
        .replace(/(^|[.!?…]\s+|^\s*)(\*(?!\*)[^*\n]+?[.!?…]\*(?!\*)|_(?!_)[^_\n]+?[.!?…]_(?!_))(?=\s|$)/g, '$1')
        .replace(/\*\*([^*\n]+)\*\*/g, '$1')
        .replace(/__([^_\n]+)__/g, '$1')
        .replace(/(^|[^*\w])\*(?!\s)([^*\n]+?)\*(?![*\w])/g, '$1$2')
        .replace(/\s{2,}/g, ' ')
        .trim(),
    )
    .join('\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

/** The per-slide passages only; see splitTalkTrackDetailed. */
export function splitTalkTrack(script: string, slideCount: number): string[] {
  return splitTalkTrackDetailed(script, slideCount).texts;
}

export function validateNarratedSlidesInput(input: Partial<CreateNarratedSlidesInput>, slideCount?: number, brands?: BrandChoice[]): Errors {
  const errors: Errors = {};
  if (!input.title?.trim()) errors.title = 'Give the video a title.';
  if (input.brand !== undefined) {
    const brandProblem = brandError(input.brand, 'narrated_slides', brands);
    if (brandProblem) errors.brand = brandProblem;
  }
  if (!SLIDE_LOOKS.some((l) => l.value === input.look)) errors.look = 'Pick a look.';
  if (!ASPECTS.some((a) => a.value === input.aspect)) errors.aspect = 'Pick a format.';
  if (!input.voiceId?.trim()) errors.voiceId = 'Pick a voice.';
  const countError = validateUploadCount('slides_deck', input.uploadIds?.length ?? 0);
  if (countError) errors.uploads = countError;
  const track = Array.isArray(input.talkTrack) ? input.talkTrack : [];
  if (track.some((t) => typeof t !== 'string')) errors.talkTrack = 'The talk track is malformed.';
  else if (slideCount != null && track.length !== slideCount) errors.talkTrack = 'Every slide needs its own narration box. Reload the deck.';
  else if (track.length > MAX_SLIDES) errors.talkTrack = `Up to ${MAX_SLIDES} slides, please.`;
  else if (!errors.uploads && !track.some((t) => t.trim())) errors.talkTrack = 'Write the narration for at least one slide.';
  else if (track.some((t) => t.length > 5000)) errors.talkTrack = 'Keep each slide\'s narration under 5,000 characters.';
  return errors;
}

// ---------------------------------------------------------------- saved brands

/** "Acme Events" → "acme-events". */
export function brandSlug(name: string): string {
  return name
    .normalize('NFKD')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 40)
    .replace(/-+$/, '');
}

export function validateCreateBrandInput(input: Partial<CreateBrandInput>): Errors {
  const errors: Errors = {};
  const name = input.name?.trim() ?? '';
  if (!name) errors.name = 'Give the brand a name.';
  else if (name.length > MAX_BRAND_NAME) errors.name = `Keep the name under ${MAX_BRAND_NAME} characters.`;
  else if (!brandSlug(name)) errors.name = 'Use some letters or numbers in the name.';
  const url = input.websiteUrl?.trim();
  if (url && !isHttpUrl(url)) errors.websiteUrl = 'That URL should start with http:// or https://.';
  const art = input.artDirection?.trim() ?? '';
  if (art.length > MAX_ART_DIRECTION_CHARS) errors.artDirection = `Keep the art direction under ${MAX_ART_DIRECTION_CHARS.toLocaleString('en-US')} characters.`;
  const files = input.uploadIds?.length ?? 0;
  if (!url && !art && !files && !input.sourceRequestId) {
    errors.source = 'Give the studio something to work from: a website, written art direction, uploaded logos or fonts, or a finished video.';
  }
  const countError = validateUploadCount('brand_asset', files);
  if (countError) errors.uploads = countError;
  return errors;
}

export function validateEditBrandInput(input: Partial<EditBrandInput>): Errors {
  const errors: Errors = {};
  const changes = input.changes?.trim() ?? '';
  if (!changes) errors.changes = 'Say what should change.';
  else if (changes.length > MAX_BRAND_CHANGES) errors.changes = `Keep it under ${MAX_BRAND_CHANGES.toLocaleString('en-US')} characters.`;
  const url = input.websiteUrl?.trim();
  if (url && !isHttpUrl(url)) errors.websiteUrl = 'That URL should start with http:// or https://.';
  const countError = validateUploadCount('brand_asset', input.uploadIds?.length ?? 0);
  if (countError) errors.uploads = countError;
  return errors;
}
