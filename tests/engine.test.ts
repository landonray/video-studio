// The job engine against an in-memory Postgres (PGlite, no network) and the fake Mission Control.
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { copyFile, mkdir } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { PGlite } from '@electric-sql/pglite';
import { eq } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/pglite';
import { migrate } from 'drizzle-orm/pglite/migrator';
import { beforeEach, describe, expect, it } from 'vitest';
import * as schema from '../shared/schema';
import { assets, deliverables, events, requests, users } from '../shared/schema';
import type { AuthedUser } from '../server/auth';
import type { JobsConfig } from '../server/config';
import type { Db } from '../server/db';
import { JobEngine, type EngineDeps } from '../server/jobs/engine';
import { createFakeMcClient } from '../server/jobs/fake-mc';
import { writeStatusFile } from '../server/jobs/files';

const ROOT = path.join(import.meta.dirname, '..');
const VIDEO = path.join(ROOT, 'e2e', 'fixtures', 'sample-webinar.mp4');

let db: Db;
let dataDir: string;
let user: AuthedUser;
let mc: ReturnType<typeof createFakeMcClient>;
let clock: number;

function jobsConfig(over: Partial<JobsConfig> = {}): JobsConfig {
  return {
    mcEndpoint: null,
    mcToken: '',
    mcRunnerProjectId: '',
    mcFake: true,
    maxConcurrentJobs: 1,
    pollMs: 50,
    stallMs: 45 * 60_000,
    enabled: true,
    ...over,
  };
}

function engine(over: Partial<JobsConfig> = {}, deps: Partial<EngineDeps> = {}) {
  return new JobEngine({ db, dataDir, jobs: jobsConfig(over), mc, now: () => new Date(clock), log: () => undefined, ...deps });
}

beforeEach(async () => {
  const pg = new PGlite();
  db = drizzle(pg, { schema }) as unknown as Db;
  await migrate(drizzle(pg), { migrationsFolder: path.join(ROOT, 'drizzle') });
  dataDir = mkdtempSync(path.join(os.tmpdir(), 'vs-engine-'));
  mc = createFakeMcClient({ stepMs: 5 });
  clock = Date.now();
  const [u] = await db.insert(users).values({ email: 'jordan@example.com', name: 'Jordan' }).returning();
  user = { id: u.id, email: u.email, name: u.name, avatarUrl: null };
});

let seq = 0;
async function newRequest(kind: 'explainer' | 'shorts', over: Partial<typeof requests.$inferInsert> = {}) {
  const id = `req${++seq}x`;
  clock += 1000; // distinct created_at, oldest first
  await db.insert(requests).values({
    id,
    kind,
    title: `Test ${kind} ${seq}`,
    requesterId: user.id,
    brand: 'example',
    createdAt: new Date(clock),
    ...(kind === 'explainer'
      ? { message: 'Show the new forms', lengthSeconds: 15, aspect: '16:9', voiceId: 'v1', voiceName: 'Brian', script: 'Hi.', scriptMode: 'word_for_word' }
      : { guidance: 'best 2', framing: 'slides' }),
    ...over,
  });
  if (kind === 'shorts') {
    const rel = path.join('uploads', id, '01-webinar.mp4');
    await mkdir(path.join(dataDir, 'uploads', id), { recursive: true });
    await copyFile(VIDEO, path.join(dataDir, rel));
    await db.insert(assets).values({ requestId: id, purpose: 'shorts_source', originalName: 'webinar.mp4', path: rel, mimeType: 'video/mp4', sizeBytes: 1 });
  }
  return id;
}

const get = async (id: string) => (await db.select().from(requests).where(eq(requests.id, id)))[0];

/** Runs engine ticks until the request matches, like the 10-second loop would. */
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

