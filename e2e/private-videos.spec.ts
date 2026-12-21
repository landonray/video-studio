import path from 'node:path';
import { expect, test, type Page } from '@playwright/test';
import { E2E_MEMBER, E2E_OWNER, FAKE_SERVICES } from '../playwright.config';

// Private videos: an owner's request starts hidden from the team, as if it didn't exist, until the
// owner makes it public. E2E_OWNER is on OWNER_EMAILS; E2E_MEMBER is an ordinary teammate.

const shots = path.join(import.meta.dirname, '..', 'test-results', 'screenshots', 'private-videos');
const title = `Private teaser ${Date.now().toString(36)}`;

async function signInAs(page: Page, email: string) {
  await page.goto(`/auth/dev-login?email=${encodeURIComponent(email)}`);
  await expect(page.getByRole('heading', { name: 'Videos' })).toBeVisible();
}

async function slackPosts(page: Page): Promise<string[]> {
  const res = await page.request.get(`${FAKE_SERVICES}/__posts`);
  return ((await res.json()).posts as { text: string }[]).map((p) => p.text);
}

test('owner creates a private video; the team cannot see it until it is made public', async ({ page }) => {
  // --- Owner asks for an explainer: it starts private.
  await signInAs(page, E2E_OWNER);
  await page.goto('/new/explainer');
  await page.locator('input[name=title]').fill(title);
  await page.locator('textarea[name=message]').fill('A teaser nobody should see yet.');
  await page.locator('textarea[name=script]').fill('Something new is coming.');
  await page.getByLabel('Read it word for word').check();
  // An owner with no saved default starts on Brian once the voice list loads.
  await expect(page.locator('select[name=voice]')).toHaveValue('nPczCjzI2devNBz1zQrb');
  await page.getByRole('button', { name: 'Request video' }).click();
  await expect(page.getByRole('heading', { name: title })).toBeVisible();
  const url = page.url();
  const id = url.split('/').pop()!;
  await expect(page.getByTestId('private-badge')).toBeVisible();
  await expect(page.getByTestId('privacy-switch')).toContainText('Only you can see this request');
  await expect(page.getByRole('button', { name: 'Make public' })).toBeVisible();
  await page.screenshot({ path: path.join(shots, 'request-page-private.png') });
  await page.goto('/');
  await expect(page.getByTestId('video-row').filter({ hasText: title }).getByTestId('private-badge')).toBeVisible();
  await page.screenshot({ path: path.join(shots, 'videos-list-private.png') });

  // The fake job reaches its plan approval, which normally posts to Slack. Nothing is posted.
  await page.goto(url);
  await expect(page.getByTestId('status-badge')).toHaveText('Waiting for approval', { timeout: 30_000 });
  expect((await slackPosts(page)).filter((t) => t.includes(title) || t.includes(id))).toEqual([]);

  // --- A teammate sees nothing at all.
  await signInAs(page, E2E_MEMBER);
  await expect(page.getByTestId('video-row').filter({ hasText: title })).toHaveCount(0);
  expect(JSON.stringify((await (await page.request.get('/api/requests')).json()).items)).not.toContain(id);
  const asMissing = await page.request.get('/api/requests/nosuchreq');
  const hidden = await page.request.get(`/api/requests/${id}`);
  expect(hidden.status()).toBe(404);
  expect(await hidden.json()).toEqual(await asMissing.json());
  await page.goto(url);
  await expect(page.getByText("This request doesn't exist.")).toBeVisible();

  // --- Owner makes it public.
  await signInAs(page, E2E_OWNER);
  await page.goto(url);
  await page.getByRole('button', { name: 'Make public' }).click();
  await expect(page.getByTestId('privacy-switch')).toContainText('Shared with the team.');
  await expect(page.getByTestId('private-badge')).toHaveCount(0);

  // --- Now the teammate sees it, with no switch and no badge; old Slack posts are not replayed.
  await signInAs(page, E2E_MEMBER);
  await expect(page.getByTestId('video-row').filter({ hasText: title })).toBeVisible();
  await page.getByTestId('video-row').filter({ hasText: title }).click();
  await expect(page.getByRole('heading', { name: title })).toBeVisible();
  await expect(page.getByTestId('privacy-switch')).toHaveCount(0);
  await expect(page.getByTestId('private-badge')).toHaveCount(0);
  expect((await slackPosts(page)).filter((t) => t.includes(title) || t.includes(id))).toEqual([]);

  // --- Owner hides it again; the teammate loses it again.
  await signInAs(page, E2E_OWNER);
  await page.goto(url);
  await page.getByRole('button', { name: 'Make private' }).click();
  await expect(page.getByTestId('private-badge')).toBeVisible();
  await signInAs(page, E2E_MEMBER);
  await expect(page.getByTestId('video-row').filter({ hasText: title })).toHaveCount(0);
  expect((await page.request.get(`/api/requests/${id}`)).status()).toBe(404);
});

test("a teammate's own request has no switch, and a forged call to make it private is refused", async ({ page }) => {
  await signInAs(page, E2E_MEMBER);
  const res = await page.request.post('/api/requests/explainer', {
    data: { title: `Team video ${Date.now().toString(36)}`, message: 'Shared by default.', lengthSeconds: 15, aspect: '16:9', brand: 'example', voiceId: 'nPczCjzI2devNBz1zQrb', script: 'Hi.', scriptMode: 'word_for_word', skipStoryboard: false, uploadIds: [] },
  });
  expect(res.status()).toBe(201);
  const { id } = await res.json();
  await page.goto(`/requests/${id}`);
  await expect(page.getByRole('heading', { name: /Team video/ })).toBeVisible();
  await expect(page.getByTestId('privacy-switch')).toHaveCount(0);
  expect(await (await page.request.get(`/api/requests/${id}`)).json()).not.toHaveProperty('private');
  expect((await page.request.post(`/api/requests/${id}/visibility`, { data: { private: true } })).status()).toBe(403);
  // Even the owner can't make a teammate's request private.
  await signInAs(page, E2E_OWNER);
  expect((await page.request.post(`/api/requests/${id}/visibility`, { data: { private: true } })).status()).toBe(409);
  await page.goto(`/requests/${id}`);
  await expect(page.getByRole('heading', { name: /Team video/ })).toBeVisible();
  await expect(page.getByTestId('privacy-switch')).toHaveCount(0);
});
