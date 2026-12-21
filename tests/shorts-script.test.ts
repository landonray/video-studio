import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  applyFixes,
  brandStyle,
  fontFormat,
  captionsHtml,
  clipWords,
  framingFilter,
  groupCues,
  parseMoments,
  readBrief,
  shortFileName,
  speakerCrop,
  transcriptLines,
  transcriptWords,
  // @ts-expect-error plain .mjs runner script without type declarations
} from '../runner/scripts/shorts.mjs';

type W = { text: string; start: number; end: number };
const words = (list: [string, number, number][]): W[] => list.map(([text, start, end]) => ({ text, start, end }));

describe('shorts script: transcript and moments', () => {
  it('reads HyperFrames\' flat word list and the older { words } shape', () => {
    const flat = [{ id: 'w0', text: 'Hello', start: 0, end: 0.4 }, { id: 'w1', text: ' ', start: 0.4, end: 0.5 }];
    expect(transcriptWords(flat)).toEqual([{ text: 'Hello', start: 0, end: 0.4 }]);
    expect(transcriptWords({ words: flat })).toEqual([{ text: 'Hello', start: 0, end: 0.4 }]);
    expect(transcriptWords(null)).toEqual([]);
  });

  it('validates moments.json and fills in the crop defaults', () => {
    const { moments, fixes } = parseMoments(
      { fixes: { Exampel: 'Example' }, moments: [{ id: 'm1', title: 'A', start: 10, end: 40 }, { id: 'm2', title: 'B', start: 50, end: 80, crop_x: 1.4, zoom: 9 }] },
      100,
    );
    expect(fixes).toEqual({ Exampel: 'Example' });
    expect(moments[0]).toMatchObject({ id: 'm1', cropX: 0.5, cropY: 0.5, zoom: 1 });
    expect(moments[1]).toMatchObject({ cropX: 1, zoom: 1.5 }); // clamped to the frame, and never so tight it goes soft
    expect(moments[0].framing).toBeNull(); // follows the brief
  });

  it('lets one moment fall back to slides framing (speaker only a small webcam box)', () => {
    const { moments } = parseMoments({ moments: [{ id: 'm1', start: 1, end: 9, framing: 'slides' }, { id: 'm2', start: 10, end: 19, framing: 'sideways' }] });
    expect(moments.map((m: { framing: string | null }) => m.framing)).toEqual(['slides', null]);
  });

  it('refuses bad moments with a plain message', () => {
    expect(() => parseMoments({ moments: [] })).toThrow(/no moments/);
    expect(() => parseMoments({ moments: [{ id: 'm1', start: 5, end: 5 }] })).toThrow(/end must come after start/);
    expect(() => parseMoments({ moments: [{ id: 'm1', start: 5, end: 9 }, { id: 'm1', start: 10, end: 20 }] })).toThrow(/used twice/);
    expect(() => parseMoments({ moments: [{ id: '../x', start: 5, end: 9 }] })).toThrow(/needs an id/);
    expect(() => parseMoments({ moments: [{ id: 'm1', start: 90, end: 130 }] }, 100)).toThrow(/recording is 100s long/);
  });

  it('names each short <id>-<slug of the title>.mp4', () => {
    expect(shortFileName({ id: 'm2', title: 'WordPress is *not* free!' })).toBe('m2-wordpress-is-not-free.mp4');
    expect(shortFileName({ id: 'm3', title: '???' })).toBe('m3.mp4');
    expect(shortFileName({ id: 'm4', title: 'x'.repeat(80) }).length).toBeLessThanOrEqual('m4-'.length + 50 + 4);
    // Long titles are cut at a word, not mid-word (seen in the real run: "…-a-month-foreve").
    expect(shortFileName({ id: 'm1', title: 'Your WordPress theme costs 15 bucks a month forever' })).toBe('m1-your-wordpress-theme-costs-15-bucks-a-month.mp4');
  });

  it('writes timestamped lines for reading, one per sentence or long pause', () => {
    const lines = transcriptLines(words([['Hi', 0, 0.3], ['there.', 0.3, 0.6], ['Next', 2, 2.3], ['bit', 4, 4.2]]));
    expect(lines).toEqual(['[00:00.0 = 0s] Hi there.', '[00:02.0 = 2s] Next', '[00:04.0 = 4s] bit']);
  });

  it('reads BRIEF.md front matter, unquoting quoted values', () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), 'vs-shorts-'));
    writeFileSync(path.join(dir, 'BRIEF.md'), '---\nworkflow: shorts\nframing: speaker\nsource: "source/a b.mp4"\n---\n\n## Intent\nx: y\n');
    expect(readBrief(dir)).toEqual({ workflow: 'shorts', framing: 'speaker', source: 'source/a b.mp4' });
  });
});

