import { describe, expect, it } from 'vitest';
import { collapseRepeats, normaliseLine, repeatsPrevious } from '../server/jobs/activity';

const line = (type: string, message: string) => ({ type, message });

describe('activity feed de-duplication', () => {
  it('treats case, spacing, curly quotes and trailing punctuation as the same line', () => {
    expect(normaliseLine('Version 1 is ready for review.')).toBe(normaliseLine('version 1  is ready for review'));
    expect(normaliseLine('Slide 2 says “hi”!')).toBe(normaliseLine('Slide 2 says "hi"'));
    expect(normaliseLine('Version 1 is ready')).not.toBe(normaliseLine('Version 2 is ready'));
  });

  it("merges the job's line with the app's milestone, only for job lines", () => {
    expect(repeatsPrevious(line('activity', 'Version 1 is ready for review'), line('status_changed', 'Version 1 is ready for review.'))).toBe(true);
    // People's actions and errors are never merged away.
    expect(repeatsPrevious(line('approval', 'Jordan approved version 1.'), line('approval', 'Jordan approved version 1.'))).toBe(false);
    expect(repeatsPrevious(null, line('activity', 'Starting'))).toBe(false);
  });

  it('collapses only back-to-back repeats, oldest kept (old rows already in the database)', () => {
    const feed = [
      line('activity', 'Rendering version 1'),
      line('activity', 'Version 1 is ready for review'),
      line('status_changed', 'Version 1 is ready for review.'),
      line('change_request', 'Jordan asked for changes'),
      line('activity', 'Version 1 is ready for review'), // same words, but after something else happened
    ];
    expect(collapseRepeats(feed).map((e) => e.message)).toEqual([
      'Rendering version 1',
      'Version 1 is ready for review',
      'Jordan asked for changes',
      'Version 1 is ready for review',
    ]);
  });
});