describe('scheduler', () => {
  it('runs at most MAX_CONCURRENT_JOBS working jobs; the next starts when the slot frees up', async () => {
    const e = engine({ maxConcurrentJobs: 1 });
    const a = await newRequest('explainer');
    const b = await newRequest('explainer');
    await e.startQueued();
    expect((await get(a)).status).toBe('planning');
    expect((await get(a)).mcSessionId).toBe(`fake-${a}`);
    expect((await get(b)).status).toBe('queued');
    await e.startQueued(); // still full
    expect((await get(b)).status).toBe('queued');
    // A job waiting on people doesn't use the machine, so it frees the slot.
    await until(e, a, (r) => r.waitingFor === 'plan_approval', 'plan approval');
    await until(e, b, (r) => r.status !== 'queued', 'second job to start');
    expect(mc.sessions.size).toBe(2);
  });

  it('starts several at once when allowed', async () => {
    const e = engine({ maxConcurrentJobs: 2 });
    const ids = [await newRequest('explainer'), await newRequest('explainer'), await newRequest('explainer')];
    await e.startQueued();
    expect((await Promise.all(ids.map(get))).map((r) => r.status)).toEqual(['planning', 'planning', 'queued']);
  });

  it('survives a restart: a new engine picks up the running job from the database', async () => {
    const a = await newRequest('explainer');
    await engine().startQueued();
    const fresh = engine(); // as if the server restarted
    await until(fresh, a, (r) => r.waitingFor === 'plan_approval', 'plan approval after restart');
  });

  it('writes the brief and the start message exactly as the runner expects', async () => {
    const a = await newRequest('shorts');
    await engine().startQueued();
    const task = mc.sent[0].message;
    // Shorts work in ~/VideoStudio/jobs/<id>/ like every other kind.
    const jobDir = path.join(dataDir, 'jobs', a);
    expect(task).toContain(`KIND: shorts\nJOB_ID: ${a}\nJOB_DIR: ${jobDir}\nFRAMING: slides\n`);
    expect(task).toContain('Requested by Jordan (jordan@example.com). Guidance: best 2');
    const brief = readFileSync(path.join(jobDir, 'BRIEF.md'), 'utf8');
    // The pinned brand version's files sit in JOB_DIR/brand/ (saved brands).
    expect(brief).toContain('\nworkflow: shorts\nframing: slides\nbrand: example\nbrand_dir: brand\nbrand_version: 1\nsource: "source/01-webinar.mp4"\n');
    expect(existsSync(path.join(jobDir, 'brand', 'captions.json'))).toBe(true);
    expect(existsSync(path.join(jobDir, 'source', '01-webinar.mp4'))).toBe(true);
    expect((await get(a)).jobDir).toBe(jobDir);
  });
});

