// runner/scripts/narrated-slides.mjs: timing, the composition, ElevenLabs word timings, and the
// "re-voice only what changed" rule, run for real against the local ElevenLabs stand-in
// (e2e/fake-services.mjs). Never calls the real ElevenLabs. No HyperFrames render here (slow);
// the real job and the Phase 3 dry runs cover rendering.
import { execFile, spawn, type ChildProcess } from 'node:child_process';
import { createHash } from 'node:crypto';
import { cpSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  computeTiming,
  compositionHtml,
  musicLane,
  narrationHash,
  segmentsFromLabels,
  wordsFromAlignment,
  // @ts-expect-error plain .mjs runner script without type declarations
} from '../runner/scripts/narrated-slides.mjs';

const ROOT = path.join(import.meta.dirname, '..');
const SCRIPT = path.join(ROOT, 'runner', 'scripts', 'narrated-slides.mjs');
const run = promisify(execFile);
const style = { font: 'Inter-800.woff2', text: '#FFFFFF', highlight: '#1A7CFF' };

describe('timing', () => {
  it('gives each slide lead-in + narration + breath, 3 s when empty, and a longer hold on the last', () => {
    const t = computeTiming([{ slide: 1, duration: 3.85 }, null, { slide: 3, duration: 2 }]);
    expect(t.slides.map((s: { start: number; duration: number }) => [s.start, s.duration])).toEqual([
      [0, 4.85],
      [4.85, 3],
      [7.85, 3.5],
    ]);
    expect(t.duration).toBe(11.35);
    expect(t.slides[0].voice_start).toBe(0.3);
    expect(t.slides[1]).toMatchObject({ empty: true, voice_start: null, narration_seconds: 0 });
  });

  it('ducks the music under each narration and fades it in and out, with times always increasing', () => {
    const lane = musicLane(computeTiming([{ slide: 1, duration: 3 }, { slide: 2, duration: 2 }]));
    const pts = lane.lanes[0].points as { t: number; v: number }[];
    expect(pts[0]).toEqual({ t: 0, v: 0 });
    expect(pts.at(-1)!.v).toBe(0);
    for (let i = 1; i < pts.length; i++) expect(pts[i].t).toBeGreaterThan(pts[i - 1].t);
    expect(pts.some((p) => p.v === 0.1)).toBe(true);
  });
});

describe('the composition', () => {
  const timing = computeTiming([{ slide: 1, duration: 2 }, { slide: 2, duration: 1 }]);
  const words = { 1: [{ text: 'Hello', start: 0, end: 0.4 }, { text: 'there.', start: 0.4, end: 0.9 }], 2: [{ text: '<Bye>', start: 0, end: 0.5 }] };

  it('places each slide as a clip, crossfading 0.5 s around each change, with its narration after the lead-in', () => {
    const html = compositionHtml({ timing, format: { w: 1920, h: 1080 }, captions: false, words, style, hasMusic: true, hasWhoosh: true });
    expect(html).toContain('id="slide-01" class="clip slide" data-start="0" data-duration="3.25"');
    expect(html).toContain('id="slide-02" class="clip slide" data-start="2.75" data-duration="2.75"');
    expect(html).toContain('<audio id="vo-01" src="assets/voice/01.wav" data-start="0.3" data-duration="2"');
    expect(html).toContain('<audio id="vo-02" src="assets/voice/02.wav" data-start="3.3" data-duration="1"');
    expect(html).toContain('<audio id="sfx-02" src="assets/whoosh.wav" data-start="2.65"');
    expect(html).toContain('id="music-bed" src="assets/music-bed.wav" data-start="0" data-duration="5.5"');
    expect(html).toContain('tl.fromTo("#inner-02", { opacity: 0 }, { opacity: 1, duration: 0.5');
    expect(html).toContain('data-composition-id="main" data-start="0" data-duration="5.5" data-width="1920" data-height="1080"');
    expect(html).not.toContain('class="clip cue"');
    expect(html).toContain('.bg { position: absolute; inset: 0; width: 100%; height: 100%; object-fit: cover; display: none; }');
  });

  it('adds word-highlighted captions at the narration times, escaped, when asked', () => {
    const html = compositionHtml({ timing, format: { w: 1080, h: 1920 }, captions: true, words, style, hasMusic: false, hasWhoosh: false });
    expect(html).toContain('data-start="0.3" data-duration="0.4" data-track-index="20"><span class="cue-text"><span class="hot">Hello</span> <span>there.</span>');
    expect(html).toContain('&lt;Bye&gt;');
    expect(html).not.toContain('music-bed');
    // Vertical: the slide sits in a fitted 16:9 box over the blurred copy.
    expect(html).toContain('.fg-box { position: absolute; left: 0px; top: 476px; width: 1080px; height: 608px;');
  });
});

