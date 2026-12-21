// Spending, disk and runaway-job alerts. Alerts only: nothing here ever
// blocks, pauses or slows a job, and every failure is logged and swallowed. Each alert is stored
// once in the `alerts` table under a dedupe key, posted to Slack once, and shown on the owners' alert banner.
//
// - ElevenLabs usage: 50 / 80 / 100% of the plan's monthly credits, once per threshold per billing
//   period (the period is identified by ElevenLabs' next reset time). Checked after every job and daily.
// - One job over 10% of the monthly credits: the account's usage when the job started vs. now.
//   With MAX_CONCURRENT_JOBS > 1, overlapping jobs share that difference (noted in the alert data).
// - Runaway: a job actively working (planning/building/rendering) for more than 3 hours straight.
// - Disk: free space where the job files live drops under DISK_ALERT_GB (default 50 GB).

import { statfs } from 'node:fs/promises';
import { and, desc, eq, gt, inArray, isNotNull, isNull, lt, ne, notInArray, sql } from 'drizzle-orm';
import { WORKING_STATUSES } from '../../shared/constants.js';
import { alerts, requests, users, type Alert } from '../../shared/schema.js';
import type { Db } from '../db.js';
import type { ElevenLabs, Usage } from '../elevenlabs.js';
import { personName, requestLink, type Notifier } from '../notify.js';

export const USAGE_THRESHOLDS = [50, 80, 100] as const;
export const JOB_SHARE_THRESHOLD = 0.1;
export const RUNAWAY_MS = 3 * 60 * 60_000;
const QUICK_CHECK_MS = 60_000;
const DAILY_MS = 24 * 60 * 60_000;

type AlertKind = Alert['kind'];

export interface AlertMonitorDeps {
  db: Db;
  notifier: Notifier;
  elevenLabs: ElevenLabs | null;
  dataDir: string;
  publicUrl: string;
  diskAlertBytes: number;
  now?: () => Date;
  log?: (msg: string, err?: unknown) => void;
  /** Free bytes on the volume holding `dir` (injectable for tests). */
  diskFree?: (dir: string) => Promise<number>;
}

const fmt = (n: number) => Math.round(n).toLocaleString('en-US');
const GB = 1024 ** 3;

async function realDiskFree(dir: string): Promise<number> {
  const s = await statfs(dir);
  return Number(s.bavail) * Number(s.bsize);
}

export class AlertMonitor {
  private quick: NodeJS.Timeout | null = null;
  private daily: NodeJS.Timeout | null = null;
  private readonly now: () => Date;
  private readonly log: (msg: string, err?: unknown) => void;

  constructor(private readonly d: AlertMonitorDeps) {
    this.now = d.now ?? (() => new Date());
    this.log = d.log ?? ((m, e) => console[e ? 'error' : 'log'](`[alerts] ${m}`, e ?? ''));
  }

  start(): void {
    if (this.quick) return;
    this.quick = setInterval(() => void this.quickChecks(), QUICK_CHECK_MS);
    this.daily = setInterval(() => void this.checkUsage(), DAILY_MS);
    this.quick.unref();
    this.daily.unref();
    void this.quickChecks();
    void this.checkUsage();
  }

  stop(): void {
    if (this.quick) clearInterval(this.quick);
    if (this.daily) clearInterval(this.daily);
    this.quick = this.daily = null;
  }

  async quickChecks(): Promise<void> {
    await this.checkRunaway();
    await this.checkDisk();
  }

  // ---------------------------------------------------------------- ElevenLabs

  private async readUsage(): Promise<Usage | null> {
    if (!this.d.elevenLabs?.configured) return null;
    try {
      return await this.d.elevenLabs.usage();
    } catch (err) {
      this.log('reading ElevenLabs usage failed', err);
      return null;
    }
  }

