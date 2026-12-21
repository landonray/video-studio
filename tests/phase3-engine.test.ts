// Phase 3 job behaviour against an in-memory Postgres (PGlite) and the fake Mission Control:
// narrated slides end to end, Slack posts at every milestone (spec test 8, through a real local
// webhook server), and the spending / runaway / disk alerts.
import { existsSync, mkdtempSync, readFileSync } from 'node:fs';
import { copyFile, mkdir } from 'node:fs/promises';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { PGlite } from '@electric-sql/pglite';
import { eq } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/pglite';
import { migrate } from 'drizzle-orm/pglite/migrator';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import * as schema from '../shared/schema';
import { alerts, assets, events, requests, users } from '../shared/schema';
import type { AuthedUser } from '../server/auth';
import type { JobsConfig } from '../server/config';
import type { Db } from '../server/db';
import type { ElevenLabs, Usage } from '../server/elevenlabs';
import { AlertMonitor, listOpenAlerts, RUNAWAY_MS } from '../server/jobs/alerts';
import { JobEngine } from '../server/jobs/engine';
import { createFakeMcClient } from '../server/jobs/fake-mc';
import { createSlackNotifier, type Notifier } from '../server/notify';

const ROOT = path.join(import.meta.dirname, '..');
const SLIDE = path.join(ROOT, 'e2e', 'fixtures', 'screenshot-1.png');
const PUBLIC = 'https://video.example.test';

// A local stand-in for Slack's incoming webhook: records every post.
let slackServer: http.Server;
let slackUrl: string;
let posts: string[] = [];
beforeAll(async () => {
  slackServer = http.createServer((req, res) => {
    let body = '';
    req.on('data', (c) => (body += c));
    req.on('end', () => {
      posts.push(JSON.parse(body).text);
      res.end('ok');
    });
  });
  await new Promise<void>((r) => slackServer.listen(0, '127.0.0.1', r));
  slackUrl = `http://127.0.0.1:${(slackServer.address() as AddressInfo).port}/hook`;
});
afterAll(() => slackServer.close());

let db: Db;
let dataDir: string;
let user: AuthedUser;
let mc: ReturnType<typeof createFakeMcClient>;
let notifier: Notifier;
let clock: number;
let usage: Usage;
const fakeEleven: ElevenLabs = {
  configured: true,
  voices: async () => ({ voices: [], error: null }),
  usage: async () => ({ ...usage }),
};

function jobsConfig(): JobsConfig {
  return {
    mcEndpoint: null,
    mcToken: '',
    mcRunnerProjectId: '',
    mcFake: true,
    maxConcurrentJobs: 1,
    pollMs: 50,
    stallMs: 45 * 60_000,
    enabled: true,
  };
}

function monitor(over: { freeBytes?: number } = {}) {
  return new AlertMonitor({
    db,
    notifier,
    elevenLabs: fakeEleven,
    dataDir,
    publicUrl: PUBLIC,
    diskAlertBytes: 50 * 1024 ** 3,
    now: () => new Date(clock),
    log: () => undefined,
    diskFree: async () => over.freeBytes ?? 500 * 1024 ** 3,
  });
}

function engine(alertMonitor: AlertMonitor | null = null) {
  return new JobEngine({
    db,
    dataDir,
    jobs: jobsConfig(),
    mc,
    now: () => new Date(clock),
    log: () => undefined,
    notifier,
    alerts: alertMonitor,
    publicUrl: PUBLIC,
  });
}

beforeEach(async () => {
  const pg = new PGlite();
  db = drizzle(pg, { schema }) as unknown as Db;
  await migrate(drizzle(pg), { migrationsFolder: path.join(ROOT, 'drizzle') });
  dataDir = mkdtempSync(path.join(os.tmpdir(), 'vs-phase3-'));
  mc = createFakeMcClient({ stepMs: 5 });
  posts = [];
  notifier = createSlackNotifier({ webhookUrl: slackUrl, log: () => undefined });
  clock = Date.now();
  usage = { count: 1000, limit: 300_000, resetUnix: 1793568876, tier: 'creator' };
  const [u] = await db.insert(users).values({ email: 'taylor@example.com', name: 'Taylor' }).returning();
  user = { id: u.id, email: u.email, name: u.name, avatarUrl: null };
});

