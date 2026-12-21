// runner/scripts/voice.mjs `explainer`: the explainer voiceover, run for real against the local
// ElevenLabs stand-in (e2e/fake-services.mjs). Never calls the real ElevenLabs.
import { execFile, spawn, type ChildProcess } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
// @ts-expect-error plain .mjs runner script without type declarations
import { deliveryFromBrief, parseScript, readBrief, ttsBody } from '../runner/scripts/voice.mjs';

const ROOT = path.join(import.meta.dirname, '..');
const SCRIPT = path.join(ROOT, 'runner', 'scripts', 'voice.mjs');
const run = promisify(execFile);
const SETTINGS = { stability: 0.5, similarity_boost: 0.8, style: 0, use_speaker_boost: true };
const TAG = '[calm, relaxed, conversational]';

describe('the request', () => {
  it('reads the profile from the brief and puts the tag before the text', () => {
    const brief = readBrief(`---\nvoice_id: X\nvoice_settings: ${JSON.stringify(SETTINGS)}\nvoice_direction: ${JSON.stringify(TAG)}\n---\n`);
    const profile = deliveryFromBrief(brief);
    expect(profile).toEqual({ settings: SETTINGS, direction: TAG });
    expect(ttsBody({ text: ' Hello. ', model: 'eleven_v4', ...profile })).toEqual({ text: `${TAG} Hello.`, model_id: 'eleven_v4', voice_settings: SETTINGS });
  });

  it('sends only text and model for a brief without a profile', () => {
    const profile = deliveryFromBrief(readBrief('---\nvoice_id: X\n---\n'));
    expect(profile).toEqual({ settings: null, direction: null });
    expect(ttsBody({ text: 'Hello.', model: 'eleven_v4', ...profile })).toEqual({ text: 'Hello.', model_id: 'eleven_v4' });
  });

  it('refuses settings that are not a JSON object', () => {
    expect(() => deliveryFromBrief({ voice_settings: '{stability: 0.5' })).toThrow(/not valid JSON/);
  });

  it('reads SCRIPT.md frames the way product-launch-video does', () => {
    const md = '# Script\n\n## Hook (Frame 1)\n**On screen:** big number\n    First line,\n    continued.\n\n## Close (Frame 2)\n    Second.\n';
    expect(parseScript(md)).toEqual([
      { frame: 1, text: 'First line, continued.' },
      { frame: 2, text: 'Second.' },
    ]);
  });
});

