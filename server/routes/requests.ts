import path from 'node:path';
import express, { type Router } from 'express';
import { isOwner } from '../config.js';
import type { Db } from '../db.js';
import { getAsset } from '../repo.js';
import {
  createExplainer,
  createNarratedSlides,
  createShorts,
  listSummaries,
  requestDetail,
  setVisibility,
  type RequestServiceDeps,
} from '../request-service.js';
import type { ElevenLabs } from '../elevenlabs.js';
import type { Uploads } from '../uploads.js';

// The Videos list, the request page, the three request forms, the private switch and uploaded files.
// The work itself lives in request-service.ts, shared with the MCP server.

export function requestsRouter(
  db: Db,
  uploads: Uploads,
  dataDir: string,
  owners: Set<string>,
  elevenLabs: ElevenLabs | null = null,
): Router {
  const router = express.Router();
  const owner = (res: express.Response) => isOwner(owners, res.locals.user!.email);
  const deps: RequestServiceDeps = { db, uploads, dataDir, owners, elevenLabs };

  router.get('/api/requests', async (req, res) => {
    const mine = req.query.scope === 'mine';
    const needsAction = req.query.needsAction === '1' || req.query.needsAction === 'true';
    res.json({ items: await listSummaries(db, res.locals.user!, owners, { mine, needsAction }) });
  });

  router.get('/api/requests/:id', async (req, res) => {
    const detail = await requestDetail(db, req.params.id, res.locals.user!.email, owners);
    if (!detail) {
      res.status(404).json({ error: 'not_found' });
      return;
    }
    res.json(detail);
  });

  router.post('/api/requests/explainer', async (req, res) => {
    res.status(201).json({ id: await createExplainer(deps, res.locals.user!, req.body) });
  });

  router.post('/api/requests/shorts', async (req, res) => {
    res.status(201).json({ id: await createShorts(deps, res.locals.user!, req.body) });
  });

  router.post('/api/requests/narrated-slides', async (req, res) => {
    res.status(201).json({ id: await createNarratedSlides(deps, res.locals.user!, req.body) });
  });

  // Private ↔ shared (owners only; see setVisibility).
  router.post('/api/requests/:id/visibility', async (req, res) => {
    const user = res.locals.user!;
    res.json({ ok: true, private: await setVisibility(db, owners, user.email, req.params.id, (req.body ?? {}).private) });
  });

  // Uploaded files. Behind the same sign-in guard as the API; never public.
  router.get('/api/files/assets/:id', async (req, res) => {
    const id = Number(req.params.id);
    const asset = Number.isInteger(id) ? await getAsset(db, id, owner(res)) : null;
    if (!asset) {
      res.status(404).json({ error: 'not_found' });
      return;
    }
    const root = path.resolve(dataDir);
    const abs = path.resolve(root, asset.path);
    if (!abs.startsWith(root + path.sep)) {
      res.status(404).json({ error: 'not_found' });
      return;
    }
    if (req.query.download === '1') res.attachment(asset.originalName);
    res.setHeader('Cache-Control', 'private, max-age=3600');
    // sendFile handles Range requests, so the video player can seek in multi-GB files.
    // `root` confines the lookup to the data folder; dot-folder checks apply only below it.
    res.sendFile(path.relative(root, abs), { root, headers: { 'Content-Type': asset.mimeType }, dotfiles: 'deny' });
  });

  return router;
}
