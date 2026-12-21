// Long, fully directed explainers: pasting a production script replaces the length picker with the
// length the narration works out to, and the request page shows the art direction.
import { mkdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { expect, test } from '@playwright/test';

const LEDGERLINE = readFileSync(path.join(import.meta.dirname, '..', 'tests', 'fixtures', 'scripts', 'ledgerline-production-script.txt'), 'utf8');
const shots = path.join(import.meta.dirname, '..', 'test-results', 'screenshots', 'long-explainers');
const run = Date.now().toString(36);

test('a pasted production script sets the length, and the request page shows the art direction', async ({ page }) => {
  mkdirSync(shots, { recursive: true });
  await page.goto('/');
  await expect(page.getByRole('link', { name: 'Dev sign-in' })).toBeVisible();
  await page.goto('/auth/dev-login');
  await page.goto('/new/explainer');
  await expect(page.getByRole('heading', { name: 'New explainer' })).toBeVisible();

  const title = `Ledgerline overview ${run}`;
  await page.locator('input[name=title]').fill(title);
  await page.locator('textarea[name=message]').fill('What Ledgerline is, who it is for, and how it works.');

  // Without a script the picker is there, now with 3 and 5 minutes.
  await expect(page.locator('select[name=length] option')).toHaveText(['15 s', '30 s', '60 s', '90 s', '2 min', '3 min', '5 min']);

  // A "production script" with no VO lines gets an error explaining the format, not a guess.
  await page.locator('textarea[name=script]').fill('1. Cold open\nOn screen: a pile of blocks.');
  await page.getByLabel("It's a full production script").check();
  await expect(page.getByText(/No narration lines found\. .*"VO:"/)).toBeVisible();

  await page.locator('textarea[name=script]').fill(LEDGERLINE);
  await expect(page.getByText(/No narration lines found/)).toHaveCount(0);
  await expect(page.locator('select[name=length]')).toHaveCount(0);
  await expect(page.getByTestId('computed-length')).toHaveText(/About 5:45 from your script/);
  await expect(page.getByTestId('narration-summary')).toHaveText(/825 words in 15 scenes, about 5:45/);

  // "Tighten it up" brings the picker back.
  await page.getByLabel('Tighten it up').check();
  await expect(page.locator('select[name=length]')).toBeVisible();
  await page.getByLabel("It's a full production script").check();
  await expect(page.locator('select[name=length]')).toHaveCount(0);

  await page.locator('select[name=brand]').selectOption('custom');
  await page.locator('select[name=voice]').selectOption({ label: 'George — Warm, Captivating Storyteller' }); // teammates choose a voice
  const art = 'Warm paper and ink, one accent: brand navy (#19405A).\nNewsreader for headlines, IBM Plex Sans for interface text.';
  await page.locator('textarea[name=artDirection]').fill(art);
  await page.screenshot({ path: path.join(shots, 'explainer-form-production-script.png'), fullPage: true });

  await page.getByRole('button', { name: 'Request video' }).click();
  await expect(page.getByRole('heading', { name: title })).toBeVisible();
  await expect(page.getByTestId('art-direction')).toHaveText(art);
  await expect(page.getByText('About 5:45 (from the script)')).toBeVisible();
  await expect(page.getByText("It's a full production script")).toBeVisible();
  await expect(page.getByText('Use my art direction')).toBeVisible();
  // The long script starts folded so the page stays readable, and opens in full.
  const folded = page.locator('details.long-text');
  await expect(folded.locator('summary')).toHaveText(/^Ledgerline overview video: script… \([\d,]+ words, show all\)$/);
  await expect(page.getByText('Somewhere in this shoebox is the receipt')).toBeHidden();
  await page.screenshot({ path: path.join(shots, 'request-page-art-direction.png'), fullPage: true });
  await folded.locator('summary').click();
  await expect(page.getByText(/^VO: Somewhere in this shoebox is the receipt/m).first()).toBeVisible();
});
