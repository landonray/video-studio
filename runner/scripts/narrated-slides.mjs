#!/usr/bin/env node
// Builds a NARRATED SLIDES video in a Video Studio job folder, in four steps the job
// session runs one at a time (updating status.json between them):
//
//   node scripts/narrated-slides.mjs narrate --job <JOB_DIR>
//       One ElevenLabs narration per slide from talk-track.json, in the brief's voice and model,
//       with word timestamps, sent with the brief's delivery profile (voice_settings and the
//       voice_direction tag, via voice.mjs; the tag never becomes a caption word). A slide whose
//       text, voice, model and profile are unchanged keeps its audio, so a review change to slide 2
//       re-voices slide 2 only.
//   node scripts/narrated-slides.mjs sound --job <JOB_DIR> [--music-prompt "<prompt>"]
//       The house sound when the brief says `music: yes`: an ElevenLabs Music bed and one soft
//       whoosh for the slide changes. Made once; later versions reuse them. Never fatal.
//   node scripts/narrated-slides.mjs compose --job <JOB_DIR>
//       Writes the HyperFrames project in work/composition/ and timing.json: each slide on screen
//       for exactly lead-in + narration + breath (3 s with music only when its text is empty),
//       a gentle push-in, 0.5 s crossfades centred on each change, optional captions, music ducked
//       under the voice, whooshes at about 25% volume.
//   node scripts/narrated-slides.mjs render --job <JOB_DIR> --version <N>
//       Runs `hyperframes check`, renders renders/video-v<N>.mp4 (refuses to overwrite one),
//       writes renders/contact-v<N>.jpg (one frame from the middle of every slide) and measures
//       from the video itself how long each slide is on screen (renders/verify-v<N>.json).
//
// Every HyperFrames command runs pinned to 0.8.92 with the update switches off.
// ElevenLabs uses ELEVENLABS_API_KEY from the environment and never prints it.
// Each step prints one JSON line. No dependencies beyond Node 22, ffmpeg/ffprobe and npx.

import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { groupCues } from './shorts.mjs';
import { deliveryFromBrief, eleven, narrationHash, readBrief, speak, spreadWords, ttsBody, wordsFromAlignment } from './voice.mjs';

export { narrationHash, readBrief, spreadWords, wordsFromAlignment };

const RUNNER = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const HYPERFRAMES = ['--yes', 'hyperframes@0.8.92'];
const HYPERFRAMES_ENV = {
  HYPERFRAMES_SKIP_SKILLS: '1',
  HYPERFRAMES_NO_UPDATE_CHECK: '1',
  HYPERFRAMES_NO_AUTO_INSTALL: '1',
  PRODUCER_PAGE_NAVIGATION_TIMEOUT_MS: process.env.PRODUCER_PAGE_NAVIGATION_TIMEOUT_MS ?? '240000',
};

/** Timing rules (seconds). */
export const LEAD = 0.3; // after a slide appears, before its narration starts
export const BREATH = 0.7; // after the narration, before the next slide
export const EMPTY_SLIDE = 3; // a slide with no narration: music only
export const FADE = 0.5; // crossfade, centred on each slide change
export const TAIL = 0.5; // extra hold on the last slide before the fade-out
export const FPS = 30;
const DEFAULT_MUSIC_PROMPT =
  'Warm optimistic tech presentation. Instrumental background bed: soft plucked synths, light piano, gentle modern pulse, calm and steady from the first second, no vocals.';
const WHOOSH_PROMPT = 'Soft airy whoosh transition, subtle and short, clean, no impact.';

export const FORMATS = {
  '1920x1080': { w: 1920, h: 1080 },
  '1080x1920': { w: 1080, h: 1920 },
  '1080x1350': { w: 1080, h: 1350 },
};

function fail(message) {
  console.error(`narrated-slides: ${message}`);
  process.exit(1);
}

const round = (n) => Number(n.toFixed(3));
const pad = (n) => String(n).padStart(2, '0');
const escapeHtml = (s) => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

// ---------------------------------------------------------------- inputs

