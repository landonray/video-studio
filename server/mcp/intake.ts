// Files that agents give the MCP server, by https link or inline (base64). Each becomes a finished
// upload in the same staging folder the browser's uploads use (uploads.stageFile), owned by the
// signed-in person, so creating a request claims it exactly like a form does. Downloads
// run in the background: the tool call waits a little, then returns a status the agent polls.
// Decks are read with the same conversion as the narrated-slides form (server/decks.ts).

import { randomBytes } from 'node:crypto';
import { mkdir, open, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { UPLOAD_RULES, type UploadPurpose } from '../../shared/constants.js';
import { fileExtension, validateUploadFile } from '../../shared/validation.js';
import { convertDeck, DeckError, deckWorkDir, type DeckTools } from '../decks.js';
import { downloadToFile, FetchError, formatBytes, type FetchDeps } from '../fetch-url.js';
import { readDeckManifest } from '../request-service.js';
import { HttpError, safeFilename, type Uploads } from '../uploads.js';

/** Inline files are for small things (an image, a short PDF); anything bigger goes by link. */
export const MAX_INLINE_BYTES = 8 * 1024 * 1024;
/** Downloads at once, across everyone (each can be gigabytes on this machine's disk). */
export const MAX_IN_FLIGHT = 4;
/** Finished records are forgotten after this long (the staged upload itself stays until claimed). */
const KEEP_MS = 24 * 60 * 60_000;

export type IntakeState = 'downloading' | 'reading_deck' | 'ready' | 'failed';

export interface IntakeRecord {
  fileId: string;
  owner: string;
  purpose: UploadPurpose;
  state: IntakeState;
  filename: string | null;
  bytes: number;
  totalBytes: number | null;
  error: string | null;
  /** Decks, once read: one entry per slide, with its speaker notes (a .pptx's), in order. */
  slides: { slide: number; notes: string }[] | null;
  updatedAt: number;
  /** Internal: the staged upload this file became, and the background work. Never sent to agents. */
  uploadId?: string;
  promise?: Promise<void>;
}

/** What each kind of file looks like at the start, so a mislabelled web page or zip is refused. */
function looksRight(ext: string, head: Buffer): boolean {
  const ascii = head.toString('latin1');
  switch (ext) {
    case 'png':
      return head.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]));
    case 'jpg':
    case 'jpeg':
      return head[0] === 0xff && head[1] === 0xd8 && head[2] === 0xff;
    case 'gif':
      return ascii.startsWith('GIF87a') || ascii.startsWith('GIF89a');
    case 'webp':
      return ascii.startsWith('RIFF') && ascii.slice(8, 12) === 'WEBP';
    case 'svg':
      return /^\s*(<\?xml|<svg|<!--|<!doctype svg)/i.test(head.toString('utf8').replace(/^﻿/, ''));
    case 'pdf':
      return ascii.slice(0, 1024).includes('%PDF-');
    case 'pptx':
      return head[0] === 0x50 && head[1] === 0x4b && head[2] === 0x03 && head[3] === 0x04;
    case 'mp4':
    case 'mov':
      // ISO media: a box size then a type; QuickTime files may start with moov/mdat/wide/free/skip.
      return ['ftyp', 'moov', 'mdat', 'wide', 'free', 'skip', 'pnot'].includes(ascii.slice(4, 8));
    case 'woff':
      return ascii.startsWith('wOFF');
    case 'woff2':
      return ascii.startsWith('wOF2');
    case 'ttf':
      // TrueType: version 1.0, or Apple's "true"; some .ttf files are really OpenType (CFF) fonts.
      return head.subarray(0, 4).equals(Buffer.from([0x00, 0x01, 0x00, 0x00])) || ascii.startsWith('true') || ascii.startsWith('OTTO');
    case 'otf':
      return ascii.startsWith('OTTO') || head.subarray(0, 4).equals(Buffer.from([0x00, 0x01, 0x00, 0x00]));
    default:
      return false;
  }
}

const EXT_BY_TYPE: Record<string, string> = {
  'image/png': 'png',
  'image/jpeg': 'jpg',
  'image/gif': 'gif',
  'image/webp': 'webp',
  'image/svg+xml': 'svg',
  'application/pdf': 'pdf',
  'application/vnd.openxmlformats-officedocument.presentationml.presentation': 'pptx',
  'video/mp4': 'mp4',
  'video/quicktime': 'mov',
  'font/woff': 'woff',
  'font/woff2': 'woff2',
  'font/ttf': 'ttf',
  'font/otf': 'otf',
  'application/font-woff': 'woff',
  'application/x-font-ttf': 'ttf',
  'application/x-font-otf': 'otf',
};

/** A name with an extension the purpose accepts: the agent's, else the server's, else from the type. */
export function pickFilename(purpose: UploadPurpose, given: string | undefined, fromServer: string, contentType: string): string {
  const ok = (n: string) => !!n && UPLOAD_RULES[purpose].extensions.includes(fileExtension(n));
  for (const n of [given?.trim(), fromServer.trim()]) if (n && ok(n)) return safeFilename(n);
  const ext = EXT_BY_TYPE[contentType];
  const stem = (given?.trim() || fromServer.trim() || 'file').replace(/\.[A-Za-z0-9]{1,5}$/, '');
  return safeFilename(ext ? `${stem}.${ext}` : given?.trim() || fromServer.trim() || 'file');
}

export interface IntakeDeps {
  uploads: Uploads;
  dataDir: string;
  tools: DeckTools;
  fetch?: FetchDeps;
  now?: () => number;
}

export class FileIntake {
  private records = new Map<string, IntakeRecord>();
  private readonly now: () => number;
  private readonly cleared: Promise<void>;

