import { test, expect } from '@playwright/test';
import {
  PNG_MAGIC,
  loginViaUi,
  logoutViaUi,
  seedOnboardingDismissed,
} from './helpers/e2e-utils';

/**
 * Track B — Live Staging E2E Smoke Suite
 *
 * Targets live Netlify Staging frontend + Railway Staging backend:
 *   - Multi-persona auth: tester1@example.com, wm_freetester@example.com,
 *     admin@example.com, tester1.thumpiks@gmail.com (polartester)
 *   - PR #40-#45 Studio live UI + telemetry 202 ingest
 *   - Budgeted live AI round-trip: 1 flash single-variant + 0-credit surgical
 *     edit + binary export/feed-mock security header audit + cleanup
 *   - Live Polar sandbox.polar.sh checkout redirect check (aborted before pay)
 *
 * Run:
 *   npx playwright test tests/e2e/staging-smoke.spec.ts --project=staging-smoke --workers=1
 */

const BASE_URL =
  process.env.STAGING_BASE_URL ||
  'https://staging--thumbnail-maker-studio.netlify.app';
const API_URL =
  process.env.STAGING_API_URL ||
  'https://thumbnail-maker-studio-staging.up.railway.app';

const TESTER1 = {
  email: 'tester1@example.com',
  password: process.env.STAGING_TEST_PASSWORD || 'Test123!',
};
const FREE_TESTER = {
  email: 'wm_freetester@example.com',
  password: process.env.STAGING_FREE_TEST_PASSWORD || 'Test123!',
};
const POLAR_TESTER = {
  email: 'tester1.thumpiks@gmail.com',
  password: process.env.STAGING_POLAR_TEST_PASSWORD || 'Test123!',
};
const ADMIN_CREDS = {
  email: 'admin@example.com',
  password: process.env.STAGING_ADMIN_PASSWORD || 'AdminPass123!',
};

function extractSetCookieHeader(headers: Array<{ name: string; value: string }>, name: string): string | null {
  for (const h of headers) {
    if (h.name.toLowerCase() === 'set-cookie') {
      const m = h.value.match(new RegExp(`^${name}=([^;]+)`));
      if (m) return m[1];
    }
  }
  return null;
}

