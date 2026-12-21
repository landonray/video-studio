// Cloudflare Access sign-in. The app's public hostname sits behind an Access application;
// Cloudflare signs every request it lets through with a JWT in the Cf-Access-Jwt-Assertion header.
// We verify that JWT ourselves (RS256 against the team's published keys, audience, issuer, expiry)
// and take the email only from its verified payload. The plain Cf-Access-Authenticated-User-Email
// header is never trusted: anyone who reaches the port directly could set it.
// Node's built-in crypto only; `iss` and `exp` must be present, not just correct
// when present.

import { createPublicKey, verify, type KeyObject } from 'node:crypto';

export interface AccessConfig {
  /** e.g. "yourteam.cloudflareaccess.com" (a bare "yourteam" is expanded). */
  teamDomain: string;
  /**
   * The Access application's Audience (AUD) tag. Several (comma-separated in CF_ACCESS_AUD) only if
   * you ever put /mcp behind its own Access application; a token for any of them is accepted.
   */
  aud: string | string[];
}

export const ACCESS_JWT_HEADER = 'cf-access-jwt-assertion';

/** Keys are refetched after this long, or sooner when a token names a key we don't have. */
const KEYS_TTL_MS = 60 * 60_000;
/** A token with an unknown key id refetches at most this often, so junk tokens can't hammer Cloudflare. */
const MIN_REFRESH_MS = 30_000;
/** After a failed fetch, wait this long before trying again (any request would otherwise retry). */
const RETRY_AFTER_FAILURE_MS = 5_000;
/** Clock skew allowed on `nbf` and `exp`. */
const LEEWAY_S = 60;

export function normaliseTeamDomain(raw: string | undefined): string {
  const d = (raw ?? '').trim().replace(/^https?:\/\//, '').replace(/\/+$/, '');
  if (!d) return '';
  return d.includes('.') ? d : `${d}.cloudflareaccess.com`;
}

export class AccessError extends Error {}

/**
 * Who a verified token speaks for. A person's token carries their email. A service token (a script or
 * agent with CF-Access-Client-Id/-Secret) carries no email, only `common_name` = its client ID, and an
 * empty `sub` (Cloudflare's application-token docs); the app maps that ID to an owner (auth.ts).
 */
export type AccessIdentity = { kind: 'user'; email: string } | { kind: 'service'; clientId: string };

export interface AccessVerifier {
  /** The verified, lower-cased email, or throws AccessError (service tokens included: they have none). */
  verify(token: string): Promise<string>;
  /** The verified identity, a person or a service token, or throws AccessError. */
  verifyIdentity(token: string): Promise<AccessIdentity>;
}

export function createAccessVerifier(
  cfg: AccessConfig,
  opts: { fetchImpl?: typeof fetch; now?: () => number } = {},
): AccessVerifier {
  const fetchImpl = opts.fetchImpl ?? fetch;
  const now = opts.now ?? Date.now;
  const issuer = `https://${cfg.teamDomain}`;
  const certsUrl = `${issuer}/cdn-cgi/access/certs`;
  let keys = new Map<string, KeyObject>();
  let fetchedAt = 0;
  let attemptedAt = -Infinity;
  let lastFailed = false;
  let inflight: Promise<void> | null = null;

  async function load(): Promise<void> {
    const res = await fetchImpl(certsUrl, { signal: AbortSignal.timeout(10_000) });
    if (!res.ok) throw new AccessError(`Cloudflare Access keys answered ${res.status}.`);
    const body = (await res.json()) as {
      keys?: (JsonWebKey & { kid?: string })[];
      public_certs?: { kid?: string; cert?: string }[];
    };
    const next = new Map<string, KeyObject>();
    for (const k of body.keys ?? []) if (k.kid && k.kty === 'RSA') next.set(k.kid, createPublicKey({ key: k, format: 'jwk' }));
    for (const c of body.public_certs ?? []) if (c.kid && c.cert && !next.has(c.kid)) next.set(c.kid, createPublicKey(c.cert));
    if (!next.size) throw new AccessError('Cloudflare Access returned no signing keys.');
    keys = next;
    fetchedAt = now();
  }

  /** Fetches the keys, paced; if it fails, the last good keys stay in use. */
  async function refresh(minGapMs: number): Promise<void> {
    if (!inflight) {
      if (now() - attemptedAt < (lastFailed ? Math.max(minGapMs, RETRY_AFTER_FAILURE_MS) : minGapMs)) return;
      attemptedAt = now();
      inflight = load()
        .then(() => void (lastFailed = false))
        .catch((err) => {
          lastFailed = true;
          if (!keys.size) throw err;
          console.warn(`Couldn't refresh the Cloudflare Access keys; keeping the previous ones: ${(err as Error).message}`);
        })
        .finally(() => (inflight = null));
    }
    return inflight;
  }

  async function keyFor(kid: string): Promise<KeyObject> {
    if (!keys.size || now() - fetchedAt > KEYS_TTL_MS) await refresh(0);
    let key = keys.get(kid);
    // Cloudflare rotates keys; a new key id means fetch again (but not more than every 30 s).
    if (!key) {
      await refresh(MIN_REFRESH_MS);
      key = keys.get(kid);
    }
    if (!key) throw new AccessError('The token was signed with an unknown key.');
    return key;
  }

  const auds = new Set(Array.isArray(cfg.aud) ? cfg.aud : [cfg.aud]);

  async function verifyIdentity(token: string): Promise<AccessIdentity> {
    const parts = token.split('.');
    if (parts.length !== 3) throw new AccessError('Malformed token.');
    const [h, p, s] = parts;
    let header: { alg?: string; kid?: string };
    let payload: { aud?: string | string[]; iss?: string; exp?: number; nbf?: number; email?: string; common_name?: string; sub?: string };
    try {
      header = JSON.parse(Buffer.from(h, 'base64url').toString('utf8'));
      payload = JSON.parse(Buffer.from(p, 'base64url').toString('utf8'));
    } catch {
      throw new AccessError('Malformed token.');
    }
    if (header.alg !== 'RS256') throw new AccessError('Unexpected signing algorithm.');
    if (!header.kid) throw new AccessError('The token names no key.');
    const key = await keyFor(header.kid);
    if (!verify('RSA-SHA256', Buffer.from(`${h}.${p}`), key, Buffer.from(s, 'base64url'))) {
      throw new AccessError('Bad signature.');
    }
    const t = Math.floor(now() / 1000);
    if (typeof payload.exp !== 'number' || payload.exp + LEEWAY_S < t) throw new AccessError('The token has expired.');
    if (typeof payload.nbf === 'number' && payload.nbf - LEEWAY_S > t) throw new AccessError('The token is not valid yet.');
    const tokenAuds = Array.isArray(payload.aud) ? payload.aud : [payload.aud];
    if (!tokenAuds.some((a) => typeof a === 'string' && auds.has(a))) throw new AccessError('The token is for a different application.');
    if (payload.iss !== issuer) throw new AccessError('The token is from a different Cloudflare team.');
    const email = typeof payload.email === 'string' ? payload.email.trim().toLowerCase() : '';
    if (email) return { kind: 'user', email };
    // A service token: no email, an empty subject, and its client ID in common_name.
    const clientId = typeof payload.common_name === 'string' ? payload.common_name.trim() : '';
    if (clientId && !payload.sub) return { kind: 'service', clientId };
    throw new AccessError('The token carries no email.');
  }

  return {
    verifyIdentity,
    async verify(token) {
      const id = await verifyIdentity(token);
      if (id.kind !== 'user') throw new AccessError('The token carries no email.');
      return id.email;
    },
  };
}
