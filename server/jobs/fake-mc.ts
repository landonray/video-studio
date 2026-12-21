// TEST-ONLY fake Mission Control (MC_FAKE=1, refused in production by loadConfig). It plays the
// job session: it reads the start message and the relayed approvals exactly as a real session
// would, and writes status.json plus fixture files the way runner/CLAUDE.md says a session does.
// Titles containing "[fail]" make the build fail once; "[question]" makes the plan stop ask a question.

import { copyFile, mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { writeStatusFile } from './files.js';
import type { McClient, McSessionState } from './mc.js';

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const FIXTURES = {
  script: path.join(REPO, 'tests', 'fixtures', 'phase0', 'explainer', 'SCRIPT.md'),
  storyboard: path.join(REPO, 'tests', 'fixtures', 'phase0', 'explainer', 'STORYBOARD.md'),
  transcript: path.join(REPO, 'tests', 'fixtures', 'shorts', 'transcript.json'),
  moments: path.join(REPO, 'tests', 'fixtures', 'shorts', 'moments.json'),
  video: path.join(REPO, 'e2e', 'fixtures', 'sample-webinar.mp4'),
  stills: [path.join(REPO, 'e2e', 'fixtures', 'screenshot-1.png'), path.join(REPO, 'e2e', 'fixtures', 'screenshot-2.png')],
};
const SAMPLE_NAMES = ['01-cover.png', '02-data.png', '03-quote.png', '04-cta.png'];

interface FakeSession {
  id: string;
  kind: 'explainer' | 'shorts' | 'narrated-slides' | 'brand';
  jobId: string;
  jobDir: string;
  state: McSessionState;
  version: number;
  handled: string[];
  failOnce: boolean;
  askOnce: boolean;
  /** Short names currently in moments.json (shorts). */
  moments: { id: string; title: string }[];
}

export interface FakeMcOptions {
  /** Delay between simulated steps. */
  stepMs?: number;
}

export function createFakeMcClient(opts: FakeMcOptions = {}): McClient & { sessions: Map<string, FakeSession>; sent: { sessionId: string; message: string }[] } {
  const stepMs = opts.stepMs ?? 600;
  const sessions = new Map<string, FakeSession>();
  const sent: { sessionId: string; message: string }[] = [];
  const pause = () => new Promise((r) => setTimeout(r, stepMs));

  async function status(s: FakeSession, fields: Record<string, unknown>) {
    if (s.state === 'ended') return;
    await writeStatusFile(s.jobDir, {
      job_id: s.jobId,
      waiting: null,
      review: {},
      version: s.version,
      handled_approvals: s.handled,
      error: null,
      ...fields,
    });
  }

  async function plan(s: FakeSession) {
    await status(s, { stage: 'planning', activity: 'Writing the script and storyboard' });
    await pause();
    if (s.askOnce) {
      s.askOnce = false;
      await status(s, { stage: 'planning', waiting: 'question', activity: 'Has a question', review: { question: 'Should the video mention pricing?' } });
      return;
    }
    const brief = await readFile(path.join(s.jobDir, 'BRIEF.md'), 'utf8');
    if (/^storyboard: no$/m.test(brief)) return build(s);
    await copyFile(FIXTURES.script, path.join(s.jobDir, 'SCRIPT.md'));
    await copyFile(FIXTURES.storyboard, path.join(s.jobDir, 'STORYBOARD.md'));
    await status(s, {
      stage: 'planning',
      waiting: 'plan_approval',
      activity: 'The script and storyboard are ready',
      review: { script: path.join(s.jobDir, 'SCRIPT.md'), storyboard: path.join(s.jobDir, 'STORYBOARD.md') },
    });
  }

  async function build(s: FakeSession) {
    await status(s, { stage: 'building', activity: s.kind === 'shorts' ? 'Cutting the shorts' : 'Building the frames' });
    await pause();
    if (s.failOnce) {
      s.failOnce = false;
      await status(s, { stage: 'failed', activity: 'Stopped', error: 'The render crashed (simulated).' });
      return;
    }
    await status(s, { stage: 'rendering', activity: 'Rendering the final video' });
    await pause();
    if (s.kind !== 'shorts') {
      const out = path.join(s.jobDir, 'renders', `video-v${s.version}.mp4`);
      await mkdir(path.dirname(out), { recursive: true });
      await copyFile(FIXTURES.video, out);
      await copyFile(FIXTURES.video, path.join(s.jobDir, 'renders', 'video.mp4'));
      await mkdir(path.join(s.jobDir, '.hyperframes', 'frame-packets'), { recursive: true });
      await writeFile(path.join(s.jobDir, '.hyperframes', 'frame-packets', '01.md'), 'scratch');
      await status(s, {
        stage: 'rendering',
        waiting: 'final_review',
        activity: `Version ${s.version} is ready`,
        review: { video: out, duration_seconds: 3 },
      });
    } else {
      const shorts = path.join(s.jobDir, 'shorts');
      await mkdir(shorts, { recursive: true });
      await mkdir(path.join(s.jobDir, 'work', 'shorts', 'm1'), { recursive: true });
      await writeFile(path.join(s.jobDir, 'work', 'shorts', 'm1', 'captions.mov'), 'scratch');
      const videos: string[] = [];
      for (const m of s.moments) {
        const slug = m.title.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '');
        const f = path.join(shorts, `${m.id}-${slug}.mp4`);
        await copyFile(FIXTURES.video, f);
        videos.push(f);
      }
      await status(s, {
        stage: 'cutting',
        waiting: 'final_review',
        activity: `${videos.length} shorts are ready`,
        review: { videos, duration_seconds: videos.map(() => 3) },
      });
    }
  }

  /** A brand job, like runner/CLAUDE.md "Brands": brand/frame.md + captions.json, then four sample stills. */
  async function brandSamples(s: FakeSession) {
    await status(s, { stage: 'building', activity: 'Working out the colours, type and logo' });
    const dir = path.join(s.jobDir, 'brand');
    await mkdir(dir, { recursive: true });
    const brief = await readFile(path.join(s.jobDir, 'BRIEF.md'), 'utf8');
    const name = /^brand_name: (.+)$/m.exec(brief)?.[1] ?? '"Brand"';
    await writeFile(path.join(dir, 'frame.md'), `---\nname: ${name} — Frame (round ${s.version})\ncolors:\n  primary: "#1A7CFF"\n---\n\n# ${JSON.parse(name)}\n`);
    await writeFile(path.join(dir, 'captions.json'), JSON.stringify({ font: 'Inter-800.woff2', text: '#FFFFFF', highlight: '#1A7CFF', fixes: {} }));
    await writeFile(path.join(dir, 'NOTES.md'), `Fake samples, round ${s.version}.`);
    await pause();
    if (s.failOnce) {
      s.failOnce = false;
      await status(s, { stage: 'failed', activity: 'Stopped', error: 'The sample render crashed (simulated).' });
      return;
    }
    const out = path.join(s.jobDir, 'samples', `v${s.version}`);
    await mkdir(out, { recursive: true });
    const samples: string[] = [];
    for (const [i, n] of SAMPLE_NAMES.entries()) {
      await copyFile(FIXTURES.stills[i % 2], path.join(out, n));
      samples.push(path.join(out, n));
    }
    await status(s, {
      stage: 'rendering',
      waiting: 'final_review',
      activity: `Sample frames (round ${s.version}) are ready`,
      review: { samples, brand: dir },
    });
  }

  async function select(s: FakeSession) {
    await status(s, { stage: 'transcribing', activity: 'Transcribing the recording' });
    await copyFile(FIXTURES.transcript, path.join(s.jobDir, 'transcript.json'));
    await pause();
    const moments = path.join(s.jobDir, 'moments.json');
    await copyFile(FIXTURES.moments, moments);
    s.moments = (JSON.parse(await readFile(moments, 'utf8')).moments as { id: string; title: string }[]).map((m) => ({ id: m.id, title: m.title }));
    await status(s, { stage: 'selecting', waiting: 'clip_approval', activity: `Picked ${s.moments.length} moments`, review: { moments } });
  }

  async function onMessage(s: FakeSession, message: string) {
    if (message.startsWith('[Video Studio] CONTINUE')) {
      s.state = 'idle';
      return s.kind === 'brand' ? brandSamples(s) : build(s);
    }
    const m = /^\[Video Studio\] (APPROVAL|CHANGES|ANSWER) (\S+) — ([\s\S]*)$/.exec(message);
    if (!m) return;
    const [, kind, id, body] = m;
    if (s.handled.includes(id)) return; // duplicate delivery: ignore, exactly as the runner rules say
    s.handled.push(id);
    const current = JSON.parse(await readFile(path.join(s.jobDir, 'status.json'), 'utf8')) as { waiting: string | null };
    const waiting = current.waiting;
    if (kind === 'ANSWER') return plan(s);
    if (waiting === 'plan_approval') return kind === 'APPROVAL' ? build(s) : plan(s);
    if (waiting === 'clip_approval') {
      if (kind === 'CHANGES') return select(s);
      const drop = /Drop: ([^.]+)\./.exec(body)?.[1] ?? 'none';
      const dropped = drop === 'none' ? [] : drop.split(',').map((d) => d.trim());
      s.moments = s.moments.filter((mo) => !dropped.includes(mo.id));
      // Like the runner: dropped moments leave moments.json (an edit of the approved shorts reads it).
      const file = path.join(s.jobDir, 'moments.json');
      const doc = JSON.parse(await readFile(file, 'utf8')) as { moments: { id: string }[] };
      doc.moments = doc.moments.filter((mo) => !dropped.includes(mo.id));
      await writeFile(file, `${JSON.stringify(doc, null, 2)}\n`);
      return build(s);
    }
    if (waiting === 'final_review') {
      if (kind === 'APPROVAL') return status(s, { stage: 'done', activity: `Approved. Final is version ${s.version}` });
      if (s.kind === 'narrated-slides') await applySlideChanges(s, body);
      s.version += 1;
      return s.kind === 'brand' ? brandSamples(s) : build(s);
    }
  }

  /**
   * An edit of an approved video (runner/CLAUDE.md "Revisions of approved videos"): record the change's id,
   * apply it like CHANGES at final review with version = NEW_VERSION, and report that version.
   */
  async function revise(s: FakeSession, task: string, newVersion: number) {
    const current = JSON.parse(await readFile(path.join(s.jobDir, 'status.json'), 'utf8')) as { handled_approvals?: string[] };
    const change = /^\[Video Studio\] CHANGES (\S+) — ([\s\S]*)$/m.exec(task);
    s.handled = [...(current.handled_approvals ?? []), ...(change ? [change[1]] : [])];
    s.version = newVersion;
    if (s.kind === 'shorts') {
      const doc = JSON.parse(await readFile(path.join(s.jobDir, 'moments.json'), 'utf8')) as { moments: { id: string; title: string }[] };
      s.moments = doc.moments.map((m) => ({ id: m.id, title: m.title }));
    }
    if (s.kind === 'narrated-slides' && change) await applySlideChanges(s, change[2]);
    await status(s, { stage: 'building', activity: 'Applying the requested changes' });
    await pause();
    return build(s);
  }

  /** Like a real session: "- Slide N, new narration: "…"" lines update talk-track.json. */
  async function applySlideChanges(s: FakeSession, body: string) {
    const file = path.join(s.jobDir, 'talk-track.json');
    const doc = JSON.parse(await readFile(file, 'utf8')) as { slides: { slide: number; text: string }[] };
    for (const m of body.matchAll(/^- Slide (\d+), new narration: (".*")$/gm)) {
      const slide = doc.slides.find((x) => x.slide === Number(m[1]));
      if (slide) slide.text = JSON.parse(m[2]) as string;
    }
    await writeFile(file, `${JSON.stringify(doc, null, 2)}\n`);
  }

  const run = (s: FakeSession, work: () => Promise<void>) => {
    s.state = 'running';
    void work()
      .catch((err) => console.error('[fake-mc]', err))
      .finally(() => {
        if (s.state === 'running') s.state = 'idle';
      });
  };

  return {
    sessions,
    sent,
    async startSession({ task }) {
      const field = (k: string) => new RegExp(`^${k}: (.+)$`, 'm').exec(task)?.[1]?.trim() ?? '';
      const jobId = field('JOB_ID');
      const s: FakeSession = {
        id: `fake-${jobId}`,
        kind: (['shorts', 'narrated-slides', 'brand'] as const).find((k) => k === field('KIND')) ?? 'explainer',
        jobId,
        jobDir: field('JOB_DIR'),
        state: 'running',
        version: 1,
        handled: [],
        failOnce: false,
        askOnce: false,
        moments: [],
      };
      const title = await readFile(path.join(s.jobDir, 'BRIEF.md'), 'utf8');
      s.failOnce = title.includes('[fail]');
      s.askOnce = title.includes('[question]');
      // Unique per session: an edit of an approved video starts a second session for the same job.
      if (sessions.has(s.id)) s.id = `${s.id}-${sessions.size + 1}`;
      sessions.set(s.id, s);
      sent.push({ sessionId: s.id, message: task });
      if (task.startsWith('[Video Studio] REVISION')) {
        run(s, () => revise(s, task, Number(field('NEW_VERSION'))));
        return { sessionId: s.id };
      }
      run(s, async () => {
        await status(s, { stage: 'setup', activity: 'Reading the brief' });
        await pause();
        // Narrated slides have no plan stop: the slides and talk track are the plan (spec §4.3b).
        await (s.kind === 'shorts' ? select(s) : s.kind === 'narrated-slides' ? build(s) : s.kind === 'brand' ? brandSamples(s) : plan(s));
      });
      return { sessionId: s.id };
    },
    async sendMessage(sessionId, message) {
      const s = sessions.get(sessionId);
      if (!s) throw new Error(`Session ${sessionId} not found`);
      sent.push({ sessionId, message });
      run(s, () => onMessage(s, message)); // like Mission Control, a message resumes an ended session
    },
    async getSessionState(sessionId) {
      return sessions.get(sessionId)?.state ?? 'unknown';
    },
    async endSession(sessionId) {
      const s = sessions.get(sessionId);
      if (s) s.state = 'ended';
    },
  };
}
