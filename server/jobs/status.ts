// Reading a job's status.json and deciding what the request should show (spec §4.2 steps 4–8).
// Pure functions: the scheduler feeds them the file, Mission Control's view and the clock.

import { createHash } from 'node:crypto';
import { WAITING_FOR, type RequestStatus, type WaitingFor } from '../../shared/constants.js';
import type { McSessionState } from './mc.js';

/** status.json as written by a job session (runner/CLAUDE.md). Parsed leniently. */
export interface JobStatus {
  stage: string;
  waiting: WaitingFor | null;
  activity: string | null;
  review: Record<string, unknown>;
  version: number;
  handledApprovals: string[];
  error: string | null;
  updatedAt: string | null;
}

/** Returns null when the file isn't valid JSON yet (e.g. caught mid-write). */
export function parseStatusJson(text: string): JobStatus | null {
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    return null;
  }
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const o = raw as Record<string, unknown>;
  const str = (v: unknown) => (typeof v === 'string' && v.trim() ? v.trim() : null);
  const waiting = (WAITING_FOR as readonly string[]).includes(o.waiting as string) ? (o.waiting as WaitingFor) : null;
  const version = Number(o.version);
  return {
    stage: str(o.stage) ?? 'setup',
    waiting,
    activity: str(o.activity),
    review: o.review && typeof o.review === 'object' && !Array.isArray(o.review) ? (o.review as Record<string, unknown>) : {},
    version: Number.isInteger(version) && version > 0 ? version : 1,
    handledApprovals: Array.isArray(o.handled_approvals) ? o.handled_approvals.filter((x): x is string => typeof x === 'string') : [],
    error: str(o.error),
    updatedAt: str(o.updated_at),
  };
}

export function statusHash(text: string): string {
  return createHash('sha256').update(text).digest('hex').slice(0, 32);
}

/** Which request status a working stage shows as. Unknown stages count as building. */
export function statusForStage(stage: string): RequestStatus {
  switch (stage) {
    case 'setup':
    case 'capture':
    case 'planning':
    case 'transcribing':
    case 'selecting':
      return 'planning';
    case 'rendering':
      return 'rendering';
    default:
      return 'building';
  }
}

export function statusForWaiting(waiting: WaitingFor): RequestStatus {
  return waiting === 'final_review' ? 'ready_for_review' : 'waiting_for_approval';
}

export interface EvaluateInput {
  /** Parsed status.json, or null if the session hasn't written one yet. */
  file: JobStatus | null;
  hash: string | null;
  /** The status.json hash the app already acted on (answered a wait / retried a failure). */
  ackedHash: string | null;
  mcState: McSessionState;
  /** Last time status.json changed, or the app last acted on the job (whichever is later). */
  lastChangeAt: Date;
  now: Date;
  stallMs: number;
  /**
   * Mission Control's "ended"/"error" only counts this long after the last change, so a session
   * that is starting, or being resumed by a Retry, isn't flagged before it gets going.
   */
  mcGraceMs?: number;
}

export const MC_GRACE_MS = 90_000;

export type Evaluation =
  | { kind: 'waiting'; status: RequestStatus; waitingFor: WaitingFor }
  | { kind: 'working'; status: RequestStatus }
  | { kind: 'done' }
  | { kind: 'failed'; error: string };

/**
 * The failure rules of spec §4.2 step 8, and nothing else:
 *  1. the session reports stage "failed";
 *  2. Mission Control says the session ended or errored while the job isn't waiting or done;
 *  3. status.json hasn't changed for 45 minutes while not waiting.
 * A session that is merely IDLE in Mission Control is normal (its helpers may still be working),
 * and so is any wait: only status.json's `waiting` means the team is needed.
 */
export function evaluateJob(i: EvaluateInput): Evaluation {
  const acked = i.hash !== null && i.hash === i.ackedHash;
  const f = i.file;

  if (f && !acked) {
    if (f.stage === 'failed') return { kind: 'failed', error: f.error ?? 'The job reported that it failed.' };
    if (f.waiting) return { kind: 'waiting', status: statusForWaiting(f.waiting), waitingFor: f.waiting };
  }
  if (f?.stage === 'done') return { kind: 'done' };

  const quietFor = i.now.getTime() - i.lastChangeAt.getTime();
  if ((i.mcState === 'ended' || i.mcState === 'error') && quietFor > (i.mcGraceMs ?? MC_GRACE_MS)) {
    return {
      kind: 'failed',
      error:
        i.mcState === 'ended'
          ? 'The job’s Claude session stopped before the job finished.'
          : 'Mission Control reports the job’s Claude session hit an error.',
    };
  }
  if (quietFor > i.stallMs) {
    const minutes = Math.round(i.stallMs / 60_000);
    return { kind: 'failed', error: `Nothing has happened on this job for ${minutes} minutes. It looks stuck.` };
  }
  // A retried failure keeps showing as working until the session rewrites status.json.
  if (!f) return { kind: 'working', status: 'planning' };
  return { kind: 'working', status: f.stage === 'failed' ? 'building' : statusForStage(f.stage) };
}
