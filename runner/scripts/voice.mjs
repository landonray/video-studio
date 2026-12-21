#!/usr/bin/env node
// Every ElevenLabs narration a Video Studio job makes goes through this file, so each request carries
// the voice's delivery profile from BRIEF.md:
//
//   voice_settings: {"stability":0.5,"similarity_boost":0.8,"style":0,"use_speaker_boost":true}
//   voice_direction: "[calm, relaxed, conversational]"
//
// `voice_settings` is sent as the request's voice_settings. `voice_direction` is an eleven_v4 audio tag
// put before the text: a direction, not spoken. Its characters are dropped from the word timings, so
// it never becomes a caption word; the other words keep their real times in the audio (the tag isn't
// voiced, so nothing needs shifting). A brief without these lines sends only text + model, exactly as
// before (the voice's saved defaults apply).
//
// narrated-slides.mjs imports the helpers. Explainers use the CLI (runner/CLAUDE.md "Voice"):
//
//   node scripts/voice.mjs explainer --job <JOB_DIR> [--frames 1,3] [--lead 0.35] [--tail 0.9]
//                                    [--pad '{"1":{"lead":1},"7":{"tail":5}}']
//
//       One narration per SCRIPT.md frame (`## … (Frame N)` headings, spoken text indented four
//       spaces, `**key:**` rows skipped: the same reading as product-launch-video's audio script), in
//       the brief's voice_id / voice_model, with word timestamps. Writes:
//         audio/vo-NN.raw.wav   the voice as ElevenLabs returned it (reused while text + voice +
//                               profile are unchanged, so only changed frames are re-voiced)
//         assets/voice/NN.wav   the same with `lead` / `tail` seconds of silence around it
//         audio/vo-NN.json      voice_id, model, voice_settings, direction (exactly what was sent),
//                               text, lead, tail, duration_s and words (times in assets/voice/NN.wav)
//       and rebuilds the `voices` list of audio_meta.json (keeping its bgm / sfx), in the frame-keyed
//       shape captions.mjs and assemble-index.mjs read. Frames with no audio/vo-NN.json (jobs voiced by
//       the skill's own step) keep their audio_meta.json entry; without `--frames` they'd all be
//       re-voiced, so an edit of such a job always names the changed frames.
//
// ELEVENLABS_API_KEY comes from the environment and is never printed. ELEVENLABS_API_BASE is for tests.
// Prints one JSON line.

import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const round = (n) => Number(n.toFixed(3));
const pad2 = (n) => String(n).padStart(2, '0');

function fail(message) {
  console.error(`voice: ${message}`);
  process.exit(1);
}

// ---------------------------------------------------------------- the brief

/** The YAML-ish front matter of BRIEF.md (flat `key: value` lines; quoted values are JSON strings). */
export function readBrief(text) {
  const m = /^---\n([\s\S]*?)\n---/.exec(text);
  const out = {};
  for (const line of (m?.[1] ?? '').split('\n')) {
    const kv = /^([\w-]+):\s*(.*)$/.exec(line);
    if (!kv) continue;
    let v = kv[2].trim();
    if (/^".*"$/.test(v)) {
      try {
        v = JSON.parse(v);
      } catch {
        v = v.slice(1, -1);
      }
    }
    out[kv[1]] = v;
  }
  return out;
}

/** The delivery profile in a brief: { settings, direction }, each null when the brief has none. */
export function deliveryFromBrief(brief) {
  let settings = null;
  if (brief.voice_settings) {
    try {
      settings = JSON.parse(brief.voice_settings);
    } catch {
      throw new Error(`BRIEF.md voice_settings is not valid JSON: ${brief.voice_settings}`);
    }
    if (!settings || typeof settings !== 'object' || Array.isArray(settings)) throw new Error('BRIEF.md voice_settings must be a JSON object.');
  }
  const direction = String(brief.voice_direction ?? '').trim() || null;
  return { settings, direction };
}

// ---------------------------------------------------------------- the request

/** The text-to-speech request body: the direction tag before the text, settings when the profile has them. */
export function ttsBody({ text, model, settings = null, direction = null }) {
  const body = { text: direction ? `${direction} ${text.trim()}` : text.trim(), model_id: model };
  if (settings) body.voice_settings = settings;
  return body;
}

const sortKeys = (o) => (o ? Object.fromEntries(Object.keys(o).sort().map((k) => [k, o[k]])) : null);