describe('ElevenLabs word timings', () => {
  it('turns character alignment into words', () => {
    const chars = [...'Hi there'];
    const a = { characters: chars, character_start_times_seconds: chars.map((_, i) => i * 0.1), character_end_times_seconds: chars.map((_, i) => i * 0.1 + 0.1) };
    expect(wordsFromAlignment(a)).toEqual([
      { text: 'Hi', start: 0, end: 0.2 },
      { text: 'there', start: 0.3, end: 0.8 },
    ]);
  });

  const TAG = '[calm, relaxed, conversational]';
  const align = (text: string, t0 = 0) => {
    const chars = [...text];
    return { characters: chars, character_start_times_seconds: chars.map((_, i) => t0 + i * 0.1), character_end_times_seconds: chars.map((_, i) => t0 + i * 0.1 + 0.1) };
  };

  it('drops the direction tag when the alignment includes it, keeping the spoken words at their real times', () => {
    const words = wordsFromAlignment(align(`${TAG} Hi there`), { direction: TAG });
    expect(words.map((w: { text: string }) => w.text)).toEqual(['Hi', 'there']);
    // "Hi" is character 32 of the request text; its time is where the voice says it, not shifted.
    expect(words[0]).toEqual({ text: 'Hi', start: 3.2, end: 3.4 });
    expect(words[1]).toEqual({ text: 'there', start: 3.5, end: 4 });
  });

  it('leaves the words alone when the alignment leaves the tag out, or when there is no direction', () => {
    expect(wordsFromAlignment(align('Hi there'), { direction: TAG })).toEqual(wordsFromAlignment(align('Hi there')));
    expect(wordsFromAlignment(align('[pause] Hi')).map((w: { text: string }) => w.text)).toEqual(['[pause]', 'Hi']);
  });

  it('drops a leading tag the alignment spelled differently (e.g. normalized)', () => {
    expect(wordsFromAlignment(align('[Calm, relaxed, conversational] Hi'), { direction: TAG }).map((w: { text: string }) => w.text)).toEqual(['Hi']);
  });
});

describe('narration cache key', () => {
  const base = { voiceId: 'v', model: 'eleven_v4', text: 'Hello.' };
  const settings = { stability: 0.5, similarity_boost: 0.8, style: 0, use_speaker_boost: true };

  it('is unchanged for voices without a profile, so their existing audio is reused', () => {
    // The key before delivery profiles existed: sha256 of [voice, model, text], first 24 hex.
    const old = createHash('sha256').update(JSON.stringify(['v', 'eleven_v4', 'Hello.'])).digest('hex').slice(0, 24);
    expect(narrationHash(base)).toBe(old);
    expect(narrationHash({ ...base, settings: null, direction: null })).toBe(old);
  });

  it('changes with the settings or the tag, and ignores the order of the settings keys', () => {
    const withProfile = narrationHash({ ...base, settings, direction: '[calm]' });
    expect(withProfile).not.toBe(narrationHash(base));
    expect(narrationHash({ ...base, settings: { ...settings, style: 0.5 }, direction: '[calm]' })).not.toBe(withProfile);
    expect(narrationHash({ ...base, settings, direction: '[calm, relaxed]' })).not.toBe(withProfile);
    const reordered = { use_speaker_boost: true, style: 0, similarity_boost: 0.8, stability: 0.5 };
    expect(narrationHash({ ...base, settings: reordered, direction: '[calm]' })).toBe(withProfile);
  });
});