function loadJob(job) {
  const brief = readBrief(fs.readFileSync(path.join(job, 'BRIEF.md'), 'utf8'));
  if (brief.workflow !== 'narrated-slides') fail('BRIEF.md is not a narrated-slides brief.');
  const track = JSON.parse(fs.readFileSync(path.join(job, 'talk-track.json'), 'utf8'));
  const slides = (track.slides ?? []).map((s) => ({ slide: Number(s.slide), image: s.image ?? `slides/${pad(s.slide)}.png`, text: String(s.text ?? '').trim() }));
  if (!slides.length) fail('talk-track.json lists no slides.');
  const format = FORMATS[brief.aspect] ?? FORMATS['1920x1080'];
  let delivery;
  try {
    delivery = deliveryFromBrief(brief);
  } catch (err) {
    fail(err.message);
  }
  return {
    brief,
    slides,
    format,
    aspect: brief.aspect in FORMATS ? brief.aspect : '1920x1080',
    voiceId: brief.voice_id,
    model: brief.voice_model || 'eleven_v4',
    settings: delivery.settings,
    direction: delivery.direction,
    captions: brief.captions === 'yes',
    music: brief.music !== 'no',
    brand: brief.brand || 'example',
  };
}

function parseArgs(argv) {
  const out = { _: [] };
  for (let i = 0; i < argv.length; i++) {
    if (argv[i].startsWith('--')) out[argv[i].slice(2)] = argv[++i];
    else out._.push(argv[i]);
  }
  return out;
}

function run(cmd, args, opts = {}) {
  try {
    return execFileSync(cmd, args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], maxBuffer: 256 * 1024 * 1024, ...opts });
  } catch (err) {
    const detail = [err.stderr, err.stdout].map((s) => String(s ?? '').trim()).filter(Boolean).join('\n').split('\n').slice(-20).join('\n');
    fail(`${cmd} ${args[0] ?? ''} failed.\n${detail}`);
  }
}

function probeDuration(file) {
  const d = Number(run('ffprobe', ['-v', 'error', '-show_entries', 'format=duration', '-of', 'csv=p=0', file]).trim());
  if (!Number.isFinite(d) || d <= 0) fail(`could not read the length of ${file}`);
  return d;
}

// ---------------------------------------------------------------- ElevenLabs

/** This job's narration settings, the cache key's inputs. */
const voiceOf = (j, text) => ({ voiceId: j.voiceId, model: j.model, text, settings: j.settings, direction: j.direction });

async function narrate(job) {
  const j = loadJob(job);
  if (!j.voiceId) fail('BRIEF.md has no voice_id.');
  const audioDir = path.join(job, 'audio');
  const tmp = path.join(job, 'work', 'tts');
  fs.mkdirSync(audioDir, { recursive: true });
  fs.mkdirSync(tmp, { recursive: true });
  const generated = [];
  const reused = [];
  let characters = 0;
  for (const s of j.slides) {
    const base = path.join(audioDir, pad(s.slide));
    if (!s.text) {
      for (const ext of ['.wav', '.json']) fs.rmSync(base + ext, { force: true });
      continue;
    }
    const hash = narrationHash(voiceOf(j, s.text));
    const meta = fs.existsSync(`${base}.json`) ? JSON.parse(fs.readFileSync(`${base}.json`, 'utf8')) : null;
    if (meta?.hash === hash && fs.existsSync(`${base}.wav`)) {
      reused.push(s.slide);
      continue;
    }
    // Only a model/endpoint mismatch falls back to plain speech (inside speak); auth, quota and voice errors stop here.
    let { mp3, words } = await speak(voiceOf(j, s.text)).catch((e) => fail(e.message));
    if (!mp3?.length) fail(`ElevenLabs returned no audio for slide ${s.slide}.`);
    const mp3File = path.join(tmp, `${pad(s.slide)}.mp3`);
    fs.writeFileSync(mp3File, mp3);
    run('ffmpeg', ['-v', 'error', '-y', '-i', mp3File, '-ar', '44100', '-ac', '1', `${base}.wav`]);
    const duration = round(probeDuration(`${base}.wav`));
    if (!words?.length) words = spreadWords(s.text, duration);
    const record = { slide: s.slide, hash, voice_id: j.voiceId, model: j.model, voice_settings: j.settings, direction: j.direction, text: s.text, duration_seconds: duration, words };
    fs.writeFileSync(`${base}.json`, `${JSON.stringify(record, null, 2)}\n`);
    generated.push(s.slide);
    characters += ttsBody(voiceOf(j, s.text)).text.length;
  }
  console.log(
    JSON.stringify({ step: 'narrate', generated, reused, characters_billed_estimate: characters, voice_id: j.voiceId, model: j.model, voice_settings: j.settings, direction: j.direction }),
  );
}