  constructor(private readonly d: IntakeDeps) {
    this.now = d.now ?? Date.now;
    // Half-downloaded files left by a previous run (records are in memory, so nobody can finish them).
    this.cleared = rm(d.uploads.incomingDir, { recursive: true, force: true }).catch(() => undefined);
  }

  /** Starts taking in a file. Returns at once; `wait` the record to give it a head start. */
  start(o: { owner: string; purpose: UploadPurpose; url?: string; base64?: string; filename?: string }): IntakeRecord {
    if (!o.url === !o.base64) throw new HttpError(400, 'Give either a url or base64 content, not both.');
    if (o.base64 && !o.filename?.trim()) throw new HttpError(400, 'Inline files need a filename (with its extension, e.g. logo.png).');
    this.forgetOld();
    const busy = [...this.records.values()].filter((r) => r.state === 'downloading' || r.state === 'reading_deck').length;
    if (busy >= MAX_IN_FLIGHT) throw new HttpError(429, `${MAX_IN_FLIGHT} files are already on their way in. Wait for one to finish (get_file), then add this one.`);
    const fileId = `f${randomBytes(12).toString('hex')}`;
    const rec: IntakeRecord = {
      fileId,
      owner: o.owner,
      purpose: o.purpose,
      state: 'downloading',
      filename: o.filename?.trim() || null,
      bytes: 0,
      totalBytes: null,
      error: null,
      slides: null,
      updatedAt: this.now(),
    };
    this.records.set(fileId, rec);
    rec.promise = this.run(rec, o).catch((err) => {
      rec.state = 'failed';
      rec.error = err instanceof FetchError || err instanceof HttpError || err instanceof DeckError ? err.message : `Something went wrong: ${(err as Error).message}`;
      rec.updatedAt = this.now();
    });
    return rec;
  }

  /** Waits up to `ms` for the record to finish (ready or failed). */
  async wait(rec: IntakeRecord, ms: number): Promise<IntakeRecord> {
    let timer: NodeJS.Timeout | undefined;
    await Promise.race([rec.promise, new Promise((r) => (timer = setTimeout(r, ms)))]);
    clearTimeout(timer);
    return rec;
  }

  /**
   * The record for `fileId` if it belongs to `owner`, else null (someone else's file looks missing).
   * Records live in memory: after a server restart the agent adds the file again.
   */
  get(fileId: string, owner: string): IntakeRecord | null {
    const rec = this.records.get(fileId);
    return rec && rec.owner === owner ? rec : null;
  }

  /** The staged upload id a ready file became (what the create tools pass on as uploadIds). */
  uploadIdFor(rec: IntakeRecord): string | null {
    return rec.state === 'ready' ? (rec.uploadId ?? null) : null;
  }

  private forgetOld() {
    const cutoff = this.now() - KEEP_MS;
    for (const [id, r] of this.records) if ((r.state === 'ready' || r.state === 'failed') && r.updatedAt < cutoff) this.records.delete(id);
  }

  private async run(rec: IntakeRecord, o: { url?: string; base64?: string; filename?: string }) {
    const { uploads } = this.d;
    const rules = UPLOAD_RULES[rec.purpose];
    await this.cleared;
    await mkdir(uploads.incomingDir, { recursive: true });
    const tmp = path.join(uploads.incomingDir, `${rec.fileId}.part`);
    let filename: string;
    try {
      if (o.base64) {
        const data = Buffer.from(o.base64.replace(/^data:[^,]*,/, ''), 'base64');
        if (!data.length) throw new HttpError(400, 'The inline file is empty (or not base64).');
        if (data.length > Math.min(MAX_INLINE_BYTES, rules.maxBytes)) {
          throw new HttpError(400, `Inline files can be up to ${formatBytes(Math.min(MAX_INLINE_BYTES, rules.maxBytes))}. Send a link for bigger files.`);
        }
        filename = pickFilename(rec.purpose, o.filename, '', '');
        await writeFile(tmp, data);
        rec.bytes = rec.totalBytes = data.length;
      } else {
        const res = await downloadToFile(o.url!, tmp, {
          maxBytes: rules.maxBytes,
          onProgress: (bytes, total) => {
            rec.bytes = bytes;
            rec.totalBytes = total;
            rec.updatedAt = this.now();
          },
        }, this.d.fetch);
        rec.bytes = res.bytes;
        filename = pickFilename(rec.purpose, o.filename, res.filename, res.contentType);
      }
      rec.filename = filename;
      const problem = validateUploadFile(rec.purpose, filename, rec.bytes);
      if (problem) throw new HttpError(400, problem);
      const fh = await open(tmp, 'r');
      const head = Buffer.alloc(1024);
      try {
        await fh.read(head, 0, 1024, 0);
      } finally {
        await fh.close();
      }
      if (!looksRight(fileExtension(filename), head)) {
        throw new HttpError(400, `"${filename}" doesn't look like a real .${fileExtension(filename)} file. Check the link gives the file itself.`);
      }
      rec.uploadId = await uploads.stageFile({ srcPath: tmp, filename, purpose: rec.purpose, owner: rec.owner });
    } finally {
      await rm(tmp, { force: true });
    }

    if (rec.purpose === 'slides_deck') {
      rec.state = 'reading_deck';
      rec.updatedAt = this.now();
      const workDir = deckWorkDir(this.d.dataDir, rec.uploadId);
      const manifest =
        (await readDeckManifest(this.d.dataDir, rec.uploadId))?.manifest ??
        (await convertDeck({ src: uploads.stagedPath(rec.uploadId), ext: fileExtension(filename) === 'pptx' ? 'pptx' : 'pdf', workDir, tools: this.d.tools }));
      rec.slides = manifest.slides.map((s) => ({ slide: s.slide, notes: s.notes }));
    }
    rec.state = 'ready';
    rec.updatedAt = this.now();
  }
}
