import { existsSync, mkdtempSync, readFileSync, statSync } from 'node:fs';
import { copyFile, mkdir, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { beforeEach, describe, expect, it } from 'vitest';
import {
  cleanupExplainerJob,
  cleanupShortsJob,
  copyDeliverables,
  insideRoot,
  readMoments,
  setupExplainerJob,
  setupShortsJob,
} from '../server/jobs/files';

const VIDEO = path.join(import.meta.dirname, '..', 'e2e', 'fixtures', 'sample-webinar.mp4');
const PNG = path.join(import.meta.dirname, '..', 'e2e', 'fixtures', 'screenshot-1.png');
const SHORTS_FIXTURES = path.join(import.meta.dirname, 'fixtures', 'shorts');
let tmp: string;

beforeEach(() => {
  tmp = mkdtempSync(path.join(os.tmpdir(), 'vs-files-'));
});

async function touch(p: string, content = 'x') {
  await mkdir(path.dirname(p), { recursive: true });
  await writeFile(p, content);
}

describe('job setup', () => {
  it('explainer: writes BRIEF.md, user_script.txt and copies the uploads into assets/', async () => {
    const upload = path.join(tmp, 'uploads', 'r1', '01-hero.png');
    await mkdir(path.dirname(upload), { recursive: true });
    await copyFile(PNG, upload);
    const jobDir = await setupExplainerJob({
      dataDir: tmp,
      jobId: 'r1',
      assetFiles: [upload],
      script: 'Hello there.',
      buildBrief: (assets) => `BRIEF ${assets.join(',')}`,
    });
    expect(jobDir).toBe(path.join(tmp, 'jobs', 'r1'));
    expect(readFileSync(path.join(jobDir, 'BRIEF.md'), 'utf8')).toBe('BRIEF assets/01-hero.png');
    expect(readFileSync(path.join(jobDir, 'user_script.txt'), 'utf8')).toBe('Hello there.\n');
    expect(statSync(path.join(jobDir, 'assets', '01-hero.png')).size).toBe(statSync(PNG).size);
  });

  it('shorts: creates jobs/<id>/ with BRIEF.md and the source hard-linked into source/', async () => {
    const upload = path.join(tmp, 'uploads', 'r2', '01-webinar.mp4');
    await mkdir(path.dirname(upload), { recursive: true });
    await copyFile(VIDEO, upload);
    const dir = await setupShortsJob({
      dataDir: tmp,
      jobId: 'r2',
      sourceFile: upload,
      buildBrief: (p) => `source: ${p}`,
    });
    expect(dir).toBe(path.join(tmp, 'jobs', 'r2'));
    expect(readFileSync(path.join(dir, 'BRIEF.md'), 'utf8')).toBe('source: source/01-webinar.mp4');
    const linked = statSync(path.join(dir, 'source', '01-webinar.mp4'));
    expect(linked.ino).toBe(statSync(upload).ino); // same file, no second copy of a 10 GB webinar
  });
});

describe('paths reported by a session', () => {
  it('only accepts files inside the job folder', () => {
    expect(insideRoot('/jobs/a', '/jobs/a/renders/v.mp4')).toBe('/jobs/a/renders/v.mp4');
    expect(insideRoot('/jobs/a', 'renders/v.mp4')).toBe('/jobs/a/renders/v.mp4');
    expect(insideRoot('/jobs/a', '/jobs/ab/v.mp4')).toBeNull();
    expect(insideRoot('/jobs/a', '/jobs/a/../b/v.mp4')).toBeNull();
    expect(insideRoot('/jobs/a', '/etc/passwd')).toBeNull();
    expect(insideRoot('/jobs/a', 42)).toBeNull();
  });

  it('copyDeliverables copies versions with thumbnails and duration, and refuses files outside the job', async () => {
    const jobDir = path.join(tmp, 'jobs', 'r3');
    await mkdir(path.join(jobDir, 'renders'), { recursive: true });
    await copyFile(VIDEO, path.join(jobDir, 'renders', 'video-v1.mp4'));
    await copyFile(VIDEO, path.join(tmp, 'outside.mp4'));
    const ok = await copyDeliverables({
      kind: 'explainer',
      dataDir: tmp,
      jobId: 'r3',
      sourceRoot: jobDir,
      version: 1,
      review: { video: path.join(jobDir, 'renders', 'video-v1.mp4') },
    });
    expect(ok).toHaveLength(1);
    expect(ok[0]).toMatchObject({ relPath: 'jobs/r3/deliverables/v1.mp4', thumbRelPath: 'jobs/r3/deliverables/v1.jpg', label: 'Version 1' });
    expect(ok[0].durationSeconds).toBeCloseTo(3, 0);
    expect(existsSync(path.join(tmp, 'jobs/r3/deliverables/v1.jpg'))).toBe(true);

    const refused = await copyDeliverables({
      kind: 'explainer',
      dataDir: tmp,
      jobId: 'r3',
      sourceRoot: jobDir,
      version: 2,
      review: { video: path.join(tmp, 'outside.mp4') },
    });
    expect(refused).toEqual([]);
  });

  it('shorts deliverables land in deliverables/v<N>/<name>.mp4', async () => {
    const dir = path.join(tmp, 'jobs', 'r4');
    const shorts = path.join(dir, 'shorts');
    await mkdir(shorts, { recursive: true });
    await copyFile(VIDEO, path.join(shorts, 'm1-a.mp4'));
    await copyFile(VIDEO, path.join(shorts, 'm3-c.mp4'));
    const out = await copyDeliverables({
      kind: 'shorts',
      dataDir: tmp,
      jobId: 'r4',
      sourceRoot: dir,
      version: 1,
      review: { videos: [path.join(shorts, 'm1-a.mp4'), path.join(shorts, 'm3-c.mp4'), path.join(shorts, 'missing.mp4')] },
    });
    expect(out.map((d) => d.relPath)).toEqual(['jobs/r4/deliverables/v1/m1-a.mp4', 'jobs/r4/deliverables/v1/m3-c.mp4']);
    expect(out.map((d) => d.label)).toEqual(['m1-a', 'm3-c']);
  });
});

describe('clip list', () => {
  it('reads moments.json with each clip\'s transcript excerpt from HyperFrames\' word list', async () => {
    const dir = path.join(tmp, 'jobs', 'r5');
    await mkdir(dir, { recursive: true });
    await copyFile(path.join(SHORTS_FIXTURES, 'moments.json'), path.join(dir, 'moments.json'));
    await copyFile(path.join(SHORTS_FIXTURES, 'transcript.json'), path.join(dir, 'transcript.json'));
    const moments = await readMoments(dir, { moments: path.join(dir, 'moments.json') });
    expect(moments!.map((m) => [m.id, m.title, m.start, m.end])).toEqual([
      ['m1', 'Outdated plugins are a security risk', 21.68, 71.72],
      ['m2', 'WordPress is not free', 169.08, 205.64],
      ['m3', 'Fragile tech stacks', 120, 150],
    ]);
    expect(moments![0].excerpt).toMatch(/^63% of sites/);
    expect(moments![0].hook).toMatch(/^Opens on a hard stat/);
    expect(await readMoments(dir, { moments: '/etc/hosts' })).toBeNull();
  });

  it('shows no clip list for a half-written moments file', async () => {
    const dir = path.join(tmp, 'jobs', 'r5b');
    await touch(path.join(dir, 'moments.json'), '{"moments": [');
    expect(await readMoments(dir, { moments: path.join(dir, 'moments.json') })).toBeNull();
  });
});

describe('cleanup after approval', () => {
  it('explainer: removes render scratch, keeps deliverables, brief, status and versioned renders', async () => {
    const j = path.join(tmp, 'jobs', 'r6');
    const keep = [
      'BRIEF.md',
      'status.json',
      'SCRIPT.md',
      'STORYBOARD.md',
      'renders/video-v1.mp4',
      'renders/video-v2.mp4',
      'deliverables/v1.mp4',
      'deliverables/v2.jpg',
      'assets/01-logo.png',
    ];
    const remove = ['.hyperframes/frame-packets/01.md', '.v1-frames/f.png', '.v2-frames/g.png', 'renders/video.mp4', 'renders/tmp-frames/0001.png', 'node_modules/x/index.js'];
    for (const f of [...keep, ...remove]) await touch(path.join(j, f));
    const removed = await cleanupExplainerJob(j);
    for (const f of keep) expect(existsSync(path.join(j, f)), f).toBe(true);
    for (const f of remove) expect(existsSync(path.join(j, f)), f).toBe(false);
    expect(removed.length).toBe(6);
  });

  it('shorts: removes the script\'s scratch (work/) only', async () => {
    const d = path.join(tmp, 'jobs', 'r7');
    const keep = ['BRIEF.md', 'status.json', 'moments.json', 'transcript.json', 'source/webinar.mp4', 'shorts/m1-a.mp4', 'shorts/contact-v1.jpg', 'deliverables/v1/m1-a.mp4'];
    for (const f of [...keep, 'work/shorts/m1/captions.mov', 'work/peek/m1-12s.jpg']) await touch(path.join(d, f));
    expect(await cleanupShortsJob(d)).toEqual([path.join(d, 'work')]);
    for (const f of keep) expect(existsSync(path.join(d, f)), f).toBe(true);
    expect(existsSync(path.join(d, 'work'))).toBe(false);
  });

  it('is safe to run on a folder that is already clean or missing', async () => {
    expect(await cleanupExplainerJob(path.join(tmp, 'nope'))).toEqual([]);
    expect(await cleanupShortsJob(path.join(tmp, 'nope'))).toEqual([]);
  });
});
