// Cloudflare Access sign-in: the app verifies the Cf-Access-Jwt-Assertion JWT itself.
// A locally generated RSA key stands in for Cloudflare's, and a stubbed certs endpoint serves it.
import { generateKeyPairSync, sign, type KeyObject } from 'node:crypto';
import express from 'express';
import request from 'supertest';
import { describe, expect, it, vi } from 'vitest';
import { createAccessVerifier, normaliseTeamDomain } from '../server/access';
import { authRouter, createIdentify, requireSignedIn, requireIdentityForPages, sessionMiddleware, type UserResolver } from '../server/auth';
import { loadConfig } from '../server/config';

const TEAM = 'example.cloudflareaccess.com';
const AUD = 'aud-tag-for-video-studio';
const ISS = `https://${TEAM}`;
const NOW = Date.parse('2026-10-21T12:00:00Z');
const t = Math.floor(NOW / 1000);

const real = generateKeyPairSync('rsa', { modulusLength: 2048 });
const impostor = generateKeyPairSync('rsa', { modulusLength: 2048 });

function jwt(payload: Record<string, unknown>, opts: { key?: KeyObject; kid?: string; alg?: string } = {}) {
  const b64 = (o: unknown) => Buffer.from(JSON.stringify(o)).toString('base64url');
  const head = b64({ alg: opts.alg ?? 'RS256', kid: opts.kid ?? 'kid-1', typ: 'JWT' });
  const body = b64(payload);
  const sig = sign('RSA-SHA256', Buffer.from(`${head}.${body}`), opts.key ?? real.privateKey).toString('base64url');
  return `${head}.${body}.${sig}`;
}
const good = (over: Record<string, unknown> = {}) =>
  jwt({ aud: [AUD], iss: ISS, email: 'Jordan@Example.com', iat: t - 10, nbf: t - 10, exp: t + 600, ...over });

/** Cloudflare's certs endpoint: JWKs plus PEM certs, as https://<team>/cdn-cgi/access/certs returns them. */
function certsServer(keys: { kid: string; key: KeyObject }[]) {
  const calls: string[] = [];
  const fetchImpl = vi.fn(async (url: string | URL | Request) => {
    calls.push(String(url));
    return new Response(
      JSON.stringify({
        keys: keys.map((k) => ({ ...k.key.export({ format: 'jwk' }), kid: k.kid, alg: 'RS256', use: 'sig' })),
        public_certs: [],
      }),
      { status: 200 },
    );
  }) as unknown as typeof fetch;
  return { calls, fetchImpl, keys };
}

function verifierWith(server = certsServer([{ kid: 'kid-1', key: real.publicKey }]), now = () => NOW) {
  return { server, verifier: createAccessVerifier({ teamDomain: TEAM, aud: AUD }, { fetchImpl: server.fetchImpl, now }) };
}

