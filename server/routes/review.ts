// What the request page's approval and review panels show (spec §3.5), and the routes that
// serve finished videos, thumbnails and the shorts zip. Files are served only behind the
// sign-in guard (mounted under /api), with Range support so the players can seek.

import path from 'node:path';
import { ZipArchive } from 'archiver';
import { and, asc, desc, eq } from 'drizzle-orm';
import express, { type Response, type Router } from 'express';
import { deliverables, requests, type Deliverable, type VideoRequest } from '../../shared/schema.js';
import type { ActionInput, DeliverableDto, ReviewDto } from '../../shared/types.js';
import { isOwner } from '../config.js';
import type { Db } from '../db.js';
import type { JobEngine } from '../jobs/engine.js';
import { readMoments, readPlan } from '../jobs/files.js';
import { findVisibleRequest, visibleTo } from '../repo.js';
import { performAction } from '../request-service.js';
import { mimeForFilename } from '../uploads.js';

interface StoredStatus {
  status?: { review?: Record<string, unknown>; version?: number };
}

function deliverableDto(d: Deliverable): DeliverableDto {
  const url = `/api/files/deliverables/${d.id}`;
  return {
    id: d.id,
    version: d.version,
    label: d.label ?? `Version ${d.version}`,
    url,
    downloadUrl: `${url}?download=1`,
    thumbnailUrl: d.thumbnailPath ? `${url}/thumbnail` : null,
    durationSeconds: d.durationSeconds,
    sizeBytes: d.sizeBytes,
    approved: d.approved,
  };
}

export async function buildReview(db: Db, r: VideoRequest): Promise<ReviewDto> {
  const stored = (r.lastStatusJson as StoredStatus | null)?.status;
  const review = stored?.review ?? {};
  const rows = await db
    .select()
    .from(deliverables)
    .where(eq(deliverables.requestId, r.id))
    .orderBy(desc(deliverables.version), asc(deliverables.id));
  const latest = rows[0]?.version ?? null;
  return {
    waitingFor: r.waitingFor,
    version: typeof stored?.version === 'number' ? stored.version : null,
    plan: r.waitingFor === 'plan_approval' && r.jobDir ? await readPlan(r.jobDir, review) : null,
    moments: r.waitingFor === 'clip_approval' && r.jobDir ? await readMoments(r.jobDir, review) : null,
    question: r.waitingFor === 'question' && typeof review.question === 'string' ? review.question : null,
    deliverables: rows.map(deliverableDto),
    zipUrl: r.kind === 'shorts' && latest !== null ? `/api/requests/${r.id}/deliverables/${latest}/zip` : null,
  };
}

function sendInside(res: Response, dataDir: string, rel: string, opts: { download?: string; type?: string }) {
  const root = path.resolve(dataDir);
  const abs = path.resolve(root, rel);
  if (!abs.startsWith(root + path.sep)) {
    res.status(404).json({ error: 'not_found' });
    return;
  }
  if (opts.download) res.attachment(opts.download);
  res.setHeader('Cache-Control', 'private, max-age=3600');
  res.sendFile(path.relative(root, abs), {
    root,
    dotfiles: 'deny',
    ...(opts.type ? { headers: { 'Content-Type': opts.type } } : {}),
  });
}

function downloadName(r: VideoRequest | undefined, d: Deliverable): string {
  const base = (r?.title ?? 'video').replace(/[^A-Za-z0-9 _-]+/g, '').trim().replace(/\s+/g, '-').slice(0, 60) || 'video';
  return r?.kind === 'shorts' || r?.kind === 'brand' ? `${base}-v${d.version}-${path.basename(d.path)}` : `${base}-v${d.version}.mp4`;
}

export function jobsRouter(db: Db, engine: JobEngine | null, dataDir: string, owners: Set<string>): Router {
  const router = express.Router();
  // Private requests answer every route below exactly as a missing request would.
  const owner = (res: Response) => isOwner(owners, res.locals.user!.email);

  router.post('/api/requests/:id/actions', async (req, res) => {
    const result = await performAction(db, engine, owners, res.locals.user!, req.params.id, (req.body ?? {}) as ActionInput);
    res.json({ ok: true, ...result });
  });

  async function findDeliverable(id: string, res: Response) {
    const n = Number(id);
    if (!Number.isInteger(n)) return null;
    const [row] = await db
      .select({ d: deliverables, r: requests })
      .from(deliverables)
      .innerJoin(requests, eq(requests.id, deliverables.requestId))
      .where(and(eq(deliverables.id, n), visibleTo(owner(res))));
    return row ?? null;
  }

  router.get('/api/files/deliverables/:id', async (req, res) => {
    const row = await findDeliverable(req.params.id, res);
    if (!row) {
      res.status(404).json({ error: 'not_found' });
      return;
    }
    sendInside(res, dataDir, row.d.path, {
      // A brand job's "deliverables" are its sample stills.
      type: row.r.kind === 'brand' ? mimeForFilename(row.d.path) : 'video/mp4',
      download: req.query.download === '1' ? downloadName(row.r, row.d) : undefined,
    });
  });

  router.get('/api/files/deliverables/:id/thumbnail', async (req, res) => {
    const row = await findDeliverable(req.params.id, res);
    if (!row?.d.thumbnailPath) {
      res.status(404).json({ error: 'not_found' });
      return;
    }
    sendInside(res, dataDir, row.d.thumbnailPath, { type: mimeForFilename(row.d.thumbnailPath) });
  });

  router.get('/api/files/requests/:id/thumbnail', async (req, res) => {
    const r = await findVisibleRequest(db, req.params.id, owner(res));
    if (!r?.thumbnailPath) {
      res.status(404).json({ error: 'not_found' });
      return;
    }
    sendInside(res, dataDir, r.thumbnailPath, { type: mimeForFilename(r.thumbnailPath) });
  });

  // "Download all": every short of one version in a single zip, streamed (videos aren't recompressed).
  router.get('/api/requests/:id/deliverables/:version/zip', async (req, res) => {
    const version = Number(req.params.version);
    const r = await findVisibleRequest(db, req.params.id, owner(res));
    const rows = r && Number.isInteger(version)
      ? await db
          .select()
          .from(deliverables)
          .where(and(eq(deliverables.requestId, req.params.id), eq(deliverables.version, version)))
          .orderBy(asc(deliverables.id))
      : [];
    if (!r || !rows.length) {
      res.status(404).json({ error: 'not_found' });
      return;
    }
    const root = path.resolve(dataDir);
    const files = rows
      .map((d) => ({ abs: path.resolve(root, d.path), name: path.basename(d.path) }))
      .filter((f) => f.abs.startsWith(root + path.sep));
    const base = r.title.replace(/[^A-Za-z0-9 _-]+/g, '').trim().replace(/\s+/g, '-').slice(0, 60) || 'shorts';
    res.attachment(`${base}-v${version}.zip`);
    const zip = new ZipArchive({ store: true });
    zip.on('error', (err) => {
      console.error('zip failed', err);
      res.destroy(err);
    });
    zip.pipe(res);
    for (const f of files) zip.file(f.abs, { name: f.name });
    await zip.finalize();
  });

  return router;
}
