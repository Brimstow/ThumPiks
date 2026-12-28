import { test, expect, Page } from '@playwright/test';
import { logoutViaUi, seedOnboardingDismissed } from './helpers/e2e-utils';

/**
 * E2E Test Suite: Authentication Flow
 *
 * Covers:
 *   1. Login with valid credentials
 *   2. Login with invalid credentials (error handling)
 *   3. Login form validation
 *   4. Registration page loads and form validation
 *   5. Forgot password page loads
 *   6. Logout flow
 *   7. Protected route redirect (unauthenticated access)
 *
 * Run:
 *   npx playwright test tests/e2e/auth-flow.spec.ts --project=chromium-headless
 */

const BASE_URL = process.env.BASE_URL || 'http://localhost:8556';

const TEST_USER = {
  username: 'tester1',
  email: 'tester1@example.com',
  password: 'Test123!',
};

// ─── 1. Login Flow ───────────────────────────────────────────

test.describe('Authentication — Login', () => {
  test('renders login page with form elements', async ({ page }) => {
    await page.goto(`${BASE_URL}/login`);
    await page.waitForLoadState('domcontentloaded');

    await expect(page.locator('h2:has-text("Sign in to your account")')).toBeVisible();
    await expect(page.getByRole('textbox', { name: 'Username or Email *' })).toBeVisible();
    await expect(page.getByRole('textbox', { name: 'Password *' })).toBeVisible();
    await expect(page.locator('form').getByRole('button', { name: 'Sign In', exact: true })).toBeVisible();
  });

  test('shows Google OAuth sign-in option', async ({ page }) => {
    await page.goto(`${BASE_URL}/login`);
    await page.waitForLoadState('domcontentloaded');

    await expect(page.getByRole('button', { name: /Sign in with Google/i })).toBeVisible();
  });

  test('shows link to registration page', async ({ page }) => {
    await page.goto(`${BASE_URL}/login`);
    await page.waitForLoadState('domcontentloaded');

    await expect(page.locator('text=/Create account/i')).toBeVisible();
  });

  test('shows link to forgot password', async ({ page }) => {
    await page.goto(`${BASE_URL}/login`);
    await page.waitForLoadState('domcontentloaded');

    await expect(page.locator('text=/Forgot password/i')).toBeVisible();
  });

  test('successful login redirects to dashboard', async ({ page }) => {
    await page.goto(`${BASE_URL}/login`);
    await page.waitForLoadState('domcontentloaded');
    await page.waitForSelector('h2:has-text("Sign in to your account")', { timeout: 10000 });

    await page.getByRole('textbox', { name: 'Username or Email *' }).fill(TEST_USER.email);
    await page.getByRole('textbox', { name: 'Password *' }).fill(TEST_USER.password);
    await page.locator('form').getByRole('button', { name: 'Sign In', exact: true }).click();

    await page.waitForURL(/\/(dashboard|home)/, { timeout: 10000 });
    expect(page.url()).toMatch(/\/(dashboard|home)/);
  });

  test('login with username also works', async ({ page }) => {
    await page.goto(`${BASE_URL}/login`);
    await page.waitForLoadState('domcontentloaded');
    await page.waitForSelector('h2:has-text("Sign in to your account")', { timeout: 10000 });

    await page.getByRole('textbox', { name: 'Username or Email *' }).fill(TEST_USER.username);
    await page.getByRole('textbox', { name: 'Password *' }).fill(TEST_USER.password);
    await page.locator('form').getByRole('button', { name: 'Sign In', exact: true }).click();

    await page.waitForURL(/\/(dashboard|home)/, { timeout: 10000 });
    expect(page.url()).toMatch(/\/(dashboard|home)/);
  });

  test('invalid credentials show error message', async ({ page }) => {
    await page.goto(`${BASE_URL}/login`);
    await page.waitForLoadState('domcontentloaded');
    await page.waitForSelector('h2:has-text("Sign in to your account")', { timeout: 10000 });

    await page.getByRole('textbox', { name: 'Username or Email *' }).fill('wronguser@example.com');
    await page.getByRole('textbox', { name: 'Password *' }).fill('WrongPassword123!');
    await page.locator('form').getByRole('button', { name: 'Sign In', exact: true }).click();

    // Should show error message and stay on login page
    await expect(page.locator('text=/invalid|incorrect|error|failed/i')).toBeVisible({ timeout: 5000 });
    expect(page.url()).toContain('/login');
  });

  test('empty form submission shows validation', async ({ page }) => {
    await page.goto(`${BASE_URL}/login`);
    await page.waitForLoadState('domcontentloaded');
    await page.waitForSelector('h2:has-text("Sign in to your account")', { timeout: 10000 });

    // Click sign in without filling fields
    await page.locator('form').getByRole('button', { name: 'Sign In', exact: true }).click();

    // Should remain on login page (form validation prevents submission)
    await page.waitForTimeout(1000);
    expect(page.url()).toContain('/login');
  });
});

