// The job engine: a small scheduler inside the API process that starts queued
// requests, mirrors each running job's status.json into the database every ~10 s, detects
// failures, copies deliverables, relays the team's approvals to the job session and cleans up.
// All state lives in the database, so a restart picks up exactly where it left off.

import { and, asc, desc, eq, inArray, isNotNull, isNull, ne, sql } from 'drizzle-orm';
import { ACTIVE_STATUSES, WORKING_STATUSES, type Framing, type RequestStatus, type WaitingFor } from '../../shared/constants.js';
import { assets, brands, brandVersions, deliverables, events, requests, users, type RevisionInfo, type VideoRequest } from '../../shared/schema.js';
import { readScript } from '../../shared/narration.js';
import type { ActionInput } from '../../shared/types.js';
import type { AuthedUser } from '../auth.js';
import type { JobsConfig } from '../config.js';
import type { Db } from '../db.js';
import { HttpError } from '../uploads.js';
import { stat, writeFile } from 'node:fs/promises';
import { personName, requestLink, type Notifier } from '../notify.js';
import type { AlertMonitor } from './alerts.js';
import { BrandFilesError, publishBrandVersion, readBrandOutput, sourceFrame, versionForJob, writeBrandFolder } from '../brands.js';
import {
  buildBrandBrief,
  buildContinueMessage,
  buildExplainerBrief,
  buildNarratedSlidesBrief,
  buildShortsBrief,
  buildRevisionMessage,
  buildStartMessage,
  estimateSeconds,
  explainerNotes,
  narrationText,
  joinTalkTrack,
  sessionName,
  shortsNotes,
  talkTrackJson,
} from './brief.js';
import {
  cleanupExplainerJob,
  cleanupShortsJob,
  copyDeliverables,
  dropEditBase,
  editBaseDir,
  jobFolder,
  readMoments,
  readStatusFile,
  setupBrandJob,
  setupExplainerJob,
  setupNarratedSlidesJob,
  setupShortsJob,
  restoreFromEdit,
  snapshotForEdit,
  writeStatusFile,
} from './files.js';
import { repeatsPrevious } from './activity.js';
import { McError, type McClient, type McSessionState } from './mc.js';
import { approvalId, messages, type MessageKind } from './messages.js';
import { evaluateJob, parseStatusJson, statusForStage, statusHash, type JobStatus } from './status.js';
import path from 'node:path';

/** After a final approval, wait this long for the session to mark itself done before ending it anyway. */
const CLOSE_AFTER_MS = 3 * 60_000;
/** After Mission Control was unreachable, wait this long before trying to start jobs again. */
const MC_BACKOFF_MS = 60_000;

const FILES_GONE = "This video's working files are no longer on the Mac, so it can't be edited. Make a new request.";
const BRAND_EDIT = "A brand isn't changed here. Open the brand and press Edit to make a new version of it.";

interface StoredStatus {
  hash: string;
  status: Record<string, unknown>;
}

export type JobAction = ActionInput;
type ChangeAction = Extract<JobAction, { type: 'change_final' | 'change_approved' }>;

export interface EngineDeps {
  db: Db;
  dataDir: string;
  jobs: JobsConfig;
  mc: McClient | null;
  now?: () => Date;
  log?: (msg: string, err?: unknown) => void;
  /** Slack posts for the team. Optional; posting never blocks a job. */
  notifier?: Notifier | null;
  /** Spending alerts. Optional; never blocks a job. */
  alerts?: AlertMonitor | null;
  /** For links in Slack posts. */
  publicUrl?: string;
  /**
   * Called once a video version has been approved (never for brand jobs), after the approval is saved.
   * A hook for publishing the approved version somewhere else (a video host, a CMS). Whatever it does,
   * the approval stands: an error is only logged.
   */
  onVideoApproved?: (a: { requestId: string; version: number; user: AuthedUser; via: string | null }) => void | Promise<void>;
}

const who = (u: AuthedUser) => u.name ?? u.email.split('@')[0];

export class JobEngine {
  private timer: NodeJS.Timeout | null = null;
  private ticking: Promise<void> | null = null;
  private mcBackoffUntil = 0;
  private readonly now: () => Date;
  private readonly log: (msg: string, err?: unknown) => void;

  constructor(private readonly d: EngineDeps) {
    this.now = d.now ?? (() => new Date());
    this.log = d.log ?? ((m, e) => console[e ? 'error' : 'log'](`[jobs] ${m}`, e ?? ''));
  }

  start(): void {
    if (this.timer || !this.d.mc || !this.d.jobs.enabled) return;
    this.timer = setInterval(() => void this.tick(), this.d.jobs.pollMs);
    this.timer.unref();
    void this.tick();
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }

  /** One pass: mirror running jobs, close approved ones, start queued ones. Never overlaps itself. */
  tick(): Promise<void> {
    if (!this.ticking) {
      this.ticking = (async () => {
        try {
          await this.pollActive();
          await this.closeApproved();
          await this.startQueued();
        } catch (err) {
          this.log('tick failed', err);
        } finally {
          this.ticking = null;
        }
      })();
    }
    return this.ticking;
  }

  // ---------------------------------------------------------------- scheduling

  async startQueued(): Promise<void> {
    const mc = this.d.mc;
    if (!mc || this.now().getTime() < this.mcBackoffUntil) return;
    const [{ n }] = await this.d.db
      .select({ n: sql<number>`count(*)::int` })
      .from(requests)
      .where(inArray(requests.status, [...WORKING_STATUSES]));
    let free = this.d.jobs.maxConcurrentJobs - n;
    if (free <= 0) return;
    const queued = await this.d.db
      .select({ id: requests.id })
      .from(requests)
      .where(eq(requests.status, 'queued'))
      .orderBy(asc(requests.createdAt))
      .limit(free);
    for (const { id } of queued) {
      if (free-- <= 0) break;
      // Claim it, so two ticks (or two processes) can never start the same job.
      const [claimed] = await this.d.db
        .update(requests)
        .set({ status: 'planning', startedAt: this.now(), workingSince: this.now(), lastStatusAt: this.now(), error: null, updatedAt: this.now() })
        .where(and(eq(requests.id, id), eq(requests.status, 'queued')))
        .returning();
      // An edit of an approved video reuses its job folder and starts a fresh session.
      if (claimed) await (claimed.revision ? this.startRevision(claimed, mc, claimed.revision) : this.startJob(claimed, mc));
    }
  }