test.describe('Track B — Live Staging Smoke Suite', { tag: '@staging-smoke' }, () => {
  test.describe.configure({ mode: 'default' });

  test('TC-S01: Railway staging /health returns 200 OK with healthy services', async ({
    request,
  }) => {
    const started = Date.now();
    const res = await request.get(`${API_URL}/health`, { timeout: 20_000 });
    const elapsed = Date.now() - started;
    expect(res.status()).toBe(200);
    const body = (await res.json()) as {
      status?: string;
      services?: Record<string, string>;
    };
    console.log(`[STAGING /health] ${elapsed}ms`, JSON.stringify(body.services));
    expect(body.status).toBe('OK');
    expect(body.services?.database).toBe('healthy');
    expect(body.services?.cache).toBe('healthy');
  });

  test('TC-S02: Public landing page renders without pageerror or 5xx', async ({ page }) => {
    const pageErrors: string[] = [];
    const server5xx: string[] = [];
    page.on('pageerror', (e) => pageErrors.push(e.message));
    page.on('response', (res) => {
      if (res.status() >= 500) server5xx.push(`${res.status()} ${res.url()}`);
    });

    await page.goto(`${BASE_URL}/`, { waitUntil: 'domcontentloaded' });
    await expect(page.locator('#root')).not.toBeEmpty({ timeout: 20_000 });
    await page.waitForTimeout(800);
    expect(pageErrors).toEqual([]);
    expect(server5xx).toEqual([]);
  });

  test('TC-S03: Unauthenticated /dashboard/create redirects to /login', async ({ page }) => {
    await seedOnboardingDismissed(page);
    await page.goto(`${BASE_URL}/dashboard/create`, { waitUntil: 'domcontentloaded' });
    await expect(page).toHaveURL(/\/login(?:\?.*)?$/, { timeout: 15_000 });
    await expect(
      page.getByRole('heading', { name: /sign in to your account/i })
    ).toBeVisible();
  });

  test('TC-S04–S08: tester1 login, dashboard nav, Create+ modal, Studio PR #45 UI & telemetry 202', async ({
    page,
  }) => {
    const pageErrors: string[] = [];
    const server5xx: string[] = [];
    const telemetryResponses: number[] = [];

    page.on('pageerror', (e) => pageErrors.push(e.message));
    page.on('response', (res) => {
      if (res.status() >= 500) server5xx.push(`${res.status()} ${res.url()}`);
      if (res.url().includes('/api/telemetry/client-events') && res.request().method() === 'POST') {
        telemetryResponses.push(res.status());
      }
    });

    // TC-S04: Real login (canonical profile endpoint is /api/user/profile)
    await loginViaUi(page, BASE_URL, TESTER1.email, TESTER1.password);
    const meStatus = await page.evaluate(async () => {
      const r = await fetch('/api/user/profile', { credentials: 'include' });
      return { status: r.status, body: await r.json().catch(() => null) };
    });
    expect(meStatus.status).toBe(200);
    console.log('[STAGING TC-S04] /api/user/profile:', meStatus.status, meStatus.body?.user?.email ?? meStatus.body?.email);

    // TC-S05: Core dashboard nav
    for (const r of [
      '/dashboard/create',
      '/dashboard/create-plus',
      '/dashboard/thumbnails',
      '/dashboard/credits',
      '/dashboard/pricing',
    ]) {
      await page.goto(`${BASE_URL}${r}`, { waitUntil: 'domcontentloaded' });
      await expect(page.locator('#root')).not.toBeEmpty({ timeout: 15_000 });
      await page.waitForTimeout(400);
      const text = (await page.textContent('body')) || '';
      expect(text, `Error text found on ${r}`).not.toMatch(/internal server error|something went wrong/i);
    }

    // TC-S06: Create+ PR #43 modal smoke (0 credits — do not submit)
    await page.goto(`${BASE_URL}/dashboard/create-plus`, { waitUntil: 'domcontentloaded' });
    await page.getByText('AI Text Prompt').first().click();
    await expect(page.getByRole('heading', { name: 'Create New Thumbnail' })).toBeVisible({
      timeout: 10_000,
    });
    await expect(page.locator('#prompt')).toBeVisible();
    await page.getByRole('button', { name: 'Close modal' }).click();

    // TC-S07: Studio PR #40/#41/#45 live UI smoke
    await page.goto(`${BASE_URL}/dashboard/editor`, { waitUntil: 'domcontentloaded' });
    await expect(page.getByRole('heading', { name: 'Thumbnail Studio' })).toBeVisible({
      timeout: 20_000,
    });

    const railTablist = page.getByRole('tablist', { name: 'Tool rail mode' });
    await expect(railTablist).toBeVisible();
    await expect(page.getByTestId('adaptive-tool-rail')).toBeVisible();

    // Shift+L Layers mini-strip toggle
    const layersToggle = page.locator('.adaptive-layers-strip__toggle');
    const beforeExpanded = await layersToggle.getAttribute('aria-expanded');
    await page.locator('.canvas-viewport').click({ position: { x: 24, y: 24 } });
    await page.keyboard.press('Shift+L');
    await expect(layersToggle).toHaveAttribute(
      'aria-expanded',
      beforeExpanded === 'true' ? 'false' : 'true'
    );
    await page.keyboard.press('Shift+L');

    // FloatingChatOverlay expand -> Escape close -> Dock/Float check
    const pillBtn = page.getByRole('button', { name: 'Open AI Chat' });
    await expect(pillBtn).toBeVisible();
    await pillBtn.click();
    await expect(page.getByRole('dialog', { name: 'AI Chat' })).toBeVisible();
    await page.keyboard.press('Escape');
    await expect(page.getByRole('dialog', { name: 'AI Chat' })).toBeHidden();

    // Feed Preview modal open/close
    await page.getByRole('button', { name: 'Feed Preview' }).click();
    await expect(page.getByRole('dialog', { name: 'YouTube Feed Preview' })).toBeVisible();
    await page.keyboard.press('Escape');
    await expect(page.getByRole('dialog', { name: 'YouTube Feed Preview' })).toBeHidden();

    // TC-S08: Telemetry live ingest -> toggle rail mode and expect 202
    await railTablist.getByRole('tab', { name: 'Classic rail' }).click();
    await page.waitForTimeout(800);
    await railTablist.getByRole('tab', { name: 'Adaptive rail' }).click();
    await page.waitForTimeout(800);
    console.log('[STAGING TC-S08] telemetry statuses:', telemetryResponses);
    expect(telemetryResponses.length).toBeGreaterThanOrEqual(1);
    expect(telemetryResponses.every((s) => s === 202)).toBe(true);

    // TC-S13: Clean logout
    await page.goto(`${BASE_URL}/dashboard/create`, { waitUntil: 'domcontentloaded' });
    await logoutViaUi(page);
    await page.goto(`${BASE_URL}/dashboard/create`, { waitUntil: 'domcontentloaded' });
    await expect(page).toHaveURL(/\/login(?:\?.*)?$/, { timeout: 15_000 });

    expect(pageErrors, `Page errors on staging: ${pageErrors.join(' | ')}`).toEqual([]);
    expect(server5xx, `5xx responses on staging: ${server5xx.join(' | ')}`).toEqual([]);
  });

  test('TC-S09: Budgeted live AI (1 flash variant) + 0-credit surgical edit + export/feed-mock + cleanup', async ({
    request,
  }) => {
    const loginRes = await request.post(`${API_URL}/api/auth/login`, {
      data: { identifier: TESTER1.email, password: TESTER1.password },
    });
    expect(loginRes.status()).toBe(200);
    const token = extractSetCookieHeader(loginRes.headersArray(), 'token');
    expect(token).toBeTruthy();
    const authHeaders = { Cookie: `token=${token}` };

    const subBeforeRes = await request.get(`${API_URL}/api/subscription/current`, { headers: authHeaders });
    expect(subBeforeRes.status()).toBe(200);
    const subBefore = (await subBeforeRes.json()) as {
      creditsBalance?: number;
      addonCreditsBalance?: number;
      subscription?: { creditsBalance?: number; addonCreditsBalance?: number };
    };
    const creditsBefore =
      (subBefore.creditsBalance ?? subBefore.subscription?.creditsBalance ?? 0) +
      (subBefore.addonCreditsBalance ?? subBefore.subscription?.addonCreditsBalance ?? 0);

    let createdId: string | null = null;
    let primaryError: unknown = null;
    try {
      // 1 budgeted flash single-variant layered generation
      const genRes = await request.post(`${API_URL}/api/thumbnails/generate-variants`, {
        headers: {
          ...authHeaders,
          'Idempotency-Key': `staging-smoke-${Date.now()}`,
        },
        data: {
          prompt: 'Minimalist bold studio tech review thumbnail background',
          style: 'bold',
          variants: 1,
          tier: 'flash',
          layered: true,
        },
        timeout: 75_000,
      });
      const genBody = (await genRes.json().catch(() => ({}))) as {
        variants?: Array<{ id: string }>;
        creditsCharged?: number;
        error?: string;
      };
      console.log('[STAGING TC-S09] generate-variants:', genRes.status(), JSON.stringify(genBody));
      expect(genRes.status(), `generate-variants failed: ${JSON.stringify(genBody)}`).toBeLessThan(300);
      createdId = genBody.variants?.[0]?.id ?? null;
      expect(createdId).toBeTruthy();

      const subAfterGenRes = await request.get(`${API_URL}/api/subscription/current`, { headers: authHeaders });
      const subAfterGen = (await subAfterGenRes.json()) as {
        creditsBalance?: number;
        addonCreditsBalance?: number;
        subscription?: { creditsBalance?: number; addonCreditsBalance?: number };
      };
      const creditsAfterGen =
        (subAfterGen.creditsBalance ?? subAfterGen.subscription?.creditsBalance ?? 0) +
        (subAfterGen.addonCreditsBalance ?? subAfterGen.subscription?.addonCreditsBalance ?? 0);
      const genDelta = creditsBefore - creditsAfterGen;
      console.log(`[STAGING TC-S09] credits delta for generate-variants: ${genDelta} (before=${creditsBefore}, after=${creditsAfterGen})`);
      expect(genDelta).toBeGreaterThan(0);
      expect(genDelta).toBeLessThanOrEqual(30);

      // 0-credit deterministic surgical edit
      const editRes = await request.post(`${API_URL}/api/thumbnails/${createdId}/surgical-edit`, {
        headers: {
          ...authHeaders,
          'Idempotency-Key': `staging-smoke-edit-${Date.now()}`,
        },
        data: { scope: 'text', text: 'STAGING PASS' },
        timeout: 30_000,
      });
      const editBody = await editRes.json().catch(() => ({}));
      console.log('[STAGING TC-S09] surgical-edit:', editRes.status(), JSON.stringify(editBody));
      expect(editRes.status()).toBe(200);

      const subAfterEditRes = await request.get(`${API_URL}/api/subscription/current`, { headers: authHeaders });
      const subAfterEdit = (await subAfterEditRes.json()) as {
        creditsBalance?: number;
        addonCreditsBalance?: number;
        subscription?: { creditsBalance?: number; addonCreditsBalance?: number };
      };
      const creditsAfterEdit =
        (subAfterEdit.creditsBalance ?? subAfterEdit.subscription?.creditsBalance ?? 0) +
        (subAfterEdit.addonCreditsBalance ?? subAfterEdit.subscription?.addonCreditsBalance ?? 0);
      expect(creditsAfterGen - creditsAfterEdit).toBe(0);

      // Binary export contract
      const expRes = await request.get(
        `${API_URL}/api/thumbnails/${createdId}/export?width=1280&height=720&format=png`,
        { headers: authHeaders, timeout: 30_000 }
      );
      expect(expRes.status()).toBe(200);
      expect(expRes.headers()['content-type']).toContain('image/png');
      expect(expRes.headers()['x-content-type-options']).toBe('nosniff');
      expect(expRes.headers()['cache-control']).toContain('no-store');
      expect(expRes.headers()['content-security-policy']).toContain('sandbox');
      const expBuf = await expRes.body();
      expect(expBuf.subarray(0, 4)).toEqual(PNG_MAGIC);

      // Binary feed-mock contract
      const fmRes = await request.get(
        `${API_URL}/api/thumbnails/${createdId}/feed-mock?title=Staging+Smoke&duration=10:00`,
        { headers: authHeaders, timeout: 30_000 }
      );
      expect(fmRes.status()).toBe(200);
      expect(fmRes.headers()['content-type']).toContain('image/png');
      expect(fmRes.headers()['content-disposition']).toContain('attachment');
      expect(fmRes.headers()['x-content-type-options']).toBe('nosniff');
      expect(fmRes.headers()['cache-control']).toContain('no-store');
      expect(fmRes.headers()['content-security-policy']).toContain('sandbox');
      const fmBuf = await fmRes.body();
      expect(fmBuf.subarray(0, 4)).toEqual(PNG_MAGIC);
    } catch (err) {
      primaryError = err;
      throw err;
    } finally {
      if (createdId) {
        try {
          const delRes = await request.delete(`${API_URL}/api/thumbnails/${createdId}`, {
            headers: authHeaders,
          });
          console.log(`[STAGING TC-S09] cleanup DELETE ${createdId}: ${delRes.status()}`);
          if (!delRes.ok()) {
            const cleanupErr = new Error(
              `Failed to clean up staging thumbnail ${createdId}: HTTP ${delRes.status()}`
            );
            if (!primaryError) throw cleanupErr;
            console.error('[STAGING TC-S09] cleanup failure after primary error:', cleanupErr.message);
          }
        } catch (cleanupErr) {
          if (!primaryError) throw cleanupErr;
          console.error('[STAGING TC-S09] cleanup threw after primary error:', cleanupErr);
        }
      }
    }
  });

  test('TC-S10: wm_freetester persona enforces watermarked free tier', async ({ request }) => {
    test.skip(
      process.env.STAGING_RUN_FREE_TIER !== '1',
      'Set STAGING_RUN_FREE_TIER=1 to run the free-tier watermark persona check'
    );
    const loginRes = await request.post(`${API_URL}/api/auth/login`, {
      data: { identifier: FREE_TESTER.email, password: FREE_TESTER.password },
    });
    console.log('[STAGING TC-S10] wm_freetester login status:', loginRes.status());
    expect(loginRes.status()).toBe(200);
    const token = extractSetCookieHeader(loginRes.headersArray(), 'token');
    expect(token).toBeTruthy();

    const subRes = await request.get(`${API_URL}/api/subscription/current`, {
      headers: { Cookie: `token=${token}` },
    });
    expect(subRes.status()).toBe(200);
    const subBody = (await subRes.json()) as {
      planType?: string;
      watermarkFreeRemaining?: number;
      watermarkFreeTotal?: number;
      shouldWatermark?: boolean;
      subscription?: { planType?: string; shouldWatermark?: boolean };
    };
    console.log('[STAGING TC-S10] wm_freetester subscription:', JSON.stringify(subBody));
    expect(subBody.planType ?? subBody.subscription?.planType).toBe('free');
    expect(subBody.watermarkFreeTotal).toBe(1);
    expect(subBody.watermarkFreeRemaining).toBeGreaterThanOrEqual(0);
    expect(subBody.watermarkFreeRemaining).toBeLessThanOrEqual(1);
  });

  test('TC-S11a: RBAC isolation rejects tester1 on admin API & renders admin login page', async ({
    request,
    page,
  }) => {
    const userLogin = await request.post(`${API_URL}/api/auth/login`, {
      data: { identifier: TESTER1.email, password: TESTER1.password },
    });
    expect(userLogin.status()).toBe(200);
    const userToken = extractSetCookieHeader(userLogin.headersArray(), 'token');
    expect(userToken).toBeTruthy();

    const forbiddenRes = await request.get(`${API_URL}/api/admin/users`, {
      headers: { Cookie: `token=${userToken}` },
    });
    console.log('[STAGING TC-S11a] tester1 -> /api/admin/users:', forbiddenRes.status());
    expect([401, 403]).toContain(forbiddenRes.status());

    // Admin login page renders
    await page.goto(`${BASE_URL}/admin/login`, { waitUntil: 'domcontentloaded' });
    await expect(page.locator('input[type="email"], input[name="email"]').first()).toBeVisible({
      timeout: 15_000,
    });
  });

  test('TC-S11b: Admin API login succeeds', async ({ request }) => {
    test.fixme(
      true,
      'Deferred to Workstream #4: Railway staging /api/admin/auth/login currently returns 500'
    );
    const adminLogin = await request.post(`${API_URL}/api/admin/auth/login`, {
      data: { email: ADMIN_CREDS.email, password: ADMIN_CREDS.password },
    });
    console.log('[STAGING TC-S11b] admin login status:', adminLogin.status());
    expect(adminLogin.status()).toBe(200);
  });

  test('TC-S12: Polar sandbox checkout redirect via polartester (stopped before payment)', async ({
    page,
  }) => {
    test.fixme(
      true,
      'Deferred to Workstream #4: Railway staging /api/credits/purchase returns 500 and polartester lacks Subscription row'
    );
    let polarCheckoutUrl = '';
    let purchaseApiStatus = 0;

    page.on('response', async (res) => {
      if (res.url().includes('/api/credits/purchase') && res.request().method() === 'POST') {
        purchaseApiStatus = res.status();
        const body = (await res.json().catch(() => ({}))) as { url?: string; error?: string };
        console.log('[STAGING TC-S12] /api/credits/purchase:', purchaseApiStatus, JSON.stringify(body));
        if (body.url) polarCheckoutUrl = body.url;
      }
    });

    // Intercept redirect into sandbox.polar.sh so we verify the real checkout URL without submitting payment
    await page.route('https://sandbox.polar.sh/**', async (route) => {
      polarCheckoutUrl = polarCheckoutUrl || route.request().url();
      await route.fulfill({
        status: 200,
        contentType: 'text/html',
        body: '<html><body><h1>Polar Sandbox Redirect Verified</h1></body></html>',
      });
    });

    await loginViaUi(page, BASE_URL, POLAR_TESTER.email, POLAR_TESTER.password);
    await page.goto(`${BASE_URL}/dashboard/credits`, { waitUntil: 'domcontentloaded' });
    await expect(page.getByRole('heading', { name: /credits & usage/i })).toBeVisible({
      timeout: 15_000,
    });
    await expect(page.getByText('Starter Pack')).toBeVisible({ timeout: 10_000 });

    await page.getByRole('button', { name: /purchase/i }).first().click();
    await page.waitForURL(/sandbox\.polar\.sh/, { timeout: 20_000 });

    expect(purchaseApiStatus).toBe(200);
    expect(polarCheckoutUrl).toMatch(/^https:\/\/sandbox\.polar\.sh\//);
    console.log('[STAGING TC-S12] Verified Polar sandbox redirect:', polarCheckoutUrl);
  });
});
