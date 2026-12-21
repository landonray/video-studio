// The Brands page: list, detail with version history, sample stills, making a
// new brand, editing one (both queue a brand job), official badge (owners) and retiring. Brands are
// shared by everyone signed in, except private brands (owners only; for anyone else they don't exist,
// with the same 404 as a missing brand). The job that makes one shows on its request page like any job.

import path from 'node:path';
import express, { type Router } from 'express';
import type { Db } from '../db.js';
import {
  brandChoices,
  brandDetail,
  brandSources,
  createBrand,
  editBrand,
  listBrands,
  samplePath,
  setBrandOfficial,
  setBrandPrivate,
  setBrandRetired,
} from '../brands.js';
import { isOwner } from '../config.js';
import type { RequestServiceDeps } from '../request-service.js';
import { HttpError, mimeForFilename, type Uploads } from '../uploads.js';

export function brandsRouter(db: Db, uploads: Uploads, dataDir: string, owners: Set<string>): Router {
  const router = express.Router();
  const deps: RequestServiceDeps = { db, uploads, dataDir, owners };

  router.get('/api/brands', async (_req, res) => {
    res.json({ items: await listBrands(db, res.locals.user!, owners) });
  });

  // What the three video forms can pick.
  router.get('/api/brands/choices', async (_req, res) => {
    res.json({ items: await brandChoices(db, isOwner(owners, res.locals.user!.email)) });
  });

  // "Start from a finished video": approved videos this person can see that left a look behind.
  router.get('/api/brands/sources', async (_req, res) => {
    res.json({ items: await brandSources(db, res.locals.user!, owners) });
  });

  router.get('/api/brands/:slug', async (req, res) => {
    const detail = await brandDetail(db, dataDir, req.params.slug, res.locals.user!, owners);
    if (!detail) throw new HttpError(404, 'This brand does not exist.');
    res.json(detail);
  });

  router.post('/api/brands', async (req, res) => {
    res.status(201).json(await createBrand(deps, res.locals.user!, req.body));
  });

  router.post('/api/brands/:slug/edit', async (req, res) => {
    res.status(201).json(await editBrand(deps, res.locals.user!, req.params.slug, req.body));
  });

  router.post('/api/brands/:slug/official', async (req, res) => {
    await setBrandOfficial(db, owners, res.locals.user!, req.params.slug, (req.body ?? {}).official);
    res.json({ ok: true });
  });

  router.post('/api/brands/:slug/visibility', async (req, res) => {
    res.json({ ok: true, private: await setBrandPrivate(db, owners, res.locals.user!, req.params.slug, (req.body ?? {}).private) });
  });

  router.post('/api/brands/:slug/retire', async (req, res) => {
    await setBrandRetired(db, owners, res.locals.user!, req.params.slug, (req.body ?? {}).retired);
    res.json({ ok: true });
  });

  router.get('/api/brands/:slug/versions/:n/samples/:i', async (req, res) => {
    const n = Number(req.params.n);
    const i = Number(req.params.i);
    const abs = Number.isInteger(n) && Number.isInteger(i) ? await samplePath(db, dataDir, req.params.slug, n, i, isOwner(owners, res.locals.user!.email)) : null;
    if (!abs) throw new HttpError(404, 'No such sample.');
    res.setHeader('Cache-Control', 'private, max-age=3600');
    res.sendFile(path.basename(abs), { root: path.dirname(abs), dotfiles: 'deny', headers: { 'Content-Type': mimeForFilename(abs) } }, (err) => {
      if (err && !res.headersSent) res.status(404).json({ error: 'not_found' });
    });
  });

  return router;
}