// ---------------------------------------------------------------- timing + composition

/** Per-slide timing from narration lengths (null = empty slide). Pure: easy to test. */
export function computeTiming(narrations) {
  let t = 0;
  const slides = narrations.map((n, i) => {
    const last = i === narrations.length - 1;
    const base = n ? LEAD + n.duration + BREATH : EMPTY_SLIDE;
    const duration = round(base + (last ? TAIL : 0));
    const s = {
      slide: n?.slide ?? i + 1,
      start: round(t),
      end: round(t + duration),
      duration,
      narration_seconds: n ? n.duration : 0,
      voice_start: n ? round(t + LEAD) : null,
      empty: !n,
    };
    t += duration;
    return s;
  });
  return { fps: FPS, lead: LEAD, breath: BREATH, fade: FADE, duration: round(t), slides };
}

/** Music level over time: low under each narration, higher between, faded in and out. */
export function musicLane(timing, { bed = 0.32, duck = 0.1, ramp = 0.3 } = {}) {
  const pts = [{ t: 0, v: 0 }, { t: 1, v: bed }];
  for (const s of timing.slides) {
    if (s.voice_start == null) continue;
    const a = Math.max(1, s.voice_start - ramp);
    const b = s.voice_start + s.narration_seconds;
    pts.push({ t: round(a), v: bed }, { t: round(a + ramp), v: duck }, { t: round(b), v: duck }, { t: round(b + ramp), v: bed });
  }
  const end = timing.duration;
  pts.push({ t: round(Math.max(end - 1.5, 1)), v: bed }, { t: round(end), v: 0 });
  // Keep times strictly increasing.
  const clean = [];
  for (const p of pts) {
    if (p.t > end) continue;
    if (clean.length && p.t <= clean[clean.length - 1].t) clean[clean.length - 1] = { t: clean[clean.length - 1].t, v: p.v };
    else clean.push(p);
  }
  return { version: 1, lanes: [{ target: 'volume', points: clean }] };
}

/** Where the slide sits in the frame: full frame for 16:9, fitted 16:9 box otherwise. */
export function slideBox(format) {
  if (format.w / format.h > 1.5) return { x: 0, y: 0, w: format.w, h: format.h, captionBottom: 64, captionSize: 50, pill: true };
  const h = Math.round((format.w * 9) / 16);
  const y = format.h > 1600 ? Math.round((format.h - h) / 2 - 180) : Math.round((format.h - h) / 2 - 90);
  return {
    x: 0,
    y,
    w: format.w,
    h,
    captionBottom: format.h > 1600 ? Math.round(format.h - (y + h) - 330) : Math.round(format.h - (y + h) - 210),
    captionSize: format.h > 1600 ? 66 : 54,
    pill: false,
  };
}

