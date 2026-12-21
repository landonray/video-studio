import os from 'node:os';
import path from 'node:path';
import { defineConfig, devices } from '@playwright/test';
import { assertProjectDatabase, readProjectEnv } from './server/env';

// End-to-end tests boot their OWN API + Vite on shifted ports (6305/7305), never the real
// 4305/5305 servers, and write to their own Postgres schema and temp data folder so test requests
// never show up in the real Videos list. Each run gets a FRESH schema (`e2e_<run>`), removed by
// e2e/global-teardown.ts: a shared `e2e` schema let interrupted runs leave jobs "working" that held
// every job slot, so later runs' jobs never started.
const API_PORT = 6305;
const WEB_PORT = 7305;
/** Local stand-ins for ElevenLabs, Slack and the LLM Gateway (e2e/fake-services.mjs): no credits spent, nothing posted. */
export const FAKE_SERVICES = 'http://localhost:6399';
// Set once in the main process; workers inherit it, so every process agrees on this run's schema.
process.env.E2E_SCHEMA ??= `e2e_${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;
export const E2E_SCHEMA = process.env.E2E_SCHEMA;
export const E2E_DATA_DIR = path.join(os.tmpdir(), `video-studio-${E2E_SCHEMA}`);
export const E2E_MEMBER = 'e2e-member@example.com';
/** On OWNER_EMAILS: their requests start private (e2e/private-videos.spec.ts). The default sign-in stays E2E_MEMBER. */
export const E2E_OWNER = 'e2e-owner@example.com';

// The database comes from this project's .env, never from the environment we were launched in:
// Mission Control's own DATABASE_URL used to win here and the e2e tables landed in its database
//. Refuse to run at all unless it is Video Studio's Neon database.
const projectEnv = readProjectEnv();
assertProjectDatabase(projectEnv.DATABASE_URL, projectEnv);

const settings = {
  DATABASE_URL: projectEnv.DATABASE_URL,
  NODE_ENV: 'development',
  PORT: String(API_PORT),
  VITE_PORT: String(WEB_PORT),
  HOST: '0.0.0.0',
  DB_SCHEMA: E2E_SCHEMA,
  DEV_LOGIN_EMAIL: `${E2E_MEMBER},${E2E_OWNER}`,
  OWNER_EMAILS: E2E_OWNER,
  SESSION_SECRET: 'e2e-session-secret',
  VIDEO_STUDIO_DATA_DIR: E2E_DATA_DIR,
  PUBLIC_URL: `http://localhost:${WEB_PORT}`,
  // Cloudflare Access off: these tests sign in with the dev login.
  CF_ACCESS_TEAM_DOMAIN: '',
  CF_ACCESS_AUD: '',
  // Jobs run against the built-in FAKE Mission Control: it writes fixture status.json files
  // exactly as a job session would. Never the real Mission Control.
  MC_FAKE: '1',
  MC_URL: '',
  MC_TOKEN: '',
  MC_FAKE_STEP_MS: '400',
  JOB_POLL_MS: '500',
  MAX_CONCURRENT_JOBS: '4',
  ELEVENLABS_API_KEY: 'e2e-fake-key',
  ELEVENLABS_API_BASE: FAKE_SERVICES,
  SLACK_WEBHOOK_URL: `${FAKE_SERVICES}/slack`,
  LLM_GATEWAY_API_KEY: 'e2e-fake-key',
  LLM_GATEWAY_URL: FAKE_SERVICES,
  ALERT_EMAILS: E2E_MEMBER,
};
// The server keeps exactly these over .env (server/env.ts); every other setting comes from .env.
const testEnv = { ...settings, VS_ENV_KEEP: Object.keys(settings).join(',') };

export default defineConfig({
  testDir: './e2e',
  timeout: 90_000,
  fullyParallel: false,
  workers: 1,
  reporter: [['list']],
  globalTeardown: './e2e/global-teardown.ts',
  // The 3 GB upload test (LARGE_UPLOAD=1) and the design screenshots (SCREENSHOTS=1) are opt-in
  // so routine runs stay fast.
  testIgnore: [
    ...(process.env.LARGE_UPLOAD ? [] : ['**/large-upload.spec.ts']),
    ...(process.env.SCREENSHOTS ? [] : ['**/screenshots.spec.ts']),
  ],
  use: {
    baseURL: `http://localhost:${WEB_PORT}`,
    trace: 'retain-on-failure',
    ...devices['Desktop Chrome'],
    viewport: { width: 1280, height: 860 },
  },
  webServer: [
    {
      command: 'node e2e/fake-services.mjs 6399',
      url: `${FAKE_SERVICES}/health`,
      reuseExistingServer: false,
      timeout: 30_000,
    },
    {
      // testEnv's settings win (VS_ENV_KEEP); the rest come from .env, never the inherited environment.
      command: 'npx tsx server/index.ts',
      url: `http://localhost:${API_PORT}/api/health`,
      env: testEnv,
      reuseExistingServer: false,
      timeout: 60_000,
      stdout: 'pipe',
    },
    {
      command: `npx vite --port ${WEB_PORT} --strictPort`,
      url: `http://localhost:${WEB_PORT}`,
      env: testEnv,
      reuseExistingServer: false,
      timeout: 60_000,
    },
  ],
});
