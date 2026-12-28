import { test, expect, type Page } from '@playwright/test';
import {
  createSyntheticPngBuffer,
  createSyntheticPngDataUri,
  mockBaseApiRoutes,
  runAxeWcagAudit,
  seedOnboardingDismissed,
} from './helpers/e2e-utils';

const BASE_URL = process.env.BASE_URL || 'http://localhost:8556';

let facePng1: Buffer;
let facePng2: Buffer;
let logoPng: Buffer;
let screenshotPng: Buffer;
let inspirePng: Buffer;
let previewDataUri = '';

test.beforeAll(async () => {
  facePng1 = await createSyntheticPngBuffer(128, 128, { r: 220, g: 160, b: 120 });
  facePng2 = await createSyntheticPngBuffer(128, 128, { r: 180, g: 120, b: 90 });
  logoPng = await createSyntheticPngBuffer(128, 128, { r: 59, g: 130, b: 246 });
  screenshotPng = await createSyntheticPngBuffer(320, 180, { r: 30, g: 41, b: 59 });
  inspirePng = await createSyntheticPngBuffer(320, 180, { r: 168, g: 85, b: 247 });
  previewDataUri = await createSyntheticPngDataUri(320, 180, { r: 17, g: 24, b: 39 });
});

async function openCreatePlusModal(page: Page) {
  await seedOnboardingDismissed(page);
  await page.goto(`${BASE_URL}/dashboard/create-plus`, { waitUntil: 'domcontentloaded' });
  const aiPromptCard = page.getByText('AI Text Prompt').first();
  await expect(aiPromptCard).toBeVisible({ timeout: 15_000 });
  await aiPromptCard.click();
  await expect(page.getByRole('heading', { name: 'Create New Thumbnail' })).toBeVisible({
    timeout: 10_000,
  });
}

