#!/usr/bin/env node
// Webinar → vertical shorts, built on HyperFrames. A job session runs it step by step;
// the session itself does the creative part (choosing the moments, checking the contact sheet).
//
//   transcribe  HyperFrames' transcriber (`hyperframes transcribe`, media-use's transcription
//               path: Parakeet if installed, else whisper.cpp) → JOB_DIR/transcript.json (word
//               timings) and transcript.txt (timestamped lines for reading).
//   peek        One frame of the source with the 9:16 crop window drawn on it, so the session can
//               choose a speaker crop position (`crop_x`, optional `crop_y` / `zoom`) per moment.
//   cut         For each moment in moments.json: cut the slice and frame it 9:16 with ffmpeg
//               (media-use's cut / reframe operations), then burn in word-timed captions that
//               HyperFrames renders (a transparent overlay). Writes shorts/<id>-<slug>.mp4.
//                 FRAMING speaker: a 9:16 crop of the source (position per moment).
//                 FRAMING slides:  the whole 16:9 frame, 1080 wide, in the upper middle over a
//                                  blurred, darkened copy of itself, so no slide text is cut off.
//               Captions sit in the lower third: brand font, current word in the brand colour (the
//               style comes from JOB_DIR/brand/captions.json, the request's pinned brand version).
//   contact     shorts/contact-v<N>.jpg: three frames from every short, one row per short.
//
// Every HyperFrames command runs pinned to 0.8.92 with the update switches off.
//
// Usage (JOB_DIR holds BRIEF.md with `source:`, `framing:` and `brand:` in its front matter):
//   node shorts.mjs transcribe --job JOB_DIR [--force]
//   node shorts.mjs peek       --job JOB_DIR --at <sec> [--moment <id>]
//   node shorts.mjs cut        --job JOB_DIR [--moment <id>[,<id>…]]      (default: every moment)
//   node shorts.mjs contact    --job JOB_DIR --version <N>
//
// moments.json:
//   { "fixes": { "Acmee": "Acme" },                     // optional caption spelling fixes
//     "moments": [ { "id": "m1", "title": "Plain-English title", "start": 21.7, "end": 71.7,
//                    "hook": "Why it works", "crop_x": 0.5, "crop_y": 0.5, "zoom": 1, "framing": "slides" } ] }
// Times are seconds in the source. crop_x / crop_y (0–1, default 0.5) are where the centre of the
// 9:16 window sits across / down the frame; zoom (1–1.5, default 1) crops a little tighter. Speaker
// framing only. A moment's own "framing" ("speaker" | "slides") overrides the brief's for that clip:
// a speaker request whose person is only a small webcam box falls back to "slides" rather than
// upscaling a thumbnail-sized region.
// Each step prints one JSON line. A cut whose result is the wrong size or length exits 2.
// No dependencies beyond Node 22, ffmpeg/ffprobe and npx.

import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const RUNNER = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const W = 1080;
const H = 1920;
const SLIDE_H = Math.round((W * 9) / 16 / 2) * 2; // 608: the full 16:9 frame at 1080 wide
const SLIDE_Y = 470; // upper middle: leaves the lower third for captions
const CAPTION_TOP = 1450; // px from the top where the caption block starts (lower third, above app UI)
const FPS = 30;
/** Tightest speaker crop: 1/1.5 of the source height (720 of 1080 px) stretched to 1920. */
const MAX_ZOOM = 1.5;
const HYPERFRAMES = ['--yes', 'hyperframes@0.8.92'];
const HYPERFRAMES_ENV = {
  HYPERFRAMES_SKIP_SKILLS: '1',
  HYPERFRAMES_NO_UPDATE_CHECK: '1',
  HYPERFRAMES_NO_AUTO_INSTALL: '1',
  // Long caption compositions can exceed HyperFrames' 60 s page-load default.
  PRODUCER_PAGE_NAVIGATION_TIMEOUT_MS: process.env.PRODUCER_PAGE_NAVIGATION_TIMEOUT_MS ?? '240000',
};
/** Whisper model when Parakeet isn't installed. English webinars: small.en (media-use transcribe.md). */
const WHISPER_MODEL = process.env.SHORTS_WHISPER_MODEL || 'small.en';

function fail(message, code = 1) {
  console.error(`shorts: ${message}`);
  process.exit(code);
}