let seq = 0;
async function newSlidesRequest(over: Partial<typeof requests.$inferInsert> = {}) {
  const id = `slides${++seq}x`;
  clock += 1000;
  await db.insert(requests).values({
    id,
    kind: 'narrated_slides',
    title: `Deck ${seq}`,
    requesterId: user.id,
    brand: 'example',
    look: 'exact',
    aspect: '16:9',
    voiceId: 'EXAVITQu4vr4xnSDxMaL',
    voiceName: 'Sarah',
    captions: false,
    music: true,
    talkTrack: [
      { slide: 1, text: 'Welcome.' },
      { slide: 2, text: 'First, capture every lead.' },
      { slide: 3, text: '' },
    ],
    createdAt: new Date(clock),
    ...over,
  });
  await mkdir(path.join(dataDir, 'uploads', id, 'slides'), { recursive: true });
  for (const n of [1, 2, 3]) {
    const rel = path.join('uploads', id, 'slides', `0${n}.png`);
    await copyFile(SLIDE, path.join(dataDir, rel));
    await db.insert(assets).values({ requestId: id, purpose: 'slide_image', originalName: `Slide ${n}`, path: rel, mimeType: 'image/png', sizeBytes: 1 });
  }
  return id;
}

const get = async (id: string) => (await db.select().from(requests).where(eq(requests.id, id)))[0];

async function until(e: JobEngine, id: string, pred: (r: schema.VideoRequest) => boolean, what: string) {
  for (let i = 0; i < 200; i++) {
    await e.tick();
    const r = await get(id);
    if (pred(r)) return r;
    await new Promise((res) => setTimeout(res, 15));
  }
  const r = await get(id);
  throw new Error(`timed out waiting for ${what}; status=${r.status} waiting=${r.waitingFor} error=${r.error}`);
}

const version = (r: schema.VideoRequest) => (r.lastStatusJson as { status: { version: number } } | null)?.status.version;

describe('narrated slides', () => {
  it('writes slides, talk-track.json and a narrated-slides BRIEF.md, and goes straight to final review', async () => {
    const e = engine();
    const a = await newSlidesRequest();
    await e.startQueued();
    const r = await get(a);
    const jobDir = path.join(dataDir, 'jobs', a);
    expect(r.jobDir).toBe(jobDir);
    expect(mc.sent[0].message).toContain(`KIND: narrated-slides\nJOB_ID: ${a}\nJOB_DIR: ${jobDir}\n`);
    for (const f of ['slides/01.png', 'slides/02.png', 'slides/03.png']) expect(existsSync(path.join(jobDir, f)), f).toBe(true);
    expect(JSON.parse(readFileSync(path.join(jobDir, 'talk-track.json'), 'utf8')).slides[1]).toEqual({
      slide: 2,
      image: 'slides/02.png',
      text: 'First, capture every lead.',
    });
    const brief = readFileSync(path.join(jobDir, 'BRIEF.md'), 'utf8');
    for (const line of ['workflow: narrated-slides', 'voice_id: EXAVITQu4vr4xnSDxMaL', 'voice_model: eleven_v4', 'aspect: 1920x1080', 'slides: 3', 'captions: no', 'music: yes']) {
      expect(brief).toContain(line);
    }
    // No plan stop: the first wait is the final review.
    const waits: (string | null)[] = [];
    await until(e, a, (x) => (waits.push(x.waitingFor), x.waitingFor === 'final_review'), 'v1');
    expect(waits.filter(Boolean)).not.toContain('plan_approval');
  });

  it('a change to slide 2 sends only that slide, updates the talk track, and produces v2', async () => {
    const e = engine();
    const a = await newSlidesRequest();
    await until(e, a, (r) => r.waitingFor === 'final_review', 'v1');
    await expect(e.act(a, user, { type: 'change_final', slides: { '2': 'First, capture every lead.' } })).rejects.toMatchObject({ status: 400 }); // unchanged text, no note
    await expect(e.act(a, user, { type: 'change_final', slides: { '9': 'Nope' } })).rejects.toMatchObject({ status: 400 });
    await e.act(a, user, { type: 'change_final', slides: { '2': 'First, capture every single lead.' } });
    expect(mc.sent.at(-1)!.message).toBe(
      `[Video Studio] CHANGES chg-${a}-1 — Feedback from Taylor on v1:\n- Slide 2, new narration: "First, capture every single lead."\nUpdate talk-track.json for that slide, regenerate only its narration, keep every other slide's audio, re-time and render as v2 without touching v1.`,
    );
    expect((await get(a)).talkTrack!.map((t) => t.text)).toEqual(['Welcome.', 'First, capture every single lead.', '']);
    const r = await until(e, a, (x) => x.waitingFor === 'final_review' && version(x) === 2, 'v2');
    // The (fake) session applied the change to talk-track.json, as the runner rules say.
    const track = JSON.parse(readFileSync(path.join(r.jobDir!, 'talk-track.json'), 'utf8')).slides;
    expect(track.map((t: { text: string }) => t.text)).toEqual(['Welcome.', 'First, capture every single lead.', '']);
    const ev = await db.select().from(events).where(eq(events.requestId, a));
    expect(ev.find((x) => x.type === 'change_request')!.message).toBe('Taylor asked for changes to version 1: slide 2 now says “First, capture every single lead.”');
  });

  it('"Redesign in motion" runs the explainer flow with the slides as assets and the talk track read verbatim', async () => {
    const e = engine();
    const a = await newSlidesRequest({ look: 'redesign' });
    await e.startQueued();
    const jobDir = path.join(dataDir, 'jobs', a);
    expect(mc.sent[0].message).toContain('KIND: explainer\n');
    const brief = readFileSync(path.join(jobDir, 'BRIEF.md'), 'utf8');
    expect(brief).toContain('workflow: product-launch-video');
    expect(brief).toContain('vo_mode: verbatim');
    expect(brief).toContain('storyboard: yes');
    expect(brief).toContain('- assets/01.png');
    expect(readFileSync(path.join(jobDir, 'user_script.txt'), 'utf8')).toBe('Welcome.\n\nFirst, capture every lead.\n');
    expect(existsSync(path.join(jobDir, 'talk-track.json'))).toBe(true);
    await until(e, a, (r) => r.waitingFor === 'plan_approval', 'storyboard stop');
  });
});