  private async startJob(r: VideoRequest, mc: McClient): Promise<void> {
    const requester = (await this.d.db.select().from(users).where(eq(users.id, r.requesterId)))[0];
    const person = { name: requester?.name ?? null, email: requester?.email ?? 'unknown' };
    const files = await this.d.db.select().from(assets).where(eq(assets.requestId, r.id)).orderBy(asc(assets.id));
    const abs = (rel: string) => path.join(this.d.dataDir, rel);
    let jobDir: string;
    let task: string;
    try {
      // Videos use the brand version pinned at submit; its files go to JOB_DIR/brand/ (runner/CLAUDE.md).
      const pinnedId = r.kind === 'brand' ? null : await versionForJob(this.d.db, r);
      const [pinned] = pinnedId
        ? await this.d.db
            .select({ version: brandVersions.version, name: brands.name })
            .from(brandVersions)
            .innerJoin(brands, eq(brands.id, brandVersions.brandId))
            .where(eq(brandVersions.id, pinnedId))
        : [];
      if (r.kind !== 'brand' && r.brand !== 'custom' && !pinned) throw new Error(`The brand "${r.brand}" has no saved version.`);
      const withBrand = async (dir: string) => {
        if (pinnedId) await writeBrandFolder(this.d.db, this.d.dataDir, pinnedId, path.join(dir, 'brand'));
        return dir;
      };
      if (r.kind === 'brand') {
        jobDir = await this.setupBrand(r, person, files.map((f) => abs(f.path)));
        task = buildStartMessage({ mediaHost: this.d.jobs.sessionMediaHost, kind: 'brand', jobId: r.id, jobDir, notes: explainerNotes({ requester: person }) });
      } else if (r.kind === 'explainer') {
        const artDirection = r.artDirection?.trim() ?? '';
        const production = r.script?.trim() && r.scriptMode === 'production' ? readScript(r.script, r.scriptMode) : null;
        const extraFiles: Record<string, string> = {};
        if (artDirection) extraFiles['art_direction.md'] = `${artDirection}\n`;
        if (production) extraFiles['narration.txt'] = narrationText(production.passages);
        jobDir = await setupExplainerJob({
          dataDir: this.d.dataDir,
          jobId: r.id,
          assetFiles: files.map((f) => abs(f.path)),
          script: r.script,
          extraFiles,
          buildBrief: (assetPaths) =>
            buildExplainerBrief({
              jobId: r.id,
              title: r.title,
              message: r.message ?? r.title,
              audience: r.audience,
              lengthSeconds: r.lengthSeconds ?? 30,
              aspect: r.aspect ?? '16:9',
              brand: r.brand,
              brandName: pinned?.name ?? null,
              brandVersion: pinned?.version ?? null,
              voiceId: r.voiceId ?? '',
              voiceName: r.voiceName,
              captureUrl: r.captureUrl,
              script: r.script,
              scriptMode: r.scriptMode,
              hasArtDirection: Boolean(artDirection),
              skipStoryboard: r.skipStoryboard,
              requester: person,
              assetPaths,
            }),
        });
        await withBrand(jobDir);
        task = buildStartMessage({ mediaHost: this.d.jobs.sessionMediaHost, kind: 'explainer', jobId: r.id, jobDir, notes: explainerNotes({ requester: person }) });
      } else if (r.kind === 'narrated_slides') {
        const slides = files.filter((f) => f.purpose === 'slide_image').map((f) => abs(f.path));
        const track = r.talkTrack ?? [];
        if (!slides.length) throw new Error('The slide images for this request are missing.');
        if (r.look === 'redesign') {
          // "Redesign in motion" (spec §4.3b step 4): the explainer flow, with the slides as assets.
          const script = joinTalkTrack(track);
          jobDir = await setupExplainerJob({
            dataDir: this.d.dataDir,
            jobId: r.id,
            assetFiles: slides,
            script,
            buildBrief: (assetPaths) =>
              buildExplainerBrief({
                jobId: r.id,
                title: r.title,
                message: `Turn the slide deck "${r.title.trim()}" into a motion-designed explainer that follows its talk track.`,
                audience: null,
                lengthSeconds: estimateSeconds(track),
                aspect: r.aspect ?? '16:9',
                brand: r.brand,
                brandName: pinned?.name ?? null,
                brandVersion: pinned?.version ?? null,
                voiceId: r.voiceId ?? '',
                voiceName: r.voiceName,
                captureUrl: null,
                script,
                scriptMode: 'word_for_word',
                skipStoryboard: false,
                requester: person,
                assetPaths,
                extraNotes: [
                  'This came from a slide deck ("Redesign in motion"). The assets are its slides in order (assets/01.png is slide 1). Keep their facts, numbers and product visuals, but redesign every frame in the brand style.',
                  'talk-track.json shows which passage of user_script.txt belongs to which slide.',
                ],
              }),
          });
          await writeFile(path.join(jobDir, 'talk-track.json'), talkTrackJson(track), 'utf8');
          await withBrand(jobDir);
          task = buildStartMessage({ mediaHost: this.d.jobs.sessionMediaHost, kind: 'explainer', jobId: r.id, jobDir, notes: explainerNotes({ requester: person }) });
        } else {
          jobDir = await setupNarratedSlidesJob({
            dataDir: this.d.dataDir,
            jobId: r.id,
            slideFiles: slides,
            talkTrackJson: talkTrackJson(track),
            brief: buildNarratedSlidesBrief({
              jobId: r.id,
              title: r.title,
              brand: r.brand,
              brandVersion: pinned?.version ?? null,
              aspect: r.aspect ?? '16:9',
              voiceId: r.voiceId ?? '',
              voiceName: r.voiceName,
              captions: r.captions === true,
              music: r.music !== false,
              slideCount: slides.length,
              requester: person,
            }),
          });
          await withBrand(jobDir);
          task = buildStartMessage({ mediaHost: this.d.jobs.sessionMediaHost, kind: 'narrated-slides', jobId: r.id, jobDir, notes: explainerNotes({ requester: person }) });
        }
      } else {
        const source = files.find((f) => f.purpose === 'shorts_source');
        if (!source) throw new Error('The source video for this request is missing.');
        const framing = (r.framing as Framing | null) ?? 'speaker';
        jobDir = await setupShortsJob({
          dataDir: this.d.dataDir,
          jobId: r.id,
          sourceFile: abs(source.path),
          buildBrief: (sourcePath) =>
            buildShortsBrief({ jobId: r.id, title: r.title, brand: r.brand, brandVersion: pinned?.version ?? null, framing, sourcePath, guidance: r.guidance, requester: person }),
        });
        await withBrand(jobDir);
        task = buildStartMessage({
          kind: 'shorts',
          mediaHost: this.d.jobs.sessionMediaHost,
          jobId: r.id,
          jobDir,
          framing,
          notes: shortsNotes({ requester: person, guidance: r.guidance }),
        });
      }
    } catch (err) {
      await this.fail(r.id, `Couldn't set up the job folder: ${(err as Error).message}`);
      return;
    }

    // The account's ElevenLabs usage before the job spends anything, to measure its own share later.
    await this.d.alerts?.jobStarted(r.id);

    let sessionId: string;
    try {
      ({ sessionId } = await mc.startSession({ name: sessionName(r.title, r.id, r.kind === 'brand' ? 'Brand' : 'Video'), task }));
    } catch (err) {
      if (err instanceof McError && err.unreachable) {
        // Mission Control is down: put it back in line and try again shortly.
        this.mcBackoffUntil = this.now().getTime() + MC_BACKOFF_MS;
        await this.d.db
          .update(requests)
          .set({ status: 'queued', startedAt: null, jobDir, updatedAt: this.now() })
          .where(eq(requests.id, r.id));
        this.log(`Mission Control unreachable; ${r.id} goes back in the queue`, err);
        return;
      }
      await this.d.db.update(requests).set({ jobDir }).where(eq(requests.id, r.id));
      await this.fail(r.id, `Couldn't start the job in Mission Control: ${(err as Error).message}`);
      return;
    }

    await this.d.db
      .update(requests)
      .set({
        mcSessionId: sessionId,
        jobDir,
        activity: 'Starting up',
        updatedAt: this.now(),
      })
      .where(eq(requests.id, r.id));
    await this.event(r.id, 'status_changed', 'Started working on it.', null, { sessionId });
  }

