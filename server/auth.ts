import type { NextFunction, Request, RequestHandler, Response, Router } from 'express';
import express from 'express';
import session from 'express-session';
import connectPgSimple from 'connect-pg-simple';
import type pg from 'pg';
import type { MeResponse } from '../shared/types.js';
import { ACCESS_JWT_HEADER, AccessError, type AccessVerifier } from './access.js';
import type { Config } from './config.js';

declare module 'express-session' {
  interface SessionData {
    /** The dev-login email (development only). */
    email?: string;
  }
}

export interface AuthedUser {
  id: number;
  email: string;
  name: string | null;
  avatarUrl: string | null;
}

declare global {
  // eslint-disable-next-line @typescript-eslint/no-namespace
  namespace Express {
    interface Locals {
      user?: AuthedUser;
      /** Set when a service token made this request: its label, shown as "via <label>". */
      via?: string;
    }
  }
}

export interface LoginProfile {
  email: string;
  name: string | null;
  avatarUrl: string | null;
}

/** Looks up (or creates) the user row for a signed-in email and records "last seen". */
export type UserResolver = (profile: LoginProfile) => Promise<AuthedUser>;

/**
 * Who is making this request: `access` = a person's verified Cloudflare Access JWT, `service` = a
 * verified Access service-token JWT whose client ID is listed in SERVICE_TOKENS (it acts as that
 * entry's owner, `label` names it), `dev` = the dev login.
 */
export type Identity =
  | { email: string; via: 'access' | 'dev' }
  | { email: string; via: 'service'; label: string; clientId: string };
export type Identify = (req: Request) => Promise<Identity | null>;

/**
 * The single rule for "who is this?":
 * 1. A Cf-Access-Jwt-Assertion header that verifies → its email. One that doesn't → nobody
 *    (never a fallback to anything else; it came through Cloudflare).
 * 2. Development only, and only for requests that did NOT come through Cloudflare: the dev-login
 *    session.
 * 3. Otherwise nobody (401), including direct hits on the port over LAN or Tailscale.
 * The plain Cf-Access-Authenticated-User-Email header is never read.
 */
export function createIdentify(config: Pick<Config, 'devLoginEmails' | 'serviceTokens'>, verifier: AccessVerifier | null): Identify {
  const seen = new WeakMap<Request, Promise<Identity | null>>();
  let lastWarn = 0;
  const resolve = async (req: Request): Promise<Identity | null> => {
    const token = req.headers[ACCESS_JWT_HEADER];
    if (typeof token === 'string' && token) {
      if (!verifier) return null;
      try {
        const id = await verifier.verifyIdentity(token);
        if (id.kind === 'user') return { email: id.email, via: 'access' };
        // A genuine service token is still nobody unless it was set up for a teammate.
        const mapped = config.serviceTokens.get(id.clientId);
        if (!mapped) throw new AccessError(`Service token ${id.clientId} is not listed in SERVICE_TOKENS.`);
        return { email: mapped.ownerEmail, via: 'service', label: mapped.label, clientId: mapped.clientId };
      } catch (err) {
        if (Date.now() - lastWarn > 60_000) {
          lastWarn = Date.now();
          console.warn(`Rejected a Cloudflare Access token: ${err instanceof AccessError ? err.message : (err as Error).message}`);
        }
        return null;
      }
    }
    if (config.devLoginEmails.length > 0 && !cameThroughCloudflare(req) && req.session?.email) {
      return { email: req.session.email, via: 'dev' };
    }
    return null;
  };
  return (req) => {
    let p = seen.get(req);
    if (!p) seen.set(req, (p = resolve(req)));
    return p;
  };
}

/**
 * The only routes a service token may use: the MCP endpoint, and downloading files (finished videos,
 * thumbnails, the shorts zip, uploaded assets, a brand version's sample stills) with the same headers. Everything else, pages included,
 * is for people only. Privacy rules still apply: the token acts as its owner.
 */
const SERVICE_FILE_ROUTES: RegExp[] = [
  /^\/api\/files\/assets\/[^/]+$/,
  /^\/api\/files\/deliverables\/[^/]+(\/thumbnail)?$/,
  /^\/api\/files\/requests\/[^/]+\/thumbnail$/,
  /^\/api\/requests\/[^/]+\/deliverables\/[^/]+\/zip$/,
  /^\/api\/brands\/[^/]+\/versions\/\d+\/samples\/\d+$/,
];

export function serviceTokenAllowed(req: Request): boolean {
  const p = (req.originalUrl ?? req.url).split('?')[0];
  if (p === '/mcp' || p === '/mcp/') return true;
  return (req.method === 'GET' || req.method === 'HEAD') && SERVICE_FILE_ROUTES.some((r) => r.test(p));
}

/** A person (not a service token) signed in for this request, or null. */
export async function identifyPerson(identify: Identify, req: Request): Promise<Identity | null> {
  const id = await identify(req);
  return id && id.via !== 'service' ? id : null;
}

export function signOutUrl(config: Pick<Config, 'access'>, id: Identity): string | null {
  return id.via === 'access' && config.access ? `https://${config.access.teamDomain}/cdn-cgi/access/logout` : null;
}

/** The dev-login button is offered only in development, and never through Cloudflare. */
function devLoginOffered(config: Pick<Config, 'devLoginEmails'>, req: Request): boolean {
  return config.devLoginEmails.length > 0 && !cameThroughCloudflare(req);
}