function parseArgs(argv) {
  const out = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (!a.startsWith('--')) fail(`unexpected argument ${a}`);
    const next = argv[i + 1];
    if (next == null || next.startsWith('--')) out[a.slice(2)] = true;
    else {
      out[a.slice(2)] = next;
      i++;
    }
  }
  return out;
}

const round = (n) => Number(n.toFixed(3));
const escapeHtml = (s) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
const clamp = (n, lo, hi) => Math.min(hi, Math.max(lo, n));

// ------------------------------------------------------------------ job files

/** BRIEF.md front matter as a flat key → value map (values unquoted). */
export function readBrief(jobDir) {
  const text = fs.readFileSync(path.join(jobDir, 'BRIEF.md'), 'utf8');
  const fm = /^---\n([\s\S]*?)\n---/.exec(text)?.[1] ?? '';
  const out = {};
  for (const line of fm.split('\n')) {
    const m = /^([a-z_]+):\s*(.*)$/.exec(line);
    if (!m) continue;
    let v = m[2].trim();
    if (v.startsWith('"')) {
      try {
        v = JSON.parse(v);
      } catch {
        /* keep as written */
      }
    }
    out[m[1]] = v;
  }
  return out;
}

function jobInfo(jobDir) {
  const brief = readBrief(jobDir);
  if (!brief.source) fail('BRIEF.md has no `source:` line');
  const source = path.resolve(jobDir, brief.source);
  if (!source.startsWith(path.resolve(jobDir) + path.sep)) fail('the source must be inside the job folder');
  if (!fs.existsSync(source)) fail(`source not found: ${source}`);
  return { brief, source, framing: brief.framing === 'slides' ? 'slides' : 'speaker', brand: brief.brand || 'example' };
}

/** HyperFrames writes a flat word array; older transcripts wrap it in { words }. Both are accepted. */
export function transcriptWords(doc) {
  const list = Array.isArray(doc) ? doc : Array.isArray(doc?.words) ? doc.words : [];
  return list
    .map((w) => ({ text: String(w.text ?? '').trim(), start: Number(w.start), end: Number(w.end) }))
    .filter((w) => w.text && Number.isFinite(w.start) && Number.isFinite(w.end));
}

function readTranscript(jobDir) {
  const file = path.join(jobDir, 'transcript.json');
  if (!fs.existsSync(file)) fail('transcript.json is missing: run the transcribe step first');
  return transcriptWords(JSON.parse(fs.readFileSync(file, 'utf8')));
}

/** moments.json, validated. Throws a plain message on a bad file. */
export function parseMoments(doc, sourceSeconds = Infinity) {
  const list = Array.isArray(doc?.moments) ? doc.moments : null;
  if (!list?.length) throw new Error('moments.json has no moments');
  const seen = new Set();
  const moments = list.map((m, i) => {
    const id = typeof m.id === 'string' && /^[A-Za-z0-9_-]+$/.test(m.id) ? m.id : null;
    if (!id) throw new Error(`moment ${i + 1} needs an id made of letters, digits, - or _`);
    if (seen.has(id)) throw new Error(`moment id ${id} is used twice`);
    seen.add(id);
    const start = Number(m.start);
    const end = Number(m.end);
    if (!(Number.isFinite(start) && Number.isFinite(end) && start >= 0 && end > start)) throw new Error(`${id}: end must come after start`);
    if (end > sourceSeconds + 0.05) throw new Error(`${id}: ends at ${end}s but the recording is ${sourceSeconds}s long`);
    const unit = (v, d) => (v == null ? d : clamp(Number(v), 0, 1));
    return {
      id,
      title: typeof m.title === 'string' && m.title.trim() ? m.title.trim() : `Clip ${i + 1}`,
      start,
      end: Math.min(end, sourceSeconds),
      cropX: unit(m.crop_x, 0.5),
      cropY: unit(m.crop_y, 0.5),
      // Capped at 1.5: a tighter crop of 1080p footage upscales below ~720 px of height and goes soft.
      zoom: m.zoom == null ? 1 : clamp(Number(m.zoom) || 1, 1, MAX_ZOOM),
      framing: m.framing === 'slides' || m.framing === 'speaker' ? m.framing : null,
    };
  });
  const fixes = doc.fixes && typeof doc.fixes === 'object' && !Array.isArray(doc.fixes) ? doc.fixes : {};
  return { moments, fixes };
}