export function compositionHtml({ timing, format, captions, words, style, hasMusic, hasWhoosh, whooshSeconds = 0.8 }) {
  const { w, h } = format;
  const box = slideBox(format);
  const fullFrame = box.w === w && box.h === h;
  const half = FADE / 2;
  const n = timing.slides.length;
  const clips = [];
  const audio = [];
  const tl = [];
  timing.slides.forEach((s, i) => {
    const id = pad(s.slide);
    const start = i === 0 ? 0 : s.start - half;
    const end = i === n - 1 ? s.end : s.end + half;
    clips.push(
      `      <div id="slide-${id}" class="clip slide" data-start="${round(start)}" data-duration="${round(end - start)}" data-track-index="${i % 2}">
        <div id="inner-${id}" class="inner">
          <img class="bg" src="assets/slides/${id}-bg.jpg" alt="" />
          <div class="fg-box"><img id="fg-${id}" class="fg" src="assets/slides/${id}.png" alt="" /></div>
        </div>
      </div>`,
    );
    // A gentle push-in across the slide's whole time on screen.
    tl.push(`tl.fromTo("#fg-${id}", { scale: 1 }, { scale: 1.04, duration: ${round(end - start)}, ease: "none" }, ${round(start)});`);
    if (i > 0) tl.push(`tl.fromTo("#inner-${id}", { opacity: 0 }, { opacity: 1, duration: ${FADE}, ease: "power1.inOut" }, ${round(start)});`);
    if (i === n - 1) tl.push(`tl.to("#inner-${id}", { opacity: 0, duration: 0.6, ease: "power1.in" }, ${round(s.end - 0.6)});`);
    if (s.voice_start != null) {
      audio.push(
        `      <audio id="vo-${id}" src="assets/voice/${id}.wav" data-start="${s.voice_start}" data-duration="${s.narration_seconds}" data-track-index="10" data-volume="1"></audio>`,
      );
    }
    if (hasWhoosh && i > 0) {
      const at = Math.max(0, s.start - 0.35);
      audio.push(
        `      <audio id="sfx-${id}" src="assets/whoosh.wav" data-start="${round(at)}" data-duration="${round(whooshSeconds)}" data-track-index="12" data-volume="0.25"></audio>`,
      );
    }
  });
  if (hasMusic) {
    audio.push(
      `      <audio id="music-bed" src="assets/music-bed.wav" data-start="0" data-duration="${timing.duration}" data-track-index="11" data-volume="1" data-automation='${JSON.stringify(musicLane(timing))}'></audio>`,
    );
  }
  const cues = [];
  if (captions) {
    timing.slides.forEach((s) => {
      const list = words[s.slide];
      if (!list?.length || s.voice_start == null) return;
      for (const cue of groupCues(list)) cues.push({ ...cue, offset: s.voice_start, slideEnd: s.voice_start + s.narration_seconds });
    });
  }
  const capClips = [];
  cues.forEach((cue, c) => {
    const next = cues[c + 1];
    const holdUntil = next && next.offset === cue.offset ? next.start : cue.slideEnd - cue.offset;
    cue.words.forEach((word, k) => {
      const inner = cue.words.map((x, j) => `<span${j === k ? ' class="hot"' : ''}>${escapeHtml(x.text)}</span>`).join(' ');
      const until = k === cue.words.length - 1 ? holdUntil : cue.words[k + 1].start;
      const at = cue.offset + word.start;
      capClips.push(
        `      <div class="clip cue" data-start="${round(at)}" data-duration="${round(Math.max(0.04, until - word.start))}" data-track-index="20"><span class="cue-text">${inner}</span></div>`,
      );
    });
  });
  return `<!doctype html>
<html lang="en">
  <head>
    <meta charset="UTF-8" />
    <meta name="viewport" content="width=${w}, height=${h}" />
    <script src="https://cdn.jsdelivr.net/npm/gsap@3.14.2/dist/gsap.min.js"></script>
    <style>
      @font-face { font-family: "CaptionFont"; src: url("assets/${style.font}") format("${fontFormat(style.font)}"); font-weight: 800; font-display: block; }
      * { margin: 0; padding: 0; box-sizing: border-box; }
      html, body { background: #000; overflow: hidden; }
      #root { position: relative; width: 100%; height: 100%; overflow: hidden; background: #000; }
      .slide { position: absolute; inset: 0; }
      .inner { position: absolute; inset: 0; overflow: hidden; }
      .bg { position: absolute; inset: 0; width: 100%; height: 100%; object-fit: cover; ${fullFrame ? 'display: none;' : ''} }
      .fg-box { position: absolute; left: ${box.x}px; top: ${box.y}px; width: ${box.w}px; height: ${box.h}px; overflow: hidden; }
      .fg { display: block; width: 100%; height: 100%; object-fit: contain; }
      .cue { position: absolute; left: 0; right: 0; bottom: ${box.captionBottom}px; display: flex; justify-content: center; padding: 0 ${Math.round(w * 0.06)}px; }
      .cue-text {
        display: block; text-align: center; font-family: "CaptionFont", "Inter", "Helvetica Neue", Arial, sans-serif; font-weight: 800;
        font-size: ${box.captionSize}px; line-height: 1.2; letter-spacing: -0.01em; color: ${style.text};
        ${box.pill ? 'background: rgba(10, 14, 22, 0.72); border-radius: 18px; padding: 10px 26px;' : 'text-shadow: 0 4px 24px rgba(0,0,0,0.7), 0 2px 4px rgba(0,0,0,0.5);'}
      }
      .cue .hot { color: ${style.highlight}; }
    </style>
  </head>
  <body>
    <div id="root" data-composition-id="main" data-start="0" data-duration="${timing.duration}" data-width="${w}" data-height="${h}">
${clips.join('\n')}
${capClips.join('\n')}
${audio.join('\n')}
    </div>
    <script>
      const tl = gsap.timeline({ paused: true });
      ${tl.join('\n      ')}
      window.__timelines["main"] = tl;
    </script>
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
function brandStyle(brand, jobDir) {
  const fallback = { font: 'Inter-800.woff2', text: '#FFFFFF', highlight: '#1A7CFF' };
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
function fontFormat(file) {
  return { woff: 'woff', ttf: 'truetype', otf: 'opentype' }[path.extname(file).slice(1).toLowerCase()] ?? 'woff2';
}

function narrationsOf(job, j) {
  return j.slides.map((s) => {
    if (!s.text) return null;
    const file = path.join(job, 'audio', `${pad(s.slide)}.json`);
    if (!fs.existsSync(file)) fail(`slide ${s.slide} has no narration yet. Run the narrate step first.`);
    const meta = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (meta.hash !== narrationHash(voiceOf(j, s.text))) {
      fail(`slide ${s.slide}'s narration is out of date (its text, voice or delivery changed). Run the narrate step again.`);
    }
    return { slide: s.slide, duration: meta.duration_seconds, words: meta.words };
  });
}

