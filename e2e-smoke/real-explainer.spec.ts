// OPT-IN real smoke test for explainers: one 15-second explainer through the REAL Mission Control,
// runner project and HyperFrames product-launch-video flow, with REAL ElevenLabs narration and music.
// It SPENDS ElevenLabs credits (a stock voice, Sarah, not Brian) and takes roughly 30–75
// minutes, so run it by hand only:
//   npm run build && SMOKE_OUT=/tmp/dir npx playwright test -c playwright.smoke.config.ts e2e-smoke/real-explainer.spec.ts
// Saves screenshots and the approved video to SMOKE_OUT.
import { writeFileSync } from 'node:fs';
import path from 'node:path';
import { expect, test } from '@playwright/test';

const out = process.env.SMOKE_OUT!;
const minutes = (n: number) => ({ timeout: n * 60_000 });

test('real explainer: form → plan approval → v1 → approve', async ({ page }) => {
  test.setTimeout(150 * 60_000);
  expect(out, 'set SMOKE_OUT').toBeTruthy();
  await page.goto('/auth/dev-login');
  await expect(page.getByRole('heading', { name: 'Videos' })).toBeVisible();

  await page.goto('/new/explainer');
  await page.locator('input[name=title]').fill('Smoke test: explainer through real Mission Control');
  await page
    .locator('textarea[name=message]')
    .fill('Example Inbox can now use AI to sort, route and answer support messages, so nothing urgent slips through.');
  await page
    .locator('textarea[name=script]')
    .fill('Example Inbox now reads every support message with AI. It sorts it, routes it to the right person and drafts the reply, so nothing urgent slips through.');
  await page.getByLabel('Read it word for word').check();
  await page.locator('select[name=length]').selectOption({ value: '15' });
  await page.locator('select[name=voice]').selectOption({ value: 'EXAVITQu4vr4xnSDxMaL' });
  await page.screenshot({ path: path.join(out, '0-form.png'), fullPage: true });
  await page.getByRole('button', { name: 'Request video' }).click();
  await expect(page.getByRole('heading', { name: /Smoke test/ })).toBeVisible();
  const id = page.url().split('/').pop()!;
  writeFileSync(path.join(out, 'request-id.txt'), id);
  console.log(`request ${id}`);

  const plan = page.getByTestId('plan-panel');
  await expect(plan).toBeVisible(minutes(45));
  await page.screenshot({ path: path.join(out, '1-plan.png'), fullPage: true });
  await plan.getByRole('button', { name: 'Approve plan' }).click();
  await expect(page.getByTestId('timeline')).toContainText('approved the plan');

  const review = page.getByTestId('review-panel');
  await expect(review.getByRole('heading', { name: 'Review version 1' })).toBeVisible(minutes(90));
  await page.screenshot({ path: path.join(out, '2-review.png'), fullPage: true });
  const dl = await page.request.get((await review.getByTestId('download').getAttribute('href')) as string);
  expect(dl.ok()).toBe(true);
  writeFileSync(path.join(out, 'video-v1.mp4'), await dl.body());

  await review.getByRole('button', { name: 'Approve' }).click();
  await expect(page.getByTestId('timeline')).toContainText('approved version 1');
  await expect(page.getByTestId('timeline')).toContainText('Cleared the working files', minutes(5));
  await page.screenshot({ path: path.join(out, '3-approved.png'), fullPage: true });
});