  /** Account-wide thresholds. Posts only the highest newly crossed one; lower ones are recorded silently. */
  async checkUsage(known?: Usage | null): Promise<void> {
    try {
      const u = known ?? (await this.readUsage());
      if (!u) return;
      const pct = (u.count / u.limit) * 100;
      const crossed = USAGE_THRESHOLDS.filter((t) => pct >= t);
      if (!crossed.length) return;
      const period = u.resetUnix ?? `${this.now().getUTCFullYear()}-${this.now().getUTCMonth() + 1}`;
      const top = crossed[crossed.length - 1];
      for (const t of crossed) {
        await this.raise({
          kind: 'elevenlabs_usage',
          dedupeKey: `elevenlabs_usage:${period}:${t}`,
          message: `ElevenLabs credits: ${t}% of this month's plan is used (${fmt(u.count)} of ${fmt(u.limit)} credits${
            u.resetUnix ? `, resets ${new Date(u.resetUnix * 1000).toISOString().slice(0, 10)}` : ''
          }). Nothing is blocked; this is a heads-up.`,
          data: { threshold: t, count: u.count, limit: u.limit, resetUnix: u.resetUnix },
          announce: t === top,
        });
      }
    } catch (err) {
      this.log('usage check failed', err);
    }
  }

  /**
   * Remember the account's usage as a job starts, so its own share can be measured later. `edit`: the
   * approval id of an edit of an approved video, which is measured on its own.
   */
  async jobStarted(requestId: string, edit?: string): Promise<void> {
    try {
      const u = await this.readUsage();
      if (!u) return;
      await this.d.db
        .update(requests)
        .set({ elevenlabsStart: { count: u.count, resetUnix: u.resetUnix, ...(edit ? { edit } : {}) } })
        .where(and(eq(requests.id, requestId), isNull(requests.elevenlabsStart)));
    } catch (err) {
      this.log(`recording usage at the start of ${requestId} failed`, err);
    }
  }

  /** After a version is delivered and when a job ends: its share so far, then the account thresholds. */
  async jobCheckpoint(requestId: string): Promise<void> {
    try {
      const u = await this.readUsage();
      if (!u) return;
      const [r] = await this.d.db.select().from(requests).where(eq(requests.id, requestId));
      const start = r?.elevenlabsStart;
      if (r && start) {
        // If the billing period rolled over mid-job, only this period's usage is visible.
        const samePeriod = start.resetUnix === null || u.resetUnix === null || start.resetUnix === u.resetUnix;
        const used = samePeriod ? u.count - start.count : u.count;
        if (used > JOB_SHARE_THRESHOLD * u.limit) {
          const who = await this.requester(r.requesterId);
          await this.raise({
            kind: 'elevenlabs_job',
            requestId,
            // An edit of an approved video is measured from its own start, so it can alert again.
            dedupeKey: start.edit ? `elevenlabs_job:${requestId}:${start.edit}` : `elevenlabs_job:${requestId}`,
            title: r.title,
            private: r.private,
            message: `{req} (requested by ${who}) used ${Math.round(
              (used / u.limit) * 100,
            )}% of this month's ElevenLabs credits on its own (${fmt(used)} credits). Nothing is blocked.`,
            data: { used, limit: u.limit, startCount: start.count, nowCount: u.count, samePeriod, note: 'Overlapping jobs share this measurement.' },
          });
        }
      }
      await this.checkUsage(u);
    } catch (err) {
      this.log(`usage checkpoint for ${requestId} failed`, err);
    }
  }

  // ---------------------------------------------------------------- runaway jobs

  async checkRunaway(): Promise<void> {
    try {
      const now = this.now();
      const working = [...WORKING_STATUSES];
      // Keep `working_since` current: set when a job is working, cleared while it waits or is done.
      await this.d.db
        .update(requests)
        .set({ workingSince: now })
        .where(and(inArray(requests.status, working), isNull(requests.workingSince)));
      await this.d.db
        .update(requests)
        .set({ workingSince: null })
        .where(and(notInArray(requests.status, working), isNotNull(requests.workingSince)));
      const late = await this.d.db
        .select()
        .from(requests)
        .where(and(inArray(requests.status, working), lt(requests.workingSince, new Date(now.getTime() - RUNAWAY_MS))));
      for (const r of late) {
        const hours = Math.floor((now.getTime() - r.workingSince!.getTime()) / 3_600_000);
        await this.raise({
          kind: 'runaway_job',
          requestId: r.id,
          dedupeKey: `runaway_job:${r.id}:${r.workingSince!.getTime()}`,
          title: r.title,
          private: r.private,
          message: `{req} (requested by ${await this.requester(r.requesterId)}) has been working for over ${hours} hours without stopping. Someone may want to look at it in Mission Control.`,
          data: { workingSince: r.workingSince!.toISOString(), status: r.status },
        });
      }
    } catch (err) {
      this.log('runaway check failed', err);
    }
  }

