// Reading a pasted explainer script. Shared by the form (live
// length estimate) and the server (the length written into BRIEF.md), so both agree on every number.

import { WORDS_PER_SECOND } from './constants.js';
import { cleanNarration } from './validation.js';

/** Longest explainer the form accepts. Longer scripts get a form error, not a silent cut. */
export const MAX_EXPLAINER_SECONDS = 15 * 60;
/** A production script's scenes each get this beat on top of their speaking time (scene changes, holds). */
export const SCENE_BEAT_SECONDS = 1;
/** The shortest length the studio aims for, however short the script. */
export const MIN_EXPLAINER_SECONDS = 15;

/** Script modes whose words are read exactly as written, so the script sets the length. */
export const isVerbatimMode = (mode: string | null | undefined): boolean => mode === 'word_for_word' || mode === 'production';

/** A narration label at the start of a line: "VO:", "**VO:**", "Voiceover (warm):", "- Narrator: …". */
const VO_LABEL =
  /^\s*(?:[-*•]\s+)?(?:#{1,6}\s*)?[*_]{0,2}\s*(?:vo|v\.o\.|voice[- ]?over|narrator)\s*[*_]{0,2}\s*(?:\([^)\n]*\))?\s*[*_]{0,2}\s*:\s*[*_]{0,2}\s*(.*)$/i;
/** Any other label that starts a new block: "On screen:", "SFX:", "Rail: 02 Rank." (one to four words). */
const OTHER_LABEL = /^\s*(?:[-*•]\s+)?[*_]{0,2}[A-Z][\w/&'.-]*(?: [\w/&'.-]+){0,3}[*_]{0,2}\s*(?:\([^)\n]*\))?\s*[*_]{0,2}\s*:/;
/** A heading: Markdown "#", a numbered scene line ("3. Stage 1: Collect (0:47–1:22)") or "Scene 3". */
const HEADING = /^\s*(?:#{1,6}\s|\d{1,3}[.)]\s+\S|scene\s+\d+\b)/i;
/** A line that is only a bracketed or parenthesised direction, e.g. "(beat)" or "[music swells]". */
const DIRECTION_LINE = /^\s*(?:\([^)]*\)|\[[^\]]*\])\s*$/;

function unquote(text: string): string {
  const t = text.trim();
  const pairs: Record<string, string> = { '"': '"', '“': '”', "'": "'", '‘': '’' };
  const close = pairs[t[0]];
  return close && t.length > 1 && t.endsWith(close) && !t.slice(1, -1).includes(close) ? t.slice(1, -1).trim() : t;
}

/**
 * The narration passages of a production script, one per VO label, in order. A passage is the text
 * after the label plus the lines that follow it, up to a blank line, another label or a heading. Lines
 * that are only a bracketed direction are skipped. Everything else (on-screen notes, look and motion,
 * sound, rules) is direction and left out. Empty when the script has no VO labels.
 */
export function extractNarration(script: string): string[] {
  const lines = script.replace(/\r\n?/g, '\n').split('\n');
  const out: string[] = [];
  let current: string[] | null = null;
  let waitingForText = false; // "VO:" alone on its line: its text may start after a blank line.
  const finish = () => {
    if (current) {
      const text = unquote(cleanNarration(current.join('\n')).replace(/\s*\n\s*/g, ' '));
      if (text) out.push(text);
    }
    current = null;
    waitingForText = false;
  };
  for (const line of lines) {
    const vo = VO_LABEL.exec(line);
    if (vo) {
      finish();
      current = vo[1].trim() ? [vo[1]] : [];
      waitingForText = !vo[1].trim();
      continue;
    }
    if (!current) continue;
    if (!line.trim()) {
      if (!waitingForText) finish();
      continue;
    }
    if (OTHER_LABEL.test(line) || HEADING.test(line)) {
      finish();
      continue;
    }
    if (DIRECTION_LINE.test(line)) continue;
    current.push(line);
    waitingForText = false;
  }
  finish();
  return out;
}

/** Spoken words: tokens with a letter or digit, not counting bracketed audio tags like [whispers]. */
export function countWords(text: string): number {
  return text
    .replace(/\[[^\]]*\]/g, ' ')
    .split(/\s+/)
    .filter((w) => /[\p{L}\p{N}]/u.test(w)).length;
}

export interface ScriptReading {
  /** The narration that will be spoken: the whole script, or a production script's VO passages. */
  passages: string[];
  words: number;
  /** The video length this works out to, in whole seconds (at least MIN_EXPLAINER_SECONDS). */
  seconds: number;
}

/**
 * What a script read word for word comes to. `null` when the mode lets the studio rewrite the script
 * (the length picker applies), or when there's no script. For a production script with no VO
 * labels, `passages` is empty (the form shows how to mark them).
 */
export function readScript(script: string | null | undefined, mode: string | null | undefined): ScriptReading | null {
  const text = script?.trim();
  if (!text || !isVerbatimMode(mode)) return null;
  const passages = mode === 'production' ? extractNarration(text) : [text];
  const words = passages.reduce((n, p) => n + countWords(p), 0);
  const beats = mode === 'production' ? passages.length * SCENE_BEAT_SECONDS : 0;
  const seconds = Math.max(MIN_EXPLAINER_SECONDS, Math.round(words / WORDS_PER_SECOND + beats));
  return { passages, words, seconds };
}

/** "15 s", "2 min" or "5:45", for the form and the request page. */
export function formatLength(seconds: number): string {
  if (seconds < 60) return `${seconds} s`;
  if (seconds % 60 === 0) return `${seconds / 60} min`;
  return `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, '0')}`;
}
