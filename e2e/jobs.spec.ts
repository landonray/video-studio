// Phase 2 job flows, end to end in a real browser, against the FAKE Mission Control (MC_FAKE=1 in
// playwright.config.ts): it plays the job session and writes status.json + fixture videos the way
// the runner rules say a real session does. The app's scheduler, status mirror, approvals,
// deliverables and cleanup are the real ones.
import { existsSync } from 'node:fs';
import path from 'node:path';
import { expect, test, type Page } from '@playwright/test';
import { E2E_DATA_DIR } from '../playwright.config';

const fixtures = path.join(import.meta.dirname, 'fixtures');
const shots = path.join(import.meta.dirname, '..', 'test-results', 'screenshots', 'phase2');
const run = Date.now().toString(36);
const WAIT = { timeout: 30_000 };

async function signIn(page: Page) {
  await page.goto('/auth/dev-login');
  await expect(page.getByRole('heading', { name: 'Videos' })).toBeVisible();
}

async function newExplainer(page: Page, title: string, opts: { skipStoryboard?: boolean } = {}) {
  await page.goto('/new/explainer');
  await page.locator('input[name=title]').fill(title);
  await page.locator('textarea[name=message]').fill('Show how lead alerts text you the moment a new lead arrives.');
  await page.locator('textarea[name=script]').fill('Now Claude can turn any form on your site into an Example form.');
  await page.getByLabel('Read it word for word').check();
  await page.locator('select[name=voice]').selectOption({ label: 'George — Warm, Captivating Storyteller' }); // teammates choose a voice
  if (opts.skipStoryboard) await page.getByLabel(/Skip the storyboard/).check();
  await page.getByRole('button', { name: 'Request video' }).click();
  await expect(page.getByRole('heading', { name: title })).toBeVisible();
  return page.url().split('/').pop()!;
}

async function newShorts(page: Page, title: string, framing: 'Speaker / camera' | 'Slides / screen share') {
  await page.goto('/new/shorts');
  await page.locator('input[name=title]').fill(title);
  await expect(page.getByLabel(/Speaker \/ camera/)).toBeChecked(); // the default
  await page.getByLabel(new RegExp(framing.replace('/', '\\/'))).check();
  await page.getByTestId('file-input-shorts_source').setInputFiles(path.join(fixtures, 'sample-webinar.mp4'));
  await expect(page.locator('[data-testid=upload-item][data-state=done]')).toHaveCount(1);
  await page.getByRole('button', { name: 'Request shorts' }).click();
  await expect(page.getByRole('heading', { name: title })).toBeVisible();
  return page.url().split('/').pop()!;
}

const badge = (page: Page) => page.getByTestId('status-badge');

test('explainer: plan approval → v1 → request changes → v2 → approve → Approved', async ({ page }) => {
  await signIn(page);
  const id = await newExplainer(page, `Lead alerts teaser ${run}`);

  // Plan stop: the script and storyboard are shown as readable pages.
  const plan = page.getByTestId('plan-panel');
  await expect(plan).toBeVisible(WAIT);
  await expect(badge(page)).toHaveText('Waiting for approval');
  await expect(plan.getByText("New leads don't wait, and now you don't have to either.")).toBeVisible();
  await plan.getByRole('tab', { name: 'Storyboard' }).click();
  await expect(plan.getByRole('heading', { name: "Frame 1 — Leads don't wait" })).toBeVisible();
  await page.screenshot({ path: path.join(shots, 'plan-approval.png'), fullPage: true });
  await plan.getByRole('button', { name: 'Approve plan' }).click();
  await expect(page.getByTestId('timeline')).toContainText('approved the plan');

  // Final review of v1.
  const review = page.getByTestId('review-panel');
  await expect(review.getByRole('heading', { name: 'Review version 1' })).toBeVisible(WAIT);
  await expect(badge(page)).toHaveText('Ready for review');
  const video = review.getByTestId('final-video');
  await expect.poll(() => video.evaluate((el: HTMLVideoElement) => el.readyState), WAIT).toBeGreaterThan(0);

  // Request changes needs a comment.
  await review.getByRole('button', { name: 'Request changes' }).click();
  await review.getByRole('button', { name: 'Send changes' }).click();
  await expect(review.getByText('Say what should change.')).toBeVisible();
  await review.getByLabel('What should change?').fill('Make the logo bigger.');
  await review.getByRole('button', { name: 'Send changes' }).click();
  await expect(page.getByTestId('timeline')).toContainText('asked for changes to version 1: Make the logo bigger.');

  // v2 arrives; v1 stays listed and playable below.
  await expect(review.getByRole('heading', { name: 'Review version 2' })).toBeVisible(WAIT);
  await expect(review.getByTestId('older-version')).toHaveCount(1);
  await expect(review.getByTestId('older-version')).toContainText('Version 1');
  await page.screenshot({ path: path.join(shots, 'final-review-v2.png'), fullPage: true });

  // Download serves the file to a signed-in teammate.
  const dl = await page.request.get(await review.getByTestId('download').getAttribute('href') as string);
  expect(dl.status()).toBe(200);
  expect(dl.headers()['content-disposition']).toContain(`-v2.mp4`);
  // Range requests work, so the player can seek.
  const ranged = await page.request.get(await video.getAttribute('src') as string, { headers: { Range: 'bytes=0-99' } });
  expect(ranged.status()).toBe(206);

  await review.getByRole('button', { name: 'Approve' }).click();
  await expect(badge(page)).toHaveText('Approved');
  await expect(page.getByTestId('timeline')).toContainText('approved version 2');
  // The app ends the session and clears the scratch once the session marks itself done.
  await expect(page.getByTestId('timeline')).toContainText('Cleared the working files', WAIT);
  const jobDir = path.join(E2E_DATA_DIR, 'jobs', id);
  expect(existsSync(path.join(jobDir, '.hyperframes'))).toBe(false);
  expect(existsSync(path.join(jobDir, 'deliverables', 'v1.mp4'))).toBe(true);
  expect(existsSync(path.join(jobDir, 'deliverables', 'v2.mp4'))).toBe(true);
  await page.screenshot({ path: path.join(shots, 'approved.png'), fullPage: true });

  // The list shows a real video thumbnail now.
  await page.goto('/');
  const row = page.getByTestId('video-row').filter({ hasText: `Lead alerts teaser ${run}` });
  await expect(row.locator('img')).toHaveAttribute('src', /\/api\/files\/requests\/.+\/thumbnail/);
});

