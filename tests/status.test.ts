import { readFileSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { evaluateJob, parseStatusJson, statusForStage, statusHash, type EvaluateInput } from '../server/jobs/status';

const fixtures = path.join(import.meta.dirname, 'fixtures', 'phase0');
const MIN = 60_000;
const now = new Date('2026-10-21T12:00:00Z');

function input(file: Record<string, unknown> | null, over: Partial<EvaluateInput> = {}): EvaluateInput {
  const text = file ? JSON.stringify(file) : null;
  return {
    file: text ? parseStatusJson(text) : null,
    hash: text ? statusHash(text) : null,
    ackedHash: null,
    mcState: 'idle',
    lastChangeAt: new Date(now.getTime() - 5 * MIN),
    now,
    stallMs: 45 * MIN,
    ...over,
  };
}

describe('parseStatusJson', () => {
  it('reads the real Phase 0 explainer status file', () => {
    const e = parseStatusJson(readFileSync(path.join(fixtures, 'explainer', 'status.json'), 'utf8'))!;
    expect(e).toMatchObject({ stage: 'done', waiting: null, version: 2, handledApprovals: ['apr-explainer-001', 'chg-explainer-001', 'apr-explainer-002'] });
    expect(e.review.video).toBe('/Users/example/VideoStudio/jobs/test-explainer-001/renders/video-v2.mp4');
  });

  it('reads a shorts final review (runner/CLAUDE.md "Shorts")', () => {
    const s = parseStatusJson(
      JSON.stringify({
        stage: 'cutting',
        waiting: 'final_review',
        review: { videos: ['/j/shorts/m1-a.mp4', '/j/shorts/m3-c.mp4'], duration_seconds: [50, 36.6], contact_sheet: '/j/shorts/contact-v1.jpg' },
        version: 1,
      }),
    )!;
    expect(s).toMatchObject({ stage: 'cutting', waiting: 'final_review' });
    expect((s.review.videos as string[]).length).toBe(2);
  });

  it('returns null for a half-written file and ignores unknown waiting values', () => {
    expect(parseStatusJson('{"stage": "buil')).toBeNull();
    expect(parseStatusJson('[1,2]')).toBeNull();
    expect(parseStatusJson('{"stage":"building","waiting":"lunch","version":"x"}')).toMatchObject({ waiting: null, version: 1 });
  });
});

describe('status mapping', () => {
  it('maps stages to request statuses', () => {
    expect(['setup', 'capture', 'planning', 'transcribing', 'selecting'].map(statusForStage)).toEqual(Array(5).fill('planning'));
    expect(['voiceover', 'building', 'cutting', 'something-new'].map(statusForStage)).toEqual(Array(4).fill('building'));
    expect(statusForStage('rendering')).toBe('rendering');
  });

  it('maps each wait to the status that needs a person', () => {
    expect(evaluateJob(input({ stage: 'planning', waiting: 'plan_approval' }))).toEqual({ kind: 'waiting', status: 'waiting_for_approval', waitingFor: 'plan_approval' });
    expect(evaluateJob(input({ stage: 'selecting', waiting: 'clip_approval' }))).toMatchObject({ status: 'waiting_for_approval' });
    expect(evaluateJob(input({ stage: 'planning', waiting: 'question' }))).toMatchObject({ status: 'waiting_for_approval', waitingFor: 'question' });
    expect(evaluateJob(input({ stage: 'rendering', waiting: 'final_review' }))).toMatchObject({ status: 'ready_for_review' });
  });

  it('shows a job that has not written status.json yet as planning', () => {
    expect(evaluateJob(input(null))).toEqual({ kind: 'working', status: 'planning' });
  });

  it('reports done', () => {
    expect(evaluateJob(input({ stage: 'done' }))).toEqual({ kind: 'done' });
  });
});

describe('failure detection (spec §4.2 step 8)', () => {
  it('rule 1: the session reports stage "failed", with its error', () => {
    expect(evaluateJob(input({ stage: 'failed', error: 'Chrome crashed while rendering' }))).toEqual({ kind: 'failed', error: 'Chrome crashed while rendering' });
  });

  it('rule 2: Mission Control says the session ended or errored while working', () => {
    const quiet = { lastChangeAt: new Date(now.getTime() - 3 * MIN) };
    expect(evaluateJob(input({ stage: 'building' }, { mcState: 'ended', ...quiet })).kind).toBe('failed');
    expect(evaluateJob(input({ stage: 'building' }, { mcState: 'error', ...quiet })).kind).toBe('failed');
  });

  it('rule 3: 45 minutes without a status.json change while not waiting', () => {
    expect(evaluateJob(input({ stage: 'building' }, { lastChangeAt: new Date(now.getTime() - 46 * MIN) }))).toMatchObject({ kind: 'failed', error: expect.stringContaining('45 minutes') });
    expect(evaluateJob(input({ stage: 'building' }, { lastChangeAt: new Date(now.getTime() - 44 * MIN) })).kind).toBe('working');
  });

  it('IDLE IS NOT FAILURE: an idle session with waiting:null is normal, even for a long time', () => {
    for (const minutes of [1, 10, 30, 44]) {
      const r = evaluateJob(input({ stage: 'building', waiting: null }, { mcState: 'idle', lastChangeAt: new Date(now.getTime() - minutes * MIN) }));
      expect(r).toEqual({ kind: 'working', status: 'building' });
    }
  });

  it('a wait is never a failure, however long and whatever Mission Control says', () => {
    const r = evaluateJob(
      input({ stage: 'rendering', waiting: 'final_review' }, { mcState: 'ended', lastChangeAt: new Date(now.getTime() - 3 * 24 * 60 * MIN) }),
    );
    expect(r.kind).toBe('waiting');
  });

  it('a finished job is never a failure', () => {
    expect(evaluateJob(input({ stage: 'done' }, { mcState: 'ended', lastChangeAt: new Date(0) }))).toEqual({ kind: 'done' });
  });

  it('gives a starting or resumed session 90 seconds before trusting "ended"', () => {
    expect(evaluateJob(input({ stage: 'building' }, { mcState: 'ended', lastChangeAt: new Date(now.getTime() - 30_000) })).kind).toBe('working');
    expect(evaluateJob(input({ stage: 'building' }, { mcState: 'ended', lastChangeAt: new Date(now.getTime() - 100_000) })).kind).toBe('failed');
  });

  it('Mission Control being unreachable ("unknown") is not a failure', () => {
    expect(evaluateJob(input({ stage: 'building' }, { mcState: 'unknown', lastChangeAt: new Date(now.getTime() - 10 * MIN) })).kind).toBe('working');
  });

  it('once answered (acked), the same wait or failure is not shown again', () => {
    const waiting = input({ stage: 'planning', waiting: 'plan_approval' });
    expect(evaluateJob({ ...waiting, ackedHash: waiting.hash })).toEqual({ kind: 'working', status: 'planning' });
    const failed = input({ stage: 'failed', error: 'boom' });
    expect(evaluateJob({ ...failed, ackedHash: failed.hash })).toEqual({ kind: 'working', status: 'building' });
    // …but an answered wait whose session then dies is a failure.
    expect(evaluateJob({ ...waiting, ackedHash: waiting.hash, mcState: 'ended', lastChangeAt: new Date(now.getTime() - 5 * MIN) }).kind).toBe('failed');
  });
});
