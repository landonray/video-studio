#!/usr/bin/env node
// TEST-ONLY stand-ins for ElevenLabs, Slack and the LLM Gateway, so tests never spend credits or post anywhere.
//   node e2e/fake-services.mjs [port]          (default 6399)
//
// ElevenLabs (point ELEVENLABS_API_BASE here):
//   GET  /v1/voices                         three voices, including Brian (the house default)
//   GET  /v1/user/subscription              { character_count, character_limit, … } (set with POST /__usage)
//   POST /v1/text-to-speech/:voice/with-timestamps   a tone 0.35 s per word, with character timings
//   POST /v1/text-to-speech/:voice          the same tone as plain mp3
//   POST /v1/music, POST /v1/sound-generation        a quiet tone of the asked length
// Slack (point SLACK_WEBHOOK_URL at /slack):
//   POST /slack                             records { text }
// LLM Gateway (point LLM_GATEWAY_URL here), for the talk-track split:
//   POST /api/v1/chat/completions           answers the forced assign_passages call: the script's
//                                           spoken paragraphs, one per slide (extra ones go on the last
//                                           slide). A script containing "[fake:invent]" gets a passage
//                                           that isn't in the script, which the app must reject.
// Inspection:
//   GET  /__posts   recorded Slack posts      GET /__calls   recorded ElevenLabs and gateway calls
//   POST /__usage   { character_count, character_limit, next_character_count_reset_unix }   POST /__reset

import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';

const port = Number(process.argv[2] ?? process.env.FAKE_SERVICES_PORT ?? 6399);
let posts = [];
let calls = [];
let usage = { character_count: 1000, character_limit: 300000, next_character_count_reset_unix: 1793568876 };
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'fake-services-'));

const VOICES = [
  { voice_id: 'nPczCjzI2devNBz1zQrb', name: 'Brian', category: 'professional', preview_url: 'https://example.com/brian.mp3' },
  { voice_id: 'EXAVITQu4vr4xnSDxMaL', name: 'Sarah - Mature, Reassuring, Confident', category: 'premade', preview_url: 'https://example.com/sarah.mp3' },
  { voice_id: 'JBFqnCBsd6RMkjVDRZzb', name: 'George - Warm, Captivating Storyteller', category: 'premade', preview_url: 'https://example.com/george.mp3' },
];

function tone(seconds, freq = 440, volume = 0.3) {
  const f = path.join(tmp, `tone-${seconds}-${freq}-${Date.now()}-${Math.random()}.mp3`);
  execFileSync('ffmpeg', ['-v', 'error', '-y', '-f', 'lavfi', '-i', `sine=frequency=${freq}:duration=${seconds}`, '-af', `volume=${volume}`, '-ar', '44100', '-ac', '1', '-b:a', '128k', f]);
  const buf = fs.readFileSync(f);
  fs.rmSync(f, { force: true });
  return buf;
}

/** Character timings like ElevenLabs': each word takes 0.35 s, its letters spread evenly. */
function alignment(text) {
  const characters = [...text];
  const starts = [];
  const ends = [];
  const perWord = 0.35;
  let word = -1;
  let pos = 0;
  let len = 1;
  let prevSpace = true;
  characters.forEach((c, i) => {
    if (/\s/.test(c)) {
      const t = Number(((word + 1) * perWord).toFixed(3));
      starts.push(t);
      ends.push(t);
      prevSpace = true;
      return;
    }
    if (prevSpace) {
      word++;
      pos = 0;
      len = /^\S+/.exec(characters.slice(i).join(''))[0].length;
      prevSpace = false;
    }
    const per = (perWord * 0.9) / len;
    starts.push(Number((word * perWord + pos * per).toFixed(3)));
    ends.push(Number((word * perWord + (pos + 1) * per).toFixed(3)));
    pos++;
  });
  return { characters, character_start_times_seconds: starts, character_end_times_seconds: ends, seconds: Math.max(0.5, (word + 1) * perWord) };
}

function body(req) {
  return new Promise((resolve) => {
    let s = '';
    req.on('data', (c) => (s += c));
    req.on('end', () => {
      try {
        resolve(s ? JSON.parse(s) : {});
      } catch {
        resolve({ raw: s });
      }
    });
  });
}

