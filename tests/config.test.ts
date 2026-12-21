import { describe, expect, it } from 'vitest';
import { ConfigError, loadConfig, parseEmailList } from '../server/config';

const base = { DATABASE_URL: 'postgres://x/y' };

describe('email lists', () => {
  it('parses a comma-separated list, trimming blanks and lower-casing', () => {
    expect(parseEmailList(' A@Example.com, ,b@example.com,, ')).toEqual(['a@example.com', 'b@example.com']);
    expect(parseEmailList(undefined)).toEqual([]);
  });
});

describe('dev login safety', () => {
  it('refuses to start in production when DEV_LOGIN_EMAIL is set', () => {
    expect(() =>
      loadConfig({ ...base, NODE_ENV: 'production', SESSION_SECRET: 's', DEV_LOGIN_EMAIL: 'a@example.com' }),
    ).toThrow(ConfigError);
    expect(() =>
      loadConfig({ ...base, NODE_ENV: 'production', SESSION_SECRET: 's', DEV_LOGIN_EMAIL: 'a@example.com' }),
    ).toThrow(/DEV_LOGIN_EMAIL/);
  });

  it('starts in production without DEV_LOGIN_EMAIL, with the dev login off', () => {
    // Production also needs Cloudflare Access (see access.test.ts).
    const config = loadConfig({ ...base, NODE_ENV: 'production', SESSION_SECRET: 's', CF_ACCESS_TEAM_DOMAIN: 'team', CF_ACCESS_AUD: 'aud' });
    expect(config.devLoginEmails).toEqual([]);
  });

  it('enables the dev login only when NODE_ENV=development', () => {
    expect(loadConfig({ ...base, NODE_ENV: 'development', DEV_LOGIN_EMAIL: 'a@example.com' }).devLoginEmails).toEqual([
      'a@example.com',
    ]);
    expect(loadConfig({ ...base, NODE_ENV: 'test', DEV_LOGIN_EMAIL: 'a@example.com' }).devLoginEmails).toEqual([]);
    expect(loadConfig({ ...base, NODE_ENV: 'staging', DEV_LOGIN_EMAIL: 'a@example.com' }).devLoginEmails).toEqual([]);
    expect(loadConfig({ ...base, DEV_LOGIN_EMAIL: 'a@example.com' }).devLoginEmails).toEqual([]);
  });

  it('requires SESSION_SECRET in production', () => {
    expect(() => loadConfig({ ...base, NODE_ENV: 'production' })).toThrow(/SESSION_SECRET/);
  });

  it('defaults to 0.0.0.0 and port 4305', () => {
    const config = loadConfig(base);
    expect(config.host).toBe('0.0.0.0');
    expect(config.port).toBe(4305);
  });
});

describe('job session model', () => {
  it('is the top Opus unless JOB_SESSION_MODEL names another, and must look like a model id', () => {
    expect(loadConfig(base).jobs.sessionModel).toBe('claude-opus-5-5');
    expect(loadConfig({ ...base, JOB_SESSION_MODEL: ' ' }).jobs.sessionModel).toBe('claude-opus-5-5');
    expect(loadConfig({ ...base, JOB_SESSION_MODEL: ' claude-opus-6 ' }).jobs.sessionModel).toBe('claude-opus-6');
    expect(() => loadConfig({ ...base, JOB_SESSION_MODEL: 'opus 5.5' })).toThrow(ConfigError);
  });
});

describe('session media host', () => {
  it('is off unless VS_SESSION_MEDIA_HOST is set, and must be an ssh host name', () => {
    expect(loadConfig(base).jobs.sessionMediaHost).toBeNull();
    expect(loadConfig({ ...base, VS_SESSION_MEDIA_HOST: ' media-mac ' }).jobs.sessionMediaHost).toBe('media-mac');
    expect(() => loadConfig({ ...base, VS_SESSION_MEDIA_HOST: 'host; rm -rf ~' })).toThrow(ConfigError);
  });
});