describe('approvals', () => {
  it('a double-click sends the approval once; the second gets a 409', async () => {
    const e = engine();
    const a = await newRequest('explainer');
    await until(e, a, (r) => r.waitingFor === 'plan_approval', 'plan approval');
    const results = await Promise.allSettled([
      e.act(a, user, { type: 'approve_plan' }),
      e.act(a, user, { type: 'approve_plan' }),
    ]);
    expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
    const rejected = results.find((r) => r.status === 'rejected') as PromiseRejectedResult;
    expect(rejected.reason.status).toBe(409);
    const approvals = mc.sent.filter((s) => s.message.includes('APPROVAL'));
    expect(approvals).toHaveLength(1);
    expect(approvals[0].message).toBe(`[Video Studio] APPROVAL apr-${a}-1 — Plan approved by Jordan. Build and render.`);
    const ev = await db.select().from(events).where(eq(events.requestId, a));
    expect(ev.find((x) => x.type === 'approval')?.data).toMatchObject({ approvalId: `apr-${a}-1` });
  });

  it('full explainer: plan → v1 → changes → v2 → approve → session ended and files cleaned', async () => {
    const e = engine();
    const a = await newRequest('explainer');
    await until(e, a, (r) => r.waitingFor === 'plan_approval', 'plan approval');
    await e.act(a, user, { type: 'approve_plan' });
    let r = await until(e, a, (x) => x.waitingFor === 'final_review', 'v1');
    expect(r.status).toBe('ready_for_review');
    await expect(e.act(a, user, { type: 'change_final', comment: '  ' })).rejects.toMatchObject({ status: 400 });
    await e.act(a, user, { type: 'change_final', comment: 'Bigger logo' });
    expect(mc.sent.at(-1)!.message).toBe(
      `[Video Studio] CHANGES chg-${a}-2 — Feedback from Jordan on v1:\nBigger logo\nKeep everything else. Render as v2 without touching v1.`,
    );
    r = await until(e, a, (x) => x.waitingFor === 'final_review' && (x.lastStatusJson as { status: { version: number } }).status.version === 2, 'v2');
    const dels = await db.select().from(deliverables).where(eq(deliverables.requestId, a));
    expect(dels.map((d) => d.path).sort()).toEqual([`jobs/${a}/deliverables/v1.mp4`, `jobs/${a}/deliverables/v2.mp4`]);
    expect(r.thumbnailPath).toMatch(/deliverables\/v\d\.jpg$/);

    await e.act(a, user, { type: 'approve_final' });
    expect((await get(a)).status).toBe('approved');
    expect(mc.sent.at(-1)!.message).toBe(`[Video Studio] APPROVAL apr-${a}-3 — v2 approved by Jordan. Mark the job done.`);
    r = await until(e, a, (x) => x.sessionClosedAt !== null, 'session closed');
    expect(mc.sessions.get(`fake-${a}`)!.state).toBe('ended');
    const jobDir = r.jobDir!;
    expect(existsSync(path.join(jobDir, '.hyperframes'))).toBe(false);
    expect(existsSync(path.join(jobDir, 'renders', 'video.mp4'))).toBe(false);
    for (const keep of ['BRIEF.md', 'status.json', 'renders/video-v1.mp4', 'renders/video-v2.mp4', 'deliverables/v1.mp4', 'deliverables/v2.mp4']) {
      expect(existsSync(path.join(jobDir, keep)), keep).toBe(true);
    }
    const approved = await db.select().from(deliverables).where(eq(deliverables.requestId, a));
    expect(approved.find((d) => d.version === 2)!.approved).toBe(true);
    expect(approved.find((d) => d.version === 1)!.approved).toBe(false);
  });

  it('tells the app when a video version is approved (and only then), with who approved it and through what', async () => {
    const approved: { requestId: string; version: number; email: string; via: string | null; wasApproved: boolean }[] = [];
    const e = engine({}, {
      onVideoApproved: async (x) => {
        // By now the approval is saved: the version is marked approved.
        const [d] = (await db.select().from(deliverables).where(eq(deliverables.requestId, x.requestId))).filter((d) => d.version === x.version);
        approved.push({ requestId: x.requestId, version: x.version, email: x.user.email, via: x.via, wasApproved: d.approved });
      },
    });
    const a = await newRequest('explainer');
    await until(e, a, (r) => r.waitingFor === 'plan_approval', 'plan approval');
    await e.act(a, user, { type: 'approve_plan' }, 'Zapier');
    await until(e, a, (x) => x.waitingFor === 'final_review', 'v1');
    await e.act(a, user, { type: 'change_final', comment: 'Bigger logo' });
    await until(e, a, (x) => x.waitingFor === 'final_review' && (x.lastStatusJson as { status: { version: number } }).status.version === 2, 'v2');
    expect(approved).toEqual([]);
    await e.act(a, user, { type: 'approve_final' }, 'Zapier');
    expect(approved).toEqual([{ requestId: a, version: 2, email: 'jordan@example.com', via: 'Zapier', wasApproved: true }]);
  });

  it('an approval stands even when the after-approval step breaks', async () => {
    const e = engine({}, {
      onVideoApproved: () => {
        throw new Error('the upload could not start');
      },
    });
    const a = await newRequest('explainer');
    await until(e, a, (r) => r.waitingFor === 'plan_approval', 'plan approval');
    await e.act(a, user, { type: 'approve_plan' });
    await until(e, a, (x) => x.waitingFor === 'final_review', 'v1');
    await expect(e.act(a, user, { type: 'approve_final' })).resolves.toMatchObject({ approvalId: `apr-${a}-2` });
    expect((await get(a)).status).toBe('approved');
  });

  it('shorts: unticked clips are dropped, and only the rest are delivered', async () => {
    const e = engine();
    const a = await newRequest('shorts');
    await until(e, a, (r) => r.waitingFor === 'clip_approval', 'clip approval');
    await e.act(a, user, { type: 'approve_clips', drop: ['m2', 'not-a-clip'] });
    expect(mc.sent.at(-1)!.message).toBe(`[Video Studio] APPROVAL apr-${a}-1 — Clip list approved by Jordan. Drop: m2. Cut the remaining 2 shorts.`);
    await until(e, a, (r) => r.waitingFor === 'final_review', 'shorts ready');
    const dels = await db.select().from(deliverables).where(eq(deliverables.requestId, a));
    expect(dels.map((d) => d.label).sort()).toEqual(['m1-outdated-plugins-are-a-security-risk', 'm3-fragile-tech-stacks']);
    await e.act(a, user, { type: 'approve_final' });
    const r = await until(e, a, (x) => x.sessionClosedAt !== null, 'closed');
    expect(existsSync(path.join(r.jobDir!, 'work'))).toBe(false);
    expect(existsSync(path.join(r.jobDir!, 'shorts', 'm1-outdated-plugins-are-a-security-risk.mp4'))).toBe(true);
    expect(existsSync(path.join(dataDir, 'jobs', a, 'deliverables', 'v1', 'm3-fragile-tech-stacks.mp4'))).toBe(true);
  });

  it('refuses to drop every clip', async () => {
    const e = engine();
    const a = await newRequest('shorts');
    await until(e, a, (r) => r.waitingFor === 'clip_approval', 'clip approval');
    await expect(e.act(a, user, { type: 'approve_clips', drop: ['m1', 'm2', 'm3'] })).rejects.toMatchObject({ status: 400 });
  });

  it('an action on a step that is not waiting is refused', async () => {
    const e = engine();
    const a = await newRequest('explainer');
    await expect(e.act(a, user, { type: 'approve_final' })).rejects.toMatchObject({ status: 409 });
  });
});

