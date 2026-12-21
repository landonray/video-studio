// Private brands: Night (seeded below, private) is visible only to owners.
// E2E_OWNER is on OWNER_EMAILS; E2E_MEMBER is an ordinary teammate.
import path from 'node:path';
import { expect, test, type Page } from '@playwright/test';
import pg from 'pg';
import { E2E_MEMBER, E2E_OWNER, E2E_SCHEMA } from '../playwright.config';
import { readProjectEnv } from '../server/env';

const shots = path.join(import.meta.dirname, '..', 'test-results', 'screenshots', 'private-brands');

async function signInAs(page: Page, email: string) {
  await page.goto(`/auth/dev-login?email=${encodeURIComponent(email)}`);
  await expect(page.getByRole('heading', { name: 'Videos' })).toBeVisible();
}

// The shipped seed has only the shared Example brand; add the private "Night" brand for this run's
// schema (the server has already applied the migrations by the time tests start).
test.beforeAll(async () => {
  const client = new pg.Client({ connectionString: readProjectEnv().DATABASE_URL });
  await client.connect();
  try {
    await client.query(`SET search_path TO "${E2E_SCHEMA}"`);
    await client.query(`INSERT INTO brands (slug, name, official, private) VALUES ('night', 'Night', true, true) ON CONFLICT (slug) DO NOTHING`);
    await client.query(
      `INSERT INTO brand_versions (brand_id, version, frame_md, captions, source_notes)
       SELECT id, 1, '# Night look', NULL, 'e2e fixture brand' FROM brands WHERE slug = 'night' ON CONFLICT DO NOTHING`,
    );
  } finally {
    await client.end();
  }
});

const brandOptions = (page: Page) => page.locator('select[name=brand] option').allTextContents();

test('Night is private: the owner sees and switches it, a teammate finds nothing', async ({ page }) => {
  // --- Owner: listed with a Private badge, on the form's dropdown, and the switch on its page.
  await signInAs(page, E2E_OWNER);
  await page.goto('/brands');
  const card = page.getByTestId('brand-card').filter({ hasText: 'Night' });
  await expect(card.getByTestId('private-badge')).toBeVisible();
  await page.screenshot({ path: path.join(shots, 'brands-list-owner.png') });
  await page.goto('/new/explainer');
  await expect.poll(() => brandOptions(page)).toContain('Night (private)');
  await page.goto('/brands/night');
  await expect(page.getByTestId('brand-privacy-switch')).toContainText('Only you can see or use this brand');
  await page.screenshot({ path: path.join(shots, 'brand-page-private.png') });

  // --- Teammate: not on the Brands page, not on the form, and its page looks like a missing brand.
  await signInAs(page, E2E_MEMBER);
  await page.goto('/brands');
  await expect(page.getByTestId('brand-card').filter({ hasText: 'Example' }).first()).toBeVisible();
  await expect(page.getByTestId('brand-card').filter({ hasText: 'Night' })).toHaveCount(0);
  await page.goto('/new/explainer');
  await expect.poll(() => brandOptions(page)).toContain('Example');
  expect((await brandOptions(page)).join('|')).not.toContain('Night');
  await page.goto('/brands/night');
  await expect(page.getByText("This brand doesn't exist.")).toBeVisible();
  const hidden = await page.request.get('/api/brands/night');
  const missing = await page.request.get('/api/brands/nosuchbrand');
  expect(hidden.status()).toBe(404);
  expect(await hidden.json()).toEqual(await missing.json());
  // A teammate never gets the switch on a shared brand.
  await page.goto('/brands/example');
  await expect(page.getByRole('heading', { name: /Example/ })).toBeVisible();
  await expect(page.getByTestId('brand-privacy-switch')).toHaveCount(0);

  // --- Owner makes it public: the teammate sees it. Then private again (leaves the seed as it was).
  await signInAs(page, E2E_OWNER);
  await page.goto('/brands/night');
  await page.getByRole('button', { name: 'Make public' }).click();
  await expect(page.getByTestId('brand-privacy-switch')).toContainText('Shared with the team');
  await expect(page.getByTestId('private-badge')).toHaveCount(0);
  await signInAs(page, E2E_MEMBER);
  await page.goto('/brands/night');
  await expect(page.getByRole('heading', { name: /Night/ })).toBeVisible();
  await signInAs(page, E2E_OWNER);
  await page.goto('/brands/night');
  await page.getByRole('button', { name: 'Make private' }).click();
  await expect(page.getByTestId('brand-privacy-switch')).toContainText('Only you can see or use this brand');
  await signInAs(page, E2E_MEMBER);
  expect((await page.request.get('/api/brands/night')).status()).toBe(404);
});
