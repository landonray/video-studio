// Phase 3 routes: the ElevenLabs voice list, reading an uploaded deck for the
// narrated-slides form (§3.4b, §4.3b), comments (§3.5), the gallery (§3.6) and the alert banner
// (§4.6). All mounted behind the sign-in guard.

import path from 'node:path';
import { and, desc, eq, ilike, ne, or, sql } from 'drizzle-orm';
import express, { type Router } from 'express';
import { alerts, deliverables, events, requests, users } from '../../shared/schema.js';
import { DEFAULT_VOICE_ID, DEFAULT_VOICE_NAME } from '../../shared/constants.js';
import type { AlertDto, DeckDto, GalleryItemDto, VoiceListResponse, VoicesResponse } from '../../shared/types.js';
import { fileExtension } from '../../shared/validation.js';
import { isOwner, type Config } from '../config.js';
import type { Db } from '../db.js';
import { convertDeck, DeckError, deckWorkDir, slideFileName, slideThumbnail } from '../decks.js';
import type { ElevenLabs } from '../elevenlabs.js';
import { dismissAlert, listOpenAlerts } from '../jobs/alerts.js';
import { findVisibleRequest, visibleTo } from '../repo.js';
import { createTalkTrackSplitter, SplitError, type TalkTrackSplitter } from '../talk-track-ai.js';
import { HttpError, type Uploads } from '../uploads.js';
import { defaultVoiceFor, setDefaultVoice } from '../voices.js';

const MAX_COMMENT = 4000;

