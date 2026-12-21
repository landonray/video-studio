import { writeFileSync } from 'node:fs';
import path from 'node:path';
import { expect, test } from '@playwright/test';

// A real shorts job (HyperFrames) through the real Mission Control. Set SMOKE_FRAMING to
// "slides" (default) or "speaker". It asks for 3 moments, unticks one and approves the other 2.
const source = process.env.SMOKE_SOURCE!;
const out = process.env.SMOKE_OUT!;
const framing = process.env.SMOKE_FRAMING === 'speaker' ? 'speaker' : 'slides';
const minutes = (n: number) => ({ timeout: n * 60_000 });

test(`real shorts job, ${framing} framing, through Mission Control to Approved`, async ({ page }) => {
  expect(source, 'set SMOKE_SOURCE').toBeTruthy();
  expect(out, 'set SMOKE_OUT').toBeTruthy();
  await page.goto('/auth/dev-login');
  await expect(page.getByRole('heading', { name: 'Videos' })).toBeVisible();

  await page.goto('/new/shorts');
  await page.locator('input[name=title]').fill(`Smoke test: ${framing} shorts through real Mission Control`);
  await page.getByLabel(framing === 'slides' ? /Slides \/ screen share/ : /Speaker \/ camera/).check();
  await page
    .locator('textarea[name=guidance]')
    .fill('Pipeline smoke test on a 5-minute slice. Pick exactly 3 moments, each 20 to 45 seconds.');
  await page.getByTestId('file-input-shorts_source').setInputFiles(source);
  await expect(page.locator('[data-testid=upload-item][data-state=done]')).toHaveCount(1, minutes(2));
  await page.getByRole('button', { name: 'Request shorts' }).click();
  await expect(page.getByRole('heading', { name: /Smoke test/ })).toBeVisible();
  const id = page.url().split('/').pop()!;
  writeFileSync(path.join(out, 'request-id.txt'), id);
  console.log(`request ${id}`);

  const clips = page.getByTestId('clip-panel');
  await expect(clips).toBeVisible(minutes(30));
  await page.screenshot({ path: path.join(out, '1-clip-approval.png'), fullPage: true });
  const n = await clips.getByTestId('clip').count();
  console.log(`clips: ${n}`);
  expect(n).toBeGreaterThanOrEqual(3);
  // Untick everything after the first two: approve exactly 2.
  for (let i = 2; i < n; i++) await clips.getByTestId('clip').nth(i).getByRole('checkbox').uncheck();
  await clips.getByRole('button', { name: 'Approve 2 clips' }).click();
  // Relaying the approval to Mission Control took ~7 s in a real run; allow for it.
  await expect(page.getByTestId('timeline')).toContainText('approved the clip list without', { timeout: 30_000 });

  const review = page.getByTestId('review-panel');
  await expect(review.getByRole('button', { name: 'Approve all' })).toBeVisible(minutes(45));
  await page.screenshot({ path: path.join(out, '2-final-review.png'), fullPage: true });
  const shorts = review.getByTestId('short');
  await expect(shorts).toHaveCount(2);
  for (let i = 0; i < 2; i++) {
    const href = (await shorts.nth(i).getByRole('link', { name: 'Download' }).getAttribute('href'))!;
    const res = await page.request.get(href);
    expect(res.status()).toBe(200);
    writeFileSync(path.join(out, `short-${i + 1}.mp4`), await res.body());
  }
  const zip = await page.request.get((await review.getByTestId('download-zip').getAttribute('href'))!);
  expect(zip.status()).toBe(200);
  writeFileSync(path.join(out, 'all.zip'), await zip.body());

  await review.getByRole('button', { name: 'Approve all' }).click();
  await expect(page.getByTestId('status-badge')).toHaveText('Approved');
  await expect(page.getByTestId('timeline')).toContainText('Finished', minutes(5));
  await page.screenshot({ path: path.join(out, '3-approved.png'), fullPage: true });
});
