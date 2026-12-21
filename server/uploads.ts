import { randomBytes } from 'node:crypto';
import { mkdir, rename, rm, stat } from 'node:fs/promises';
import path from 'node:path';
import type { Request, RequestHandler, Response } from 'express';
import { FileStore } from '@tus/file-store';
import { Server as TusServer } from '@tus/server';
import { GB, UPLOAD_RULES, type AssetPurpose, type UploadPurpose } from '../shared/constants.js';
import { fileExtension, validateUploadFile } from '../shared/validation.js';

// Resumable, chunked uploads over the tus protocol (https://tus.io). The browser sends each file in
// 50 MB pieces, so every HTTP request stays under Cloudflare's 100 MB limit, and an interrupted
// upload picks up where it stopped. Files land in a staging folder first; submitting the form
// "claims" them and moves them into uploads/<request-id>/.

export const UPLOAD_ROUTE = '/api/uploads';
const STAGING_EXPIRY_MS = 7 * 24 * 60 * 60 * 1000;

const MIME_BY_EXT: Record<string, string> = {
  png: 'image/png',
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  gif: 'image/gif',
  webp: 'image/webp',
  svg: 'image/svg+xml',
  woff: 'font/woff',
  woff2: 'font/woff2',
  ttf: 'font/ttf',
  otf: 'font/otf',
  mp4: 'video/mp4',
  mov: 'video/quicktime',
  pdf: 'application/pdf',
  pptx: 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
};

export function mimeForFilename(name: string): string {
  return MIME_BY_EXT[fileExtension(name)] ?? 'application/octet-stream';
}

/** Keeps a readable, filesystem-safe version of the original filename. */
export function safeFilename(name: string): string {
  const base = path.basename(name).normalize('NFKD');
  const ext = fileExtension(base);
  const stem = (ext ? base.slice(0, -(ext.length + 1)) : base)
    .replace(/[^A-Za-z0-9._-]+/g, '-')
    .replace(/^[-.]+|[-.]+$/g, '')
    .slice(0, 80);
  return `${stem || 'file'}${ext ? `.${ext}` : ''}`;
}

/**
 * The signed-in email, as set by the auth guard on the Express response. tus wraps the Node request
 * in a web Request but keeps the originals on `runtime.node`, so nothing client-supplied is trusted.
 */
function ownerOf(req: unknown): string | null {
  const res = (req as { runtime?: { node?: { res?: Response } } }).runtime?.node?.res;
  return res?.locals?.user?.email ?? null;
}

/**
 * tus calls `res.end(callback)`, but express-session replaces `res.end` with a version that takes
 * `(chunk, encoding)` only and would write the callback as body bytes (crashing the process).
 * Peel the callback off and run it on "finish" instead.
 */
function acceptEndCallback(res: Response): void {
  const sessionEnd = res.end.bind(res) as (chunk?: unknown, encoding?: BufferEncoding) => Response;
  res.end = ((...args: unknown[]) => {
    const cb = typeof args[args.length - 1] === 'function' ? (args.pop() as () => void) : undefined;
    if (cb) res.once('finish', cb);
    return sessionEnd(args[0], args[1] as BufferEncoding | undefined);
  }) as Response['end'];
}

class HttpError extends Error {
  constructor(
    public status: number,
    message: string,
  ) {
    super(message);
  }
}

export interface ClaimedFile {
  uploadId: string;
  originalName: string;
  /** Relative to the data dir. */
  relPath: string;
  mimeType: string;
  sizeBytes: number;
  purpose: AssetPurpose;
}

export interface Uploads {
  /** Express handler for every tus request. Mount behind the auth guard. */
  handler: RequestHandler;
  /** Validates that each upload is finished, owned by `email` and of the right purpose. Moves nothing. */
  inspect(uploadIds: string[], email: string, purpose: UploadPurpose): Promise<Omit<ClaimedFile, 'relPath'>[]>;
  /** Where a finished upload sits in staging (after `inspect` has checked it). */
  stagedPath(uploadId: string): string;
  /** Moves inspected uploads into uploads/<requestId>/. Returns the final locations. */
  moveIntoRequest(files: Omit<ClaimedFile, 'relPath'>[], requestId: string): Promise<ClaimedFile[]>;
  /** Drops the staging bookkeeping once the request is saved, so the upload can't be claimed twice. */
  finalize(files: ClaimedFile[]): Promise<void>;
  /** Puts claimed files back into staging (used if saving the request fails). */
  restore(files: ClaimedFile[]): Promise<void>;
  /** Deletes inspected staged uploads (file and record) once they've been used elsewhere. */
  discard(uploadIds: string[]): Promise<void>;
  /**
   * Turns a file the app fetched itself (the MCP server's file intake) into a finished upload owned by
   * `owner`, exactly as if the browser had uploaded it, so the same claim flow applies. Moves `srcPath`
   * (which must be on the same disk, e.g. under `incomingDir`). Returns the upload id.
   */
  stageFile(o: { srcPath: string; filename: string; purpose: UploadPurpose; owner: string }): Promise<string>;
  /** Where in-progress downloads are written before stageFile takes them. */
  incomingDir: string;
  sweepExpired(): Promise<number>;
}

