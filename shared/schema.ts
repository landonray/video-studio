import {
  bigint,
  boolean,
  index,
  integer,
  json,
  jsonb,
  pgEnum,
  pgTable,
  real,
  serial,
  text,
  timestamp,
  uniqueIndex,
  varchar,
} from 'drizzle-orm/pg-core';
import { ASSET_PURPOSES, REQUEST_KINDS, REQUEST_STATUSES, WAITING_FOR } from './constants.js';

// Spec §4.7. Files (videos, images) live on disk under VIDEO_STUDIO_DATA_DIR; tables hold paths only.

export const requestKind = pgEnum('request_kind', REQUEST_KINDS);
export const requestStatus = pgEnum('request_status', REQUEST_STATUSES);
export const waitingFor = pgEnum('waiting_for', WAITING_FOR);
export const assetPurpose = pgEnum('asset_purpose', ASSET_PURPOSES);
export const eventType = pgEnum('event_type', [
  'created',
  'status_changed',
  'activity',
  'approval',
  'change_request',
  'comment',
  'alert',
  'error',
  'cancelled',
]);
export const alertKind = pgEnum('alert_kind', ['elevenlabs_usage', 'elevenlabs_job', 'runaway_job', 'disk_space']);

export interface TalkTrackEntry {
  slide: number;
  text: string;
}

/**
 * An edit of an approved video in progress: set when someone asks for changes after
 * approval, cleared when the new version is approved or the edit is cancelled.
 */
export interface RevisionInfo {
  /** The approved version the edit starts from. */
  fromVersion: number;
  /** The version the edit renders: fromVersion + 1, or higher when a cancelled edit already used that number. */
  toVersion: number;
  /** chg-<request>-<n>, the id the session records in handled_approvals. */
  approvalId: string;
  /** The CHANGES message exactly as it would be relayed at final review. */
  message: string;
  /** One plain line for the activity feed and the page. */
  summary: string;
  requestedBy: number;
  requestedAt: string;
  /** The session that made the approved version (ended at approval). */
  previousSessionId: string | null;
  /** Narrated slides: the talk track before this edit, restored if the edit is cancelled. */
  previousTalkTrack: TalkTrackEntry[] | null;
}

const timestamps = {
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
};

export const users = pgTable('users', {
  id: serial('id').primaryKey(),
  email: text('email').notNull().unique(), // stored lower-case
  name: text('name'),
  avatarUrl: text('avatar_url'),
  lastSeenAt: timestamp('last_seen_at', { withTimezone: true }),
  /** Their own default narration voice (ElevenLabs id and name at the time it was saved). Null = none chosen. */
  defaultVoiceId: text('default_voice_id'),
  defaultVoiceName: text('default_voice_name'),
  ...timestamps,
});

