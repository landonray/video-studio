// Opt-in (SCREENSHOTS=1): screenshots of every page at desktop and phone width, for design
// review. Runs against the same fake setup as the other e2e tests (FAKE Mission Control, local
// ElevenLabs stand-in). Writes PNGs to docs/design/redesign-2026-10/.
//   SCREENSHOTS=1 npx playwright test e2e/screenshots.spec.ts
import path from 'node:path';
import { expect, test, type Page } from '@playwright/test';

const fixtures = path.join(import.meta.dirname, 'fixtures');
const out = path.join(import.meta.dirname, '..', 'test-results', 'design', 'redesign-2026-10');
const run = Date.now().toString(36);
const WAIT = { timeout: 30_000 };
const SIZES = [
  { name: 'desktop', width: 1440, height: 900 },
  { name: 'phone', width: 390, height: 844 },
];

test.setTimeout(240_000);

async function shoot(page: Page, name: string, fullPage = true) {
  await page.waitForLoadState('networkidle').catch(() => undefined);
  await page.waitForTimeout(400); // let fonts, images and the dialog animation settle
  await page.screenshot({ path: path.join(out, `${name}.png`), fullPage, animations: 'disabled' });
}

async function newExplainer(page: Page, title: string, skipStoryboard = false) {
  await page.goto('/new/explainer');
  await page.locator('input[name=title]').fill(title);
  await page.locator('textarea[name=message]').fill('Show how lead alerts text you the moment a new lead arrives.');
  await page.locator('textarea[name=script]').fill('Now Claude can turn any form on your site into an Example form.');
  await page.getByLabel('Read it word for word').check();
  await page.locator('select[name=voice]').selectOption({ label: 'George — Warm, Captivating Storyteller' }); // teammates choose a voice
  if (skipStoryboard) await page.getByLabel(/Skip the storyboard/).check();
  await page.getByRole('button', { name: 'Request video' }).click();
  await expect(page.getByRole('heading', { name: title })).toBeVisible();
  return page.url();
}

test('screenshots of every page, desktop and phone', async ({ page }) => {
  await page.goto('/auth/dev-login');
  await expect(page.getByRole('heading', { name: 'Videos' })).toBeVisible();

  // Requests in the states worth looking at.
  const planUrl = await newExplainer(page, `Nova launch explainer ${run}`);
  await expect(page.getByTestId('plan-panel')).toBeVisible(WAIT);
  const reviewUrl = await newExplainer(page, `Lead alerts teaser ${run}`);
  await page.getByTestId('plan-panel').getByRole('button', { name: 'Approve plan' }).click();
  await expect(page.getByTestId('review-panel').getByRole('heading', { name: 'Review version 1' })).toBeVisible(WAIT);
  await page.goto('/new/shorts');
  await page.locator('input[name=title]').fill(`Pricing webinar shorts ${run}`);
  await page.getByTestId('file-input-shorts_source').setInputFiles(path.join(fixtures, 'sample-webinar.mp4'));
  await expect(page.locator('[data-testid=upload-item][data-state=done]')).toHaveCount(1);
  await page.getByRole('button', { name: 'Request shorts' }).click();
  await expect(page.getByTestId('clip-panel')).toBeVisible(WAIT);
  const clipsUrl = page.url();

  for (const size of SIZES) {
    await page.setViewportSize({ width: size.width, height: size.height });
    const n = (s: string) => `${s}-${size.name}`;

    await page.goto('/');
    await expect(page.getByTestId('video-row').first()).toBeVisible();
    await shoot(page, n('videos'), false);

    await page.route('**/api/requests?*', (r) => r.fulfill({ json: { items: [] } }));
    await page.goto('/');
    await expect(page.getByRole('heading', { name: 'Start your first video' })).toBeVisible();
    await shoot(page, n('videos-empty'));
    await page.unroute('**/api/requests?*');

    await page.goto('/');
    await page.getByRole('button', { name: 'New video' }).click();
    await expect(page.getByRole('dialog')).toBeVisible();
    await shoot(page, n('new-video-chooser'), false);
    await page.keyboard.press('Escape');

    await page.goto('/new/explainer');
    await page.locator('input[name=title]').fill('Nova launch explainer');
    await page.getByTestId('file-input-explainer_asset').setInputFiles([path.join(fixtures, 'screenshot-1.png'), path.join(fixtures, 'screenshot-2.png')]);
    await expect(page.locator('[data-testid=upload-item][data-state=done]')).toHaveCount(2);
    await shoot(page, n('form-explainer'));

    await page.goto('/new/shorts');
    await shoot(page, n('form-shorts'));

    await page.goto('/new/narrated-slides');
    await page.locator('input[name=title]').fill('Example in four slides');
    await page.getByTestId('file-input-slides_deck').setInputFiles(path.join(fixtures, 'test-deck.pdf'));
    await expect(page.getByTestId('slide-row')).toHaveCount(4, { timeout: 60_000 });
    await page.getByLabel('Narration for slide 1').fill('Welcome to Example. This is a short tour in four slides.');
    await page.getByLabel('Narration for slide 2').fill('First, capture every lead with forms.');
    await shoot(page, n('form-narrated-slides'));

    await page.goto(planUrl);
    await expect(page.getByTestId('plan-panel')).toBeVisible(WAIT);
    await shoot(page, n('request-plan-approval'));

    await page.goto(clipsUrl);
    await expect(page.getByTestId('clip-panel')).toBeVisible(WAIT);
    await shoot(page, n('request-clip-approval'));

    await page.goto(reviewUrl);
    await expect(page.getByTestId('review-panel')).toBeVisible(WAIT);
    await shoot(page, n('request-review'));

    await page.goto('/gallery');
    await expect(page.getByRole('heading', { name: 'Gallery' })).toBeVisible();
    await page.waitForTimeout(600); // the search waits for typing to pause
    await shoot(page, n('gallery'), false);

    await page.goto('/help');
    await shoot(page, n('help'));
  }
});
