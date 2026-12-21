import os from 'node:os';
import path from 'node:path';
import { normaliseTeamDomain, type AccessConfig } from './access.js';
import { DEFAULT_JOB_SESSION_MODEL } from './jobs/mc.js';

export interface Config {
  env: 'development' | 'production' | 'test';
  port: number;
  host: string;
  publicUrl: string;
  databaseUrl: string;
  /** Postgres schema to use. Normally "public"; the Playwright tests use an isolated one. */
  dbSchema: string;
  sessionSecret: string;
  /** Cloudflare Access. Required in production; null in development means dev login only. */
  access: AccessConfig | null;
  /**
   * Cloudflare Access service tokens allowed to use the MCP server and download files.
   * Keyed by client ID (the token's `common_name`); each acts as its owner's email.
   */
  serviceTokens: Map<string, ServiceToken>;
  /** Emails the dev-only login can sign in as. Empty unless NODE_ENV=development. First is the default. */
  devLoginEmails: string[];
  dataDir: string;
  /** Serve the built front end from dist/client (production). */
  serveClient: boolean;
  jobs: JobsConfig;
  /** ElevenLabs, for the voice list and spending alerts (spec §4.5–§4.6). Key empty = not configured. */
  elevenLabs: { apiKey: string; baseUrl: string };
  /** The LLM gateway, for matching an unmarked pasted script to the slides. Key or URL empty = not configured. */
  llmGateway: { apiKey: string; baseUrl: string };
  /** Slack incoming webhook for the team's channel. Null = log the would-be posts instead. */
  slackWebhookUrl: string | null;
  /** Who sees the alert banner on the home page (ALERT_EMAILS; default: the owners). */
  alertEmails: Set<string>;
  /** Whose requests start private and can be switched private/public. */
  ownerEmails: Set<string>;
  /** Free-disk alert threshold, in bytes. */
  diskAlertBytes: number;
  /** Command-line tools that read decks. */
  tools: { soffice: string; pdftoppm: string };
}

export interface JobsConfig {
  /** Mission Control MCP endpoint, e.g. http://localhost:3001/mcp. Null when not configured (jobs stay queued). */
  mcEndpoint: string | null;
  mcToken: string;
  mcRunnerProjectId: string;
  /** Test-only: drive jobs with the built-in fake Mission Control instead of the real one. */
  mcFake: boolean;
  maxConcurrentJobs: number;
  /** How often running jobs' status.json files are read. */
  pollMs: number;
  /** No status.json change for this long while not waiting = the job is stuck. */
  stallMs: number;
  /** Turn the scheduler off entirely (unit tests). */
  enabled: boolean;
  /**
   * The ssh alias by which the machine running job sessions (Mission Control's) reaches THIS machine,
   * e.g. media-mac. Set = sessions do their media work here via runner/scripts/vs-remote.sh.
   */
  sessionMediaHost?: string | null;
  /** The model job sessions run on (JOB_SESSION_MODEL; default the top Opus). */
  sessionModel?: string;
}

export class ConfigError extends Error {}

/** One Cloudflare Access service token: who it acts for, and the name shown as "via <label>". */
export interface ServiceToken {
  clientId: string;
  ownerEmail: string;
  label: string;
}

/**
 * SERVICE_TOKENS: entries separated by `;`, each `<client id>|<owner email>|<label>`, e.g.
 * `abc123.access|owner@example.com|Owner's Claude Code`. Anything malformed refuses to start,
 * so a typo can never quietly let a token act as the wrong person.
 */