export function sessionMiddleware(config: Config, pool: pg.Pool | null): RequestHandler {
  const PgStore = connectPgSimple(session);
  return session({
    store: pool ? new PgStore({ pool, tableName: 'user_sessions', schemaName: config.dbSchema }) : undefined,
    name: 'vs.sid',
    secret: config.sessionSecret,
    resave: false,
    saveUninitialized: false,
    rolling: true,
    cookie: {
      httpOnly: true,
      sameSite: 'lax',
      secure: 'auto',
      maxAge: 30 * 24 * 60 * 60 * 1000,
    },
  });
}

/**
 * The gate in front of every API and file route. Nobody → 401. Anyone Cloudflare Access signed in
 * (a verified token) is in: the Access policy is the only list of who may use the app.
 */
export function requireSignedIn(resolveUser: UserResolver, identify: Identify): RequestHandler {
  return async (req: Request, res: Response, next: NextFunction) => {
    try {
      const id = await identify(req);
      // A service token on a route it isn't allowed is treated exactly like no sign-in at all.
      if (!id || (id.via === 'service' && !serviceTokenAllowed(req))) {
        res.status(401).json({ error: 'signed_out' });
        return;
      }
      res.locals.user = await resolveUser({ email: id.email, name: null, avatarUrl: null });
      if (id.via === 'service') res.locals.via = id.label;
      next();
    } catch (err) {
      next(err);
    }
  };
}

/**
 * Pages (the built front end) when Cloudflare Access is on: only for someone Cloudflare signed in,
 * or the dev-login screen in development. A direct hit on the port gets a plain 401.
 */
export function requireIdentityForPages(config: Config, identify: Identify): RequestHandler {
  return async (req, res, next) => {
    try {
      if ((await identifyPerson(identify, req)) || devLoginOffered(config, req)) return next();
      res
        .status(401)
        .type('text/plain')
        .send(`Video Studio is only available at ${config.publicUrl}, where Cloudflare signs you in.`);
    } catch (err) {
      next(err);
    }
  };
}

const CLOUDFLARE_HEADERS = ['cf-connecting-ip', 'cf-ray', ACCESS_JWT_HEADER, 'cf-access-authenticated-user-email', 'cf-ipcountry', 'cdn-loop'];

/** True when the request carries any header Cloudflare adds on its way through the tunnel. */
export function cameThroughCloudflare(req: Request): boolean {
  return CLOUDFLARE_HEADERS.some((h) => {
    const v = req.headers[h];
    if (h === 'cdn-loop') return typeof v === 'string' && v.toLowerCase().includes('cloudflare');
    return v !== undefined;
  });
}

function regenerate(req: Request): Promise<void> {
  return new Promise((resolve, reject) => req.session.regenerate((err) => (err ? reject(err) : resolve())));
}

function save(req: Request): Promise<void> {
  return new Promise((resolve, reject) => req.session.save((err) => (err ? reject(err) : resolve())));
}

async function completeLogin(
  req: Request,
  profile: LoginProfile,
  resolveUser: UserResolver,
): Promise<void> {
  await regenerate(req); // new session id on login (prevents session fixation)
  const email = profile.email.trim().toLowerCase();
  req.session.email = email;
  await resolveUser({ ...profile, email });
  await save(req);
}

export function authRouter(config: Config, resolveUser: UserResolver, identify: Identify): Router {
  const router = express.Router();

  router.get('/api/me', async (req, res, next) => {
    try {
      const id = await identifyPerson(identify, req);
      const devLogin = devLoginOffered(config, req);
      let body: MeResponse;
      if (!id) body = { state: 'signed_out', devLogin };
      else {
        const user = await resolveUser({ email: id.email, name: null, avatarUrl: null });
        body = {
          state: 'signed_in',
          user: { email: user.email, name: user.name, avatarUrl: user.avatarUrl },
          devLogin,
          signOutUrl: signOutUrl(config, id),
        };
      }
      res.json(body);
    } catch (err) {
      next(err);
    }
  });

  // Ends a dev-login session. Cloudflare Access sign-out is its own page (signOutUrl).
  router.post('/auth/logout', (req, res, next) => {
    req.session.destroy((err) => {
      if (err) return next(err);
      res.clearCookie('vs.sid');
      res.json({ ok: true });
    });
  });

  // Dev-only login bypass. Exists only when NODE_ENV=development AND DEV_LOGIN_EMAIL is set
  // (loadConfig refuses to start production with DEV_LOGIN_EMAIL set). It can only sign in as an
  // email listed in DEV_LOGIN_EMAIL.
  if (config.env === 'development' && config.devLoginEmails.length > 0) {
    router.get('/auth/dev-login', async (req, res, next) => {
      // The production Cloudflare tunnel targets port 4305, which the dev API also uses. Anything
      // that came through Cloudflare is from the internet, never a developer's own machine.
      if (cameThroughCloudflare(req)) {
        res.status(404).json({ error: 'not_found' });
        return;
      }
      const requested = typeof req.query.email === 'string' ? req.query.email.trim().toLowerCase() : '';
      const email = requested || config.devLoginEmails[0];
      if (!config.devLoginEmails.includes(email)) {
        res.status(400).send('That email is not listed in DEV_LOGIN_EMAIL.');
        return;
      }
      try {
        await completeLogin(req, { email, name: email.split('@')[0], avatarUrl: null }, resolveUser);
        res.redirect('/');
      } catch (e) {
        next(e);
      }
    });
  }

  return router;
}
