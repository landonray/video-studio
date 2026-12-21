// Small JPEG copies of brand sample stills, sent inline as MCP image content so a person chatting in
// claude.ai sees the samples before approving them. Made with ffmpeg on this machine and cached by the
// source file's path, size and modified time under VIDEO_STUDIO_DATA_DIR/.cache/mcp-previews/.

import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdir, readFile, rename, rm, stat } from 'node:fs/promises';
import path from 'node:path';
import { promisify } from 'node:util';
import { mimeForFilename } from '../uploads.js';

const run = promisify(execFile);
/** Wide enough to judge a frame, small enough (≈50–150 KB) that four fit comfortably in one answer. */
export const PREVIEW_WIDTH = 768;
/** Without ffmpeg, a still this small is sent as it is; anything bigger is left to its download URL. */
const RAW_LIMIT = 400 * 1024;
const RAW_TYPES = new Set(['image/png', 'image/jpeg', 'image/webp', 'image/gif']);

export interface Preview {
  data: string;
  mimeType: string;
}

export const previewCacheDir = (dataDir: string) => path.join(dataDir, '.cache', 'mcp-previews');

/** A downscaled copy of an image file, base64, or null when it can't be made (the URL still works). */
export async function previewImage(abs: string, cacheDir: string): Promise<Preview | null> {
  const st = await stat(abs).catch(() => null);
  if (!st?.isFile()) return null;
  const key = createHash('sha1').update(`${abs}|${st.size}|${st.mtimeMs}`).digest('hex');
  const out = path.join(cacheDir, `${key}.jpg`);
  const cached = await readFile(out).catch(() => null);
  if (cached) return { data: cached.toString('base64'), mimeType: 'image/jpeg' };
  const tmp = path.join(cacheDir, `${key}.${process.pid}.${Date.now()}.tmp.jpg`);
  try {
    await mkdir(cacheDir, { recursive: true });
    await run('ffmpeg', ['-v', 'error', '-y', '-i', abs, '-vf', `scale='min(${PREVIEW_WIDTH},iw)':-2`, '-frames:v', '1', '-q:v', '5', tmp], { timeout: 20_000 });
    await rename(tmp, out);
    return { data: (await readFile(out)).toString('base64'), mimeType: 'image/jpeg' };
  } catch {
    await rm(tmp, { force: true });
    const mime = mimeForFilename(abs);
    if (st.size <= RAW_LIMIT && RAW_TYPES.has(mime)) return { data: (await readFile(abs)).toString('base64'), mimeType: mime };
    return null;
  }
}