export function extrasRouter(o: {
  db: Db;
  uploads: Uploads;
  config: Config;
  elevenLabs: ElevenLabs | null;
  splitter?: TalkTrackSplitter;
}): Router {
  const { db, uploads, config } = o;
  const splitter = o.splitter ?? createTalkTrackSplitter(config.llmGateway);
  const router = express.Router();
  // Private requests are invisible to non-owners: comments, gallery and alerts treat them as missing.
  const owner = (res: express.Response) => isOwner(config.ownerEmails, res.locals.user!.email);

  // ------------------------------------------------------------ voices

  router.get('/api/voices', async (_req, res) => {
    const list: VoicesResponse = o.elevenLabs?.configured
      ? await o.elevenLabs.voices()
      : {
          voices: [{ id: DEFAULT_VOICE_ID, name: DEFAULT_VOICE_NAME, category: 'professional', previewUrl: null }],
          error: 'ElevenLabs is not connected on this server (ELEVENLABS_API_KEY), so only the default voice is offered.',
        };
    const body: VoiceListResponse = { ...list, defaultVoice: await defaultVoiceFor(db, config.ownerEmails, res.locals.user!) };
    res.json(body);
  });

  // Save (or with { voiceId: null } clear) the signed-in person's default voice.
  router.put('/api/voices/default', async (req, res) => {
    await setDefaultVoice(db, o.elevenLabs, res.locals.user!, (req.body ?? {}).voiceId);
    res.json({ ok: true, defaultVoice: await defaultVoiceFor(db, config.ownerEmails, res.locals.user!) });
  });

  // ------------------------------------------------------------ decks

  async function ownedDeck(uploadId: string, email: string) {
    const [file] = await uploads.inspect([uploadId], email, 'slides_deck');
    return { file, src: uploads.stagedPath(uploadId), workDir: deckWorkDir(config.dataDir, uploadId) };
  }

  async function readOwnedDeck(uploadId: string, email: string) {
    const { file, src, workDir } = await ownedDeck(uploadId, email);
    const ext = fileExtension(file.originalName) === 'pptx' ? 'pptx' : 'pdf';
    try {
      return { workDir, manifest: await convertDeck({ src, ext, workDir, tools: config.tools }) };
    } catch (err) {
      if (err instanceof DeckError) throw new HttpError(422, err.message);
      throw err;
    }
  }

  // Read a finished deck upload: convert it and return one entry per slide (with any speaker notes).
  router.post('/api/decks/:uploadId', async (req, res) => {
    const { manifest } = await readOwnedDeck(req.params.uploadId, res.locals.user!.email);
    const body: DeckDto = {
      uploadId: req.params.uploadId,
      source: manifest.source,
      slides: manifest.slides.map((s) => ({
        slide: s.slide,
        imageUrl: `/api/decks/${req.params.uploadId}/slides/${s.slide}`,
        notes: s.notes,
      })),
    };
    res.json(body);
  });

  // A pasted script with no slide marks: ask the model to map it onto the slides (copying only,
  // checked word by word in talk-track-ai.ts). The form uses this only when the deterministic split fails.
  router.post('/api/decks/:uploadId/split', async (req, res) => {
    const script = typeof req.body?.script === 'string' ? req.body.script : '';
    if (!splitter.configured) throw new HttpError(503, "AI matching isn't set up on this server (LLM_GATEWAY_API_KEY).");
    const { workDir, manifest } = await readOwnedDeck(req.params.uploadId, res.locals.user!.email);
    try {
      const slides = [];
      for (const s of manifest.slides) slides.push({ image: await slideThumbnail(workDir, s.slide), notes: s.notes });
      const texts = await splitter.split({ script, slides });
      res.json({ texts });
    } catch (err) {
      if (err instanceof SplitError) throw new HttpError(err.status, err.message);
      if (err instanceof DeckError) throw new HttpError(422, err.message);
      throw err;
    }
  });

  router.get('/api/decks/:uploadId/slides/:n', async (req, res) => {
    const n = Number(req.params.n);
    if (!Number.isInteger(n) || n < 1) throw new HttpError(404, 'No such slide.');
    const { workDir } = await ownedDeck(req.params.uploadId, res.locals.user!.email);
    res.setHeader('Cache-Control', 'private, max-age=3600');
    res.sendFile(path.join('slides', slideFileName(n)), { root: workDir, dotfiles: 'allow', headers: { 'Content-Type': 'image/png' } }, (err) => {
      if (err && !res.headersSent) res.status(404).json({ error: 'not_found' });
    });
  });

  // ------------------------------------------------------------ comments

  router.post('/api/requests/:id/comments', async (req, res) => {
    const text = typeof req.body?.text === 'string' ? req.body.text.trim() : '';
    if (!text) throw new HttpError(400, 'Write a comment first.');
    if (text.length > MAX_COMMENT) throw new HttpError(400, `Keep comments under ${MAX_COMMENT.toLocaleString('en-US')} characters.`);
    const r = await findVisibleRequest(db, req.params.id, owner(res));
    if (!r) throw new HttpError(404, 'This request does not exist.');
    const [row] = await db
      .insert(events)
      .values({ requestId: r.id, type: 'comment', message: text, actorId: res.locals.user!.id, data: { source: 'comment' } })
      .returning({ id: events.id });
    res.status(201).json({ id: row.id });
  });

  // ------------------------------------------------------------ gallery

  router.get('/api/gallery', async (req, res) => {
    const q = typeof req.query.q === 'string' ? req.query.q.trim().slice(0, 100) : '';
    const like = `%${q.replace(/[\\%_]/g, (c) => `\\${c}`)}%`;
    const rows = await db
      .select({ d: deliverables, r: requests, u: users })
      .from(deliverables)
      .innerJoin(requests, eq(requests.id, deliverables.requestId))
      .innerJoin(users, eq(users.id, requests.requesterId))
      .where(
        and(
          eq(deliverables.approved, true),
          // Only each request's latest approved version; earlier ones stay on the request page.
          sql`${deliverables.version} = (select max(d2.version) from deliverables d2 where d2.request_id = ${deliverables.requestId} and d2.approved)`,
          ne(requests.kind, 'brand'),
          visibleTo(owner(res)),
          q ? or(ilike(requests.title, like), ilike(users.name, like), ilike(users.email, like)) : undefined,
        ),
      )
      .orderBy(desc(deliverables.approvedAt), desc(deliverables.id))
      .limit(200);
    const items: GalleryItemDto[] = rows.map(({ d, r, u }) => {
      const url = `/api/files/deliverables/${d.id}`;
      return {
        deliverableId: d.id,
        requestId: r.id,
        kind: r.kind,
        title: r.title,
        label: d.label ?? `Version ${d.version}`,
        version: d.version,
        requester: { email: u.email, name: u.name },
        url,
        downloadUrl: `${url}?download=1`,
        thumbnailUrl: d.thumbnailPath ? `${url}/thumbnail` : null,
        durationSeconds: d.durationSeconds,
        approvedAt: d.approvedAt?.toISOString() ?? null,
        // Owners only, and only on owners' requests (the only ones that can be private).
        ...(owner(res) && isOwner(config.ownerEmails, u.email) ? { private: r.private } : {}),
      };
    });
    res.json({ items });
  });

  // ------------------------------------------------------------ alerts (the owners' banner)

  const canSeeAlerts = (email: string) => config.alertEmails.has(email.toLowerCase());

  router.get('/api/alerts', async (_req, res) => {
    if (!canSeeAlerts(res.locals.user!.email)) {
      res.json({ alerts: [] });
      return;
    }
    // An alert about a private request is hidden like the request, should a non-owner see the banner.
    const hidden = new Set<string>();
    if (!owner(res)) {
      const priv = await db.select({ id: requests.id }).from(requests).where(eq(requests.private, true));
      for (const p of priv) hidden.add(p.id);
    }
    const alerts: AlertDto[] = (await listOpenAlerts(db))
      .filter((a) => !a.requestId || !hidden.has(a.requestId))
      .map((a) => ({
      id: a.id,
      kind: a.kind,
      message: a.message,
      requestId: a.requestId,
      createdAt: a.createdAt.toISOString(),
    }));
    res.json({ alerts });
  });

  router.post('/api/alerts/:id/dismiss', async (req, res) => {
    if (!canSeeAlerts(res.locals.user!.email)) throw new HttpError(403, 'Only an owner can close alerts.');
    const id = Number(req.params.id);
    if (!Number.isInteger(id)) throw new HttpError(404, 'No such alert.');
    if (!owner(res)) {
      const [a] = await db.select({ requestId: alerts.requestId }).from(alerts).where(eq(alerts.id, id));
      if (a?.requestId && !(await findVisibleRequest(db, a.requestId, false))) throw new HttpError(404, 'No such alert.');
    }
    if (!(await dismissAlert(db, id))) throw new HttpError(404, 'No such alert.');
    res.json({ ok: true });
  });

  return router;
}