describe('shorts script: captions', () => {
  it('keeps only the moment\'s words, re-timed from zero', () => {
    const out = clipWords(words([['before', 9, 9.8], ['first', 10, 10.4], ['last', 14.5, 15.2], ['after', 15.3, 16]]), 10, 15);
    expect(out).toEqual([
      { text: 'first', start: 0, end: 0.4 },
      { text: 'last', start: 4.5, end: 5 },
    ]);
  });

  it('fixes misheard brand names, keeping punctuation and possessives', () => {
    const out = applyFixes(words([['Exampel,', 0, 1], ["exampel's", 1, 2], ['Exampeling', 2, 3]]), { Exampel: 'Example' });
    expect(out.map((w: W) => w.text)).toEqual(['Example,', "Example's", 'Exampeling']);
    expect(applyFixes(words([['a', 0, 1]]), {})).toEqual(words([['a', 0, 1]]));
  });

  it("reads the runner's fallback caption style for the Example brand", () => {
    expect(brandStyle('example')).toMatchObject({ font: 'Inter-800.woff2', text: '#FFFFFF', highlight: '#2F6BFF', fixes: {} });
    expect(brandStyle('../etc')).toMatchObject({ highlight: '#1A7CFF', fixes: {} }); // never reads outside brands/
  });

  it("uses the job's own brand folder (the pinned version) first, with its own font", () => {
    const job = mkdtempSync(path.join(os.tmpdir(), 'vs-brandstyle-'));
    mkdirSync(path.join(job, 'brand', 'fonts'), { recursive: true });
    writeFileSync(path.join(job, 'brand', 'captions.json'), JSON.stringify({ font: 'Acme.ttf', text: '#000000', highlight: '#FF5500', fixes: { Akme: 'Acme' } }));
    writeFileSync(path.join(job, 'brand', 'fonts', 'Acme.ttf'), 'font');
    const style = brandStyle('example', job);
    expect(style).toMatchObject({ font: 'Acme.ttf', highlight: '#FF5500', fixes: { Akme: 'Acme' }, fontPath: path.join(job, 'brand', 'fonts', 'Acme.ttf') });
    expect(fontFormat(style.font)).toBe('truetype');
    // A font the brand names but doesn't ship falls back to the runner's Inter.
    writeFileSync(path.join(job, 'brand', 'captions.json'), JSON.stringify({ font: 'Missing.woff2', text: '#000000', highlight: '#FF5500' }));
    expect(brandStyle('example', job)).toMatchObject({ font: 'Inter-800.woff2', highlight: '#FF5500' });
  });

  it('groups words into short cues, breaking at sentence ends and pauses', () => {
    const cues = groupCues(
      words([
        ['WordPress', 0, 0.5], ['is', 0.5, 0.6], ['free.', 0.6, 1], ['What', 1.1, 1.3], ['it', 1.3, 1.4], ['takes', 1.4, 1.7],
        ['to', 1.7, 1.8], ['run', 1.8, 2], ["isn't", 3, 3.3],
      ]),
    ) as { words: W[] }[];
    expect(cues.map((c) => c.words.map((w) => w.text).join(' '))).toEqual(['WordPress is free.', 'What it takes to', 'run', "isn't"]);
    for (const c of cues) expect(c.words.map((w) => w.text).join(' ').length).toBeLessThanOrEqual(24);
  });

  it('emits one HyperFrames clip per word with that word highlighted, holding until the next cue', () => {
    const cues = groupCues(words([['Hello', 0, 0.4], ['there.', 0.4, 0.9], ['Bye', 2, 2.4]]));
    const html = captionsHtml({ cues, duration: 3, style: { text: '#FFFFFF', highlight: '#1A7CFF' }, fontFile: 'Inter-800.woff2' });
    expect(html.match(/class="clip cue"/g)).toHaveLength(3);
    expect(html).toContain('data-start="0.4" data-duration="1.6" data-track-index="1"><span class="pill"><span>Hello</span> <span class="hot">there.</span></span>');
    expect(html).toContain('background: rgba(0, 0, 0, 0.75)'); // readable on a white slide or a blue shirt
    expect(html).toContain('data-start="2" data-duration="1"'); // last word holds to the end
    expect(html).toMatch(/\.cue \.hot \{\s*color: #FFFFFF; background: #1A7CFF;/); // white word on a brand box, not blue text
    expect(html).toContain('data-duration="3" data-width="1080" data-height="1920"');
  });

  it('escapes transcript text', () => {
    const html = captionsHtml({ cues: groupCues(words([['<b>&', 0, 1]])), duration: 1, style: { text: '#fff', highlight: '#00f' }, fontFile: 'f.woff2' });
    expect(html).toContain('&lt;b&gt;&amp;');
  });
});

describe('shorts script: framing', () => {
  it('speaker: a full-height 9:16 window centred by default, moved and clamped by crop_x', () => {
    expect(speakerCrop({ width: 1920, height: 1080 })).toEqual({ w: 606, h: 1080, x: 656, y: 0 });
    expect(speakerCrop({ width: 1920, height: 1080, cropX: 1 })).toEqual({ w: 606, h: 1080, x: 1314, y: 0 });
    expect(speakerCrop({ width: 1920, height: 1080, cropX: 0 })).toMatchObject({ x: 0 });
  });

  it('speaker: zoom crops tighter around crop_x / crop_y and stays inside the frame', () => {
    const c = speakerCrop({ width: 1920, height: 1080, cropX: 0.92, cropY: 0.1, zoom: 1.5 });
    expect(c).toEqual({ w: 404, h: 720, x: 1516, y: 0 });
    expect(c.x + c.w).toBeLessThanOrEqual(1920);
  });

  it('speaker: an already-vertical source keeps its full width', () => {
    expect(speakerCrop({ width: 1080, height: 1920 })).toEqual({ w: 1080, h: 1920, x: 0, y: 0 });
  });

  it('slides keep the whole frame over a blur; speaker crops; captions overlay when present', () => {
    const slides = framingFilter({ framing: 'slides', crop: null, captions: true });
    expect(slides).toContain('gblur=sigma=18,crop=540:960'); // blurred larger, then trimmed: no dark edge band
    expect(slides).toContain('scale=1080:608:force_original_aspect_ratio=decrease');
    expect(slides).toContain('[base][1:v]overlay=0:0');
    const speaker = framingFilter({ framing: 'speaker', crop: { w: 606, h: 1080, x: 656, y: 0 }, captions: false });
    expect(speaker).toContain('crop=606:1080:656:0,scale=1080:1920');
    expect(speaker).not.toContain('gblur');
    expect(speaker).not.toContain('[1:v]');
  });
});