describe('failure, retry, cancel', () => {
  it('a reported failure → Needs attention; Retry sends CONTINUE and the job carries on', async () => {
    const e = engine();
    const a = await newRequest('explainer', { title: 'Broken one [fail]' });
    await until(e, a, (r) => r.waitingFor === 'plan_approval', 'plan');
    await e.act(a, user, { type: 'approve_plan' });
    let r = await until(e, a, (x) => x.status === 'needs_attention', 'failure');
    expect(r.error).toBe('The render crashed (simulated).');
    // It stays there: the same failed status.json is not re-reported or cleared on its own.
    await e.tick();
    expect((await get(a)).status).toBe('needs_attention');
    await e.act(a, user, { type: 'retry' });
    const sent = mc.sent.at(-1)!.message;
    expect(sent.split('\n').slice(0, 4)).toEqual(['[Video Studio] CONTINUE', 'KIND: explainer', `JOB_ID: ${a}`, `JOB_DIR: ${path.join(dataDir, 'jobs', a)}`]);
    // The plan approval was handled (it's in handled_approvals), so it isn't repeated.
    expect(sent).not.toContain('APPROVAL');
    r = await get(a);
    expect([r.status, r.error]).toEqual(['building', null]);
    await until(e, a, (x) => x.waitingFor === 'final_review', 'recovered to final review');
  });

  it('Retry names the job and repeats a change request the session never handled', async () => {
    // What happened to wz6qbfbvhe: the CHANGES arrived while the session's login had expired, Mission Control
    // revived it without its conversation, and a bare CONTINUE left it with no job and nothing to do.
    const sent: string[] = [];
    const stub = { sendMessage: async (_id: string, m: string) => void sent.push(m) } as unknown as EngineDeps['mc'];
    const e = engine({ sessionMediaHost: 'studio-host' }, { mc: stub });
    const a = await newRequest('explainer');
    const jobDir = path.join(dataDir, 'jobs', a);
    await mkdir(jobDir, { recursive: true });
    const changes = `[Video Studio] CHANGES chg-${a}-2 — Feedback from Jordan on v1:\nBigger logo\nKeep everything else. Render as v2 without touching v1.`;
    await db.insert(events).values([
      { requestId: a, type: 'approval', message: 'Jordan approved the plan.', data: { approvalId: `apr-${a}-1`, message: `[Video Studio] APPROVAL apr-${a}-1 — Plan approved by Jordan. Build and render.` } },
      { requestId: a, type: 'change_request', message: 'Jordan asked for changes to version 1: Bigger logo', data: { approvalId: `chg-${a}-2`, message: changes } },
      { requestId: a, type: 'comment', message: 'Casey: looks great', data: null },
    ]);
    const stuck = async (handled: string[]) => {
      await writeStatusFile(jobDir, { job_id: a, version: 1, stage: 'rendering', waiting: 'final_review', activity: 'Version 1 is ready for review', handled_approvals: handled });
      await db.update(requests).set({ status: 'needs_attention', error: 'Nothing has happened on this job for 45 minutes.', mcSessionId: 'session-1', jobDir }).where(eq(requests.id, a));
    };

    await stuck([`apr-${a}-1`]);
    await e.act(a, user, { type: 'retry' });
    expect(sent.at(-1)!.split('\n').slice(0, 5)).toEqual([
      '[Video Studio] CONTINUE',
      'KIND: explainer',
      `JOB_ID: ${a}`,
      `JOB_DIR: ${jobDir}`,
      'MEDIA_HOST: studio-host',
    ]);
    expect(sent.at(-1)!.endsWith(`\n\n${changes}`)).toBe(true);
    expect((await get(a)).status).toBe('building');
    const retried = (await db.select().from(events).where(eq(events.requestId, a))).filter((x) => x.type === 'status_changed').at(-1)!;
    expect((retried.data as { message: string }).message).toBe(sent.at(-1));

    // Once status.json lists the change as handled, Retry no longer repeats it.
    await stuck([`apr-${a}-1`, `chg-${a}-2`]);
    await e.act(a, user, { type: 'retry' });
    expect(sent.at(-1)).toContain(`JOB_ID: ${a}`);
    expect(sent.at(-1)).not.toContain('CHANGES');
  });

  /** A job mid-build whose session has gone quiet; the test controls Mission Control's answer and the clock. */
  async function quietBuildingJob() {
    const a = await newRequest('explainer');
    const jobDir = path.join(dataDir, 'jobs', a);
    await mkdir(jobDir, { recursive: true });
    await writeStatusFile(jobDir, { job_id: a, stage: 'building', waiting: null, activity: 'Building the frames', version: 1, handled_approvals: [] });
    await db
      .update(requests)
      .set({ status: 'building', mcSessionId: `fake-${a}`, jobDir, startedAt: new Date(clock), lastStatusAt: new Date(clock) })
      .where(eq(requests.id, a));
    const session = { id: `fake-${a}`, state: 'idle' } as unknown as Parameters<typeof mc.sessions.set>[1];
    mc.sessions.set(`fake-${a}`, session);
    return { a, session };
  }

  it('IDLE IS NOT FAILURE: idle for 40 minutes stays Building; Mission Control saying "ended" → Needs attention', async () => {
    const e = engine();
    const { a, session } = await quietBuildingJob();
    await e.tick();
    clock += 40 * 60_000;
    await e.tick();
    expect((await get(a)).status).toBe('building');
    session.state = 'ended';
    await e.tick();
    const r = await get(a);
    expect(r.status).toBe('needs_attention');
    expect(r.error).toMatch(/session stopped/);
    const ev = await db.select().from(events).where(eq(events.requestId, a));
    expect(ev.some((x) => x.type === 'error' && x.message.startsWith('Needs attention'))).toBe(true);
  });

  it('a session that just ended gets 90 seconds before it counts as a failure', async () => {
    const e = engine();
    const { a, session } = await quietBuildingJob();
    await e.tick(); // first reading of status.json
    session.state = 'ended';
    clock += 30_000;
    await e.tick();
    expect((await get(a)).status).toBe('building');
    clock += 70_000;
    await e.tick();
    expect((await get(a)).status).toBe('needs_attention');
  });

  it('45 minutes with no change while working → Needs attention', async () => {
    const e = engine();
    const { a } = await quietBuildingJob();
    await e.tick();
    clock += 46 * 60_000;
    await e.tick();
    expect((await get(a)).error).toMatch(/45 minutes/);
  });

  it('cancel ends the Mission Control session and marks the request Cancelled', async () => {
    const e = engine();
    const a = await newRequest('shorts');
    await until(e, a, (r) => r.waitingFor === 'clip_approval', 'clips');
    await e.act(a, user, { type: 'cancel' });
    const r = await get(a);
    expect(r.status).toBe('cancelled');
    expect(mc.sessions.get(`fake-${a}`)!.state).toBe('ended');
    await e.tick(); // the mirror leaves it alone
    expect((await get(a)).status).toBe('cancelled');
    await expect(e.act(a, user, { type: 'cancel' })).rejects.toMatchObject({ status: 409 });
  });

  it('cancel works on a queued request that never started', async () => {
    const e = engine();
    const a = await newRequest('explainer');
    await e.act(a, user, { type: 'cancel' });
    expect((await get(a)).status).toBe('cancelled');
    await e.startQueued();
    expect(mc.sessions.size).toBe(0);
  });
});

