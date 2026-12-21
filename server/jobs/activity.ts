// The activity feed on the request page mixes two sources: lines the job session writes into
// status.json, and the app's own milestone lines. At a review point both say the same thing
// ("Version 1 is ready for review" and "Version 1 is ready for review."), so a happening must
// appear once. Only back-to-back repeats are merged; the same words after anything else in
// between (an approval, a change request) are a new happening and stay.

/** Feed entries that describe what the job is doing (not people's actions or errors). */
export const FEED_LINE_TYPES = ['activity', 'status_changed'] as const;

const isFeedLine = (type: string) => (FEED_LINE_TYPES as readonly string[]).includes(type);

/** Case, spacing, curly quotes and trailing punctuation don't make two lines different. */
export function normaliseLine(s: string): string {
  return s
    .normalize('NFKC')
    .replace(/[“”]/g, '"')
    .replace(/[‘’]/g, "'")
    .replace(/\s+/g, ' ')
    .trim()
    .replace(/[\s.!…]+$/u, '')
    .toLowerCase();
}

/** True when `next` would repeat `prev` in the feed. */
export function repeatsPrevious(
  prev: { type: string; message: string } | null | undefined,
  next: { type: string; message: string },
): boolean {
  if (!prev || !isFeedLine(prev.type) || !isFeedLine(next.type)) return false;
  return normaliseLine(prev.message) === normaliseLine(next.message);
}

/** Drops back-to-back repeats (oldest first in, oldest first out); the first of each run is kept. */
export function collapseRepeats<T extends { type: string; message: string }>(feed: T[]): T[] {
  const out: T[] = [];
  for (const e of feed) if (!repeatsPrevious(out[out.length - 1], e)) out.push(e);
  return out;
}
