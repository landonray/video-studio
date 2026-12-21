import { mkdir } from 'node:fs/promises';
import { createApp } from './app.js';
import { ConfigError, loadConfig } from './config.js';
import { createDb, createPool, runMigrations } from './db.js';
import { createUploads } from './uploads.js';
import { createElevenLabs } from './elevenlabs.js';
import { AlertMonitor } from './jobs/alerts.js';
import { JobEngine } from './jobs/engine.js';
import { createSlackNotifier } from './notify.js';
import { createFakeMcClient } from './jobs/fake-mc.js';
import { createHttpMcClient, type McClient } from './jobs/mc.js';
import { loadProjectEnvOrExit } from './env.js';

async function main() {
  // Settings come from this project's .env, never from whatever launched us, and only
  // Video Studio's own database is accepted.
  loadProjectEnvOrExit('Video Studio');
  let config;
  try {
    config = loadConfig();
  } catch (err) {
    if (err instanceof ConfigError) {
      console.error(err.message);
      process.exit(1);
    }
    throw err;
  }

  await mkdir(config.dataDir, { recursive: true });
  const pool = createPool(config);
  await runMigrations(pool, config);
  const uploads = createUploads(config.dataDir);
  const db = createDb(pool);

  const { jobs } = config;
  let mc: McClient | null = null;
  if (jobs.mcFake) {
    mc = createFakeMcClient({ stepMs: Number(process.env.MC_FAKE_STEP_MS) || 600 });
    console.log('Jobs use the FAKE Mission Control (MC_FAKE=1, tests only).');
  } else if (jobs.mcEndpoint && jobs.mcToken && jobs.mcRunnerProjectId) {
    mc = createHttpMcClient({ endpoint: jobs.mcEndpoint, token: jobs.mcToken, runnerProjectId: jobs.mcRunnerProjectId, model: jobs.sessionModel });
    console.log(`Job sessions run on ${jobs.sessionModel}.`);
  } else {
    console.log('Mission Control not configured (MC_URL / MC_TOKEN / MC_RUNNER_PROJECT_ID): requests will stay queued.');
  }
  const elevenLabs = createElevenLabs(config.elevenLabs);
  const notifier = createSlackNotifier({ webhookUrl: config.slackWebhookUrl });
  if (!config.slackWebhookUrl) console.log('Slack not configured (SLACK_WEBHOOK_URL): posts will be logged instead.');
  // Alerts only, never blocks. Off with the scheduler (JOBS_DISABLED=1).
  const alerts = jobs.enabled
    ? new AlertMonitor({
        db,
        notifier,
        elevenLabs: elevenLabs.configured ? elevenLabs : null,
        dataDir: config.dataDir,
        publicUrl: config.publicUrl,
        diskAlertBytes: config.diskAlertBytes,
      })
    : null;
  const engine = mc
    ? new JobEngine({
        db,
        dataDir: config.dataDir,
        jobs,
        mc,
        notifier,
        alerts,
        publicUrl: config.publicUrl,
      })
    : null;
  const app = createApp({ config, db, pool, uploads, engine, elevenLabs });

  // Clear abandoned, unfinished uploads (older than 7 days) once an hour.
  setInterval(() => void uploads.sweepExpired().catch((e) => console.error('upload sweep failed', e)), 60 * 60 * 1000).unref();

  const server = app.listen(config.port, config.host, () => {
    console.log(`Video Studio API listening on http://${config.host}:${config.port} (${config.env})`);
    if (config.devLoginEmails.length) console.log(`Dev login enabled for: ${config.devLoginEmails.join(', ')}`);
    console.log(config.access ? `Sign-in: Cloudflare Access (${config.access.teamDomain}).` : 'Cloudflare Access not configured (CF_ACCESS_TEAM_DOMAIN / CF_ACCESS_AUD): dev login only.');
    alerts?.start();
    if (engine && jobs.enabled) {
      engine.start();
      console.log(`Job scheduler running: up to ${jobs.maxConcurrentJobs} job(s) at once, checking every ${jobs.pollMs / 1000}s.`);
    }
  });
  // Large uploads and video streams: don't cut long-lived requests off.
  server.requestTimeout = 0;
  server.headersTimeout = 120_000;

  const shutdown = () => {
    engine?.stop();
    alerts?.stop();
    void notifier.flush();
    server.close(() => void pool.end().then(() => process.exit(0)));
  };
  process.on('SIGTERM', shutdown);
  process.on('SIGINT', shutdown);
}

void main();