describe('Cloudflare Access JWT verification', () => {
  it('a valid token gives the lower-cased email, and fetches the keys from the team domain', async () => {
    const { server, verifier } = verifierWith();
    expect(await verifier.verify(good())).toBe('jordan@example.com');
    expect(server.calls).toEqual([`https://${TEAM}/cdn-cgi/access/certs`]);
    await verifier.verify(good());
    expect(server.calls).toHaveLength(1); // cached
  });

  it.each([
    ['wrong audience', () => good({ aud: ['some-other-app'] }), /different application/],
    ['wrong issuer', () => good({ iss: 'https://evil.cloudflareaccess.com' }), /different Cloudflare team/],
    ['missing issuer', () => good({ iss: undefined }), /different Cloudflare team/],
    ['expired', () => good({ exp: t - 120 }), /expired/],
    ['no expiry', () => good({ exp: undefined }), /expired/],
    ['not valid yet', () => good({ nbf: t + 600 }), /not valid yet/],
    ['bad signature', () => jwt({ aud: [AUD], iss: ISS, email: 'x@y.com', exp: t + 600 }, { key: impostor.privateKey }), /Bad signature/],
    ['tampered payload', () => good().replace(/\.[^.]+\./, `.${Buffer.from(JSON.stringify({ aud: [AUD], iss: ISS, email: 'alex@example.com', exp: t + 600 })).toString('base64url')}.`), /Bad signature/],
    ['"none" algorithm', () => jwt({ aud: [AUD], iss: ISS, email: 'x@y.com', exp: t + 600 }, { alg: 'none' }), /algorithm/],
    ['no email', () => good({ email: undefined }), /no email/],
    ['garbage', () => 'not-a-jwt', /Malformed/],
  ])('rejects: %s', async (_name, token, why) => {
    const { verifier } = verifierWith();
    await expect(verifier.verify(token())).rejects.toThrow(why);
  });

  it('an unknown key id refetches once (Cloudflare rotated its keys), then rejects', async () => {
    let clock = NOW;
    const { server, verifier } = verifierWith(undefined, () => clock);
    await verifier.verify(good()); // keys loaded
    clock += 31_000;
    await expect(verifier.verify(jwt({ aud: [AUD], iss: ISS, email: 'x@y.com', exp: t + 600 }, { kid: 'kid-unknown' }))).rejects.toThrow(/unknown key/);
    expect(server.calls).toHaveLength(2);
    // Junk tokens can't make us hammer Cloudflare: no refetch within 30 seconds of the last one.
    await expect(verifier.verify(jwt({ aud: [AUD], iss: ISS, email: 'x@y.com', exp: t + 600 }, { kid: 'kid-other' }))).rejects.toThrow(/unknown key/);
    expect(server.calls).toHaveLength(2);
  });

  it('accepts a token signed with a newly rotated key after refetching', async () => {
    const rotated = generateKeyPairSync('rsa', { modulusLength: 2048 });
    const server = certsServer([{ kid: 'kid-1', key: real.publicKey }]);
    let clock = NOW;
    const verifier = createAccessVerifier({ teamDomain: TEAM, aud: AUD }, { fetchImpl: server.fetchImpl, now: () => clock });
    await verifier.verify(good());
    server.keys.push({ kid: 'kid-2', key: rotated.publicKey });
    clock += 31_000;
    const token = jwt({ aud: AUD, iss: ISS, email: 'casey@example.com', exp: Math.floor(clock / 1000) + 600 }, { key: rotated.privateKey, kid: 'kid-2' });
    expect(await verifier.verify(token)).toBe('casey@example.com');
  });

  it('team domain: a bare team name is expanded; a scheme or trailing slash is dropped', () => {
    expect(normaliseTeamDomain('example')).toBe(TEAM);
    expect(normaliseTeamDomain(`https://${TEAM}/`)).toBe(TEAM);
    expect(normaliseTeamDomain('')).toBe('');
  });
});

// The whole gate, as the app wires it, with Cloudflare Access on.
const resolver: UserResolver = vi.fn(async (p) => ({ id: 1, email: p.email, name: null, avatarUrl: null }));
function accessApp(env: Record<string, string> = {}) {
  const config = loadConfig({
    DATABASE_URL: 'postgres://x/y',
    NODE_ENV: 'production',
    SESSION_SECRET: 's',
    CF_ACCESS_TEAM_DOMAIN: TEAM,
    CF_ACCESS_AUD: AUD,
    ...env,
  });
  const { verifier } = verifierWith();
  const identify = createIdentify(config, verifier);
  const app = express();
  app.use(sessionMiddleware(config, null));
  app.use(authRouter(config, resolver, identify));
  app.use('/api', requireSignedIn(resolver, identify));
  app.get('/api/secret', (_req, res) => {
    res.json({ user: res.locals.user!.email });
  });
  app.use('/auth', (_req, res) => {
    res.status(404).json({ error: 'not_found' }); // as in server/app.ts
  });
  app.use(requireIdentityForPages(config, identify));
  app.get('/', (_req, res) => {
    res.send('the app');
  });
  return app;
}

