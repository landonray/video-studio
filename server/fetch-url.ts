// Downloading a file an agent points us at (the MCP server's "add a file by URL"), on this machine.
// The URL comes from outside, so every step is guarded against reaching into our own network (SSRF):
//   - https only, no user:password in the URL;
//   - the host name is resolved here and EVERY address must be public (no private, loopback,
//     link-local, CGNAT/Tailscale, metadata, multicast or reserved ranges, IPv4 or IPv6);
//   - the connection goes to the address we checked (no second DNS lookup an attacker could change);
//   - each redirect is checked again the same way (at most 5);
//   - size is capped (Content-Length first, then counted while streaming), with an idle timeout and
//     an overall deadline.
// Share links from Google Drive / Slides and Dropbox are turned into direct downloads, including
// Drive's "can't scan this large file for viruses" confirm page.

import { createWriteStream } from 'node:fs';
import { rm } from 'node:fs/promises';
import type { IncomingMessage } from 'node:http';
import https from 'node:https';
import { BlockList, isIP, type LookupFunction } from 'node:net';
import { lookup as dnsLookup } from 'node:dns/promises';
import { Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';

export class FetchError extends Error {}

export interface ResolvedAddress {
  address: string;
  family: 4 | 6;
}

export interface FetchDeps {
  /** Every address the host name resolves to. Default: the system resolver. */
  resolve?: (hostname: string) => Promise<ResolvedAddress[]>;
  /** Opens one GET to `url` at the already-checked `address`. Tests replace it; production uses https. */
  open?: (url: URL, address: ResolvedAddress, signal: AbortSignal) => Promise<IncomingMessage>;
}

export interface DownloadOptions {
  maxBytes: number;
  /** No bytes for this long = give up. */
  idleMs?: number;
  /** The whole download, redirects included. */
  deadlineMs?: number;
  /** Called as bytes arrive. */
  onProgress?: (bytes: number, total: number | null) => void;
}

export interface DownloadResult {
  bytes: number;
  /** From Content-Disposition, else the last part of the final URL's path (may be ''). */
  filename: string;
  contentType: string;
  finalUrl: string;
}

const MAX_REDIRECTS = 5;
const HEADERS_TIMEOUT_MS = 30_000;
const DEFAULT_IDLE_MS = 60_000;
const DEFAULT_DEADLINE_MS = 4 * 60 * 60_000;
const MAX_HTML_BYTES = 2 * 1024 * 1024;

// ---------------------------------------------------------------- address rules

const blocked = new BlockList();
for (const [net, bits] of [
  ['0.0.0.0', 8], // "this network"
  ['10.0.0.0', 8], // private
  ['100.64.0.0', 10], // carrier-grade NAT, which is also where Tailscale addresses live
  ['127.0.0.0', 8], // loopback
  ['169.254.0.0', 16], // link-local, including the cloud metadata address 169.254.169.254
  ['172.16.0.0', 12], // private
  ['192.0.0.0', 24], // IETF protocol assignments
  ['192.0.2.0', 24], // documentation
  ['192.88.99.0', 24], // 6to4 relay
  ['192.168.0.0', 16], // private
  ['198.18.0.0', 15], // benchmarking
  ['198.51.100.0', 24], // documentation
  ['203.0.113.0', 24], // documentation
  ['224.0.0.0', 4], // multicast
  ['240.0.0.0', 4], // reserved, and 255.255.255.255
] as const) {
  blocked.addSubnet(net, bits, 'ipv4');
}
for (const [net, bits] of [
  ['::', 128], // unspecified
  ['::1', 128], // loopback
  ['64:ff9b:1::', 48], // local-use NAT64
  ['100::', 64], // discard
  ['2001:db8::', 32], // documentation
  ['fc00::', 7], // unique local (private)
  ['fe80::', 10], // link-local
  ['fec0::', 10], // old site-local
  ['ff00::', 8], // multicast
] as const) {
  blocked.addSubnet(net, bits, 'ipv6');
}

/** IPv4 inside an IPv6 address (::ffff:a.b.c.d, ::a.b.c.d, NAT64 64:ff9b::/96), or null. */
function embeddedIpv4(ip: string): string | null {
  const lower = ip.toLowerCase();
  const dotted = /^(?:::ffff:|::|64:ff9b::)(\d{1,3}(?:\.\d{1,3}){3})$/.exec(lower);
  if (dotted) return dotted[1];
  const hex = /^(?:::ffff:|64:ff9b::)([0-9a-f]{1,4}):([0-9a-f]{1,4})$/.exec(lower);
  if (hex) {
    const n = (parseInt(hex[1], 16) << 16) | parseInt(hex[2], 16);
    return [n >>> 24, (n >>> 16) & 255, (n >>> 8) & 255, n & 255].join('.');
  }
  return null;
}

/** True when an address is anything but a normal public internet address. */
export function isBlockedAddress(ip: string): boolean {
  const family = isIP(ip);
  if (family === 4) return blocked.check(ip, 'ipv4');
  if (family === 6) {
    const v4 = embeddedIpv4(ip);
    if (v4) return blocked.check(v4, 'ipv4');
    // IPv6 forms that carry an IPv4 address elsewhere (6to4 2002::/16, Teredo 2001::/32): refuse.
    if (/^2002:/i.test(ip) || /^2001:0{0,4}:/i.test(ip)) return true;
    return blocked.check(ip, 'ipv6');
  }
  return true; // not an address at all
}

async function systemResolve(hostname: string): Promise<ResolvedAddress[]> {
  const all = await dnsLookup(hostname, { all: true, verbatim: true });
  return all.map((a) => ({ address: a.address, family: a.family === 6 ? 6 : 4 }));
}

/** Checks a URL and its host's addresses; returns the address to connect to. */
export async function checkUrl(url: URL, resolve = systemResolve): Promise<ResolvedAddress> {
  if (url.protocol !== 'https:') throw new FetchError('Only https:// links can be downloaded.');
  if (url.username || url.password) throw new FetchError('Links with a user name or password in them are not accepted.');
  const host = url.hostname.replace(/^\[|\]$/g, '');
  if (!host) throw new FetchError('That link has no host name.');
  let addrs: ResolvedAddress[];
  if (isIP(host)) addrs = [{ address: host, family: isIP(host) === 6 ? 6 : 4 }];
  else {
    if (!host.includes('.') || /\.(local|localhost|internal|lan|home|ts\.net)$/i.test(host) || host === 'localhost') {
      throw new FetchError(`"${host}" is not a public internet address.`);
    }
    try {
      addrs = await resolve(host);
    } catch {
      throw new FetchError(`Couldn't find "${host}" on the internet.`);
    }
  }
  if (!addrs.length) throw new FetchError(`Couldn't find "${host}" on the internet.`);
  // Every address must be public: a name that also points inside our network is refused outright.
  if (addrs.some((a) => isBlockedAddress(a.address))) throw new FetchError(`"${host}" points to a private or local address, which isn't allowed.`);
  return addrs[0];
}

// ---------------------------------------------------------------- share links

/**
 * Google Drive / Slides and Dropbox share links → direct downloads. Other links are returned as they are.
 * A Drive folder link is refused (it isn't one file).
 */
export function directDownloadUrl(raw: string): string {
  let u: URL;
  try {
    u = new URL(raw.trim());
  } catch {
    throw new FetchError("That isn't a valid link.");
  }
  const host = u.hostname.toLowerCase();
  if (host === 'drive.google.com' || host === 'docs.google.com' || host === 'drive.usercontent.google.com') {
    if (/\/drive\/(u\/\d+\/)?folders\//.test(u.pathname)) throw new FetchError('That is a Google Drive folder. Share a link to the file itself.');
    const slides = /^\/presentation\/d\/([A-Za-z0-9_-]{10,})/.exec(u.pathname);
    if (host === 'docs.google.com' && slides) return `https://docs.google.com/presentation/d/${slides[1]}/export/pptx`;
    const id =
      /\/file\/d\/([A-Za-z0-9_-]{10,})/.exec(u.pathname)?.[1] ??
      (/^\/(open|uc|download)$/.test(u.pathname) ? u.searchParams.get('id') : null);
    if (id && /^[A-Za-z0-9_-]{10,}$/.test(id)) {
      return `https://drive.usercontent.google.com/download?id=${id}&export=download&confirm=t`;
    }
    return u.toString();
  }
  if (host === 'www.dropbox.com' || host === 'dropbox.com') {
    u.searchParams.delete('dl');
    u.searchParams.set('dl', '1');
    return u.toString();
  }
  return u.toString();
}

/**
 * Drive's "Google Drive can't scan this file for viruses" page: a form whose hidden fields make the
 * real download URL. Returns that URL, or null when the page isn't one.
 */
export function driveConfirmUrl(html: string, base: string): string | null {
  const form = /<form[^>]*id="download-form"[^>]*>([\s\S]*?)<\/form>/i.exec(html) ?? /<form[^>]*action="[^"]*\/download[^"]*"[^>]*>([\s\S]*?)<\/form>/i.exec(html);
  if (!form) {
    const href = /href="(\/uc\?export=download[^"]+)"/i.exec(html)?.[1];
    return href ? new URL(href.replace(/&amp;/g, '&'), base).toString() : null;
  }
  const action = /action="([^"]+)"/i.exec(form[0])?.[1];
  if (!action) return null;
  const target = new URL(action.replace(/&amp;/g, '&'), base);
  for (const m of form[1].matchAll(/<input[^>]*type="hidden"[^>]*>/gi)) {
    const name = /name="([^"]+)"/i.exec(m[0])?.[1];
    const value = /value="([^"]*)"/i.exec(m[0])?.[1] ?? '';
    if (name) target.searchParams.set(name, value.replace(/&amp;/g, '&'));
  }
  return target.toString();
}