describe('Slack (spec test 8)', () => {
  it('posts, naming the requester and linking the request, for ready for review, approval waits, needs attention and approved', async () => {
    const e = engine();
    const a = await newSlidesRequest({ title: 'Q4 deck <launch>' });
    await until(e, a, (r) => r.waitingFor === 'final_review', 'v1');
    await e.act(a, user, { type: 'approve_final' });
    // An explainer: plan approval wait. A "[fail]" title makes the fake session fail once.
    const b = `exp${++seq}x`;
    clock += 1000;
    await db.insert(requests).values({
      id: b, kind: 'explainer', title: 'Nova teaser [fail]', requesterId: user.id, brand: 'example', message: 'm', lengthSeconds: 15, aspect: '16:9', voiceId: 'v', script: 'Hi.', scriptMode: 'word_for_word', createdAt: new Date(clock),
    });
    await until(e, b, (r) => r.waitingFor === 'plan_approval', 'plan');
    await e.act(b, user, { type: 'approve_plan' });
    await until(e, b, (r) => r.status === 'needs_attention', 'failure');
    await notifier.flush();
    const link = `<${PUBLIC}/requests/${a}|Q4 deck &lt;launch&gt;>`;
    expect(posts).toContain(`${link} (requested by Taylor): version 1 is ready for review.`);
    expect(posts).toContain(`${link} (requested by Taylor): approved by Taylor (version 1).`);
    expect(posts).toContain(`<${PUBLIC}/requests/${b}|Nova teaser [fail]> (requested by Taylor): the script and storyboard are waiting for approval.`);
    expect(posts).toContain(`<${PUBLIC}/requests/${b}|Nova teaser [fail]> (requested by Taylor): needs attention: The render crashed (simulated).`);
    // Each milestone is posted once, not on every poll.
    expect(posts.filter((p) => p.endsWith('ready for review.'))).toHaveLength(1);
  });

  it('without a webhook it logs the would-be post and carries on', async () => {
    const logged: string[] = [];
    const n = createSlackNotifier({ webhookUrl: null, log: (m) => logged.push(m) });
    n.post('hello');
    await n.flush();
    expect(logged).toEqual(['[slack] SLACK_WEBHOOK_URL not set; would post: hello']);
  });

  it('a Slack outage never throws', async () => {
    const logged: string[] = [];
    const n = createSlackNotifier({ webhookUrl: 'http://127.0.0.1:1/nothing-here', log: (m) => logged.push(m) });
    n.post('hello');
    await n.flush();
    expect(logged[0]).toMatch(/^\[slack\] post failed/);
  });
});

