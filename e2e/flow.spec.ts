import path from 'node:path';
import { expect, test, type Page } from '@playwright/test';

const fixtures = path.join(import.meta.dirname, 'fixtures');
const shots = path.join(import.meta.dirname, '..', 'test-results', 'screenshots', 'phase1');
const run = Date.now().toString(36);

async function signIn(page: Page, email?: string) {
  await page.goto('/');
  await expect(page.getByRole('link', { name: 'Dev sign-in' })).toBeVisible();
  await page.goto(email ? `/auth/dev-login?email=${encodeURIComponent(email)}` : '/auth/dev-login');
}

test('teammate creates an explainer and a shorts request, sees both, opens them', async ({ page }) => {
  await signIn(page);
  await expect(page.getByRole('heading', { name: 'Videos' })).toBeVisible();

  // --- Explainer with two images
  const explainerTitle = `Nova launch explainer ${run}`;
  // The sidebar's "New video" button opens a chooser of the three kinds.
  await page.getByRole('button', { name: 'New video' }).click();
  await page.getByRole('dialog').getByRole('link', { name: 'New explainer' }).click();
  await expect(page.getByRole('heading', { name: 'New explainer' })).toBeVisible();

  // Required-field errors show before anything is sent.
  await page.getByRole('button', { name: 'Request video' }).click();
  await expect(page.getByText('Give the video a title.')).toBeVisible();
  await expect(page.getByText('Give a URL to capture, a script, or both.')).toBeVisible();
  // A teammate with no default voice starts on "Choose a voice…", never on Alex's.
  const voice = page.locator('select[name=voice]');
  await expect(voice.locator('option:checked')).toHaveText('Choose a voice…');
  await expect(page.getByText('Pick a voice.')).toBeVisible();

  await page.locator('input[name=title]').fill(explainerTitle);
  await expect(page.getByText('Give the video a title.')).toHaveCount(0); // errors clear as fields are fixed
  await page.locator('textarea[name=message]').fill('Show how Nova answers customer questions in seconds.');
  await page.locator('input[name=audience]').fill('Small-business owners on Example');
  await page.locator('select[name=length]').selectOption('30');
  await page.locator('select[name=aspect]').selectOption('9:16');
  await expect(page.locator('select[name=brand]')).toHaveValue('example');
  // They choose one and save it as their default; the next form starts on it.
  await voice.selectOption({ label: 'George — Warm, Captivating Storyteller' });
  await expect(page.getByText('Pick a voice.')).toHaveCount(0);
  await page.getByTestId('voice-make-default').click();
  await expect(page.getByText('Saved as your default voice.')).toBeVisible();
  await page.locator('input[name=captureUrl]').fill('https://example.com/nova');
  await page.locator('textarea[name=script]').fill('Meet Nova. Your customers ask, Nova answers.');
  await page.getByLabel('Read it word for word').check();

  // A non-image is refused in the browser before uploading.
  await page.getByTestId('file-input-explainer_asset').setInputFiles(path.join(fixtures, 'sample-webinar.mp4'));
  await expect(page.getByText(/isn't allowed here/)).toBeVisible();

  await page
    .getByTestId('file-input-explainer_asset')
    .setInputFiles([path.join(fixtures, 'screenshot-1.png'), path.join(fixtures, 'screenshot-2.png')]);
  await expect(page.locator('[data-testid=upload-item][data-state=done]')).toHaveCount(2);
  await page.screenshot({ path: path.join(shots, 'explainer-form.png'), fullPage: true });

  await page.getByRole('button', { name: 'Request video' }).click();
  await expect(page.getByRole('heading', { name: explainerTitle })).toBeVisible();
  const explainerUrl = page.url();
  // Jobs start right away when a slot is free (Phase 2), so it may already have left the queue.
  await expect(page.getByTestId('status-badge')).toHaveText(/Queued \(\d+(st|nd|rd|th) in line\)|Planning|Waiting for approval/);
  await expect(page.getByTestId('asset-thumb')).toHaveCount(2);
  // The thumbnails really load (served only to signed-in users). They are lazy-loaded, so whether
  // the browser fetches them depends on how far below the screen they start, which changes as the
  // job's panels appear; bring each into view first, as a person would. If one ever fails to load,
  // the message carries the server's answers for it (the one-off failure on 2026-10-21 left none).
  const assetAnswers: string[] = [];
  page.on('response', (r) => r.url().includes('/api/files/assets/') && assetAnswers.push(`${r.status()} ${r.url().split('/api/')[1]}`));
  for (const img of await page.getByTestId('asset-thumb').locator('img').all()) {
    await img.scrollIntoViewIfNeeded();
    try {
      await expect.poll(() => img.evaluate((el: HTMLImageElement) => el.naturalWidth)).toBe(640);
    } catch (err) {
      throw new Error(`An asset thumbnail did not load. Server answers: ${JSON.stringify(assetAnswers)}\n${(err as Error).message}`);
    }
  }
  await expect(page.getByText('Meet Nova. Your customers ask, Nova answers.')).toBeVisible();
  await expect(page.getByText('Read it word for word')).toBeVisible();
  await expect(page.getByTestId('timeline')).toContainText("asked for this video. It's in the queue.");
  await page.screenshot({ path: path.join(shots, 'request-page-explainer.png'), fullPage: true });
  await expect(page.locator('dl.brief')).toContainText('George - Warm, Captivating Storyteller');

  // The next form starts on their saved default voice; then it's cleared so other tests start fresh.
  await page.goto('/new/explainer');
  await expect(page.locator('select[name=voice] option:checked')).toHaveText('George — Warm, Captivating Storyteller');
  await expect(page.getByText('Your default voice.')).toBeVisible();
  expect((await page.request.put('/api/voices/default', { data: { voiceId: null } })).ok()).toBe(true);

  // --- Shorts with a small video
  const shortsTitle = `Pricing webinar shorts ${run}`;
  await page.goto('/new/shorts');
  await expect(page.getByRole('heading', { name: 'New shorts' })).toBeVisible();
  await page.locator('input[name=title]').fill(shortsTitle);
  await page.locator('textarea[name=guidance]').fill('Focus on the pricing Q&A. Skip the intro.');
  await page.getByTestId('file-input-shorts_source').setInputFiles(path.join(fixtures, 'sample-webinar.mp4'));
  await expect(page.locator('[data-testid=upload-item][data-state=done]')).toHaveCount(1);
  await page.screenshot({ path: path.join(shots, 'shorts-form.png'), fullPage: true });
  await page.getByRole('button', { name: 'Request shorts' }).click();

  await expect(page.getByRole('heading', { name: shortsTitle })).toBeVisible();
  const video = page.getByTestId('source-video');
  await expect(video).toBeVisible();
  await expect.poll(() => video.evaluate((el: HTMLVideoElement) => el.readyState), { timeout: 15_000 }).toBeGreaterThan(0);
  expect(await video.evaluate((el: HTMLVideoElement) => Math.round(el.duration))).toBe(3);
  await expect(page.getByText('Focus on the pricing Q&A. Skip the intro.')).toBeVisible();
  await page.screenshot({ path: path.join(shots, 'request-page-shorts.png'), fullPage: true });

  // --- Both in the list; filters work
  await page.getByRole('link', { name: '← Videos' }).click();
  const rows = page.getByTestId('video-row');
  await expect(rows.filter({ hasText: explainerTitle })).toBeVisible();
  await expect(rows.filter({ hasText: shortsTitle })).toBeVisible();
  // Requests needing a person are pinned on top; otherwise newest first. Jobs start right away
  // (Phase 2), so the explainer may already be waiting for plan approval by now.
  const { items } = await (await page.request.get('/api/requests')).json();
  const order = (t: string) => items.findIndex((i: { title: string }) => i.title === t);
  const needs = (t: string) => items[order(t)].needsAction as boolean;
  if (needs(explainerTitle) === needs(shortsTitle)) expect(order(shortsTitle)).toBeLessThan(order(explainerTitle));
  else expect(order(needs(explainerTitle) ? explainerTitle : shortsTitle)).toBeLessThan(order(needs(explainerTitle) ? shortsTitle : explainerTitle));
  await page.getByRole('button', { name: 'Mine' }).click();
  await expect(rows.filter({ hasText: shortsTitle })).toBeVisible();
  await page.getByRole('button', { name: 'Everyone' }).click();
  await page.screenshot({ path: path.join(shots, 'videos-list.png'), fullPage: true });
  // "Needs action" shows only requests waiting on a person.
  await page.getByLabel('Needs action').check();
  await expect
    .poll(async () => {
      const badges = await rows.getByTestId('status-badge').allTextContents();
      return badges.length > 0 && badges.every((b) => /Waiting for approval|Ready for review|Needs attention/.test(b));
    })
    .toBe(true);
  await page.getByLabel('Needs action').uncheck();

  // --- Open a request from the list
  await rows.filter({ hasText: explainerTitle }).click();
  await expect(page).toHaveURL(explainerUrl);
});

test('signed out, the API and files get 401 and no data', async ({ page, request }) => {
  // Find a real file URL as a signed-in user first.
  await signIn(page);
  const list = await page.request.get('/api/requests');
  expect(list.status()).toBe(200);
  const withThumb = (await list.json()).items.find((i: { thumbnailUrl: string | null }) => i.thumbnailUrl);
  expect(withThumb).toBeTruthy();
  const fileUrl: string = withThumb.thumbnailUrl;
  expect((await page.request.get(fileUrl)).status()).toBe(200);
  await page.getByRole('button', { name: 'Sign out' }).click();
  await expect(page.getByRole('heading', { name: 'Video Studio' })).toBeVisible();

  for (const url of ['/api/requests', `/api/requests/${withThumb.id}`, fileUrl]) {
    expect((await page.request.get(url)).status(), url).toBe(401);
    expect((await request.get(url)).status(), url).toBe(401);
  }
  expect((await page.request.post('/api/requests/shorts', { data: { title: 'x' } })).status()).toBe(401);
  expect(
    (await page.request.post('/api/uploads', { headers: { 'Tus-Resumable': '1.0.0', 'Upload-Length': '10' } })).status(),
  ).toBe(401);
});

test('Help: the teammate guide opens from the header and an unknown page goes back to Videos', async ({ page }) => {
  await signIn(page);
  await page.getByRole('link', { name: 'Help' }).click();
  await expect(page).toHaveURL(/\/help$/);
  await expect(page.getByRole('heading', { name: 'Video Studio: how it works' })).toBeVisible();
  for (const h of ['Signing in', 'The three kinds of video', 'Approving and requesting changes', 'Finished videos', '"Needs attention"']) {
    await expect(page.getByRole('heading', { name: h })).toBeVisible();
  }
  // The timings table is rendered as a table, not as raw text.
  await expect(page.getByRole('cell', { name: 'Narrated slides (4 slides)' })).toBeVisible();
  await expect(page.getByText("Open your team's Video Studio address.")).toBeVisible();
  await page.screenshot({ path: path.join(import.meta.dirname, '..', 'test-results', 'screenshots', 'phase4', 'help-page.png'), fullPage: true });
  await page.goto('/help-nonexistent');
  await expect(page.getByRole('heading', { name: 'Videos' })).toBeVisible();
});