describe('activity feed: each happening appears once', () => {
  async function jobAt(status: Record<string, unknown>) {
    const a = await newRequest('explainer');
    const jobDir = path.join(dataDir, 'jobs', a);
    await mkdir(jobDir, { recursive: true });
    await writeStatusFile(jobDir, { job_id: a, version: 1, handled_approvals: [], waiting: null, ...status });
    await db
      .update(requests)
      .set({ status: 'rendering', mcSessionId: `fake-${a}`, jobDir, startedAt: new Date(clock), lastStatusAt: new Date(clock) })
      .where(eq(requests.id, a));
    mc.sessions.set(`fake-${a}`, { id: `fake-${a}`, state: 'running' } as unknown as Parameters<typeof mc.sessions.set>[1]);
    return { a, jobDir };
  }
  const feed = async (id: string) =>
    (await db.select().from(events).where(eq(events.requestId, id)).orderBy(events.id))
      .filter((x) => x.type === 'activity' || x.type === 'status_changed')
      .map((x) => x.message);

  it("the job's own \"ready for review\" line and the app's milestone show once (the Phase 3 smoke-run duplicate)", async () => {
    const e = engine();
    const { a, jobDir } = await jobAt({ stage: 'rendering', activity: 'Rendering version 1' });
    await e.pollActive();
    // Exactly what the real narrated-slides session wrote: no full stop; the app's milestone has one.
    await writeStatusFile(jobDir, { job_id: a, stage: 'rendering', waiting: 'final_review', activity: 'Version 1 is ready for review', version: 1, handled_approvals: [], review: {} });
    await e.pollActive();
    expect((await get(a)).waitingFor).toBe('final_review');
    expect(await feed(a)).toEqual(['Rendering version 1', 'Version 1 is ready for review']);
  });

  it('also when the session writes the line first and the wait on its next save', async () => {
    const e = engine();
    const { a, jobDir } = await jobAt({ stage: 'rendering', activity: 'Rendering version 1' });
    await e.pollActive();
    await writeStatusFile(jobDir, { job_id: a, stage: 'rendering', activity: 'Version 1 is ready for review!', version: 1, handled_approvals: [] });
    await e.pollActive();
    await writeStatusFile(jobDir, { job_id: a, stage: 'rendering', waiting: 'final_review', activity: 'Version 1 is ready for review!', version: 1, handled_approvals: [], review: {} });
    await e.pollActive();
    expect(await feed(a)).toEqual(['Rendering version 1', 'Version 1 is ready for review!']);
  });

  it('keeps genuinely different lines, and the same words again after something else happened', async () => {
    const e = engine();
    const { a, jobDir } = await jobAt({ stage: 'rendering', activity: 'Rendering version 1' });
    await e.pollActive();
    await writeStatusFile(jobDir, { job_id: a, stage: 'rendering', waiting: 'final_review', activity: 'Version 1 is ready for review', version: 1, handled_approvals: [], review: {} });
    await e.pollActive();
    // Someone asks for changes; the session says it is rendering again and comes back with v2.
    await db.insert(events).values({ requestId: a, type: 'change_request', message: 'Jordan asked for changes', actorId: user.id });
    await db.update(requests).set({ waitingFor: null, status: 'building' }).where(eq(requests.id, a));
    for (const [activity, waiting, version] of [
      ['Rendering version 2', null, 2],
      ['Version 2 is ready for review', 'final_review', 2],
    ] as const) {
      await writeStatusFile(jobDir, { job_id: a, stage: 'rendering', waiting, activity, version, handled_approvals: [], review: {} });
      await e.pollActive();
    }
    expect(await feed(a)).toEqual([
      'Rendering version 1',
      'Version 1 is ready for review',
      'Rendering version 2',
      'Version 2 is ready for review',
    ]);
  });
});