function estimateTotal(job, j) {
  return j.slides.reduce((t, s) => {
    const meta = path.join(job, 'audio', `${pad(s.slide)}.json`);
    if (!s.text || !fs.existsSync(meta)) return t + EMPTY_SLIDE;
    return t + LEAD + JSON.parse(fs.readFileSync(meta, 'utf8')).duration_seconds + BREATH;
  }, TAIL);
}

async function sound(job, args) {
  const j = loadJob(job);
  const audioDir = path.join(job, 'audio');
  fs.mkdirSync(audioDir, { recursive: true });
  const out = { step: 'sound', music: 'off', whoosh: 'off', warnings: [] };
  if (!j.music) {
    console.log(JSON.stringify(out));
    return;
  }
  if (!process.env.ELEVENLABS_API_KEY) fail('ELEVENLABS_API_KEY is not set in this shell.');
  const musicFile = path.join(audioDir, 'music.mp3');
  const metaFile = path.join(audioDir, 'sound.json');
  const meta = fs.existsSync(metaFile) ? JSON.parse(fs.readFileSync(metaFile, 'utf8')) : {};
  if (fs.existsSync(musicFile)) out.music = 'reused';
  else {
    const prompt = args['music-prompt'] || DEFAULT_MUSIC_PROMPT;
    // Long enough for the whole video (compose loops it if a later version runs longer). API range 10 s–5 min.
    const seconds = Math.min(300, Math.max(10, Math.ceil(estimateTotal(job, j) + 2)));
    try {
      const mp3 = await eleven('/v1/music?output_format=mp3_44100_128', { prompt, music_length_ms: seconds * 1000, force_instrumental: true }, { json: false });
      fs.writeFileSync(musicFile, mp3);
      meta.music = { prompt, seconds, provider: 'elevenlabs-music' };
      out.music = 'generated';
    } catch (err) {
      out.warnings.push(`music bed not made: ${err.message}`);
    }
  }
  const whooshFile = path.join(audioDir, 'whoosh.mp3');
  if (fs.existsSync(whooshFile)) out.whoosh = 'reused';
  else {
    try {
      const mp3 = await eleven('/v1/sound-generation?output_format=mp3_44100_128', { text: WHOOSH_PROMPT, duration_seconds: 1, prompt_influence: 0.5 }, { json: false });
      fs.writeFileSync(whooshFile, mp3);
      meta.whoosh = { prompt: WHOOSH_PROMPT, provider: 'elevenlabs-sfx', volume: 0.25 };
      out.whoosh = 'generated';
    } catch (err) {
      out.warnings.push(`whoosh not made: ${err.message}`);
    }
  }
  fs.writeFileSync(metaFile, `${JSON.stringify(meta, null, 2)}\n`);
  console.log(JSON.stringify(out));
}