export const requests = pgTable(
  'requests',
  {
    /** Short random id; doubles as the job id in folder and session names. */
    id: varchar('id', { length: 16 }).primaryKey(),
    kind: requestKind('kind').notNull(),
    title: text('title').notNull(),
    requesterId: integer('requester_id')
      .notNull()
      .references(() => users.id),
    status: requestStatus('status').notNull().default('queued'),
    /**
     * Hidden from everyone but OWNER_EMAILS (as if it didn't exist). Only an owner's request can be
     * private; theirs start private, everyone else's are always shared. Old rows default to shared.
     */
    private: boolean('private').notNull().default(false),
    /**
     * How the request was made when it wasn't the web form: a service token's label (shown as
     * "via <label>"), or "MCP connector" for a person signed in through an MCP client. Null = the app.
     */
    createdVia: text('created_via'),

    // Brief — explainer (§3.3)
    message: text('message'),
    audience: text('audience'),
    lengthSeconds: integer('length_seconds'),
    aspect: text('aspect'),
    /** A saved brand's slug (or `custom`). Kept as text so a retired or renamed brand still reads on old requests. */
    brand: text('brand').notNull(),
    /**
     * Videos: the saved brand they use. Brand jobs: the brand being made or edited. Null for `custom`
     * and for requests made before saved brands existed.
     */
    brandId: integer('brand_id'),
    /**
     * Videos: the exact brand version, pinned when the request is submitted, so a new version never
     * changes a video in progress. Brand jobs: the version an edit starts from (null for a new brand).
     */
    brandVersionId: integer('brand_version_id'),
    /** Brand jobs: "start from a finished video" — that request's frame.md is the starting point. */
    sourceRequestId: varchar('source_request_id', { length: 16 }),
    voiceId: text('voice_id'),
    voiceName: text('voice_name'),
    captureUrl: text('capture_url'),
    script: text('script'),
    scriptMode: text('script_mode'),
    artDirection: text('art_direction'),
    skipStoryboard: boolean('skip_storyboard').notNull().default(false),
    // Brief — shorts (§3.4)
    guidance: text('guidance'),
    /** What's in the recording: "speaker" (cropped to vertical) or "slides" (whole frame fitted in over a blur). */
    framing: text('framing'),
    // Brief — narrated slides (§3.4b). Format reuses `aspect`, voice reuses voiceId/voiceName.
    /** "exact" (keep the slides) or "redesign" (runs the explainer flow). */
    look: text('look'),
    captions: boolean('captions'),
    music: boolean('music'),
    /** One entry per slide, in order: { slide: 1, text: "…" }. Kept current when a review changes a slide. */
    talkTrack: jsonb('talk_track').$type<TalkTrackEntry[]>(),

    // Job orchestration (filled by Phase 2's scheduler and status.json mirror)
    stage: text('stage'),
    activity: text('activity'),
    waitingFor: waitingFor('waiting_for'),
    mcSessionId: text('mc_session_id'),
    jobDir: text('job_dir'),
    /** Last status.json content seen, for change detection and debugging. */
    lastStatusJson: jsonb('last_status_json'),
    lastStatusAt: timestamp('last_status_at', { withTimezone: true }),
    /** Highest approval message number sent to the session (duplicate-delivery guard, §4.2 step 5). */
    lastApprovalSeq: integer('last_approval_seq').notNull().default(0),
    error: text('error'),
    /**
     * Hash of the status.json the app has already acted on (answered a wait, or retried a failure).
     * Until the session rewrites status.json, that same wait/failure is not shown again.
     */
    ackedStatusHash: text('acked_status_hash'),
    /** When the app ended the Mission Control session after a final approval (null while it's open). */
    sessionClosedAt: timestamp('session_closed_at', { withTimezone: true }),
    /** An edit of the approved video in progress; null otherwise. */
    revision: jsonb('revision').$type<RevisionInfo>(),
    thumbnailPath: text('thumbnail_path'),
    /** ElevenLabs usage when the job started, to measure what one job used. */
    elevenlabsStart: jsonb('elevenlabs_start').$type<{ count: number; resetUnix: number | null; edit?: string }>(),
    /** When the job last started actively working (planning/building/rendering); null while it waits. */
    workingSince: timestamp('working_since', { withTimezone: true }),
    startedAt: timestamp('started_at', { withTimezone: true }),
    finishedAt: timestamp('finished_at', { withTimezone: true }),
    ...timestamps,
  },
  (t) => [
    index('requests_status_idx').on(t.status),
    index('requests_requester_idx').on(t.requesterId),
    index('requests_created_idx').on(t.createdAt),
  ],
);