// ─── 2. Registration Page ────────────────────────────────────

test.describe('Authentication — Registration', () => {
  test('renders registration page with form elements', async ({ page }) => {
    await page.goto(`${BASE_URL}/register`);
    await page.waitForLoadState('domcontentloaded');

    // Verify registration form exists
    await expect(page.locator('text=/Create.*account|Sign up|Register/i').first()).toBeVisible({ timeout: 10000 });
  });

  test('navigating from login to register works', async ({ page }) => {
    await page.goto(`${BASE_URL}/login`);
    await page.waitForLoadState('domcontentloaded');

    await page.locator('text=/Create account/i').click();
    await page.waitForURL(/\/register/, { timeout: 10000 });
  });
});

// ─── 3. Forgot Password ─────────────────────────────────────

test.describe('Authentication — Forgot Password', () => {
  test('renders forgot password page', async ({ page }) => {
    await page.goto(`${BASE_URL}/forgot-password`);
    await page.waitForLoadState('domcontentloaded');

    // Should show a form to enter email
    await expect(page.locator('text=/forgot|reset|password/i').first()).toBeVisible({ timeout: 10000 });
  });

  test('navigating from login to forgot password works', async ({ page }) => {
    await page.goto(`${BASE_URL}/login`);
    await page.waitForLoadState('domcontentloaded');

    await page.locator('text=/Forgot password/i').click();
    await page.waitForURL(/\/forgot-password/, { timeout: 10000 });
  });
});

// ─── 4. Protected Routes ─────────────────────────────────────

test.describe('Authentication — Protected Routes', () => {
  test('unauthenticated access to /dashboard redirects to login', async ({ page }) => {
    await page.goto(`${BASE_URL}/dashboard`);
    await expect(page).toHaveURL(/\/login(?:\?.*)?$/, { timeout: 10000 });
    await expect(
      page.getByRole('heading', { name: 'Sign in to your account' })
    ).toBeVisible({ timeout: 10000 });
  });

  test('unauthenticated access to /dashboard/editor redirects to login', async ({ page }) => {
    await page.goto(`${BASE_URL}/dashboard/editor`);
    await expect(page).toHaveURL(/\/login(?:\?.*)?$/, { timeout: 10000 });
    await expect(
      page.getByRole('heading', { name: 'Sign in to your account' })
    ).toBeVisible({ timeout: 10000 });
  });
});

// ─── 5. Logout ───────────────────────────────────────────────

test.describe('Authentication — Logout', () => {
  test('user can log out from dashboard', async ({ page }) => {
    await seedOnboardingDismissed(page);
    // Login first
    await page.goto(`${BASE_URL}/login`, { waitUntil: 'domcontentloaded' });
    await page.waitForSelector('h2:has-text("Sign in to your account")', { timeout: 10000 });

    await page.getByRole('textbox', { name: 'Username or Email *' }).fill(TEST_USER.email);
    await page.getByRole('textbox', { name: 'Password *' }).fill(TEST_USER.password);
    await page.locator('form').getByRole('button', { name: 'Sign In', exact: true }).click();
    await page.waitForURL(/\/(dashboard|home)/, { timeout: 10000 });

    // Deterministic 2-step AccountDropdown logout (fails if control missing)
    await logoutViaUi(page);

    // Confirm protected route redirects after logout
    await page.goto(`${BASE_URL}/dashboard/create`, { waitUntil: 'domcontentloaded' });
    await expect(page).toHaveURL(/\/login(?:\?.*)?$/, { timeout: 10000 });
  });
});
