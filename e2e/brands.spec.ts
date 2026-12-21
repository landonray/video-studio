// Saved brands, end to end in a real browser against the FAKE Mission Control (it plays the brand
// job: writes brand/frame.md + captions.json and four sample stills, like runner/CLAUDE.md "Brands").
import path from 'node:path';
import { expect, test } from '@playwright/test';

const shots = path.join(import.meta.dirname, '..', 'test-results', 'screenshots', 'brands');
const run = Date.now().toString(36);
const WAIT = { timeout: 30_000 };

test('create a brand → see sample frames → request changes → approve → pick it on the explainer form', async ({ page }) => {
  const name = `Webinar Week ${run}`;
  await page.goto('/auth/dev-login');
  await expect(page.getByRole('heading', { name: 'Videos' })).toBeVisible();

  // The Brands page lists the imported originals as official.
  await page.getByRole('link', { name: 'Brands' }).click();
  await expect(page.getByRole('heading', { name: 'Brands', exact: true })).toBeVisible();
  const example = page.getByTestId('brand-card').filter({ hasText: 'Example' }).first();
  await expect(example).toContainText('Official');
  await expect(example).toContainText('Version 1');

  // New brand: a source is required.
  await page.getByRole('link', { name: 'New brand' }).click();
  await page.locator('input[name=name]').fill(name);
  await page.getByRole('button', { name: 'Make this brand' }).click();
  await expect(page.locator('p.error', { hasText: 'Give the studio something to work from' })).toBeVisible();
  await page.locator('input[name=websiteUrl]').fill('https://example.com');
  await page.locator('textarea[name=artDirection]').fill('Purple and playful, rounded type.');
  await page.getByRole('button', { name: 'Make this brand' }).click();

  // The brand job's page: sample frames to approve.
  await expect(page.getByRole('heading', { name: `New brand: ${name}` })).toBeVisible();
  const samples = page.getByTestId('brand-samples');
  await expect(samples.getByRole('heading', { name: 'Review the sample frames (round 1)' })).toBeVisible(WAIT);
  await expect(samples.locator('.sample img')).toHaveCount(4);
  await expect.poll(() => samples.locator('.sample img').first().evaluate((img: HTMLImageElement) => img.naturalWidth), WAIT).toBeGreaterThan(0);
  await page.screenshot({ path: path.join(shots, 'brand-samples.png'), fullPage: true });

  await samples.getByRole('button', { name: 'Request changes' }).click();
  await samples.getByLabel('What should change?').fill('Bigger logo on the cover.');
  await samples.getByRole('button', { name: 'Send changes' }).click();
  await expect(samples.getByRole('heading', { name: 'Review the sample frames (round 2)' })).toBeVisible(WAIT);
  await expect(samples.getByText('Earlier rounds (1)')).toBeVisible();

  await samples.getByRole('button', { name: 'Approve and make it live' }).click();
  await expect(page.getByTestId('timeline')).toContainText('Brand version 1 is live', WAIT);

  // The brand page shows version 1 with its samples.
  await page.getByRole('link', { name: `← ${name}` }).click();
  const current = page.getByTestId('current-version');
  await expect(current.getByRole('heading', { name: 'Version 1 (current)' })).toBeVisible();
  await expect(current.locator('.sample img')).toHaveCount(4);
  await expect(current).toContainText('#1A7CFF highlight');
  await expect(page.getByRole('button', { name: 'Edit brand' })).toBeVisible(); // the creator may edit it
  await page.screenshot({ path: path.join(shots, 'brand-page.png'), fullPage: true });

  // It's on the explainer form now, and the request uses it.
  await page.goto('/new/explainer');
  const select = page.locator('select[name=brand]');
  await expect(select.locator('option', { hasText: name })).toHaveCount(1);
  await select.selectOption({ label: `${name} (team brand)` });
  await page.locator('input[name=title]').fill(`Brand test ${run}`);
  await page.locator('textarea[name=message]').fill('Show the new brand.');
  await page.locator('textarea[name=script]').fill('Hello from the new brand.');
  await page.locator('select[name=voice]').selectOption({ label: 'George — Warm, Captivating Storyteller' }); // teammates choose a voice
  await page.getByLabel('Read it word for word').check();
  await page.getByRole('button', { name: 'Request video' }).click();
  await expect(page.getByRole('heading', { name: `Brand test ${run}` })).toBeVisible();
  await expect(page.locator('dl.brief')).toContainText(`${name} (version 1)`);
});

test("a teammate can't change an official brand", async ({ page }) => {
  await page.goto('/auth/dev-login');
  await page.goto('/brands/example');
  await expect(page.getByRole('heading', { name: /Example/ })).toBeVisible();
  await expect(page.getByText('This is an official brand: only an owner can change it.')).toBeVisible();
  await expect(page.getByRole('button', { name: 'Edit brand' })).toHaveCount(0);
  await expect(page.getByRole('button', { name: 'Retire' })).toHaveCount(0);
});