/**
 * The cache key of one narration. Without a profile it is the same key as before profiles existed, so
 * jobs in other voices keep their audio; with one, any change to the settings or the tag re-voices.
 */
export function narrationHash({ voiceId, model, text, settings = null, direction = null }) {
  const parts = [voiceId, model, text.trim()];
  if (settings || direction) parts.push(sortKeys(settings), direction || null);
  return createHash('sha256').update(JSON.stringify(parts)).digest('hex').slice(0, 24);
}

/**
 * Words with times from ElevenLabs' character alignment. A leading audio tag (the direction, or any
 * `[…]` the alignment starts with) is skipped, so it never becomes a word. Times are left as they are:
 * they are positions in the returned audio.
 */
export function wordsFromAlignment(a, { direction = null } = {}) {
  const chars = a?.characters ?? [];
  const starts = a?.character_start_times_seconds ?? [];
  const ends = a?.character_end_times_seconds ?? [];
  let from = 0;
  if (direction) {
    while (from < chars.length && /\s/.test(chars[from])) from++;
    const joined = chars.join('');
    if (joined.startsWith(direction, from)) from += direction.length;
    else if (chars[from] === '[') {
      const close = chars.indexOf(']', from);
      if (close !== -1 && close - from <= direction.length + 40) from = close + 1;
    }
  }
  const words = [];
  let cur = null;
  for (let i = from; i < chars.length; i++) {
    const c = chars[i];
    if (/\s/.test(c)) {
      if (cur) words.push(cur);
      cur = null;
      continue;
    }
    if (!cur) cur = { text: '', start: starts[i] ?? 0, end: ends[i] ?? 0 };
    cur.text += c;
    cur.end = ends[i] ?? cur.end;
  }
  if (cur) words.push(cur);
  return words.map((w) => ({ text: w.text, start: round(w.start), end: round(w.end) }));
}

/** Evenly spread words over the clip (used only if the timestamps endpoint isn't available). */
export function spreadWords(text, duration) {
  const parts = text.split(/\s+/).filter(Boolean);
  const total = parts.reduce((n, p) => n + p.length + 1, 0) || 1;
  let t = 0;
  return parts.map((p) => {
    const d = (duration * (p.length + 1)) / total;
    const w = { text: p, start: round(t), end: round(t + d * 0.9) };
    t += d;
    return w;
  });
}

// ---------------------------------------------------------------- ElevenLabs

const apiBase = () => (process.env.ELEVENLABS_API_BASE || 'https://api.elevenlabs.io').replace(/\/+$/, '');

export async function eleven(pathname, body, { json = true } = {}) {
  const key = process.env.ELEVENLABS_API_KEY;
  if (!key) throw new Error('ELEVENLABS_API_KEY is not set in this shell.');
  for (let attempt = 1; ; attempt++) {
    let res;
    try {
      res = await fetch(`${apiBase()}${pathname}`, {
        method: 'POST',
        headers: { 'xi-api-key': key, 'Content-Type': 'application/json', Accept: json ? 'application/json' : 'audio/mpeg' },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(240_000),
      });
    } catch (err) {
      if (attempt < 3) {
        await new Promise((r) => setTimeout(r, 2000 * attempt));
        continue;
      }
      throw new Error(`ElevenLabs ${pathname.split('?')[0]} unreachable: ${err.message}`);
    }
    if ((res.status === 429 || res.status >= 500) && attempt < 3) {
      await new Promise((r) => setTimeout(r, 4000 * attempt));
      continue;
    }
    if (!res.ok) {
      const text = (await res.text()).slice(0, 300);
      const e = new Error(`ElevenLabs ${pathname.split('?')[0]} answered ${res.status}: ${text}`);
      e.status = res.status;
      throw e;
    }
    return json ? res.json() : Buffer.from(await res.arrayBuffer());
  }
}

/**
 * One narration: mp3 bytes plus words (null if only plain speech was available). Only a model/endpoint
 * mismatch falls back to plain speech; auth, quota and voice errors throw. Both calls carry the profile.
 */
export async function speak({ voiceId, model, text, settings = null, direction = null }) {
  const q = '?output_format=mp3_44100_128';
  const body = ttsBody({ text, model, settings, direction });
  const voice = encodeURIComponent(voiceId);
  try {
    const res = await eleven(`/v1/text-to-speech/${voice}/with-timestamps${q}`, body);
    return { mp3: Buffer.from(res.audio_base64 ?? '', 'base64'), words: wordsFromAlignment(res.alignment ?? res.normalized_alignment, { direction }) };
  } catch (err) {
    if (![400, 404, 422].includes(err.status)) throw err;
    return { mp3: await eleven(`/v1/text-to-speech/${voice}${q}`, body, { json: false }), words: null };
  }
}