describe('editing an approved video', () => {
  const statusOf = (jobDir: string) => JSON.parse(readFileSync(path.join(jobDir, 'status.json'), 'utf8'));

  /** An explainer (or shorts) approved at v1 with its session closed and scratch cleaned. */
  async function approvedV1(e: JobEngine, kind: 'explainer' | 'shorts' = 'explainer') {
    const a = await newRequest(kind, kind === 'explainer' ? { skipStoryboard: true } : {});
    if (kind === 'shorts') {
      await until(e, a, (r) => r.waitingFor === 'clip_approval', 'clips');
      await e.act(a, user, { type: 'approve_clips', drop: ['m2'] });
    }
    await until(e, a, (r) => r.waitingFor === 'final_review', 'v1');
    await e.act(a, user, { type: 'approve_final' });
    return until(e, a, (r) => r.sessionClosedAt !== null, 'v1 closed');
  }

  it('approved v1 → change → queued → a new session makes v2 in the same folder → approve v2 → closed again', async () => {
    const e = engine();
    const before = await approvedV1(e);
    const a = before.id;
    const jobDir = before.jobDir!;
    expect(before.lastApprovalSeq).toBe(1);

    const { approvalId } = await e.act(a, user, { type: 'change_approved', comment: 'Make the logo bigger' });
    expect(approvalId).toBe(`chg-${a}-2`);
    let r = await get(a);
    expect(r.status).toBe('queued');
    expect(r.finishedAt).toBeNull();
    expect(r.sessionClosedAt).toBeNull();
    expect(r.mcSessionId).toBeNull();
    const change = `[Video Studio] CHANGES chg-${a}-2 — Feedback from Jordan on v1:\nMake the logo bigger\nKeep everything else. Render as v2 without touching v1.`;
    expect(r.revision).toMatchObject({ fromVersion: 1, toVersion: 2, approvalId: `chg-${a}-2`, message: change, requestedBy: user.id, previousSessionId: `fake-${a}` });
    const feedLines = (await db.select().from(events).where(eq(events.requestId, a))).map((x) => x.message);
    expect(feedLines).toContain('Jordan asked for changes to approved version 1: Make the logo bigger');
    // v1 stays approved and downloadable meanwhile.
    expect((await db.select().from(deliverables).where(eq(deliverables.requestId, a))).map((d) => [d.version, d.approved])).toEqual([[1, true]]);

    // What the session finds when it starts: a working status.json (so failure detection applies), not "done".
    let atStart: Record<string, unknown> | null = null;
    const start = mc.startSession.bind(mc);
    mc.startSession = async (x) => {
      atStart = statusOf(jobDir);
      return start(x);
    };
    const startedAt = Date.now();
    await e.startQueued();
    expect(atStart).toMatchObject({ stage: 'building', waiting: null, activity: 'Starting the requested changes', review: {}, version: 1, handled_approvals: [`apr-${a}-1`], error: null });
    expect(Date.parse(atStart!.updated_at as string)).toBeGreaterThanOrEqual(startedAt - 1000);
    // The approved version's files were snapshotted outside the job folder, without status.json or renders.
    const base = path.join(dataDir, '.edit-base', a, `chg-${a}-2`);
    expect(existsSync(path.join(base, 'BRIEF.md'))).toBe(true);
    expect(existsSync(path.join(base, 'brand', 'frame.md'))).toBe(true);
    for (const left of ['status.json', 'renders', 'deliverables']) expect(existsSync(path.join(base, left)), left).toBe(false);
    r = await get(a);
    expect(r.status).toBe('building');
    expect(r.mcSessionId).toBe(`fake-${a}-2`);
    const task = mc.sent.at(-1)!.message;
    expect(task).toBe(
      [
        '[Video Studio] REVISION',
        'KIND: explainer',
        `JOB_ID: ${a}`,
        `JOB_DIR: ${jobDir}`,
        'APPROVED_VERSION: 1',
        'NEW_VERSION: 2',
        '',
        `Version 1 of this job was approved and its session closed. Make version 2 with the change below. Follow "Revisions of approved videos" in this project's CLAUDE.md exactly. Start by writing status.json.`,
        '',
        change,
      ].join('\n'),
    );
    // The folder was kept, not rebuilt: v1's render and the pinned brand are still there.
    expect(existsSync(path.join(jobDir, 'renders', 'video-v1.mp4'))).toBe(true);
    expect(existsSync(path.join(jobDir, 'brand', 'frame.md'))).toBe(true);

    r = await until(e, a, (x) => x.waitingFor === 'final_review', 'v2');
    expect(statusOf(jobDir).version).toBe(2);
    expect(statusOf(jobDir).handled_approvals).toEqual([`apr-${a}-1`, `chg-${a}-2`]);
    const dels = await db.select().from(deliverables).where(eq(deliverables.requestId, a));
    expect(dels.map((d) => [d.version, d.approved]).sort()).toEqual([
      [1, true],
      [2, false],
    ]);

    await e.act(a, user, { type: 'approve_final' });
    r = await get(a);
    expect(r.status).toBe('approved');
    expect(r.revision).toBeNull();
    r = await until(e, a, (x) => x.sessionClosedAt !== null, 'v2 closed');
    expect(mc.sessions.get(`fake-${a}-2`)!.state).toBe('ended');
    expect(existsSync(path.join(dataDir, '.edit-base', a))).toBe(false); // the snapshot goes once v2 is approved
    expect(existsSync(path.join(jobDir, '.hyperframes'))).toBe(false);
    expect((await db.select().from(deliverables).where(eq(deliverables.requestId, a))).every((d) => d.approved)).toBe(true);

    // And it can be edited again: v3 from approved v2.
    await e.act(a, user, { type: 'change_approved', comment: 'Shorter ending' });
    expect((await get(a)).revision).toMatchObject({ fromVersion: 2, toVersion: 3 });
  });

  it('shorts: per-clip changes re-cut and report v2', async () => {
    const e = engine();
    const a = (await approvedV1(e, 'shorts')).id;
    await e.act(a, user, { type: 'change_approved', perClip: { 'm1-outdated-plugins-are-a-security-risk': 'start later' } });
    expect((await get(a)).revision!.message).toBe(
      `[Video Studio] CHANGES chg-${a}-3 — Feedback from Jordan on the shorts (v1):\n- m1-outdated-plugins-are-a-security-risk: start later\nRedo only the shorts named above; keep the others as they are.`,
    );
    await until(e, a, (r) => r.waitingFor === 'final_review', 'shorts v2');
    expect(mc.sent.find((m) => m.message.startsWith('[Video Studio] REVISION'))!.message).toContain('KIND: shorts\n');
    const v2 = await db.select().from(deliverables).where(eq(deliverables.requestId, a));
    expect(v2.filter((d) => d.version === 2).map((d) => d.label).sort()).toEqual(['m1-outdated-plugins-are-a-security-risk', 'm3-fragile-tech-stacks']);
  });

  it('refuses: not approved, still wrapping up, files gone, brand jobs, empty changes, and a second click', async () => {
    const e = engine();
    const queued = await newRequest('explainer');
    await expect(e.act(queued, user, { type: 'change_approved', comment: 'x' })).rejects.toMatchObject({ status: 409 });

    // Approved a moment ago: the session hasn't been closed yet.
    const b = await newRequest('explainer', { skipStoryboard: true });
    await until(e, b, (r) => r.waitingFor === 'final_review', 'v1');
    await e.act(b, user, { type: 'approve_final' });
    await expect(e.act(b, user, { type: 'change_approved', comment: 'x' })).rejects.toMatchObject({
      status: 409,
      message: 'Just approved and still wrapping up. Try again in a couple of minutes.',
    });
    const closed = await until(e, b, (r) => r.sessionClosedAt !== null, 'closed');
    await expect(e.act(b, user, { type: 'change_approved', comment: '  ' })).rejects.toMatchObject({ status: 400 });

    // Two clicks at once: one edit.
    const results = await Promise.allSettled([
      e.act(b, user, { type: 'change_approved', comment: 'One' }),
      e.act(b, user, { type: 'change_approved', comment: 'Two' }),
    ]);
    expect(results.filter((x) => x.status === 'fulfilled')).toHaveLength(1);
    expect(results.filter((x) => x.status === 'rejected')[0]).toMatchObject({ reason: { status: 409 } });

    // The working files were deleted by hand.
    await e.act(b, user, { type: 'cancel' }); // cancels just b's edit
    const c = (await approvedV1(e)).id;
    const { rm } = await import('node:fs/promises');
    await rm((await get(c)).jobDir!, { recursive: true, force: true });
    await expect(e.act(c, user, { type: 'change_approved', comment: 'x' })).rejects.toMatchObject({
      status: 409,
      message: "This video's working files are no longer on the Mac, so it can't be edited. Make a new request.",
    });
    expect(closed.status).toBe('approved');

    // Brand jobs have their own Edit.
    const brandJob = `brj${++seq}x`;
    await db.insert(requests).values({ id: brandJob, kind: 'brand', title: 'Brand', requesterId: user.id, brand: 'example', status: 'approved', sessionClosedAt: new Date(clock) });
    await expect(e.act(brandJob, user, { type: 'change_approved', comment: 'x' })).rejects.toMatchObject({ status: 409, message: expect.stringContaining('press Edit') });
  });

  it('cancelling the edit puts the request back to approved with v1, and ends the edit session', async () => {
    const e = engine();
    const a = (await approvedV1(e)).id;
    await e.act(a, user, { type: 'change_approved', comment: 'Bigger logo' });
    await e.startQueued();
    expect((await get(a)).status).toBe('building');
    await e.act(a, user, { type: 'cancel' });
    const r = await get(a);
    expect(r.status).toBe('approved');
    expect(r.revision).toBeNull();
    expect(r.sessionClosedAt).not.toBeNull();
    expect(mc.sessions.get(`fake-${a}-2`)!.state).toBe('ended');
    const last = (await db.select().from(events).where(eq(events.requestId, a))).at(-1)!;
    expect(last.message).toBe('Jordan cancelled the edit. Version 1 is still the approved one.');
    await e.tick();
    expect((await get(a)).status).toBe('approved');
    // A later edit never reuses a version number the cancelled one may have rendered.
    await writeStatusFile(r.jobDir!, { ...statusOf(r.jobDir!), version: 2 });
    await e.act(a, user, { type: 'change_approved', comment: 'Try again' });
    expect((await get(a)).revision).toMatchObject({ fromVersion: 1, toVersion: 3 });
    // Cancelling a request that was never edited still cancels it for good.
    const fresh = await newRequest('explainer');
    await e.act(fresh, user, { type: 'cancel' });
    expect((await get(fresh)).status).toBe('cancelled');
  });

  it('cancelling mid-edit puts back exactly the approved files; renders and deliverables stay; the snapshot goes', async () => {
    const e = engine();
    const r1 = await approvedV1(e);
    const a = r1.id;
    const job = (rel: string) => path.join(r1.jobDir!, rel);
    const put = (rel: string, text: string) => {
      mkdirSync(path.dirname(job(rel)), { recursive: true });
      writeFileSync(job(rel), text);
    };
    put('SCRIPT.md', 'approved script');
    put('talk-track.json', '{"slides":[{"slide":1,"text":"approved"}]}');
    put('shorts/m2-the-cut.mp4', 'approved cut');
    put('audio/vo-01.json', '{"frame":1}');
    const delivered = readFileSync(path.join(dataDir, 'jobs', a, 'deliverables', 'v1.mp4'));

    await e.act(a, user, { type: 'change_approved', comment: 'Bigger logo' });
    await e.startQueued();
    // What the edit's session does before it is cancelled (written in place, like ffmpeg and the voice script).
    put('SCRIPT.md', 'edited script');
    put('talk-track.json', '{"slides":[{"slide":1,"text":"edited"}]}');
    put('shorts/m2-the-cut.mp4', 're-cut');
    put('audio/vo-07.json', '{"frame":7}');
    put('renders/video-v7.mp4', 'a versioned render'); // (a number the fake session never writes)
    const base = path.join(dataDir, '.edit-base', a, `chg-${a}-2`);
    expect(readFileSync(path.join(base, 'SCRIPT.md'), 'utf8')).toBe('approved script'); // a clone, never a hard link

    await e.act(a, user, { type: 'cancel' });
    expect(readFileSync(job('SCRIPT.md'), 'utf8')).toBe('approved script');
    expect(readFileSync(job('talk-track.json'), 'utf8')).toBe('{"slides":[{"slide":1,"text":"approved"}]}');
    expect(readFileSync(job('shorts/m2-the-cut.mp4'), 'utf8')).toBe('approved cut');
    expect(existsSync(job('audio/vo-01.json'))).toBe(true);
    expect(existsSync(job('audio/vo-07.json'))).toBe(false);
    expect(readFileSync(job('renders/video-v7.mp4'), 'utf8')).toBe('a versioned render');
    expect(readFileSync(path.join(dataDir, 'jobs', a, 'deliverables', 'v1.mp4')).equals(delivered)).toBe(true);
    expect(existsSync(job('BRIEF.md'))).toBe(true);
    expect(existsSync(job('status.json'))).toBe(true);
    expect(existsSync(path.join(dataDir, '.edit-base', a))).toBe(false);
  });

  it('Retry after the edit failed to start re-queues it and starts the same edit again', async () => {
    const e = engine();
    const a = (await approvedV1(e)).id;
    await e.act(a, user, { type: 'change_approved', comment: 'Bigger logo' });
    const start = mc.startSession.bind(mc);
    mc.startSession = async () => {
      throw new Error('runner project missing');
    };
    await e.startQueued();
    let r = await get(a);
    expect(r.status).toBe('needs_attention');
    expect(r.mcSessionId).toBeNull();
    // The failed start already took its snapshot; whatever happens in the folder meanwhile, a Retry keeps it.
    const base = path.join(dataDir, '.edit-base', a, `chg-${a}-2`);
    const snapBrief = readFileSync(path.join(base, 'BRIEF.md'), 'utf8');
    writeFileSync(path.join(r.jobDir!, 'BRIEF.md'), 'changed after the failed start');
    mc.startSession = start;
    await e.act(a, user, { type: 'retry' });
    expect((await get(a)).status).toBe('queued');
    await e.startQueued();
    r = await get(a);
    expect(r.status).toBe('building');
    expect(mc.sent.at(-1)!.message).toContain(`[Video Studio] CHANGES chg-${a}-2 — `);
    expect(readFileSync(path.join(base, 'BRIEF.md'), 'utf8')).toBe(snapBrief);
    await until(e, a, (x) => x.waitingFor === 'final_review', 'v2 after retry');
  });
});