describe('explainer voiceover (against the local ElevenLabs stand-in)', () => {
  const PORT = 6395;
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

  const brief = (settings = SETTINGS) =>
    `---\nworkflow: product-launch-video\nvoice: "ElevenLabs Brian (nPczCjzI2devNBz1zQrb), model eleven_v4"\nvoice_id: nPczCjzI2devNBz1zQrb\nvoice_model: eleven_v4\nvoice_settings: ${JSON.stringify(settings)}\nvoice_direction: ${JSON.stringify(TAG)}\n---\n`;
  const voice = async (dir: string, ...args: string[]) => {
    const { stdout } = await run('node', [SCRIPT, 'explainer', '--job', dir, ...args], {
      env: { ...process.env, ELEVENLABS_API_BASE: `http://127.0.0.1:${PORT}`, ELEVENLABS_API_KEY: 'test-key' },
    });
    return JSON.parse(stdout.trim().split('\n').pop()!);
  };
  const calls = async () => (await (await fetch(`http://127.0.0.1:${PORT}/__calls`)).json()).calls;

  it('voices each frame with the settings and tag, records them, keeps the tag out of the words, and reuses unchanged frames', async () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), 'vs-voice-'));
    writeFileSync(path.join(dir, 'BRIEF.md'), brief());
    writeFileSync(path.join(dir, 'SCRIPT.md'), '## Hook (Frame 1)\n    Welcome to Example.\n\n## Close (Frame 2)\n    See what works.\n');
    // An earlier music bed must survive the voices being rebuilt.
    writeFileSync(path.join(dir, 'audio_meta.json'), JSON.stringify({ bgm: { path: 'assets/bgm/bed.wav' }, bgm_pending: false, sfx: [{ frame: 2 }], voices: [] }));
    await fetch(`http://127.0.0.1:${PORT}/__reset`, { method: 'POST' });

    const out = await voice(dir, '--lead', '0.5', '--tail', '0.4', '--pad', '{"2":{"lead":1}}');
    expect(out).toMatchObject({ generated: [1, 2], reused: [], voice_id: 'nPczCjzI2devNBz1zQrb', model: 'eleven_v4', voice_settings: SETTINGS, direction: TAG });

    const sent = await calls();
    expect(sent.map((c: { text: string }) => c.text)).toEqual([`${TAG} Welcome to Example.`, `${TAG} See what works.`]);
    for (const c of sent) expect(c).toMatchObject({ voice: 'nPczCjzI2devNBz1zQrb', model: 'eleven_v4', voice_settings: SETTINGS });

    const vo1 = JSON.parse(readFileSync(path.join(dir, 'audio', 'vo-01.json'), 'utf8'));
    expect(vo1).toMatchObject({ frame: 1, voice_id: 'nPczCjzI2devNBz1zQrb', model: 'eleven_v4', voice_settings: SETTINGS, direction: TAG, text: 'Welcome to Example.', lead: 0.5, tail: 0.4 });
    expect(vo1.words.map((w: { text: string }) => w.text)).toEqual(['Welcome', 'to', 'Example.']);
    // The stand-in gives the tag 1.05 s of the raw clip; the padded file adds the 0.5 s lead.
    expect(vo1.words[0].start).toBeCloseTo(1.55, 2);
    expect(vo1.duration_s).toBeGreaterThan(0.5 + 6 * 0.35 + 0.4 - 0.05);
    const vo2 = JSON.parse(readFileSync(path.join(dir, 'audio', 'vo-02.json'), 'utf8'));
    expect(vo2.lead).toBe(1);
    expect(existsSync(path.join(dir, 'assets', 'voice', '01.wav'))).toBe(true);

    const meta = JSON.parse(readFileSync(path.join(dir, 'audio_meta.json'), 'utf8'));
    expect(meta.bgm).toEqual({ path: 'assets/bgm/bed.wav' });
    expect(meta.sfx).toEqual([{ frame: 2 }]);
    expect(meta.voices.map((v: { frame: number; path: string }) => [v.frame, v.path])).toEqual([
      [1, 'assets/voice/01.wav'],
      [2, 'assets/voice/02.wav'],
    ]);
    expect(meta.voices[0].words).toEqual(vo1.words);

    // Same text and profile: nothing re-voiced. Frame 2's text changes: only frame 2.
    expect(await voice(dir, '--lead', '0.5', '--tail', '0.4')).toMatchObject({ generated: [], reused: [1, 2] });
    writeFileSync(path.join(dir, 'SCRIPT.md'), '## Hook (Frame 1)\n    Welcome to Example.\n\n## Close (Frame 2)\n    See what really works.\n');
    expect(await voice(dir)).toMatchObject({ generated: [2], reused: [1] });
    // A new profile re-voices everything.
    writeFileSync(path.join(dir, 'BRIEF.md'), brief({ ...SETTINGS, stability: 0.6 }));
    expect(await voice(dir)).toMatchObject({ generated: [1, 2], reused: [] });
  }, 60_000);

  it('an older job (voiced before this script, no vo-NN.json): --frames re-voices only those and keeps the rest', async () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), 'vs-voice-'));
    writeFileSync(path.join(dir, 'BRIEF.md'), brief());
    writeFileSync(path.join(dir, 'SCRIPT.md'), '## Hook (Frame 1)\n    Welcome to Example.\n\n## Close (Frame 2)\n    See what really works.\n');
    const legacy = [
      { frame: 1, path: 'assets/voice/01.wav', duration_s: 2.4, words: [{ id: 'w0', text: 'Welcome', start: 0.3, end: 0.8 }] },
      { frame: 2, path: 'assets/voice/02.wav', duration_s: 1.9, words: [{ id: 'w0', text: 'See', start: 0.3, end: 0.5 }] },
    ];
    writeFileSync(path.join(dir, 'audio_meta.json'), JSON.stringify({ bgm: null, bgm_pending: false, sfx: [], voices: legacy }));
    await fetch(`http://127.0.0.1:${PORT}/__reset`, { method: 'POST' });

    expect(await voice(dir, '--frames', '2')).toMatchObject({ generated: [2], reused: [], kept: [1] });
    expect((await calls()).map((c: { text: string }) => c.text)).toEqual([`${TAG} See what really works.`]);
    const meta = JSON.parse(readFileSync(path.join(dir, 'audio_meta.json'), 'utf8'));
    expect(meta.voices[0]).toEqual(legacy[0]); // frame 1 untouched
    expect(meta.voices[1]).toMatchObject({ frame: 2, path: 'assets/voice/02.wav' });
    expect(meta.voices[1].words.map((w: { text: string }) => w.text)).toEqual(['See', 'what', 'really', 'works.']);
  }, 60_000);

  it('sends only text and model for a voice without a profile, and records that nothing else was sent', async () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), 'vs-voice-'));
    writeFileSync(path.join(dir, 'BRIEF.md'), '---\nworkflow: product-launch-video\nvoice_id: EXAVITQu4vr4xnSDxMaL\nvoice_model: eleven_v4\n---\n');
    writeFileSync(path.join(dir, 'SCRIPT.md'), '## One (Frame 1)\n    Hello there.\n');
    await fetch(`http://127.0.0.1:${PORT}/__reset`, { method: 'POST' });
    await voice(dir);
    expect(await calls()).toMatchObject([{ voice: 'EXAVITQu4vr4xnSDxMaL', text: 'Hello there.', voice_settings: null }]);
    expect(JSON.parse(readFileSync(path.join(dir, 'audio', 'vo-01.json'), 'utf8'))).toMatchObject({ voice_settings: null, direction: null });
  }, 60_000);
});
