// Reading an uploaded slide deck for the narrated-slides form (spec §4.3b step 1). The app does
// this as soon as the upload finishes, not in the job, so the form can show every slide with a
// narration box under it:
//   .pptx → PDF with LibreOffice (`soffice --headless --convert-to pdf`)
//   PDF   → one PNG per slide, 1920 px wide, with `pdftoppm`
//   .pptx speaker notes → pre-filled narration, read from the file's XML with `unzip`
// Results are kept in uploads/.decks/<upload-id>/ until the form is submitted.

import { execFile } from 'node:child_process';
import { copyFile, mkdir, mkdtemp, readdir, readFile, rename, rm, stat, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { MAX_SLIDES } from '../shared/constants.js';

const run = promisify(execFile);

export const SLIDE_WIDTH = 1920;

export interface DeckManifest {
  source: 'pdf' | 'pptx';
  slides: { slide: number; file: string; notes: string }[];
}

export interface DeckTools {
  soffice: string;
  pdftoppm: string;
}

export class DeckError extends Error {}

export function deckWorkDir(dataDir: string, uploadId: string): string {
  return path.join(dataDir, 'uploads', '.decks', uploadId);
}

export const slideFileName = (n: number) => `${String(n).padStart(2, '0')}.png`;

/** Text of every <a:t> run, paragraph by paragraph. */
function paragraphsText(xml: string): string {
  const paras = xml.split(/<\/a:p>/);
  return paras
    .map((p) =>
      [...p.matchAll(/<a:t(?:\s[^>]*)?>([\s\S]*?)<\/a:t>|<a:br\s*\/>/g)]
        .map((m) => (m[0].startsWith('<a:br') ? '\n' : decodeXml(m[1])))
        .join(''),
    )
    .map((t) => t.trim())
    .filter(Boolean)
    .join('\n');
}

function decodeXml(s: string): string {
  return s
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&#(\d+);/g, (_, n) => String.fromCodePoint(Number(n)))
    .replace(/&#x([0-9a-f]+);/gi, (_, n) => String.fromCodePoint(parseInt(n, 16)))
    .replace(/&amp;/g, '&');
}

/** The notes text of a notesSlide: only the body placeholder (not the slide image or slide number). */
export function notesFromXml(xml: string): string {
  const shapes = xml.split(/<\/p:sp>/);
  const body = shapes.filter((sp) => /<p:ph[^>]*type="body"/.test(sp));
  return paragraphsText((body.length ? body : shapes.filter((sp) => !/<p:ph[^>]*type="(sldNum|sldImg|hdr|ftr|dt)"/.test(sp))).join(''));
}

function relTargets(relsXml: string): Map<string, { target: string; type: string }> {
  const out = new Map<string, { target: string; type: string }>();
  for (const m of relsXml.matchAll(/<Relationship\b([^>]*)\/?>/g)) {
    const attr = (k: string) => new RegExp(`\\b${k}="([^"]*)"`).exec(m[1])?.[1] ?? '';
    out.set(attr('Id'), { target: attr('Target'), type: attr('Type') });
  }
  return out;
}

/**
 * Speaker notes per VISIBLE slide, in presentation order. Hidden slides are skipped, because
 * LibreOffice leaves them out of the PDF, so notes stay aligned with the slide images.
 */
export async function readPptxNotes(pptxFile: string): Promise<string[]> {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'vs-pptx-'));
  try {
    await run('unzip', ['-qq', '-o', pptxFile, 'ppt/*', '-d', dir], { timeout: 60_000, maxBuffer: 16 * 1024 * 1024 });
    const read = (rel: string) => readFile(path.join(dir, rel), 'utf8').catch(() => '');
    const pres = await read('ppt/presentation.xml');
    const presRels = relTargets(await read('ppt/_rels/presentation.xml.rels'));
    const ids = [...pres.matchAll(/<p:sldId\b[^>]*\br:id="([^"]+)"/g)].map((m) => m[1]);
    const notes: string[] = [];
    for (const rid of ids) {
      const target = presRels.get(rid)?.target;
      if (!target) continue;
      const slidePath = path.posix.join('ppt', target.replace(/^\/?ppt\//, ''));
      const slideXml = await read(slidePath);
      if (/<p:sld\b[^>]*\bshow="(0|false)"/.test(slideXml)) continue; // hidden: not in the PDF
      const rels = relTargets(await read(path.posix.join(path.posix.dirname(slidePath), '_rels', `${path.posix.basename(slidePath)}.rels`)));
      const notesRel = [...rels.values()].find((r) => r.type.endsWith('/notesSlide'));
      const notesPath = notesRel ? path.posix.normalize(path.posix.join(path.posix.dirname(slidePath), notesRel.target)) : null;
      notes.push(notesPath ? notesFromXml(await read(notesPath)) : '');
    }
    return notes;
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

async function toolError(what: string, err: unknown): Promise<never> {
  const e = err as { code?: string; stderr?: string; killed?: boolean };
  if (e.code === 'ENOENT') throw new DeckError(`${what} isn't installed on this Mac.`);
  if (e.killed) throw new DeckError(`${what} took too long.`);
  throw new DeckError(`${what} couldn't read this file${e.stderr ? ` (${String(e.stderr).trim().split('\n').pop()})` : ''}.`);
}

/**
 * Converts the deck at `src` (a staged upload, no extension) into `<workDir>/deck.pdf` and
 * `<workDir>/slides/NN.png`, and writes `<workDir>/manifest.json`. Returns the cached manifest
 * if the deck was already converted.
 */
export async function convertDeck(o: { src: string; ext: 'pdf' | 'pptx'; workDir: string; tools: DeckTools }): Promise<DeckManifest> {
  const manifestFile = path.join(o.workDir, 'manifest.json');
  try {
    return JSON.parse(await readFile(manifestFile, 'utf8')) as DeckManifest;
  } catch {
    // not converted yet
  }
  const tmp = `${o.workDir}.tmp-${process.pid}-${Date.now()}`;
  await mkdir(path.join(tmp, 'slides'), { recursive: true });
  try {
    let pdf = path.join(tmp, 'deck.pdf');
    let notes: string[] = [];
    if (o.ext === 'pptx') {
      const pptx = path.join(tmp, 'deck.pptx');
      await copyFile(o.src, pptx);
      // A private LibreOffice profile per conversion, so two conversions never collide.
      const profile = `file://${path.join(tmp, 'lo-profile')}`;
      try {
        await run(o.tools.soffice, [`-env:UserInstallation=${profile}`, '--headless', '--norestore', '--convert-to', 'pdf', '--outdir', tmp, pptx], {
          timeout: 180_000,
          maxBuffer: 16 * 1024 * 1024,
        });
      } catch (err) {
        await toolError('LibreOffice', err);
      }
      try {
        await stat(pdf);
      } catch {
        throw new DeckError("LibreOffice couldn't turn this PowerPoint into a PDF. Export it to PDF and upload that instead.");
      }
      notes = await readPptxNotes(pptx).catch(() => []);
      await rm(path.join(tmp, 'lo-profile'), { recursive: true, force: true });
    } else {
      pdf = path.join(tmp, 'deck.pdf');
      await copyFile(o.src, pdf);
    }

    try {
      await run(o.tools.pdftoppm, ['-png', '-scale-to-x', String(SLIDE_WIDTH), '-scale-to-y', '-1', '-l', String(MAX_SLIDES + 1), pdf, path.join(tmp, 'slides', 'page')], {
        timeout: 300_000,
        maxBuffer: 16 * 1024 * 1024,
      });
    } catch (err) {
      await toolError('The PDF reader', err);
    }
    // pdftoppm names pages page-1.png or page-01.png depending on the page count.
    const pages = (await readdir(path.join(tmp, 'slides')))
      .map((f) => ({ f, n: Number(/^page-(\d+)\.png$/.exec(f)?.[1]) }))
      .filter((p) => Number.isInteger(p.n) && p.n > 0)
      .sort((a, b) => a.n - b.n);
    if (!pages.length) throw new DeckError('This deck has no pages.');
    if (pages.length > MAX_SLIDES) throw new DeckError(`This deck has more than ${MAX_SLIDES} slides. Split it into shorter videos.`);
    const slides: DeckManifest['slides'] = [];
    for (const [i, p] of pages.entries()) {
      const file = slideFileName(i + 1);
      await rename(path.join(tmp, 'slides', p.f), path.join(tmp, 'slides', file));
      slides.push({ slide: i + 1, file, notes: notes[i] ?? '' });
    }
    const manifest: DeckManifest = { source: o.ext, slides };
    await writeFile(path.join(tmp, 'manifest.json'), JSON.stringify(manifest, null, 2));
    await rm(path.join(tmp, 'deck.pptx'), { force: true });
    await rm(o.workDir, { recursive: true, force: true });
    await mkdir(path.dirname(o.workDir), { recursive: true });
    await rename(tmp, o.workDir);
    return manifest;
  } catch (err) {
    await rm(tmp, { recursive: true, force: true });
    throw err;
  }
}

export const THUMB_WIDTH = 640;

/**
 * A small JPEG of slide `n` (THUMB_WIDTH wide), for the model-assisted talk-track split. Made
 * once with macOS `sips` and cached in `<workDir>/thumbs/`.
 */
export async function slideThumbnail(workDir: string, n: number, sips = 'sips'): Promise<Buffer> {
  const dir = path.join(workDir, 'thumbs');
  const file = path.join(dir, `${String(n).padStart(2, '0')}.jpg`);
  try {
    return await readFile(file);
  } catch {
    // not made yet
  }
  await mkdir(dir, { recursive: true });
  const tmp = `${file}.tmp-${process.pid}-${Date.now()}.jpg`;
  try {
    await run(sips, ['-s', 'format', 'jpeg', '-s', 'formatOptions', '70', '--resampleWidth', String(THUMB_WIDTH), path.join(workDir, 'slides', slideFileName(n)), '--out', tmp], {
      timeout: 60_000,
      maxBuffer: 16 * 1024 * 1024,
    });
    await rename(tmp, file);
  } catch (err) {
    await rm(tmp, { force: true });
    await toolError('The image resizer (sips)', err);
  }
  return readFile(file);
}