export function parseServiceTokens(raw: string | undefined): Map<string, ServiceToken> {
  const out = new Map<string, ServiceToken>();
  for (const entry of (raw ?? '').split(';').map((e) => e.trim()).filter(Boolean)) {
    const parts = entry.split('|').map((p) => p.trim());
    const [clientId, email, label] = parts;
    if (parts.length !== 3 || !clientId || !label || !/^[^\s@|]+@[^\s@|]+\.[^\s@|]+$/.test(email ?? '')) {
      throw new ConfigError(`SERVICE_TOKENS entry is not "<client id>|<owner email>|<label>": ${entry.split('|')[0]}…`);
    }
    if (!/^[A-Za-z0-9._-]+$/.test(clientId)) throw new ConfigError(`SERVICE_TOKENS client id has unexpected characters: ${clientId}`);
    if (out.has(clientId)) throw new ConfigError(`SERVICE_TOKENS lists ${clientId} twice.`);
    out.set(clientId, { clientId, ownerEmail: email.toLowerCase(), label: label.slice(0, 80) });
  }
  return out;
}

/** Parses an email list setting: comma-separated, case-insensitive, blanks ignored. */
export function parseEmailList(raw: string | undefined): string[] {
  return (raw ?? '')
    .split(',')
    .map((e) => e.trim().toLowerCase())
    .filter(Boolean);
}

