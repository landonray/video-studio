// Slide thumbnails retry a failed load (2026-10-22: three of nineteen stayed broken on the live site).
import path from 'node:path';
import { expect, test } from '@playwright/test';

const fixtures = path.join(import.meta.dirname, 'fixtures');

test('a slide thumbnail whose first load fails retries and shows', async ({ page }) => {
  const failedOnce = new Set<string>();
  await page.route(/\/api\/decks\/[^/]+\/slides\/[123]$/, (route) => {
    const n = route.request().url().split('/').pop()!;
    if (failedOnce.has(n)) return route.continue();
    failedOnce.add(n);
    return route.abort('connectionreset');
  });
  await page.goto('/auth/dev-login');
  await page.getByRole('button', { name: 'New video' }).click();
  await page.getByRole('dialog').getByRole('link', { name: 'New narrated slides' }).click();
  await page.getByTestId('file-input-slides_deck').setInputFiles(path.join(fixtures, 'test-deck.pdf'));
  await expect(page.getByTestId('slide-row')).toHaveCount(4, { timeout: 60_000 });
  await expect
    .poll(
      () =>
        page.locator('[data-testid=slide-thumb]').evaluateAll((imgs) =>
          imgs.every((i) => (i as HTMLImageElement).complete && (i as HTMLImageElement).naturalWidth > 0),
        ),
      { timeout: 15_000 },
    )
    .toBe(true);
  expect([...failedOnce].sort()).toEqual(['1', '2', '3']);
});