function compose(job) {
  const j = loadJob(job);
  const narrations = narrationsOf(job, j);
  const timing = computeTiming(narrations);
  timing.slides.forEach((s, i) => (s.slide = j.slides[i].slide));
  const dir = path.join(job, 'work', 'composition');
  fs.rmSync(dir, { recursive: true, force: true });
  for (const sub of ['assets/slides', 'assets/voice']) fs.mkdirSync(path.join(dir, sub), { recursive: true });
  const style = brandStyle(j.brand, job);
  fs.copyFileSync(style.fontPath, path.join(dir, 'assets', style.font));
  const { w, h } = j.format;
  for (const s of j.slides) {
    const src = path.join(job, s.image);
    if (!fs.existsSync(src)) fail(`missing slide image ${s.image}`);
    fs.copyFileSync(src, path.join(dir, 'assets', 'slides', `${pad(s.slide)}.png`));
    // The blurred, darkened backdrop, made once here instead of a CSS blur on every frame.
    run('ffmpeg', [
      '-v', 'error', '-y', '-i', src,
      '-vf', `scale=${Math.round(w / 4)}:${Math.round(h / 4)}:force_original_aspect_ratio=increase,crop=${Math.round(w / 4)}:${Math.round(h / 4)},gblur=sigma=12,eq=brightness=-0.3:saturation=0.8,scale=${w}:${h}`,
      '-q:v', '3', path.join(dir, 'assets', 'slides', `${pad(s.slide)}-bg.jpg`),
    ]);
  }
  const words = {};
  for (const n of narrations) {
    if (!n) continue;
    fs.copyFileSync(path.join(job, 'audio', `${pad(n.slide)}.wav`), path.join(dir, 'assets', 'voice', `${pad(n.slide)}.wav`));
    words[n.slide] = n.words;
  }
  const musicSrc = path.join(job, 'audio', 'music.mp3');
  const hasMusic = j.music && fs.existsSync(musicSrc);
  if (hasMusic) {
    // Looped if needed, cut to the video's exact length; the level envelope lives in the composition.
    run('ffmpeg', ['-v', 'error', '-y', '-stream_loop', '-1', '-i', musicSrc, '-t', String(timing.duration), '-ar', '44100', '-ac', '2', path.join(dir, 'assets', 'music-bed.wav')]);
  }
  const whooshSrc = path.join(job, 'audio', 'whoosh.mp3');
  const hasWhoosh = j.music && fs.existsSync(whooshSrc);
  let whooshSeconds = 0.8;
  if (hasWhoosh) {
    run('ffmpeg', ['-v', 'error', '-y', '-i', whooshSrc, '-ar', '44100', '-ac', '2', path.join(dir, 'assets', 'whoosh.wav')]);
    whooshSeconds = Math.min(1.2, probeDuration(path.join(dir, 'assets', 'whoosh.wav')));
  }
  fs.writeFileSync(
    path.join(dir, 'hyperframes.json'),
    `${JSON.stringify({ $schema: 'https://hyperframes.heygen.com/schema/hyperframes.json', paths: { blocks: 'compositions', components: 'compositions/components', assets: 'assets' } }, null, 2)}\n`,
  );
  fs.writeFileSync(path.join(dir, 'index.html'), compositionHtml({ timing, format: j.format, captions: j.captions, words, style, hasMusic, hasWhoosh, whooshSeconds }));
  const timingOut = { ...timing, width: w, height: h, captions: j.captions, music: hasMusic, whoosh: hasWhoosh };
  fs.writeFileSync(path.join(job, 'timing.json'), `${JSON.stringify(timingOut, null, 2)}\n`);
  console.log(JSON.stringify({ step: 'compose', project: dir, duration_seconds: timing.duration, slides: timing.slides.map((s) => ({ slide: s.slide, seconds: s.duration })), music: hasMusic, whoosh: hasWhoosh, captions: j.captions }));
}

