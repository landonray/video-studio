import { mkdtemp, readFile, rm, stat } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import express from 'express';
import request from 'supertest';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { GB } from '../shared/constants';
import { sessionMiddleware } from '../server/auth';
import { loadConfig } from '../server/config';
import { createUploads, safeFilename, UPLOAD_ROUTE, type Uploads } from '../server/uploads';

// Exercises the real tus server against a temp folder. No database involved.

let dataDir: string;
let uploads: Uploads;
let app: express.Express;

function meta(fields: Record<string, string>): string {
  return Object.entries(fields)
    .map(([k, v]) => `${k} ${Buffer.from(v).toString('base64')}`)
    .join(',');
}

beforeEach(async () => {
  dataDir = await mkdtemp(path.join(os.tmpdir(), 'vs-uploads-'));
  uploads = createUploads(dataDir);
  app = express();
  // The real app runs express-session in front of tus; it patches res.end, which once crashed the server.
  app.use(sessionMiddleware(loadConfig({ DATABASE_URL: 'postgres://x/y' }), null));
  // Stand-in for the auth guard: the test says who is signed in.
  app.all([UPLOAD_ROUTE, `${UPLOAD_ROUTE}/*rest`], (req, res, next) => {
    const email = String(req.headers['x-test-user']);
    req.session.email = email; // a live session that express-session saves when the response ends
    res.locals.user = { id: 1, email, name: null, avatarUrl: null };
    next();
  }, uploads.handler);
});

afterEach(async () => {
  await rm(dataDir, { recursive: true, force: true });
});

async function create(user: string, filename: string, size: number, purpose = 'explainer_asset') {
  return request(app)
    .post(UPLOAD_ROUTE)
    .set('x-test-user', user)
    .set('Tus-Resumable', '1.0.0')
    .set('Upload-Length', String(size))
    .set('Upload-Metadata', meta({ filename, purpose, filetype: 'image/png' }));
}

async function patch(user: string, location: string, body: Buffer, offset = 0) {
  return request(app)
    .patch(location)
    .set('x-test-user', user)
    .set('Tus-Resumable', '1.0.0')
    .set('Upload-Offset', String(offset))
    .set('Content-Type', 'application/offset+octet-stream')
    .send(body);
}

const idOf = (location: string) => location.split('/').pop()!;

describe('upload validation at creation', () => {
  it('rejects a file type that is not allowed for the form', async () => {
    const res = await create('a@example.com', 'malware.exe', 10);
    expect(res.status).toBe(400);
    expect(res.text).toMatch(/isn't allowed/);
  });

  it('rejects an image over 50 MB before any bytes are sent', async () => {
    const res = await create('a@example.com', 'huge.png', 51 * 1024 * 1024);
    expect(res.status).toBe(400);
    expect(res.text).toMatch(/too big/);
  });

  it('rejects a shorts source over 10 GB', async () => {
    const res = await create('a@example.com', 'webinar.mp4', 10 * GB + 1, 'shorts_source');
    expect(res.status).toBeGreaterThanOrEqual(400);
  });

  it('accepts a 10 GB shorts source declaration', async () => {
    const res = await create('a@example.com', 'webinar.mov', 10 * GB, 'shorts_source');
    expect(res.status).toBe(201);
  });
});

describe('chunked, owned uploads', () => {
  it('assembles chunks, can resume from the reported offset, and refuses other users', async () => {
    const data = Buffer.from('0123456789abcdefghij');
    const created = await create('a@example.com', 'shot.png', data.length);
    expect(created.status).toBe(201);
    const loc = created.headers.location;
    expect(loc.startsWith(`${UPLOAD_ROUTE}/`)).toBe(true);
    expect(created.headers['access-control-allow-origin']).toBeUndefined();

    expect((await patch('a@example.com', loc, data.subarray(0, 8))).status).toBe(204);

    // Someone else can't see or write to it.
    const head403 = await request(app).head(loc).set('x-test-user', 'b@example.com').set('Tus-Resumable', '1.0.0');
    expect(head403.status).toBe(403);
    expect((await patch('b@example.com', loc, data.subarray(8), 8)).status).toBe(403);

    // Resume: ask where we got to, then send the rest.
    const head = await request(app).head(loc).set('x-test-user', 'a@example.com').set('Tus-Resumable', '1.0.0');
    expect(head.headers['upload-offset']).toBe('8');
    expect((await patch('a@example.com', loc, data.subarray(8), 8)).status).toBe(204);

    // Claiming: only the owner, only for the right form.
    await expect(uploads.inspect([idOf(loc)], 'b@example.com', 'explainer_asset')).rejects.toThrow(/Not your upload/);
    await expect(uploads.inspect([idOf(loc)], 'a@example.com', 'shorts_source')).rejects.toThrow(/different form/);

    const inspected = await uploads.inspect([idOf(loc)], 'a@example.com', 'explainer_asset');
    const moved = await uploads.moveIntoRequest(inspected, 'req123');
    await uploads.finalize(moved);
    expect(moved[0].relPath).toBe(path.join('uploads', 'req123', '01-shot.png'));
    expect(await readFile(path.join(dataDir, moved[0].relPath), 'utf8')).toBe(data.toString());

    // Can't be claimed a second time.
    await expect(uploads.inspect([idOf(loc)], 'a@example.com', 'explainer_asset')).rejects.toThrow(/not found/);
  });

  it('refuses to claim an unfinished upload', async () => {
    const created = await create('a@example.com', 'shot.png', 20);
    await patch('a@example.com', created.headers.location, Buffer.alloc(5));
    await expect(uploads.inspect([idOf(created.headers.location)], 'a@example.com', 'explainer_asset')).rejects.toThrow(
      /hasn't finished/,
    );
  });

  it('restore puts files back so they can be claimed again', async () => {
    const created = await create('a@example.com', 'shot.png', 3);
    await patch('a@example.com', created.headers.location, Buffer.from('abc'));
    const id = idOf(created.headers.location);
    const moved = await uploads.moveIntoRequest(await uploads.inspect([id], 'a@example.com', 'explainer_asset'), 'r1');
    await uploads.restore(moved);
    await expect(stat(path.join(dataDir, moved[0].relPath))).rejects.toThrow();
    expect(await uploads.inspect([id], 'a@example.com', 'explainer_asset')).toHaveLength(1);
  });

  it('rejects malformed or duplicate upload ids', async () => {
    await expect(uploads.inspect(['../../etc/passwd'], 'a@example.com', 'explainer_asset')).rejects.toThrow(/Unknown/);
    await expect(uploads.inspect(['abcdef0123456789', 'abcdef0123456789'], 'a@example.com', 'explainer_asset')).rejects.toThrow(
      /twice/,
    );
  });
});

describe('safeFilename', () => {
  it('keeps names readable and safe', () => {
    expect(safeFilename('My Screenshot (1).PNG')).toBe('My-Screenshot-1.png');
    expect(safeFilename('../../etc/passwd')).toBe('passwd');
    expect(safeFilename('.mp4')).toBe('file.mp4');
  });
});