function readMomentsFile(jobDir, sourceSeconds) {
  const file = path.join(jobDir, 'moments.json');
  if (!fs.existsSync(file)) fail('moments.json is missing');
  try {
    return parseMoments(JSON.parse(fs.readFileSync(file, 'utf8')), sourceSeconds);
  } catch (err) {
    fail(err.message);
  }
}

/** The short's file name: <id>-<slug of the title>.mp4 */
export function shortFileName(m) {
  const slug = m.title
    .toLowerCase()
    .normalize('NFKD')
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '');
  // At most 50 characters, cut at a word boundary ("…-a-month", not "…-a-month-foreve").
  const cut = slug.slice(0, 51).lastIndexOf('-');
  const short = slug.length <= 50 ? slug : cut > 0 ? slug.slice(0, cut) : slug.slice(0, 50);
  return `${m.id}${short ? `-${short}` : ''}.mp4`;
}

// ------------------------------------------------------------------ captions

/** Words inside [start, end), re-timed to start at 0. */
export function clipWords(words, start, end) {
  return words
    .filter((w) => w.start >= start - 0.05 && w.start < end && String(w.text).trim())
    .map((w) => ({ text: String(w.text).trim(), start: round(Math.max(0, w.start - start)), end: round(Math.min(end, w.end) - start) }));
}

/**
 * Spelling fixes for words the transcriber mishears (e.g. "Acmee" → "Acme"). Whole words,
 * case-insensitive, keeping surrounding punctuation and a possessive 's.
 */