describe('measuring slides in the finished video', () => {
  it('turns per-frame slide matches into on-screen durations, absorbing one-frame blips mid-crossfade', () => {
    const labels = [...Array(48).fill(0), 2, ...Array(30).fill(1), ...Array(20).fill(2)];
    expect(segmentsFromLabels(labels, 10)).toEqual([
      { label: 0, seconds: 4.9 },
      { label: 1, seconds: 3 },
      { label: 2, seconds: 2 },
    ]);
  });
});

describe('narrate step (against the local ElevenLabs stand-in)', () => {
  const PORT = 6396;
  let fake: ChildProcess;
  beforeAll(async () => {
    fake = spawn('node', [path.join(ROOT, 'e2e', 'fake-services.mjs'), String(PORT)], { stdio: 'ignore' });
    for (let i = 0; i < 50; i++) {
      try {
        if ((await fetch(`http://127.0.0.1:${PORT}/health`)).ok) return;
      } catch {
        await new Promise((r) => setTimeout(r, 100));
      }
    }
    throw new Error('fake services did not start');
  });
  afterAll(() => fake?.kill());

  const brief = (voice = 'voice_id: EXAVITQu4vr4xnSDxMaL') =>
    `---\nworkflow: narrated-slides\nbrand: example\naspect: 1920x1080\n${voice}\nvoice_model: eleven_v4\ncaptions: no\nmusic: yes\n---\n`;
  function job(texts: string[], briefText = brief()) {
    const dir = mkdtempSync(path.join(os.tmpdir(), 'vs-narrate-'));
    mkdirSync(path.join(dir, 'slides'));
    texts.forEach((_, i) => cpSync(path.join(ROOT, 'e2e', 'fixtures', 'screenshot-1.png'), path.join(dir, 'slides', `0${i + 1}.png`)));
    writeFileSync(path.join(dir, 'BRIEF.md'), briefText);
    writeTrack(dir, texts);
    return dir;
  }
  const writeTrack = (dir: string, texts: string[]) =>
    writeFileSync(path.join(dir, 'talk-track.json'), JSON.stringify({ slides: texts.map((text, i) => ({ slide: i + 1, image: `slides/0${i + 1}.png`, text })) }));
  const step = async (dir: string, name: string) => {
    const { stdout } = await run('node', [SCRIPT, name, '--job', dir], {
      env: { ...process.env, ELEVENLABS_API_BASE: `http://127.0.0.1:${PORT}`, ELEVENLABS_API_KEY: 'test-key' },
    });
    return JSON.parse(stdout.trim().split('\n').pop()!);
  };

  it('voices each slide once in the brief\'s voice and model, then re-voices only the slide whose text changed', async () => {
    const dir = job(['Welcome to Example.', 'First, capture every lead.', '']);
    await fetch(`http://127.0.0.1:${PORT}/__reset`, { method: 'POST' });
    expect(await step(dir, 'narrate')).toMatchObject({ generated: [1, 2], reused: [], voice_id: 'EXAVITQu4vr4xnSDxMaL', model: 'eleven_v4' });
    const meta = JSON.parse(readFileSync(path.join(dir, 'audio', '01.json'), 'utf8'));
    expect(meta.hash).toBe(narrationHash({ voiceId: 'EXAVITQu4vr4xnSDxMaL', model: 'eleven_v4', text: 'Welcome to Example.' }));
    expect(meta.words.map((w: { text: string }) => w.text)).toEqual(['Welcome', 'to', 'Example.']);
    expect(meta.duration_seconds).toBeGreaterThan(0.9);

    writeTrack(dir, ['Welcome to Example.', 'First, capture every single lead.', '']);
    expect(await step(dir, 'narrate')).toMatchObject({ generated: [2], reused: [1] });
    const { calls } = await (await fetch(`http://127.0.0.1:${PORT}/__calls`)).json();
    expect(calls.map((c: { text: string; model: string; voice: string }) => [c.voice, c.model, c.text])).toEqual([
      ['EXAVITQu4vr4xnSDxMaL', 'eleven_v4', 'Welcome to Example.'],
      ['EXAVITQu4vr4xnSDxMaL', 'eleven_v4', 'First, capture every lead.'],
      ['EXAVITQu4vr4xnSDxMaL', 'eleven_v4', 'First, capture every single lead.'],
    ]);
  }, 60_000);

  it('compose refuses out-of-date narration, then writes timing.json from the real audio lengths', async () => {
    const dir = job(['One two three.', '']);
    await step(dir, 'narrate');
    await step(dir, 'sound');
    writeTrack(dir, ['One two three four.', '']);
    await expect(step(dir, 'compose')).rejects.toThrow(/out of date/);
    await step(dir, 'narrate');
    const out = await step(dir, 'compose');
    expect(out).toMatchObject({ music: true, whoosh: true, captions: false });
    const timing = JSON.parse(readFileSync(path.join(dir, 'timing.json'), 'utf8'));
    const narr = JSON.parse(readFileSync(path.join(dir, 'audio', '01.json'), 'utf8')).duration_seconds;
    expect(timing.slides[0].duration).toBeCloseTo(0.3 + narr + 0.7, 2);
    expect(timing.slides[1]).toMatchObject({ duration: 3.5, empty: true });
  }, 60_000);

  it("sends Brian's settings and direction tag, keeps the tag out of the captions, and re-voices when the profile changes", async () => {
    const SETTINGS = '{"stability":0.5,"similarity_boost":0.8,"style":0,"use_speaker_boost":true}';
    const alex = (settings: string) => brief(`voice_id: nPczCjzI2devNBz1zQrb\nvoice_settings: ${settings}\nvoice_direction: "[calm, relaxed, conversational]"`);
    const dir = job(['Welcome to Example.', 'See what works.'], alex(SETTINGS));
    await fetch(`http://127.0.0.1:${PORT}/__reset`, { method: 'POST' });
    const out = await step(dir, 'narrate');
    expect(out).toMatchObject({ generated: [1, 2], direction: '[calm, relaxed, conversational]', voice_settings: JSON.parse(SETTINGS) });

    const { calls } = await (await fetch(`http://127.0.0.1:${PORT}/__calls`)).json();
    expect(calls).toHaveLength(2);
    expect(calls[0]).toMatchObject({ voice: 'nPczCjzI2devNBz1zQrb', model: 'eleven_v4', text: '[calm, relaxed, conversational] Welcome to Example.' });
    expect(calls[0].voice_settings).toEqual({ stability: 0.5, similarity_boost: 0.8, style: 0, use_speaker_boost: true });

    // The stand-in times every word of the request, the tag's three included (0.35 s each), so the
    // first spoken word sits at 1.05 s: the tag is gone from the words, and nothing else moved.
    const meta = JSON.parse(readFileSync(path.join(dir, 'audio', '01.json'), 'utf8'));
    expect(meta.words.map((w: { text: string }) => w.text)).toEqual(['Welcome', 'to', 'Example.']);
    expect(meta.words[0].start).toBeCloseTo(1.05, 2);
    expect(meta).toMatchObject({ text: 'Welcome to Example.', direction: '[calm, relaxed, conversational]', voice_settings: JSON.parse(SETTINGS) });

    // Unchanged profile: nothing re-voiced. A changed profile: every slide re-voiced, and compose
    // refuses audio made with the old one.
    expect(await step(dir, 'narrate')).toMatchObject({ generated: [], reused: [1, 2] });
    writeFileSync(path.join(dir, 'BRIEF.md'), alex(SETTINGS.replace('"style":0', '"style":0.2')));
    await expect(step(dir, 'compose')).rejects.toThrow(/out of date/);
    expect(await step(dir, 'narrate')).toMatchObject({ generated: [1, 2], reused: [] });
  }, 60_000);
});