  // ---------------------------------------------------------------- disk

  async checkDisk(): Promise<void> {
    try {
      const free = await (this.d.diskFree ?? realDiskFree)(this.d.dataDir);
      const day = this.now().toISOString().slice(0, 10);
      // A disk warning only stays on the banner while it's true: space back above the line clears
      // them all, and a new day's warning replaces the older ones instead of stacking.
      const stale = free >= this.d.diskAlertBytes ? undefined : `disk_space:${day}`;
      await this.d.db
        .update(alerts)
        .set({ dismissedAt: this.now() })
        .where(and(eq(alerts.kind, 'disk_space'), isNull(alerts.dismissedAt), stale ? ne(alerts.dedupeKey, stale) : undefined));
      if (free >= this.d.diskAlertBytes) return;
      await this.raise({
        kind: 'disk_space',
        dedupeKey: `disk_space:${day}`,
        message: `Free disk space on the Mac Studio is down to ${(free / GB).toFixed(0)} GB (the alert is set at ${(
          this.d.diskAlertBytes / GB
        ).toFixed(0)} GB). Webinar uploads and renders are large; approved jobs' working files are already cleared.`,
        data: { freeBytes: free, thresholdBytes: this.d.diskAlertBytes },
      });
    } catch (err) {
      this.log('disk check failed', err);
    }
  }

  // ---------------------------------------------------------------- shared

  private async requester(id: number): Promise<string> {
    const [u] = await this.d.db.select().from(users).where(eq(users.id, id));
    return u ? personName(u) : 'someone';
  }

  /**
   * Stores the alert once. Returns true if it was new. `announce: false` records it without posting or
   * showing it. "{req}" in the message is the request: its quoted title on the banner, a link in Slack.
   */
  private async raise(a: {
    kind: AlertKind;
    dedupeKey: string;
    message: string;
    requestId?: string;
    title?: string;
    /** About a private request: nothing goes to Slack (the team channel); the alert stays on the owners' banner. */
    private?: boolean;
    data?: Record<string, unknown>;
    announce?: boolean;
  }): Promise<boolean> {
    const announce = a.announce ?? true;
    const now = this.now();
    const [row] = await this.d.db
      .insert(alerts)
      .values({
        kind: a.kind,
        requestId: a.requestId ?? null,
        message: a.message.replace('{req}', `“${a.title ?? 'A request'}”`),
        data: a.data ?? null,
        dedupeKey: a.dedupeKey,
        dismissedAt: announce ? null : now,
        createdAt: now,
      })
      .onConflictDoNothing({ target: alerts.dedupeKey })
      .returning({ id: alerts.id });
    if (!row) return false;
    if (announce && !a.private) {
      const req = !a.requestId ? '' : requestLink(this.d.publicUrl, a.requestId, a.title ?? 'A request');
      this.d.notifier.post(`:warning: ${a.message.replace('{req}', req)}`);
      await this.d.db.update(alerts).set({ sentAt: now }).where(eq(alerts.id, row.id));
    }
    return true;
  }
}

/** The banner: recent alerts nobody on ALERT_EMAILS has closed. */
export async function listOpenAlerts(db: Db, now: Date = new Date()): Promise<Alert[]> {
  return db
    .select()
    .from(alerts)
    .where(and(isNull(alerts.dismissedAt), gt(alerts.createdAt, new Date(now.getTime() - 30 * 24 * 60 * 60_000))))
    .orderBy(desc(alerts.createdAt))
    .limit(20);
}

export async function dismissAlert(db: Db, id: number, now: Date = new Date()): Promise<boolean> {
  const rows = await db
    .update(alerts)
    .set({ dismissedAt: now })
    .where(and(eq(alerts.id, id), isNull(alerts.dismissedAt)))
    .returning({ id: alerts.id });
  return rows.length > 0 || (await db.select({ n: sql<number>`1` }).from(alerts).where(eq(alerts.id, id))).length > 0;
}