export function applyFixes(words, fixes) {
  const map = new Map(Object.entries(fixes ?? {}).map(([k, v]) => [k.toLowerCase(), String(v)]));
  if (!map.size) return words;
  return words.map((w) => {
    const m = /^([^\p{L}\p{N}]*)(.*?)('s|’s)?([^\p{L}\p{N}]*)$/u.exec(w.text);
    if (!m) return w;
    const fix = map.get(m[2].toLowerCase());
    return fix ? { ...w, text: `${m[1]}${fix}${m[3] ?? ''}${m[4]}` } : w;
  });
}

/** Groups words into short caption cues: ≤4 words / ≤24 characters, breaking at pauses and sentence ends. */
export function groupCues(words) {
  const cues = [];
  let cur = [];
  const flush = () => {
    if (cur.length) cues.push({ words: cur, start: cur[0].start, end: cur[cur.length - 1].end });
    cur = [];
  };
  words.forEach((w, i) => {
    const chars = [...cur, w].map((x) => x.text).join(' ').length;
    if (cur.length && (cur.length >= 4 || chars > 24 || w.start - cur[cur.length - 1].end > 0.5)) flush();
    cur.push(w);
    const next = words[i + 1];
    if (/[.!?]$/.test(w.text) || (/[,;:]$/.test(w.text) && cur.length >= 2) || !next) flush();
  });
  return cues;
}

/** The caption composition in the HyperFrames clip contract (hyperframes-core): one clip per spoken word. */
export function captionsHtml({ cues, duration, style, fontFile }) {
  const clips = [];
  cues.forEach((cue, c) => {
    const holdUntil = c + 1 < cues.length ? cues[c + 1].start : duration;
    cue.words.forEach((word, i) => {
      const inner = cue.words.map((w, j) => `<span${j === i ? ' class="hot"' : ''}>${escapeHtml(w.text)}</span>`).join(' ');
      const until = i === cue.words.length - 1 ? holdUntil : cue.words[i + 1].start;
      clips.push(
        `      <div class="clip cue" data-start="${round(word.start)}" data-duration="${round(Math.max(0.001, until - word.start))}" data-track-index="1"><span class="pill">${inner}</span></div>`,
      );
    });
  });
  return `<!doctype html>
<html lang="en">
  <head>
    <meta charset="UTF-8" />
    <meta name="viewport" content="width=${W}, height=${H}" />
    <style>
      @font-face { font-family: "CaptionFont"; src: url("assets/${fontFile}") format("${fontFormat(fontFile)}"); font-weight: 800; font-display: block; }
      * { margin: 0; padding: 0; box-sizing: border-box; }
      html, body { width: ${W}px; height: ${H}px; overflow: hidden; background: transparent; }
      .cue {
        position: absolute; left: 0; right: 0; top: ${CAPTION_TOP}px;
        padding: 0 ${Math.round(W * 0.07)}px; text-align: center;
        font-family: "CaptionFont", "Inter", "Helvetica Neue", Arial, sans-serif; font-weight: 800;
        font-size: ${Math.round(W * 0.074)}px; line-height: 1.15; letter-spacing: -0.02em;
        color: ${style.text};
        text-shadow: 0 0 3px rgba(0, 0, 0, 0.85), 0 4px 24px rgba(0, 0, 0, 0.7), 0 2px 4px rgba(0, 0, 0, 0.5);
      }
      /* Legible on any background (seen in testing: blue text vanished on a blue shirt and on blue
         slides; a light pill went grey on a white slide). A dark pill behind the line, and the current
         word in WHITE on a solid brand-colour box rather than brand-coloured text. */
      .cue .pill {
        background: rgba(0, 0, 0, 0.75); border-radius: 0.28em; padding: 0.08em 0.3em;
        -webkit-box-decoration-break: clone; box-decoration-break: clone;
      }
      .cue .hot {
        color: #FFFFFF; background: ${style.highlight}; border-radius: 0.2em; padding: 0 0.12em;
        text-shadow: none; -webkit-box-decoration-break: clone; box-decoration-break: clone;
      }
    </style>
  </head>
  <body>
    <div id="root" data-composition-id="main" data-no-timeline data-start="0" data-duration="${round(duration)}" data-width="${W}" data-height="${H}">
${clips.join('\n')}
    </div>
  </body>
</html>
`;
}

/**
 * The caption style: the job's own brand folder (JOB_DIR/brand/captions.json, written by the app from
 * the brand version the request pinned) first; else the old runner/brands/<brand>/captions.json (jobs
 * started before saved brands); else the built-in default. `fontPath` is the font file to copy: the
 * brand's own (JOB_DIR/brand/fonts/) when it has one, else this runner's fonts/.
 */
export function brandStyle(brand, jobDir) {
  const fallback = { font: 'Inter-800.woff2', text: '#FFFFFF', highlight: '#1A7CFF', fixes: {} };
  const own = jobDir ? path.join(jobDir, 'brand', 'captions.json') : null;
  const legacy = /^[a-z0-9-]+$/.test(brand ?? '') ? path.join(RUNNER, 'brands', brand, 'captions.json') : null;
  const file = [own, legacy].find((f) => f && fs.existsSync(f));
  const style = { ...fallback, ...(file ? JSON.parse(fs.readFileSync(file, 'utf8')) : {}) };
  style.font = path.basename(style.font);
  const brandFont = jobDir ? path.join(jobDir, 'brand', 'fonts', style.font) : null;
  style.fontPath = brandFont && fs.existsSync(brandFont) ? brandFont : path.join(RUNNER, 'fonts', style.font);
  if (!fs.existsSync(style.fontPath)) {
    style.font = fallback.font;
    style.fontPath = path.join(RUNNER, 'fonts', fallback.font);
  }
  return style;
}

/** The CSS @font-face format() for a font file. */
export function fontFormat(file) {
  return { woff: 'woff', ttf: 'truetype', otf: 'opentype' }[path.extname(file).slice(1).toLowerCase()] ?? 'woff2';
}

// ------------------------------------------------------------------ framing

/** The 9:16 window for speaker framing, in source pixels (even numbers, inside the frame). */
export function speakerCrop({ width, height, cropX = 0.5, cropY = 0.5, zoom = 1 }) {
  let ch = height / zoom;
  let cw = (ch * 9) / 16;
  if (cw > width) {
    cw = width;
    ch = Math.min(height, (cw * 16) / 9);
  }
  const even = (n) => Math.floor(n / 2) * 2;
  cw = Math.max(2, even(cw));
  ch = Math.max(2, even(ch));
  const x = even(clamp(cropX * width - cw / 2, 0, width - cw));
  const y = even(clamp(cropY * height - ch / 2, 0, height - ch));
  return { w: cw, h: ch, x, y };
}

/** ffmpeg filter graph for one short. Input 0 is the source slice, input 1 (if any) the captions. */
export function framingFilter({ framing, crop, captions }) {
  const base =
    framing === 'slides'
      ? [
          // Background: zoom to cover, blur (at half size, for speed), darken. Foreground: the whole frame.
          `[0:v]fps=${FPS},split=2[a][b]`,
          // Blur a slightly larger crop, then trim it: the blur darkens the outer ~20 px into a band.
          `[a]scale=${W / 2 + 64}:${H / 2 + 64}:force_original_aspect_ratio=increase,crop=${W / 2 + 64}:${H / 2 + 64},gblur=sigma=18,crop=${W / 2}:${H / 2},eq=brightness=-0.38:saturation=0.7,scale=${W}:${H}[bg]`,
          `[b]scale=${W}:${SLIDE_H}:force_original_aspect_ratio=decrease,pad=${W}:${SLIDE_H}:(ow-iw)/2:(oh-ih)/2:color=black[fg]`,
          `[bg][fg]overlay=0:${SLIDE_Y}[base]`,
        ]
      : [`[0:v]fps=${FPS},crop=${crop.w}:${crop.h}:${crop.x}:${crop.y},scale=${W}:${H}:flags=lanczos,setsar=1[base]`];
  return [...base, captions ? `[base][1:v]overlay=0:0:eof_action=pass,format=yuv420p[v]` : `[base]format=yuv420p[v]`].join(';');
}

// ------------------------------------------------------------------ helpers

function run(cmd, args, opts = {}) {
  try {
    return execFileSync(cmd, args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], maxBuffer: 64 * 1024 * 1024, ...opts });
  } catch (err) {
    const detail = [err.stderr, err.stdout].map((s) => String(s ?? '').trim()).filter(Boolean).join('\n').split('\n').slice(-15).join('\n');
    fail(`${cmd} failed.\n${detail}`);
  }
}

