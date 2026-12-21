# Setting up Video Studio

This guide takes you from nothing to a running Video Studio, step by step. Parts 1–4 get you a
working app on your own computer with a fake video maker, so you can try everything for free.
Parts 5–8 are for real use: production, sign-in, real videos and the optional extras.

If a word is unfamiliar: a **terminal** is the command-line app (Terminal on a Mac). Lines in grey
boxes are commands to paste into it, one at a time.

---

## Part 1: Install the prerequisites

You need these on the computer that runs the app. On a Mac, [Homebrew](https://brew.sh) installs
most of them.

| What | Why | How (Mac) |
|---|---|---|
| **Node.js 22 or newer** | Runs the app (`package.json` asks for `>=22`) | `brew install node` then check with `node --version` |
| **Git** | Downloads the code | Comes with the Xcode command-line tools: `xcode-select --install` |
| **A Postgres database** | Stores requests, brands, users | A free [Neon](https://neon.tech) project is easiest; a local Postgres (`brew install postgresql@17`) works too |
| **ffmpeg** | Thumbnails and video checks | `brew install ffmpeg` |
| **LibreOffice** | Reads PowerPoint decks (narrated slides) | `brew install --cask libreoffice` |
| **poppler** (`pdftoppm`) | Turns PDF slides into images (narrated slides) | `brew install poppler` |

LibreOffice and poppler are only needed for narrated slides. Without them the other two kinds of
video still work, and the deck upload says the tool is missing.

**Getting a Postgres connection string from Neon:** sign up, create a project, and copy the
connection string it shows (it starts with `postgresql://` and ends with `?sslmode=require`).
Keep it private: it contains a password.

## Part 2: Download and install

```sh
git clone https://github.com/landonray/video-studio.git
cd video-studio
npm install
```

`npm install` downloads the libraries the app uses. It takes a minute or two.

## Part 3: Configure

```sh
cp .env.example .env
```

Open `.env` in a text editor. For a first local run, set just these:

```sh
DATABASE_URL=postgresql://...your connection string...
NODE_ENV=development
DEV_LOGIN_EMAIL=you@example.com
OWNER_EMAILS=you@example.com
MC_FAKE=1
```

- `DEV_LOGIN_EMAIL` turns on a **Dev sign-in** button so you can sign in without Cloudflare. It
  only works in development and is refused in production.
- `OWNER_EMAILS` makes you an owner (owners can make brands official and keep requests private).
- `MC_FAKE=1` uses the built-in **fake video maker**: it pretends to be the AI sessions and
  produces sample plans, clip lists and videos in a few seconds. Nothing is charged.

Every setting is listed and explained below in [All settings](#all-settings).

## Part 4: Run it

```sh
npm run dev
```

This starts two things:

- the API at http://localhost:4305 (check http://localhost:4305/api/health shows `{"ok":true}`),
- the web app at **http://localhost:5305**.

Open http://localhost:5305, click **Dev sign-in**, and make a request. With the fake video maker
you'll see the plan, approvals and a finished (sample) video within about a minute.

The first start creates the database tables and the starter **Example** brand automatically.

To stop it, press **Ctrl+C** in the terminal.

### Running the tests

```sh
npm test               # unit and integration tests: in-memory database, no network, a few minutes
npm run typecheck      # TypeScript checks for the front end and the server
```

End-to-end browser tests (optional):

```sh
npx playwright install chromium   # once
npm run test:e2e
```

These start their own copy of the app on ports 6305/7305 with the fake video maker and fake
ElevenLabs/Slack, and use your `DATABASE_URL` with a temporary schema that they delete afterwards.
Your real tables are never touched.

---

## Part 5: Run it for real (production)

```sh
npm run build
npm start
```

`npm start` serves the API and the built web app together on `PORT` (4305) with
`NODE_ENV=production`. In production the app **requires** Cloudflare Access (Part 6) and a
`SESSION_SECRET`, and refuses to start with `DEV_LOGIN_EMAIL` or `MC_FAKE` set.

Before you switch over, in `.env`:

- set `SESSION_SECRET` to a long random value: run `openssl rand -hex 32` and paste the result;
- set `PUBLIC_URL` to the address people will use, e.g. `https://video.example.com`;
- remove `DEV_LOGIN_EMAIL` and `MC_FAKE`.

To keep it running in the background on a Mac (and restart it after a reboot), install the
LaunchAgent: see [scripts/README.md](../scripts/README.md).

## Part 6: Sign-in with Cloudflare Access

Video Studio has no passwords of its own. It sits behind
[Cloudflare Access](https://developers.cloudflare.com/cloudflare-one/policies/access/), which asks
people to sign in (with an emailed code, Google, Microsoft…) before they reach the app. The app then
checks Cloudflare's signed token on every request. You need a domain on Cloudflare (the free plan
is enough).

1. **Expose the app with a Cloudflare Tunnel.** In the Cloudflare dashboard → **Zero Trust →
   Networks → Tunnels**, create a tunnel, install `cloudflared` on the app's computer as it shows
   you, and add a **public hostname** such as `video.example.com` pointing to
   `http://localhost:4305`.
2. **Create an Access application.** Zero Trust → **Access → Applications → Add an application →
   Self-hosted**:
   - Application domain: `video.example.com` (the whole site, no path).
   - Login methods: whichever you want (one-time PIN by email is the simplest).
   - Policy: **Allow**, Include → **Emails**: everyone who should use Video Studio. This policy is
     the only list of who can get in; the app doesn't keep a second one.
   - Save.
3. **Copy two values into `.env`:**
   - `CF_ACCESS_AUD`: open the application again and copy its **Application Audience (AUD) Tag**.
   - `CF_ACCESS_TEAM_DOMAIN`: Zero Trust → **Settings** shows your **Team domain**, like
     `yourteam.cloudflareaccess.com`.
4. Restart the app. Visiting `https://video.example.com` now asks for sign-in first, then opens
   the app. Visiting the computer directly on port 4305 gets **401**: on purpose, nobody gets in
   without Cloudflare's token.

To add or remove people later, edit the Access policy's email list. Nothing in the app changes.

## Part 7: Make real videos (the session runner)

With `MC_FAKE` off, the app hands each request to a **session runner**: a separate service that
starts one Claude Code session per job. The app was built against Mission Control, which is not
part of this repository; any service that offers the same five MCP tools works (`README.md` →
Requirements lists them, and `server/jobs/mc.ts` is the client).

1. **Create the runner project.** This copies `runner/` (the job rules, the pinned HyperFrames
   skills, the starter brand and the media scripts) into its own git repository:

   ```sh
   scripts/sync-runner.sh                       # default location ~/Video-Studio-Runner
   RUNNER_DIR=/path/you/prefer scripts/sync-runner.sh
   ```

   Run it again after every change to `runner/`. Job sessions see only committed files, and the
   script commits for you. Never edit the runner project directly.
2. **Register that folder as a project in your session runner**, and note its project id.
3. **Give job sessions what they need** on the machine where they run: Claude Code signed in,
   Node.js 22, `ffmpeg`/`ffprobe`, internet access for `npx hyperframes@0.8.92`, and
   `ELEVENLABS_API_KEY` in the sessions' environment (narration and music are made inside the
   session).
4. **Point the app at the runner** in `.env`:

   ```sh
   MC_URL=http://localhost:3001/mcp     # the runner's MCP endpoint
   MC_TOKEN=...                         # its bearer token
   MC_RUNNER_PROJECT_ID=...             # the project from step 2
   # JOB_SESSION_MODEL=claude-opus-5-5  # optional; must be a model the runner offers
   ```

5. Restart the app. The startup log says which model job sessions use. Make a 15-second explainer
   as a first test.

If the runner is on a different computer from the app, see "Job sessions on another machine" in
[scripts/README.md](../scripts/README.md).

## Part 8: Optional extras

- **ElevenLabs** (`ELEVENLABS_API_KEY`): fills the voice dropdown with your account's voices
  (with previews), checks voice choices, and powers the credit-usage alerts. Without it, the voice
  list shows only the house default voice. The house default is a stock ElevenLabs voice set in
  `shared/constants.ts` (`DEFAULT_VOICE_ID`); change it to your own voice if you like, and add a
  delivery profile for it in `VOICE_DELIVERY` if its saved settings don't suit narration.
- **Slack** (`SLACK_WEBHOOK_URL`): create an
  [incoming webhook](https://api.slack.com/messaging/webhooks) for your channel. The app posts when
  a request needs someone, is ready, is approved or fails, plus alerts. Private requests never post.
- **MCP server** (`SERVICE_TOKENS`): lets Claude or an automation make and approve videos.
  People connect through Cloudflare's Managed OAuth; unattended scripts use Cloudflare service
  tokens listed in `SERVICE_TOKENS`. Step by step in [docs/mcp.md](mcp.md).
- **LLM gateway** (`LLM_GATEWAY_URL`, `LLM_GATEWAY_API_KEY`): when someone pastes a whole talk
  track with no slide marks, the app asks a model to split it across the slides (it may only copy
  the script's words, never add any). The gateway must accept OpenAI-style chat completions with
  image inputs and function tools at `<URL>/api/v1/chat/completions` with a Bearer key, and offer
  the model named in `server/talk-track-ai.ts`. Without it, the form asks people to mark the
  slides.
- **Your own brand:** open **Brands → New brand** and give it your website or some art direction.
  To make new requests start on your brand instead of Example, change `DEFAULT_BRAND` in
  `shared/constants.ts`.

---

## All settings

All of these go in `.env`. Only `DATABASE_URL` is needed to start; production also needs the four
marked "production".

| Setting | Needed? | What it does |
|---|---|---|
| `DATABASE_URL` | **Required** | Postgres connection string. The app refuses to connect to any other database than this one. |
| `ALLOW_DATABASE_HOST` | Optional | Extra database hosts the app may use, comma-separated (for a separate test database). |
| `NODE_ENV` | Optional | `development` (default) or `production`. `npm start` and the LaunchAgent set `production`. |
| `PORT` | Optional | API port, default 4305. In production it serves the web app too. |
| `VITE_PORT` | Optional | Dev web server port, default 5305. |
| `HOST` | Optional | Interface to listen on, default `0.0.0.0` (all; localhost still works). |
| `SESSION_SECRET` | **Production** | Long random string for login sessions. |
| `PUBLIC_URL` | Recommended | The address people use, for links in Slack and messages. |
| `CF_ACCESS_TEAM_DOMAIN` | **Production** | Your Cloudflare Access team domain, e.g. `yourteam.cloudflareaccess.com`. |
| `CF_ACCESS_AUD` | **Production** | The Access application's AUD tag (comma-separate several if `/mcp` gets its own application). |
| `DEV_LOGIN_EMAIL` | Development only | Email(s) the Dev sign-in button signs in as. Refused in production. |
| `OWNER_EMAILS` | Recommended | Owners: their requests start private; only they make brands official, change official brands and switch privacy. Empty = no owners. |
| `ALERT_EMAILS` | Optional | Who sees the alert banner. Default: the owners. |
| `VIDEO_STUDIO_DATA_DIR` | Optional | Where uploads, job folders and videos are stored. Default `~/VideoStudio`. |
| `MAX_CONCURRENT_JOBS` | Optional | Jobs working at once, default 1. Jobs waiting on a person don't count. |
| `MC_URL` | For real videos | The session runner's MCP endpoint (with or without `/mcp`). |
| `MC_TOKEN` | For real videos | Bearer token for the runner. |
| `MC_RUNNER_PROJECT_ID` | For real videos | The runner project's id. |
| `JOB_SESSION_MODEL` | Optional | Model for job sessions, default `claude-opus-5-5`. |
| `VS_SESSION_MEDIA_HOST` | Optional | When sessions run on another machine: the ssh alias that machine uses to reach this one. |
| `JOB_POLL_MS` | Optional | How often job status is read, default 10000 ms. |
| `JOB_STALL_MINUTES` | Optional | Minutes with no progress before a working job is marked Needs attention, default 45. |
| `ELEVENLABS_API_KEY` | Optional | Voice list, voice checks, usage alerts. |
| `SLACK_WEBHOOK_URL` | Optional | Slack incoming webhook. Empty = posts are written to the log instead. |
| `SERVICE_TOKENS` | Optional | MCP service tokens: `<Client ID>\|<owner email>\|<label>;…`. A malformed entry stops startup. |
| `LLM_GATEWAY_URL` | Optional | Base address of the chat-completions gateway for splitting talk tracks. |
| `LLM_GATEWAY_API_KEY` | Optional | Its key. Both must be set for the feature to turn on. |
| `DISK_ALERT_GB` | Optional | Free-disk alert threshold, default 50. |
| `SOFFICE_BIN` | Optional | Path to LibreOffice's `soffice` if it isn't on the PATH. |
| `PDFTOPPM_BIN` | Optional | Path to `pdftoppm` if it isn't on the PATH (or to the PDFKit stand-in, see scripts/README.md). |
| `MC_FAKE` | Testing | `1` = the built-in fake video maker. Refused in production. |
| `MC_FAKE_STEP_MS` | Testing | How fast the fake moves, default 600 ms per step. |
| `JOBS_DISABLED` | Testing | `1` = no scheduler and no alerts. |
| `DB_SCHEMA` | Testing | Postgres schema to use, default `public`. |
| `SERVE_CLIENT` | Testing | `1` = serve the built web app outside production. |
| `ELEVENLABS_API_BASE` | Testing | Points ElevenLabs calls at a local stand-in. |
| `VS_ENV_KEEP` | Testing | Comma-separated settings a launcher may set that override `.env` (the test configs use it). |

## Troubleshooting

- **"Refusing to run: DATABASE_URL points at …"**: the app only uses the database named in
  `.env`. Something else set a different `DATABASE_URL` in your environment; the `.env` one wins,
  but if `.env` has none the app stops. Put it in `.env`.
- **Requests stay "Queued"**: no session runner is configured (the startup log says so). Set
  `MC_FAKE=1` to try things, or finish Part 7.
- **The deck upload says LibreOffice or pdftoppm isn't installed**: install them (Part 1) or set
  `SOFFICE_BIN` / `PDFTOPPM_BIN`.
- **401 in production**: you're reaching the app without going through Cloudflare, or
  `CF_ACCESS_AUD` / `CF_ACCESS_TEAM_DOMAIN` don't match the Access application.
- **Port already in use**: another program is on 4305 or 5305. Change `PORT` / `VITE_PORT` in
  `.env`, or stop the other program.
