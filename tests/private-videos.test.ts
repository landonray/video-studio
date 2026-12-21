// Private videos: an owner's (OWNER_EMAILS) requests start private and are invisible to everyone
// else, exactly as if they didn't exist. Runs the real routers against an in-memory Postgres
// (PGlite, no network) and the fake Mission Control; nothing is posted anywhere.
import { mkdtempSync } from 'node:fs';
import { mkdir, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { PGlite } from '@electric-sql/pglite';
import { eq } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/pglite';
import { migrate } from 'drizzle-orm/pglite/migrator';
import express, { type Router } from 'express';
import request from 'supertest';
import { beforeEach, describe, expect, it } from 'vitest';
import { DEFAULT_VOICE_ID } from '../shared/constants';
import * as schema from '../shared/schema';
import { alerts, assets, brands, brandVersions, deliverables, events, requests, users } from '../shared/schema';
import { onError } from '../server/app';
import type { AuthedUser } from '../server/auth';
import { loadConfig, type Config, type JobsConfig } from '../server/config';
import type { Db } from '../server/db';
import type { ElevenLabs } from '../server/elevenlabs';
import { AlertMonitor, RUNAWAY_MS } from '../server/jobs/alerts';
import { JobEngine } from '../server/jobs/engine';
import { createFakeMcClient } from '../server/jobs/fake-mc';
import type { Notifier } from '../server/notify';
import { toAuthedUser } from '../server/repo';
import { brandsRouter } from '../server/routes/brands';
import { extrasRouter } from '../server/routes/extras';
import { requestsRouter } from '../server/routes/requests';
import { jobsRouter } from '../server/routes/review';
import { createUploads } from '../server/uploads';
import { seedNightBrand } from './helpers/night-brand';

const ROOT = path.join(import.meta.dirname, '..');
const OWNER = 'alex@example.com';
const TEAMMATE = 'jordan@example.com';
const PRIVATE_ID = 'privreq1';
const PRIVATE_TITLE = 'Secret launch teaser';
const MISSING_ID = 'nosuchreq';
const MISSING_N = 999_999;

let db: Db;
let dataDir: string;
let config: Config;
let app: express.Express;
let routers: Router[];
let owner: AuthedUser;
let teammate: AuthedUser;
let posts: string[];
let clock: number;

const notifier: Notifier = {
  post: (text) => void posts.push(text),
  flush: async () => undefined,
};

function jobsConfig(): JobsConfig {
  return { mcEndpoint: null, mcToken: '', mcRunnerProjectId: '', mcFake: true, maxConcurrentJobs: 1, pollMs: 50, stallMs: 45 * 60_000, enabled: true };
}

function engine(mc = createFakeMcClient({ stepMs: 5 })) {
  return new JobEngine({ db, dataDir, jobs: jobsConfig(), mc, notifier, publicUrl: 'https://video.example.test', now: () => new Date(clock), log: () => undefined });
}

beforeEach(async () => {
  const pg = new PGlite();
  db = drizzle(pg, { schema }) as unknown as Db;
  await migrate(drizzle(pg), { migrationsFolder: path.join(ROOT, 'drizzle') });
  await seedNightBrand(db);
  dataDir = mkdtempSync(path.join(os.tmpdir(), 'vs-private-'));
  posts = [];
  clock = Date.now();
  // Mixed case on purpose: the list is case-insensitive. Both see the alert banner, so a teammate
  // on ALERT_EMAILS is covered too.
  config = loadConfig({
    DATABASE_URL: 'postgres://x/y',
    NODE_ENV: 'test',
    OWNER_EMAILS: ' Alex@Example.com ',
    ALERT_EMAILS: `${OWNER},${TEAMMATE}`,
    VIDEO_STUDIO_DATA_DIR: dataDir,
  });
  const [o] = await db.insert(users).values({ email: OWNER, name: 'Alex' }).returning();
  const [t] = await db.insert(users).values({ email: TEAMMATE, name: 'Jordan' }).returning();
  owner = toAuthedUser(o);
  teammate = toAuthedUser(t);

  const uploads = createUploads(dataDir);
  routers = [
    requestsRouter(db, uploads, dataDir, config.ownerEmails),
    jobsRouter(db, engine(), dataDir, config.ownerEmails),
    extrasRouter({ db, uploads, config, elevenLabs: null }),
    brandsRouter(db, uploads, dataDir, config.ownerEmails),
  ];
  app = express();
  app.use(express.json());
  // Stand-in for the sign-in guard: the test says who is signed in.
  app.use((req, res, next) => {
    res.locals.user = req.headers['x-test-user'] === OWNER ? owner : teammate;
    next();
  });
  for (const r of routers) app.use(r);
  app.use('/api', (_req, res) => {
    res.status(404).json({ error: 'not_found' });
  });
  app.use(onError);
});

/** Alex's private shorts request with everything a request can have: files, a delivered version, a comment, an alert. */
async function seedPrivateRequest() {
  const put = async (rel: string, body = 'x') => {
    await mkdir(path.dirname(path.join(dataDir, rel)), { recursive: true });
    await writeFile(path.join(dataDir, rel), body);
    return rel;
  };
  await db.insert(requests).values({
    id: PRIVATE_ID,
    kind: 'shorts',
    title: PRIVATE_TITLE,
    requesterId: owner.id,
    brand: 'example',
    status: 'approved',
    private: true,
    thumbnailPath: await put(`jobs/${PRIVATE_ID}/deliverables/v1/thumb.jpg`),
  });
  const [asset] = await db
    .insert(assets)
    .values({ requestId: PRIVATE_ID, purpose: 'shorts_source', originalName: 'webinar.mp4', path: await put(`uploads/${PRIVATE_ID}/webinar.mp4`), mimeType: 'video/mp4', sizeBytes: 1 })
    .returning();
  const [deliverable] = await db
    .insert(deliverables)
    .values({
      requestId: PRIVATE_ID,
      version: 1,
      label: 'Clip 1',
      path: await put(`jobs/${PRIVATE_ID}/deliverables/v1/clip1.mp4`),
      thumbnailPath: await put(`jobs/${PRIVATE_ID}/deliverables/v1/clip1.jpg`),
      approved: true,
      approvedAt: new Date(),
    })
    .returning();
  await db.insert(events).values({ requestId: PRIVATE_ID, type: 'comment', message: 'Owner-only note', actorId: owner.id });
  const [alert] = await db
    .insert(alerts)
    .values({ kind: 'runaway_job', requestId: PRIVATE_ID, message: `“${PRIVATE_TITLE}” has been working for over 3 hours.`, dedupeKey: 'runaway_job:x' })
    .returning();
  return { assetId: asset.id, deliverableId: deliverable.id, alertId: alert.id };
}

type Probe = { method: 'get' | 'post'; path: string; url: (id: string, n: number) => string; body?: object };

// Every route that takes a request (or a file, comment or alert tied to one). `path` is the route
// as registered, so the coverage check below can prove nothing was left out.
const REQUEST_LINKED: (Probe & { n: 'asset' | 'deliverable' | 'alert' | null })[] = [
  { method: 'get', path: '/api/requests/:id', url: (id) => `/api/requests/${id}`, n: null },
  { method: 'post', path: '/api/requests/:id/visibility', url: (id) => `/api/requests/${id}/visibility`, body: { private: false }, n: null },
  { method: 'post', path: '/api/requests/:id/actions', url: (id) => `/api/requests/${id}/actions`, body: { type: 'approve_final' }, n: null },
  { method: 'post', path: '/api/requests/:id/actions', url: (id) => `/api/requests/${id}/actions`, body: { type: 'cancel' }, n: null },
  // Reopening an approved video: the private request is approved, so this is the real case.
  { method: 'post', path: '/api/requests/:id/actions', url: (id) => `/api/requests/${id}/actions`, body: { type: 'change_approved', comment: 'Bigger logo' }, n: null },
  { method: 'post', path: '/api/requests/:id/comments', url: (id) => `/api/requests/${id}/comments`, body: { text: 'Hello?' }, n: null },
  { method: 'get', path: '/api/files/requests/:id/thumbnail', url: (id) => `/api/files/requests/${id}/thumbnail`, n: null },
  { method: 'get', path: '/api/requests/:id/deliverables/:version/zip', url: (id) => `/api/requests/${id}/deliverables/1/zip`, n: null },
  { method: 'get', path: '/api/files/assets/:id', url: (_id, n) => `/api/files/assets/${n}`, n: 'asset' },
  { method: 'get', path: '/api/files/assets/:id', url: (_id, n) => `/api/files/assets/${n}?download=1`, n: 'asset' },
  { method: 'get', path: '/api/files/deliverables/:id', url: (_id, n) => `/api/files/deliverables/${n}?download=1`, n: 'deliverable' },
  { method: 'get', path: '/api/files/deliverables/:id/thumbnail', url: (_id, n) => `/api/files/deliverables/${n}/thumbnail`, n: 'deliverable' },
  { method: 'post', path: '/api/alerts/:id/dismiss', url: (_id, n) => `/api/alerts/${n}/dismiss`, n: 'alert' },
];
// Lists that must simply leave the private request out for a teammate.
const LISTS = ['/api/requests', '/api/requests?scope=mine', '/api/requests?needsAction=1', '/api/gallery', `/api/gallery?q=${encodeURIComponent('Secret')}`, '/api/alerts', '/api/brands/sources'];

// Private brands (owners only): every route that takes a brand, walked as a teammate against Night
// (the tests' private brand, tests/helpers/night-brand.ts) and compared with a brand that doesn't exist.
const PRIVATE_BRAND = 'night';
const MISSING_BRAND = 'nosuchbrand';
const BRAND_LINKED: Probe[] = [
  { method: 'get', path: '/api/brands/:slug', url: (slug) => `/api/brands/${slug}` },
  { method: 'post', path: '/api/brands/:slug/edit', url: (slug) => `/api/brands/${slug}/edit`, body: { changes: 'Make it green' } },
  { method: 'post', path: '/api/brands/:slug/official', url: (slug) => `/api/brands/${slug}/official`, body: { official: false } },
  { method: 'post', path: '/api/brands/:slug/retire', url: (slug) => `/api/brands/${slug}/retire`, body: { retired: true } },
  { method: 'post', path: '/api/brands/:slug/visibility', url: (slug) => `/api/brands/${slug}/visibility`, body: { private: false } },
  { method: 'get', path: '/api/brands/:slug/versions/:n/samples/:i', url: (slug) => `/api/brands/${slug}/versions/1/samples/0` },
];
// Brand lists that must leave a private brand out for a teammate (GET /api/brands is also where
// POST /api/brands lives: its duplicate-name and "start from a video" checks are tested below).
const BRAND_LISTS = ['/api/brands', '/api/brands/choices', '/api/brands/sources'];
// Routes with no request behind them: creating one, the voice list, and decks still in the uploader's
// own staging folder (owned by upload, never by request).
const NOT_REQUEST_LINKED = [
  '/api/requests/explainer',
  '/api/requests/shorts',
  '/api/requests/narrated-slides',
  '/api/voices',
  '/api/voices/default',
  '/api/decks/:uploadId',
  '/api/decks/:uploadId/split',
  '/api/decks/:uploadId/slides/:n',
];

function send(p: { method: 'get' | 'post'; body?: object }, url: string, who: string) {
  const r = request(app)[p.method](url).set('x-test-user', who);
  return p.body ? r.send(p.body) : r;
}

describe('a private request is invisible to a teammate', () => {
  it('every request-linked route answers exactly as it does for a request that does not exist', async () => {
    const ids = await seedPrivateRequest();
    const n = { asset: ids.assetId, deliverable: ids.deliverableId, alert: ids.alertId };
    for (const p of REQUEST_LINKED) {
      const real = await send(p, p.url(PRIVATE_ID, p.n ? n[p.n] : 0), TEAMMATE);
      const missing = await send(p, p.url(MISSING_ID, MISSING_N), TEAMMATE);
      expect(real.status, `${p.method} ${p.url(PRIVATE_ID, p.n ? n[p.n] : 0)}`).toBe(404);
      expect({ status: real.status, body: real.body, text: real.text }).toEqual({ status: missing.status, body: missing.body, text: missing.text });
    }
    // Nothing the teammate did touched it.
    const [r] = await db.select().from(requests).where(eq(requests.id, PRIVATE_ID));
    expect(r.private).toBe(true);
    expect(r.status).toBe('approved');
    expect((await db.select().from(events).where(eq(events.requestId, PRIVATE_ID))).map((e) => e.message)).toEqual(['Owner-only note']);
    expect((await db.select().from(alerts))[0].dismissedAt).toBeNull();
  });

  it('the owner gets real answers from the same routes (so the 404s above are the privacy check)', async () => {
    const ids = await seedPrivateRequest();
    const n = { asset: ids.assetId, deliverable: ids.deliverableId, alert: ids.alertId };
    for (const p of REQUEST_LINKED.filter((x) => x.method === 'get')) {
      const res = await send(p, p.url(PRIVATE_ID, p.n ? n[p.n] : 0), OWNER);
      expect(res.status, p.url(PRIVATE_ID, p.n ? n[p.n] : 0)).toBe(200);
    }
    // Actions reach the job engine (409: nothing is waiting), comments post.
    expect((await send({ method: 'post', body: { type: 'approve_final' } }, `/api/requests/${PRIVATE_ID}/actions`, OWNER)).status).toBe(409);
    // Reopening it reaches the engine too (409: its session was never closed).
    expect((await send({ method: 'post', body: { type: 'change_approved', comment: 'Bigger logo' } }, `/api/requests/${PRIVATE_ID}/actions`, OWNER)).status).toBe(409);
    expect((await send({ method: 'post', body: { text: 'Mine' } }, `/api/requests/${PRIVATE_ID}/comments`, OWNER)).status).toBe(201);
  });

  it('lists, gallery and alert banner leave it out for a teammate, with no trace in counts', async () => {
    await seedPrivateRequest();
    for (const url of LISTS) {
      const mate = await send({ method: 'get' }, url, TEAMMATE);
      expect(mate.status).toBe(200);
      expect(mate.text, url).not.toContain(PRIVATE_ID);
      expect(mate.text, url).not.toContain(PRIVATE_TITLE);
      expect(mate.text, url).not.toContain('"private"');
      const items = (mate.body.items ?? mate.body.alerts) as unknown[];
      expect(items, url).toHaveLength(0);
    }
    // Alex sees it everywhere, flagged.
    expect((await send({ method: 'get' }, '/api/requests', OWNER)).body.items[0]).toMatchObject({ id: PRIVATE_ID, private: true });
    expect((await send({ method: 'get' }, '/api/gallery', OWNER)).body.items[0]).toMatchObject({ requestId: PRIVATE_ID, private: true });
    expect((await send({ method: 'get' }, '/api/alerts', OWNER)).body.alerts).toHaveLength(1);
  });

  it('every request-linked route in the routers is covered by the walk above', () => {
    const covered = new Set([
      ...REQUEST_LINKED.map((p) => p.path),
      ...LISTS.map((u) => u.split('?')[0]),
      ...NOT_REQUEST_LINKED,
      ...BRAND_LINKED.map((p) => p.path),
      ...BRAND_LISTS,
    ]);
    const registered = routers.flatMap((r) =>
      (r.stack as { route?: { path: string } }[]).filter((l) => l.route).map((l) => l.route!.path),
    );
    // A new route must be added to REQUEST_LINKED (and hide private requests), to BRAND_LINKED /
    // BRAND_LISTS (and hide private brands) or to NOT_REQUEST_LINKED.
    expect(registered.filter((p) => !covered.has(p))).toEqual([]);
  });

  it('making it public shows it to the team; making it private again hides it again', async () => {
    await seedPrivateRequest();
    const toggle = (v: boolean) => send({ method: 'post', body: { private: v } }, `/api/requests/${PRIVATE_ID}/visibility`, OWNER);
    expect((await toggle(false)).body).toEqual({ ok: true, private: false });
    const detail = await send({ method: 'get' }, `/api/requests/${PRIVATE_ID}`, TEAMMATE);
    expect(detail.status).toBe(200);
    expect(detail.body.title).toBe(PRIVATE_TITLE);
    expect(detail.body).not.toHaveProperty('private');
    expect((await send({ method: 'get' }, '/api/gallery', TEAMMATE)).body.items).toHaveLength(1);
    expect((await send({ method: 'get' }, `/api/requests/${PRIVATE_ID}`, OWNER)).body.private).toBe(false);

    await toggle(true);
    expect((await send({ method: 'get' }, `/api/requests/${PRIVATE_ID}`, TEAMMATE)).status).toBe(404);
    expect((await send({ method: 'get' }, '/api/requests', TEAMMATE)).body.items).toHaveLength(0);
  });
});

describe('gallery after an approved video was edited', () => {
  it("shows only each request's latest approved version; earlier ones stay on the request page", async () => {
    await seedPrivateRequest(); // v1 approved
    const add = (version: number, approved: boolean, label: string) =>
      db.insert(deliverables).values({ requestId: PRIVATE_ID, version, label, path: `jobs/${PRIVATE_ID}/deliverables/v${version}/${label}.mp4`, approved, approvedAt: approved ? new Date() : null });
    await add(2, true, 'Clip 1 v2');
    await add(2, true, 'Clip 2 v2');
    await add(3, false, 'Clip 1 v3'); // an edit under review: not in the gallery yet
    const items = (await send({ method: 'get' }, '/api/gallery', OWNER)).body.items as { version: number; label: string }[];
    expect(items.map((i) => [i.version, i.label]).sort()).toEqual([
      [2, 'Clip 1 v2'],
      [2, 'Clip 2 v2'],
    ]);
    const detail = await send({ method: 'get' }, `/api/requests/${PRIVATE_ID}`, OWNER);
    expect((detail.body.review.deliverables as { version: number }[]).map((d) => d.version)).toEqual([3, 2, 2, 1]);
    expect(detail.body.revision).toBeNull();
    // Editable only once the approval has wrapped up (its session closed).
    expect(detail.body.canRequestChanges).toBe(false);
    await db.update(requests).set({ sessionClosedAt: new Date() }).where(eq(requests.id, PRIVATE_ID));
    expect((await send({ method: 'get' }, `/api/requests/${PRIVATE_ID}`, OWNER)).body.canRequestChanges).toBe(true);
  });
});

describe('who can be private', () => {
  const explainer = { title: 'Forms tour', message: 'Show the new forms', lengthSeconds: 15, aspect: '16:9', brand: 'example', voiceId: DEFAULT_VOICE_ID, script: 'Hi.', scriptMode: 'word_for_word', skipStoryboard: false, uploadIds: [] };

  it("an owner's new request starts private; a teammate's is shared and has no switch", async () => {
    const mine = await send({ method: 'post', body: explainer }, '/api/requests/explainer', OWNER);
    const theirs = await send({ method: 'post', body: explainer }, '/api/requests/explainer', TEAMMATE);
    expect(mine.status).toBe(201);
    expect(theirs.status).toBe(201);
    const row = async (id: string) => (await db.select().from(requests).where(eq(requests.id, id)))[0];
    expect((await row(mine.body.id)).private).toBe(true);
    expect((await row(theirs.body.id)).private).toBe(false);
    expect((await send({ method: 'get' }, `/api/requests/${mine.body.id}`, OWNER)).body.private).toBe(true);
    // No field (so no switch) on a teammate's request, for anyone.
    expect((await send({ method: 'get' }, `/api/requests/${theirs.body.id}`, TEAMMATE)).body).not.toHaveProperty('private');
    expect((await send({ method: 'get' }, `/api/requests/${theirs.body.id}`, OWNER)).body).not.toHaveProperty('private');
    expect((await send({ method: 'get' }, '/api/requests', TEAMMATE)).body.items.map((i: { id: string }) => i.id)).toEqual([theirs.body.id]);
  });

  it("a forged call to make a teammate's request private is refused, by anyone", async () => {
    const theirs = (await send({ method: 'post', body: explainer }, '/api/requests/explainer', TEAMMATE)).body.id;
    const byTeammate = await send({ method: 'post', body: { private: true } }, `/api/requests/${theirs}/visibility`, TEAMMATE);
    const byOwner = await send({ method: 'post', body: { private: true } }, `/api/requests/${theirs}/visibility`, OWNER);
    expect(byTeammate.status).toBe(403);
    expect(byOwner.status).toBe(409);
    expect((await db.select().from(requests).where(eq(requests.id, theirs)))[0].private).toBe(false);
  });

  it("a teammate can't make a shared owner request private either", async () => {
    await seedPrivateRequest();
    await db.update(requests).set({ private: false }).where(eq(requests.id, PRIVATE_ID));
    const res = await send({ method: 'post', body: { private: true } }, `/api/requests/${PRIVATE_ID}/visibility`, TEAMMATE);
    expect(res.status).toBe(403);
    expect((await db.select().from(requests).where(eq(requests.id, PRIVATE_ID)))[0].private).toBe(false);
  });
});

describe('Slack', () => {
  async function privateExplainer() {
    await db.insert(requests).values({
      id: 'slackreq',
      kind: 'explainer',
      title: PRIVATE_TITLE,
      requesterId: owner.id,
      brand: 'example',
      private: true,
      message: 'Show the new forms',
      lengthSeconds: 15,
      aspect: '16:9',
      voiceId: 'v1',
      voiceName: 'Brian',
      script: 'Hi.',
      scriptMode: 'word_for_word',
    });
    return 'slackreq';
  }

  async function until(e: JobEngine, id: string, pred: (r: schema.VideoRequest) => boolean) {
    for (let i = 0; i < 200; i++) {
      await e.tick();
      const [r] = await db.select().from(requests).where(eq(requests.id, id));
      if (pred(r)) return r;
      await new Promise((res) => setTimeout(res, 15));
    }
    throw new Error('timed out');
  }

  it('posts nothing while private, and does not replay old posts once made public', async () => {
    const e = engine();
    const id = await privateExplainer();
    await until(e, id, (r) => r.waitingFor === 'plan_approval');
    expect(posts).toEqual([]);

    await db.update(requests).set({ private: false }).where(eq(requests.id, id));
    await e.act(id, owner, { type: 'approve_plan' });
    await until(e, id, (r) => r.waitingFor === 'final_review');
    expect(posts).toHaveLength(1);
    expect(posts[0]).toContain('version 1 is ready for review');
    expect(posts.some((p) => p.includes('waiting for approval'))).toBe(false);
  });

  it('a per-job alert about a private request never reaches Slack; the banner keeps it with its title', async () => {
    const id = await privateExplainer();
    await db.update(requests).set({ status: 'building' }).where(eq(requests.id, id));
    const eleven: ElevenLabs = { configured: false, voices: async () => ({ voices: [], error: null }), usage: async () => { throw new Error('not used by the runaway check'); } };
    const m = new AlertMonitor({
      db,
      notifier,
      elevenLabs: eleven,
      dataDir,
      publicUrl: 'https://video.example.test',
      diskAlertBytes: 1,
      now: () => new Date(clock),
      log: () => undefined,
      diskFree: async () => 1e15,
    });
    await m.checkRunaway();
    clock += RUNAWAY_MS + 60_000;
    await m.checkRunaway();
    expect(posts).toEqual([]);
    const [alert] = await db.select().from(alerts);
    expect(alert.message).toContain(PRIVATE_TITLE);
    expect(alert.message).toContain('has been working for over 3 hours');
    expect(alert.dismissedAt).toBeNull();
    expect(alert.sentAt).toBeNull();
  });
});

describe('a private brand is invisible to a teammate', () => {
  /** Gives Night's version 1 a sample still on disk, so the sample route has something to hide. */
  async function seedNightSample() {
    const rel = path.join('brands', PRIVATE_BRAND, 'v1');
    await mkdir(path.join(dataDir, rel, 'samples'), { recursive: true });
    await writeFile(path.join(dataDir, rel, 'samples', '01.png'), 'png');
    const [b] = await db.select().from(brands).where(eq(brands.slug, PRIVATE_BRAND));
    await db.update(brandVersions).set({ dir: rel, samples: [{ file: 'samples/01.png', label: 'Cover' }] }).where(eq(brandVersions.brandId, b.id));
    return b;
  }

  it('Night is private and the seeded Example brand is shared', async () => {
    const rows = await db.select({ slug: brands.slug, private: brands.private }).from(brands);
    expect(Object.fromEntries(rows.map((r) => [r.slug, r.private]))).toEqual({ example: false, night: true });
  });

  it('every brand route answers exactly as it does for a brand that does not exist', async () => {
    await seedNightSample();
    for (const p of BRAND_LINKED) {
      const real = await send(p, p.url(PRIVATE_BRAND, 0), TEAMMATE);
      const missing = await send(p, p.url(MISSING_BRAND, 0), TEAMMATE);
      expect(real.status, `${p.method} ${p.url(PRIVATE_BRAND, 0)}`).toBe(404);
      expect({ status: real.status, body: real.body, text: real.text }).toEqual({ status: missing.status, body: missing.body, text: missing.text });
    }
    // Nothing the teammate did touched it.
    const [b] = await db.select().from(brands).where(eq(brands.slug, PRIVATE_BRAND));
    expect(b).toMatchObject({ private: true, official: true, retiredAt: null });
    expect(await db.select().from(requests)).toEqual([]);
  });

  it('the owner gets real answers from the same routes, flagged private', async () => {
    await seedNightSample();
    const detail = await send({ method: 'get' }, `/api/brands/${PRIVATE_BRAND}`, OWNER);
    expect(detail.status).toBe(200);
    expect(detail.body).toMatchObject({ slug: PRIVATE_BRAND, private: true, canSetPrivate: true });
    expect((await send({ method: 'get' }, `/api/brands/${PRIVATE_BRAND}/versions/1/samples/0`, OWNER)).status).toBe(200);
    expect((await send({ method: 'get' }, '/api/brands', OWNER)).body.items.find((b: { slug: string }) => b.slug === PRIVATE_BRAND)).toMatchObject({ private: true });
    expect((await send({ method: 'get' }, '/api/brands/choices', OWNER)).body.items.map((b: { slug: string }) => b.slug)).toContain(PRIVATE_BRAND);
    // A teammate looking at a shared brand never gets the field or the switch.
    const shared = await send({ method: 'get' }, '/api/brands/example', TEAMMATE);
    expect(shared.body).not.toHaveProperty('private');
    expect(shared.body).not.toHaveProperty('canSetPrivate');
  });

  it('brand lists, choices and "start from a video" leave it out for a teammate', async () => {
    // A shared, finished video made with Night would name the brand.
    const jobDir = path.join(dataDir, 'jobs', 'showvid');
    await mkdir(jobDir, { recursive: true });
    await writeFile(path.join(jobDir, 'frame.md'), '# Night look');
    await db.insert(requests).values({ id: 'showvid', kind: 'explainer', title: 'Shared Night video', requesterId: owner.id, brand: PRIVATE_BRAND, status: 'approved', private: false, jobDir });
    for (const url of BRAND_LISTS) {
      const mate = await send({ method: 'get' }, url, TEAMMATE);
      expect(mate.status).toBe(200);
      expect(mate.text, url).not.toMatch(/night/i);
      expect(mate.text, url).not.toContain('"private"');
    }
    expect((await send({ method: 'get' }, '/api/brands/sources', OWNER)).body.items.map((s: { requestId: string }) => s.requestId)).toEqual(['showvid']);

    // Starting a brand from that video fails exactly like an unknown video; the name Night isn't "taken".
    const fromVideo = await send({ method: 'post', body: { name: 'Copy', sourceRequestId: 'showvid' } }, '/api/brands', TEAMMATE);
    const fromMissing = await send({ method: 'post', body: { name: 'Copy', sourceRequestId: MISSING_ID } }, '/api/brands', TEAMMATE);
    expect(fromVideo.status).toBe(400);
    expect(fromVideo.body).toEqual(fromMissing.body);
    const sameName = await send({ method: 'post', body: { name: 'Night', artDirection: 'Neon.' } }, '/api/brands', TEAMMATE);
    expect(sameName.status, sameName.text).toBe(201);
    expect(sameName.body.slug).not.toBe(PRIVATE_BRAND);
  });

  it('a teammate submitting a video with it gets the unknown-brand error on all three forms', async () => {
    const forms: [string, object][] = [
      ['/api/requests/explainer', { title: 'T', message: 'M', lengthSeconds: 15, aspect: '16:9', voiceId: DEFAULT_VOICE_ID, script: 'Hi.', scriptMode: 'word_for_word', uploadIds: [] }],
      ['/api/requests/shorts', { title: 'T', framing: 'speaker', uploadIds: [] }],
      ['/api/requests/narrated-slides', { title: 'T', look: 'exact', voiceId: DEFAULT_VOICE_ID, aspect: '16:9', talkTrack: ['Hi'], uploadIds: [] }],
    ];
    for (const [url, body] of forms) {
      const real = await send({ method: 'post', body: { ...body, brand: PRIVATE_BRAND } }, url, TEAMMATE);
      const missing = await send({ method: 'post', body: { ...body, brand: MISSING_BRAND } }, url, TEAMMATE);
      expect(real.status, url).toBe(400);
      expect(real.body.fields.brand, url).toMatch(/isn't available/);
      expect(real.body.fields.brand).toBe(missing.body.fields.brand);
    }
    // The owner can use it.
    const mine = await send({ method: 'post', body: { ...forms[0][1], brand: PRIVATE_BRAND } }, '/api/requests/explainer', OWNER);
    expect(mine.status, mine.text).toBe(201);
    expect((await db.select().from(requests).where(eq(requests.id, mine.body.id)))[0].brandVersionId).not.toBeNull();
  });

  it("its brand jobs are private requests: hidden from a teammate, and they follow the brand's switch", async () => {
    const edit = await send({ method: 'post', body: { changes: 'Brighter pink' } }, `/api/brands/${PRIVATE_BRAND}/edit`, OWNER);
    expect(edit.status, edit.text).toBe(201);
    const jobId = edit.body.requestId as string;
    expect((await db.select().from(requests).where(eq(requests.id, jobId)))[0].private).toBe(true);
    for (const p of REQUEST_LINKED.filter((x) => x.n === null && x.path.startsWith('/api/requests/:id'))) {
      const real = await send(p, p.url(jobId, 0), TEAMMATE);
      const missing = await send(p, p.url(MISSING_ID, 0), TEAMMATE);
      expect({ status: real.status, body: real.body }, p.url(jobId, 0)).toEqual({ status: missing.status, body: missing.body });
    }
    // The owner sees the job but gets no request-level switch: the brand's switch decides.
    const ownerView = await send({ method: 'get' }, `/api/requests/${jobId}`, OWNER);
    expect(ownerView.status).toBe(200);
    expect(ownerView.body).not.toHaveProperty('private');
    expect((await send({ method: 'post', body: { private: false } }, `/api/requests/${jobId}/visibility`, OWNER)).status).toBe(409);

    const toggle = (v: boolean) => send({ method: 'post', body: { private: v } }, `/api/brands/${PRIVATE_BRAND}/visibility`, OWNER);
    expect((await toggle(false)).body).toEqual({ ok: true, private: false });
    expect((await send({ method: 'get' }, `/api/brands/${PRIVATE_BRAND}`, TEAMMATE)).status).toBe(200);
    expect((await send({ method: 'get' }, `/api/requests/${jobId}`, TEAMMATE)).status).toBe(200);
    expect((await send({ method: 'get' }, '/api/brands/choices', TEAMMATE)).body.items.map((b: { slug: string }) => b.slug)).toContain(PRIVATE_BRAND);
    await toggle(true);
    expect((await send({ method: 'get' }, `/api/brands/${PRIVATE_BRAND}`, TEAMMATE)).status).toBe(404);
    expect((await send({ method: 'get' }, `/api/requests/${jobId}`, TEAMMATE)).status).toBe(404);
  });

  it('only owners can switch it, and only on a brand no teammate made', async () => {
    expect((await send({ method: 'post', body: { private: true } }, '/api/brands/example/visibility', TEAMMATE)).status).toBe(403);
    expect((await send({ method: 'post', body: { private: 'yes' } }, '/api/brands/example/visibility', OWNER)).status).toBe(400);
    const theirs = await send({ method: 'post', body: { name: 'Webinar Week', artDirection: 'Purple.' } }, '/api/brands', TEAMMATE);
    const refused = await send({ method: 'post', body: { private: true } }, `/api/brands/${theirs.body.slug}/visibility`, OWNER);
    expect(refused.status).toBe(409);
    expect((await send({ method: 'get' }, `/api/brands/${theirs.body.slug}`, OWNER)).body).toMatchObject({ private: false, canSetPrivate: false });
    const [row] = await db.select().from(brands).where(eq(brands.slug, theirs.body.slug));
    expect(row.private).toBe(false);
    // Example (no teammate made it) can be private, and back.
    expect((await send({ method: 'post', body: { private: true } }, '/api/brands/example/visibility', OWNER)).body).toEqual({ ok: true, private: true });
    expect((await send({ method: 'get' }, '/api/brands/example', TEAMMATE)).status).toBe(404);
    await send({ method: 'post', body: { private: false } }, '/api/brands/example/visibility', OWNER);
    // A brand an owner makes starts shared.
    const mine = await send({ method: 'post', body: { name: 'Alex Talks', artDirection: 'Calm.' } }, '/api/brands', OWNER);
    expect((await db.select().from(requests).where(eq(requests.id, mine.body.requestId)))[0].private).toBe(false);
  });

  it("a private brand's job posts nothing to Slack", async () => {
    const e = engine();
    const edit = await send({ method: 'post', body: { changes: 'Brighter pink' } }, `/api/brands/${PRIVATE_BRAND}/edit`, OWNER);
    const id = edit.body.requestId as string;
    for (let i = 0; i < 200; i++) {
      await e.tick();
      const [r] = await db.select().from(requests).where(eq(requests.id, id));
      if (r.waitingFor === 'final_review') break;
      await new Promise((res) => setTimeout(res, 15));
    }
    expect((await db.select().from(requests).where(eq(requests.id, id)))[0].waitingFor).toBe('final_review');
    expect(posts).toEqual([]);
  });
});
