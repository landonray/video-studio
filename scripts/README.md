# Running Video Studio in production

Production is one Node process (port `PORT`, 4305 by default) serving the API and the built front
end, kept alive by a macOS LaunchAgent (template in `scripts/launchd/`). It is meant to be reached
through a Cloudflare Tunnel hostname behind Cloudflare Access. Direct hits on
`http://<machine>:4305` get **401**: without Cloudflare's signed token the app lets nobody in.
`http://localhost:4305/api/health` stays open for checks.

The first-time setup, including Cloudflare Access, is in [`docs/setup.md`](../docs/setup.md). This
page is the day-to-day reference.

## Install the LaunchAgent (macOS)

From your checkout:

```sh
npm ci
npm run build            # front end → dist/client, server → dist/server
npm run db:migrate       # optional: the server also applies migrations on start

REPO="$(pwd)"; NODE="$(which node)"
sed -e "s#__REPO__#$REPO#g" -e "s#__NODE__#$NODE#g" -e "s#__HOME__#$HOME#g" \
  scripts/launchd/local.video-studio.plist > ~/Library/LaunchAgents/local.video-studio.plist
launchctl bootstrap gui/$(id -u) ~/Library/LaunchAgents/local.video-studio.plist
```

Check it: `curl http://localhost:4305/api/health` → `{"ok":true}`. Logs:
`~/Library/Logs/video-studio.log`.

The LaunchAgent sets `NODE_ENV=production` and `HOST=::` itself; those win over `.env`. While it
runs on 4305, the dev API can't also use 4305: stop one before starting the other.

On Linux, run `node --env-file=.env dist/server/server/index.js` with `NODE_ENV=production` under
systemd (or any process manager) instead; nothing in the app is macOS-specific except this template.

## Everyday

| Task | Command |
|---|---|
| Deploy new code | `git pull && npm ci && npm run build && launchctl kickstart -k gui/$(id -u)/local.video-studio` |
| Stop | `launchctl bootout gui/$(id -u)/local.video-studio` |
| Start again | `launchctl bootstrap gui/$(id -u) ~/Library/LaunchAgents/local.video-studio.plist` |
| Status | `launchctl print gui/$(id -u)/local.video-studio \| head -20` |

## Database migrations

Schema lives in `shared/schema.ts`. After changing it:

```sh
npm run db:generate      # writes a new SQL file to drizzle/ (commit it)
npm run db:migrate       # applies it (the server also does this on start)
```

Migrations are plain SQL in `drizzle/`, applied in order and recorded in `__drizzle_migrations`.
`0000_baseline.sql` creates every table; `0001_seed_example_brand.sql` adds the starter "Example"
brand. `db:generate` strips the `"public".` prefix so the same files can run in another schema (the
Playwright tests use an isolated per-run schema).

## Job sessions on another machine

By default job sessions run on the same machine as the app. If your session runner (Mission
Control) runs on a different Mac, the app, the job folders and all media work can stay on this one:

1. **This app's `.env`:** set `VS_SESSION_MEDIA_HOST` to the ssh alias by which the *session*
   machine reaches *this* machine (e.g. `media-mac`), and point `MC_URL` at the runner. Restart.
2. **Runner copies:** on the session machine, run
   `scripts/sync-runner.sh --media-host media-mac` after every change to `runner/`. It updates and
   commits the runner project there (what the sessions run in) and copies the same files to the same
   absolute path on the media host (what the media commands run).
3. **Keys for media commands** (optional): `~/.config/video-studio/runner.env` on the media host with
   `ELEVENLABS_API_KEY=…` (chmod 600). `vs-remote.sh run` loads it without printing it.

Sessions use `runner/scripts/vs-remote.sh` (see its header and runner/CLAUDE.md "Remote media
host"). Without `VS_SESSION_MEDIA_HOST` everything runs on one machine.

## Deck tools on an older Mac

Narrated slides need LibreOffice (`soffice`) and poppler's `pdftoppm`. On a Mac where Homebrew
can't install poppler, build the PDFKit stand-in instead:

```sh
swiftc -O scripts/pdftoppm-pdfkit/main.swift -o ~/.local/bin/pdftoppm-pdfkit
```

and set `PDFTOPPM_BIN=<that path>` (and `SOFFICE_BIN=/Applications/LibreOffice.app/Contents/MacOS/soffice`
if `soffice` isn't on the PATH) in `.env`.

## Other scripts

- `scripts/unqualify-migrations.mjs`: run by `npm run db:generate`; see above.
- `scripts/sync-runner.sh [--media-host HOST]`: copies `runner/` into the runner project (default
  `~/Video-Studio-Runner`, override with `RUNNER_DIR=…`) and commits it there; see `docs/setup.md`.