// ---------------------------------------------------------------- render + checks

/** Which slide each sampled frame shows (nearest still), then how long each slide is on screen. */
export function segmentsFromLabels(labels, fps) {
  const segs = [];
  labels.forEach((l, i) => {
    const last = segs[segs.length - 1];
    if (last && last.label === l) last.frames++;
    else segs.push({ label: l, firstFrame: i, frames: 1 });
  });
  // Absorb blips (a frame or two mid-crossfade that matched a third slide).
  const clean = [];
  for (const s of segs) {
    if (s.frames <= 2 && clean.length) clean[clean.length - 1].frames += s.frames;
    else if (clean.length && clean[clean.length - 1].label === s.label) clean[clean.length - 1].frames += s.frames;
    else clean.push({ ...s });
  }
  return clean.map((s) => ({ label: s.label, seconds: round(s.frames / fps) }));
}

function rawGray(input, filter, w, h) {
  const buf = execFileSync('ffmpeg', ['-v', 'error', '-i', input, '-vf', `${filter}scale=${w}:${h},format=gray`, '-f', 'rawvideo', '-'], {
    maxBuffer: 1024 * 1024 * 1024,
  });
  const size = w * h;
  const frames = [];
  for (let o = 0; o + size <= buf.length; o += size) frames.push(buf.subarray(o, o + size));
  return frames;
}

function verify(job, video, timing, j) {
  const SW = 64;
  const SH = 36;
  const SAMPLE_FPS = 10;
  const box = slideBox(j.format);
  const crop = `crop=${box.w}:${box.h}:${box.x}:${box.y},`;
  const stills = j.slides.map((s) => rawGray(path.join(job, s.image), '', SW, SH)[0]);
  // Stop before the closing fade to black, which matches no slide.
  const FADE_OUT = 0.6;
  const frames = rawGray(video, `fps=${SAMPLE_FPS},${crop}`, SW, SH).slice(0, Math.floor((timing.duration - FADE_OUT) * SAMPLE_FPS));
  const dist = (a, b) => {
    let d = 0;
    for (let i = 0; i < a.length; i++) d += Math.abs(a[i] - b[i]);
    return d / a.length;
  };
  const labels = frames.map((f) => {
    let best = 0;
    stills.forEach((st, i) => {
      if (dist(f, st) < dist(f, stills[best])) best = i;
    });
    return best;
  });
  const segs = segmentsFromLabels(labels, SAMPLE_FPS);
  const tolerance = 0.25;
  const rows = timing.slides.map((s, i) => {
    const seg = segs[i];
    const measured = seg && seg.label === i ? seg.seconds : null;
    const last = i === timing.slides.length - 1;
    // The last slide is measured up to the start of the closing fade.
    const expected = last ? round(s.duration - FADE_OUT) : s.duration;
    return {
      slide: s.slide,
      expected_seconds: s.duration,
      measured_seconds: last && measured != null ? round(measured + FADE_OUT) : measured,
      narration_seconds: s.narration_seconds,
      ok: measured != null && Math.abs(measured - expected) <= tolerance,
    };
  });
  return { sample_fps: SAMPLE_FPS, tolerance_seconds: tolerance, segments: segs.length, ok: rows.every((r) => r.ok) && segs.length === timing.slides.length, slides: rows };
}

function contactSheet(video, timing, out, tmpDir) {
  fs.rmSync(tmpDir, { recursive: true, force: true });
  fs.mkdirSync(tmpDir, { recursive: true });
  timing.slides.forEach((s, i) => {
    const at = round(s.start + s.duration / 2);
    run('ffmpeg', ['-v', 'error', '-y', '-ss', String(at), '-i', video, '-frames:v', '1', '-vf', 'scale=640:-2', path.join(tmpDir, `${pad(i + 1)}.png`)]);
  });
  const n = timing.slides.length;
  const cols = Math.min(4, n);
  const rows = Math.ceil(n / cols);
  run('ffmpeg', ['-v', 'error', '-y', '-framerate', '1', '-i', path.join(tmpDir, '%02d.png'), '-vf', `tile=${cols}x${rows}:padding=8:margin=8:color=white`, '-frames:v', '1', '-q:v', '3', out]);
}

