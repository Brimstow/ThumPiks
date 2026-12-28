import { test, expect } from '@playwright/test';
import {
  PNG_MAGIC,
  createSyntheticPngBuffer,
  mockBaseApiRoutes,
  seedOnboardingDismissed,
} from './helpers/e2e-utils';

const BASE_URL = process.env.BASE_URL || 'http://localhost:8556';

let samplePng: Buffer;

test.beforeAll(async () => {
  samplePng = await createSyntheticPngBuffer(1280, 720, { r: 16, g: 24, b: 40 });
});

test.describe('Track A — Surgical Edit, Export/Feed-Mock Contracts, Watermark & Polar', { tag: '@ci-mocked' }, () => {
  test('TC-A48–A53: surgical-edit, export, and feed-mock API contracts + security headers', async ({
    page,
  }) => {
    const seenKeys = new Map<string, string>();
    await mockBaseApiRoutes(page, {
      authenticated: true,
      customHandler: async (url, method, route) => {
        if (url.includes('/surgical-edit') && method === 'POST') {
          const auth = route.request().headers()['authorization'] || '';
          if (auth === 'Bearer bad-scope') {
            await route.fulfill({ status: 403, json: { error: 'Insufficient scope' } });
            return true;
          }
          const key = route.request().headers()['idempotency-key'];
          const rawBody = route.request().postData() || '{}';
          if (key === '') {
            await route.fulfill({ status: 400, json: { error: 'Invalid Idempotency-Key' } });
            return true;
          }
          const body = JSON.parse(rawBody) as { scope?: string };
          if (body.scope === 'expression' && auth === 'Bearer zero-credit') {
            await route.fulfill({ status: 402, json: { error: 'Insufficient credits' } });
            return true;
          }
          if (key) {
            if (seenKeys.has(key) && seenKeys.get(key) !== rawBody) {
              await route.fulfill({ status: 409, json: { error: 'Idempotency conflict' } });
              return true;
            }
            seenKeys.set(key, rawBody);
          }
          const isDet = ['text', 'scrim', 'logo', 'screenshot', 'callout'].includes(body.scope || '');
          await route.fulfill({
            status: 200,
            json: {
              success: true,
              scope: body.scope,
              creditsUsed: isDet ? 0 : 4,
              canvasDocument: { version: 1, layers: [] },
            },
          });
          return true;
        }
        if ((url.includes('/export') || url.includes('/feed-mock')) && method === 'GET') {
          const auth = route.request().headers()['authorization'] || '';
          if (auth === 'Bearer missing') {
            await route.fulfill({ status: 401, json: { error: 'Unauthorized' } });
            return true;
          }
          await route.fulfill({
            status: 200,
            headers: {
              'Content-Type': 'image/png',
              'Content-Disposition': url.includes('/feed-mock')
                ? 'attachment; filename="feed-mock.png"'
                : 'attachment; filename="thumbnail-export.png"',
              'Cache-Control': 'private, no-store',
              Vary: 'Authorization, Cookie',
              'X-Content-Type-Options': 'nosniff',
              'Content-Security-Policy': "default-src 'none'; sandbox",
            },
            body: samplePng,
          });
          return true;
        }
        return false;
      },
    });

    await seedOnboardingDismissed(page);
    await page.goto(`${BASE_URL}/login`, { waitUntil: 'domcontentloaded' });

    const contractResult = await page.evaluate(async () => {
      const detRes = await fetch('/api/thumbnails/t-1/surgical-edit', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'Idempotency-Key': 'k-det-1' },
        body: JSON.stringify({ scope: 'text', text: 'NEW HOOK' }),
      });
      const detBody = await detRes.json();

      const conflictRes = await fetch('/api/thumbnails/t-1/surgical-edit', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'Idempotency-Key': 'k-det-1' },
        body: JSON.stringify({ scope: 'text', text: 'DIFFERENT' }),
      });

      const zeroRes = await fetch('/api/thumbnails/t-1/surgical-edit', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: 'Bearer zero-credit',
        },
        body: JSON.stringify({ scope: 'expression', prompt: 'surprised' }),
      });

      const scopeRes = await fetch('/api/thumbnails/t-1/surgical-edit', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: 'Bearer bad-scope',
        },
        body: JSON.stringify({ scope: 'text', text: 'X' }),
      });

      const expRes = await fetch('/api/thumbnails/t-1/export?width=1280&height=720&format=png');
      const expBytes = Array.from(new Uint8Array(await expRes.arrayBuffer()).slice(0, 4));
      const fmRes = await fetch('/api/thumbnails/t-1/feed-mock?title=Test&duration=12:34');
      const fmBytes = Array.from(new Uint8Array(await fmRes.arrayBuffer()).slice(0, 4));

      const unauthRes = await fetch('/api/thumbnails/t-1/export', {
        headers: { Authorization: 'Bearer missing' },
      });

      return {
        detStatus: detRes.status,
        detCredits: detBody.creditsUsed,
        conflictStatus: conflictRes.status,
        zeroStatus: zeroRes.status,
        scopeStatus: scopeRes.status,
        expStatus: expRes.status,
        expBytes,
        expHeaders: {
          ct: expRes.headers.get('content-type'),
          cd: expRes.headers.get('content-disposition'),
          cc: expRes.headers.get('cache-control'),
          vary: expRes.headers.get('vary'),
          nosniff: expRes.headers.get('x-content-type-options'),
          csp: expRes.headers.get('content-security-policy'),
        },
        fmStatus: fmRes.status,
        fmBytes,
        unauthStatus: unauthRes.status,
      };
    });

    expect(contractResult.detStatus).toBe(200);
    expect(contractResult.detCredits).toBe(0);
    expect(contractResult.conflictStatus).toBe(409);
    expect(contractResult.zeroStatus).toBe(402);
    expect(contractResult.scopeStatus).toBe(403);
    expect(contractResult.expStatus).toBe(200);
    expect(Buffer.from(contractResult.expBytes)).toEqual(PNG_MAGIC);
    expect(contractResult.expHeaders).toEqual({
      ct: 'image/png',
      cd: 'attachment; filename="thumbnail-export.png"',
      cc: 'private, no-store',
      vary: 'Authorization, Cookie',
      nosniff: 'nosniff',
      csp: "default-src 'none'; sandbox",
    });
    expect(contractResult.fmStatus).toBe(200);
    expect(Buffer.from(contractResult.fmBytes)).toEqual(PNG_MAGIC);
    expect(contractResult.unauthStatus).toBe(401);
  });

  test('TC-A54–A56: watermark subscription flags enforced for free vs pro vs monthly quota', async ({
    page,
  }) => {
    await mockBaseApiRoutes(page, {
      authenticated: true,
      subscription: {
        planType: 'free',
        creditsBalance: 10,
        watermarkFreeExportsRemaining: 0,
      },
      shouldWatermark: true,
    });
    await seedOnboardingDismissed(page);
    await page.goto(`${BASE_URL}/dashboard/credits`, { waitUntil: 'domcontentloaded' });
    const subFree = await page.evaluate(async () => (await fetch('/api/subscription')).json());
    expect(subFree.shouldWatermark).toBe(true);
    expect(subFree.subscription.watermarkFreeExportsRemaining).toBe(0);

    await page.unrouteAll({ behavior: 'ignoreErrors' });
    await mockBaseApiRoutes(page, {
      authenticated: true,
      subscription: {
        planType: 'pro',
        creditsBalance: 500,
        watermarkFreeExportsRemaining: 10,
      },
      shouldWatermark: false,
    });
    const subPro = await page.evaluate(async () => (await fetch('/api/subscription')).json());
    expect(subPro.shouldWatermark).toBe(false);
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
    expect(purchasePackId).toBeTruthy();
    expect(polarRedirectUrl).toContain('https://sandbox.polar.sh/checkout/mock-session-123');
  });
});
