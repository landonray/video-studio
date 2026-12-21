// Phase 3 in a real browser, against the FAKE Mission Control (MC_FAKE=1) and the local
// ElevenLabs / Slack stand-ins (e2e/fake-services.mjs): no credits spent, nothing posted.
// Covers the narrated-slides form and flow (spec test 12), the voice picker (test 9's UI half),
// comments, the gallery, the alert banner and the Slack posts (test 8).
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { expect, test, type Page } from '@playwright/test';
import { E2E_DATA_DIR, FAKE_SERVICES } from '../playwright.config';

const fixtures = path.join(import.meta.dirname, 'fixtures');
const shots = path.join(import.meta.dirname, '..', 'test-results', 'screenshots', 'phase3');
const run = Date.now().toString(36);
const WAIT = { timeout: 30_000 };
const title = `Example in four slides ${run}`;
// A usage figure unique to this run, so its alert can be told apart from earlier runs' (the e2e schema persists).
const used = 255_000 + (Date.now() % 997);
const usedText = used.toLocaleString('en-US');

async function signIn(page: Page) {
  await page.goto('/auth/dev-login');
  await expect(page.getByRole('heading', { name: 'Videos' })).toBeVisible();
}

const posts = async (page: Page): Promise<string[]> => (await (await page.request.get(`${FAKE_SERVICES}/__posts`)).json()).posts.map((p: { text: string }) => p.text);

test.describe.configure({ mode: 'serial' });

