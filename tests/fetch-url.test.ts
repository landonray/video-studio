// Downloading a file an agent points at (server/fetch-url.ts): the SSRF guards, share-link
// conversion, Drive's large-file confirm page, size caps and refused web pages. No network: name
// lookups and the HTTP connection are stand-ins.
import { mkdtempSync, readFileSync, existsSync } from 'node:fs';
import type { IncomingMessage } from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { Readable } from 'node:stream';
import { describe, expect, it } from 'vitest';
import {
  checkUrl,
  directDownloadUrl,
  downloadToFile,
  driveConfirmUrl,
  isBlockedAddress,
  type FetchDeps,
  type ResolvedAddress,
} from '../server/fetch-url';

const PUBLIC = '93.184.216.34';

describe('which addresses are refused', () => {
  it.each([
    '127.0.0.1', '10.1.2.3', '172.16.0.1', '172.31.255.255', '192.168.1.10', '169.254.169.254', '100.64.0.1', '100.101.102.103',
    '0.0.0.0', '224.0.0.1', '255.255.255.255', '198.18.0.1', '::1', '::', 'fe80::1', 'fd00::1', 'fc00::5', 'ff02::1',
    '::ffff:127.0.0.1', '::ffff:7f00:1', '::ffff:169.254.169.254', '64:ff9b::a9fe:a9fe', '2002:c0a8:101::1', 'not-an-ip',
  ])('blocks %s', (ip) => {
    expect(isBlockedAddress(ip)).toBe(true);
  });

  it.each([PUBLIC, '8.8.8.8', '1.1.1.1', '2606:4700:4700::1111', '2001:4860:4860::8888', '::ffff:8.8.8.8', '172.32.0.1', '100.128.0.1'])('allows %s', (ip) => {
    expect(isBlockedAddress(ip)).toBe(false);
  });
});

const resolver = (table: Record<string, string[]>) => async (host: string): Promise<ResolvedAddress[]> => {
  const list = table[host];
  if (!list) throw new Error('ENOTFOUND');
  return list.map((address) => ({ address, family: address.includes(':') ? 6 : 4 }));
};

