import { test, expect } from '@playwright/test';
import {
  PNG_MAGIC,
  mockBaseApiRoutes,
  seedEditorStorage,
  seedOnboardingDismissed,
} from './helpers/e2e-utils';

const BASE_URL = process.env.BASE_URL || 'http://localhost:8556';

test.describe('Track A — Mocked UI Flows: Export, Watermark & Polar (server contracts live in WS1 backend Jest)', { tag: '@ci-mocked' }, () => {
  // Note: Authoritative backend surgical-edit (422 IDEMPOTENCY_PAYLOAD_MISMATCH, creditsCharged,
  // canvasDocument.schemaVersion) and binary /export & /feed-mock header contracts are verified
  // directly by WS1 backend Jest and live Track B TC-S09.
  test('TC-A48–A53: Studio Export triggers PNG download & respects free watermark-free quota', async ({
    page,
  }) => {
    let consumeWatermarkFreeCalls = 0;

    await mockBaseApiRoutes(page, {
      authenticated: true,
      subscription: {
        planType: 'free',
        creditsBalance: 150,
        creditsUsed: 0,
        addonCreditsBalance: 0,
        addonCreditsUsed: 0,
        watermarkFreeExportsRemaining: 0,
      },
      customHandler: async (url, method, route) => {
        if (url.includes('/api/subscription/use-watermark-free-export') && method === 'POST') {
          consumeWatermarkFreeCalls += 1;
          await route.fulfill({ status: 200, json: { success: true, remaining: 0 } });
          return true;
        }
        return false;
      },
    });
    await seedEditorStorage(page, { clearSession: true });
    await page.goto(`${BASE_URL}/dashboard/editor`, { waitUntil: 'domcontentloaded' });
    await expect(page.getByRole('heading', { name: 'Thumbnail Studio' })).toBeVisible({
      timeout: 20_000,
    });
    await expect(page.locator('.canvas-wrapper canvas').first()).toBeVisible({ timeout: 10_000 });

    const exportBtn = page.getByRole('button', { name: /^export$/i }).first();
    const [dlFreeZero] = await Promise.all([
      page.waitForEvent('download', { timeout: 15_000 }),
      exportBtn.click(),
    ]);
    const freeZeroPath = await dlFreeZero.path();
    expect(freeZeroPath).toBeTruthy();
    const fs = await import('fs/promises');
    const freeZeroBuf = await fs.readFile(freeZeroPath!);
    expect(freeZeroBuf.subarray(0, 4)).toEqual(PNG_MAGIC);
    expect(consumeWatermarkFreeCalls).toBe(0);

    // Free tier with 1 remaining watermark-free export -> consumes quota via POST before download
    await page.unrouteAll({ behavior: 'ignoreErrors' });
    await mockBaseApiRoutes(page, {
      authenticated: true,
      subscription: {
        planType: 'free',
        creditsBalance: 150,
        creditsUsed: 0,
        addonCreditsBalance: 0,
        addonCreditsUsed: 0,
        watermarkFreeExportsRemaining: 1,
      },
      customHandler: async (url, method, route) => {
        if (url.includes('/api/subscription/use-watermark-free-export') && method === 'POST') {
          consumeWatermarkFreeCalls += 1;
          await route.fulfill({ status: 200, json: { success: true, remaining: 0 } });
          return true;
        }
        return false;
      },
    });
    await page.reload({ waitUntil: 'domcontentloaded' });
    await expect(page.getByRole('heading', { name: 'Thumbnail Studio' })).toBeVisible({
      timeout: 20_000,
    });
    await expect(page.locator('.canvas-wrapper canvas').first()).toBeVisible({ timeout: 10_000 });

    const [dlFreeOne] = await Promise.all([
      page.waitForEvent('download', { timeout: 15_000 }),
      page.getByRole('button', { name: /^export$/i }).first().click(),
    ]);
    const freeOnePath = await dlFreeOne.path();
    expect(freeOnePath).toBeTruthy();
    const freeOneBuf = await fs.readFile(freeOnePath!);
    expect(freeOneBuf.subarray(0, 4)).toEqual(PNG_MAGIC);
    expect(consumeWatermarkFreeCalls).toBe(1);
  });

  test('TC-A54–A56: Credits UI renders free vs pro balances and aligned pack catalog', async ({
    page,
  }) => {
    await mockBaseApiRoutes(page, {
      authenticated: true,
      subscription: {
        planType: 'free',
        creditsBalance: 150,
        creditsUsed: 20,
        addonCreditsBalance: 0,
        addonCreditsUsed: 0,
        watermarkFreeExportsRemaining: 0,
      },
    });
    await seedOnboardingDismissed(page);
    await page.goto(`${BASE_URL}/dashboard/credits`, { waitUntil: 'domcontentloaded' });
    await expect(page.getByRole('heading', { name: /credits & usage/i })).toBeVisible({
      timeout: 15_000,
    });
    await expect(page.getByText(/\(free Plan\)/i)).toBeVisible();
    await expect(page.getByText('150 / 170 remaining')).toBeVisible();
    await expect(page.getByText('Starter Pack')).toBeVisible();
    await expect(page.getByText('300', { exact: true }).first()).toBeVisible();
    await expect(page.getByText('$9', { exact: true }).first()).toBeVisible();

    await page.unrouteAll({ behavior: 'ignoreErrors' });
    await mockBaseApiRoutes(page, {
      authenticated: true,
      subscription: {
        planType: 'pro',
        creditsBalance: 2500,
        creditsUsed: 500,
        addonCreditsBalance: 300,
        addonCreditsUsed: 0,
        watermarkFreeExportsRemaining: -1,
      },
    });
    await page.reload({ waitUntil: 'domcontentloaded' });
    await expect(page.getByRole('heading', { name: /credits & usage/i })).toBeVisible({
      timeout: 15_000,
    });
    await expect(page.getByText(/\(pro Plan\)/i)).toBeVisible();
    await expect(page.getByText('2800', { exact: true }).first()).toBeVisible();
    await expect(page.getByText('2500 / 3000 remaining')).toBeVisible();
    await expect(page.getByText('300 / 300 remaining')).toBeVisible();
  });

  test('TC-A57–A59: Credits & Pricing show Polar (never Stripe) and intercept checkout redirect', async ({
    page,
  }) => {
    let purchaseCalled = false;
    let purchasePackId = '';

    await mockBaseApiRoutes(page, {
      authenticated: true,
      customHandler: async (url, method, route) => {
        if (url.includes('/api/credits/purchase') && method === 'POST') {
          purchaseCalled = true;
          const body = JSON.parse(route.request().postData() || '{}') as { packId?: string };
          purchasePackId = body.packId || '';
          if (purchasePackId === 'invalid-pack') {
            await route.fulfill({ status: 400, json: { error: 'Invalid packId' } });
            return true;
          }
          await route.fulfill({
            status: 200,
            json: { url: 'https://sandbox.polar.sh/checkout/mock-session-123' },
          });
          return true;
        }
        return false;
      },
    });

    // Block external navigation to Polar sandbox while recording the target URL
    let polarRedirectUrl = '';
    await page.route('https://sandbox.polar.sh/**', async (route) => {
      polarRedirectUrl = route.request().url();
      await route.fulfill({ status: 200, contentType: 'text/html', body: '<h1>Polar Sandbox Mock</h1>' });
    });

    await seedOnboardingDismissed(page);
    await page.goto(`${BASE_URL}/dashboard/credits`, { waitUntil: 'domcontentloaded' });
    await expect(page.getByRole('heading', { name: /credits & usage/i })).toBeVisible({
      timeout: 15_000,
    });

    // Verify no stale Stripe copy on credits page
    const creditsText = (await page.textContent('body')) || '';
    expect(creditsText).not.toMatch(/powered by stripe|secure payment via stripe/i);

    await expect(page.getByText('Starter Pack')).toBeVisible();
    await page.getByRole('button', { name: /purchase/i }).first().click();

    await page.waitForURL(/sandbox\.polar\.sh/, { timeout: 10_000 });
    expect(purchaseCalled).toBe(true);
    expect(purchasePackId).toBe('starter_pack');
    expect(polarRedirectUrl).toContain('https://sandbox.polar.sh/checkout/mock-session-123');
  });
});