test('narrated slides: PDF → thumbnails and boxes → paste the script → v1 → change slide 2 → v2 → approve', async ({ page }) => {
  // A fresh billing period at 85% usage, so this run's job checkpoint raises its own alert.
  await page.request.post(`${FAKE_SERVICES}/__usage`, {
    data: { character_count: used, character_limit: 300_000, next_character_count_reset_unix: Math.floor(Date.now() / 1000) + 86_400 * 20 },
  });
  await signIn(page);
  // The sidebar's "New video" button opens a chooser of the three kinds.
  await page.getByRole('button', { name: 'New video' }).click();
  await page.getByRole('dialog').getByRole('link', { name: 'New narrated slides' }).click();
  await expect(page.getByRole('heading', { name: 'New narrated slides' })).toBeVisible();

  // The voice dropdown lists the account's voices (stubbed), Brian first. This teammate
  // isn't an owner, so it isn't preselected for them (flow.spec.ts covers defaults).
  const voice = page.locator('select[name=voice]');
  await expect(voice.locator('option:not([value=""])')).toHaveText(['Brian', 'George — Warm, Captivating Storyteller', 'Sarah — Mature, Reassuring, Confident']);
  await voice.selectOption({ label: 'Sarah — Mature, Reassuring, Confident' });
  await expect(page.getByTestId('voice-sample')).toBeEnabled();

  // Nothing to send yet.
  await page.getByRole('button', { name: 'Request video' }).click();
  await expect(page.getByText('Give the video a title.')).toBeVisible();
  await expect(page.getByText('Upload the deck.')).toBeVisible();

  await page.locator('input[name=title]').fill(title);
  await page.getByTestId('file-input-slides_deck').setInputFiles(path.join(fixtures, 'test-deck.pdf'));
  // The server reads the deck: one thumbnail and one empty box per page (a PDF has no notes).
  const rows = page.getByTestId('slide-row');
  await expect(rows).toHaveCount(4, WAIT);
  for (const img of await page.getByTestId('slide-thumb').all()) {
    await img.scrollIntoViewIfNeeded();
    await expect.poll(() => img.evaluate((el: HTMLImageElement) => el.naturalWidth)).toBe(1920);
  }
  for (let n = 1; n <= 4; n++) await expect(page.getByLabel(`Narration for slide ${n}`)).toHaveValue('');

  // "Paste the whole script" splits on Slide N: markers and fills the four boxes…
  await page.getByRole('button', { name: 'Paste the whole script' }).click();
  await page.getByLabel('Whole script').fill(
    'Slide 1: Welcome to Example. This is a short tour in four slides.\nSlide 2: First, capture every lead with forms.\nSlide 3: Next, follow up automatically.\nSlide 4: Finally, see what works.',
  );
  await page.getByRole('button', { name: 'Split into slides' }).click();
  await expect(page.getByLabel('Narration for slide 2')).toHaveValue('First, capture every lead with forms.');
  await expect(page.getByLabel('Narration for slide 4')).toHaveValue('Finally, see what works.');
  // …and one box is edited by hand.
  await page.getByLabel('Narration for slide 3').fill('Next, follow up automatically, while you sleep.');
  await voice.selectOption({ label: 'Sarah — Mature, Reassuring, Confident' });
  await expect(page.getByLabel(/Keep my slides exactly/)).toBeChecked();
  await expect(page.locator('select[name=aspect]')).toHaveValue('16:9');
  await expect(page.locator('input[name=captions]')).not.toBeChecked();
  await expect(page.locator('input[name=music]')).toBeChecked();
  await page.screenshot({ path: path.join(shots, 'narrated-slides-form.png'), fullPage: true });

  await page.getByRole('button', { name: 'Request video' }).click();
  await expect(page.getByRole('heading', { name: title })).toBeVisible();
  const id = page.url().split('/').pop()!;
  await expect(page.getByText('Narrated slides · asked by')).toBeVisible();
  await expect(page.getByTestId('talk-track-view')).toContainText('Next, follow up automatically, while you sleep.');

  // The job got the slides, the talk track and a BRIEF.md naming the chosen voice.
  const jobDir = path.join(E2E_DATA_DIR, 'jobs', id);
  await expect.poll(() => { try { return readFileSync(path.join(jobDir, 'BRIEF.md'), 'utf8'); } catch { return ''; } }, WAIT).toContain('voice_id: EXAVITQu4vr4xnSDxMaL');
  const brief = readFileSync(path.join(jobDir, 'BRIEF.md'), 'utf8');
  expect(brief).toContain('voice: "ElevenLabs Sarah - Mature, Reassuring, Confident (EXAVITQu4vr4xnSDxMaL), model eleven_v4"');
  expect(JSON.parse(readFileSync(path.join(jobDir, 'talk-track.json'), 'utf8')).slides.map((s: { text: string }) => s.text)).toEqual([
    'Welcome to Example. This is a short tour in four slides.',
    'First, capture every lead with forms.',
    'Next, follow up automatically, while you sleep.',
    'Finally, see what works.',
  ]);

  // No plan stop: straight to the final review.
  const review = page.getByTestId('review-panel');
  await expect(review.getByRole('heading', { name: 'Review version 1' })).toBeVisible(WAIT);
  await expect(page.getByTestId('plan-panel')).toHaveCount(0);

  // Change slide 2's narration only.
  await review.getByRole('button', { name: 'Request changes' }).click();
  const changes = page.getByTestId('slide-changes');
  await expect(changes.getByLabel('New narration for slide 2')).toHaveValue('First, capture every lead with forms.');
  await changes.getByLabel('New narration for slide 2').fill('First, capture every single lead with forms and landing pages.');
  await expect(changes.getByRole('button', { name: 'Send changes (1 slide)' })).toBeVisible();
  await page.screenshot({ path: path.join(shots, 'narrated-slides-change-slide-2.png'), fullPage: true });
  await changes.getByRole('button', { name: 'Send changes (1 slide)' }).click();
  await expect(page.getByTestId('timeline')).toContainText('slide 2 now says “First, capture every single lead with forms and landing pages.”');

  await expect(review.getByRole('heading', { name: 'Review version 2' })).toBeVisible(WAIT);
  await expect(review.getByTestId('older-version')).toContainText('Version 1');
  await expect(page.getByTestId('talk-track-view')).toContainText('First, capture every single lead with forms and landing pages.');
  expect(JSON.parse(readFileSync(path.join(jobDir, 'talk-track.json'), 'utf8')).slides[1].text).toBe('First, capture every single lead with forms and landing pages.');

  await review.getByRole('button', { name: 'Approve' }).click();
  await expect(page.getByTestId('status-badge')).toHaveText('Approved');

  // Slack heard about it, naming the requester and linking the request.
  await expect.poll(async () => (await posts(page)).filter((p) => p.includes(`/requests/${id}|`)), WAIT).toEqual(
    expect.arrayContaining([
      expect.stringMatching(/\(requested by e2e-member\): version 1 is ready for review\.$/),
      expect.stringMatching(/\(requested by e2e-member\): version 2 is ready for review\.$/),
      expect.stringMatching(/\(requested by e2e-member\): approved by e2e-member \(version 2\)\.$/),
    ]),
  );
});

