// Job folders on disk: setting them up, reading what sessions produce, copying deliverables and
// cleaning up after approval (spec §4.1–§4.3). Paths reported by a session are never trusted
// blindly: every one must sit inside that job's own folder.

import { execFile } from 'node:child_process';
import { constants as fsConstants } from 'node:fs';
import { copyFile, cp, link, mkdir, readdir, readFile, rename, rm, stat, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { promisify } from 'node:util';

const run = promisify(execFile);

/** ~/VideoStudio/jobs/<id>/: every kind of job works here. */
export function jobFolder(dataDir: string, jobId: string): string {
  return path.join(dataDir, 'jobs', jobId);
}

/** Where finished videos are kept, for every kind (outside any git folder). */
export function deliverablesDir(dataDir: string, jobId: string): string {
  return path.join(dataDir, 'jobs', jobId, 'deliverables');
}

/** Resolves `p` and returns it only if it lies inside `root`. */
export function insideRoot(root: string, p: unknown): string | null {
  if (typeof p !== 'string' || !p.trim()) return null;
  const r = path.resolve(root);
  const abs = path.resolve(r, p);
  return abs.startsWith(r + path.sep) ? abs : null;
}

async function writeAtomic(file: string, content: string): Promise<void> {
  await writeFile(`${file}.tmp`, content, 'utf8');
  await rename(`${file}.tmp`, file);
}

export interface ExplainerSetup {
  dataDir: string;
  jobId: string;
  /** Absolute paths of the uploaded images. */
  assetFiles: string[];
  buildBrief: (assetPaths: string[]) => string;
  script: string | null;
  /** Other text files for the job folder, by name (art_direction.md, narration.txt). */
  extraFiles?: Record<string, string>;
}

/** Creates ~/VideoStudio/jobs/<id>/ with BRIEF.md, user_script.txt, any extra files and assets/. Safe to repeat. */
export async function setupExplainerJob(s: ExplainerSetup): Promise<string> {
  const jobDir = jobFolder(s.dataDir, s.jobId);
  await mkdir(path.join(jobDir, 'assets'), { recursive: true });
  const rel: string[] = [];
  for (const src of s.assetFiles) {
    const name = path.basename(src);
    await copyFile(src, path.join(jobDir, 'assets', name));
    rel.push(`assets/${name}`);
  }
  if (s.script?.trim()) await writeFile(path.join(jobDir, 'user_script.txt'), `${s.script.trim()}\n`, 'utf8');
  for (const [name, text] of Object.entries(s.extraFiles ?? {})) await writeFile(path.join(jobDir, name), text, 'utf8');
  await writeFile(path.join(jobDir, 'BRIEF.md'), s.buildBrief(rel), 'utf8');
  return jobDir;
}

export interface NarratedSlidesSetup {
  dataDir: string;
  jobId: string;
  /** Absolute paths of the slide images, in slide order. */
  slideFiles: string[];
  talkTrackJson: string;
  brief: string;
}

/** Creates ~/VideoStudio/jobs/<id>/ with slides/NN.png, talk-track.json and BRIEF.md. Safe to repeat. */
export async function setupNarratedSlidesJob(s: NarratedSlidesSetup): Promise<string> {
  const jobDir = jobFolder(s.dataDir, s.jobId);
  await mkdir(path.join(jobDir, 'slides'), { recursive: true });
  for (const [i, src] of s.slideFiles.entries()) {
    await copyFile(src, path.join(jobDir, 'slides', `${String(i + 1).padStart(2, '0')}.png`));
  }
  // Written once: on a repeat (e.g. a retried start) the session's own edits to it are kept.
  try {
    await stat(path.join(jobDir, 'talk-track.json'));
  } catch {
    await writeFile(path.join(jobDir, 'talk-track.json'), s.talkTrackJson, 'utf8');
  }
  await writeFile(path.join(jobDir, 'BRIEF.md'), s.brief, 'utf8');
  return jobDir;
}

export interface BrandSetup {
  dataDir: string;
  jobId: string;
  /** Absolute paths of the uploaded logos, fonts and reference images. */
  sourceFiles: string[];
  /** Fills JOB_DIR/brand/ with the starting point (an edit's base version, or a video's frame.md). */
  writeStart: (brandDir: string) => Promise<void>;
  artDirection: string | null;
  buildBrief: (sourcePaths: string[]) => string;
}

/**
 * Creates ~/VideoStudio/jobs/<id>/ for a brand job: BRIEF.md, sources/ (uploads), brand/ (the
 * starting point) and art_direction.md. brand/ is written once: on a repeat the session's work is kept.
 */
export async function setupBrandJob(s: BrandSetup): Promise<string> {
  const jobDir = jobFolder(s.dataDir, s.jobId);
  await mkdir(path.join(jobDir, 'sources'), { recursive: true });
  const rel: string[] = [];
  for (const src of s.sourceFiles) {
    const name = path.basename(src);
    await copyFile(src, path.join(jobDir, 'sources', name));
    rel.push(`sources/${name}`);
  }
  const brandDir = path.join(jobDir, 'brand');
  const started = await stat(brandDir).then(() => true, () => false);
  if (!started) {
    await mkdir(brandDir, { recursive: true });
    await s.writeStart(brandDir);
  }
  if (s.artDirection?.trim()) await writeFile(path.join(jobDir, 'art_direction.md'), `${s.artDirection.trim()}\n`, 'utf8');
  await writeFile(path.join(jobDir, 'BRIEF.md'), s.buildBrief(rel), 'utf8');
  return jobDir;
}

export interface ShortsSetup {
  dataDir: string;
  jobId: string;
  sourceFile: string;
  /** BRIEF.md, given the source's path inside the job folder (e.g. source/webinar.mp4). */
  buildBrief: (sourcePath: string) => string;
}

/** Creates ~/VideoStudio/jobs/<id>/ with BRIEF.md and source/<file> (hard-linked when possible). Safe to repeat. */
export async function setupShortsJob(s: ShortsSetup): Promise<string> {
  const jobDir = jobFolder(s.dataDir, s.jobId);
  await mkdir(path.join(jobDir, 'source'), { recursive: true });
  const name = path.basename(s.sourceFile);
  const dest = path.join(jobDir, 'source', name);
  await rm(dest, { force: true });
  try {
    await link(s.sourceFile, dest); // instant, no extra disk for multi-GB webinars
  } catch {
    await copyFile(s.sourceFile, dest); // different volume
  }
  await writeFile(path.join(jobDir, 'BRIEF.md'), s.buildBrief(`source/${name}`), 'utf8');
  return jobDir;
}

export async function readStatusFile(jobDir: string): Promise<string | null> {
  try {
    return await readFile(path.join(jobDir, 'status.json'), 'utf8');
  } catch {
    return null;
  }
}

/** Writes status.json the way the runner rules require (atomically, updated_at now): the fake job, tests and the start of an edit. */
export async function writeStatusFile(jobDir: string, status: Record<string, unknown>): Promise<void> {
  await writeAtomic(path.join(jobDir, 'status.json'), JSON.stringify({ ...status, updated_at: new Date().toISOString() }));
}

async function readTextInside(root: string, p: unknown): Promise<string | null> {
  const abs = insideRoot(root, p);
  if (!abs) return null;
  try {
    return await readFile(abs, 'utf8');
  } catch {
    return null;
  }
}

export async function readPlan(jobDir: string, review: Record<string, unknown>) {
  return {
    script: await readTextInside(jobDir, review.script),
    storyboard: await readTextInside(jobDir, review.storyboard),
  };
}

export interface Moment {
  id: string;
  title: string;
  start: number;
  end: number;
  hook: string | null;
  excerpt: string | null;
}

interface Word {
  text: string;
  start: number;
  end: number;
}

/** Reads moments.json (runner/scripts/shorts.mjs) plus each moment's transcript excerpt. */
export async function readMoments(jobDir: string, review: Record<string, unknown>): Promise<Moment[] | null> {
  const text = await readTextInside(jobDir, review.moments);
  if (text == null) return null;
  let doc: { moments?: unknown };
  try {
    doc = JSON.parse(text) ?? {};
  } catch {
    return null;
  }
  const words = await readTranscriptWords(jobDir);
  const list = Array.isArray(doc.moments) ? doc.moments : [];
  return list
    .map((m: Record<string, unknown>, i: number) => {
      const start = Number(m.start);
      const end = Number(m.end);
      const excerpt = words
        ? words
            .filter((w) => w.start >= start - 0.05 && w.end <= end + 0.05)
            .map((w) => w.text)
            .join(' ')
        : null;
      return {
        id: typeof m.id === 'string' ? m.id : `m${i + 1}`,
        title: typeof m.title === 'string' ? m.title : `Clip ${i + 1}`,
        start,
        end,
        hook: typeof m.hook === 'string' ? m.hook : null,
        excerpt: excerpt || null,
      };
    })
    .filter((m) => Number.isFinite(m.start) && Number.isFinite(m.end) && m.end > m.start);
}

/** transcript.json as HyperFrames writes it: a flat word array ([{ text, start, end }, …]). */
export async function readTranscriptWords(jobDir: string): Promise<Word[] | null> {
  try {
    const doc = JSON.parse(await readFile(path.join(jobDir, 'transcript.json'), 'utf8')) as unknown;
    const list = Array.isArray(doc) ? doc : (doc as { words?: unknown })?.words;
    return Array.isArray(list) ? (list as Word[]) : null;
  } catch {
    return null;
  }
}

export interface CopiedDeliverable {
  label: string;
  /** Relative to the data dir. */
  relPath: string;
  thumbRelPath: string | null;
  durationSeconds: number | null;
  sizeBytes: number;
}

export async function probeDuration(file: string): Promise<number | null> {
  try {
    const { stdout } = await run('ffprobe', ['-v', 'error', '-show_entries', 'format=duration', '-of', 'csv=p=0', file]);
    const d = Number(stdout.trim());
    return Number.isFinite(d) && d > 0 ? Math.round(d * 100) / 100 : null;
  } catch {
    return null;
  }
}

export async function makeThumbnail(video: string, out: string, durationSeconds: number | null): Promise<boolean> {
  const at = durationSeconds ? Math.min(1, durationSeconds / 2) : 0;
  try {
    await run('ffmpeg', ['-v', 'error', '-y', '-ss', String(at), '-i', video, '-frames:v', '1', '-vf', 'scale=480:-2', out]);
    return true;
  } catch {
    return false;
  }
}

/**
 * Copies the videos a session reported for final review into deliverables/:
 * explainer → deliverables/v<N>.mp4, shorts → deliverables/v<N>/<name>.mp4, each with a thumbnail.
 * Only files inside `sourceRoot` (the job's own folder) are accepted.
 */
/** "02-data-screen.png" → "Data screen". */
export function sampleLabel(file: string): string {
  const s = path
    .basename(file)
    .replace(/\.[^.]+$/, '')
    .replace(/^\d+[-_ ]*/, '')
    .replace(/[-_]+/g, ' ')
    .trim();
  return s ? s[0].toUpperCase() + s.slice(1) : 'Sample';
}

/**
 * A brand job's sample stills (status.json review.samples) → deliverables/v<N>/NN-name.png. Each is its
 * own thumbnail. Only images inside the job folder are taken.
 */
async function copySamples(o: { dataDir: string; jobId: string; sourceRoot: string; version: number; review: Record<string, unknown> }): Promise<CopiedDeliverable[]> {
  const list = Array.isArray(o.review.samples) ? o.review.samples : [];
  const versionDir = path.join(deliverablesDir(o.dataDir, o.jobId), `v${o.version}`);
  await mkdir(versionDir, { recursive: true });
  const out: CopiedDeliverable[] = [];
  for (const p of list.slice(0, 12)) {
    const src = insideRoot(o.sourceRoot, p);
    if (!src || !/\.(png|jpe?g|webp)$/i.test(src)) continue;
    try {
      await stat(src);
    } catch {
      continue;
    }
    const dest = path.join(versionDir, `${String(out.length + 1).padStart(2, '0')}-${path.basename(src).replace(/^\d+[-_ ]*/, '')}`);
    await copyFile(src, dest);
    const rel = path.relative(o.dataDir, dest);
    out.push({ label: sampleLabel(src), relPath: rel, thumbRelPath: rel, durationSeconds: null, sizeBytes: (await stat(dest)).size });
  }
  return out;
}

export async function copyDeliverables(o: {
  kind: 'explainer' | 'shorts' | 'narrated_slides' | 'brand';
  dataDir: string;
  jobId: string;
  sourceRoot: string;
  version: number;
  review: Record<string, unknown>;
}): Promise<CopiedDeliverable[]> {
  if (o.kind === 'brand') return copySamples(o);
  const single = o.kind !== 'shorts';
  const sources = (single ? [o.review.video] : Array.isArray(o.review.videos) ? o.review.videos : [])
    .map((p) => insideRoot(o.sourceRoot, p))
    .filter((p): p is string => !!p);
  const outDir = deliverablesDir(o.dataDir, o.jobId);
  const versionDir = o.kind === 'shorts' ? path.join(outDir, `v${o.version}`) : outDir;
  await mkdir(versionDir, { recursive: true });

  const out: CopiedDeliverable[] = [];
  for (const src of sources) {
    try {
      await stat(src);
    } catch {
      continue; // the session listed a file that isn't there; skip it rather than fail the batch
    }
    const name = single ? `v${o.version}.mp4` : path.basename(src);
    const dest = path.join(versionDir, name);
    await copyFile(src, dest);
    const durationSeconds = await probeDuration(dest);
    const thumb = dest.replace(/\.[^.]+$/, '.jpg');
    const hasThumb = await makeThumbnail(dest, thumb, durationSeconds);
    out.push({
      label: single ? `Version ${o.version}` : path.basename(src).replace(/\.[^.]+$/, ''),
      relPath: path.relative(o.dataDir, dest),
      thumbRelPath: hasThumb ? path.relative(o.dataDir, thumb) : null,
      durationSeconds,
      sizeBytes: (await stat(dest)).size,
    });
  }
  return out;
}

async function removeIfPresent(p: string, removed: string[]): Promise<void> {
  try {
    await stat(p);
  } catch {
    return;
  }
  await rm(p, { recursive: true, force: true });
  removed.push(p);
}

/**
 * After final approval (spec §4.2 step 7): delete the large intermediates, keep the deliverables,
 * the brief, status.json and every versioned render. Returns what was removed.
 */
export async function cleanupExplainerJob(jobDir: string): Promise<string[]> {
  const removed: string[] = [];
  // `work/` is the narrated-slides script's scratch (runner/scripts/narrated-slides.mjs).
  for (const name of ['.hyperframes', 'node_modules', '.cache', 'work']) await removeIfPresent(path.join(jobDir, name), removed);
  let entries: string[] = [];
  try {
    entries = await readdir(jobDir);
  } catch {
    return removed;
  }
  // Per-version frame scratch the skill leaves behind, e.g. .v1-frames/
  for (const e of entries) if (/^\.v\d+-frames$/.test(e)) await removeIfPresent(path.join(jobDir, e), removed);
  const renders = path.join(jobDir, 'renders');
  let renderEntries: string[] = [];
  try {
    renderEntries = await readdir(renders);
  } catch {
    return removed;
  }
  for (const e of renderEntries) {
    // Keep every versioned render plus its small contact sheet and timing check (narrated slides).
    if (!/^(video-v\d+\.mp4|contact-v\d+\.jpg|verify-v\d+\.json)$/.test(e)) await removeIfPresent(path.join(renders, e), removed);
  }
  return removed;
}

/** After approval: the shorts script's scratch (work/: caption projects, peeks, contact frames). */
export async function cleanupShortsJob(jobDir: string): Promise<string[]> {
  const removed: string[] = [];
  for (const name of ['work', '.hyperframes']) await removeIfPresent(path.join(jobDir, name), removed);
  return removed;
}

// ---------------------------------------------------------------- edits of approved videos

/**
 * What an edit's snapshot leaves out: status.json (the app rewrites it), the app's and the session's
 * versioned outputs (renders/, deliverables/: never reverted or deleted), the source recording and scratch.
 */
const EDIT_BASE_SKIP_TOP = new Set(['status.json', 'status.json.tmp', 'renders', 'deliverables', 'source', 'work', '.hyperframes', 'node_modules', '.cache']);

/** `rel` is a path inside the job folder; true when it belongs in an edit's snapshot. */
export function inEditBase(rel: string): boolean {
  const parts = rel.split(path.sep).filter(Boolean);
  if (!parts.length) return true;
  if (EDIT_BASE_SKIP_TOP.has(parts[0]) || /^\.v\d+-frames$/.test(parts[0])) return false;
  return !parts.some((p) => p === 'node_modules' || p === '.cache');
}

/** <dataDir>/.edit-base/<request id>[/<approval id>]: outside the job folder, so vs-remote never syncs it. */
export function editBaseDir(dataDir: string, requestId: string, approvalId?: string): string {
  const root = path.join(dataDir, '.edit-base', requestId);
  return approvalId ? path.join(root, approvalId) : root;
}

const exists = (p: string) => stat(p).then(() => true, () => false);

/**
 * Snapshots the job folder before an edit starts, as copy-on-write clones (free on APFS, a real copy
 * elsewhere; never hard links, since ffmpeg and the voice script write files in place). An existing
 * snapshot for the same edit (Retry re-starting it) is kept, never overwritten. Returns whether it made one.
 */
export async function snapshotForEdit(jobDir: string, dest: string): Promise<boolean> {
  if (await exists(dest)) return false;
  const tmp = `${dest}.partial`;
  await rm(tmp, { recursive: true, force: true });
  await mkdir(path.dirname(dest), { recursive: true });
  await cp(jobDir, tmp, {
    recursive: true,
    mode: fsConstants.COPYFILE_FICLONE,
    filter: (src) => inEditBase(path.relative(jobDir, src)),
  });
  await rename(tmp, dest); // only a complete snapshot ever counts
  return true;
}

/**
 * Cancelling an edit: puts every snapshotted file back exactly (files the edit added are deleted, files it
 * changed or removed come back), leaving status.json, renders/, deliverables/, source/ and scratch alone.
 */
export async function restoreFromEdit(jobDir: string, snapshot: string): Promise<void> {
  const prune = async (rel: string) => {
    for (const e of await readdir(path.join(jobDir, rel), { withFileTypes: true })) {
      const r = path.join(rel, e.name);
      if (!inEditBase(r)) continue;
      const inSnap = path.join(snapshot, r);
      const snapStat = await stat(inSnap).catch(() => null);
      if (!snapStat || snapStat.isDirectory() !== e.isDirectory()) await rm(path.join(jobDir, r), { recursive: true, force: true });
      else if (e.isDirectory()) await prune(r);
    }
  };
  const put = async (rel: string) => {
    await mkdir(path.join(jobDir, rel), { recursive: true });
    for (const e of await readdir(path.join(snapshot, rel), { withFileTypes: true })) {
      const r = path.join(rel, e.name);
      if (e.isDirectory()) await put(r);
      else {
        // Unlink first: a clone onto an existing file must never write through to another link of it.
        await rm(path.join(jobDir, r), { force: true });
        await copyFile(path.join(snapshot, r), path.join(jobDir, r), fsConstants.COPYFILE_FICLONE);
      }
    }
  };
  await prune('');
  await put('');
}

/** Deletes an edit's snapshot, or (no approval id) every snapshot left for the request. */
export async function dropEditBase(dataDir: string, requestId: string, approvalId?: string): Promise<void> {
  await rm(editBaseDir(dataDir, requestId, approvalId), { recursive: true, force: true });
}