describe('checking a link before connecting', () => {
  const resolve = resolver({ 'files.example.com': [PUBLIC], 'sneaky.example.com': [PUBLIC, '10.0.0.5'], 'meta.example.com': ['169.254.169.254'] });

  it('accepts a public https host and returns the address to connect to', async () => {
    expect(await checkUrl(new URL('https://files.example.com/a.mp4'), resolve)).toEqual({ address: PUBLIC, family: 4 });
  });

  it.each([
    ['http', 'http://files.example.com/a.mp4', /Only https/],
    ['credentials in the URL', 'https://user:pw@files.example.com/a.mp4', /user name or password/],
    ['a host that resolves to the metadata address', 'https://meta.example.com/a.mp4', /private or local/],
    ['a host with one private address among public ones', 'https://sneaky.example.com/a.mp4', /private or local/],
    ['a literal private IP', 'https://192.168.1.4/a.mp4', /private or local/],
    ['a literal IPv6 loopback', 'https://[::1]/a.mp4', /private or local/],
    ['localhost', 'https://localhost/a.mp4', /not a public/],
    ['a Tailscale name', 'https://media-mac.tail1234.ts.net/a.mp4', /not a public/],
    ['an unknown host', 'https://nope.example.com/a.mp4', /Couldn't find/],
  ])('refuses %s', async (_name, url, why) => {
    await expect(checkUrl(new URL(url), resolve)).rejects.toThrow(why);
  });
});

describe('share links become direct downloads', () => {
  it.each([
    ['https://drive.google.com/file/d/1AbCdEfGhIjKlMnOp/view?usp=sharing', 'https://drive.usercontent.google.com/download?id=1AbCdEfGhIjKlMnOp&export=download&confirm=t'],
    ['https://drive.google.com/open?id=1AbCdEfGhIjKlMnOp', 'https://drive.usercontent.google.com/download?id=1AbCdEfGhIjKlMnOp&export=download&confirm=t'],
    ['https://drive.google.com/uc?export=download&id=1AbCdEfGhIjKlMnOp', 'https://drive.usercontent.google.com/download?id=1AbCdEfGhIjKlMnOp&export=download&confirm=t'],
    ['https://docs.google.com/presentation/d/1AbCdEfGhIjKlMnOp/edit#slide=id.p', 'https://docs.google.com/presentation/d/1AbCdEfGhIjKlMnOp/export/pptx'],
    ['https://www.dropbox.com/scl/fi/abc/webinar.mp4?rlkey=xyz&dl=0', 'https://www.dropbox.com/scl/fi/abc/webinar.mp4?rlkey=xyz&dl=1'],
    ['https://bucket.s3.amazonaws.com/w.mp4?X-Amz-Signature=abc', 'https://bucket.s3.amazonaws.com/w.mp4?X-Amz-Signature=abc'],
  ])('%s', (from, to) => {
    expect(directDownloadUrl(from)).toBe(to);
  });

  it('refuses a Drive folder', () => {
    expect(() => directDownloadUrl('https://drive.google.com/drive/folders/1AbCdEfGhIjKlMnOp')).toThrow(/folder/);
  });

  it("reads Drive's large-file confirm form", () => {
    const html = `<html><body><form id="download-form" action="https://drive.usercontent.google.com/download" method="get">
      <input type="submit" value="Download anyway"/><input type="hidden" name="id" value="1AbCdEfGhIjKlMnOp">
      <input type="hidden" name="export" value="download"><input type="hidden" name="confirm" value="t">
      <input type="hidden" name="uuid" value="u-123"></form></body></html>`;
    const url = new URL(driveConfirmUrl(html, 'https://drive.usercontent.google.com/download?id=x')!);
    expect(url.origin + url.pathname).toBe('https://drive.usercontent.google.com/download');
    expect(Object.fromEntries(url.searchParams)).toEqual({ id: '1AbCdEfGhIjKlMnOp', export: 'download', confirm: 't', uuid: 'u-123' });
    expect(driveConfirmUrl('<html>Sign in</html>', 'https://drive.google.com/')).toBeNull();
  });
});

/** A stand-in web: each URL answers with a status, headers and a body. Records every connection. */
function web(routes: Record<string, { status?: number; headers?: Record<string, string>; body?: Buffer | string }>) {
  const opened: { url: string; address: string }[] = [];
  const open: FetchDeps['open'] = async (url, address) => {
    opened.push({ url: url.toString(), address: address.address });
    const r = routes[url.toString()] ?? { status: 404, body: 'missing' };
    const body = typeof r.body === 'string' ? Buffer.from(r.body) : (r.body ?? Buffer.alloc(0));
    return Object.assign(Readable.from(body.length ? [body] : []), { statusCode: r.status ?? 200, headers: r.headers ?? {} }) as unknown as IncomingMessage;
  };
  return { open, opened };
}

describe('downloading', () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'vs-fetch-'));
  const resolve = resolver({
    'files.example.com': [PUBLIC],
    'drive.usercontent.google.com': ['142.250.1.1'],
    'internal.example.com': ['10.0.0.9'],
  });
  const mp4 = Buffer.concat([Buffer.from([0, 0, 0, 0x18]), Buffer.from('ftypmp42'), Buffer.alloc(100, 1)]);

  it('saves the file, takes its name from Content-Disposition, and connects to the checked address', async () => {
    const w = web({ 'https://files.example.com/dl/123': { headers: { 'content-type': 'video/mp4', 'content-length': String(mp4.length), 'content-disposition': 'attachment; filename="Webinar Oct.mp4"' }, body: mp4 } });
    const dest = path.join(dir, 'a.part');
    const res = await downloadToFile('https://files.example.com/dl/123', dest, { maxBytes: 1e6 }, { resolve, open: w.open });
    expect(res).toMatchObject({ bytes: mp4.length, filename: 'Webinar Oct.mp4', contentType: 'video/mp4' });
    expect(readFileSync(dest)).toEqual(mp4);
    expect(w.opened).toEqual([{ url: 'https://files.example.com/dl/123', address: PUBLIC }]);
  });

  it('refuses a redirect to a private address, and never connects to it', async () => {
    const w = web({ 'https://files.example.com/go': { status: 302, headers: { location: 'https://internal.example.com/secret' } } });
    await expect(downloadToFile('https://files.example.com/go', path.join(dir, 'b.part'), { maxBytes: 1e6 }, { resolve, open: w.open })).rejects.toThrow(/private or local/);
    expect(w.opened.map((o) => o.url)).toEqual(['https://files.example.com/go']);
  });

  it('refuses a redirect to plain http and to a literal metadata IP', async () => {
    const w = web({
      'https://files.example.com/a': { status: 301, headers: { location: 'http://files.example.com/a' } },
      'https://files.example.com/b': { status: 307, headers: { location: 'https://169.254.169.254/latest/meta-data/' } },
    });
    await expect(downloadToFile('https://files.example.com/a', path.join(dir, 'c.part'), { maxBytes: 1e6 }, { resolve, open: w.open })).rejects.toThrow(/Only https/);
    await expect(downloadToFile('https://files.example.com/b', path.join(dir, 'c.part'), { maxBytes: 1e6 }, { resolve, open: w.open })).rejects.toThrow(/private or local/);
  });

  it('refuses a file over the cap, by its declared size and while streaming, leaving nothing behind', async () => {
    const big = Buffer.alloc(2000, 1);
    const w = web({
      'https://files.example.com/declared': { headers: { 'content-length': '5000000000' }, body: 'x' },
      'https://files.example.com/undeclared': { body: big },
    });
    const dest = path.join(dir, 'd.part');
    await expect(downloadToFile('https://files.example.com/declared', dest, { maxBytes: 1000 }, { resolve, open: w.open })).rejects.toThrow(/4\.7 GB, more than/);
    await expect(downloadToFile('https://files.example.com/undeclared', dest, { maxBytes: 1000 }, { resolve, open: w.open })).rejects.toThrow(/more than the 1 KB allowed/);
    expect(existsSync(dest)).toBe(false);
  });

  it('refuses a web page instead of a file', async () => {
    const w = web({ 'https://files.example.com/page': { headers: { 'content-type': 'text/html; charset=utf-8' }, body: '<html>Log in</html>' } });
    await expect(downloadToFile('https://files.example.com/page', path.join(dir, 'e.part'), { maxBytes: 1e6 }, { resolve, open: w.open })).rejects.toThrow(/web page, not a file/);
  });

  it("follows Drive's large-file confirm page once, then downloads", async () => {
    const first = 'https://drive.usercontent.google.com/download?id=1AbCdEfGhIjKlMnOp&export=download&confirm=t';
    const confirmed = 'https://drive.usercontent.google.com/download?id=1AbCdEfGhIjKlMnOp&export=download&confirm=t&uuid=u-9';
    const w = web({
      [first]: {
        headers: { 'content-type': 'text/html' },
        body: '<form id="download-form" action="https://drive.usercontent.google.com/download"><input type="hidden" name="id" value="1AbCdEfGhIjKlMnOp"><input type="hidden" name="export" value="download"><input type="hidden" name="confirm" value="t"><input type="hidden" name="uuid" value="u-9"></form>',
      },
      [confirmed]: { headers: { 'content-type': 'video/mp4', 'content-disposition': "attachment; filename*=UTF-8''Big%20webinar.mp4" }, body: mp4 },
    });
    const res = await downloadToFile('https://drive.google.com/file/d/1AbCdEfGhIjKlMnOp/view?usp=sharing', path.join(dir, 'f.part'), { maxBytes: 1e6 }, { resolve, open: w.open });
    expect(res.filename).toBe('Big webinar.mp4');
    expect(w.opened.map((o) => o.url)).toEqual([first, confirmed]);
  });

  it('explains a Drive file that is not shared', async () => {
    const w = web({ 'https://drive.usercontent.google.com/download?id=1AbCdEfGhIjKlMnOp&export=download&confirm=t': { status: 403 } });
    await expect(downloadToFile('https://drive.google.com/file/d/1AbCdEfGhIjKlMnOp/view', path.join(dir, 'g.part'), { maxBytes: 1e6 }, { resolve, open: w.open })).rejects.toThrow(/Anyone with the link/);
  });

  it('gives up after too many redirects', async () => {
    const w = web(Object.fromEntries(Array.from({ length: 8 }, (_, i) => [`https://files.example.com/r${i}`, { status: 302, headers: { location: `/r${i + 1}` } }])));
    await expect(downloadToFile('https://files.example.com/r0', path.join(dir, 'h.part'), { maxBytes: 1e6 }, { resolve, open: w.open })).rejects.toThrow(/too many times/);
  });
});