function probe(file) {
  const info = JSON.parse(
    run('ffprobe', ['-v', 'error', '-show_entries', 'stream=codec_type,width,height', '-show_entries', 'format=duration', '-of', 'json', file]),
  );
  const v = info.streams?.find((s) => s.codec_type === 'video');
  return {
    width: v?.width ?? 0,
    height: v?.height ?? 0,
    duration: Number(info.format?.duration) || 0,
    hasAudio: !!info.streams?.some((s) => s.codec_type === 'audio'),
  };
}

const hyperframes = (args, opts = {}) =>
  execFileSync('npx', [...HYPERFRAMES, ...args], {
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
    env: { ...process.env, ...HYPERFRAMES_ENV },
    maxBuffer: 64 * 1024 * 1024,
    ...opts,
  });

const clockTime = (s) => `${String(Math.floor(s / 60)).padStart(2, '0')}:${(s % 60).toFixed(1).padStart(4, '0')}`;

/** Timestamped lines for reading: one per sentence (or long pause, or ~30 words). */
export function transcriptLines(words) {
  const lines = [];
  let cur = [];
  const flush = () => {
    if (cur.length) lines.push(`[${clockTime(cur[0].start)} = ${round(cur[0].start)}s] ${cur.map((w) => w.text).join(' ')}`);
    cur = [];
  };
  words.forEach((w, i) => {
    if (cur.length && w.start - cur[cur.length - 1].end > 1.2) flush();
    cur.push(w);
    if (/[.!?]$/.test(w.text) || cur.length >= 30 || i === words.length - 1) flush();
  });
  return lines;
}

// ------------------------------------------------------------------ steps

function transcribe(a) {
  const jobDir = path.resolve(a.job);
  const { source } = jobInfo(jobDir);
  const out = path.join(jobDir, 'transcript.json');
  const fresh = fs.existsSync(out) && fs.statSync(out).size > 2 && fs.statSync(out).mtimeMs >= fs.statSync(source).mtimeMs;
  let engine = 'cached';
  if (!fresh || a.force) {
    fs.rmSync(out, { force: true });
    let result;
    try {
      result = hyperframes(['transcribe', source, '--dir', jobDir, '--engine', 'auto', '--model', WHISPER_MODEL, '--language', 'en', '--json']);
    } catch (err) {
      fail(`transcription failed.\n${String(err.stderr ?? err.message).split('\n').slice(-15).join('\n')}`);
    }
    const info = JSON.parse(result.trim().split('\n').pop() || '{}');
    if (info.transcriptPath && path.resolve(info.transcriptPath) !== out) fs.copyFileSync(info.transcriptPath, out);
    if (!fs.existsSync(out)) fail('transcription produced no transcript.json');
    engine = info.engine ?? 'unknown';
  }
  const words = readTranscript(jobDir);
  if (!words.length) fail('the transcript is empty: is there speech in the recording?', 2);
  fs.writeFileSync(path.join(jobDir, 'transcript.txt'), `${transcriptLines(words).join('\n')}\n`);
  console.log(
    JSON.stringify({ transcript: out, transcript_txt: path.join(jobDir, 'transcript.txt'), words: words.length, source_seconds: round(probe(source).duration), engine }),
  );
}