function render(job, args) {
  const j = loadJob(job);
  const version = Number(args.version);
  if (!Number.isInteger(version) || version < 1) fail('--version must be 1, 2, …');
  const dir = path.join(job, 'work', 'composition');
  const timingFile = path.join(job, 'timing.json');
  if (!fs.existsSync(path.join(dir, 'index.html')) || !fs.existsSync(timingFile)) fail('run the compose step first.');
  const timing = JSON.parse(fs.readFileSync(timingFile, 'utf8'));
  const renders = path.join(job, 'renders');
  fs.mkdirSync(renders, { recursive: true });
  const out = path.join(renders, `video-v${version}.mp4`);
  if (fs.existsSync(out)) fail(`${path.basename(out)} already exists. Each version gets a new number; never overwrite an earlier one.`);
  const env = { ...process.env, ...HYPERFRAMES_ENV };
  try {
    execFileSync('npx', [...HYPERFRAMES, 'check', dir], { stdio: ['ignore', 'pipe', 'pipe'], env, maxBuffer: 64 * 1024 * 1024, encoding: 'utf8' });
  } catch (err) {
    fail(`hyperframes check found problems:\n${String(err.stdout ?? '').split('\n').slice(-30).join('\n')}\n${String(err.stderr ?? '').split('\n').slice(-10).join('\n')}`);
  }
  const tmp = `${out}.rendering.mp4`;
  fs.rmSync(tmp, { force: true });
  try {
    execFileSync('npx', [...HYPERFRAMES, 'render', '-o', tmp, '--fps', String(FPS), '--quiet', dir], { stdio: ['ignore', 'pipe', 'pipe'], env, maxBuffer: 64 * 1024 * 1024 });
  } catch (err) {
    if (!fs.existsSync(tmp)) fail(`rendering failed.\n${String(err.stderr ?? err.message).split('\n').slice(-20).join('\n')}`);
  }
  if (!fs.existsSync(tmp) || fs.statSync(tmp).size === 0) fail('rendering produced no file.');
  fs.renameSync(tmp, out);
  const probe = JSON.parse(run('ffprobe', ['-v', 'error', '-show_entries', 'stream=codec_type,width,height', '-show_entries', 'format=duration', '-of', 'json', out]));
  const v = probe.streams.find((s) => s.codec_type === 'video');
  const hasAudio = probe.streams.some((s) => s.codec_type === 'audio');
  const duration = round(Number(probe.format.duration));
  const contact = path.join(renders, `contact-v${version}.jpg`);
  contactSheet(out, timing, contact, path.join(job, 'work', 'contact'));
  const check = verify(job, out, timing, j);
  fs.writeFileSync(path.join(renders, `verify-v${version}.json`), `${JSON.stringify({ version, duration_seconds: duration, expected_seconds: timing.duration, ...check }, null, 2)}\n`);
  const problems = [];
  if (v.width !== j.format.w || v.height !== j.format.h) problems.push(`size is ${v.width}x${v.height}, expected ${j.format.w}x${j.format.h}`);
  if (Math.abs(duration - timing.duration) > 0.2) problems.push(`length is ${duration}s, expected ${timing.duration}s`);
  if (!hasAudio) problems.push('the video has no sound');
  if (!check.ok) problems.push('slide timing does not match the narration (see verify json)');
  console.log(
    JSON.stringify({ step: 'render', video: out, duration_seconds: duration, width: v.width, height: v.height, audio: hasAudio, contact_sheet: contact, timing_ok: check.ok, slides: check.slides, problems }),
  );
  if (problems.length) process.exit(2);
}

async function main() {
  const [step, ...rest] = process.argv.slice(2);
  const args = parseArgs(rest);
  if (!args.job) fail('--job <JOB_DIR> is required');
  const job = path.resolve(args.job);
  if (!fs.existsSync(path.join(job, 'BRIEF.md'))) fail(`no BRIEF.md in ${job}`);
  if (step === 'narrate') await narrate(job);
  else if (step === 'sound') await sound(job, args);
  else if (step === 'compose') compose(job);
  else if (step === 'render') render(job, args);
  else fail('step must be narrate, sound, compose or render');
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) await main();