// ---------------------------------------------------------------- downloading

function httpsOpen(url: URL, address: ResolvedAddress, signal: AbortSignal): Promise<IncomingMessage> {
  // Connect to the checked address; TLS still verifies the certificate for the host name.
  const pinned: LookupFunction = (_host, opts, cb) => {
    if ((opts as { all?: boolean }).all) (cb as unknown as (e: null, a: ResolvedAddress[]) => void)(null, [address]);
    else cb(null, address.address, address.family);
  };
  return new Promise((resolve, reject) => {
    const req = https.get(url, { lookup: pinned, signal, headers: { 'user-agent': 'VideoStudio/1.0 (file fetch)', accept: '*/*' } }, resolve);
    req.setTimeout(HEADERS_TIMEOUT_MS, () => req.destroy(new FetchError('The server took too long to answer.')));
    req.on('error', reject);
  });
}

function filenameFrom(res: IncomingMessage, url: URL): string {
  const cd = String(res.headers['content-disposition'] ?? '');
  const star = /filename\*\s*=\s*(?:UTF-8|utf-8)?''([^;]+)/.exec(cd)?.[1];
  if (star) {
    try {
      return decodeURIComponent(star.trim().replace(/^"|"$/g, ''));
    } catch {
      /* fall through */
    }
  }
  const plain = /filename\s*=\s*"?([^";]+)"?/i.exec(cd)?.[1];
  if (plain) return plain.trim();
  const last = url.pathname.split('/').filter(Boolean).pop() ?? '';
  try {
    return decodeURIComponent(last);
  } catch {
    return last;
  }
}