test('shorts: untick a clip, approve, get only the rest, download all as a zip', async ({ page }) => {
  await signIn(page);
  const id = await newShorts(page, `Webinar shorts ${run}`, 'Slides / screen share');
  await expect(page.getByText("What's in the recording")).toBeVisible();
  await expect(page.getByText('Slides / screen share')).toBeVisible();

  const panel = page.getByTestId('clip-panel');
  await expect(panel).toBeVisible(WAIT);
  await expect(panel.getByTestId('clip')).toHaveCount(3);
  const m2 = panel.locator('[data-clip-id=m2]');
  await expect(m2).toContainText('WordPress is not free');
  await expect(m2).toContainText('2:49–3:26 · 37 s');
  await expect(panel.locator('[data-clip-id=m1] .excerpt')).toContainText('63% of sites');
  await m2.getByRole('checkbox').uncheck();
  await page.screenshot({ path: path.join(shots, 'clip-approval.png'), fullPage: true });
  await panel.getByRole('button', { name: 'Approve 2 clips' }).click();
  await expect(page.getByTestId('timeline')).toContainText('approved the clip list without m2');

  const review = page.getByTestId('review-panel');
  await expect(review.getByTestId('short')).toHaveCount(2, WAIT);
  await expect(review).not.toContainText(/wordpress is not free/i);
  await page.screenshot({ path: path.join(shots, 'shorts-review.png'), fullPage: true });

  const zip = await page.request.get(await review.getByTestId('download-zip').getAttribute('href') as string);
  expect(zip.status()).toBe(200);
  const bytes = await zip.body();
  expect(bytes.subarray(0, 2).toString()).toBe('PK');
  expect(bytes.includes(Buffer.from('m1-outdated-plugins-are-a-security-risk.mp4'))).toBe(true);
  expect(bytes.includes(Buffer.from('m2-wordpress-is-not-free.mp4'))).toBe(false);

  await review.getByRole('button', { name: 'Approve all' }).click();
  await expect(badge(page)).toHaveText('Approved');
  await expect(page.getByTestId('timeline')).toContainText('Cleared the working files', WAIT);
  // Shorts work in jobs/<id>/ like every other kind; approval clears work/.
  expect(existsSync(path.join(E2E_DATA_DIR, 'jobs', id, 'work'))).toBe(false);
  expect(existsSync(path.join(E2E_DATA_DIR, 'jobs', id, 'BRIEF.md'))).toBe(true);
  expect(existsSync(path.join(E2E_DATA_DIR, 'jobs', id, 'deliverables', 'v1', 'm3-fragile-tech-stacks.mp4'))).toBe(true);
});

test('cancel stops the job and marks the request Cancelled', async ({ page }) => {
  await signIn(page);
  await newShorts(page, `Cancel me ${run}`, 'Speaker / camera');
  await expect(page.getByTestId('clip-panel')).toBeVisible(WAIT);
  await page.getByRole('button', { name: 'Cancel request' }).click();
  await page.getByRole('button', { name: 'Yes, cancel it' }).click();
  await expect(badge(page)).toHaveText('Cancelled');
  await expect(page.getByTestId('clip-panel')).toHaveCount(0);
  await expect(page.getByTestId('timeline')).toContainText('cancelled this request');
  await expect(page.getByRole('button', { name: 'Cancel request' })).toHaveCount(0);
});

test('a failure shows Needs attention with the error; Retry resumes the job', async ({ page }) => {
  await signIn(page);
  await newExplainer(page, `Broken render [fail] ${run}`, { skipStoryboard: true });
  await expect(badge(page)).toHaveText('Needs attention', WAIT);
  await expect(page.getByTestId('status-line')).toHaveText('The render crashed (simulated).');
  await expect(page.getByTestId('timeline')).toContainText('Needs attention: The render crashed (simulated).');
  await page.screenshot({ path: path.join(shots, 'needs-attention.png'), fullPage: true });

  // It's pinned under "Needs action" in the list.
  await page.goto('/');
  await page.getByLabel('Needs action').check();
  await expect(page.getByTestId('video-row').filter({ hasText: `Broken render [fail] ${run}` })).toBeVisible();
  await page.getByTestId('video-row').filter({ hasText: `Broken render [fail] ${run}` }).click();

  await page.getByRole('button', { name: 'Retry' }).click();
  await expect(page.getByTestId('timeline')).toContainText('pressed Retry');
  // Skip-storyboard goes straight to the final review once it carries on.
  await expect(page.getByTestId('review-panel').getByRole('heading', { name: 'Review version 1' })).toBeVisible(WAIT);
  await expect(page.getByTestId('plan-panel')).toHaveCount(0);
});