describe('the gate with Cloudflare Access on', () => {
  it('a verified teammate gets in; sign-out goes to Cloudflare', async () => {
    const app = accessApp();
    const secret = await request(app).get('/api/secret').set('Cf-Access-Jwt-Assertion', good()).expect(200);
    expect(secret.body.user).toBe('jordan@example.com');
    const me = await request(app).get('/api/me').set('Cf-Access-Jwt-Assertion', good()).expect(200);
    expect(me.body).toMatchObject({ state: 'signed_in', devLogin: false, signOutUrl: `https://${TEAM}/cdn-cgi/access/logout` });
    await request(app).get('/').set('Cf-Access-Jwt-Assertion', good()).expect(200, 'the app');
  });

  it('anyone Cloudflare Access signed in gets in: the Access policy is the only list', async () => {
    const app = accessApp();
    const newcomer = good({ email: 'morgan@example.com' });
    const res = await request(app).get('/api/secret').set('Cf-Access-Jwt-Assertion', newcomer).expect(200);
    expect(res.body.user).toBe('morgan@example.com');
    const me = await request(app).get('/api/me').set('Cf-Access-Jwt-Assertion', newcomer).expect(200);
    expect(me.body).toMatchObject({ state: 'signed_in', user: { email: 'morgan@example.com' } });
  });

  it('the email header alone is never trusted: 401', async () => {
    const app = accessApp();
    await request(app).get('/api/secret').set('Cf-Access-Authenticated-User-Email', 'jordan@example.com').expect(401);
    await request(app).get('/').set('Cf-Access-Authenticated-User-Email', 'jordan@example.com').expect(401);
  });

  it('a bad token is 401 and never falls back to the header email', async () => {
    const app = accessApp();
    await request(app)
      .get('/api/secret')
      .set('Cf-Access-Jwt-Assertion', good({ aud: ['other'] }))
      .set('Cf-Access-Authenticated-User-Email', 'jordan@example.com')
      .expect(401);
  });

  it('a direct hit on the port (LAN / Tailscale, no token) gets 401 for pages and API', async () => {
    const app = accessApp();
    await request(app).get('/api/secret').expect(401);
    const page = await request(app).get('/').expect(401);
    expect(page.text).toMatch(/only available at/);
    expect((await request(app).get('/api/me').expect(200)).body).toEqual({ state: 'signed_out', devLogin: false });
  });

  it('there is no dev login in production', async () => {
    await request(accessApp()).get('/auth/dev-login').expect(404);
  });
});

describe('configuration', () => {
  const base = { DATABASE_URL: 'postgres://x/y', SESSION_SECRET: 's' };
  it('production refuses to start without CF_ACCESS_TEAM_DOMAIN or CF_ACCESS_AUD', () => {
    expect(() => loadConfig({ ...base, NODE_ENV: 'production' })).toThrow(/CF_ACCESS_TEAM_DOMAIN and CF_ACCESS_AUD must be set/);
    expect(() => loadConfig({ ...base, NODE_ENV: 'production', CF_ACCESS_TEAM_DOMAIN: TEAM })).toThrow(/must be set/);
    expect(() => loadConfig({ ...base, NODE_ENV: 'production', CF_ACCESS_AUD: AUD })).toThrow(/must be set/);
    expect(loadConfig({ ...base, NODE_ENV: 'production', CF_ACCESS_TEAM_DOMAIN: 'example', CF_ACCESS_AUD: AUD }).access).toEqual({ teamDomain: TEAM, aud: AUD });
  });

  it('production still refuses DEV_LOGIN_EMAIL, even with Cloudflare Access set', () => {
    expect(() => loadConfig({ ...base, NODE_ENV: 'production', CF_ACCESS_TEAM_DOMAIN: TEAM, CF_ACCESS_AUD: AUD, DEV_LOGIN_EMAIL: 'a@b.com' })).toThrow(
      /DEV_LOGIN_EMAIL/,
    );
  });

  it('development works without Cloudflare Access (dev login only); half a setting is refused', () => {
    expect(loadConfig({ ...base, NODE_ENV: 'development' }).access).toBeNull();
    expect(() => loadConfig({ ...base, NODE_ENV: 'development', CF_ACCESS_AUD: AUD })).toThrow(/both/);
  });
});

