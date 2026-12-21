import { drizzle } from 'drizzle-orm/node-postgres';
import { migrate } from 'drizzle-orm/node-postgres/migrator';
import pg from 'pg';
import { existsSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import * as schema from '../shared/schema.js';
import type { Config } from './config.js';

export type Db = ReturnType<typeof drizzle<typeof schema>>;

export function createPool(config: Pick<Config, 'databaseUrl' | 'dbSchema'>): pg.Pool {
  return new pg.Pool({
    // pg treats sslmode=require as verify-full already; say so explicitly to silence its warning.
    connectionString: config.databaseUrl.replace(/sslmode=require\b/, 'sslmode=verify-full'),
    max: 10,
    // Every connection uses the configured schema (Neon direct endpoint supports startup options).
    options: `-c search_path=${config.dbSchema}`,
  });
}

export function createDb(pool: pg.Pool): Db {
  return drizzle(pool, { schema });
}

function migrationsFolder(): string {
  // Works from server/ (tsx) and from dist/server/server/ (built).
  const here = path.dirname(fileURLToPath(import.meta.url));
  const candidates = [path.resolve(here, '../drizzle'), path.resolve(here, '../../../drizzle')];
  return candidates.find((c) => existsSync(c)) ?? candidates[0];
}

/** Applies any pending migrations. Safe to run on every start: already-applied ones are skipped. */
export async function runMigrations(pool: pg.Pool, config: Pick<Config, 'dbSchema'>): Promise<void> {
  await pool.query(`CREATE SCHEMA IF NOT EXISTS "${config.dbSchema}"`);
  await migrate(drizzle(pool), { migrationsFolder: migrationsFolder(), migrationsSchema: config.dbSchema });
}