  /**
   * Starts an edit of an approved video: the job folder and its pinned brand stay as they are;
   * status.json goes back to a working state (so the stall and Mission Control rules apply from the first
   * tick) and a NEW session gets the change in its first message.
   */
  private async startRevision(r: VideoRequest, mc: McClient, rev: RevisionInfo): Promise<void> {
    const jobDir = r.jobDir;
    const text = jobDir ? await readStatusFile(jobDir) : null;
    const s = text ? parseStatusJson(text) : null;
    if (!jobDir || !text || !s) {
      await this.fail(r.id, FILES_GONE);
      return;
    }
    // The approved version's working files, so cancelling the edit can put them back exactly. A Retry
    // re-starting the same edit keeps the first snapshot.
    try {
      await snapshotForEdit(jobDir, editBaseDir(this.d.dataDir, r.id, rev.approvalId));
    } catch (err) {
      await this.fail(r.id, `Couldn't keep a copy of the approved version's files before editing: ${(err as Error).message}`);
      return;
    }
    await writeStatusFile(jobDir, {
      ...(JSON.parse(text) as Record<string, unknown>),
      job_id: r.id,
      stage: 'building',
      waiting: null,
      activity: 'Starting the requested changes',
      review: {},
      version: rev.toVersion - 1,
      handled_approvals: s.handledApprovals,
      error: null,
    });
    // Measure this edit's ElevenLabs share on its own (elevenlabsStart was cleared when it was asked for).
    await this.d.alerts?.jobStarted(r.id, rev.approvalId);
    const task = buildRevisionMessage({
      kind: startKind(r),
      jobId: r.id,
      jobDir,
      framing: r.kind === 'shorts' ? ((r.framing as Framing | null) ?? 'speaker') : null,
      mediaHost: this.d.jobs.sessionMediaHost,
      approvedVersion: rev.fromVersion,
      newVersion: rev.toVersion,
      change: rev.message,
    });
    let sessionId: string;
    try {
      ({ sessionId } = await mc.startSession({ name: sessionName(r.title, r.id, 'Edit'), task }));
    } catch (err) {
      if (err instanceof McError && err.unreachable) {
        this.mcBackoffUntil = this.now().getTime() + MC_BACKOFF_MS;
        await this.d.db.update(requests).set({ status: 'queued', startedAt: null, updatedAt: this.now() }).where(eq(requests.id, r.id));
        this.log(`Mission Control unreachable; the edit of ${r.id} goes back in the queue`, err);
        return;
      }
      await this.fail(r.id, `Couldn't start the edit in Mission Control: ${(err as Error).message}`);
      return;
    }
    await this.d.db
      .update(requests)
      .set({ mcSessionId: sessionId, status: 'building', activity: 'Starting the requested changes', updatedAt: this.now() })
      .where(eq(requests.id, r.id));
    await this.event(
      r.id,
      'status_changed',
      `Started making version ${rev.toVersion} with the requested changes. Version ${rev.fromVersion} stays approved until then.`,
      null,
      { sessionId, approvalId: rev.approvalId },
    );
  }

  /** A brand job's folder: its sources, the starting point in brand/, and BRIEF.md. */
  private async setupBrand(r: VideoRequest, person: { name: string | null; email: string }, sourceFiles: string[]): Promise<string> {
    const [brand] = r.brandId != null ? await this.d.db.select().from(brands).where(eq(brands.id, r.brandId)) : [];
    if (!brand) throw new Error('The brand for this job no longer exists.');
    const [base] = r.brandVersionId ? await this.d.db.select().from(brandVersions).where(eq(brandVersions.id, r.brandVersionId)) : [];
    const [source] = r.sourceRequestId ? await this.d.db.select().from(requests).where(eq(requests.id, r.sourceRequestId)) : [];
    const startFrame = base ? null : await sourceFrame(this.d.db, r.sourceRequestId);
    return setupBrandJob({
      dataDir: this.d.dataDir,
      jobId: r.id,
      sourceFiles,
      artDirection: r.artDirection,
      writeStart: async (brandDir) => {
        if (base) await writeBrandFolder(this.d.db, this.d.dataDir, base.id, brandDir);
        else if (startFrame) await writeFile(path.join(brandDir, 'frame.md'), startFrame, 'utf8');
      },
      buildBrief: (sourcePaths) =>
        buildBrandBrief({
          jobId: r.id,
          brandName: brand.name,
          slug: brand.slug,
          baseVersion: base?.version ?? null,
          changes: r.message,
          websiteUrl: r.captureUrl,
          hasArtDirection: !!r.artDirection?.trim(),
          startFrom: startFrame && source ? { requestId: source.id, title: source.title } : null,
          sourcePaths,
          requester: person,
        }),
    });
  }

  // ---------------------------------------------------------------- mirroring status.json

