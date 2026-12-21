// "Split into slides" with a script that has no slide marks: the form asks the server, which asks
// the (FAKE) LLM Gateway in e2e/fake-services.mjs to match the script to the slides. Also covers an
// answer that invents narration, which the server must reject. No real gateway calls.
import path from 'node:path';
import { expect, test, type Page } from '@playwright/test';
import { FAKE_SERVICES } from '../playwright.config';

const fixtures = path.join(import.meta.dirname, 'fixtures');
const WAIT = { timeout: 30_000 };

const UNMARKED = `# Example in four slides — talk track

**Welcome** to Example. *Pause.* This is a short tour in four slides.

First, capture every lead with forms.

*Click to the next slide.*

Next, follow up automatically, while you sleep.

Finally, see what works.`;

async function openFormWithDeck(page: Page) {
  await page.goto('/auth/dev-login');
  await expect(page.getByRole('heading', { name: 'Videos' })).toBeVisible();
  // The sidebar's "New video" button opens a chooser of the three kinds (visual redesign, PR #18).
  await page.getByRole('button', { name: 'New video' }).click();
  await page.getByRole('dialog').getByRole('link', { name: 'New narrated slides' }).click();
  await page.getByTestId('file-input-slides_deck').setInputFiles(path.join(fixtures, 'test-deck.pdf'));
  await expect(page.getByTestId('slide-row')).toHaveCount(4, WAIT);
}

const gatewayCalls = async (page: Page) =>
  ((await (await page.request.get(`${FAKE_SERVICES}/__calls`)).json()).calls as { path: string; slides: number; images: number; model: string }[]).filter(
    (c) => c.path === '/api/v1/chat/completions',
  );

test('an unmarked script is matched to the slides by AI, and an invented answer is refused', async ({ page }) => {
  await page.request.post(`${FAKE_SERVICES}/__reset`);
  await openFormWithDeck(page);

  await page.getByRole('button', { name: 'Paste the whole script' }).click();
  await page.getByLabel('Whole script').fill(UNMARKED);
  await page.getByRole('button', { name: 'Split into slides' }).click();

  await expect(page.getByTestId('split-ai-note')).toHaveText('Matched by AI — check each slide before you submit.', WAIT);
  await expect(page.getByLabel('Narration for slide 1')).toHaveValue('Welcome to Example. This is a short tour in four slides.');
  await expect(page.getByLabel('Narration for slide 2')).toHaveValue('First, capture every lead with forms.');
  await expect(page.getByLabel('Narration for slide 3')).toHaveValue('Next, follow up automatically, while you sleep.');
  await expect(page.getByLabel('Narration for slide 4')).toHaveValue('Finally, see what works.');
  await expect(page.getByLabel('Whole script')).toBeHidden();

  // The gateway saw every slide as an image and was asked for exactly four passages.
  const [call] = await gatewayCalls(page);
  expect(call).toMatchObject({ slides: 4, images: 4, model: 'claude-sonnet-5-5' });

  // A model answer with words that aren't in the script is rejected (after one retry); the boxes stay as they were.
  await page.getByRole('button', { name: 'Paste the whole script' }).click();
  await page.getByLabel('Whole script').fill(`${UNMARKED}\n\n[fake:invent]`);
  await page.getByRole('button', { name: 'Split into slides' }).click();
  const alert = page.getByRole('alert');
  await expect(alert).toContainText("The AI couldn't match your script to the slides.", WAIT);
  await expect(alert).toContainText('numbered heading');
  await expect(page.getByTestId('split-ai-note')).toBeHidden();
  await expect(page.getByLabel('Narration for slide 2')).toHaveValue('First, capture every lead with forms.');
  expect(await gatewayCalls(page)).toHaveLength(3);
});
