CREATE TYPE "alert_kind" AS ENUM('elevenlabs_usage', 'elevenlabs_job', 'runaway_job', 'disk_space');--> statement-breakpoint
CREATE TYPE "asset_purpose" AS ENUM('explainer_asset', 'shorts_source', 'slides_deck', 'brand_asset', 'slide_image');--> statement-breakpoint
CREATE TYPE "event_type" AS ENUM('created', 'status_changed', 'activity', 'approval', 'change_request', 'comment', 'alert', 'error', 'cancelled');--> statement-breakpoint
CREATE TYPE "request_kind" AS ENUM('explainer', 'shorts', 'narrated_slides', 'brand');--> statement-breakpoint
CREATE TYPE "request_status" AS ENUM('queued', 'planning', 'waiting_for_approval', 'building', 'rendering', 'ready_for_review', 'approved', 'needs_attention', 'cancelled');--> statement-breakpoint
CREATE TYPE "waiting_for" AS ENUM('plan_approval', 'clip_approval', 'final_review', 'question');--> statement-breakpoint
CREATE TABLE "alerts" (
	"id" serial PRIMARY KEY NOT NULL,
	"kind" "alert_kind" NOT NULL,
	"request_id" varchar(16),
	"message" text NOT NULL,
	"data" jsonb,
	"dedupe_key" text NOT NULL,
	"sent_at" timestamp with time zone,
	"dismissed_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "assets" (
	"id" serial PRIMARY KEY NOT NULL,
	"request_id" varchar(16) NOT NULL,
	"purpose" "asset_purpose" NOT NULL,
	"original_name" text NOT NULL,
	"path" text NOT NULL,
	"mime_type" text NOT NULL,
	"size_bytes" bigint NOT NULL,
	"uploaded_by" integer,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "brand_versions" (
	"id" serial PRIMARY KEY NOT NULL,
	"brand_id" integer NOT NULL,
	"version" integer NOT NULL,
	"frame_md" text NOT NULL,
	"captions" jsonb,
	"dir" text,
	"samples" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"source_notes" text,
	"created_by" integer,
	"request_id" varchar(16),
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "brands" (
	"id" serial PRIMARY KEY NOT NULL,
	"slug" text NOT NULL,
	"name" text NOT NULL,
	"official" boolean DEFAULT false NOT NULL,
	"private" boolean DEFAULT false NOT NULL,
	"created_by" integer,
	"retired_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "deliverables" (
	"id" serial PRIMARY KEY NOT NULL,
	"request_id" varchar(16) NOT NULL,
	"version" integer NOT NULL,
	"label" text,
	"path" text NOT NULL,
	"thumbnail_path" text,
	"duration_seconds" real,
	"size_bytes" bigint,
	"approved" boolean DEFAULT false NOT NULL,
	"approved_by" integer,
	"approved_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "events" (
	"id" serial PRIMARY KEY NOT NULL,
	"request_id" varchar(16) NOT NULL,
	"type" "event_type" NOT NULL,
	"message" text NOT NULL,
	"actor_id" integer,
	"data" jsonb,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "requests" (
	"id" varchar(16) PRIMARY KEY NOT NULL,
	"kind" "request_kind" NOT NULL,
	"title" text NOT NULL,
	"requester_id" integer NOT NULL,
	"status" "request_status" DEFAULT 'queued' NOT NULL,
	"private" boolean DEFAULT false NOT NULL,
	"created_via" text,
	"message" text,
	"audience" text,
	"length_seconds" integer,
	"aspect" text,
	"brand" text NOT NULL,
	"brand_id" integer,
	"brand_version_id" integer,
	"source_request_id" varchar(16),
	"voice_id" text,
	"voice_name" text,
	"capture_url" text,
	"script" text,
	"script_mode" text,
	"art_direction" text,
	"skip_storyboard" boolean DEFAULT false NOT NULL,
	"guidance" text,
	"framing" text,
	"look" text,
	"captions" boolean,
	"music" boolean,
	"talk_track" jsonb,
	"stage" text,
	"activity" text,
	"waiting_for" "waiting_for",
	"mc_session_id" text,
	"job_dir" text,
	"last_status_json" jsonb,
	"last_status_at" timestamp with time zone,
	"last_approval_seq" integer DEFAULT 0 NOT NULL,
	"error" text,
	"acked_status_hash" text,
	"session_closed_at" timestamp with time zone,
	"revision" jsonb,
	"thumbnail_path" text,
	"elevenlabs_start" jsonb,
	"working_since" timestamp with time zone,
	"started_at" timestamp with time zone,
	"finished_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "user_sessions" (
	"sid" varchar PRIMARY KEY NOT NULL,
	"sess" json NOT NULL,
	"expire" timestamp (6) NOT NULL
);
--> statement-breakpoint
CREATE TABLE "users" (
	"id" serial PRIMARY KEY NOT NULL,
	"email" text NOT NULL,
	"name" text,
	"avatar_url" text,
	"last_seen_at" timestamp with time zone,
	"default_voice_id" text,
	"default_voice_name" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "users_email_unique" UNIQUE("email")
);
--> statement-breakpoint
ALTER TABLE "alerts" ADD CONSTRAINT "alerts_request_id_requests_id_fk" FOREIGN KEY ("request_id") REFERENCES "requests"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "assets" ADD CONSTRAINT "assets_request_id_requests_id_fk" FOREIGN KEY ("request_id") REFERENCES "requests"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "assets" ADD CONSTRAINT "assets_uploaded_by_users_id_fk" FOREIGN KEY ("uploaded_by") REFERENCES "users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "brand_versions" ADD CONSTRAINT "brand_versions_brand_id_brands_id_fk" FOREIGN KEY ("brand_id") REFERENCES "brands"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "brand_versions" ADD CONSTRAINT "brand_versions_created_by_users_id_fk" FOREIGN KEY ("created_by") REFERENCES "users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "brands" ADD CONSTRAINT "brands_created_by_users_id_fk" FOREIGN KEY ("created_by") REFERENCES "users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "deliverables" ADD CONSTRAINT "deliverables_request_id_requests_id_fk" FOREIGN KEY ("request_id") REFERENCES "requests"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "deliverables" ADD CONSTRAINT "deliverables_approved_by_users_id_fk" FOREIGN KEY ("approved_by") REFERENCES "users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "events" ADD CONSTRAINT "events_request_id_requests_id_fk" FOREIGN KEY ("request_id") REFERENCES "requests"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "events" ADD CONSTRAINT "events_actor_id_users_id_fk" FOREIGN KEY ("actor_id") REFERENCES "users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "requests" ADD CONSTRAINT "requests_requester_id_users_id_fk" FOREIGN KEY ("requester_id") REFERENCES "users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "alerts_dedupe_idx" ON "alerts" USING btree ("dedupe_key");--> statement-breakpoint
CREATE INDEX "assets_request_idx" ON "assets" USING btree ("request_id");--> statement-breakpoint
CREATE UNIQUE INDEX "brand_versions_brand_version_idx" ON "brand_versions" USING btree ("brand_id","version");--> statement-breakpoint
CREATE UNIQUE INDEX "brands_slug_idx" ON "brands" USING btree ("slug");--> statement-breakpoint
CREATE INDEX "deliverables_request_idx" ON "deliverables" USING btree ("request_id");--> statement-breakpoint
CREATE INDEX "events_request_idx" ON "events" USING btree ("request_id","created_at");--> statement-breakpoint
CREATE INDEX "requests_status_idx" ON "requests" USING btree ("status");--> statement-breakpoint
CREATE INDEX "requests_requester_idx" ON "requests" USING btree ("requester_id");--> statement-breakpoint
CREATE INDEX "requests_created_idx" ON "requests" USING btree ("created_at");--> statement-breakpoint
CREATE INDEX "IDX_user_sessions_expire" ON "user_sessions" USING btree ("expire");