test('a PowerPoint with speaker notes pre-fills the narration boxes', async ({ page }) => {
  await signIn(page);
  await page.goto('/new/narrated-slides');
  await page.getByTestId('file-input-slides_deck').setInputFiles(path.join(fixtures, 'test-deck.pptx'));
  await expect(page.getByTestId('slide-row')).toHaveCount(4, { timeout: 60_000 });
  await expect(page.getByTestId('talk-track')).toContainText('Filled in from your speaker notes');
  await expect(page.getByLabel('Narration for slide 1')).toHaveValue('Welcome to Example. This is a short tour in four slides.');
  await expect(page.getByLabel('Narration for slide 4')).toHaveValue('Finally, see what works, with reports that tie every sale back to its source.');
});

test('a file that is not a deck is refused before it uploads', async ({ page }) => {
  await signIn(page);
  await page.goto('/new/narrated-slides');
  await page.getByTestId('file-input-slides_deck').setInputFiles(path.join(fixtures, 'screenshot-1.png'));
  await expect(page.getByText(/isn't allowed here/)).toBeVisible();
  await expect(page.getByTestId('slide-row')).toHaveCount(0);
});

test('comments: anyone on the team can comment; comments stay on the request', async ({ page }) => {
  await signIn(page);
  const { items } = await (await page.request.get('/api/requests')).json();
  const r = items.find((i: { title: string }) => i.title === title);
  await page.goto(`/requests/${r.id}`);
  const comments = page.getByTestId('comments');
  await expect(comments.getByRole('button', { name: 'Post comment' })).toBeDisabled();
  await comments.getByLabel('Add a comment').fill('Love the new slide 2 line. Can we use this on the pricing page?');
  await comments.getByRole('button', { name: 'Post comment' }).click();
  await expect(comments.getByTestId('comment')).toContainText('Love the new slide 2 line.');
  await page.reload();
  await expect(page.getByTestId('comments').getByTestId('comment').last()).toContainText('e2e-member');
  // Comments are their own thread, not part of the activity feed.
  await expect(page.getByTestId('timeline')).not.toContainText('Love the new slide 2 line.');
  expect((await page.request.post(`/api/requests/${r.id}/comments`, { data: { text: '  ' } })).status()).toBe(400);
});

test('gallery: approved videos with player and download, searchable by title and requester', async ({ page }) => {
  await signIn(page);
  await page.getByRole('link', { name: 'Gallery' }).click();
  await expect(page.getByRole('heading', { name: 'Gallery' })).toBeVisible();
  const items = page.getByTestId('gallery-item');
  await page.getByLabel('Search by title or requester').fill(run);
  await expect(items).toHaveCount(1);
  await expect(items.first()).toContainText(title);
  await expect(items.first()).toContainText('Narrated slides · e2e-member');
  const download = await page.request.get((await items.first().getByRole('link', { name: 'Download' }).getAttribute('href'))!);
  expect(download.status()).toBe(200);
  expect(download.headers()['content-type']).toBe('video/mp4');
  await page.getByLabel('Search by title or requester').fill('e2e-member');
  await expect(items.filter({ hasText: title })).toHaveCount(1);
  await page.screenshot({ path: path.join(shots, 'gallery.png'), fullPage: true });
  await page.getByLabel('Search by title or requester').fill(`no such video ${run}`);
  await expect(page.getByText(`Nothing approved matches “no such video ${run}”.`)).toBeVisible();
});

test('alerts: usage over 80% shows on the banner and in Slack; closing it removes it', async ({ page }) => {
  await signIn(page);
  const banner = page.getByTestId('alert-banner');
  await expect(banner).toBeVisible(WAIT);
  const alert = banner.getByTestId('alert').filter({ hasText: `80% of this month's plan is used (${usedText} of 300,000 credits` });
  await expect(alert).toHaveCount(1);
  await page.screenshot({ path: path.join(shots, 'alert-banner.png') });
  expect((await posts(page)).filter((p) => p.includes('80% of this month') && p.includes(usedText))).toHaveLength(1);
  await alert.getByRole('button', { name: 'Close this alert' }).click();
  await page.reload();
  await expect(page.getByRole('heading', { name: 'Videos' })).toBeVisible();
  await expect(page.getByTestId('alert').filter({ hasText: `${usedText} of 300,000` })).toHaveCount(0);
});
