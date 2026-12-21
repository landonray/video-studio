import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { applyProjectEnv, assertProjectDatabase, DatabaseGuardError, PROJECT_KEYS, readProjectEnv } from '../server/env';

const NEON = 'postgresql://u:p@ep-example-123456.us-east-1.aws.neon.tech/neondb?sslmode=require';
const OTHER_DB = 'postgresql://localhost/another_app';

describe('project settings', () => {
  it('lists every setting the server reads, so .env always wins for each one', () => {
    const src = ['server/config.ts', 'server/index.ts'].map((f) => readFileSync(new URL(`../${f}`, import.meta.url), 'utf8')).join('\n');
    const read = new Set([...src.matchAll(/\benv\.([A-Z][A-Z0-9_]+)/g)].map((m) => m[1]));
    const listed = new Set<string>(PROJECT_KEYS);
    expect([...read].filter((k) => !listed.has(k))).toEqual([]);
  });

  it('takes DATABASE_URL from .env over an inherited one (e.g. one a test runner passed down)', () => {
    const env: NodeJS.ProcessEnv = { DATABASE_URL: OTHER_DB, PATH: '/usr/bin' };
    const r = applyProjectEnv(env, { DATABASE_URL: NEON });
    expect(env.DATABASE_URL).toBe(NEON);
    expect(env.PATH).toBe('/usr/bin'); // not a Video Studio setting: untouched
    expect(r.fromFile).toEqual(['DATABASE_URL']);
  });

  it('drops inherited Video Studio settings that .env does not set', () => {
    const env: NodeJS.ProcessEnv = { DEV_LOGIN_EMAIL: 'x@example.com', MC_FAKE: '1', DB_SCHEMA: 'other' };
    expect(applyProjectEnv(env, {}).dropped.sort()).toEqual(['DB_SCHEMA', 'DEV_LOGIN_EMAIL', 'MC_FAKE']);
    expect(env).toEqual({});
  });

  it('keeps what the launcher set on purpose: NODE_ENV/PORT/HOST (LaunchAgent, npm start) and VS_ENV_KEEP keys', () => {
    const env: NodeJS.ProcessEnv = { NODE_ENV: 'production', HOST: '::', DB_SCHEMA: 'e2e', SESSION_SECRET: 'test', VS_ENV_KEEP: 'DB_SCHEMA, SESSION_SECRET' };
    applyProjectEnv(env, { NODE_ENV: 'development', HOST: '0.0.0.0', SESSION_SECRET: 'real', DATABASE_URL: NEON });
    expect(env).toMatchObject({ NODE_ENV: 'production', HOST: '::', DB_SCHEMA: 'e2e', SESSION_SECRET: 'test', DATABASE_URL: NEON });
  });

  it('a launcher key the launcher did not set still comes from .env', () => {
    const env: NodeJS.ProcessEnv = {};
    applyProjectEnv(env, { NODE_ENV: 'development', PORT: '4305' });
    expect(env).toMatchObject({ NODE_ENV: 'development', PORT: '4305' });
  });

  it('reads .env files with quotes and comments', () => {
    const f = path.join(mkdtempSync(path.join(os.tmpdir(), 'vs-env-')), '.env');
    writeFileSync(f, `# comment\nDATABASE_URL="${NEON}"\nPORT=4305\n`);
    expect(readProjectEnv(f)).toEqual({ DATABASE_URL: NEON, PORT: '4305' });
    expect(readProjectEnv(path.join(os.tmpdir(), 'no-such-dir', '.env'))).toEqual({});
  });
});

describe('database guard', () => {
  const fileEnv = { DATABASE_URL: NEON };

  it('accepts the database named in the project\'s .env', () => {
    expect(assertProjectDatabase(NEON, fileEnv)).toBe('ep-example-123456.us-east-1.aws.neon.tech');
  });

  it('refuses another database, a lookalike host, a missing URL, and anything when .env names none', () => {
    expect(() => assertProjectDatabase(OTHER_DB, fileEnv)).toThrow(DatabaseGuardError);
    expect(() => assertProjectDatabase(OTHER_DB, fileEnv)).toThrow(/"localhost", not the database named in this project's .env/);
    expect(() => assertProjectDatabase('postgresql://u:p@ep-other-thing-123.us-east-1.aws.neon.tech/db', fileEnv)).toThrow(DatabaseGuardError);
    expect(() => assertProjectDatabase('postgresql://u:p@ep-example-123456.evil.com/db', fileEnv)).toThrow(DatabaseGuardError);
    expect(() => assertProjectDatabase(undefined, fileEnv)).toThrow(/missing or not a valid URL/);
    expect(() => assertProjectDatabase(NEON, {})).toThrow(DatabaseGuardError);
  });

  it('accepts an explicit test database named in .env\'s ALLOW_DATABASE_HOST', () => {
    expect(assertProjectDatabase('postgresql://localhost/video_studio_test', { ...fileEnv, ALLOW_DATABASE_HOST: 'db.example.com, localhost' })).toBe('localhost');
  });
});