function peek(a) {
  const jobDir = path.resolve(a.job);
  const { source } = jobInfo(jobDir);
  const info = probe(source);
  const at = clamp(Number(a.at) || 0, 0, Math.max(0, info.duration - 0.1));
  let m = { cropX: 0.5, cropY: 0.5, zoom: 1, id: 'default' };
  if (a.moment) {
    m = readMomentsFile(jobDir, info.duration).moments.find((x) => x.id === a.moment) ?? fail(`no moment ${a.moment}`);
  }
  const c = speakerCrop({ width: info.width, height: info.height, cropX: m.cropX, cropY: m.cropY, zoom: m.zoom });
  const out = path.join(jobDir, 'work', 'peek', `${m.id}-${Math.round(at)}s.jpg`);
  fs.mkdirSync(path.dirname(out), { recursive: true });
  // Thin lines every 10% across (thicker at 50%), the 9:16 window in yellow.
  const lines = Array.from({ length: 9 }, (_, i) => `drawbox=x=${Math.round(((i + 1) * info.width) / 10)}:y=0:w=${i === 4 ? 6 : 2}:h=ih:color=white@0.6:t=fill`);
  const vf = [...lines, `drawbox=x=${c.x}:y=${c.y}:w=${c.w}:h=${c.h}:color=yellow:t=8`, 'scale=960:-2'].join(',');
  run('ffmpeg', ['-v', 'error', '-y', '-ss', String(at), '-i', source, '-frames:v', '1', '-vf', vf, out]);
  console.log(JSON.stringify({ image: out, at, crop: c, source: { width: info.width, height: info.height } }));
}

function renderCaptions({ workDir, cues, duration, style }) {
  const assets = path.join(workDir, 'assets');
  fs.mkdirSync(assets, { recursive: true });
  fs.copyFileSync(style.fontPath, path.join(assets, style.font));
  fs.writeFileSync(
    path.join(workDir, 'hyperframes.json'),
    `${JSON.stringify({ $schema: 'https://hyperframes.heygen.com/schema/hyperframes.json', paths: { blocks: 'compositions', components: 'compositions/components', assets: 'assets' } }, null, 2)}\n`,
  );
  fs.writeFileSync(path.join(workDir, 'index.html'), captionsHtml({ cues, duration, style, fontFile: style.font }));
  const out = path.join(workDir, 'captions.mov');
  // MOV (ProRes 4444), not WebM: ffmpeg decodes WebM's alpha as opaque.
  for (let attempt = 1; attempt <= 3; attempt++) {
    fs.rmSync(out, { force: true });
    try {
      hyperframes(['render', '--format', 'mov', '-o', out, '--fps', String(FPS), '--quiet', workDir]);
    } catch (err) {
      if (attempt === 3) fail(`rendering the captions failed.\n${String(err.stderr ?? err.message).split('\n').slice(-15).join('\n')}`);
    }
    // Judge by the file, not the exit code.
    if (fs.existsSync(out) && fs.statSync(out).size > 0) return out;
  }
  fail('rendering the captions produced no file.');
}