export function createUploads(dataDir: string): Uploads {
  const stagingDir = path.join(dataDir, 'uploads', '.staging');
  const store = new FileStore({ directory: stagingDir, expirationPeriodInMilliseconds: STAGING_EXPIRY_MS });

  const tus = new TusServer({
    path: UPLOAD_ROUTE,
    datastore: store,
    relativeLocation: true,
    // Same-origin only: the app and the uploads share one host, so no cross-site access is granted.
    allowedOrigins: () => false,
    maxSize: 10 * GB,
    async onUploadCreate(req, upload) {
      const owner = ownerOf(req);
      if (!owner) throw { status_code: 401, body: 'Sign in first.' };
      const meta = upload.metadata ?? {};
      if (upload.sizeIsDeferred || upload.size == null) {
        throw { status_code: 400, body: 'The file size must be known before uploading.' };
      }
      const problem = validateUploadFile(meta.purpose, meta.filename, upload.size);
      if (problem) throw { status_code: 400, body: problem };
      return { metadata: { purpose: meta.purpose ?? '', filename: meta.filename ?? '', owner } };
    },
    async onIncomingRequest(req, uploadId) {
      // POST (create) has no id yet; everything else must touch only your own uploads.
      if (req.method === 'POST' || !uploadId) return;
      const owner = ownerOf(req);
      let upload;
      try {
        upload = await store.getUpload(uploadId);
      } catch {
        return; // let tus answer 404
      }
      if (!owner || upload.metadata?.owner !== owner) throw { status_code: 403, body: 'Not your upload.' };
    },
  });

  const handler: RequestHandler = (req: Request, res: Response) => {
    acceptEndCallback(res);
    void tus.handle(req, res);
  };

  async function inspect(uploadIds: string[], email: string, purpose: UploadPurpose) {
    if (new Set(uploadIds).size !== uploadIds.length) throw new HttpError(400, 'The same upload was listed twice.');
    const out: Omit<ClaimedFile, 'relPath'>[] = [];
    for (const id of uploadIds) {
      if (typeof id !== 'string' || !/^[a-f0-9]{16,64}$/.test(id)) throw new HttpError(400, 'Unknown upload.');
      let upload;
      try {
        upload = await store.getUpload(id);
      } catch {
        throw new HttpError(400, 'One of the uploads was not found. Please upload it again.');
      }
      const meta = upload.metadata ?? {};
      if (meta.owner !== email) throw new HttpError(403, 'Not your upload.');
      if (meta.purpose !== purpose) throw new HttpError(400, `"${meta.filename}" was uploaded for a different form.`);
      if (upload.size == null || upload.offset !== upload.size) {
        throw new HttpError(400, `"${meta.filename}" hasn't finished uploading yet.`);
      }
      const problem = validateUploadFile(meta.purpose, meta.filename, upload.size);
      if (problem) throw new HttpError(400, problem);
      out.push({
        uploadId: id,
        originalName: meta.filename!,
        mimeType: mimeForFilename(meta.filename!),
        sizeBytes: upload.size,
        purpose,
      });
    }
    if (out.length > UPLOAD_RULES[purpose].maxFiles) throw new HttpError(400, 'Too many files.');
    return out;
  }

  async function stageFile(o: { srcPath: string; filename: string; purpose: UploadPurpose; owner: string }) {
    const size = (await stat(o.srcPath)).size;
    const problem = validateUploadFile(o.purpose, o.filename, size);
    if (problem) throw new HttpError(400, problem);
    const id = randomBytes(16).toString('hex');
    // The same record tus writes for a browser upload: size, owner, purpose, filename.
    await store.create({
      id,
      size,
      offset: 0,
      metadata: { purpose: o.purpose, filename: o.filename, owner: o.owner },
      creation_date: new Date().toISOString(),
    } as unknown as Parameters<typeof store.create>[0]);
    await rename(o.srcPath, path.join(stagingDir, id));
    return id;
  }

  async function moveIntoRequest(files: Omit<ClaimedFile, 'relPath'>[], requestId: string) {
    const relDir = path.join('uploads', requestId);
    await mkdir(path.join(dataDir, relDir), { recursive: true });
    const moved: ClaimedFile[] = [];
    for (const [i, f] of files.entries()) {
      const relPath = path.join(relDir, `${String(i + 1).padStart(2, '0')}-${safeFilename(f.originalName)}`);
      await rename(path.join(stagingDir, f.uploadId), path.join(dataDir, relPath));
      moved.push({ ...f, relPath });
    }
    return moved;
  }

  async function finalize(files: ClaimedFile[]) {
    for (const f of files) await rm(path.join(stagingDir, `${f.uploadId}.json`), { force: true });
  }

  async function restore(files: ClaimedFile[]) {
    for (const f of files) {
      await rename(path.join(dataDir, f.relPath), path.join(stagingDir, f.uploadId)).catch(() => undefined);
    }
  }

  async function discard(uploadIds: string[]) {
    for (const id of uploadIds) {
      if (!/^[a-f0-9]{16,64}$/.test(id)) continue;
      await rm(path.join(stagingDir, id), { force: true });
      await rm(path.join(stagingDir, `${id}.json`), { force: true });
    }
  }

  return {
    handler,
    inspect,
    discard,
    stagedPath: (id) => path.join(stagingDir, id),
    moveIntoRequest,
    finalize,
    restore,
    stageFile,
    incomingDir: path.join(dataDir, 'uploads', '.incoming'),
    sweepExpired: () => store.deleteExpired(),
  };
}

export { HttpError };
