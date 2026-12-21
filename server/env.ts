// Where Video Studio's settings come from, and which database it may touch.
//
// Node's --env-file (and dotenv) never override a variable that is already set. Anything that
// launches us with its own DATABASE_URL in the environment (another app's dev server, a test
// runner) would therefore win silently and point Video Studio at someone else's database. The rule
// here, for every Video Studio setting:
//   1. a value the launcher set on purpose wins: NODE_ENV, PORT and HOST (the LaunchAgent and
//      `npm start` set NODE_ENV=production and HOST=::), plus any key listed in VS_ENV_KEEP
//      (the Playwright configs list their test settings);
//   2. otherwise this project's .env wins;
//   3. a setting that is only inherited from the surrounding environment is dropped.
// Variables that aren't Video Studio settings (PATH, HOME, …) are left alone.
// Then assertProjectDatabase() refuses any database other than the one this project's .env names.

import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseEnv } from 'node:util';

/** Every environment variable Video Studio reads (server/config.ts, server/index.ts, vite.config.ts). */
export const PROJECT_KEYS = [
  'ALERT_EMAILS', 'ALLOW_DATABASE_HOST', 'CF_ACCESS_AUD', 'CF_ACCESS_TEAM_DOMAIN', 'DATABASE_URL',
  'DB_SCHEMA', 'DEV_LOGIN_EMAIL', 'DISK_ALERT_GB', 'ELEVENLABS_API_BASE', 'ELEVENLABS_API_KEY', 'HOST', 'JOBS_DISABLED',
  'JOB_POLL_MS', 'JOB_SESSION_MODEL', 'JOB_STALL_MINUTES', 'LLM_GATEWAY_API_KEY', 'LLM_GATEWAY_URL', 'MAX_CONCURRENT_JOBS', 'MC_FAKE', 'MC_FAKE_STEP_MS', 'MC_RUNNER_PROJECT_ID',
  'MC_TOKEN', 'MC_URL', 'NODE_ENV', 'OWNER_EMAILS', 'PDFTOPPM_BIN', 'PORT', 'PUBLIC_URL', 'SERVE_CLIENT', 'SERVICE_TOKENS', 'SESSION_SECRET',
  'SLACK_WEBHOOK_URL', 'SOFFICE_BIN',
  'VIDEO_STUDIO_DATA_DIR', 'VITE_PORT', 'VS_SESSION_MEDIA_HOST',
] as const;

/** Launch-mode settings a launcher always sets deliberately (never a resource like a database). */
const LAUNCHER_KEYS = ['NODE_ENV', 'PORT', 'HOST'];

/** The repo's .env, found from this file whether it runs from server/ (tsx) or dist/server/server/ (built). */
export function projectEnvFile(): string {
  const here = path.dirname(fileURLToPath(import.meta.url));
  const candidates = [path.resolve(here, '../.env'), path.resolve(here, '../../../.env')];
  return candidates.find((c) => existsSync(c)) ?? candidates[0];
}

/** The project's .env as a plain object (empty when there is no file). */
export function readProjectEnv(file = projectEnvFile()): Record<string, string> {
  return existsSync(file) ? (parseEnv(readFileSync(file, 'utf8')) as Record<string, string>) : {};
}

/**
 * Applies the precedence rule above to `env` (normally process.env), in place. Returns what it
 * changed, for a startup log line (names only, never values).
 */
export function applyProjectEnv(env: NodeJS.ProcessEnv, fileEnv: Record<string, string>): { fromFile: string[]; dropped: string[] } {
  const keep = new Set([
    ...LAUNCHER_KEYS,
    ...(env.VS_ENV_KEEP ?? '')
      .split(',')
      .map((k) => k.trim())
      .filter(Boolean),
  ]);
  const fromFile: string[] = [];
  const dropped: string[] = [];
  for (const key of PROJECT_KEYS) {
    if (keep.has(key) && env[key] !== undefined) continue;
    if (key in fileEnv) {
      if (env[key] !== fileEnv[key]) fromFile.push(key);
      env[key] = fileEnv[key];
    } else if (env[key] !== undefined) {
      dropped.push(key);
      delete env[key];
    }
  }
  return { fromFile, dropped };
}

export class DatabaseGuardError extends Error {}

const hostOf = (url: string | undefined): string | null => {
  try {
    return new URL(url ?? '').hostname.toLowerCase() || null;
  } catch {
    return null;
  }
};

/**
 * Refuses any database except the one named by DATABASE_URL in the project's .env, or a host named in
 * ALLOW_DATABASE_HOST (comma-separated) in that .env. Only the .env's values count, so an inherited
 * environment can't allow its own database.
 */
export function assertProjectDatabase(url: string | undefined, fileEnv: Record<string, string>): string {
  let host: string;
  try {
    host = new URL(url ?? '').hostname.toLowerCase();
  } catch {
    throw new DatabaseGuardError('Refusing to run: DATABASE_URL is missing or not a valid URL.');
  }
  const extra = (fileEnv.ALLOW_DATABASE_HOST ?? '')
    .split(',')
    .map((h) => h.trim().toLowerCase())
    .filter(Boolean);
  const own = hostOf(fileEnv.DATABASE_URL);
  if ((own && host === own) || extra.includes(host)) return host;
  throw new DatabaseGuardError(
    `Refusing to run: DATABASE_URL points at "${host || '(no host)'}", not the database named in this project's .env. ` +
      'Set DATABASE_URL in this project\'s .env (an inherited one is ignored), or name a test database host in ALLOW_DATABASE_HOST in .env.',
  );
}

/** For entry points: settle process.env from .env, then check the database. Exits on a bad database. */
export function loadProjectEnvOrExit(label: string): void {
  const fileEnv = readProjectEnv();
  const { fromFile, dropped } = applyProjectEnv(process.env, fileEnv);
  if (dropped.length) console.log(`${label}: ignored inherited settings not in .env: ${dropped.join(', ')}`);
  if (fromFile.length) console.log(`${label}: took from .env over the inherited environment: ${fromFile.join(', ')}`);
  try {
    assertProjectDatabase(process.env.DATABASE_URL, fileEnv);
  } catch (err) {
    if (err instanceof DatabaseGuardError) {
      console.error(`${label}: ${err.message}`);
      process.exit(1);
    }
    throw err;
  }
}