function cutOne({ jobDir, source, info, framing: requested, style, words, fixes, m }) {
  const framing = m.framing ?? requested;
  const duration = round(m.end - m.start);
  const out = path.join(jobDir, 'shorts', shortFileName(m));
  const workDir = path.join(jobDir, 'work', 'shorts', m.id);
  fs.rmSync(workDir, { recursive: true, force: true });
  fs.mkdirSync(workDir, { recursive: true });
  fs.mkdirSync(path.dirname(out), { recursive: true });

  const cues = groupCues(applyFixes(clipWords(words, m.start, m.end), { ...style.fixes, ...fixes }));
  const captions = cues.length ? renderCaptions({ workDir, cues, duration, style }) : null;
  const crop = framing === 'speaker' ? speakerCrop({ width: info.width, height: info.height, cropX: m.cropX, cropY: m.cropY, zoom: m.zoom }) : null;
  const args = ['-v', 'error', '-y', '-ss', String(m.start), '-t', String(duration), '-i', source];
  if (captions) args.push('-i', captions);
  args.push(
    '-filter_complex', framingFilter({ framing, crop, captions: !!captions }), '-map', '[v]', '-map', '0:a?',
    '-c:v', 'libx264', '-preset', 'medium', '-crf', '20', '-r', String(FPS),
    '-c:a', 'aac', '-b:a', '160k', '-t', String(duration), '-movflags', '+faststart', out,
  );
  run('ffmpeg', args);

  const got = probe(out);
  const problems = [];
  if (got.width !== W || got.height !== H) problems.push(`${m.id} is ${got.width}x${got.height}, not ${W}x${H}`);
  if (Math.abs(got.duration - duration) > 0.25) problems.push(`${m.id} is ${round(got.duration)}s long, expected ${duration}s`);
  if (info.hasAudio && !got.hasAudio) problems.push(`${m.id} has no sound`);
  return { id: m.id, out, duration_seconds: round(got.duration), cues: cues.length, framing, crop, problems };
}

function cut(a) {
  const jobDir = path.resolve(a.job);
  const { source, framing, brand } = jobInfo(jobDir);
  const info = probe(source);
  const { moments, fixes } = readMomentsFile(jobDir, info.duration);
  const only = typeof a.moment === 'string' ? a.moment.split(',').map((s) => s.trim()) : null;
  const chosen = only ? moments.filter((m) => only.includes(m.id)) : moments;
  if (only && chosen.length !== only.length) fail(`unknown moment id in --moment ${a.moment}`);
  const words = readTranscript(jobDir);
  const style = brandStyle(brand, jobDir);
  let bad = false;
  for (const m of chosen) {
    const r = cutOne({ jobDir, source, info, framing, style, words, fixes, m });
    if (r.problems.length) bad = true;
    console.log(JSON.stringify(r));
  }
  if (bad) process.exit(2);
}

function contact(a) {
  const jobDir = path.resolve(a.job);
  const version = Number(a.version);
  if (!Number.isInteger(version) || version < 1) fail('--version must be a whole number');
  const { moments } = readMomentsFile(jobDir);
  const shorts = moments.map((m) => path.join(jobDir, 'shorts', shortFileName(m))).filter((f) => fs.existsSync(f));
  if (!shorts.length) fail('no shorts to show yet');
  const tmp = path.join(jobDir, 'work', 'contact');
  fs.rmSync(tmp, { recursive: true, force: true });
  fs.mkdirSync(tmp, { recursive: true });
  const rows = [];
  shorts.forEach((file, r) => {
    const d = probe(file).duration;
    const frames = [0.2, 0.5, 0.8].map((f, i) => {
      const img = path.join(tmp, `${r}-${i}.jpg`);
      run('ffmpeg', ['-v', 'error', '-y', '-ss', String(round(d * f)), '-i', file, '-frames:v', '1', '-vf', 'scale=360:640', img]);
      return img;
    });
    const row = path.join(tmp, `row-${r}.jpg`);
    run('ffmpeg', ['-v', 'error', '-y', ...frames.flatMap((f) => ['-i', f]), '-filter_complex', 'hstack=inputs=3', row]);
    rows.push(row);
  });
  const out = path.join(jobDir, 'shorts', `contact-v${version}.jpg`);
  const stack = rows.length === 1 ? ['-vf', 'null'] : ['-filter_complex', `vstack=inputs=${rows.length}`];
  run('ffmpeg', ['-v', 'error', '-y', ...rows.flatMap((f) => ['-i', f]), ...stack, out]);
  console.log(JSON.stringify({ contact_sheet: out, shorts: shorts.length }));
}

function main() {
  const [step, ...rest] = process.argv.slice(2);
  const a = parseArgs(rest);
  if (!a.job || a.job === true) fail('--job JOB_DIR is required');
  const steps = { transcribe, peek, cut, contact };
  if (!steps[step]) fail(`unknown step "${step}" (transcribe, peek, cut or contact)`);
  steps[step](a);
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) main();
