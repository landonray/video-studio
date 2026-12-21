// OPT-IN real smoke test for narrated slides (spec Phase 3, acceptance test 12): one job through the
// REAL Mission Control and runner project, with REAL ElevenLabs narration and music. It SPENDS
// ElevenLabs credits (a few hundred to a few thousand for this 4-slide deck), so run it by hand only:
//   npm run build && SMOKE_OUT=/tmp/dir npx playwright test -c playwright.smoke.config.ts e2e-smoke/real-narrated-slides.spec.ts
// Uses a cheap stock voice (Sarah), not Brian. Saves screenshots and both versions to SMOKE_OUT.
import { writeFileSync } from 'node:fs';
import path from 'node:path';
import { expect, test } from '@playwright/test';

const out = process.env.SMOKE_OUT!;
const minutes = (n: number) => ({ timeout: n * 60_000 });
const fixtures = path.join(import.meta.dirname, '..', 'e2e', 'fixtures');
const SLIDE_2_V2 = 'First, capture every single lead, with forms and landing pages that sync straight into Example.';

test('real narrated slides: PDF + pasted talk track → v1 → change slide 2 → v2 → approve', async ({ page }) => {
  expect(out, 'set SMOKE_OUT').toBeTruthy();
  await page.goto('/auth/dev-login');
  await expect(page.getByRole('heading', { name: 'Videos' })).toBeVisible();

  await page.goto('/new/narrated-slides');
  await page.locator('input[name=title]').fill('Smoke test: narrated slides through real Mission Control');
  await page.getByTestId('file-input-slides_deck').setInputFiles(path.join(fixtures, 'test-deck.pdf'));
  await expect(page.getByTestId('slide-row')).toHaveCount(4, minutes(2));
  await page.getByRole('button', { name: 'Paste the whole script' }).click();
  await page.getByLabel('Whole script').fill(
    [
      'Slide 1: Welcome to Example. This is a short tour in four slides.',
      'Slide 2: First, capture every lead with forms and landing pages.',
      'Slide 3: Next, follow up automatically.',
      'Slide 4: Finally, see what works, with reports on every lead.',
    ].join('\n'),
  );
  await page.getByRole('button', { name: 'Split into slides' }).click();
  await expect(page.getByLabel('Narration for slide 4')).toHaveValue('Finally, see what works, with reports on every lead.');
  // Edit one box by hand (test 12).
  await page.getByLabel('Narration for slide 3').fill('Next, follow up automatically, even while you sleep.');
  // A cheap stock voice from the account, not Brian.
  await page.locator('select[name=voice]').selectOption({ value: 'EXAVITQu4vr4xnSDxMaL' });
  await page.screenshot({ path: path.join(out, '0-form.png'), fullPage: true });
  await page.getByRole('button', { name: 'Request video' }).click();
  await expect(page.getByRole('heading', { name: /Smoke test: narrated slides/ })).toBeVisible();
  const id = page.url().split('/').pop()!;
  writeFileSync(path.join(out, 'request-id.txt'), id);
  console.log(`request ${id}`);

  // No plan stop: straight to the final review.
  const review = page.getByTestId('review-panel');
  await expect(review.getByRole('heading', { name: 'Review version 1' })).toBeVisible(minutes(40));
  await page.screenshot({ path: path.join(out, '1-review-v1.png'), fullPage: true });
  const v1 = await page.request.get((await review.getByTestId('download').getAttribute('href'))!);
  expect(v1.status()).toBe(200);
  writeFileSync(path.join(out, 'v1.mp4'), await v1.body());

  await review.getByRole('button', { name: 'Request changes' }).click();
  await page.getByTestId('slide-changes').getByLabel('New narration for slide 2').fill(SLIDE_2_V2);
  await page.getByTestId('slide-changes').getByRole('button', { name: 'Send changes (1 slide)' }).click();
  await expect(page.getByTestId('timeline')).toContainText('slide 2 now says');

  await expect(review.getByRole('heading', { name: 'Review version 2' })).toBeVisible(minutes(40));
  await page.screenshot({ path: path.join(out, '2-review-v2.png'), fullPage: true });
  const v2 = await page.request.get((await review.getByTestId('download').getAttribute('href'))!);
  expect(v2.status()).toBe(200);
  writeFileSync(path.join(out, 'v2.mp4'), await v2.body());

  await review.getByRole('button', { name: 'Approve' }).click();
  await expect(page.getByTestId('status-badge')).toHaveText('Approved');
  await expect(page.getByTestId('timeline')).toContainText('Finished', minutes(5));
  await page.screenshot({ path: path.join(out, '3-approved.png'), fullPage: true });
});
