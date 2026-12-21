import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { mkdtemp, rm, stat } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { expect, test } from '@playwright/test';
import { E2E_DATA_DIR } from '../playwright.config';

// Opt-in: LARGE_UPLOAD=1 npx playwright test e2e/large-upload.spec.ts
// Sends a 3 GB file through the real browser upload path (tus, 50 MB chunks), interrupts it with a
// page reload part-way, confirms it resumes instead of restarting, then checks the stored file is
// byte-identical. Both the generated source and the stored copy are deleted afterwards.

const SIZE = 3 * 1024 * 1024 * 1024;
let tmpDir: string;
let source: string;

async function sha256(file: string): Promise<string> {
  const hash = createHash('sha256');
  for await (const chunk of createReadStream(file, { highWaterMark: 8 * 1024 * 1024 })) hash.update(chunk);
  return hash.digest('hex');
}

test.beforeAll(async () => {
  tmpDir = await mkdtemp(path.join(os.tmpdir(), 'vs-large-'));
  source = path.join(tmpDir, 'three-gig-webinar.mp4');
  execFileSync('mkfile', ['3g', source]); // 3 GiB of zeros; the server checks type by extension
  // Make the content non-uniform so a misplaced chunk would change the checksum.
  execFileSync('dd', ['if=/dev/urandom', `of=${source}`, 'bs=1m', 'count=64', 'seek=1500', 'conv=notrunc'], { stdio: 'ignore' });
});

test.afterAll(async () => {
  await rm(tmpDir, { recursive: true, force: true });
});

test('a 3 GB source video uploads in chunks, survives an interruption, and is stored intact', async ({ page }) => {
  test.setTimeout(20 * 60_000);
  expect((await stat(source)).size).toBe(SIZE);

  await page.goto('/auth/dev-login');
  await page.goto('/new/shorts');
  await page.locator('input[name=title]').fill(`3 GB upload check ${Date.now().toString(36)}`);

  const started = Date.now();
  await page.getByTestId('file-input-shorts_source').setInputFiles(source);
  const item = page.getByTestId('upload-item');
  const percent = async () => Number((await item.locator('.meta').textContent())?.match(/(\d+)%/)?.[1] ?? -1);
  await expect.poll(percent, { timeout: 5 * 60_000, intervals: [500] }).toBeGreaterThanOrEqual(20);

  // Interrupt: reload the page mid-upload (like a dropped connection or closed tab).
  const before = await percent();
  await page.reload();
  await page.locator('input[name=title]').fill(`3 GB upload check (resumed) ${Date.now().toString(36)}`);
  await page.getByTestId('file-input-shorts_source').setInputFiles(source);
  // It resumes from where the server got to, rather than from 0%.
  await expect.poll(percent, { timeout: 30_000 }).toBeGreaterThanOrEqual(Math.max(1, before - 5));
  const resumedAt = await percent();
  console.log(`interrupted at ${before}%, resumed at ${resumedAt}%`);

  await expect(page.locator('[data-testid=upload-item][data-state=done]')).toHaveCount(1, { timeout: 15 * 60_000 });
  console.log(`3 GB upload finished in ${Math.round((Date.now() - started) / 1000)} s`);
  await page.getByRole('button', { name: 'Request shorts' }).click();
  await expect(page.getByRole('heading', { name: /3 GB upload check/ })).toBeVisible();
  await expect(page.getByText(/three-gig-webinar\.mp4 · 3\.0 GB/)).toBeVisible();

  const id = page.url().split('/').pop()!;
  const stored = path.join(E2E_DATA_DIR, 'uploads', id, '01-three-gig-webinar.mp4');
  try {
    expect((await stat(stored)).size).toBe(SIZE);
    expect(await sha256(stored)).toBe(await sha256(source));

    // The stored file streams back with Range support (what the video player uses to seek).
    const detail = await (await page.request.get(`/api/requests/${id}`)).json();
    const res = await page.request.get(detail.assets[0].url, { headers: { Range: 'bytes=1572864000-1572864009' } });
    expect(res.status()).toBe(206);
    expect(res.headers()['content-range']).toBe(`bytes 1572864000-1572864009/${SIZE}`);
  } finally {
    await rm(stored, { force: true }); // don't leave 3 GB behind
  }
});
