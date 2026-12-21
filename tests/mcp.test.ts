// The MCP server, end to end: the official MCP SDK client talks Streamable HTTP to the real app
// (createApp) on a local port, signed in with Cloudflare Access tokens made with a local RSA key. The
// database is in-memory Postgres (PGlite), jobs run on the fake Mission Control, and file downloads
// go to a stand-in web: nothing leaves this machine and no live database is touched.
import { generateKeyPairSync, sign } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import type { IncomingMessage, Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { Readable } from 'node:stream';
import { PGlite } from '@electric-sql/pglite';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { eq } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/pglite';
import { migrate } from 'drizzle-orm/pglite/migrator';
import type pg from 'pg';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import * as schema from '../shared/schema';
import { assets, brands, brandVersions, events, requests, users } from '../shared/schema';
import { createAccessVerifier } from '../server/access';
import { createApp } from '../server/app';
import { loadConfig, type Config } from '../server/config';
import type { Db } from '../server/db';
import { JobEngine } from '../server/jobs/engine';
import { createFakeMcClient } from '../server/jobs/fake-mc';
import type { FetchDeps } from '../server/fetch-url';
import { FileIntake } from '../server/mcp/intake';
import type { ElevenLabs } from '../server/elevenlabs';
import { NO_VOICE, NOT_FOUND } from '../server/mcp/server';
import { createUploads } from '../server/uploads';
import { seedNightBrand } from './helpers/night-brand';

const ROOT = path.join(import.meta.dirname, '..');
const FIXTURES = path.join(ROOT, 'e2e', 'fixtures');
const TEAM = 'example.cloudflareaccess.com';
const AUD = 'aud-video-studio';
const ISS = `https://${TEAM}`;
const OWNER = 'alex@example.com';
const TEAMMATE = 'jordan@example.com';
const OWNER_CLIENT = 'aaa111.access';
const TEAM_CLIENT = 'bbb222.access';
const PUBLIC_URL = 'https://video.example.test';
const HOUSE_VOICE = 'nPczCjzI2devNBz1zQrb';
const SARAH = 'EXAVITQu4vr4xnSDxMaL';
const GEORGE = 'JBFqnCBsd6RMkjVDRZzb';

/** A stand-in ElevenLabs account (no network, no credits). `voicesFail` makes the list fail to load. */
let voicesFail = false;
const fakeElevenLabs: ElevenLabs = {
  configured: true,
  voices: async () =>
    voicesFail
      ? { voices: [{ id: HOUSE_VOICE, name: 'Brian', category: 'professional', previewUrl: null }], error: "Couldn't load the voice list." }
      : {
          voices: [
            { id: HOUSE_VOICE, name: 'Brian', category: 'professional', previewUrl: 'https://cdn.example.com/alex.mp3' },
            { id: GEORGE, name: 'George - Warm, Captivating Storyteller', category: 'premade', previewUrl: 'https://cdn.example.com/george.mp3' },
            { id: SARAH, name: 'Sarah - Mature, Reassuring, Confident', category: 'premade', previewUrl: 'https://cdn.example.com/sarah.mp3' },
          ],
          error: null,
        },
  usage: async () => ({ count: 0, limit: 100_000, resetUnix: null, tier: 'creator' }),
};

const key = generateKeyPairSync('rsa', { modulusLength: 2048 });
function jwt(payload: Record<string, unknown>) {
  const b64 = (o: unknown) => Buffer.from(JSON.stringify(o)).toString('base64url');
  const t = Math.floor(Date.now() / 1000);
  const head = b64({ alg: 'RS256', kid: 'k1', typ: 'JWT' });
  const body = b64({ aud: [AUD], iss: ISS, iat: t, nbf: t - 5, exp: t + 3600, type: 'app', ...payload });
  return `${head}.${body}.${sign('RSA-SHA256', Buffer.from(`${head}.${body}`), key.privateKey).toString('base64url')}`;
}
const serviceToken = (clientId: string) => jwt({ common_name: clientId, sub: '' });
const personToken = (email: string) => jwt({ email, sub: `user-${email}` });

let db: Db;
let dataDir: string;
let config: Config;
let engine: JobEngine;
let server: Server;
let base: string;
let clients: Client[];
let downloads: string[];
/** A stand-in web for the URL tests: two public file links and one that redirects inside. */
const fetchDeps: FetchDeps = {
  resolve: async (host) => {
    if (host === 'files.example.com') return [{ address: '93.184.216.34', family: 4 }];
    if (host === 'internal.example.com') return [{ address: '10.0.0.7', family: 4 }];
    throw new Error('ENOTFOUND');
  },
  open: async (url) => {
    downloads.push(url.toString());
    const routes: Record<string, { status: number; headers: Record<string, string>; body: Buffer }> = {
      'https://files.example.com/webinar.mp4': { status: 200, headers: { 'content-type': 'video/mp4' }, body: readFileSync(path.join(FIXTURES, 'sample-webinar.mp4')) },
      'https://files.example.com/sneaky': { status: 302, headers: { location: 'https://internal.example.com/admin' }, body: Buffer.alloc(0) },
      'https://files.example.com/page.mp4': { status: 200, headers: { 'content-type': 'text/html' }, body: Buffer.from('<html>login</html>') },
      'https://files.example.com/shot.png': { status: 200, headers: { 'content-type': 'image/png' }, body: readFileSync(path.join(FIXTURES, 'screenshot-2.png')) },
      'https://files.example.com/logo.svg': { status: 200, headers: { 'content-type': 'image/svg+xml' }, body: Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"/>') },
    };
    const r = routes[url.toString()] ?? { status: 404, headers: {}, body: Buffer.from('no') };
    return Object.assign(Readable.from(r.body.length ? [r.body] : []), { statusCode: r.status, headers: r.headers }) as unknown as IncomingMessage;
  },
};

beforeEach(async () => {
  const pglite = new PGlite();
  db = drizzle(pglite, { schema }) as unknown as Db;
  await migrate(drizzle(pglite), { migrationsFolder: path.join(ROOT, 'drizzle') });
  await seedNightBrand(db);
  dataDir = mkdtempSync(path.join(os.tmpdir(), 'vs-mcp-'));
  downloads = [];
  clients = [];
  voicesFail = false;
  config = loadConfig({
    DATABASE_URL: 'postgres://x/y',
    NODE_ENV: 'test',
    CF_ACCESS_TEAM_DOMAIN: TEAM,
    CF_ACCESS_AUD: AUD,
    SERVICE_TOKENS: `${OWNER_CLIENT}|${OWNER}|Alex's agent;${TEAM_CLIENT}|${TEAMMATE}|Zapier`,
    OWNER_EMAILS: OWNER,
    PUBLIC_URL,
    VIDEO_STUDIO_DATA_DIR: dataDir,
  });
  const fetchImpl = (async () =>
    new Response(JSON.stringify({ keys: [{ ...key.publicKey.export({ format: 'jwk' }), kid: 'k1', alg: 'RS256' }] }), { status: 200 })) as unknown as typeof fetch;
  const uploads = createUploads(dataDir);
  const mc = createFakeMcClient({ stepMs: 5 });
  engine = new JobEngine({
    db,
    dataDir,
    jobs: { ...config.jobs, mcFake: true, pollMs: 50 },
    mc,
    publicUrl: PUBLIC_URL,
    log: () => undefined,
  });
  const app = createApp({
    config,
    db,
    pool: null as unknown as pg.Pool,
    uploads,
    engine,
    accessVerifier: createAccessVerifier(config.access!, { fetchImpl }),
    elevenLabs: fakeElevenLabs,
    intake: new FileIntake({ uploads, dataDir, tools: config.tools, fetch: fetchDeps }),
  });
  server = await new Promise<Server>((resolve) => {
    const s = app.listen(0, '127.0.0.1', () => resolve(s));
  });
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

afterEach(async () => {
  for (const c of clients) await c.close().catch(() => undefined);
  await new Promise((r) => server.close(r));
});

async function connect(token: string): Promise<Client> {
  const client = new Client({ name: 'vs-test', version: '1.0.0' });
  await client.connect(new StreamableHTTPClientTransport(new URL(`${base}/mcp`), { requestInit: { headers: { 'Cf-Access-Jwt-Assertion': token } } }));
  clients.push(client);
  return client;
}

type Answer = { ok: true; data: Record<string, any> } | { ok: false; text: string };
async function call(client: Client, name: string, args: Record<string, unknown> = {}): Promise<Answer> {
  const res = (await client.callTool({ name, arguments: args })) as { content: { type: string; text: string }[]; isError?: boolean };
  const text = res.content.map((c) => c.text).join('\n');
  return res.isError ? { ok: false, text } : { ok: true, data: JSON.parse(text) };
}
async function must(client: Client, name: string, args: Record<string, unknown> = {}) {
  const a = await call(client, name, args);
  if (!a.ok) throw new Error(`${name} failed: ${a.text}`);
  return a.data;
}
async function error(client: Client, name: string, args: Record<string, unknown> = {}) {
  const a = await call(client, name, args);
  if (a.ok) throw new Error(`${name} unexpectedly succeeded`);
  return a.text;
}

async function until(id: string, pred: (r: schema.VideoRequest) => boolean) {
  for (let i = 0; i < 300; i++) {
    await engine.tick();
    const [r] = await db.select().from(requests).where(eq(requests.id, id));
    if (pred(r)) return r;
    await new Promise((res) => setTimeout(res, 10));
  }
  throw new Error(`timed out waiting on ${id}`);
}

const explainer = { title: 'Forms tour', message: 'Show the new forms', script: 'Meet the new forms. They build themselves.', script_mode: 'word_for_word', voice_id: SARAH };

describe('connecting', () => {
  it('lists the tools; no token, or a token on GET, is refused', async () => {
    const client = await connect(serviceToken(TEAM_CLIENT));
    const names = (await client.listTools()).tools.map((t) => t.name).sort();
    expect(names).toEqual(
      [
        'add_file', 'answer_question', 'approve_plan', 'approve_video', 'cancel_video', 'create_explainer', 'create_narrated_slides', 'create_shorts',
        'get_file', 'get_options', 'get_video', 'list_videos', 'request_plan_changes', 'request_video_changes', 'retry_video', 'set_default_voice', 'set_video_privacy',
        'list_brands', 'get_brand', 'create_brand', 'edit_brand', 'approve_brand_samples', 'request_brand_changes', 'answer_brand_question', 'retry_brand_job',
        'cancel_brand_job', 'set_brand_official', 'set_brand_privacy', 'retire_brand',
      ].sort(),
    );
    expect((await fetch(`${base}/mcp`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' })).status).toBe(401);
    expect((await fetch(`${base}/mcp`, { method: 'POST', headers: { 'content-type': 'application/json', 'Cf-Access-Jwt-Assertion': serviceToken('ccc333.access') }, body: '{}' })).status).toBe(401);
    expect((await fetch(`${base}/mcp`, { headers: { 'Cf-Access-Jwt-Assertion': serviceToken(TEAM_CLIENT) } })).status).toBe(405);
  });

  it('get_options lists lengths, formats, brands, script modes and voices', async () => {
    const o = await must(await connect(serviceToken(TEAM_CLIENT)), 'get_options');
    expect(o.you_are).toBe(TEAMMATE);
    expect(o.explainer.lengths_seconds).toContain(60);
    expect(o.explainer.script_modes.map((m: { value: string }) => m.value)).toEqual(['word_for_word', 'tighten', 'production']);
    // Night is private (owners only), so a teammate's token never sees it.
    expect(o.explainer.brands).toEqual(['example', 'custom']);
    expect(o.voices.map((v: { id: string }) => v.id)).toEqual([HOUSE_VOICE, GEORGE, SARAH]);
  });
});

describe('brands through MCP', () => {
  it('get_options lists the active brands with what each supports', async () => {
    const o = await must(await connect(serviceToken(OWNER_CLIENT)), 'get_options');
    expect(o.brands).toEqual([
      { id: 'example', name: 'Example', official: true, kinds: ['explainer', 'narrated_slides', 'shorts'] },
      { id: 'night', name: 'Night', official: true, kinds: ['explainer', 'narrated_slides'], private: true },
    ]);
    expect(o.shorts.brands).toEqual(['example']);
    expect(o.narrated_slides.brands).toEqual(['example', 'night']);
    // Night is private: a teammate's options leave it out entirely.
    const mate = await must(await connect(serviceToken(TEAM_CLIENT)), 'get_options');
    expect(mate.brands).toEqual([{ id: 'example', name: 'Example', official: true, kinds: ['explainer', 'narrated_slides', 'shorts'] }]);
    expect(mate.narrated_slides.brands).toEqual(['example']);
  });

  it('create_explainer takes a brand id and pins its version; a retired or unknown brand is refused like on the form', async () => {
    const alex = await connect(serviceToken(OWNER_CLIENT));
    const v = await must(alex, 'create_explainer', { ...explainer, brand: 'night' });
    expect(v.brief.brand).toBe('night');
    const [row] = await db.select().from(requests).where(eq(requests.id, v.id));
    const [ver] = await db.select().from(schema.brandVersions).where(eq(schema.brandVersions.id, row.brandVersionId!));
    expect(ver.version).toBe(1);

    expect(await error(alex, 'create_explainer', { ...explainer, brand: 'nope' })).toMatch(/brand: That brand isn't available/);
    await db.update(schema.brands).set({ retiredAt: new Date() }).where(eq(schema.brands.slug, 'night'));
    expect(await error(alex, 'create_explainer', { ...explainer, brand: 'night' })).toMatch(/brand: That brand isn't available/);
    expect((await must(alex, 'get_options')).brands.map((b: { id: string }) => b.id)).toEqual(['example']);
  });

  it('create_shorts refuses a brand without a captions style', async () => {
    const alex = await connect(serviceToken(OWNER_CLIENT));
    const file = await must(alex, 'add_file', { kind: 'webinar', url: 'https://files.example.com/webinar.mp4' });
    expect(file.state).toBe('ready');
    expect(await error(alex, 'create_shorts', { title: 'Clips', recording_file_id: file.file_id, brand: 'night' })).toMatch(/brand: Night has no captions style/);
    const ok = await must(alex, 'create_shorts', { title: 'Clips', recording_file_id: file.file_id });
    expect(ok.brief.brand).toBe('example');
  });
});

describe('owners and privacy through MCP', () => {
  it("Alex's token-made request starts private, says which token made it, and is invisible to a teammate's token", async () => {
    const alex = await connect(serviceToken(OWNER_CLIENT));
    const mate = await connect(serviceToken(TEAM_CLIENT));
    const v = await must(alex, 'create_explainer', explainer);
    expect(v).toMatchObject({ created: true, private: true, created_via: "Alex's agent", requester: { email: OWNER }, page_url: `${PUBLIC_URL}/requests/${v.id}` });
    const [ev] = await db.select().from(events).where(eq(events.requestId, v.id));
    expect(ev.message).toContain("asked for this video (via Alex's agent)");

    // To the teammate it is exactly a request that doesn't exist, on every tool.
    for (const [tool, extra] of [
      ['get_video', {}],
      ['approve_plan', {}],
      ['request_plan_changes', { changes: 'x' }],
      ['answer_question', { answer: 'x' }],
      ['approve_video', {}],
      ['request_video_changes', { changes: 'x' }],
      ['cancel_video', {}],
      ['retry_video', {}],
      ['set_video_privacy', { private: false }],
    ] as const) {
      const real = await error(mate, tool, { video_id: v.id, ...extra });
      const missing = await error(mate, tool, { video_id: 'nosuchreq', ...extra });
      expect(real, tool).toBe(NOT_FOUND);
      expect(missing, tool).toBe(NOT_FOUND);
    }
    expect((await must(mate, 'list_videos', { scope: 'all' })).videos).toEqual([]);
    const [row] = await db.select().from(requests).where(eq(requests.id, v.id));
    expect(row).toMatchObject({ private: true, status: 'queued' });

    // Alex makes it public; now the teammate sees it (without the private field).
    expect((await must(alex, 'set_video_privacy', { video_id: v.id, private: false })).private).toBe(false);
    const seen = await must(mate, 'get_video', { video_id: v.id });
    expect(seen.title).toBe('Forms tour');
    expect(seen).not.toHaveProperty('private');
  });

  it("a teammate's token makes shared requests that can't be made private; a person signed in through a connector acts as themselves", async () => {
    const mate = await connect(serviceToken(TEAM_CLIENT));
    const v = await must(mate, 'create_explainer', explainer);
    expect(v).not.toHaveProperty('private');
    expect(v.created_via).toBe('Zapier');
    expect(await error(mate, 'set_video_privacy', { video_id: v.id, private: true })).toMatch(/Only an owner/);
    const alex = await connect(serviceToken(OWNER_CLIENT));
    expect(await error(alex, 'set_video_privacy', { video_id: v.id, private: true })).toMatch(/Only an owner's own requests/);

    const person = await connect(personToken(TEAMMATE));
    const w = await must(person, 'create_explainer', explainer);
    expect(w).toMatchObject({ created_via: 'MCP connector', requester: { email: TEAMMATE } });
    const mine = (await must(person, 'list_videos', { scope: 'mine' })).videos.map((x: { id: string }) => x.id);
    expect(mine.sort()).toEqual([v.id, w.id].sort()); // both belong to Jordan
  });
});

describe('voices', () => {
  /** The web API as a person signed in through Access. */
  const web = (email: string, method: string, url: string, body?: unknown) =>
    fetch(`${base}${url}`, {
      method,
      headers: { 'content-type': 'application/json', 'Cf-Access-Jwt-Assertion': personToken(email) },
      body: body === undefined ? undefined : JSON.stringify(body),
    }).then(async (r) => ({ status: r.status, body: await r.json() }));
  const webExplainer = { title: 'Web tour', message: 'Show it', lengthSeconds: 15, aspect: '16:9', brand: 'example', script: 'Hello there.', scriptMode: 'word_for_word', uploadIds: [] };

  it('a teammate with no default gets no voice: get_options says so (with previews), create_* without voice_id fails and creates nothing', async () => {
    const mate = await connect(serviceToken(TEAM_CLIENT));
    const o = await must(mate, 'get_options');
    expect(o.default_voice_id).toBeNull();
    expect(o.default_voice_note).toMatch(/Ask the person/);
    expect(o.voices.find((v: { id: string }) => v.id === SARAH)).toEqual({ id: SARAH, name: 'Sarah - Mature, Reassuring, Confident', category: 'premade', preview_url: 'https://cdn.example.com/sarah.mp3' });

    const { voice_id: _omit, ...noVoice } = explainer;
    expect(await error(mate, 'create_explainer', noVoice)).toBe(NO_VOICE);
    const pdf = readFileSync(path.join(FIXTURES, 'test-deck.pdf')).toString('base64');
    const deck = await must(mate, 'add_file', { kind: 'deck', base64: pdf, filename: 'deck.pdf' });
    expect(await error(mate, 'create_narrated_slides', { title: 'Deck', deck_file_id: deck.file_id, talk_track: ['1', '2', '3', '4'] })).toBe(NO_VOICE);
    expect(await db.select().from(requests)).toHaveLength(0);

    // The web form is the same: the voice list offers no default, and a request with no voice is refused.
    const list = await web(TEAMMATE, 'GET', '/api/voices');
    expect(list.body.defaultVoice).toBeNull();
    const refused = await web(TEAMMATE, 'POST', '/api/requests/explainer', webExplainer);
    expect(refused).toMatchObject({ status: 400, body: { fields: { voiceId: 'Pick a voice.' } } });
  });

  it('set_default_voice saves a known voice; get_options, the web voice list and create_* use it; earlier requests keep their voice', async () => {
    const mate = await connect(serviceToken(TEAM_CLIENT));
    const before = await must(mate, 'create_explainer', { ...explainer, voice_id: GEORGE });
    expect(await error(mate, 'set_default_voice', { voice_id: 'nosuchvoice' })).toMatch(/isn't in this ElevenLabs account/);
    expect(await must(mate, 'set_default_voice', { voice_id: SARAH })).toEqual({ default_voice_id: SARAH, default_voice_name: 'Sarah - Mature, Reassuring, Confident', saved: true });
    expect((await must(mate, 'get_options')).default_voice_id).toBe(SARAH);

    const { voice_id: _omit, ...noVoice } = explainer;
    const v = await must(mate, 'create_explainer', noVoice);
    expect(v.brief.voice).toBe('Sarah - Mature, Reassuring, Confident');
    const [row] = await db.select().from(requests).where(eq(requests.id, v.id));
    expect(row).toMatchObject({ voiceId: SARAH, voiceName: 'Sarah - Mature, Reassuring, Confident' });
    const [old] = await db.select().from(requests).where(eq(requests.id, before.id));
    expect(old.voiceId).toBe(GEORGE);

    // The same person on the web: their forms start on it; they can change it there, or clear it.
    expect((await web(TEAMMATE, 'GET', '/api/voices')).body.defaultVoice).toEqual({ id: SARAH, name: 'Sarah - Mature, Reassuring, Confident', saved: true });
    expect(await web(TEAMMATE, 'PUT', '/api/voices/default', { voiceId: 'nosuchvoice' })).toMatchObject({ status: 400 });
    expect((await web(TEAMMATE, 'PUT', '/api/voices/default', { voiceId: GEORGE })).body.defaultVoice).toMatchObject({ id: GEORGE, saved: true });
    expect((await web(TEAMMATE, 'PUT', '/api/voices/default', { voiceId: null })).body.defaultVoice).toBeNull();
    expect(await error(mate, 'create_explainer', noVoice)).toBe(NO_VOICE);
  });

  it('an owner with no saved default still gets Brian', async () => {
    const alex = await connect(serviceToken(OWNER_CLIENT));
    const o = await must(alex, 'get_options');
    expect(o.default_voice_id).toBe(HOUSE_VOICE);
    expect(o.default_voice_note).toMatch(/as an owner/);
    const { voice_id: _omit, ...noVoice } = explainer;
    const v = await must(alex, 'create_explainer', noVoice);
    const [row] = await db.select().from(requests).where(eq(requests.id, v.id));
    expect(row).toMatchObject({ voiceId: HOUSE_VOICE, voiceName: 'Brian' });
    expect((await web(OWNER, 'GET', '/api/voices')).body.defaultVoice).toEqual({ id: HOUSE_VOICE, name: 'Brian', saved: false });
  });

  it("an unknown voice is refused on MCP and the web; if the account's list can't load, voices aren't blocked", async () => {
    const mate = await connect(serviceToken(TEAM_CLIENT));
    expect(await error(mate, 'create_explainer', { ...explainer, voice_id: 'nosuchvoice' })).toMatch(/voiceId: That voice isn't in this ElevenLabs account/);
    const web400 = await web(TEAMMATE, 'POST', '/api/requests/explainer', { ...webExplainer, voiceId: 'nosuchvoice' });
    expect(web400).toMatchObject({ status: 400, body: { fields: { voiceId: expect.stringMatching(/isn't in this ElevenLabs account/) } } });
    expect(await db.select().from(requests)).toHaveLength(0);
    // The browser's name for a voice is replaced by the account's.
    const okWeb = await web(TEAMMATE, 'POST', '/api/requests/explainer', { ...webExplainer, voiceId: GEORGE, voiceName: 'Made up' });
    expect(okWeb.status).toBe(201);
    const [row] = await db.select().from(requests).where(eq(requests.id, okWeb.body.id));
    expect(row.voiceName).toBe('George - Warm, Captivating Storyteller');

    voicesFail = true;
    expect((await must(mate, 'create_explainer', { ...explainer, voice_id: 'brandnewvoice' })).brief.voice).toBe('brandnewvoice');
  });
});

describe('creating', () => {
  it('create_explainer: a bad brief lists what to fix and creates nothing', async () => {
    const mate = await connect(serviceToken(TEAM_CLIENT));
    const text = await error(mate, 'create_explainer', { title: 'No source', message: 'Something', voice_id: SARAH });
    expect(text).toMatch(/source: Give a URL to capture, a script, or both/);
    expect(await error(mate, 'create_explainer', { ...explainer, script_mode: undefined, script: 'Words' })).toMatch(/scriptMode/);
    expect(await db.select().from(requests)).toHaveLength(0);
  });

  it('create_explainer: production script, custom brand and art direction set the length from the narration', async () => {
    const mate = await connect(serviceToken(TEAM_CLIENT));
    const script = `# Scene 1\nOn screen: logo\nVO: ${'word '.repeat(50).trim()}\n\n# Scene 2\nVO: ${'more '.repeat(25).trim()}`;
    const v = await must(mate, 'create_explainer', { title: 'Directed', message: 'A directed piece', script, script_mode: 'production', brand: 'custom', art_direction: 'Black and gold, slow pushes.', length_seconds: 15, voice_id: SARAH });
    // 75 words / 2.5 per second + 1 s per scene = 32 s, whatever length_seconds said.
    expect(v.brief).toMatchObject({ length_seconds: 32, brand: 'custom', script_mode: 'production', has_art_direction: true });
  });

  it('add_file inline image → create_explainer with it; a mislabelled file is refused', async () => {
    const mate = await connect(serviceToken(TEAM_CLIENT));
    const png = readFileSync(path.join(FIXTURES, 'screenshot-1.png')).toString('base64');
    const f = await must(mate, 'add_file', { kind: 'image', base64: png, filename: 'shot.png' });
    expect(f).toMatchObject({ state: 'ready', kind: 'image', filename: 'shot.png' });
    const v = await must(mate, 'create_explainer', { ...explainer, image_file_ids: [f.file_id] });
    const files = await db.select().from(assets).where(eq(assets.requestId, v.id));
    expect(files.map((a) => a.originalName)).toEqual(['shot.png']);
    // Used once: the same file can't be claimed again.
    expect(await error(mate, 'create_explainer', { ...explainer, image_file_ids: [f.file_id] })).toMatch(/upload/i);

    const fake = await must(mate, 'add_file', { kind: 'image', base64: Buffer.from('hello, not a png').toString('base64'), filename: 'x.png' });
    expect(fake).toMatchObject({ state: 'failed' });
    expect(fake.error).toMatch(/doesn't look like a real \.png/);
    expect(await error(mate, 'add_file', { kind: 'image', base64: png })).toMatch(/need a filename/);
    // Someone else's file id is unknown to you.
    const alex = await connect(serviceToken(OWNER_CLIENT));
    expect(await error(alex, 'get_file', { file_id: f.file_id })).toMatch(/Unknown file/);
  });

  it('add_file by URL → create_shorts; private-address redirects and web pages fail with a reason', async () => {
    const mate = await connect(serviceToken(TEAM_CLIENT));
    const f = await must(mate, 'add_file', { kind: 'webinar', url: 'https://files.example.com/webinar.mp4' });
    expect(f).toMatchObject({ state: 'ready', filename: 'webinar.mp4', bytes_received: 310365 });
    const v = await must(mate, 'create_shorts', { title: 'Webinar clips', recording_file_id: f.file_id, framing: 'slides' });
    expect(v).toMatchObject({ kind: 'shorts', status: 'queued', brief: { framing: 'slides' } });

    const sneaky = await must(mate, 'add_file', { kind: 'webinar', url: 'https://files.example.com/sneaky' });
    expect(sneaky).toMatchObject({ state: 'failed' });
    expect(sneaky.error).toMatch(/private or local/);
    expect(downloads).not.toContain('https://internal.example.com/admin');
    expect((await must(mate, 'add_file', { kind: 'webinar', url: 'https://files.example.com/page.mp4' })).error).toMatch(/web page/);
    expect((await must(mate, 'add_file', { kind: 'webinar', url: 'http://files.example.com/webinar.mp4' })).error).toMatch(/Only https/);
    expect(await error(mate, 'create_shorts', { title: 'x', recording_file_id: 'fnope' })).toMatch(/Unknown file/);
  });

  it('add_file deck → its slides and notes → create_narrated_slides (wrong slide count refused)', async () => {
    const mate = await connect(serviceToken(TEAM_CLIENT));
    const pdf = readFileSync(path.join(FIXTURES, 'test-deck.pdf')).toString('base64');
    const f = await must(mate, 'add_file', { kind: 'deck', base64: pdf, filename: 'deck.pdf' });
    expect(f).toMatchObject({ state: 'ready', slide_count: 4 });
    expect(await error(mate, 'create_narrated_slides', { title: 'Deck', deck_file_id: f.file_id, talk_track: ['One', 'Two', 'Three'], voice_id: SARAH })).toMatch(/talkTrack/);
    const v = await must(mate, 'create_narrated_slides', { title: 'Deck', deck_file_id: f.file_id, talk_track: ['One', 'Two', '', 'Four'], voice_id: SARAH });
    expect(v).toMatchObject({ kind: 'narrated_slides', brief: { slides: 4, look: 'exact' } });
    expect((await db.select().from(assets).where(eq(assets.requestId, v.id))).filter((a) => a.purpose === 'slide_image')).toHaveLength(4);
  });
});

describe('hands-off approvals (the same engine path as the request page)', () => {
  it('plan → approve → final review → download with the token → change → approve', async () => {
    const mate = await connect(serviceToken(TEAM_CLIENT));
    const { id } = await must(mate, 'create_explainer', explainer);
    expect(await error(mate, 'approve_plan', { video_id: id })).toMatch(/already been answered|moved on/);

    await until(id, (r) => r.waitingFor === 'plan_approval');
    const waiting = await must(mate, 'get_video', { video_id: id });
    expect(waiting).toMatchObject({ status: 'waiting_for_approval', waiting_for: 'plan_approval', needs_action: true });
    expect(waiting.plan.script).toBeTruthy();
    expect(waiting.next).toMatch(/approve_plan/);
    const approved = await must(mate, 'approve_plan', { video_id: id, comment: 'Looks good' });
    expect(approved.status).toBe('building');
    expect(approved.recent_activity.at(-1).message).toBe('jordan via Zapier approved the plan.'); // no name stored yet: the email's first part
    expect(await error(mate, 'approve_plan', { video_id: id })).toMatch(/already been answered|moved on/);

    await until(id, (r) => r.waitingFor === 'final_review');
    const review = await must(mate, 'get_video', { video_id: id });
    expect(review.status).toBe('ready_for_review');
    const url: string = review.versions[0].videos[0].download_url;
    expect(url.startsWith(`${PUBLIC_URL}/api/files/deliverables/`)).toBe(true);
    // The finished file downloads with the same token; no token is 401.
    const local = url.replace(PUBLIC_URL, base);
    expect((await fetch(local, { headers: { 'Cf-Access-Jwt-Assertion': serviceToken(TEAM_CLIENT) } })).status).toBe(200);
    expect((await fetch(local)).status).toBe(401);

    expect(await error(mate, 'request_video_changes', { video_id: id })).toMatch(/Say what should change/);
    expect((await must(mate, 'request_video_changes', { video_id: id, changes: 'Slower intro' })).status).toBe('building');
    await until(id, (r) => r.waitingFor === 'final_review' && (r.lastStatusJson as { status?: { version?: number } })?.status?.version === 2);
    const done = await must(mate, 'approve_video', { video_id: id });
    expect(done.status).toBe('approved');
    expect(done.versions.find((v: { version: number }) => v.version === 2).approved).toBe(true);
  });

  it('request_video_changes reopens an approved video: an edit makes v2 while v1 stays approved', async () => {
    const mate = await connect(serviceToken(TEAM_CLIENT));
    const { id } = await must(mate, 'create_explainer', { ...explainer, skip_storyboard: true });
    await until(id, (r) => r.waitingFor === 'final_review');
    await must(mate, 'approve_video', { video_id: id });
    // Still wrapping up: the session hasn't been closed yet, and get_video doesn't offer an edit.
    expect((await must(mate, 'get_video', { video_id: id })).can_request_changes).toBe(false);
    expect(await error(mate, 'request_video_changes', { video_id: id, changes: 'Bigger logo' })).toMatch(/still wrapping up/);
    await until(id, (r) => r.sessionClosedAt !== null);
    const approved = await must(mate, 'get_video', { video_id: id });
    expect(approved).toMatchObject({ status: 'approved', can_request_changes: true, edit_in_progress: null });
    expect(approved.next).toMatch(/request_video_changes/);

    const editing = await must(mate, 'request_video_changes', { video_id: id, changes: 'Bigger logo' });
    expect(editing).toMatchObject({ status: 'queued', can_request_changes: false, edit_in_progress: { from_version: 1, changes: 'Bigger logo' } });
    expect(editing.versions).toMatchObject([{ version: 1, approved: true }]);
    await until(id, (r) => r.waitingFor === 'final_review' && (r.lastStatusJson as { status?: { version?: number } })?.status?.version === 2);
    const done = await must(mate, 'approve_video', { video_id: id });
    expect(done).toMatchObject({ status: 'approved', edit_in_progress: null });
    expect(done.versions.map((v: { version: number; approved: boolean }) => [v.version, v.approved])).toEqual([
      [2, true],
      [1, true],
    ]);
  });

  it('tool descriptions say approval can be reopened', async () => {
    const tools = (await (await connect(serviceToken(TEAM_CLIENT))).listTools()).tools;
    const desc = (n: string) => tools.find((t) => t.name === n)!.description!;
    expect(desc('approve_video')).not.toMatch(/It is final/);
    expect(desc('approve_video')).toMatch(/request_video_changes/);
    expect(desc('request_video_changes')).toMatch(/approved video/);
  });

  it('request_plan_changes sends the plan back; answer_question answers the studio', async () => {
    const mate = await connect(serviceToken(TEAM_CLIENT));
    const { id } = await must(mate, 'create_explainer', { ...explainer, title: 'Ask me [question]' });
    await until(id, (r) => r.waitingFor === 'question');
    const q = await must(mate, 'get_video', { video_id: id });
    expect(q.question).toBeTruthy();
    expect(await error(mate, 'request_plan_changes', { video_id: id, changes: 'x' })).toMatch(/already been answered|moved on/);
    await must(mate, 'answer_question', { video_id: id, answer: 'Use the blue theme.' });
    await until(id, (r) => r.waitingFor === 'plan_approval');
    expect((await must(mate, 'request_plan_changes', { video_id: id, changes: 'Shorter intro' })).status).toBe('planning');
  });

  it('retry_video restarts a stuck job (and refuses one that is not stuck); cancel_video stops one', async () => {
    const mate = await connect(serviceToken(TEAM_CLIENT));
    const { id } = await must(mate, 'create_explainer', { ...explainer, title: 'Breaks once [fail]', skip_storyboard: true });
    expect(await error(mate, 'retry_video', { video_id: id })).toMatch(/Only a stuck job/);
    await until(id, (r) => r.status === 'needs_attention');
    expect((await must(mate, 'get_video', { video_id: id })).next).toMatch(/retry_video/);
    expect((await must(mate, 'retry_video', { video_id: id })).status).toBe('building');

    const other = await must(mate, 'create_explainer', { ...explainer, title: 'Never mind' });
    expect((await must(mate, 'cancel_video', { video_id: other.id })).status).toBe('cancelled');
    expect(await error(mate, 'cancel_video', { video_id: other.id })).toMatch(/already finished/);
  });
});

describe('brand tools over MCP', () => {
  const SAM = 'casey@example.com';
  type Raw = { content: ({ type: 'text'; text: string } | { type: 'image'; data: string; mimeType: string })[]; isError?: boolean };
  const raw = async (client: Client, name: string, args: Record<string, unknown>) => (await client.callTool({ name, arguments: args })) as Raw;
  const jsonOf = (r: Raw) => JSON.parse((r.content[0] as { text: string }).text);
  const font = () => Buffer.concat([Buffer.from('wOF2'), Buffer.alloc(60)]).toString('base64');
  const local = (url: string) => url.replace(PUBLIC_URL, base);
  const asToken = (token: string) => ({ headers: { 'Cf-Access-Jwt-Assertion': token } });

  /** A teammate's brand, run to its sample stills. */
  async function mateBrandAtSamples(mate: Client, name = 'Webinar Week') {
    const b = await must(mate, 'create_brand', { name, art_direction: 'Purple, playful.' });
    await until(b.job_id, (r) => r.waitingFor === 'final_review');
    return b;
  }

  it('create_brand with a website, a logo and a font: a shared brand job with the files claimed', async () => {
    const mate = await connect(serviceToken(TEAM_CLIENT));
    const png = readFileSync(path.join(FIXTURES, 'screenshot-1.png')).toString('base64');
    const logo = await must(mate, 'add_file', { kind: 'brand', base64: png, filename: 'logo.png' });
    const typeface = await must(mate, 'add_file', { kind: 'brand', base64: font(), filename: 'Brand-Bold.woff2' });
    expect([logo.state, typeface.state]).toEqual(['ready', 'ready']);
    expect(logo.next).toMatch(/create_brand/);
    // A mislabelled font is refused like any file.
    expect((await must(mate, 'add_file', { kind: 'brand', base64: Buffer.from('<html>').toString('base64'), filename: 'x.woff2' })).state).toBe('failed');

    const b = await must(mate, 'create_brand', { name: 'Example Events', website_url: 'https://example.com', file_ids: [logo.file_id, typeface.file_id] });
    expect(b).toMatchObject({ created: true, id: 'example-events', official: false, can_edit: true, current_version: null, job: { id: b.job_id, status: 'queued' } });
    const [row] = await db.select().from(requests).where(eq(requests.id, b.job_id));
    expect(row).toMatchObject({ kind: 'brand', private: false, captureUrl: 'https://example.com', createdVia: 'Zapier' });
    const files = await db.select().from(assets).where(eq(assets.requestId, b.job_id));
    expect(files.map((a) => a.originalName).sort()).toEqual(['Brand-Bold.woff2', 'logo.png']);
    // Same validation as the form, named by the tool's arguments.
    expect(await error(mate, 'create_brand', { name: 'Blank' })).toMatch(/source: Give the studio something to work from/);
    expect(await error(mate, 'create_brand', { name: 'Example events', art_direction: 'x' })).toMatch(/name: A brand with that name already exists/);
    expect(await error(mate, 'create_brand', { name: 'Bad link', website_url: 'ftp://x' })).toMatch(/website_url: That URL should start/);
    // A brand job is never a video.
    expect((await must(mate, 'list_videos', { scope: 'all' })).videos).toEqual([]);
  });

  it('edit_brand: a teammate cannot change an official brand but can change their own; an owner can change an official one', async () => {
    const mate = await connect(serviceToken(TEAM_CLIENT));
    const alex = await connect(serviceToken(OWNER_CLIENT));
    const casey = await connect(personToken(SAM));
    expect(await error(mate, 'edit_brand', { brand_id: 'example', changes: 'Use cobalt' })).toMatch(/Only an owner can change an official brand/);
    expect(await error(mate, 'retire_brand', { brand_id: 'example' })).toMatch(/Only an owner can retire/);
    expect(await error(mate, 'set_brand_official', { brand_id: 'example', official: false })).toMatch(/Only an owner can make a brand official/);
    expect(await error(mate, 'edit_brand', { brand_id: 'nope', changes: 'x' })).toMatch(/This brand does not exist/);

    const own = await mateBrandAtSamples(mate);
    await must(mate, 'approve_brand_samples', { brand_id: own.id });
    const edit = await must(mate, 'edit_brand', { brand_id: own.id, changes: 'Brighter purple' });
    expect(edit).toMatchObject({ created: true, job: { id: edit.job_id } });
    expect(await error(mate, 'edit_brand', { brand_id: own.id, changes: 'Again' })).toMatch(/already being worked on/);
    expect(await error(casey, 'edit_brand', { brand_id: own.id, changes: 'Mine now' })).toMatch(/Only the person who made this brand/);

    const official = await must(alex, 'edit_brand', { brand_id: 'example', changes: 'Use cobalt #1e2bfa everywhere' });
    const [row] = await db.select().from(requests).where(eq(requests.id, official.job_id));
    expect(row).toMatchObject({ kind: 'brand', title: 'Brand edit: Example', message: 'Use cobalt #1e2bfa everywhere', private: false });
    // Owners only: official badge and retiring.
    expect((await must(alex, 'set_brand_official', { brand_id: own.id, official: true })).official).toBe(true);
    expect(await error(mate, 'retire_brand', { brand_id: own.id })).toMatch(/Only an owner can retire/);
    expect((await must(alex, 'retire_brand', { brand_id: 'night' })).retired).toBe(true);
    expect((await must(alex, 'retire_brand', { brand_id: 'night', retired: false })).retired).toBe(false);
  });

  it('get_brand shows the samples as images; approving needs edit rights and makes a new version live', async () => {
    const mate = await connect(serviceToken(TEAM_CLIENT));
    const casey = await connect(personToken(SAM));
    const b = await mateBrandAtSamples(mate);

    const res = await raw(mate, 'get_brand', { brand_id: b.id });
    expect(res.isError).toBeFalsy();
    const view = jsonOf(res);
    expect(view).toMatchObject({ id: b.id, can_edit: true, current_version: null, job: { status: 'ready_for_review', waiting_for: 'final_review', round: 1 } });
    expect(view.next).toMatch(/show the person the sample stills/i);
    expect(view.job.samples.map((s: { label: string }) => s.label)).toEqual(['Cover', 'Data', 'Quote', 'Cta']);
    const images = res.content.filter((c) => c.type === 'image') as { data: string; mimeType: string }[];
    expect(images).toHaveLength(4);
    for (const img of images) {
      expect(img.mimeType).toMatch(/^image\/(jpeg|png)$/);
      expect(Buffer.from(img.data, 'base64').length).toBeLessThan(400 * 1024);
    }
    expect((await raw(mate, 'get_brand', { brand_id: b.id, include_images: false })).content.some((c) => c.type === 'image')).toBe(false);
    // The round's stills download with the token.
    const still = local(view.job.samples[0].download_url);
    expect((await fetch(still, asToken(serviceToken(TEAM_CLIENT)))).status).toBe(200);

    // Someone without the edit right can see, not approve, change or cancel.
    expect((await must(casey, 'get_brand', { brand_id: b.id, include_images: false })).next).toMatch(/only the brand's creator or an owner can approve/);
    expect(await error(casey, 'approve_brand_samples', { brand_id: b.id })).toMatch(/Only the person who made this brand/);
    expect(await error(casey, 'request_brand_changes', { brand_id: b.id, changes: 'x' })).toMatch(/Only the person who made this brand/);
    expect(await error(casey, 'cancel_brand_job', { brand_id: b.id })).toMatch(/Only the person who made this brand/);
    expect(await db.select().from(brandVersions).innerJoin(brands, eq(brands.id, brandVersions.brandId)).where(eq(brands.slug, b.id))).toEqual([]);

    const done = await must(mate, 'approve_brand_samples', { brand_id: b.id });
    expect(done).toMatchObject({ approved: true, current_version: 1, job: null, kinds: ['explainer', 'narrated_slides', 'shorts'] });
    expect(done.versions[0].samples).toHaveLength(4);
    expect(await error(mate, 'approve_brand_samples', { brand_id: b.id })).toMatch(/No brand job is open/);
    const [ev] = (await db.select().from(events).where(eq(events.requestId, b.job_id))).filter((e) => e.message.includes('approved the sample frames'));
    expect(ev.message).toBe('jordan via Zapier approved the sample frames (round 1).');
    // Now pickable by every create_* tool.
    expect((await must(mate, 'get_options')).brands.map((x: { id: string }) => x.id)).toContain(b.id);
    // With no job open, get_brand shows the live version's stills.
    const live = await raw(mate, 'get_brand', { brand_id: b.id });
    expect(live.content.filter((c) => c.type === 'image')).toHaveLength(4);
  });

  it('request_brand_changes makes a new round and nothing goes live; cancel_brand_job stops the job', async () => {
    const mate = await connect(serviceToken(TEAM_CLIENT));
    const b = await mateBrandAtSamples(mate);
    expect((await must(mate, 'request_brand_changes', { brand_id: b.id, changes: 'Bigger logo' })).job.status).toBe('building');
    await until(b.job_id, (r) => r.waitingFor === 'final_review' && (r.lastStatusJson as { status?: { version?: number } })?.status?.version === 2);
    expect((await must(mate, 'get_brand', { brand_id: b.id, include_images: false })).job.round).toBe(2);
    expect((await must(mate, 'cancel_brand_job', { brand_id: b.id })).job).toBeNull();
    const [row] = await db.select().from(requests).where(eq(requests.id, b.job_id));
    expect(row.status).toBe('cancelled');
    expect((await must(mate, 'get_brand', { brand_id: b.id, include_images: false })).current_version).toBeNull();
  });

  it("the video tools never touch a brand job, even by its id", async () => {
    const mate = await connect(serviceToken(TEAM_CLIENT));
    const b = await mateBrandAtSamples(mate);
    for (const [tool, extra] of [
      ['get_video', {}],
      ['approve_video', {}],
      ['request_video_changes', { changes: 'x' }],
      ['cancel_video', {}],
      ['retry_video', {}],
      ['answer_question', { answer: 'x' }],
    ] as const) {
      expect(await error(mate, tool, { video_id: b.job_id, ...extra })).toBe(NOT_FOUND);
    }
    const [row] = await db.select().from(requests).where(eq(requests.id, b.job_id));
    expect(row).toMatchObject({ status: 'ready_for_review', waitingFor: 'final_review' });
  });

  it("source videos: a teammate can't start from Alex's private video, which looks exactly like a missing one", async () => {
    const alex = await connect(serviceToken(OWNER_CLIENT));
    const mate = await connect(serviceToken(TEAM_CLIENT));
    await must(alex, 'get_options'); // signs Alex in once, so he has a user row
    const [owner] = await db.select().from(users).where(eq(users.email, OWNER));
    const jobDir = path.join(dataDir, 'jobs', 'donevid1');
    mkdirSync(jobDir, { recursive: true });
    writeFileSync(path.join(jobDir, 'frame.md'), '# Look of the launch video\n');
    const rowBase = { kind: 'explainer' as const, requesterId: owner.id, brand: 'example', status: 'approved' as const, jobDir };
    await db.insert(requests).values([
      { ...rowBase, id: 'donevid1', title: 'Launch video' },
      { ...rowBase, id: 'privvid1', title: 'Secret video', private: true },
    ]);
    expect((await must(mate, 'list_brands')).source_videos.map((s: { id: string }) => s.id)).toEqual(['donevid1']);
    expect((await must(alex, 'list_brands')).source_videos.map((s: { id: string }) => s.id).sort()).toEqual(['donevid1', 'privvid1']);
    const hidden = await error(mate, 'create_brand', { name: 'From secret', source_video_id: 'privvid1' });
    const missing = await error(mate, 'create_brand', { name: 'From secret', source_video_id: 'nosuchreq' });
    expect(hidden).toMatch(/source_video_id: That video can't be used/);
    expect(hidden).toBe(missing);
    const ok = await must(mate, 'create_brand', { name: 'Launch look', source_video_id: 'donevid1' });
    const [row] = await db.select().from(requests).where(eq(requests.id, ok.job_id));
    expect(row.sourceRequestId).toBe('donevid1');
  });

  it('a service token can fetch a published sample still and nothing else new under /api/brands', async () => {
    const mate = await connect(serviceToken(TEAM_CLIENT));
    const b = await mateBrandAtSamples(mate);
    const done = await must(mate, 'approve_brand_samples', { brand_id: b.id });
    const url: string = done.versions[0].samples[0].download_url;
    expect(url).toBe(`${PUBLIC_URL}/api/brands/${b.id}/versions/1/samples/0`);
    const img = await fetch(local(url), asToken(serviceToken(TEAM_CLIENT)));
    expect(img.status).toBe(200);
    expect(img.headers.get('content-type')).toMatch(/^image\//);
    expect((await fetch(local(url))).status).toBe(401);
    for (const p of ['/api/brands', `/api/brands/${b.id}`, '/api/brands/choices', '/api/brands/sources']) {
      expect((await fetch(`${base}${p}`, asToken(serviceToken(TEAM_CLIENT)))).status, p).toBe(401);
    }
    const post = await fetch(`${base}/api/brands`, { method: 'POST', headers: { 'content-type': 'application/json', 'Cf-Access-Jwt-Assertion': serviceToken(TEAM_CLIENT) }, body: '{"name":"x","artDirection":"y"}' });
    expect(post.status).toBe(401);
    // A person still reaches the Brands API.
    expect((await fetch(`${base}/api/brands/${b.id}`, asToken(personToken(TEAMMATE)))).status).toBe(200);
  });
});

describe('private brands over MCP', () => {
  const PRIVATE_BRAND = 'night';
  const MISSING_BRAND = 'nosuchbrand';
  // Every brand tool that takes a brand id, with arguments that would otherwise get past validation.
  const BRAND_TOOLS: [string, Record<string, unknown>][] = [
    ['get_brand', { include_images: false }],
    ['edit_brand', { changes: 'Make it green' }],
    ['approve_brand_samples', {}],
    ['request_brand_changes', { changes: 'Greener' }],
    ['answer_brand_question', { answer: 'Yes' }],
    ['retry_brand_job', {}],
    ['cancel_brand_job', {}],
    ['set_brand_official', { official: false }],
    ['set_brand_privacy', { private: false }],
    ['retire_brand', { retired: true }],
  ];

  it('a teammate gets the not-found answer from every brand tool, word for word', async () => {
    const mate = await connect(serviceToken(TEAM_CLIENT));
    // An open brand job on Night, so the job tools would have something to act on.
    const alex = await connect(serviceToken(OWNER_CLIENT));
    const job = await must(alex, 'edit_brand', { brand_id: PRIVATE_BRAND, changes: 'Brighter pink' });
    await until(job.job_id, (r) => r.waitingFor === 'final_review');
    for (const [tool, args] of BRAND_TOOLS) {
      const real = await error(mate, tool, { brand_id: PRIVATE_BRAND, ...args });
      const missing = await error(mate, tool, { brand_id: MISSING_BRAND, ...args });
      expect(real.replaceAll(PRIVATE_BRAND, '<id>'), tool).toBe(missing.replaceAll(MISSING_BRAND, '<id>'));
      expect(real, tool).not.toMatch(/Night/);
    }
    // Nothing moved, and the job is still waiting for the owner.
    const [b] = await db.select().from(brands).where(eq(brands.slug, PRIVATE_BRAND));
    expect(b).toMatchObject({ private: true, official: true, retiredAt: null });
    const [r] = await db.select().from(requests).where(eq(requests.id, job.job_id));
    expect(r).toMatchObject({ private: true, waitingFor: 'final_review' });
    // The brand job's id is as missing as any other through the video tools.
    expect(await error(mate, 'get_video', { video_id: job.job_id })).toBe(NOT_FOUND);
  });

  it('list_brands and get_options leave it out; create_* treat it like an unknown brand', async () => {
    const mate = await connect(serviceToken(TEAM_CLIENT));
    const listed = await must(mate, 'list_brands');
    expect(JSON.stringify(listed)).not.toMatch(/night/i);
    expect(listed.brands.every((b: Record<string, unknown>) => !('private' in b))).toBe(true);
    expect(JSON.stringify(await must(mate, 'get_options'))).not.toMatch(/night/i);
    const real = await error(mate, 'create_explainer', { ...explainer, brand: PRIVATE_BRAND });
    const missing = await error(mate, 'create_explainer', { ...explainer, brand: MISSING_BRAND });
    expect(real).toMatch(/brand: That brand isn't available/);
    expect(real).toBe(missing);
    const deck = await must(mate, 'add_file', { kind: 'webinar', url: 'https://files.example.com/webinar.mp4' });
    const shorts = await error(mate, 'create_shorts', { title: 'Clips', recording_file_id: deck.file_id, brand: PRIVATE_BRAND });
    expect(shorts).toBe(await error(mate, 'create_shorts', { title: 'Clips', recording_file_id: deck.file_id, brand: MISSING_BRAND }));
  });

  it('the owner sees and uses it, and only the owner can switch it', async () => {
    const alex = await connect(serviceToken(OWNER_CLIENT));
    const mate = await connect(serviceToken(TEAM_CLIENT));
    expect((await must(alex, 'list_brands')).brands.find((b: { id: string }) => b.id === PRIVATE_BRAND)).toMatchObject({ private: true });
    expect(await must(alex, 'get_brand', { brand_id: PRIVATE_BRAND, include_images: false })).toMatchObject({ id: PRIVATE_BRAND, private: true });
    const v = await must(alex, 'create_explainer', { ...explainer, brand: PRIVATE_BRAND });
    expect(v.brief.brand).toBe(PRIVATE_BRAND);

    expect(await error(mate, 'set_brand_privacy', { brand_id: 'example', private: true })).toMatch(/Only an owner can change who sees a brand/);
    expect((await must(alex, 'set_brand_privacy', { brand_id: PRIVATE_BRAND, private: false })).private).toBe(false);
    expect((await must(mate, 'get_options')).brands.map((b: { id: string }) => b.id)).toContain(PRIVATE_BRAND);
    expect((await must(alex, 'set_brand_privacy', { brand_id: PRIVATE_BRAND, private: true })).private).toBe(true);
    expect((await must(mate, 'get_options')).brands.map((b: { id: string }) => b.id)).not.toContain(PRIVATE_BRAND);

    // A teammate's brand stays shared.
    const theirs = await must(mate, 'create_brand', { name: 'Webinar Week', art_direction: 'Purple.' });
    expect(await error(alex, 'set_brand_privacy', { brand_id: theirs.id, private: true })).toMatch(/stays shared/);
  });

  it("a teammate's token can't download a private brand's sample still", async () => {
    const rel = path.join('brands', PRIVATE_BRAND, 'v1');
    mkdirSync(path.join(dataDir, rel, 'samples'), { recursive: true });
    writeFileSync(path.join(dataDir, rel, 'samples', '01.png'), readFileSync(path.join(FIXTURES, 'screenshot-1.png')));
    const [b] = await db.select().from(brands).where(eq(brands.slug, PRIVATE_BRAND));
    await db.update(brandVersions).set({ dir: rel, samples: [{ file: 'samples/01.png', label: 'Cover' }] }).where(eq(brandVersions.brandId, b.id));
    const at = (slug: string, token: string) => fetch(`${base}/api/brands/${slug}/versions/1/samples/0`, { headers: { 'Cf-Access-Jwt-Assertion': token } });
    const real = await at(PRIVATE_BRAND, serviceToken(TEAM_CLIENT));
    const missing = await at(MISSING_BRAND, serviceToken(TEAM_CLIENT));
    expect(real.status).toBe(404);
    expect(await real.text()).toBe(await missing.text());
    expect((await at(PRIVATE_BRAND, serviceToken(OWNER_CLIENT))).status).toBe(200);
  });
});
