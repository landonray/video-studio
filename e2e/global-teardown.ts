// Removes this run's own schema and data folder (see playwright.config.ts), plus per-run schemas
// left by runs that were interrupted more than a day ago. Only ever touches `e2e_<run>` schemas:
// never `public` (the team's data), `smoke`, or the old shared `e2e` schema.
import { rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import pg from 'pg';
import { assertProjectDatabase, readProjectEnv } from '../server/env';

const RUN_SCHEMA = /^e2e_([a-z0-9]+)$/;
const DAY_MS = 24 * 60 * 60_000;

/** The run's start time from its schema name (`e2e_` + base-36 ms + 4 random chars), or null. */
export function runStartedAt(schema: string): number | null {
  const m = RUN_SCHEMA.exec(schema);
  if (!m || m[1].length <= 4) return null;
  const t = parseInt(m[1].slice(0, -4), 36);
  return Number.isFinite(t) ? t : null;
}

export default async function globalTeardown(): Promise<void> {
  const own = process.env.E2E_SCHEMA ?? '';
  if (!RUN_SCHEMA.test(own)) return;
  await rm(path.join(os.tmpdir(), `video-studio-${own}`), { recursive: true, force: true });
  const env = readProjectEnv();
  assertProjectDatabase(env.DATABASE_URL, env);
  const client = new pg.Client({ connectionString: env.DATABASE_URL });
  await client.connect();
  try {
    const { rows } = await client.query<{ name: string }>(
      "select schema_name as name from information_schema.schemata where schema_name like 'e2e\\_%'",
    );
    const stale = rows
      .map((r) => r.name)
      .filter((name) => name === own || (runStartedAt(name) ?? Infinity) < Date.now() - DAY_MS);
    for (const name of stale) {
      if (RUN_SCHEMA.test(name)) await client.query(`DROP SCHEMA IF EXISTS "${name}" CASCADE`);
    }
  } finally {
    await client.end();
  }
}