test.describe('Track A — Create+ Layered Asset Pills & 3-Bet Picker (PR #43)', { tag: '@ci-mocked' }, () => {
  test('TC-A11 & TC-A12: modal opens with layered defaults, typed asset pills upload & remove cleanly', async ({
    page,
  }) => {
    await mockBaseApiRoutes(page, { authenticated: true });
    await openCreatePlusModal(page);

    await expect(page.getByText('0/1000')).toBeVisible();

    const fileInputs = page.locator('input[type="file"]');
    const inputCount = await fileInputs.count();
    expect(inputCount).toBeGreaterThanOrEqual(4);

    // Inspect modal's hidden file inputs (face, logo, screenshot, inspire)
    const modalForm = page.locator('form').filter({ has: page.locator('#prompt') });
    const modalInputs = modalForm.locator('input[type="file"]');
    expect(await modalInputs.count()).toBe(4);

    await modalInputs.nth(0).setInputFiles([
      { name: 'face1.png', mimeType: 'image/png', buffer: facePng1 },
      { name: 'face2.png', mimeType: 'image/png', buffer: facePng2 },
    ]);
    await modalInputs.nth(1).setInputFiles({
      name: 'logo.png',
      mimeType: 'image/png',
      buffer: logoPng,
    });
    await modalInputs.nth(2).setInputFiles({
      name: 'screenshot.png',
      mimeType: 'image/png',
      buffer: screenshotPng,
    });
    await modalInputs.nth(3).setInputFiles({
      name: 'inspire.png',
      mimeType: 'image/png',
      buffer: inspirePng,
    });

    const attached = page.getByLabel('Attached assets');
    await expect(attached).toBeVisible({ timeout: 10_000 });
    await expect(attached.getByText('Face 1')).toBeVisible();
    await expect(attached.getByText('Face 2')).toBeVisible();
    await expect(attached.getByText('Logo')).toBeVisible();
    await expect(attached.getByText('Screenshot')).toBeVisible();
    await expect(attached.getByText('Inspire img')).toBeVisible();

    // Verify axe-core accessibility on open Create+ modal
    const axe = await runAxeWcagAudit(page, { include: ['form'] });
    if (axe.violations.length > 0) {
      console.log(
        '[AXE Create+ modal violations]',
        axe.violations.map((v) => `${v.impact}: ${v.id} (${v.nodes.length})`)
      );
    }
    expect(axe.critical, `Critical a11y violations in Create+ modal: ${JSON.stringify(axe.critical.map(v => v.id))}`).toHaveLength(0);

    // Remove chips individually
    await page.getByRole('button', { name: 'Remove Face 1' }).click();
    await page.getByRole('button', { name: 'Remove Logo' }).click();
    await page.getByRole('button', { name: 'Remove Screenshot' }).click();
    await page.getByRole('button', { name: 'Remove Inspire' }).click();
    await expect(attached.getByText('Logo')).toBeHidden();
    await expect(attached.getByText('Screenshot')).toBeHidden();
    await expect(attached.getByText('Inspire img')).toBeHidden();
  });

  test('TC-A13 & TC-A14: YouTube URL paste auto-attaches Inspire YT and rejects invalid Inspire URL', async ({
    page,
  }) => {
    await mockBaseApiRoutes(page, { authenticated: true });
    await openCreatePlusModal(page);

    // Invalid URL via Inspire popover
    const inspireBtn = page.locator('form button', { hasText: /inspire/i }).first();
    await inspireBtn.click();
    const urlInput = page.locator('form input[type="url"], form input[placeholder*="youtube" i]').first();
    await expect(urlInput).toBeVisible({ timeout: 5_000 });
    await urlInput.fill('https://not-youtube.example.com/foo');
    const applyBtn = page.locator('form button', { hasText: /apply|attach|add|save/i }).first();
    await applyBtn.click();
    await expect(page.getByText(/enter a valid youtube url/i)).toBeVisible({ timeout: 5_000 });

    // Rejected URL must NOT leave a bogus Inspire YT chip behind
    await page.keyboard.press('Escape');
    await expect(page.getByLabel('Attached assets')).toBeHidden();

    // Paste valid YouTube URL into prompt -> auto-extracts Inspire YT chip
    await page.locator('#prompt').fill('Epic dev setup inspired by https://www.youtube.com/watch?v=dQw4w9WgXcQ');
    await expect(page.getByLabel('Attached assets').getByText('Inspire YT')).toBeVisible({
      timeout: 5_000,
    });
  });

  test('TC-A15 & TC-A16: generate-variants Idempotency-Key stability & 3-bet picker Studio handoff', async ({
    page,
  }) => {
    const captured: Array<{ body: Record<string, unknown>; idempotencyKey: string | undefined }> = [];
    let attempt = 0;

    await mockBaseApiRoutes(page, {
      authenticated: true,
      customHandler: async (url, method, route) => {
        if (url.includes('/api/thumbnails/generate-variants') && method === 'POST') {
          attempt += 1;
          const body = JSON.parse(route.request().postData() || '{}') as Record<string, unknown>;
          const idempotencyKey = route.request().headers()['idempotency-key'];
          captured.push({ body, idempotencyKey });

          if (attempt === 1) {
            await route.fulfill({
              status: 500,
              json: { error: 'Transient upstream failure' },
            });
            return true;
          }

          await route.fulfill({
            status: 200,
            json: {
              status: 'completed',
              variants: [
                {
                  id: 'bet-1',
                  title: 'Bet 1 — Curiosity',
                  imageUrl: previewDataUri,
                  studioPath: '/dashboard/editor/bet-1',
                  archetype: 'Curiosity Gap',
                  textLane: 'left-stack',
                  headline: 'WAIT WHAT?',
                },
                {
                  id: 'bet-2',
                  title: 'Bet 2 — Contrast',
                  imageUrl: previewDataUri,
                  studioPath: '/dashboard/editor/bet-2',
                  archetype: 'Before / After',
                  textLane: 'top-banner',
                  headline: '10X FASTER',
                },
                {
                  id: 'bet-3',
                  title: 'Bet 3 — Authority',
                  imageUrl: previewDataUri,
                  studioPath: '/dashboard/editor/bet-3',
                  archetype: 'Proof Shot',
                  textLane: 'right-stack',
                  headline: 'IT WORKED',
                },
              ],
            },
          });
          return true;
        }
        return false;
      },
    });

    page.on('dialog', (d) => d.accept());

    await openCreatePlusModal(page);
    await page.locator('#prompt').fill('Bold retro gaming studio reveal');
    const modalForm = page.locator('form').filter({ has: page.locator('#prompt') });
    await modalForm.locator('input[type="file"]').nth(1).setInputFiles({
      name: 'brand.png',
      mimeType: 'image/png',
      buffer: logoPng,
    });
    await expect(page.getByLabel('Attached assets').getByText('Logo')).toBeVisible();

    const submitBtn = modalForm.locator('button[type="submit"]');
    await submitBtn.click();
    await page.waitForTimeout(400);

    expect(captured).toHaveLength(1);
    expect(captured[0].body).toMatchObject({ layered: true, variants: 3 });
    expect((captured[0].body.assets as { logo?: string })?.logo).toMatch(/^data:image\//);
    expect(captured[0].idempotencyKey).toBeTruthy();

    // Retry identical signature -> MUST reuse same Idempotency-Key
    await page.getByText('AI Text Prompt').first().click();
    await expect(page.getByRole('heading', { name: 'Create New Thumbnail' })).toBeVisible();
    await page.locator('#prompt').fill('Bold retro gaming studio reveal');
    const modalForm2 = page.locator('form').filter({ has: page.locator('#prompt') });
    await modalForm2.locator('input[type="file"]').nth(1).setInputFiles({
      name: 'brand.png',
      mimeType: 'image/png',
      buffer: logoPng,
    });
    await expect(page.getByLabel('Attached assets').getByText('Logo')).toBeVisible();
    await modalForm2.locator('button[type="submit"]').click();

    await expect(page.getByRole('heading', { name: 'Choose a Click Bet to Edit' })).toBeVisible({
      timeout: 10_000,
    });
    expect(captured).toHaveLength(2);
    expect(captured[1].idempotencyKey).toBe(captured[0].idempotencyKey);

    // Verify archetypes & text lanes render
    await expect(page.getByText('Curiosity Gap')).toBeVisible();
    await expect(page.getByText('Before / After')).toBeVisible();
    await expect(page.getByText('Proof Shot')).toBeVisible();
    await expect(page.getByText('left-stack')).toBeVisible();

    // Click Bet #2's "Open in Studio" button -> navigates to /dashboard/editor/bet-2
    await page.getByRole('button', { name: 'Open in Studio' }).nth(1).click();
    await expect(page).toHaveURL(/\/dashboard\/editor\/bet-2/, { timeout: 10_000 });
  });

  test('TC-A17: single-variant generation skips 3-bet picker and opens Studio directly', async ({
    page,
  }) => {
    let submittedVariants: unknown;
    await mockBaseApiRoutes(page, {
      authenticated: true,
      customHandler: async (url, method, route) => {
        if (url.includes('/api/thumbnails/generate-variants') && method === 'POST') {
          const body = JSON.parse(route.request().postData() || '{}') as Record<string, unknown>;
          submittedVariants = body.variants;
          await route.fulfill({
            status: 200,
            json: {
              status: 'completed',
              variants: [
                {
                  id: 'single-1',
                  title: 'Single Variant',
                  imageUrl: previewDataUri,
                  studioPath: '/dashboard/editor/single-1',
                },
              ],
            },
          });
          return true;
        }
        return false;
      },
    });

    await openCreatePlusModal(page);
    await page.locator('#prompt').fill('Clean minimal single variant');

    // Explicitly select 1 variant via the real #variants-count select control
    const variantsSelect = page.locator('#variants-count');
    await expect(variantsSelect).toBeVisible();
    await variantsSelect.selectOption('1');

    await page.locator('form').filter({ has: page.locator('#prompt') }).locator('button[type="submit"]').click();
    await expect(page).toHaveURL(/\/dashboard\/editor\/single-1/, { timeout: 10_000 });
    expect(submittedVariants).toBe(1);
  });

  test('TC-A18: 402 Insufficient Credits redirects user to /dashboard/credits', async ({ page }) => {
    let dialogMessage = '';
    page.on('dialog', async (d) => {
      dialogMessage = d.message();
      await d.accept();
    });

    await mockBaseApiRoutes(page, {
      authenticated: true,
      customHandler: async (url, method, route) => {
        if (url.includes('/api/thumbnails/generate-variants') && method === 'POST') {
          await route.fulfill({
            status: 402,
            json: { error: 'Insufficient credits. Please purchase more credits.' },
          });
          return true;
        }
        return false;
      },
    });

    await openCreatePlusModal(page);
    await page.locator('#prompt').fill('Trigger 402 out of credits');
    await page.locator('form').filter({ has: page.locator('#prompt') }).locator('button[type="submit"]').click();

    await expect(page).toHaveURL(/\/dashboard\/credits/, { timeout: 10_000 });
    expect(dialogMessage).toMatch(/insufficient credits/i);
  });
});
