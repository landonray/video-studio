import { existsSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import express, { type ErrorRequestHandler, type Express } from 'express';
import type pg from 'pg';
import { createAccessVerifier, type AccessVerifier } from './access.js';
import { authRouter, createIdentify, requireSignedIn, requireIdentityForPages, sessionMiddleware, type UserResolver } from './auth.js';
import type { Config } from './config.js';
import type { Db } from './db.js';
import { upsertUser } from './repo.js';
import type { JobEngine } from './jobs/engine.js';
import type { ElevenLabs } from './elevenlabs.js';
import { InvalidInputError } from './request-service.js';
import type { FileIntake } from './mcp/intake.js';
import { createIntake, mcpHandler } from './mcp/server.js';
import { brandsRouter } from './routes/brands.js';
import { extrasRouter } from './routes/extras.js';
import { requestsRouter } from './routes/requests.js';
import { jobsRouter } from './routes/review.js';
import { createUploads, HttpError, UPLOAD_ROUTE, type Uploads } from './uploads.js';

export interface AppDeps {
  config: Config;
  db: Db;
  pool: pg.Pool;
  uploads?: Uploads;
  /** The job engine; null when Mission Control isn't configured (requests then stay queued). */
  engine?: JobEngine | null;
  /** The ElevenLabs connection for the voice list; null when not configured. */
  elevenLabs?: ElevenLabs | null;
  /** Tests inject a verifier with stubbed keys; normally built from config.access. */
  accessVerifier?: AccessVerifier | null;
  /** Files agents hand the MCP server (tests inject one with a stand-in downloader). */
  intake?: FileIntake;
}

function clientDir(): string | null {
  const here = path.dirname(fileURLToPath(import.meta.url));
  // dist/server/server/app.js → dist/client ; server/app.ts → dist/client
  for (const c of [path.resolve(here, '../../client'), path.resolve(here, '../dist/client')]) {
    if (existsSync(path.join(c, 'index.html'))) return c;
  }
  return null;
}

export const onError: ErrorRequestHandler = (err, _req, res, _next) => {
  if (err instanceof InvalidInputError) {
    res.status(400).json({ error: 'invalid', fields: err.fields });
    return;
  }
  if (err instanceof HttpError) {
    res.status(err.status).json({ error: 'request_failed', message: err.message });
    return;
  }
  console.error(err);
  res.status(500).json({ error: 'server_error', message: 'Something went wrong on the server.' });
};

export function createApp({
  config,
  db,
  pool,
  uploads = createUploads(config.dataDir),
  engine = null,
  elevenLabs = null,
  accessVerifier = config.access ? createAccessVerifier(config.access) : null,
  intake = createIntake({ uploads, config }),
}: AppDeps): Express {
  const app = express();
  app.disable('x-powered-by');
  app.set('trust proxy', 1); // behind the Cloudflare tunnel in production

  const resolveUser: UserResolver = (profile) => upsertUser(db, profile);
  const identify = createIdentify(config, accessVerifier);
  const guard = requireSignedIn(resolveUser, identify);

  app.get('/api/health', (_req, res) => {
    res.json({ ok: true });
  });

  app.use(sessionMiddleware(config, pool));

  // Uploads stream raw bytes, so they're mounted before the JSON body parser.
  app.all([UPLOAD_ROUTE, `${UPLOAD_ROUTE}/*rest`], guard, uploads.handler);

  // The MCP server: POST only, stateless. Behind the same guard, which here
  // also accepts service tokens listed in SERVICE_TOKENS. Its own body limit, for small inline files.
  app.post('/mcp', guard, express.json({ limit: '16mb' }), mcpHandler({ db, uploads, config, engine, elevenLabs, intake }));
  app.all('/mcp', guard, (_req, res) => {
    res.status(405).set('Allow', 'POST').json({ jsonrpc: '2.0', error: { code: -32000, message: 'Use POST for MCP requests.' }, id: null });
  });

  app.use(express.json({ limit: '1mb' }));
  app.use(authRouter(config, resolveUser, identify));

  // Everything else under /api requires a signed-in user.
  app.use('/api', guard);
  app.use(requestsRouter(db, uploads, config.dataDir, config.ownerEmails, elevenLabs));
  app.use(jobsRouter(db, engine, config.dataDir, config.ownerEmails));
  app.use(extrasRouter({ db, uploads, config, elevenLabs }));
  app.use(brandsRouter(db, uploads, config.dataDir, config.ownerEmails));
  for (const prefix of ['/api', '/auth']) {
    app.use(prefix, (_req, res) => {
      res.status(404).json({ error: 'not_found' });
    });
  }

  if (config.serveClient) {
    const dir = clientDir();
    if (!dir) throw new Error('Built front end not found. Run `npm run build` first.');
    // With Cloudflare Access on (always, in production), even the pages need a signed-in visitor.
    if (config.access) app.use(requireIdentityForPages(config, identify));
    app.use(express.static(dir, { index: false }));
    // `/{*rest}` also matches `/` itself. `root` keeps dot-folder checks to the file name only
    // (the checkout may live under a dot-folder such as .claude/worktrees).
    app.get('/{*rest}', (_req, res) => {
      res.sendFile('index.html', { root: dir });
    });
  }

  app.use(onError);
  return app;
}