  async pollActive(): Promise<void> {
    const rows = await this.d.db
      .select()
      .from(requests)
      .where(and(inArray(requests.status, [...ACTIVE_STATUSES, 'needs_attention']), isNotNull(requests.jobDir)));
    for (const r of rows) {
      try {
        await this.pollOne(r);
      } catch (err) {
        this.log(`polling ${r.id} failed`, err);
      }
    }
  }

  async pollOne(r: VideoRequest): Promise<void> {
    if (!r.jobDir) return;
    const now = this.now();
    const text = await readStatusFile(r.jobDir);
    const parsed = text ? parseStatusJson(text) : null;
    const hash = parsed && text ? statusHash(text) : null;
    const stored = r.lastStatusJson as StoredStatus | null;
    const changed = hash !== null && hash !== stored?.hash;

    // A job already marked Needs attention stays there unless the session itself moves on.
    if (r.status === 'needs_attention' && !changed) return;
    if (!r.mcSessionId && r.status !== 'needs_attention') return;

    const lastStatusAt = changed ? now : (r.lastStatusAt ?? r.startedAt ?? now);
    const waitingUnanswered = !!parsed?.waiting && hash !== r.ackedStatusHash;
    let mcState: McSessionState = 'unknown';
    // Mission Control is only consulted when the job should be working; a wait is never a failure.
    if (!waitingUnanswered && parsed?.stage !== 'done' && r.mcSessionId && this.d.mc) {
      mcState = await this.d.mc.getSessionState(r.mcSessionId, r.id);
    }
    const ev = evaluateJob({
      file: parsed,
      hash,
      ackedHash: r.ackedStatusHash,
      mcState,
      lastChangeAt: lastStatusAt,
      now,
      stallMs: this.d.jobs.stallMs,
    });

    const patch: Partial<typeof requests.$inferInsert> = { updatedAt: now };
    if (changed && parsed && text) {
      patch.lastStatusJson = { hash, status: JSON.parse(text) } satisfies StoredStatus;
      patch.lastStatusAt = now;
      patch.stage = parsed.stage;
      if (parsed.activity) patch.activity = parsed.activity;
    }
    let newStatus: RequestStatus = r.status;
    // Just answered and the session hasn't rewritten status.json yet: keep what the action set.
    const answeredUnchanged = !changed && hash !== null && hash === r.ackedStatusHash;
    switch (ev.kind) {
      case 'waiting':
        newStatus = ev.status;
        patch.waitingFor = ev.waitingFor;
        patch.error = null;
        if (ev.waitingFor === 'final_review' && parsed) await this.collectDeliverables(r, parsed);
        break;
      case 'working':
        if (!answeredUnchanged) newStatus = ev.status;
        patch.waitingFor = null;
        patch.error = null;
        break;
      case 'failed':
        newStatus = 'needs_attention';
        patch.waitingFor = null;
        patch.error = ev.error;
        break;
      case 'done':
        break; // the session finished; an approval (or an owner) decides what that means
    }
    patch.status = newStatus;
    const nothingNew =
      !changed &&
      newStatus === r.status &&
      (patch.waitingFor === undefined || patch.waitingFor === r.waitingFor) &&
      (patch.error === undefined || patch.error === r.error);
    if (nothingNew) return; // keep "last updated" meaningful: only write real changes

    // Optimistic concurrency: if a teammate acted on this request since we read it, skip this write.
    const [written] = await this.d.db
      .update(requests)
      .set(patch)
      .where(and(eq(requests.id, r.id), unchangedSince(r.updatedAt)))
      .returning({ id: requests.id });
    if (!written) return;

    const postedActivity = changed && !!parsed?.activity && parsed.activity !== r.activity;
    if (postedActivity) await this.event(r.id, 'activity', parsed!.activity!, null);
    if (newStatus !== r.status || (ev.kind === 'waiting' && ev.waitingFor !== r.waitingFor)) {
      if (ev.kind === 'failed') await this.announce(r, `needs attention: ${ev.error}`);
      if (ev.kind === 'waiting') await this.announce(r, waitingSentence(ev.waitingFor, parsed, r.kind));
      if (ev.kind === 'failed') await this.event(r.id, 'error', `Needs attention: ${ev.error}`, null);
      // A plain "Rendering." would just repeat the job's own line; milestones (waits) are always posted.
      else if (ev.kind === 'waiting' || !postedActivity) await this.event(r.id, 'status_changed', statusSentence(newStatus, ev.kind === 'waiting' ? ev.waitingFor : null, parsed, r.kind), null);
    }
  }

  private async collectDeliverables(r: VideoRequest, s: JobStatus): Promise<void> {
    const existing = await this.d.db
      .select({ id: deliverables.id })
      .from(deliverables)
      .where(and(eq(deliverables.requestId, r.id), eq(deliverables.version, s.version)))
      .limit(1);
    if (existing.length) return;
    const copied = await copyDeliverables({
      kind: r.kind,
      dataDir: this.d.dataDir,
      jobId: r.id,
      sourceRoot: r.jobDir!,
      version: s.version,
      review: s.review,
    });
    if (!copied.length) {
      this.log(`${r.id}: final_review listed no readable videos inside the job folder`);
      return;
    }
    await this.d.db.insert(deliverables).values(
      copied.map((c) => ({
        requestId: r.id,
        version: s.version,
        label: c.label,
        path: c.relPath,
        thumbnailPath: c.thumbRelPath,
        durationSeconds: c.durationSeconds,
        sizeBytes: c.sizeBytes,
      })),
    );
    const thumb = copied.find((c) => c.thumbRelPath)?.thumbRelPath;
    if (thumb) await this.d.db.update(requests).set({ thumbnailPath: thumb }).where(eq(requests.id, r.id));
    void this.d.alerts?.jobCheckpoint(r.id); // what this job has spent so far (never blocks)
  }

  // ---------------------------------------------------------------- after approval

  async closeApproved(): Promise<void> {
    const rows = await this.d.db
      .select()
      .from(requests)
      .where(and(eq(requests.status, 'approved'), isNull(requests.sessionClosedAt)));
    for (const r of rows) {
      try {
        const text = r.jobDir ? await readStatusFile(r.jobDir) : null;
        const done = text ? parseStatusJson(text)?.stage === 'done' : false;
        const approvedAt = r.finishedAt ?? r.updatedAt;
        if (!done && this.now().getTime() - approvedAt.getTime() < CLOSE_AFTER_MS) continue;
        await this.closeAndClean(r);
      } catch (err) {
        this.log(`closing ${r.id} failed`, err);
      }
    }
  }