describe('alerts', () => {
  it('usage thresholds fire once per billing period, posting only the highest newly crossed', async () => {
    const m = monitor();
    usage.count = 100_000; // 33%
    await m.checkUsage();
    expect(await db.select().from(alerts)).toHaveLength(0);
    usage.count = 250_000; // 83%: 50 and 80 crossed at once
    await m.checkUsage();
    await m.checkUsage(); // again: nothing new
    await notifier.flush();
    expect(posts).toEqual([
      ':warning: ElevenLabs credits: 80% of this month\'s plan is used (250,000 of 300,000 credits, resets 2026-11-01). Nothing is blocked; this is a heads-up.',
    ]);
    const open = await listOpenAlerts(db, new Date(clock));
    expect(open.map((a) => a.dedupeKey)).toEqual(['elevenlabs_usage:1793568876:80']); // 50% recorded silently
    usage.count = 300_000;
    await m.checkUsage();
    // A new billing period starts the thresholds over.
    usage = { count: 160_000, limit: 300_000, resetUnix: 1796160876, tier: 'creator' };
    await m.checkUsage();
    await notifier.flush();
    expect(posts).toHaveLength(3);
    expect(posts[1]).toContain('100% of this month');
    expect(posts[2]).toContain('50% of this month');
  });

  it('a single job over 10% of the monthly credits alerts once, measured from its start', async () => {
    const m = monitor();
    const e = engine(m);
    const a = await newSlidesRequest();
    await e.startQueued();
    expect((await get(a)).elevenlabsStart).toEqual({ count: 1000, resetUnix: 1793568876 });
    usage.count = 1000 + 25_000; // 8.3%: below
    await m.jobCheckpoint(a);
    usage.count = 1000 + 31_000; // 10.3%
    await m.jobCheckpoint(a);
    await m.jobCheckpoint(a);
    await notifier.flush();
    const jobPosts = posts.filter((p) => p.includes('on its own'));
    expect(jobPosts).toEqual([
      `:warning: <${PUBLIC}/requests/${a}|Deck ${seq}> (requested by Taylor) used 10% of this month's ElevenLabs credits on its own (31,000 credits). Nothing is blocked.`,
    ]);
    const [row] = await db.select().from(alerts).where(eq(alerts.kind, 'elevenlabs_job'));
    expect(row.message).toBe(`“Deck ${seq}” (requested by Taylor) used 10% of this month's ElevenLabs credits on its own (31,000 credits). Nothing is blocked.`);
    expect(row.sentAt).not.toBeNull();
  });

  it('runaway: a job working for more than 3 hours straight alerts once', async () => {
    const m = monitor();
    const a = await newSlidesRequest({ status: 'building' });
    await m.checkRunaway(); // starts the clock
    expect((await get(a)).workingSince).not.toBeNull();
    clock += RUNAWAY_MS - 60_000;
    await m.checkRunaway();
    clock += 2 * 60_000;
    await m.checkRunaway();
    await m.checkRunaway();
    await notifier.flush();
    expect(posts.filter((p) => p.includes('has been working for over 3 hours'))).toHaveLength(1);
    // Waiting on people resets the clock.
    await db.update(requests).set({ status: 'ready_for_review' }).where(eq(requests.id, a));
    await m.checkRunaway();
    expect((await get(a)).workingSince).toBeNull();
  });

  it('disk: a new day\'s warning replaces the older one on the banner', async () => {
    await monitor({ freeBytes: 47 * 1024 ** 3 }).checkDisk();
    const [first] = (await listOpenAlerts(db)).filter((a) => a.kind === 'disk_space');
    await db.update(alerts).set({ dedupeKey: 'disk_space:2000-01-01' }).where(eq(alerts.id, first.id)); // yesterday's
    await monitor({ freeBytes: 42 * 1024 ** 3 }).checkDisk();
    const open = (await listOpenAlerts(db)).filter((a) => a.kind === 'disk_space');
    expect(open).toHaveLength(1);
    expect(open[0].message).toContain('42 GB');
  });

  it('disk: under 50 GB free alerts at most once a day; never throws', async () => {
    await monitor({ freeBytes: 42 * 1024 ** 3 }).checkDisk();
    await monitor({ freeBytes: 41 * 1024 ** 3 }).checkDisk();
    await monitor({ freeBytes: 400 * 1024 ** 3 }).checkDisk();
    await notifier.flush();
    expect(posts).toEqual([
      ':warning: Free disk space on the Mac Studio is down to 42 GB (the alert is set at 50 GB). Webinar uploads and renders are large; approved jobs\' working files are already cleared.',
    ]);
    // Space back above the line clears the warning from the banner.
    expect((await listOpenAlerts(db)).filter((a) => a.kind === 'disk_space')).toHaveLength(0);
    const broken = new AlertMonitor({
      db, notifier, elevenLabs: { configured: true, voices: async () => ({ voices: [], error: null }), usage: async () => { throw new Error('down'); } },
      dataDir, publicUrl: PUBLIC, diskAlertBytes: 1, log: () => undefined, diskFree: async () => { throw new Error('no disk'); },
    });
    await expect(broken.quickChecks()).resolves.toBeUndefined();
    await expect(broken.checkUsage()).resolves.toBeUndefined();
    await expect(broken.jobCheckpoint('nope')).resolves.toBeUndefined();
  });
});
