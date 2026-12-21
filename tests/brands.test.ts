// Saved, versioned brands: the seed migration, who may do what, brand jobs (samples → approve → a new
// version goes live; changes → no new version), version pinning on videos, and brand files copied into
// job folders. Real routers against in-memory Postgres (PGlite, no network) and the fake Mission Control.
import { existsSync, mkdtempSync, readFileSync } from 'node:fs';
import { copyFile, mkdir, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { PGlite } from '@electric-sql/pglite';
import { eq } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/pglite';
import { migrate } from 'drizzle-orm/pglite/migrator';
import express from 'express';
import request from 'supertest';
import { beforeEach, describe, expect, it } from 'vitest';
import { DEFAULT_VOICE_ID } from '../shared/constants';
import * as schema from '../shared/schema';
import { brands, brandVersions, deliverables, requests, users } from '../shared/schema';
import { onError } from '../server/app';
import type { AuthedUser } from '../server/auth';
import { loadConfig, type Config, type JobsConfig } from '../server/config';
import type { Db } from '../server/db';
import { JobEngine } from '../server/jobs/engine';
import { createFakeMcClient } from '../server/jobs/fake-mc';
import { toAuthedUser } from '../server/repo';
import { brandsRouter } from '../server/routes/brands';
import { extrasRouter } from '../server/routes/extras';
import { requestsRouter } from '../server/routes/requests';
import { jobsRouter } from '../server/routes/review';
import { createUploads, type Uploads } from '../server/uploads';
import { seedNightBrand } from './helpers/night-brand';

const ROOT = path.join(import.meta.dirname, '..');
const OWNER = 'alex@example.com';
const MATE = 'jordan@example.com';
const OTHER = 'casey@example.com';

let db: Db;
let dataDir: string;
let config: Config;
let app: express.Express;
let e: JobEngine;
let uploads: Uploads;
let people: Record<string, AuthedUser>;

function jobsConfig(): JobsConfig {
  return { mcEndpoint: null, mcToken: '', mcRunnerProjectId: '', mcFake: true, maxConcurrentJobs: 3, pollMs: 50, stallMs: 45 * 60_000, enabled: true };
}

beforeEach(async () => {
  const pg = new PGlite();
  db = drizzle(pg, { schema }) as unknown as Db;
  await migrate(drizzle(pg), { migrationsFolder: path.join(ROOT, 'drizzle') });
  await seedNightBrand(db);
  dataDir = mkdtempSync(path.join(os.tmpdir(), 'vs-brands-'));
  config = loadConfig({ DATABASE_URL: 'postgres://x/y', NODE_ENV: 'test', OWNER_EMAILS: OWNER, VIDEO_STUDIO_DATA_DIR: dataDir });
  people = {};
  for (const [email, name] of [[OWNER, 'Alex'], [MATE, 'Jordan'], [OTHER, 'Casey']]) {
    const [u] = await db.insert(users).values({ email, name }).returning();
    people[email] = toAuthedUser(u);
  }
  uploads = createUploads(dataDir);
  e = new JobEngine({ db, dataDir, jobs: jobsConfig(), mc: createFakeMcClient({ stepMs: 5 }), log: () => undefined });
  app = express();
  app.use(express.json());
  app.use((req, res, next) => {
    res.locals.user = people[(req.headers['x-test-user'] as string) ?? MATE];
    next();
  });
  app.use(requestsRouter(db, uploads, dataDir, config.ownerEmails));
  app.use(jobsRouter(db, e, dataDir, config.ownerEmails));
  app.use(brandsRouter(db, uploads, dataDir, config.ownerEmails));
  app.use(extrasRouter({ db, uploads, config, elevenLabs: null }));
  app.use(onError);
});

const as = (who: string) => ({
  get: (url: string) => request(app).get(url).set('x-test-user', who),
  post: (url: string, body: object = {}) => request(app).post(url).set('x-test-user', who).send(body),
});

const get = async (id: string) => (await db.select().from(requests).where(eq(requests.id, id)))[0];
async function until(id: string, pred: (r: schema.VideoRequest) => boolean, what: string) {
  for (let i = 0; i < 300; i++) {
    await e.tick();
    const r = await get(id);
    if (pred(r)) return r;
    await new Promise((res) => setTimeout(res, 10));
  }
  const r = await get(id);
  throw new Error(`timed out waiting for ${what}; status=${r.status} waiting=${r.waitingFor} error=${r.error}`);
}

const explainer = { title: 'Forms tour', message: 'Show the new forms', lengthSeconds: 15, aspect: '16:9', voiceId: DEFAULT_VOICE_ID, script: 'Hi.', scriptMode: 'word_for_word', skipStoryboard: true, uploadIds: [] };

/** Runs a brand job to its samples, approves them, and returns the brand's detail. */
async function approveBrandJob(requestId: string, who = MATE) {
  await until(requestId, (r) => r.waitingFor === 'final_review', 'samples');
  const res = await as(who).post(`/api/requests/${requestId}/actions`, { type: 'approve_final' });
  expect(res.status, res.text).toBe(200);
}

describe('seed migration', () => {
  it('seeds the Example brand as official version 1, word for word from runner/brands/example', async () => {
    const rows = await db.select({ b: brands, v: brandVersions }).from(brands).innerJoin(brandVersions, eq(brandVersions.brandId, brands.id));
    const by = Object.fromEntries(rows.map((r) => [r.b.slug, r]));
    // "night" is the tests' own private brand (tests/helpers/night-brand.ts), not part of the seed.
    expect(Object.keys(by).sort()).toEqual(['example', 'night']);
    expect(by.example.b.official).toBe(true);
    expect(by.example.b.private).toBe(false);
    expect(by.example.v.version).toBe(1);
    expect(by.example.v.frameMd).toBe(readFileSync(path.join(ROOT, 'runner', 'brands', 'example', 'frame.md'), 'utf8'));
    expect(by.example.v.captions).toEqual(JSON.parse(readFileSync(path.join(ROOT, 'runner', 'brands', 'example', 'captions.json'), 'utf8')));
    expect(by.night.v.captions).toBeNull();
  });

  it('offers Example for everything and Night (private, owners only) for everything but shorts (no captions style)', async () => {
    const res = await as(OWNER).get('/api/brands/choices');
    expect(res.body.items).toEqual([
      { slug: 'example', name: 'Example', official: true, kinds: ['explainer', 'narrated_slides', 'shorts'] },
      { slug: 'night', name: 'Night', official: true, kinds: ['explainer', 'narrated_slides'], private: true },
    ]);
    expect((await as(MATE).get('/api/brands/choices')).body.items.map((b: { slug: string }) => b.slug)).toEqual(['example']);
  });
});

describe('permissions', () => {
  it('anyone can create a brand; it queues a shared brand job and stays out of the Videos list', async () => {
    const res = await as(OWNER).post('/api/brands', { name: 'Example Events', websiteUrl: 'https://example.com', artDirection: 'Warm and bold.' });
    expect(res.status, res.text).toBe(201);
    expect(res.body.slug).toBe('example-events');
    const r = await get(res.body.requestId);
    // Even an owner's brand job is shared: brands are everyone's.
    expect(r).toMatchObject({ kind: 'brand', status: 'queued', private: false, brand: 'example-events', captureUrl: 'https://example.com' });
    expect((await as(OWNER).get('/api/requests')).body.items).toEqual([]);
    // Not pickable until it has a version.
    expect((await as(MATE).get('/api/brands/choices')).body.items.map((b: { slug: string }) => b.slug)).not.toContain('example-events');
    const list = (await as(MATE).get('/api/brands')).body.items;
    expect(list.find((b: { slug: string }) => b.slug === 'example-events')).toMatchObject({ currentVersion: null, job: { requestId: res.body.requestId, status: 'queued' }, canEdit: false });
  });

  it('needs something to work from, and refuses a duplicate name', async () => {
    const empty = await as(MATE).post('/api/brands', { name: 'Blank' });
    expect(empty.status).toBe(400);
    expect(empty.body.fields.source).toMatch(/something to work from/);
    const dup = await as(MATE).post('/api/brands', { name: 'example', artDirection: 'x' });
    expect(dup.status).toBe(400);
    expect(dup.body.fields.name).toMatch(/already exists/);
  });

  it("a teammate can't edit, retire or make official an official brand; an owner can", async () => {
    expect((await as(MATE).post('/api/brands/example/edit', { changes: 'Use cobalt' })).status).toBe(403);
    expect((await as(MATE).post('/api/brands/example/retire', { retired: true })).status).toBe(403);
    expect((await as(MATE).post('/api/brands/example/official', { official: false })).status).toBe(403);
    expect((await as(MATE).get('/api/brands/example')).body).toMatchObject({ canEdit: false, canSetOfficial: false });

    expect((await as(OWNER).get('/api/brands/example')).body).toMatchObject({ canEdit: true, canSetOfficial: true });
    const edit = await as(OWNER).post('/api/brands/example/edit', { changes: 'Use cobalt #1e2bfa everywhere' });
    expect(edit.status, edit.text).toBe(201);
    expect(await get(edit.body.requestId)).toMatchObject({ kind: 'brand', message: 'Use cobalt #1e2bfa everywhere', title: 'Brand edit: Example' });
    // One job per brand at a time.
    expect((await as(OWNER).post('/api/brands/example/edit', { changes: 'Again' })).status).toBe(409);
    expect((await as(OWNER).post('/api/brands/night/retire', { retired: true })).status).toBe(200);
    expect((await as(OWNER).post('/api/brands/night/official', { official: false })).status).toBe(200);
  });

  it('a creator can edit and retire their own unofficial brand; another teammate cannot; once official only owners can', async () => {
    const { body } = await as(MATE).post('/api/brands', { name: 'Webinar Week', artDirection: 'Purple, playful.' });
    await approveBrandJob(body.requestId);
    expect((await as(MATE).get('/api/brands/webinar-week')).body).toMatchObject({ canEdit: true, currentVersion: 1 });
    expect((await as(OTHER).get('/api/brands/webinar-week')).body.canEdit).toBe(false);
    expect((await as(OTHER).post('/api/brands/webinar-week/edit', { changes: 'x' })).status).toBe(403);
    expect((await as(OTHER).post('/api/brands/webinar-week/retire', { retired: true })).status).toBe(403);
    // Someone else can't approve the creator's brand job either.
    const edit = await as(MATE).post('/api/brands/webinar-week/edit', { changes: 'Brighter purple' });
    expect(edit.status).toBe(201);
    await until(edit.body.requestId, (r) => r.waitingFor === 'final_review', 'samples');
    expect((await as(OTHER).post(`/api/requests/${edit.body.requestId}/actions`, { type: 'approve_final' })).status).toBe(403);
    expect((await as(OTHER).post(`/api/requests/${edit.body.requestId}/actions`, { type: 'cancel' })).status).toBe(403);
    expect((await as(MATE).post(`/api/requests/${edit.body.requestId}/actions`, { type: 'cancel' })).status).toBe(200);

    expect((await as(OWNER).post('/api/brands/webinar-week/official', { official: true })).status).toBe(200);
    expect((await as(MATE).post('/api/brands/webinar-week/edit', { changes: 'x' })).status).toBe(403);
    expect((await as(MATE).post('/api/brands/webinar-week/retire', { retired: true })).status).toBe(403);

    expect((await as(OWNER).post('/api/brands/webinar-week/official', { official: false })).status).toBe(200);
    expect((await as(MATE).post('/api/brands/webinar-week/retire', { retired: true })).status).toBe(200);
    expect((await as(MATE).get('/api/brands/choices')).body.items.map((b: { slug: string }) => b.slug)).not.toContain('webinar-week');
  });
});

describe('brand jobs', () => {
  it('samples → changes (no new version) → approve: a new version goes live with its samples and files', async () => {
    const { body } = await as(MATE).post('/api/brands', { name: 'Webinar Week', artDirection: 'Purple, playful.' });
    const id = body.requestId;
    const r1 = await until(id, (r) => r.waitingFor === 'final_review', 'round 1 samples');
    expect(r1.status).toBe('ready_for_review');
    const brief = readFileSync(path.join(r1.jobDir!, 'BRIEF.md'), 'utf8');
    expect(brief).toContain('workflow: brand');
    expect(brief).toContain('mode: new');
    expect(readFileSync(path.join(r1.jobDir!, 'art_direction.md'), 'utf8')).toContain('Purple, playful.');
    const detail = (await as(MATE).get(`/api/requests/${id}`)).body;
    expect(detail.review.deliverables.map((d: { label: string }) => d.label)).toEqual(['Cover', 'Data', 'Quote', 'Cta']);
    const img = await as(MATE).get(detail.review.deliverables[0].url);
    expect(img.status).toBe(200);
    expect(img.headers['content-type']).toBe('image/png');

    expect((await as(MATE).post(`/api/requests/${id}/actions`, { type: 'change_final' })).status).toBe(400);
    expect((await as(MATE).post(`/api/requests/${id}/actions`, { type: 'change_final', comment: 'Bigger logo' })).status).toBe(200);
    await until(id, (r) => r.waitingFor === 'final_review' && (r.lastStatusJson as { status: { version: number } }).status.version === 2, 'round 2 samples');
    expect(await db.select().from(brandVersions).innerJoin(brands, eq(brands.id, brandVersions.brandId)).where(eq(brands.slug, 'webinar-week'))).toEqual([]);

    expect((await as(MATE).post(`/api/requests/${id}/actions`, { type: 'approve_final' })).status).toBe(200);
    const b = (await as(MATE).get('/api/brands/webinar-week')).body;
    expect(b.currentVersion).toBe(1);
    expect(b.versions[0]).toMatchObject({ version: 1, requestId: id, captions: { font: 'Inter-800.woff2', highlight: '#1A7CFF' }, sourceNotes: 'Fake samples, round 2.' });
    expect(b.versions[0].frameMd).toContain('round 2');
    expect(b.versions[0].samples).toHaveLength(4);
    expect((await as(MATE).get(b.versions[0].samples[2].url)).status).toBe(200);
    expect(existsSync(path.join(dataDir, 'brands', 'webinar-week', 'v1', 'samples', '01.png'))).toBe(true);
    expect(b.kinds).toEqual(['explainer', 'narrated_slides', 'shorts']);
    // The session is told and the job finishes like any other.
    expect((await get(id)).status).toBe('approved');
    await until(id, (r) => r.sessionClosedAt !== null, 'session closed');
  });

  it('an edit starts from the current version and its approval makes version 2', async () => {
    const edit = await as(OWNER).post('/api/brands/example/edit', { changes: 'Cream canvas, cobalt #1e2bfa' });
    const r = await until(edit.body.requestId, (x) => x.waitingFor === 'final_review', 'samples');
    // brand/ was seeded with v1 before the (fake) session rewrote frame.md.
    expect(readFileSync(path.join(r.jobDir!, 'BRIEF.md'), 'utf8')).toMatch(/mode: edit\nbase_version: 1/);
    expect(readFileSync(path.join(r.jobDir!, 'BRIEF.md'), 'utf8')).toContain('Cream canvas, cobalt #1e2bfa');
    await as(OWNER).post(`/api/requests/${edit.body.requestId}/actions`, { type: 'approve_final' });
    const b = (await as(OWNER).get('/api/brands/example')).body;
    expect(b.versions.map((v: { version: number }) => v.version)).toEqual([2, 1]);
  });

  it("refuses to publish when the session left no frame.md, and the step can still get changes", async () => {
    const { body } = await as(MATE).post('/api/brands', { name: 'Broken', artDirection: 'x' });
    const r = await until(body.requestId, (x) => x.waitingFor === 'final_review', 'samples');
    await writeFile(path.join(r.jobDir!, 'brand', 'frame.md'), '');
    const res = await as(MATE).post(`/api/requests/${body.requestId}/actions`, { type: 'approve_final' });
    expect(res.status).toBe(409);
    expect(res.body.message).toMatch(/frame.md is missing/);
    expect((await get(body.requestId)).waitingFor).toBe('final_review');
    expect((await as(MATE).post(`/api/requests/${body.requestId}/actions`, { type: 'change_final', comment: 'Try again' })).status).toBe(200);
  });

  it('"start from a finished video" copies that video\'s frame.md; a private one looks missing to a teammate', async () => {
    const jobDir = path.join(dataDir, 'jobs', 'donevid1');
    await mkdir(jobDir, { recursive: true });
    await writeFile(path.join(jobDir, 'frame.md'), '# Look of the launch video\n');
    const base = { kind: 'explainer' as const, requesterId: people[OWNER].id, brand: 'example', status: 'approved' as const, jobDir };
    await db.insert(requests).values([
      { ...base, id: 'donevid1', title: 'Launch video' },
      { ...base, id: 'privvid1', title: 'Secret video', private: true },
    ]);
    expect((await as(MATE).get('/api/brands/sources')).body.items.map((s: { requestId: string }) => s.requestId)).toEqual(['donevid1']);
    const hidden = await as(MATE).post('/api/brands', { name: 'From secret', sourceRequestId: 'privvid1' });
    const missing = await as(MATE).post('/api/brands', { name: 'From secret', sourceRequestId: 'nosuchreq' });
    expect(hidden.status).toBe(400);
    expect(hidden.body).toEqual(missing.body);

    const { body } = await as(MATE).post('/api/brands', { name: 'Launch look', sourceRequestId: 'donevid1' });
    await e.startQueued();
    const r = await get(body.requestId);
    expect(readFileSync(path.join(r.jobDir!, 'BRIEF.md'), 'utf8')).toContain('copied from the finished video "Launch video"');
    // The fake session rewrites frame.md later; the copy happened at setup.
    expect(await get(body.requestId)).toMatchObject({ sourceRequestId: 'donevid1' });
  });

  it('uploaded logos and fonts land in the job folder sources/', async () => {
    const src = path.join(dataDir, 'logo-src.png');
    await copyFile(path.join(ROOT, 'e2e', 'fixtures', 'screenshot-1.png'), src);
    const uploadId = await uploads.stageFile({ srcPath: src, filename: 'logo.png', purpose: 'brand_asset', owner: MATE });
    const { body, status } = await as(MATE).post('/api/brands', { name: 'With logo', uploadIds: [uploadId] });
    expect(status).toBe(201);
    await e.startQueued();
    const r = await get(body.requestId);
    expect(existsSync(path.join(r.jobDir!, 'sources', path.basename((await db.select().from(schema.assets).where(eq(schema.assets.requestId, r.id)))[0].path)))).toBe(true);
    expect(readFileSync(path.join(r.jobDir!, 'BRIEF.md'), 'utf8')).toMatch(/- sources\/.*logo\.png/);
  });
});

describe('videos and brands', () => {
  it('a request keeps the version it was submitted with after a new version is approved', async () => {
    const vid = await as(MATE).post('/api/requests/explainer', { ...explainer, brand: 'example' });
    expect(vid.status, vid.text).toBe(201);
    const pinned = await get(vid.body.id);
    const [v1] = await db.select().from(brandVersions).where(eq(brandVersions.id, pinned.brandVersionId!));
    expect(v1.version).toBe(1);

    // A new version goes live while the video is still queued (a full slot keeps it waiting).
    await db.update(requests).set({ status: 'cancelled' }).where(eq(requests.id, vid.body.id));
    const edit = await as(OWNER).post('/api/brands/example/edit', { changes: 'New look' });
    await approveBrandJob(edit.body.requestId, OWNER);
    await db.update(requests).set({ status: 'queued' }).where(eq(requests.id, vid.body.id));

    await e.startQueued();
    const r = await get(vid.body.id);
    expect(r.brandVersionId).toBe(v1.id);
    expect(readFileSync(path.join(r.jobDir!, 'brand', 'frame.md'), 'utf8')).toBe(v1.frameMd);
    expect(readFileSync(path.join(r.jobDir!, 'BRIEF.md'), 'utf8')).toMatch(/brand: example\nbrand_dir: brand\nbrand_version: 1\n/);

    // A request made now pins version 2.
    const later = await as(MATE).post('/api/requests/explainer', { ...explainer, brand: 'example' });
    const [v] = await db.select().from(brandVersions).where(eq(brandVersions.id, (await get(later.body.id)).brandVersionId!));
    expect(v.version).toBe(2);
  });

  it("job start copies the pinned version's frame, captions style, logos and fonts into JOB_DIR/brand/", async () => {
    const [b] = await db.insert(brands).values({ slug: 'acme', name: 'Acme', createdBy: people[MATE].id }).returning();
    const dir = path.join('brands', 'acme', 'v1');
    await mkdir(path.join(dataDir, dir, 'logos'), { recursive: true });
    await mkdir(path.join(dataDir, dir, 'fonts'), { recursive: true });
    await writeFile(path.join(dataDir, dir, 'logos', 'acme.svg'), '<svg/>');
    await writeFile(path.join(dataDir, dir, 'fonts', 'Acme-Bold.woff2'), 'font');
    await db.insert(brandVersions).values({ brandId: b.id, version: 1, frameMd: '# Acme frame\n', captions: { font: 'Acme-Bold.woff2', text: '#FFFFFF', highlight: '#FF5500' }, dir });

    const shorts = await as(MATE).post('/api/requests/explainer', { ...explainer, brand: 'acme' });
    expect(shorts.status, shorts.text).toBe(201);
    await e.startQueued();
    const r = await get(shorts.body.id);
    const brandDir = path.join(r.jobDir!, 'brand');
    expect(readFileSync(path.join(brandDir, 'frame.md'), 'utf8')).toBe('# Acme frame\n');
    expect(JSON.parse(readFileSync(path.join(brandDir, 'captions.json'), 'utf8'))).toEqual({ font: 'Acme-Bold.woff2', text: '#FFFFFF', highlight: '#FF5500' });
    expect(readFileSync(path.join(brandDir, 'logos', 'acme.svg'), 'utf8')).toBe('<svg/>');
    expect(existsSync(path.join(brandDir, 'fonts', 'Acme-Bold.woff2'))).toBe(true);
  });

  it('"Use my art direction" pins nothing and gets no brand folder', async () => {
    const res = await as(MATE).post('/api/requests/explainer', { ...explainer, brand: 'custom', artDirection: 'Black and gold.' });
    expect(res.status, res.text).toBe(201);
    expect(await get(res.body.id)).toMatchObject({ brandId: null, brandVersionId: null });
    await e.startQueued();
    expect(existsSync(path.join((await get(res.body.id)).jobDir!, 'brand'))).toBe(false);
  });

  it('refuses a retired or unknown brand, and shorts with a brand that has no captions style', async () => {
    // Night is private (owners only), so the owner is the one who could otherwise use it.
    await as(OWNER).post('/api/brands/night/retire', { retired: true });
    const retired = await as(OWNER).post('/api/requests/explainer', { ...explainer, brand: 'night' });
    expect(retired.status).toBe(400);
    expect(retired.body.fields.brand).toMatch(/isn't available/);
    expect((await as(MATE).post('/api/requests/explainer', { ...explainer, brand: 'nope' })).body.fields.brand).toMatch(/isn't available/);
    await as(OWNER).post('/api/brands/night/retire', { retired: false });
    const shorts = await as(OWNER).post('/api/requests/shorts', { title: 'Clips', brand: 'night', framing: 'speaker', uploadIds: [] });
    expect(shorts.body.fields.brand).toMatch(/no captions style/);
  });

  it('a delivered brand job never reaches the gallery', async () => {
    const { body } = await as(MATE).post('/api/brands', { name: 'Gallery test', artDirection: 'x' });
    await approveBrandJob(body.requestId);
    const shots = await db.select().from(deliverables).where(eq(deliverables.requestId, body.requestId));
    expect(shots.length).toBe(4);
    expect(shots.every((d) => d.approved)).toBe(true);
    expect((await as(MATE).get('/api/gallery')).body.items).toEqual([]);
  });
});
