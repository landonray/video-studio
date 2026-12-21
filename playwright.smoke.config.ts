import { defineConfig, devices } from '@playwright/test';
import { assertProjectDatabase, readProjectEnv } from './server/env';

// OPT-IN real smoke test (spec Phase 2): one shorts job through the REAL Mission Control, runner
// project and HyperFrames shorts script, against a production build on a shifted port (8305) with the dev login and
// its own `smoke` schema, so it never shows in the team's list. Costs $0 (all local) but takes
// 15–30 minutes and starts a real Claude session. Run by hand only:
//   npm run build && SMOKE_SOURCE=/path/to/copy-of-source.mp4 SMOKE_OUT=/tmp/dir npx playwright test -c playwright.smoke.config.ts
const PORT = 8305;
export const SMOKE_EMAIL = 'alex.personal@example.com';

// Database from this project's .env only, and only Video Studio's Neon database.
const projectEnv = readProjectEnv();
assertProjectDatabase(projectEnv.DATABASE_URL, projectEnv);
const settings = {
  DATABASE_URL: projectEnv.DATABASE_URL,
  NODE_ENV: 'development', // the dev login only exists in development
  SERVE_CLIENT: '1', // …but serve the production build
  PORT: String(PORT),
  HOST: '0.0.0.0',
  DB_SCHEMA: 'smoke',
  DEV_LOGIN_EMAIL: SMOKE_EMAIL,
  PUBLIC_URL: `http://localhost:${PORT}`,
  MAX_CONCURRENT_JOBS: '1',
  // Never post smoke-test requests to the team's Slack channel (2026-10-22 runs did, with localhost links).
  SLACK_WEBHOOK_URL: '',
};

export default defineConfig({
  testDir: './e2e-smoke',
  timeout: 90 * 60_000,
  workers: 1,
  reporter: [['list']],
  use: { baseURL: `http://localhost:${PORT}`, ...devices['Desktop Chrome'], viewport: { width: 1280, height: 900 } },
  webServer: {
    command: 'node dist/server/server/index.js',
    url: `http://localhost:${PORT}/api/health`,
    reuseExistingServer: false,
    timeout: 60_000,
    stdout: 'pipe',
    // These win over .env (VS_ENV_KEEP); everything else (Mission Control, keys) comes from .env.
    env: { ...settings, VS_ENV_KEEP: Object.keys(settings).join(',') },
  },
});