  private async closeAndClean(r: VideoRequest): Promise<void> {
    if (r.mcSessionId && this.d.mc) {
      try {
        await this.d.mc.endSession(r.mcSessionId);
      } catch (err) {
        this.log(`ending session for ${r.id} failed (will not retry)`, err);
      }
    }
    let removed: string[] = [];
    if (r.jobDir) removed = r.kind === 'shorts' ? await cleanupShortsJob(r.jobDir) : await cleanupExplainerJob(r.jobDir);
    // An approved edit no longer needs the copy it could have been cancelled back to (nor any leftovers).
    await dropEditBase(this.d.dataDir, r.id);
    await this.d.db.update(requests).set({ sessionClosedAt: this.now() }).where(eq(requests.id, r.id));
    void this.d.alerts?.jobCheckpoint(r.id);
    await this.event(
      r.id,
      'status_changed',
      removed.length ? 'Finished. Cleared the working files; the videos are kept.' : 'Finished.',
      null,
      { removed },
    );
  }

  // ---------------------------------------------------------------- team actions

  /** `via`: the MCP token's label or "MCP connector" when an agent acted for `user`; null on the web. */
  async act(requestId: string, user: AuthedUser, action: JobAction, via: string | null = null): Promise<{ approvalId?: string }> {
    const r = (await this.d.db.select().from(requests).where(eq(requests.id, requestId)))[0];
    if (!r) throw new HttpError(404, 'This request does not exist.');
    if (action.type === 'cancel') return this.cancel(r, user);
    if (action.type === 'retry') return this.retry(r, user);
    if (action.type === 'change_approved') return this.changeApproved(r, user, action);
    return this.respond(r, user, action, via);
  }

  private async respond(r: VideoRequest, user: AuthedUser, a: Exclude<JobAction, { type: 'cancel' | 'retry' | 'change_approved' }>, via: string | null) {
    const expected: Record<typeof a.type, WaitingFor> = {
      approve_plan: 'plan_approval',
      change_plan: 'plan_approval',
      approve_clips: 'clip_approval',
      change_clips: 'clip_approval',
      approve_final: 'final_review',
      change_final: 'final_review',
      answer: 'question',
    };
    if (r.waitingFor !== expected[a.type] || !r.mcSessionId || !r.jobDir) {
      throw new HttpError(409, 'This step has already been answered, or the job has moved on. Refresh the page.');
    }
    const text = await readStatusFile(r.jobDir);
    const s = text ? parseStatusJson(text) : null;
    if (!s || !text || s.waiting !== r.waitingFor) throw new HttpError(409, 'The job has moved on. Refresh the page.');
    const hash = statusHash(text);
    const who_ = who(user);

    // Validate and build the message before claiming anything.
    let kind: MessageKind;
    let build: (id: string) => string;
    let next: RequestStatus;
    let eventType: 'approval' | 'change_request' | 'comment';
    let line: string;
    let newTalkTrack: VideoRequest['talkTrack'] = null;
    let brandOutputChecked = false;
    const required = requireChange;
    switch (a.type) {
      case 'approve_plan':
        [kind, next, eventType, line] = ['APPROVAL', 'building', 'approval', `${who_} approved the plan.`];
        build = (id) => messages.approvePlan(id, who_, a.comment);
        break;
      case 'change_plan': {
        const c = required(a.comment, ' in the plan');
        [kind, next, eventType, line] = ['CHANGES', 'planning', 'change_request', `${who_} asked for changes to the plan: ${c}`];
        build = (id) => messages.changePlan(id, who_, c);
        break;
      }
      case 'approve_clips': {
        const moments = (await readMoments(r.jobDir, s.review)) ?? [];
        const ids = new Set(moments.map((m) => m.id));
        const drop = [...new Set(a.drop ?? [])].filter((d) => ids.has(d));
        const keep = moments.length - drop.length;
        if (moments.length && keep < 1) throw new HttpError(400, 'Keep at least one clip, or request changes instead.');
        [kind, next, eventType] = ['APPROVAL', 'building', 'approval'];
        line = `${who_} approved the clip list${drop.length ? ` without ${drop.join(', ')}` : ''}.`;
        build = (id) => messages.approveClips(id, who_, drop, keep, a.comment);
        break;
      }
      case 'change_clips': {
        const c = required(a.comment, ' in the clip list');
        [kind, next, eventType, line] = ['CHANGES', 'planning', 'change_request', `${who_} asked for changes to the clip list: ${c}`];
        build = (id) => messages.changeClips(id, who_, c);
        break;
      }
      case 'approve_final':
        if (r.kind === 'brand') {
          // Check the brand files before claiming anything, so a broken output can still get changes.
          try {
            await readBrandOutput(r.jobDir);
          } catch (err) {
            if (err instanceof BrandFilesError) throw new HttpError(409, err.message);
            throw err;
          }
          brandOutputChecked = true;
          [kind, next, eventType, line] = ['APPROVAL', 'approved', 'approval', `${who_} approved the sample frames (round ${s.version}).`];
          build = (id) => messages.approveBrand(id, who_, s.version);
          break;
        }
        [kind, next, eventType, line] = ['APPROVAL', 'approved', 'approval', `${who_} approved version ${s.version}.`];
        build = (id) => messages.approveFinal(id, who_, r.kind as 'explainer' | 'shorts' | 'narrated_slides', s.version);
        break;
      case 'change_final': {
        if (r.kind === 'brand') {
          const c = required(a.comment, ' in the samples');
          [kind, next, eventType, line] = ['CHANGES', 'building', 'change_request', `${who_} asked for changes to the sample frames: ${c}`];
          build = (id) => messages.changeBrand(id, who_, s.version, c);
          break;
        }
        const c = finalChanges(r, who_, s.version, a);
        [kind, next, eventType, line] = ['CHANGES', 'building', 'change_request', `${who_} asked for changes to version ${s.version}: ${c.summary}`];
        build = c.build;
        newTalkTrack = c.talkTrack;
        break;
      }
      case 'answer': {
        const t = a.text?.trim();
        if (!t) throw new HttpError(400, 'Write an answer first.');
        [kind, next, eventType, line] = ['ANSWER', statusForStage(s.stage), 'comment', `${who_} answered: ${t}`];
        build = (id) => messages.answer(id, who_, t);
        break;
      }
    }

    // Claim this exact status.json once: a double-click or a second teammate gets a 409.
    const now = this.now();
    const [claimed] = await this.d.db
      .update(requests)
      .set({
        ackedStatusHash: hash,
        lastApprovalSeq: sql`${requests.lastApprovalSeq} + 1`,
        status: next,
        waitingFor: null,
        lastStatusAt: now,
        updatedAt: now,
        // Approving a new version also ends an edit of an approved video.
        ...(next === 'approved' ? { finishedAt: now, revision: null } : {}),
        // The review panel shows each slide's current narration.
        ...(newTalkTrack ? { talkTrack: newTalkTrack } : {}),
      })
      .where(
        and(
          eq(requests.id, r.id),
          eq(requests.waitingFor, r.waitingFor!),
          sql`${requests.ackedStatusHash} is distinct from ${hash}`,
        ),
      )
      .returning({ seq: requests.lastApprovalSeq });
    if (!claimed) throw new HttpError(409, 'Someone already answered this step.');

    const id = approvalId(kind, r.id, claimed.seq);
    const message = build(id);
    let published: number | null = null;
    if (brandOutputChecked) {
      try {
        published = await publishBrandVersion(this.d.db, this.d.dataDir, r, s.version, user.id);
      } catch (err) {
        await this.d.db
          .update(requests)
          .set({ ackedStatusHash: r.ackedStatusHash, status: r.status, waitingFor: r.waitingFor, finishedAt: null, revision: r.revision, updatedAt: this.now() })
          .where(eq(requests.id, r.id));
        if (err instanceof BrandFilesError) throw new HttpError(409, err.message);
        throw err;
      }
    }
    try {
      await this.d.mc!.sendMessage(r.mcSessionId, message);
    } catch (err) {
      if (next !== 'approved') {
        // Undo the claim so the team can try again.
        await this.d.db
          .update(requests)
          .set({ ackedStatusHash: r.ackedStatusHash, status: r.status, waitingFor: r.waitingFor, talkTrack: r.talkTrack, updatedAt: this.now() })
          .where(eq(requests.id, r.id));
        throw new HttpError(502, `Couldn't reach the job to pass that on (${(err as Error).message}). Try again in a minute.`);
      }
      // A final approval doesn't need the session's help; closing below still happens.
      this.log(`approval message for ${r.id} not delivered`, err);
    }
    if (next === 'approved') {
      await this.d.db
        .update(deliverables)
        .set({ approved: true, approvedBy: user.id, approvedAt: now })
        .where(and(eq(deliverables.requestId, r.id), eq(deliverables.version, s.version)));
    }
    await this.event(r.id, eventType, line, user.id, { approvalId: id, message });
    if (published != null) {
      await this.event(r.id, 'status_changed', `Brand version ${published} is live. New videos use it from now on.`, null, { brandVersion: published });
      await this.announce(r, `approved by ${who_}: brand version ${published} is live.`);
    } else if (next === 'approved') await this.announce(r, `approved by ${who_} (version ${s.version}).`);
    if (next === 'approved' && r.kind !== 'brand' && this.d.onVideoApproved) {
      try {
        await this.d.onVideoApproved({ requestId: r.id, version: s.version, user, via });
      } catch (err) {
        this.log(`after-approval step for ${r.id} failed`, err);
      }
    }
    return { approvalId: id };
  }