async function readSmall(res: IncomingMessage, limit: number): Promise<string> {
  const chunks: Buffer[] = [];
  let n = 0;
  for await (const c of res) {
    n += (c as Buffer).length;
    if (n > limit) break;
    chunks.push(c as Buffer);
  }
  res.destroy();
  return Buffer.concat(chunks).toString('utf8');
}

const isGoogle = (u: URL) => /(^|\.)google(usercontent)?\.com$/i.test(u.hostname);

/**
 * Downloads `rawUrl` (after share-link conversion) to `dest`. Throws FetchError with a plain-English
 * reason; a partial file is removed.
 */
export async function downloadToFile(rawUrl: string, dest: string, opts: DownloadOptions, deps: FetchDeps = {}): Promise<DownloadResult> {
  const resolve = deps.resolve ?? systemResolve;
  const open = deps.open ?? httpsOpen;
  const deadline = new AbortController();
  const deadlineTimer = setTimeout(() => deadline.abort(new FetchError('The download took too long.')), opts.deadlineMs ?? DEFAULT_DEADLINE_MS);
  deadlineTimer.unref?.();
  let url = new URL(directDownloadUrl(rawUrl));
  let confirmed = false;
  try {
    for (let hop = 0; ; hop++) {
      const address = await checkUrl(url, resolve);
      const res = await open(url, address, deadline.signal);
      const status = res.statusCode ?? 0;
      if (status >= 300 && status < 400 && res.headers.location) {
        res.resume();
        if (hop >= MAX_REDIRECTS) throw new FetchError('The link redirected too many times.');
        url = new URL(res.headers.location, url);
        continue;
      }
      if (status === 401 || status === 403) {
        res.resume();
        throw new FetchError(
          isGoogle(url)
            ? "Google wouldn't share the file. Set its sharing to \"Anyone with the link\" and try again."
            : `The server refused the download (${status}). Use a link that works without signing in.`,
        );
      }
      if (status === 404) {
        res.resume();
        throw new FetchError('Nothing was found at that link (404).');
      }
      if (status < 200 || status >= 300) {
        res.resume();
        throw new FetchError(`The server answered ${status} instead of the file.`);
      }
      const contentType = String(res.headers['content-type'] ?? '').split(';')[0].trim().toLowerCase();
      if (contentType === 'text/html') {
        // Drive's virus-scan warning for big files is a page with a confirm form; follow it once.
        const html = await readSmall(res, MAX_HTML_BYTES);
        const next = isGoogle(url) && !confirmed ? driveConfirmUrl(html, url.toString()) : null;
        if (next) {
          confirmed = true;
          url = new URL(next);
          continue;
        }
        throw new FetchError(
          isGoogle(url)
            ? 'Google returned a web page instead of the file. Check that sharing is set to "Anyone with the link".'
            : 'That link opens a web page, not a file. Use a direct download link.',
        );
      }
      const length = Number(res.headers['content-length']);
      const total = Number.isFinite(length) && length > 0 ? length : null;
      if (total !== null && total > opts.maxBytes) {
        res.destroy();
        throw new FetchError(`The file is ${formatBytes(total)}, more than the ${formatBytes(opts.maxBytes)} allowed.`);
      }

      let bytes = 0;
      let idle: NodeJS.Timeout | null = null;
      const bump = () => {
        if (idle) clearTimeout(idle);
        idle = setTimeout(() => res.destroy(new FetchError('The download stalled.')), opts.idleMs ?? DEFAULT_IDLE_MS);
      };
      bump();
      const counter = new Transform({
        transform(chunk: Buffer, _enc, cb) {
          bytes += chunk.length;
          if (bytes > opts.maxBytes) {
            cb(new FetchError(`The file is more than the ${formatBytes(opts.maxBytes)} allowed.`));
            return;
          }
          bump();
          opts.onProgress?.(bytes, total);
          cb(null, chunk);
        },
      });
      try {
        await pipeline(res, counter, createWriteStream(dest), { signal: deadline.signal });
      } finally {
        if (idle) clearTimeout(idle);
      }
      if (total !== null && bytes !== total) throw new FetchError('The download was cut off before the end.');
      if (bytes === 0) throw new FetchError('The link gave an empty file.');
      return { bytes, filename: filenameFrom(res, url), contentType, finalUrl: url.toString() };
    }
  } catch (err) {
    await rm(dest, { force: true });
    if (err instanceof FetchError) throw err;
    const reason = deadline.signal.aborted ? deadline.signal.reason : err;
    if (reason instanceof FetchError) throw reason;
    throw new FetchError(`The download failed: ${(reason as Error)?.message ?? String(reason)}`);
  } finally {
    clearTimeout(deadlineTimer);
  }
}

export function formatBytes(n: number): string {
  if (n >= 1024 ** 3) return `${(n / 1024 ** 3).toFixed(1)} GB`;
  if (n >= 1024 ** 2) return `${Math.round(n / 1024 ** 2)} MB`;
  return `${Math.max(1, Math.round(n / 1024))} KB`;
}