export const assets = pgTable(
  'assets',
  {
    id: serial('id').primaryKey(),
    requestId: varchar('request_id', { length: 16 })
      .notNull()
      .references(() => requests.id),
    purpose: assetPurpose('purpose').notNull(),
    originalName: text('original_name').notNull(),
    /** Path relative to VIDEO_STUDIO_DATA_DIR, e.g. uploads/<request-id>/<file>. */
    path: text('path').notNull(),
    mimeType: text('mime_type').notNull(),
    sizeBytes: bigint('size_bytes', { mode: 'number' }).notNull(),
    uploadedBy: integer('uploaded_by').references(() => users.id),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [index('assets_request_idx').on(t.requestId)],
);

export const deliverables = pgTable(
  'deliverables',
  {
    id: serial('id').primaryKey(),
    requestId: varchar('request_id', { length: 16 })
      .notNull()
      .references(() => requests.id),
    /** v1, v2, … for explainers; for shorts each clip is its own row within a version. */
    version: integer('version').notNull(),
    label: text('label'),
    path: text('path').notNull(),
    thumbnailPath: text('thumbnail_path'),
    durationSeconds: real('duration_seconds'),
    sizeBytes: bigint('size_bytes', { mode: 'number' }),
    approved: boolean('approved').notNull().default(false),
    approvedBy: integer('approved_by').references(() => users.id),
    approvedAt: timestamp('approved_at', { withTimezone: true }),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [index('deliverables_request_idx').on(t.requestId)],
);

export const events = pgTable(
  'events',
  {
    id: serial('id').primaryKey(),
    requestId: varchar('request_id', { length: 16 })
      .notNull()
      .references(() => requests.id),
    type: eventType('type').notNull(),
    /** Plain-English line shown in the activity feed. */
    message: text('message').notNull(),
    /** Who did it; null means the system. */
    actorId: integer('actor_id').references(() => users.id),
    data: jsonb('data'),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [index('events_request_idx').on(t.requestId, t.createdAt)],
);

export const alerts = pgTable(
  'alerts',
  {
    id: serial('id').primaryKey(),
    kind: alertKind('kind').notNull(),
    requestId: varchar('request_id', { length: 16 }).references(() => requests.id),
    message: text('message').notNull(),
    data: jsonb('data'),
    /** Stops the same alert firing twice, e.g. "elevenlabs_usage:2026-10:80". */
    dedupeKey: text('dedupe_key').notNull(),
    sentAt: timestamp('sent_at', { withTimezone: true }),
    /** Someone on ALERT_EMAILS closed the home-page banner for it. */
    dismissedAt: timestamp('dismissed_at', { withTimezone: true }),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [uniqueIndex('alerts_dedupe_idx').on(t.dedupeKey)],
);

/**
 * Saved brands. Anyone signed in can create one; only owners (OWNER_EMAILS) can
 * make a brand official and edit or retire official ones. A brand is pickable once it has a version.
 */
export const brands = pgTable(
  'brands',
  {
    id: serial('id').primaryKey(),
    /** Stable id, used in requests.brand, BRIEF.md and the MCP tools, e.g. "example". Never changes. */
    slug: text('slug').notNull(),
    name: text('name').notNull(),
    official: boolean('official').notNull().default(false),
    /**
     * Private brands: only owners (OWNER_EMAILS) can see or use them; for
     * everyone else they don't exist. Only owners set it, and only on brands no teammate made.
     */
    private: boolean('private').notNull().default(false),
    createdBy: integer('created_by').references(() => users.id),
    /** Retired brands leave the pickers; requests that used them keep their name. */
    retiredAt: timestamp('retired_at', { withTimezone: true }),
    ...timestamps,
  },
  (t) => [uniqueIndex('brands_slug_idx').on(t.slug)],
);

/** One approved look of a brand. Never edited after it's written: a change is a new version. */
export const brandVersions = pgTable(
  'brand_versions',
  {
    id: serial('id').primaryKey(),
    brandId: integer('brand_id')
      .notNull()
      .references(() => brands.id),
    version: integer('version').notNull(),
    /** The HyperFrames frame spec the video sessions copy to JOB_DIR/frame.md. */
    frameMd: text('frame_md').notNull(),
    /** Shorts / narrated-slides caption style: { font, text, highlight, fixes }. Null = no captions style. */
    captions: jsonb('captions').$type<BrandCaptions>(),
    /** Folder relative to VIDEO_STUDIO_DATA_DIR holding logos/, fonts/ and samples/ (null = text only). */
    dir: text('dir'),
    /** Sample stills shown on the Brands page, in order, relative to `dir`. */
    samples: jsonb('samples').$type<BrandSample[]>().notNull().default([]),
    /** Where the look came from (the session's notes, or the seed migration's note). */
    sourceNotes: text('source_notes'),
    createdBy: integer('created_by').references(() => users.id),
    /** The brand job that produced it; null for the imported originals. */
    requestId: varchar('request_id', { length: 16 }),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [uniqueIndex('brand_versions_brand_version_idx').on(t.brandId, t.version)],
);

export interface BrandCaptions {
  /** A font file in the version's fonts/ folder, or one of the runner's (Inter-800.woff2). */
  font: string;
  text: string;
  highlight: string;
  /** Words the transcriber mishears → their spelling in captions. */
  fixes?: Record<string, string>;
}

export interface BrandSample {
  file: string;
  label: string;
}

/** Login sessions, managed by connect-pg-simple (its standard table shape). */
export const userSessions = pgTable(
  'user_sessions',
  {
    sid: varchar('sid').primaryKey(),
    sess: json('sess').notNull(),
    expire: timestamp('expire', { precision: 6 }).notNull(),
  },
  (t) => [index('IDX_user_sessions_expire').on(t.expire)],
);

export type User = typeof users.$inferSelect;
export type VideoRequest = typeof requests.$inferSelect;
export type Asset = typeof assets.$inferSelect;
export type EventRow = typeof events.$inferSelect;
export type Deliverable = typeof deliverables.$inferSelect;
export type Alert = typeof alerts.$inferSelect;
export type BrandRow = typeof brands.$inferSelect;
export type BrandVersion = typeof brandVersions.$inferSelect;
