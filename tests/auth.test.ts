import express from 'express';
import request from 'supertest';
import { describe, expect, it, vi } from 'vitest';
import { authRouter, createIdentify, requireSignedIn, sessionMiddleware, type UserResolver } from '../server/auth';
import { loadConfig, type Config } from '../server/config';

// No database: sessions use the in-memory store and users come from a fake resolver.
const resolver: UserResolver = vi.fn(async (p) => ({ id: 1, email: p.email, name: p.name, avatarUrl: null }));

function makeApp(env: Record<string, string>) {
  const config: Config = loadConfig({ DATABASE_URL: 'postgres://x/y', ...env });
  const app = express();
  app.use(sessionMiddleware(config, null));
  app.use(express.json());
  const identify = createIdentify(config, null);
  app.use(authRouter(config, resolver, identify));
  app.use('/api', requireSignedIn(resolver, identify));
  app.get('/api/secret', (_req, res) => {
    res.json({ user: res.locals.user!.email });
  });
  app.get('/api/files/assets/1', (_req, res) => {
    res.send('file bytes');
  });
  return { app, config };
}

const devEnv = {
  NODE_ENV: 'development',
  DEV_LOGIN_EMAIL: 'Member@Example.com,other@example.com',
};

describe('access guard', () => {
  it('returns 401 to signed-out visitors on API and file routes', async () => {
    const { app } = makeApp(devEnv);
    await request(app).get('/api/secret').expect(401);
    await request(app).get('/api/files/assets/1').expect(401);
    const me = await request(app).get('/api/me').expect(200);
    expect(me.body).toEqual({ state: 'signed_out', devLogin: true });
  });

  it('lets a user through after dev login', async () => {
    const { app } = makeApp(devEnv);
    const agent = request.agent(app);
    await agent.get('/auth/dev-login').expect(302).expect('Location', '/');
    const me = await agent.get('/api/me').expect(200);
    expect(me.body).toMatchObject({ state: 'signed_in', user: { email: 'member@example.com' }, signOutUrl: null });
    const secret = await agent.get('/api/secret').expect(200);
    expect(secret.body.user).toBe('member@example.com');
    await agent.get('/api/files/assets/1').expect(200);
  });

  it('signs in as any email listed in DEV_LOGIN_EMAIL (no second list)', async () => {
    const { app } = makeApp(devEnv);
    const agent = request.agent(app);
    await agent.get('/auth/dev-login?email=other@example.com').expect(302);
    const me = await agent.get('/api/me').expect(200);
    expect(me.body).toMatchObject({ state: 'signed_in', user: { email: 'other@example.com' } });
    await agent.get('/api/files/assets/1').expect(200);
  });

  it('only signs in as emails listed in DEV_LOGIN_EMAIL', async () => {
    const { app } = makeApp(devEnv);
    await request(app).get('/auth/dev-login?email=someone-else@example.com').expect(400);
  });

  it('signs out', async () => {
    const { app } = makeApp(devEnv);
    const agent = request.agent(app);
    await agent.get('/auth/dev-login').expect(302);
    await agent.post('/auth/logout').expect(200);
    await agent.get('/api/secret').expect(401);
  });
});

describe('dev login refuses anything that came through Cloudflare', () => {
  // The production tunnel targets port 4305, which the dev API also uses.
  const cases: Record<string, string>[] = [
    { 'cf-connecting-ip': '203.0.113.9' },
    { 'cf-ray': '8b1c2d3e4f5a6b7c-SJC' },
    { 'cf-access-authenticated-user-email': 'member@example.com' },
    { 'cdn-loop': 'cloudflare' },
    { 'cf-access-jwt-assertion': 'a.b.c' },
  ];
  it.each(cases)('refuses %o and does not sign in', async (headers) => {
    const { app } = makeApp(devEnv);
    const agent = request.agent(app);
    await agent.get('/auth/dev-login').set(headers).expect(404);
    await agent.get('/api/secret').expect(401);
    const me = await agent.get('/api/me').set(headers).expect(200);
    expect(me.body.devLogin).toBe(false); // the button isn't even offered
  });

  it('still works locally without those headers', async () => {
    const { app } = makeApp(devEnv);
    await request(app).get('/auth/dev-login').set('cdn-loop', 'some-other-cdn').expect(302);
  });
});

describe('dev login is unavailable outside development', () => {
  it('has no dev-login route when NODE_ENV is not development', async () => {
    for (const NODE_ENV of ['test', 'staging', '']) {
      const { app } = makeApp({ ...devEnv, NODE_ENV });
      await request(app).get('/auth/dev-login').expect(404);
      const me = await request(app).get('/api/me').expect(200);
      expect(me.body.devLogin).toBe(false);
    }
  });

  it('has no dev-login route in development when DEV_LOGIN_EMAIL is unset', async () => {
    const { app } = makeApp({ NODE_ENV: 'development' });
    await request(app).get('/auth/dev-login').expect(404);
  });

  it('cannot even build a production config with DEV_LOGIN_EMAIL set', () => {
    expect(() => makeApp({ ...devEnv, NODE_ENV: 'production', SESSION_SECRET: 's' })).toThrow(/Refusing to start/);
  });
});