  /**
   * "Request changes" on an approved video: the request goes back in the queue with the change
   * stored on it; startQueued then starts a new session in the kept job folder. Validated exactly like
   * changes at final review. Claimed atomically, so a double-click can't open two edits.
   */
  private async changeApproved(r: VideoRequest, user: AuthedUser, a: ChangeAction) {
    if (r.kind === 'brand') throw new HttpError(409, BRAND_EDIT);
    if (r.status !== 'approved') {
      throw new HttpError(
        409,
        r.revision
          ? 'Changes to this video are already being made. Wait for the new version, or cancel the edit.'
          : "This video isn't approved yet, so use the review's own Request changes. Refresh the page.",
      );
    }
    if (!r.sessionClosedAt) throw new HttpError(409, 'Just approved and still wrapping up. Try again in a couple of minutes.');
    const text = r.jobDir ? await readStatusFile(r.jobDir) : null;
    const s = text ? parseStatusJson(text) : null;
    if (!s) throw new HttpError(409, FILES_GONE);
    const [{ approvedMax, anyMax }] = await this.d.db
      .select({
        approvedMax: sql<number | null>`max(${deliverables.version}) filter (where ${deliverables.approved})`,
        anyMax: sql<number | null>`max(${deliverables.version})`,
      })
      .from(deliverables)
      .where(eq(deliverables.requestId, r.id));
    const fromVersion = approvedMax ?? s.version;
    // A cancelled edit may already have used the next number; never reuse one.
    const toVersion = Math.max(fromVersion, anyMax ?? 0, s.version) + 1;
    const who_ = who(user);
    const c = finalChanges(r, who_, fromVersion, a, toVersion);
    const seq = r.lastApprovalSeq + 1;
    const id = approvalId('CHANGES', r.id, seq);
    const now = this.now();
    const revision: RevisionInfo = {
      fromVersion,
      toVersion,
      approvalId: id,
      message: c.build(id),
      summary: c.summary,
      requestedBy: user.id,
      requestedAt: now.toISOString(),
      previousSessionId: r.mcSessionId,
      previousTalkTrack: c.talkTrack ? r.talkTrack : null,
    };
    const [claimed] = await this.d.db
      .update(requests)
      .set({
        status: 'queued',
        revision,
        lastApprovalSeq: seq,
        finishedAt: null,
        sessionClosedAt: null,
        startedAt: null,
        waitingFor: null,
        error: null,
        mcSessionId: null,
        ackedStatusHash: null,
        activity: null,
        // The edit's ElevenLabs share is measured from its own start (alerts.jobStarted).
        elevenlabsStart: null,
        updatedAt: now,
        ...(c.talkTrack ? { talkTrack: c.talkTrack } : {}),
      })
      .where(
        and(
          eq(requests.id, r.id),
          eq(requests.status, 'approved'),
          isNotNull(requests.sessionClosedAt),
          isNull(requests.revision),
          eq(requests.lastApprovalSeq, r.lastApprovalSeq),
        ),
      )
      .returning({ id: requests.id });
    if (!claimed) throw new HttpError(409, 'Someone already asked for changes to this video. Refresh the page.');
    await this.event(r.id, 'change_request', `${who_} asked for changes to approved version ${fromVersion}: ${c.summary}`, user.id, {
      approvalId: id,
      message: revision.message,
      previousSessionId: r.mcSessionId,
    });
    await this.announce(r, `${who_} asked for changes to approved version ${fromVersion}. Version ${toVersion} is in the queue.`);
    return { approvalId: id };
  }

