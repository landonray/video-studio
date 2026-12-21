// Editing an approved video, end to end in a real browser against the FAKE Mission Control:
// approve v1 → "Request changes" → the edit is shown in progress while v1 stays downloadable → v2 arrives
// for review → approve it. Plus the refusal shown inline.
import { expect, test, type Page } from '@playwright/test';

const run = Date.now().toString(36);
const WAIT = { timeout: 30_000 };

async function signIn(page: Page) {
  await page.goto('/auth/dev-login');
  await expect(page.getByRole('heading', { name: 'Videos' })).toBeVisible();
}

/** An explainer with no plan stop, approved at version 1 and closed (scratch cleared). */
async function approvedExplainer(page: Page, title: string) {
  await page.goto('/new/explainer');
  await page.locator('input[name=title]').fill(title);
  await page.locator('textarea[name=message]').fill('Show how lead alerts text you the moment a new lead arrives.');
  await page.locator('textarea[name=script]').fill('Now Claude can turn any form on your site into an Example form.');
  await page.getByLabel('Read it word for word').check();
  await page.locator('select[name=voice]').selectOption({ label: 'George — Warm, Captivating Storyteller' });
  await page.getByLabel(/Skip the storyboard/).check();
  await page.getByRole('button', { name: 'Request video' }).click();
  await expect(page.getByRole('heading', { name: title })).toBeVisible();
  const review = page.getByTestId('review-panel');
  await expect(review.getByRole('heading', { name: 'Review version 1' })).toBeVisible(WAIT);
  await review.getByRole('button', { name: 'Approve' }).click();
  await expect(page.getByTestId('status-badge')).toHaveText('Approved');
  await expect(page.getByTestId('timeline')).toContainText('Cleared the working files', WAIT);
  return review;
}

test('approved video → Request changes → edit in progress (v1 still downloadable) → v2 → approve', async ({ page }) => {
  await signIn(page);
  const title = `Edit me ${run}`;
  const review = await approvedExplainer(page, title);

  await review.getByRole('button', { name: 'Request changes' }).click();
  await expect(review.getByText('This makes a new version; version 1 stays approved until you approve the new one.')).toBeVisible();
  await review.getByRole('button', { name: 'Send changes' }).click();
  await expect(review.getByText('Say what should change.')).toBeVisible();
  await review.getByLabel('What should change?').fill('Make the logo bigger.');
  await review.getByRole('button', { name: 'Send changes' }).click();

  const note = page.getByTestId('edit-in-progress');
  await expect(note).toContainText('Version 1 stays approved and downloadable');
  await expect(note).toContainText('Make the logo bigger.');
  await expect(page.getByTestId('timeline')).toContainText('asked for changes to approved version 1: Make the logo bigger.');
  // Meanwhile v1 is still there to download, and the edit can be cancelled without losing it.
  const dl = await page.request.get((await review.getByTestId('download').getAttribute('href')) as string);
  expect(dl.status()).toBe(200);
  expect(dl.headers()['content-disposition']).toContain('-v1.mp4');
  await expect(page.getByRole('button', { name: 'Cancel the edit' })).toBeVisible();

  // The Videos list says an edit is under way.
  await page.goto('/');
  await expect(page.getByTestId('video-row').filter({ hasText: title }).getByTestId('edit-badge')).toHaveText('Editing v1');
  await page.getByTestId('video-row').filter({ hasText: title }).click();

  // v2 comes back for review; v1 stays listed below as approved.
  await expect(review.getByRole('heading', { name: 'Review version 2' })).toBeVisible(WAIT);
  await expect(review.getByTestId('older-version')).toContainText('Version 1');
  await expect(review.getByTestId('older-version')).toContainText('Approved');
  await review.getByRole('button', { name: 'Approve' }).click();
  await expect(page.getByTestId('status-badge')).toHaveText('Approved');
  await expect(page.getByTestId('edit-in-progress')).toHaveCount(0);
  await expect(page.getByTestId('timeline')).toContainText('approved version 2');
});

test('a refused edit shows the reason inline', async ({ page }) => {
  await signIn(page);
  const review = await approvedExplainer(page, `Edit refused ${run}`);
  // The server's answer when the job folder was deleted (it can't be staged in the browser run).
  const reason = "This video's working files are no longer on the Mac, so it can't be edited. Make a new request.";
  await page.route('**/api/requests/*/actions', (route) =>
    route.fulfill({ status: 409, contentType: 'application/json', body: JSON.stringify({ error: 'request_failed', message: reason }) }),
  );
  await review.getByRole('button', { name: 'Request changes' }).click();
  await review.getByLabel('What should change?').fill('Shorter ending.');
  await review.getByRole('button', { name: 'Send changes' }).click();
  await expect(page.getByRole('alert')).toHaveText(reason);
  await expect(page.getByTestId('status-badge')).toHaveText('Approved');
  await expect(page.getByTestId('edit-in-progress')).toHaveCount(0);
});
