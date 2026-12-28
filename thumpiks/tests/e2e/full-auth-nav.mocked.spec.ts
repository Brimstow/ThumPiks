import { test, expect } from '@playwright/test';
import {
  DEFAULT_MOCK_USER,
  loginViaUi,
  logoutViaUi,
  mockBaseApiRoutes,
  runAxeWcagAudit,
  seedOnboardingDismissed,
} from './helpers/e2e-utils';

const BASE_URL = process.env.BASE_URL || 'http://localhost:8556';

test.describe('Track A — Auth, Protected Routes & Navigation', { tag: '@ci-mocked' }, () => {
  test('TC-A01: valid email login uses form-scoped submit and redirects to dashboard', async ({ page }) => {
    let loginPayload: Record<string, unknown> | null = null;
    await mockBaseApiRoutes(page, {
      authenticated: true,
      customHandler: async (url, method, route) => {
        if (url.includes('/api/auth/login') && method === 'POST') {
          loginPayload = JSON.parse(route.request().postData() || '{}') as Record<string, unknown>;
          await route.fulfill({
            status: 200,
            json: { user: DEFAULT_MOCK_USER },
          });
          return true;
        }
        return false;
      },
    });

    await loginViaUi(page, BASE_URL, 'tester1@example.com', 'Test123!');
    expect(page.url()).toMatch(/\/(dashboard|home)/);
    expect(loginPayload).toBeTruthy();
  });

  test('TC-A02: valid username login redirects to dashboard', async ({ page }) => {
    await mockBaseApiRoutes(page, {
      authenticated: true,
      customHandler: async (url, method, route) => {
        if (url.includes('/api/auth/login') && method === 'POST') {
          await route.fulfill({ status: 200, json: { user: DEFAULT_MOCK_USER } });
          return true;
        }
        return false;
      },
    });

    await loginViaUi(page, BASE_URL, 'tester1', 'Test123!');
    expect(page.url()).toMatch(/\/(dashboard|home)/);
  });

  test('TC-A03: invalid credentials show error and empty submit stays on /login', async ({ page }) => {
    await mockBaseApiRoutes(page, {
      authenticated: false,
      customHandler: async (url, method, route) => {
        if (url.includes('/api/auth/login') && method === 'POST') {
          await route.fulfill({
            status: 401,
            json: { error: 'Invalid credentials' },
          });
          return true;
        }
        return false;
      },
    });

    await seedOnboardingDismissed(page);
    await page.goto(`${BASE_URL}/login`, { waitUntil: 'domcontentloaded' });
    await expect(page.getByRole('heading', { name: /sign in to your account/i })).toBeVisible();

    // Empty submit stays on /login
    await page.locator('form').getByRole('button', { name: 'Sign In', exact: true }).click();
    await expect(page).toHaveURL(/\/login/);

    // Invalid creds show error
    await page.getByRole('textbox', { name: /username or email/i }).fill('wrong@example.com');
    await page.getByRole('textbox', { name: /password/i }).fill('BadPass123!');
    await page.locator('form').getByRole('button', { name: 'Sign In', exact: true }).click();
    await expect(page.locator('text=/invalid|incorrect|error|failed/i').first()).toBeVisible({
      timeout: 8_000,
    });
    await expect(page).toHaveURL(/\/login/);
  });

  test('TC-A04: unauthenticated access to protected routes redirects to /login', async ({ page }) => {
    await mockBaseApiRoutes(page, { authenticated: false });
    await seedOnboardingDismissed(page);

    for (const routePath of ['/dashboard/create', '/dashboard/editor', '/studio/test-1']) {
      await page.goto(`${BASE_URL}${routePath}`, { waitUntil: 'domcontentloaded' });
      await expect(page).toHaveURL(/\/login(?:\?.*)?$/, { timeout: 10_000 });
      await expect(
        page.getByRole('heading', { name: /sign in to your account/i })
      ).toBeVisible();
    }
  });

  test('TC-A05: register and forgot-password links navigate cleanly', async ({ page }) => {
    await mockBaseApiRoutes(page, { authenticated: false });
    await seedOnboardingDismissed(page);

    await page.goto(`${BASE_URL}/login`, { waitUntil: 'domcontentloaded' });
    await page.getByText(/create account/i).click();
    await expect(page).toHaveURL(/\/register/, { timeout: 10_000 });

    await page.goto(`${BASE_URL}/login`, { waitUntil: 'domcontentloaded' });
    await page.getByText(/forgot password/i).click();
    await expect(page).toHaveURL(/\/forgot-password/, { timeout: 10_000 });
  });

  test('TC-A06: deterministic 2-step AccountDropdown logout fails if missing', async ({ page }) => {
    let authed = true;
    await mockBaseApiRoutes(page, {
      authenticated: true,
      customHandler: async (url, method, route) => {
        if (url.includes('/api/auth/me') || url.includes('/api/user/profile')) {
          await route.fulfill(
            authed
              ? { status: 200, json: { user: DEFAULT_MOCK_USER } }
              : { status: 401, json: { error: 'Unauthorized' } }
          );
          return true;
        }
        if (url.includes('/api/auth/logout') && method === 'POST') {
          authed = false;
          await route.fulfill({ status: 200, json: { ok: true } });
          return true;
        }
        return false;
      },
    });

    await seedOnboardingDismissed(page);
    await page.goto(`${BASE_URL}/dashboard/create`, { waitUntil: 'domcontentloaded' });
    await expect(page.getByRole('button', { name: 'Account menu' })).toBeVisible({ timeout: 15_000 });

    await logoutViaUi(page);
    expect(authed).toBe(false);

    // Confirm protected route redirects after logout
    await page.goto(`${BASE_URL}/dashboard/create`, { waitUntil: 'domcontentloaded' });
    await expect(page).toHaveURL(/\/login(?:\?.*)?$/, { timeout: 10_000 });
  });

  test('TC-A07 & TC-A10: core dashboard routes load with zero pageerror and no error boundary', async ({
    page,
  }) => {
    const errors: string[] = [];
    page.on('pageerror', (err) => errors.push(err.message));

    await mockBaseApiRoutes(page, { authenticated: true });
    await seedOnboardingDismissed(page);

    const routes = [
      '/dashboard/create',
      '/dashboard/create-plus',
      '/dashboard/thumbnails',
      '/dashboard/projects',
      '/dashboard/credits',
      '/dashboard/pricing',
      '/dashboard/account',
      '/cli/authorize?user_code=ABCD-EFGH',
    ];

    for (const r of routes) {
      await page.goto(`${BASE_URL}${r}`, { waitUntil: 'domcontentloaded' });
      await expect(page.locator('#root')).not.toBeEmpty({ timeout: 10_000 });
      await page.waitForTimeout(300);
      const body = (await page.textContent('body')) || '';
      expect(body).not.toMatch(/internal server error|something went wrong/i);
    }

    expect(errors).toEqual([]);
  });

  test('TC-A09: public pages load cleanly without auth redirect', async ({ page }) => {
    const errors: string[] = [];
    page.on('pageerror', (err) => errors.push(err.message));

    await mockBaseApiRoutes(page, { authenticated: false });
    await seedOnboardingDismissed(page);

    for (const pub of ['/', '/features', '/reviews']) {
      await page.goto(`${BASE_URL}${pub}`, { waitUntil: 'domcontentloaded' });
      await expect(page.locator('#root')).not.toBeEmpty({ timeout: 10_000 });
      expect(page.url()).not.toContain('/login');
    }

    expect(errors).toEqual([]);
  });

  test('A11y: axe-core WCAG 2.1 AA audit on /login and /dashboard/create', async ({ page }) => {
    await mockBaseApiRoutes(page, { authenticated: false });
    await seedOnboardingDismissed(page);
    await page.goto(`${BASE_URL}/login`, { waitUntil: 'domcontentloaded' });
    await expect(page.getByRole('heading', { name: /sign in to your account/i })).toBeVisible();

    const loginAxe = await runAxeWcagAudit(page);
    if (loginAxe.violations.length > 0) {
      console.log(
        '[AXE /login violations]',
        loginAxe.violations.map((v) => `${v.impact}: ${v.id} (${v.nodes.length})`)
      );
    }
    expect(loginAxe.critical, `Critical a11y violations on /login: ${JSON.stringify(loginAxe.critical.map(v => v.id))}`).toHaveLength(0);

    await page.unrouteAll({ behavior: 'ignoreErrors' });
    await mockBaseApiRoutes(page, { authenticated: true });
    await page.goto(`${BASE_URL}/dashboard/create`, { waitUntil: 'domcontentloaded' });
    await expect(page.getByRole('button', { name: 'Account menu' })).toBeVisible({ timeout: 15_000 });

    const dashAxe = await runAxeWcagAudit(page);
    if (dashAxe.violations.length > 0) {
      console.log(
        '[AXE /dashboard/create violations]',
        dashAxe.violations.map((v) => `${v.impact}: ${v.id} (${v.nodes.length})`)
      );
    }
    expect(dashAxe.critical, `Critical a11y violations on /dashboard/create: ${JSON.stringify(dashAxe.critical.map(v => v.id))}`).toHaveLength(0);
  });
});
