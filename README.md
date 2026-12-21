# Video Studio

A small, self-hosted web app where a team asks for videos with a form, and an AI coding agent
makes them.

A teammate fills in a request, approves the plan, reviews the result and downloads it, without
touching a terminal. Behind the scenes each request becomes one AI coding session (Claude Code)
that builds the video with [HyperFrames](https://github.com/heygen-com/hyperframes) and narrates it with
[ElevenLabs](https://elevenlabs.io). The app writes the brief, starts the session, watches its
progress, relays approvals and change requests, and collects the finished files.

It was built for a four-person marketing team running it on one Mac. It's shared as-is: a working
reference for "a form in front of an AI agent", not a hosted product.

## What it makes

- **Explainers.** Narrated, captioned product videos (16:9, 9:16 or 4:5, 15 seconds to 15
  minutes) from a key message, a web page to capture, a script, or all three. Scripts can be read
  word for word, tightened to a length, or be a full production script with `VO:` lines and
  direction.
- **Webinar → shorts.** Upload a long recording (up to 10 GB); get a list of proposed clips, tick
  the ones you want, and receive captioned 9:16 shorts. Speaker framing crops around the person;
  slides framing keeps the whole slide over a blurred copy.
- **Narrated slides.** Upload a PDF or PowerPoint deck plus a talk track (or use the speaker
  notes); get the deck as a narrated video, either your slides exactly or redesigned in motion.

## Features

- Request forms for all three kinds, with resumable chunked uploads (tus) for multi-GB files.
- A plan stop for explainers (script and storyboard to approve), a clip-list stop for shorts, and
  a final review with numbered versions. "Request changes" works at every stop, and also on an
  approved video (it makes a new version and keeps the approved one until the new one is approved).
- Per-slide narration edits that re-voice only the slides that changed.
- **Saved brands**: anyone can make a brand from a website, written direction, uploaded logos and
  fonts, or a finished video; the agent shows four sample frames to approve. Every video pins the
  exact brand version it was asked with. A neutral "Example" brand ships as the starting point.
- **Voices** from your ElevenLabs account with previews, a per-person default voice, and optional
  per-voice delivery settings.
- Private requests and private brands for owners; everything else is shared with the team.
- Gallery of approved videos, comments, an activity feed, Slack posts, and alerts (ElevenLabs
  spend, runaway jobs, low disk) that never block anything.
- An **MCP server** at `/mcp` so Claude (claude.ai, Desktop, Claude Code) or an automation can ask
  for, steer and approve videos and brands with the same rules as the web app.
- Sign-in through **Cloudflare Access** with the JWT verified by the app itself; a dev-only login
  for local use.

## How it works

```
 Browser / MCP client
        │  (Cloudflare Access in production)
        ▼
 Video Studio (this repo)                         Session runner (not in this repo)
 ├─ Express API + React front end                 e.g. Mission Control
 ├─ Postgres (Drizzle): requests, brands, …   ──►  mc_start_session / mc_send_message / …
 ├─ Job scheduler: writes JOB_DIR/BRIEF.md,        │
 │   starts one session per job, polls             ▼
 │   JOB_DIR/status.json, relays approvals     One Claude Code session per job, running in
 └─ Files on disk: uploads, job folders,       the "runner" project (runner/): HyperFrames,
    deliverables (VIDEO_STUDIO_DATA_DIR)        ffmpeg, ElevenLabs; writes status.json + renders
```

- **One TypeScript repo, three parts:** `server/` (Express 5 API, job engine, MCP server),
  `client/` (React + Vite) and `shared/` (database schema, statuses, validation used by both).
- **Database:** Postgres via Drizzle ORM. Migrations in `drizzle/` run automatically at startup.
- **Files:** uploads, job folders and deliverables live under `VIDEO_STUDIO_DATA_DIR`
  (default `~/VideoStudio`), never in the database.
- **Jobs:** a scheduler in the API process starts the oldest queued request when a slot is free
  (`MAX_CONCURRENT_JOBS`; jobs waiting on a person don't hold a slot), mirrors each job's
  `status.json` into the request, detects failures and stalls, and cleans up scratch files after
  approval.
- **Runner:** `runner/` holds the rules every job session follows (`runner/CLAUDE.md`), the pinned
  HyperFrames skills, the starter brand and the media scripts (`shorts.mjs`,
  `narrated-slides.mjs`, `voice.mjs`). `scripts/sync-runner.sh` copies it into the separate
  runner project the sessions run in.

## Requirements

Be aware of what you need before you start; the honest version:

- **To try the app:** Node.js 22 or newer and a Postgres database. With `MC_FAKE=1` a built-in
  fake runner plays the part of the AI sessions, writing sample plans, clip lists and videos, so
  you can click through every flow (forms, approvals, versions, brands, the gallery) without any
  AI or paid service. This is also what the end-to-end tests use.
- **To make real videos you need a session runner.** The app doesn't run Claude itself. It talks
  to a separate service over **JSON-RPC on MCP** (`tools/call` to `MC_URL`, `Authorization: Bearer
  MC_TOKEN`) and uses five tools:
  - `mc_start_session` `{ project_id, session_type: "implementation", model, name, task }` →
    `{ session_id }`: start one Claude Code session in the runner project with the job's start
    message;
  - `mc_send_message` `{ session_id, message }`: relay an approval, change request, answer or
    "continue";
  - `mc_get_session_status` `{ session_id }` → `{ status }` (`running`, `idle`, `completed`,
    `ended`, `failed`, `error`);
  - `mc_search_sessions` `{ project_id, query, limit }` → `{ sessions: [{ session_id, status }] }`
    (used to tell an idle session from an ended one);
  - `mc_end_session` `{ session_id }`.

  The original deployment used Mission Control, a separate app for running Claude Code sessions
  that is **not part of this repository**. Anything that implements those five tools and runs a
  Claude Code session in a project folder works. See `server/jobs/mc.ts` for the client and
  `server/jobs/fake-mc.ts` for a minimal stand-in.
- **The job protocol** between the app and a session is files, not API calls: the app writes
  `JOB_DIR/BRIEF.md` (and uploads, slides, a talk track) and sends a start message; the session
  keeps `JOB_DIR/status.json` current (stage, what it's waiting for, what to review, errors) and
  writes its renders there. `runner/CLAUDE.md` is the full contract.
- **On the machine that runs sessions:** Claude Code with a model that can do long agentic work,
  Node.js 22, `ffmpeg`/`ffprobe`, network access for `npx hyperframes@0.8.92`, and an ElevenLabs
  API key in the session's environment for narration and music.
- **For narrated slides:** LibreOffice (`soffice`) and poppler (`pdftoppm`) on the app's machine.
  The optional AI split of an unmarked talk track also uses macOS's `sips` to make thumbnails.
- **Optional:** ElevenLabs key for the app (voice list, usage alerts), a Slack incoming webhook,
  and an LLM gateway (an OpenAI-style chat-completions endpoint) for matching an unmarked
  talk track to slides.
- **Platform:** built and run on macOS (Apple silicon). The app itself is plain Node and should
  run on Linux; the LaunchAgent template and some helper scripts are macOS-specific.
- **Cost:** real jobs spend ElevenLabs credits and Claude usage. A 15-second explainer is small; a
  15-minute one is not.

## Getting started

```sh
git clone https://github.com/landonray/video-studio.git
cd video-studio
npm install
cp .env.example .env      # set DATABASE_URL, DEV_LOGIN_EMAIL=you@example.com, MC_FAKE=1
npm run dev               # API on :4305, front end on http://localhost:5305
```

Open http://localhost:5305 and click **Dev sign-in**. The full walkthrough (every setting,
production, Cloudflare Access, ElevenLabs, Slack, the MCP server and the runner project) is in
**[docs/setup.md](docs/setup.md)**.

## Tests

- `npm test`: Vitest unit and integration tests. They use an in-memory Postgres (PGlite) and the
  fake runner; no network database, no paid services.
- `npm run test:e2e`: Playwright end-to-end tests against the real app on shifted ports, the fake
  runner, and local stand-ins for ElevenLabs, Slack and the LLM gateway. They need `DATABASE_URL`
  (each run uses its own schema and drops it afterwards).
- `e2e-smoke/`: opt-in tests that make real videos through a real runner and spend credits. Run
  them by hand only (see each file's header).

## Documentation

- [docs/setup.md](docs/setup.md): installing, configuring and running it.
- [docs/mcp.md](docs/mcp.md): the MCP server, connectors and service tokens.
- [docs/teammate-guide.md](docs/teammate-guide.md): the guide for the people who use it (also
  shown on the app's Help page).
- [scripts/README.md](scripts/README.md): production operations.
- [runner/CLAUDE.md](runner/CLAUDE.md): the rules job sessions follow.

## License

Video Studio is released under the [MIT License](LICENSE). Copyright (c) 2026 Landon Ray.

## Third-party code

These keep their own licenses:


- `runner/.claude/skills/`: HyperFrames skills, pinned at 0.8.92, Apache License 2.0
  (`runner/.claude/skills/LICENSE-hyperframes`).
- `runner/fonts/` and `client/src/fonts/`: Inter, SIL Open Font License 1.1 (`LICENSE-Inter.txt`).