// ---------------------------------------------------------------- explainers

/** SCRIPT.md → [{ frame, text }], the same reading as product-launch-video's audio script. */
export function parseScript(md) {
  const out = [];
  let cur = null;
  const flush = () => {
    if (cur && cur.text.trim()) out.push({ frame: cur.frame, text: cur.text.trim() });
    cur = null;
  };
  for (const line of md.split(/\r?\n/)) {
    const h = line.match(/^#{2,3}\s+.*?\(frame\s+(\d+)\)/i);
    if (h) {
      flush();
      cur = { frame: Number(h[1]), text: '' };
      continue;
    }
    if (!cur) continue;
    if (/^\s*\*\*/.test(line)) continue;
    const m = line.match(/^(?: {4,}|\t)(.+)$/);
    if (m) cur.text += (cur.text ? ' ' : '') + m[1].trim();
  }
  flush();
  return out;
}

function parseArgs(argv) {
  const out = { _: [] };
  for (let i = 0; i < argv.length; i++) {
    if (argv[i].startsWith('--')) out[argv[i].slice(2)] = argv[++i];
    else out._.push(argv[i]);
  }
  return out;
}

function ffmpeg(args) {
  try {
    execFileSync('ffmpeg', ['-v', 'error', '-y', ...args], { stdio: ['ignore', 'pipe', 'pipe'] });
  } catch (err) {
    fail(`ffmpeg failed: ${String(err.stderr ?? '').trim().split('\n').slice(-5).join('\n')}`);
  }
}

function duration(file) {
  const d = Number(execFileSync('ffprobe', ['-v', 'error', '-show_entries', 'format=duration', '-of', 'csv=p=0', file], { encoding: 'utf8' }).trim());
  if (!Number.isFinite(d) || d <= 0) fail(`could not read the length of ${file}`);
  return d;
}

/** Silence before and after a frame's voice. */
function padFor(frame, a) {
  const per = a.pad ? JSON.parse(a.pad)[String(frame)] ?? {} : {};
  const num = (v, d) => (v == null ? d : Number(v));
  const lead = num(per.lead, num(a.lead, 0.35));
  const tail = num(per.tail, num(a.tail, 0.9));
  if (!(lead >= 0 && tail >= 0)) fail(`frame ${frame}: lead and tail must be zero or more seconds.`);
  return { lead, tail };
}

async function explainer(a) {
  const job = path.resolve(a.job ?? fail('--job is required'));
  const brief = readBrief(fs.readFileSync(path.join(job, 'BRIEF.md'), 'utf8'));
  // Briefs written before voice_id existed carry it only inside the `voice:` sentence.
  const voiceId = brief.voice_id || /\(([A-Za-z0-9]{10,})\)/.exec(brief.voice ?? '')?.[1];
  const model = brief.voice_model || /model\s+(\S+)/.exec(brief.voice ?? '')?.[1] || 'eleven_v4';
  if (!voiceId) fail('BRIEF.md names no voice_id.');
  let profile;
  try {
    profile = deliveryFromBrief(brief);
  } catch (err) {
    fail(err.message);
  }
  const scriptPath = path.join(job, a.script ?? 'SCRIPT.md');
  if (!fs.existsSync(scriptPath)) fail(`${path.basename(scriptPath)} not found.`);
  const lines = parseScript(fs.readFileSync(scriptPath, 'utf8'));
  if (!lines.length) fail('SCRIPT.md has no frames with spoken text (`## … (Frame N)` headings, text indented four spaces).');
  const only = a.frames ? new Set(a.frames.split(',').map(Number)) : null;

  const audioDir = path.join(job, 'audio');
  const voiceDir = path.join(job, 'assets', 'voice');
  const tmp = path.join(job, 'work', 'tts');
  for (const d of [audioDir, voiceDir, tmp]) fs.mkdirSync(d, { recursive: true });

  const generated = [];
  const reused = [];
  let characters = 0;
  for (const l of lines) {
    if (only && !only.has(l.frame)) continue;
    const id = pad2(l.frame);
    const metaFile = path.join(audioDir, `vo-${id}.json`);
    const raw = path.join(audioDir, `vo-${id}.raw.wav`);
    const hash = narrationHash({ voiceId, model, text: l.text, ...profile });
    const prev = fs.existsSync(metaFile) ? JSON.parse(fs.readFileSync(metaFile, 'utf8')) : null;
    let rawWords;
    if (prev?.hash === hash && prev.raw_words && fs.existsSync(raw)) {
      rawWords = prev.raw_words;
      reused.push(l.frame);
    } else {
      let out;
      try {
        out = await speak({ voiceId, model, text: l.text, ...profile });
      } catch (err) {
        fail(err.message);
      }
      if (!out.mp3?.length) fail(`ElevenLabs returned no audio for frame ${l.frame}.`);
      const mp3 = path.join(tmp, `${id}.mp3`);
      fs.writeFileSync(mp3, out.mp3);
      ffmpeg(['-i', mp3, '-ar', '44100', '-ac', '1', raw]);
      rawWords = out.words?.length ? out.words : spreadWords(l.text, duration(raw));
      generated.push(l.frame);
      characters += ttsBody({ text: l.text, model, ...profile }).text.length;
    }
    const { lead, tail } = padFor(l.frame, a);
    const out = path.join(voiceDir, `${id}.wav`);
    ffmpeg([
      '-f', 'lavfi', '-t', String(lead || 0.001), '-i', 'anullsrc=r=44100:cl=mono',
      '-i', raw,
      '-f', 'lavfi', '-t', String(tail || 0.001), '-i', 'anullsrc=r=44100:cl=mono',
      '-filter_complex', '[0:a][1:a][2:a]concat=n=3:v=0:a=1', '-ar', '44100', '-ac', '1', out,
    ]);
    const words = rawWords.map((w, i) => ({ id: `w${i}`, text: w.text, start: round(w.start + lead), end: round(w.end + lead) }));
    const record = {
      frame: l.frame,
      hash,
      voice_id: voiceId,
      model,
      voice_settings: profile.settings,
      direction: profile.direction,
      text: l.text,
      lead,
      tail,
      duration_s: round(duration(out)),
      words,
      raw_words: rawWords,
    };
    fs.writeFileSync(metaFile, `${JSON.stringify(record, null, 2)}\n`);
  }

  // audio_meta.json: voices rebuilt from every vo-NN.json; bgm and sfx kept as they are. A frame with no
  // vo-NN.json (voiced by the skill's own step, before this script existed) keeps its existing entry, so
  // `--frames` on an older job re-voices only those frames and never drops the others.
  const metaPath = path.join(job, 'audio_meta.json');
  const meta = fs.existsSync(metaPath) ? JSON.parse(fs.readFileSync(metaPath, 'utf8')) : { bgm: null, bgm_pending: false, sfx: [] };
  const previous = new Map((Array.isArray(meta.voices) ? meta.voices : []).map((v) => [Number(v.frame), v]));
  const records = new Map(
    fs
      .readdirSync(audioDir)
      .filter((f) => /^vo-\d+\.json$/.test(f))
      .map((f) => JSON.parse(fs.readFileSync(path.join(audioDir, f), 'utf8')))
      .map((v) => [v.frame, v]),
  );
  const kept = [];
  meta.voices = lines
    .map((l) => {
      const v = records.get(l.frame);
      if (v) return { frame: v.frame, path: `assets/voice/${pad2(v.frame)}.wav`, duration_s: v.duration_s, words: v.words };
      if (previous.has(l.frame)) kept.push(l.frame);
      return previous.get(l.frame) ?? null;
    })
    .filter(Boolean);
  fs.writeFileSync(metaPath, `${JSON.stringify(meta, null, 2)}\n`);

  console.log(
    JSON.stringify({
      step: 'explainer',
      generated,
      reused,
      // Frames voiced before this script (no audio/vo-NN.json) whose audio_meta.json entry was kept as is.
      kept,
      characters_billed_estimate: characters,
      voice_id: voiceId,
      model,
      voice_settings: profile.settings,
      direction: profile.direction,
      total_seconds: round(meta.voices.reduce((t, v) => t + v.duration_s, 0)),
    }),
  );
}

async function main() {
  const [step, ...rest] = process.argv.slice(2);
  if (step === 'explainer') await explainer(parseArgs(rest));
  else fail('step must be explainer');
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) await main();