  private async retry(r: VideoRequest, user: AuthedUser) {
    if (r.status !== 'needs_attention') throw new HttpError(409, 'Only a stuck job can be retried.');
    const now = this.now();
    if (!r.mcSessionId) {
      // It never got going: put it back in line to start from scratch.
      await this.d.db
        .update(requests)
        .set({ status: 'queued', error: null, startedAt: null, updatedAt: now })
        .where(and(eq(requests.id, r.id), eq(requests.status, 'needs_attention')));
      await this.event(r.id, 'status_changed', `${who(user)} pressed Retry. It's back in the queue.`, user.id);
      return {};
    }
    const text = r.jobDir ? await readStatusFile(r.jobDir) : null;
    const handled = (text ? parseStatusJson(text)?.handledApprovals : null) ?? [];
    const message = buildContinueMessage({
      kind: r.kind === 'brand' ? 'brand' : startKind(r),
      jobId: r.id,
      jobDir: r.jobDir ?? jobFolder(this.d.dataDir, r.id),
      framing: r.kind === 'shorts' ? ((r.framing as Framing | null) ?? 'speaker') : null,
      mediaHost: this.d.jobs.sessionMediaHost,
      pending: await this.lastRelayedMessage(r.id, handled),
    });
    const [claimed] = await this.d.db
      .update(requests)
      .set({
        status: 'building',
        error: null,
        waitingFor: null,
        // The failure in the current status.json has now been handled.
        ackedStatusHash: text ? statusHash(text) : r.ackedStatusHash,
        lastStatusAt: now,
        updatedAt: now,
      })
      .where(and(eq(requests.id, r.id), eq(requests.status, 'needs_attention')))
      .returning({ id: requests.id });
    if (!claimed) throw new HttpError(409, 'Someone already retried this.');
    try {
      await this.d.mc!.sendMessage(r.mcSessionId, message);
    } catch (err) {
      await this.d.db
        .update(requests)
        .set({ status: 'needs_attention', error: r.error, ackedStatusHash: r.ackedStatusHash, updatedAt: this.now() })
        .where(eq(requests.id, r.id));
      throw new HttpError(502, `Couldn't reach the job (${(err as Error).message}). Try again in a minute.`);
    }
    await this.event(r.id, 'status_changed', `${who(user)} pressed Retry. The job is picking up where it left off.`, user.id, { message });
    return {};
  }

  /**
   * The last APPROVAL / CHANGES / ANSWER relayed to this job (kept on its event), unless status.json lists its
   * id as handled. Retry repeats it, so a session that lost it can still act on it.
   */
  private async lastRelayedMessage(requestId: string, handled: string[]): Promise<string | null> {
    const rows = await this.d.db
      .select({ data: events.data })
      .from(events)
      .where(and(eq(events.requestId, requestId), inArray(events.type, ['approval', 'change_request', 'comment'])))
      .orderBy(desc(events.id));
    for (const { data } of rows) {
      const d = data as { approvalId?: unknown; message?: unknown } | null;
      if (typeof d?.approvalId !== 'string' || typeof d.message !== 'string') continue;
      return handled.includes(d.approvalId) ? null : d.message;
    }
    return null;
  }

  private async cancel(r: VideoRequest, user: AuthedUser) {
    if (r.revision) return this.cancelRevision(r, user, r.revision);
    const now = this.now();
    const [claimed] = await this.d.db
      .update(requests)
      .set({ status: 'cancelled', waitingFor: null, finishedAt: now, sessionClosedAt: now, updatedAt: now })
      .where(and(eq(requests.id, r.id), sql`${requests.status} not in ('approved', 'cancelled')`))
      .returning({ id: requests.id });
    if (!claimed) throw new HttpError(409, 'This request is already finished.');
    let note = '';
    if (r.mcSessionId && this.d.mc) {
      try {
        await this.d.mc.endSession(r.mcSessionId);
      } catch (err) {
        note = ' (Mission Control could not be reached to stop the session; someone may need to end it by hand.)';
        this.log(`ending session for cancelled ${r.id} failed`, err);
      }
    }
    await this.event(r.id, 'cancelled', `${who(user)} cancelled this request.${note}`, user.id);
    void this.d.alerts?.jobCheckpoint(r.id);
    return {};
  }

  /** Cancelling an edit of an approved video: back to approved, with the version that was approved. */
  private async cancelRevision(r: VideoRequest, user: AuthedUser, rev: RevisionInfo) {
    const now = this.now();
    const [claimed] = await this.d.db
      .update(requests)
      .set({
        status: 'approved',
        revision: null,
        waitingFor: null,
        error: null,
        finishedAt: now,
        sessionClosedAt: now,
        updatedAt: now,
        ...(rev.previousTalkTrack ? { talkTrack: rev.previousTalkTrack } : {}),
      })
      .where(and(eq(requests.id, r.id), isNotNull(requests.revision), sql`${requests.status} not in ('approved', 'cancelled')`))
      .returning({ id: requests.id });
    if (!claimed) throw new HttpError(409, 'This edit has already finished or been cancelled. Refresh the page.');
    let note = '';
    if (r.mcSessionId && this.d.mc) {
      try {
        await this.d.mc.endSession(r.mcSessionId);
      } catch (err) {
        note = ' (Mission Control could not be reached to stop the session; someone may need to end it by hand.)';
        this.log(`ending the edit session for ${r.id} failed`, err);
      }
    }
    if (r.jobDir) {
      try {
        // Everything the edit changed goes back to the approved version, so the next edit starts from it.
        const base = editBaseDir(this.d.dataDir, r.id, rev.approvalId);
        await restoreIfPresent(r.jobDir, base);
        if (r.kind === 'shorts') await cleanupShortsJob(r.jobDir);
        else await cleanupExplainerJob(r.jobDir);
        await dropEditBase(this.d.dataDir, r.id);
      } catch (err) {
        this.log(`tidying ${r.id} after a cancelled edit failed`, err);
      }
    }
    await this.event(r.id, 'cancelled', `${who(user)} cancelled the edit. Version ${rev.fromVersion} is still the approved one.${note}`, user.id);
    void this.d.alerts?.jobCheckpoint(r.id);
    return {};
  }

  // ---------------------------------------------------------------- helpers

  private async fail(id: string, error: string): Promise<void> {
    const [r] = await this.d.db
      .update(requests)
      .set({ status: 'needs_attention', error, waitingFor: null, updatedAt: this.now() })
      .where(eq(requests.id, id))
      .returning();
    await this.event(id, 'error', `Needs attention: ${error}`, null);
    if (r) await this.announce(r, `needs attention: ${error}`);
  }