describe('when Cloudflare\'s key list is unreachable', () => {
  it('rejects (never lets anyone in), and does not refetch on every request', async () => {
    let clock = NOW;
    const fetchImpl = vi.fn(async () => new Response('down', { status: 503 })) as unknown as typeof fetch;
    const verifier = createAccessVerifier({ teamDomain: TEAM, aud: AUD }, { fetchImpl, now: () => clock });
    await expect(verifier.verify(good())).rejects.toThrow(/503/);
    await expect(verifier.verify(good())).rejects.toThrow(/unknown key/); // paced: no second fetch yet
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    clock += 6_000;
    await expect(verifier.verify(good())).rejects.toThrow(/503/);
    expect(fetchImpl).toHaveBeenCalledTimes(2);
  });

  it('keeps the last good keys when the hourly refresh fails', async () => {
    let clock = NOW;
    let up = true;
    const server = certsServer([{ kid: 'kid-1', key: real.publicKey }]);
    const fetchImpl = vi.fn(async (url: string | URL | Request) => (up ? server.fetchImpl(url) : new Response('down', { status: 503 }))) as unknown as typeof fetch;
    const verifier = createAccessVerifier({ teamDomain: TEAM, aud: AUD }, { fetchImpl, now: () => clock });
    await verifier.verify(good());
    up = false;
    clock += 61 * 60_000;
    const later = jwt({ aud: [AUD], iss: ISS, email: 'taylor@example.com', exp: Math.floor(clock / 1000) + 600 });
    expect(await verifier.verify(later)).toBe('taylor@example.com');
    expect(fetchImpl).toHaveBeenCalledTimes(2);
  });
});