function expandHome(p: string): string {
  return p === '~' || p.startsWith('~/') ? path.join(os.homedir(), p.slice(1)) : p;
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
  const nodeEnv = env.NODE_ENV === 'production' ? 'production' : env.NODE_ENV === 'test' ? 'test' : 'development';

  // The dev login is a back door. It must never be switchable on in production.
  if (nodeEnv === 'production' && env.DEV_LOGIN_EMAIL?.trim()) {
    throw new ConfigError(
      'Refusing to start: DEV_LOGIN_EMAIL is set while NODE_ENV=production. Remove DEV_LOGIN_EMAIL from the environment.',
    );
  }

  const port = Number(env.PORT ?? 4305);
  if (!Number.isInteger(port) || port <= 0) throw new ConfigError(`PORT is not a valid port: ${env.PORT}`);

  if (!env.DATABASE_URL) throw new ConfigError('DATABASE_URL is not set.');

  const dbSchema = env.DB_SCHEMA?.trim() || 'public';
  if (!/^[a-z_][a-z0-9_]*$/.test(dbSchema)) throw new ConfigError(`DB_SCHEMA must be a plain lower-case name: ${dbSchema}`);

  let sessionSecret = env.SESSION_SECRET ?? '';
  if (!sessionSecret) {
    if (nodeEnv === 'production') throw new ConfigError('SESSION_SECRET must be set in production.');
    sessionSecret = 'dev-only-insecure-session-secret';
  }

  const teamDomain = normaliseTeamDomain(env.CF_ACCESS_TEAM_DOMAIN);
  // Usually one AUD tag; a comma-separated list if /mcp ever gets its own Access application.
  const auds = (env.CF_ACCESS_AUD ?? '').split(',').map((a) => a.trim()).filter(Boolean);
  const aud = auds.join(',');
  if (nodeEnv === 'production' && (!teamDomain || !aud)) {
    throw new ConfigError(
      'Refusing to start: CF_ACCESS_TEAM_DOMAIN and CF_ACCESS_AUD must be set in production (Cloudflare Access sign-in).',
    );
  }
  if (!!teamDomain !== !!aud) throw new ConfigError('Set both CF_ACCESS_TEAM_DOMAIN and CF_ACCESS_AUD, or neither.');
  const access = teamDomain && aud ? { teamDomain, aud: auds.length === 1 ? auds[0] : auds } : null;
  const serviceTokens = parseServiceTokens(env.SERVICE_TOKENS);

  const mcFake = env.MC_FAKE === '1';
  if (mcFake && nodeEnv === 'production') {
    throw new ConfigError('Refusing to start: MC_FAKE=1 is a test-only switch and cannot be used with NODE_ENV=production.');
  }
  const maxConcurrentJobs = Number(env.MAX_CONCURRENT_JOBS || 1);
  if (!Number.isInteger(maxConcurrentJobs) || maxConcurrentJobs < 1) {
    throw new ConfigError(`MAX_CONCURRENT_JOBS must be a whole number of at least 1: ${env.MAX_CONCURRENT_JOBS}`);
  }
  const sessionMediaHost = env.VS_SESSION_MEDIA_HOST?.trim() || null;
  if (sessionMediaHost && !/^[A-Za-z0-9._@-]+$/.test(sessionMediaHost)) {
    throw new ConfigError(`VS_SESSION_MEDIA_HOST must be an ssh host name or alias: ${env.VS_SESSION_MEDIA_HOST}`);
  }
  const sessionModel = env.JOB_SESSION_MODEL?.trim() || DEFAULT_JOB_SESSION_MODEL;
  if (!/^[A-Za-z0-9._-]+$/.test(sessionModel)) {
    throw new ConfigError(`JOB_SESSION_MODEL must be a model id such as ${DEFAULT_JOB_SESSION_MODEL}: ${env.JOB_SESSION_MODEL}`);
  }
  const mcUrl = env.MC_URL?.trim().replace(/\/+$/, '');
  const jobs: JobsConfig = {
    // Accept MC_URL with or without the /mcp suffix.
    mcEndpoint: mcUrl ? (mcUrl.endsWith('/mcp') ? mcUrl : `${mcUrl}/mcp`) : null,
    mcToken: env.MC_TOKEN ?? '',
    mcRunnerProjectId: env.MC_RUNNER_PROJECT_ID ?? '',
    mcFake,
    maxConcurrentJobs,
    pollMs: Number(env.JOB_POLL_MS) > 0 ? Number(env.JOB_POLL_MS) : 10_000,
    stallMs: Number(env.JOB_STALL_MINUTES) > 0 ? Number(env.JOB_STALL_MINUTES) * 60_000 : 45 * 60_000,
    enabled: env.JOBS_DISABLED !== '1',
    sessionMediaHost,
    sessionModel,
  };

  return {
    jobs,
    elevenLabs: {
      apiKey: env.ELEVENLABS_API_KEY?.trim() ?? '',
      // Tests point this at a local stand-in; never set it in production.
      baseUrl: (env.ELEVENLABS_API_BASE?.trim() || 'https://api.elevenlabs.io').replace(/\/+$/, ''),
    },
    llmGateway: {
      apiKey: env.LLM_GATEWAY_API_KEY?.trim() ?? '',
      // The gateway's base address; it is called at <base>/api/v1/chat/completions.
      baseUrl: (env.LLM_GATEWAY_URL?.trim() ?? '').replace(/\/+$/, ''),
    },
    slackWebhookUrl: env.SLACK_WEBHOOK_URL?.trim() || null,
    alertEmails: new Set(parseEmailList(env.ALERT_EMAILS ?? env.OWNER_EMAILS ?? '')),
    ownerEmails: new Set(parseEmailList(env.OWNER_EMAILS ?? '')),
    diskAlertBytes: (Number(env.DISK_ALERT_GB) > 0 ? Number(env.DISK_ALERT_GB) : 50) * 1024 ** 3,
    tools: { soffice: env.SOFFICE_BIN || 'soffice', pdftoppm: env.PDFTOPPM_BIN || 'pdftoppm' },
    env: nodeEnv,
    port,
    host: env.HOST || '0.0.0.0',
    publicUrl: (env.PUBLIC_URL || `http://localhost:${port}`).replace(/\/$/, ''),
    databaseUrl: env.DATABASE_URL,
    dbSchema,
    sessionSecret,
    access,
    serviceTokens,
    // Exact match on purpose: an unset or unexpected NODE_ENV never enables the dev login.
    devLoginEmails: env.NODE_ENV === 'development' ? parseEmailList(env.DEV_LOGIN_EMAIL) : [],
    dataDir: path.resolve(expandHome(env.VIDEO_STUDIO_DATA_DIR || '~/VideoStudio')),
    serveClient: nodeEnv === 'production' || env.SERVE_CLIENT === '1',
  };
}

/** An owner's requests start private and only owners can see private requests. */
export function isOwner(owners: Set<string>, email: string | null | undefined): boolean {
  return !!email && owners.has(email.trim().toLowerCase());
}