  /**
   * One Slack post naming the request and its requester (test 8). Never blocks. A private
   * request posts nothing; making it public later doesn't replay what was skipped.
   */
  private async announce(r: VideoRequest, what: string): Promise<void> {
    if (!this.d.notifier) return;
    try {
      // Read the flag fresh: it may have been switched since `r` was loaded.
      const [now] = await this.d.db.select({ private: requests.private }).from(requests).where(eq(requests.id, r.id));
      if (now?.private ?? r.private) return;
      const [u] = await this.d.db.select().from(users).where(eq(users.id, r.requesterId));
      const link = requestLink(this.d.publicUrl ?? '', r.id, r.title);
      this.d.notifier.post(`${link} (requested by ${u ? personName(u) : 'someone'}): ${what}`);
    } catch (err) {
      this.log(`slack post for ${r.id} failed`, err);
    }
  }

  private async event(
    requestId: string,
    type: (typeof events.$inferInsert)['type'],
    message: string,
    actorId: number | null,
    data?: Record<string, unknown>,
  ): Promise<void> {
    // The session's own line and the app's milestone often say the same thing; post it once.
    const [prev] = await this.d.db
      .select({ type: events.type, message: events.message })
      .from(events)
      .where(and(eq(events.requestId, requestId), ne(events.type, 'comment')))
      .orderBy(desc(events.createdAt), desc(events.id))
      .limit(1);
    if (repeatsPrevious(prev, { type, message })) return;
    await this.d.db.insert(events).values({ requestId, type, message, actorId, data: data ?? null });
  }
}

/** Restores an edit's snapshot when one was made (an edit cancelled while still queued has none). */
async function restoreIfPresent(jobDir: string, base: string): Promise<void> {
  const made = await stat(base).then(
    (st) => st.isDirectory(),
    () => false,
  );
  if (made) await restoreFromEdit(jobDir, base);
}

/** The KIND a job session is started with (narrated slides redesigned in motion run the explainer flow). */
function startKind(r: VideoRequest): 'explainer' | 'shorts' | 'narrated-slides' {
  if (r.kind === 'shorts') return 'shorts';
  if (r.kind === 'narrated_slides' && r.look !== 'redesign') return 'narrated-slides';
  return 'explainer';
}

function requireChange(c: string | undefined, what: string): string {
  if (!c?.trim()) throw new HttpError(400, `Say what should change${what}.`);
  return c.trim();
}

/**
 * A change to a finished video (at final review, or to an approved one): validated, summarised for the
 * activity feed, and the CHANGES message builder. Narrated slides also return the updated talk track.
 */
function finalChanges(
  r: VideoRequest,
  who_: string,
  version: number,
  a: ChangeAction,
  next = version + 1,
): { summary: string; build: (id: string) => string; talkTrack: VideoRequest['talkTrack'] } {
  const perClip = Object.fromEntries(Object.entries(a.perClip ?? {}).filter(([, v]) => typeof v === 'string' && v.trim()));
  if (r.kind === 'narrated_slides') {
    const track = r.talkTrack ?? [];
    const slides = Object.fromEntries(
      Object.entries(a.slides ?? {})
        .filter(([, v]) => typeof v === 'string' && v.trim())
        .map(([k, v]) => [String(Number(k)), v.trim()]),
    );
    for (const n of Object.keys(slides)) {
      const old = track.find((t) => t.slide === Number(n));
      if (!old) throw new HttpError(400, `There is no slide ${n}.`);
      if (old.text.trim() === slides[n]) delete slides[n]; // unchanged
    }
    if (!Object.keys(slides).length) requireChange(a.comment, '');
    const summary = [...Object.entries(slides).map(([n, t]) => `slide ${n} now says “${t}”`), a.comment?.trim()].filter(Boolean).join('; ');
    return {
      summary,
      build: (id) => messages.changeSlides(id, who_, version, a.comment ?? null, slides, next),
      talkTrack: Object.keys(slides).length ? track.map((t) => (slides[String(t.slide)] ? { ...t, text: slides[String(t.slide)] } : t)) : null,
    };
  }
  if (r.kind === 'explainer' || !Object.keys(perClip).length) requireChange(a.comment, '');
  const summary = [a.comment?.trim(), ...Object.entries(perClip).map(([k, v]) => `${k}: ${v.trim()}`)].filter(Boolean).join('; ');
  return {
    summary,
    build: (id) =>
      r.kind === 'explainer'
        ? messages.changeExplainer(id, who_, version, a.comment!, next)
        : messages.changeShorts(id, who_, version, a.comment ?? null, perClip),
    talkTrack: null,
  };
}

/**
 * The row hasn't been written since we read it. Postgres keeps microseconds and JavaScript
 * milliseconds, so compare within a small window instead of exactly.
 */
function unchangedSince(readAt: Date) {
  return sql`${requests.updatedAt} > ${new Date(readAt.getTime() - 1)} and ${requests.updatedAt} < ${new Date(readAt.getTime() + 2)}`;
}

function waitingSentence(waiting: WaitingFor, s: JobStatus | null, kind?: VideoRequest['kind']): string {
  if (waiting === 'final_review' && kind === 'brand') return `sample frames (round ${s?.version ?? 1}) are ready for approval.`;
  switch (waiting) {
    case 'plan_approval':
      return 'the script and storyboard are waiting for approval.';
    case 'clip_approval':
      return 'the clip list is waiting for approval.';
    case 'question':
      return 'the job has a question for the team.';
    case 'final_review':
      return `version ${s?.version ?? 1} is ready for review.`;
  }
}

function statusSentence(status: RequestStatus, waiting: WaitingFor | null, s: JobStatus | null, kind?: VideoRequest['kind']): string {
  if (waiting === 'final_review' && kind === 'brand') return `Sample frames (round ${s?.version ?? 1}) are ready for approval.`;
  if (waiting === 'plan_approval') return 'The script and storyboard are ready for approval.';
  if (waiting === 'clip_approval') return 'The clip list is ready for approval.';
  if (waiting === 'question') return 'The job has a question for the team.';
  if (waiting === 'final_review') return `Version ${s?.version ?? 1} is ready for review.`;
  switch (status) {
    case 'planning':
      return 'Planning.';
    case 'building':
      return 'Building.';
    case 'rendering':
      return 'Rendering.';
    default:
      return 'Working on it.';
  }
}