/** The fake gateway's split: blank-line paragraphs, minus headings and whole-italic stage directions. */
function fakeSplit(script, n) {
  if (script.includes('[fake:invent]')) return Array.from({ length: n }, (_, i) => (i === 0 ? 'Buy now and save fifty percent.' : ''));
  const paras = script
    .split(/\n\s*\n/)
    .map((p) => p.trim())
    .filter((p) => p && !p.startsWith('#') && !/^\*[^*]+\*$/.test(p));
  const out = Array.from({ length: n }, (_, i) => paras[i] ?? '');
  if (paras.length > n) out[n - 1] = paras.slice(n - 1).join('\n\n');
  return out;
}

const json = (res, code, obj) => {
  res.writeHead(code, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify(obj));
};

http
  .createServer(async (req, res) => {
    const url = new URL(req.url, `http://localhost:${port}`);
    const p = url.pathname;
    if (p === '/health') return json(res, 200, { ok: true });
    if (p === '/__posts') return json(res, 200, { posts });
    if (p === '/__calls') return json(res, 200, { calls });
    if (p === '/__reset' && req.method === 'POST') {
      posts = [];
      calls = [];
      usage = { character_count: 1000, character_limit: 300000, next_character_count_reset_unix: 1793568876 };
      return json(res, 200, { ok: true });
    }
    if (p === '/__usage' && req.method === 'POST') {
      usage = { ...usage, ...(await body(req)) };
      return json(res, 200, usage);
    }
    if (p === '/slack' && req.method === 'POST') {
      const b = await body(req);
      posts.push({ text: b.text, at: new Date().toISOString() });
      return json(res, 200, { ok: true });
    }
    if (p === '/api/v1/chat/completions' && req.method === 'POST') {
      if (!/^Bearer \S+/.test(req.headers.authorization ?? '')) return json(res, 401, { error: 'missing key' });
      const b = await body(req);
      const parts = b.messages?.[0]?.content ?? [];
      const text = parts.filter((c) => c.type === 'text').map((c) => c.text).join('\n');
      const script = /<script>\n([\s\S]*?)\n<\/script>/.exec(text)?.[1] ?? '';
      const slides = b.tools?.[0]?.function?.parameters?.properties?.passages?.maxItems ?? 0;
      const images = parts.filter((c) => c.type === 'image_url' && /^data:image\/jpeg;base64,/.test(c.image_url?.url ?? '')).length;
      calls.push({ path: p, model: b.model, runId: b.run_id, slides, images });
      const args = JSON.stringify({ passages: fakeSplit(script, slides) });
      return json(res, 200, {
        id: 'resp_fake',
        provider: 'anthropic',
        model: b.model,
        content: null,
        tool_calls: [{ id: 'call_fake', type: 'function', function: { name: 'assign_passages', arguments: args } }],
        finish_reason: 'tool_calls',
      });
    }
    if (p.startsWith('/v1/') && !req.headers['xi-api-key']) return json(res, 401, { detail: 'missing key' });
    if (p === '/v1/voices') return json(res, 200, { voices: VOICES });
    if (p === '/v1/user/subscription') {
      return json(res, 200, { tier: 'creator', ...usage });
    }
    const tts = /^\/v1\/text-to-speech\/([^/]+)(\/with-timestamps)?$/.exec(p);
    if (tts && req.method === 'POST') {
      const b = await body(req);
      calls.push({ path: p, voice: tts[1], model: b.model_id, text: b.text, voice_settings: b.voice_settings ?? null });
      usage.character_count += String(b.text ?? '').length;
      const a = alignment(String(b.text ?? ''));
      const audio = tone(a.seconds, 330);
      if (tts[2]) {
        const { seconds, ...al } = a;
        void seconds;
        return json(res, 200, { audio_base64: audio.toString('base64'), alignment: al, normalized_alignment: al });
      }
      res.writeHead(200, { 'Content-Type': 'audio/mpeg' });
      return res.end(audio);
    }
    if ((p === '/v1/music' || p === '/v1/sound-generation') && req.method === 'POST') {
      const b = await body(req);
      calls.push({ path: p, ...b });
      const seconds = p === '/v1/music' ? Number(b.music_length_ms ?? 10000) / 1000 : Number(b.duration_seconds ?? 1);
      res.writeHead(200, { 'Content-Type': 'audio/mpeg' });
      return res.end(tone(seconds, p === '/v1/music' ? 220 : 880, 0.2));
    }
    json(res, 404, { error: 'not_found', path: p });
  })
  .listen(port, '0.0.0.0', () => console.log(`fake services on http://localhost:${port}`));
