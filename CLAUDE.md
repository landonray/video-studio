# Video Studio: notes for contributors and coding agents

Video Studio is a small self-hosted web app: a team asks for videos in a form (narrated
explainers, webinar → shorts, narrated slides), approves plans and reviews results; each request
becomes one Claude Code session started through a session runner, which builds the video with
HyperFrames and ElevenLabs. See `README.md` for the overview and `docs/setup.md` for setup.

## Layout

- `server/`: Express 5 API, job engine, MCP server. Entry point `server/index.ts`; middleware and
  routes wired in `server/app.ts`.
- `client/`: React + Vite front end. Pages in `client/src/pages/`, shared UI in
  `client/src/components/` (`JobPanels.tsx` holds the approval/review/retry/cancel UI,
  `Uploader.tsx` the resumable uploader).
- `shared/`: Drizzle schema (`schema.ts`), statuses and form options (`constants.ts`), validation
  used by both browser and server (`validation.ts`), script reading (`narration.ts`).
- `runner/`: what job sessions run with: `CLAUDE.md` (the session rules and the status.json
  protocol), pinned HyperFrames skills, the starter brand (`brands/example`), and media scripts
  (`scripts/shorts.mjs`, `narrated-slides.mjs`, `voice.mjs`, `vs-remote.sh`). Copy it to the runner
  project with `scripts/sync-runner.sh` after any change.
- `drizzle/`: SQL migrations, applied at startup. `0000_baseline.sql` + `0001_seed_example_brand.sql`.
- `tests/`: Vitest. `e2e/`: Playwright with the fake runner and fake services. `e2e-smoke/`: opt-in
  real runs that spend credits.

## Key mechanisms

- **Settings** (`server/env.ts`, `server/config.ts`): every entry point takes settings from the
  project's `.env` over the inherited environment (except NODE_ENV/PORT/HOST and keys listed in
  `VS_ENV_KEEP`), and refuses any database other than the one `.env` names (or a host in
  `ALLOW_DATABASE_HOST`). Production refuses to start without `CF_ACCESS_TEAM_DOMAIN`,
  `CF_ACCESS_AUD` and `SESSION_SECRET`, or with `DEV_LOGIN_EMAIL` / `MC_FAKE` set.
- **Sign-in** (`server/access.ts`, `server/auth.ts`): Cloudflare Access only. The
  `Cf-Access-Jwt-Assertion` JWT is verified in the app (RS256 against the team's certs, `aud`,
  `iss`, `exp`); the plain email header is never trusted. Service tokens (no email) map to a person
  via `SERVICE_TOKENS` and work only on `/mcp` and file downloads. A dev-only login exists when
  `NODE_ENV=development` and `DEV_LOGIN_EMAIL` is set, and never for Cloudflare traffic.
- **Jobs** (`server/jobs/`): `engine.ts` ticks every `JOB_POLL_MS`, starts queued requests while
  fewer than `MAX_CONCURRENT_JOBS` are working, writes `BRIEF.md` (`brief.ts`), starts a session via
  `mc.ts` (JSON-RPC over MCP: `mc_start_session`, `mc_send_message`, `mc_get_session_status`,
  `mc_search_sessions`, `mc_end_session`), mirrors `status.json`, relays approvals as
  `[Video Studio] APPROVAL|CHANGES|ANSWER …` messages (`messages.ts`), copies deliverables and
  cleans up after approval (`files.ts`). Failure = the session reports failed, the runner says it
  ended (after a grace period), or no change for `JOB_STALL_MINUTES` while working. Idle is never
  failure. `fake-mc.ts` is a test-only runner (`MC_FAKE=1`).
- **Requests** (`server/request-service.ts`): creating all three kinds, detail, list, actions and
  privacy, shared by the web routes and the MCP server.
- **Brands** (`server/brands.ts`): saved brands with versions. Making or editing a brand is a
  request of kind `brand` that produces four sample stills; approving publishes a new version.
  Every video pins the brand version it was submitted with, copied into `JOB_DIR/brand/` at start.
- **Privacy**: owners (`OWNER_EMAILS`) have private requests and private brands. For anyone else a
  private item is exactly like a missing one on every route (`visibleTo`, `findVisibleRequest`,
  `brandVisibleTo`). `tests/private-videos.test.ts` walks every route and fails on an unclassified
  new one.
- **MCP server** (`server/mcp/`): `POST /mcp`, stateless Streamable HTTP; video and brand tools call
  the same functions as the web routes. File intake (`intake.ts`) downloads through
  `server/fetch-url.ts`, which blocks private-network addresses (SSRF guard).
- **Voices**: `DEFAULT_VOICE_ID` / `VOICE_DELIVERY` in `shared/constants.ts`; `runner/scripts/voice.mjs`
  is the only place narration is requested.

## Working on it

- `npm run dev` (API on 4305, Vite on 5305, both bound to `0.0.0.0`). Local sign-in: set
  `DEV_LOGIN_EMAIL` in `.env` and use "Dev sign-in". `MC_FAKE=1` runs jobs without a real runner.
- The dev server uses `tsx watch`; restart it if a server change doesn't seem to apply.
- Tests: `npm test` (Vitest; PGlite in-memory Postgres, never a network database), `npm run
  typecheck`, `npm run test:e2e` (Playwright on ports 6305/7305 with a per-run schema in
  `DATABASE_URL`). Run the tests that cover what you changed; cover happy path and an error case.
- After changing `shared/schema.ts`: `npm run db:generate` and commit the new file in `drizzle/`.
- After changing `runner/`: `scripts/sync-runner.sh` (with `--media-host <alias>` if sessions run
  on another machine).
- Secrets come only from `.env`, which is gitignored. Never commit credentials.

## Known trade-offs

- A finished upload whose form was never submitted, and decks read but never submitted, stay in
  the data folder until cleaned by hand. Unfinished uploads older than 7 days are swept hourly.
- A cancelled job keeps its working files; cleanup runs only on approval.
- Per-job ElevenLabs usage is the account's usage at job start vs. now, so jobs running at the same
  time share the measurement.
- The runner's status tool reports idle and ended sessions both as "completed"; the client asks
  `mc_search_sessions` to tell them apart.
- A job session's own background work (a transcription, a cut) can outlive a killed session; wait
  for it before pressing Retry so two runs don't write the same files.