// Service tokens: a script or agent sends CF-Access-Client-Id/-Secret, Cloudflare
// signs a token with no email and `common_name` = the client ID, and the app maps that ID to an owner.
describe('service tokens', () => {
  const CLIENT = 'e367d9cb4.access';
  const TOKENS = `${CLIENT}|Alex@Example.com|Alex's Claude Code; f00ba7.access|jordan@example.com|Zapier`;
  const service = (over: Record<string, unknown> = {}) =>
    jwt({ aud: [AUD], iss: ISS, common_name: CLIENT, sub: '', type: 'app', iat: t - 10, nbf: t - 10, exp: t + 600, ...over });

  // Wired in the same order as server/app.ts: API and file routes behind the guard, then the page gate.
  function serviceApp() {
    const config = loadConfig({ DATABASE_URL: 'postgres://x/y', NODE_ENV: 'production', SESSION_SECRET: 's', CF_ACCESS_TEAM_DOMAIN: TEAM, CF_ACCESS_AUD: AUD, SERVICE_TOKENS: TOKENS });
    const identify = createIdentify(config, verifierWith().verifier);
    const app = express();
    app.use(sessionMiddleware(config, null));
    app.use(authRouter(config, resolver, identify));
    app.use('/api', requireSignedIn(resolver, identify));
    const echo: express.RequestHandler = (_req, res) => {
      res.json({ user: res.locals.user!.email, via: res.locals.via ?? null });
    };
    for (const p of ['/api/files/deliverables/7', '/api/files/deliverables/7/thumbnail', '/api/files/assets/3', '/api/files/requests/abc/thumbnail', '/api/requests/abc/deliverables/1/zip', '/api/brands/acme/versions/2/samples/0', '/api/requests', '/api/secret', '/api/brands', '/api/brands/acme', '/api/brands/acme/versions/2/samples/x']) {
      app.get(p, echo);
    }
    app.post('/api/files/assets/3', echo);
    app.use(requireIdentityForPages(config, identify));
    app.get('/', (_req, res) => {
      res.send('the app');
    });
    return app;
  }

  it('the verifier tells a service token from a person, with all the same checks', async () => {
    const { verifier } = verifierWith();
    expect(await verifier.verifyIdentity(service())).toEqual({ kind: 'service', clientId: CLIENT });
    expect(await verifier.verifyIdentity(good())).toEqual({ kind: 'user', email: 'jordan@example.com' });
    // The email-only verify still refuses a token without an email.
    await expect(verifier.verify(service())).rejects.toThrow(/no email/);
    await expect(verifier.verifyIdentity(service({ aud: ['other-app'] }))).rejects.toThrow(/different application/);
    await expect(verifier.verifyIdentity(service({ exp: t - 120 }))).rejects.toThrow(/expired/);
    await expect(verifier.verifyIdentity(jwt({ aud: [AUD], iss: ISS, common_name: CLIENT, sub: '', exp: t + 600 }, { key: impostor.privateKey }))).rejects.toThrow(/Bad signature/);
    // A token with a subject but no email is neither a person nor a service token.
    await expect(verifier.verifyIdentity(service({ sub: 'someone' }))).rejects.toThrow(/no email/);
  });

  it("a mapped token acts as its owner on the file routes, labelled with the token's name", async () => {
    const app = serviceApp();
    for (const p of ['/api/files/deliverables/7', '/api/files/deliverables/7/thumbnail', '/api/files/assets/3', '/api/files/requests/abc/thumbnail', '/api/requests/abc/deliverables/1/zip', '/api/brands/acme/versions/2/samples/0']) {
      const res = await request(app).get(p).set('Cf-Access-Jwt-Assertion', service()).expect(200);
      expect(res.body).toEqual({ user: 'alex@example.com', via: "Alex's Claude Code" });
    }
  });

  it('a token is 401 everywhere else: the rest of the API, writes, pages and /api/me', async () => {
    const app = serviceApp();
    await request(app).get('/api/requests').set('Cf-Access-Jwt-Assertion', service()).expect(401);
    await request(app).get('/api/secret').set('Cf-Access-Jwt-Assertion', service()).expect(401);
    // Only a brand version's sample stills; the rest of the Brands API is for people.
    for (const p of ['/api/brands', '/api/brands/acme', '/api/brands/acme/versions/2/samples/x']) {
      await request(app).get(p).set('Cf-Access-Jwt-Assertion', service()).expect(401);
    }
    await request(app).post('/api/files/assets/3').set('Cf-Access-Jwt-Assertion', service()).expect(401);
    await request(app).get('/').set('Cf-Access-Jwt-Assertion', service()).expect(401);
    expect((await request(app).get('/api/me').set('Cf-Access-Jwt-Assertion', service()).expect(200)).body.state).toBe('signed_out');
    // A person's token still reaches everything.
    await request(app).get('/api/requests').set('Cf-Access-Jwt-Assertion', good()).expect(200);
  });

  it('an unmapped or badly signed token is 401, even on the file routes', async () => {
    const app = serviceApp();
    await request(app).get('/api/files/deliverables/7').set('Cf-Access-Jwt-Assertion', service({ common_name: 'unknown.access' })).expect(401);
    await request(app)
      .get('/api/files/deliverables/7')
      .set('Cf-Access-Jwt-Assertion', jwt({ aud: [AUD], iss: ISS, common_name: CLIENT, sub: '', exp: t + 600 }, { key: impostor.privateKey }))
      .expect(401);
    await request(app).get('/api/files/deliverables/7').set('Cf-Access-Jwt-Assertion', 'garbage').expect(401);
    // No SERVICE_TOKENS at all: every service token is refused.
    await request(accessApp()).get('/api/secret').set('Cf-Access-Jwt-Assertion', service()).expect(401);
  });

  it('SERVICE_TOKENS is parsed strictly; a typo refuses to start', () => {
    const base = { DATABASE_URL: 'postgres://x/y', NODE_ENV: 'test' };
    const tokens = loadConfig({ ...base, SERVICE_TOKENS: TOKENS }).serviceTokens;
    expect(tokens.get(CLIENT)).toEqual({ clientId: CLIENT, ownerEmail: 'alex@example.com', label: "Alex's Claude Code" });
    expect(tokens.get('f00ba7.access')?.label).toBe('Zapier');
    expect(loadConfig(base).serviceTokens.size).toBe(0);
    expect(() => loadConfig({ ...base, SERVICE_TOKENS: `${CLIENT}|not-an-email|Label` })).toThrow(/SERVICE_TOKENS/);
    expect(() => loadConfig({ ...base, SERVICE_TOKENS: `${CLIENT}|a@b.com` })).toThrow(/SERVICE_TOKENS/);
    expect(() => loadConfig({ ...base, SERVICE_TOKENS: `${CLIENT}|a@b.com|One;${CLIENT}|c@d.com|Two` })).toThrow(/twice/);
  });

  it('CF_ACCESS_AUD may list several applications; a token for any of them verifies', async () => {
    const config = loadConfig({ DATABASE_URL: 'postgres://x/y', NODE_ENV: 'test', CF_ACCESS_TEAM_DOMAIN: TEAM, CF_ACCESS_AUD: `${AUD}, mcp-app-aud` });
    expect(config.access?.aud).toEqual([AUD, 'mcp-app-aud']);
    const server = certsServer([{ kid: 'kid-1', key: real.publicKey }]);
    const verifier = createAccessVerifier(config.access!, { fetchImpl: server.fetchImpl, now: () => NOW });
    expect(await verifier.verify(good({ aud: ['mcp-app-aud'] }))).toBe('jordan@example.com');
    await expect(verifier.verify(good({ aud: ['third-app'] }))).rejects.toThrow(/different application/);
  });
});
