import { expect, type Locator, type Page } from '@playwright/test';
import AxeBuilder from '@axe-core/playwright';
import sharp from 'sharp';

export const ONBOARDING_STORAGE_KEY = 'thumpiks_onboarding_prefs';
export const ONBOARDING_DISMISSED = JSON.stringify({
  quickEditOverlayEnabled: false,
  quickEditOverlayDismissed: true,
  quickEditOverlaySeen: true,
  dashboardTourSeen: true,
  editorTourSeen: true,
  tipsEnabled: false,
  spotlights: {},
});

export const RAIL_MODE_STORAGE_KEY = 'thumpiks_editor_rail_mode';
export const CHAT_MODE_STORAGE_KEY = 'thumpiks_editor_chat_mode';
export const LAYERS_STRIP_STORAGE_KEY = 'thumpiks_editor_layers_strip_open';
export const FLOATING_CHAT_POS_STORAGE_KEY = 'thumpiks_floating_ai_chat_pos';

export async function seedOnboardingDismissed(page: Page): Promise<void> {
  await page.addInitScript(
    ({ key, value }) => {
      try {
        window.localStorage.setItem(key, value);
      } catch {
        // Ignore storage restrictions
      }
    },
    { key: ONBOARDING_STORAGE_KEY, value: ONBOARDING_DISMISSED }
  );
}

export interface EditorStorageSeedOptions {
  railMode?: 'adaptive' | 'classic';
  chatMode?: 'floating' | 'docked';
  layersStripOpen?: boolean;
  editorMode?: 'simple' | 'pro';
  chatCollapsed?: boolean;
  editorState?: unknown;
  aiToolsState?: unknown;
  clearSession?: boolean;
}

export async function seedEditorStorage(
  page: Page,
  opts: EditorStorageSeedOptions = {}
): Promise<void> {
  await page.addInitScript(
    ({ onboardingKey, onboardingVal, railKey, chatKey, layersKey, options }) => {
      try {
        // Only apply initial seed once per tab so page.reload() tests real persistence
        const alreadySeeded = window.sessionStorage.getItem('__e2e_seeded__') === '1';
        window.localStorage.setItem(onboardingKey, onboardingVal);
        if (alreadySeeded) return;
        window.sessionStorage.setItem('__e2e_seeded__', '1');

        if (options.clearSession) {
          window.sessionStorage.clear();
          window.sessionStorage.setItem('__e2e_seeded__', '1');
        }
        if (options.railMode) {
          window.localStorage.setItem(railKey, options.railMode);
        }
        if (options.chatMode) {
          window.localStorage.setItem(chatKey, options.chatMode);
        }
        if (typeof options.layersStripOpen === 'boolean') {
          window.localStorage.setItem(layersKey, String(options.layersStripOpen));
        }
        if (options.editorMode) {
          window.localStorage.setItem('thumpiks_editor_mode', options.editorMode);
        }
        if (typeof options.chatCollapsed === 'boolean') {
          window.localStorage.setItem(
            'editor-chat-collapsed',
            String(options.chatCollapsed)
          );
        }
        if (options.editorState !== undefined) {
          window.sessionStorage.setItem(
            'thumpiks-editor-state',
            JSON.stringify(options.editorState)
          );
        }
        if (options.aiToolsState !== undefined) {
          window.sessionStorage.setItem(
            'thumpiks-ai-tools',
            JSON.stringify(options.aiToolsState)
          );
        }
      } catch {
        // Ignore storage restrictions
      }
    },
    {
      onboardingKey: ONBOARDING_STORAGE_KEY,
      onboardingVal: ONBOARDING_DISMISSED,
      railKey: RAIL_MODE_STORAGE_KEY,
      chatKey: CHAT_MODE_STORAGE_KEY,
      layersKey: LAYERS_STRIP_STORAGE_KEY,
      options: opts,
    }
  );
}

export async function createSyntheticPngBuffer(
  width: number,
  height: number,
  bg: { r: number; g: number; b: number; alpha?: number }
): Promise<Buffer> {
  return sharp({
    create: {
      width,
      height,
      channels: 4,
      background: { r: bg.r, g: bg.g, b: bg.b, alpha: bg.alpha ?? 1 },
    },
  })
    .png()
    .toBuffer();
}

export async function createSyntheticPngDataUri(
  width: number,
  height: number,
  bg: { r: number; g: number; b: number; alpha?: number }
): Promise<string> {
  const buf = await createSyntheticPngBuffer(width, height, bg);
  return `data:image/png;base64,${buf.toString('base64')}`;
}

export interface MockUser {
  id: string;
  email: string;
  username?: string;
  name: string;
  role?: string;
  emailVerified?: boolean;
}

export const DEFAULT_MOCK_USER: MockUser = {
  id: 'e2e-user-1',
  email: 'tester1@example.com',
  username: 'tester1',
  name: 'E2E Tester',
  role: 'USER',
  emailVerified: true,
};

export interface MockSubscription {
  id?: string;
  planType: 'free' | 'starter' | 'pro' | 'ultra_pro';
  status?: string;
  billingCycle?: string;
  creditsBalance: number;
  creditsUsed?: number;
  addonCreditsBalance?: number;
  addonCreditsUsed?: number;
  watermarkFreeExportsRemaining: number;
  periodStart?: string;
  periodEnd?: string;
}

export interface MockBaseApiOptions {
  authenticated?: boolean;
  user?: MockUser;
  subscription?: MockSubscription;
  customHandler?: (
    url: string,
    method: string,
    route: import('@playwright/test').Route
  ) => Promise<boolean>;
}

export async function mockBaseApiRoutes(
  page: Page,
  options: MockBaseApiOptions = {}
): Promise<void> {
  const authenticated = options.authenticated ?? true;
  const user = options.user ?? DEFAULT_MOCK_USER;
  const now = new Date();
  const nextMonth = new Date(now.getTime() + 30 * 24 * 60 * 60 * 1000);
  const subscription: MockSubscription = options.subscription ?? {
    id: 'sub-e2e-1',
    planType: 'ultra_pro',
    status: 'active',
    billingCycle: 'monthly',
    creditsBalance: 500,
    creditsUsed: 25,
    addonCreditsBalance: 100,
    addonCreditsUsed: 0,
    watermarkFreeExportsRemaining: 10,
    periodStart: now.toISOString(),
    periodEnd: nextMonth.toISOString(),
  };

  await page.route('**/api/**', async (route) => {
    const req = route.request();
    const url = req.url();
    const method = req.method();

    if (options.customHandler) {
      const handled = await options.customHandler(url, method, route);
      if (handled) return;
    }

    if (url.includes('/api/telemetry/client-events')) {
      await route.fulfill({
        status: 202,
        contentType: 'application/json',
        body: JSON.stringify({ success: true, accepted: 1 }),
      });
      return;
    }

    if (url.includes('/api/auth/me') || url.includes('/api/user/profile')) {
      if (!authenticated) {
        await route.fulfill({
          status: 401,
          contentType: 'application/json',
          body: JSON.stringify({ error: 'Authentication required' }),
        });
        return;
      }
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({ user }),
      });
      return;
    }

    if (url.includes('/api/auth/refresh')) {
      await route.fulfill({
        status: authenticated ? 200 : 401,
        contentType: 'application/json',
        body: JSON.stringify(authenticated ? { user } : { error: 'Unauthorized' }),
      });
      return;
    }

    if (url.includes('/api/subscription/pricing') || url.includes('/api/pricing')) {
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({
          phase: {
            id: 'beta',
            name: 'Beta',
            badge: 'Beta',
            discountPercentMonthly: 0,
            discountPercentAnnual: 0,
          },
          spotsLeft: null,
          spotsTotal: null,
          endsAt: null,
          plans: [
            {
              id: 'free',
              name: 'Free',
              description: 'Try before you subscribe',
              monthlyPrice: 0,
              annualPrice: 0,
              originalMonthlyPrice: 0,
              originalAnnualPrice: 0,
              hasDiscount: false,
              credits: 150,
              displayThumbnails: 5,
              popular: false,
              annualSavings: 0,
              features: {
                aiThumbnails: 150,
                resolution: '720p',
                watermark: true,
                watermarkFreeExports: 1,
                faceSwap: 3,
                abTesting: false,
                analytics: false,
                support: 'Community',
                frameExtractionsPerDay: 5,
                frameRegeneratesPerUrl: 1,
              },
            },
            {
              id: 'starter',
              name: 'Starter',
              description: 'Perfect for new creators',
              monthlyPrice: 19,
              annualPrice: 182,
              originalMonthlyPrice: 19,
              originalAnnualPrice: 182,
              hasDiscount: false,
              credits: 750,
              displayThumbnails: 50,
              popular: false,
              annualSavings: 46,
              features: {
                aiThumbnails: 750,
                resolution: '1080p HD',
                watermark: false,
                watermarkFreeExports: -1,
                faceSwap: 20,
                abTesting: 2,
                analytics: true,
                support: 'Email',
                frameExtractionsPerDay: 20,
                frameRegeneratesPerUrl: 3,
              },
            },
            {
              id: 'pro',
              name: 'Creator Pro',
              description: 'For serious YouTubers',
              monthlyPrice: 39,
              annualPrice: 374,
              originalMonthlyPrice: 39,
              originalAnnualPrice: 374,
              hasDiscount: false,
              credits: 3000,
              displayThumbnails: 200,
              popular: true,
              annualSavings: 94,
              features: {
                aiThumbnails: 3000,
                resolution: '4K Ultra HD',
                watermark: false,
                watermarkFreeExports: -1,
                faceSwap: 100,
                abTesting: true,
                analytics: true,
                support: 'Priority',
                frameExtractionsPerDay: -1,
                frameRegeneratesPerUrl: -1,
              },
            },
            {
              id: 'ultra_pro',
              name: 'Ultra Pro',
              description: 'For power creators',
              monthlyPrice: 79,
              annualPrice: 758,
              originalMonthlyPrice: 79,
              originalAnnualPrice: 758,
              hasDiscount: false,
              credits: 9000,
              displayThumbnails: 600,
              popular: false,
              annualSavings: 190,
              features: {
                aiThumbnails: 9000,
                resolution: '4K Ultra HD',
                watermark: false,
                watermarkFreeExports: -1,
                faceSwap: -1,
                abTesting: true,
                analytics: true,
                support: 'Dedicated',
                frameExtractionsPerDay: -1,
                frameRegeneratesPerUrl: -1,
              },
            },
          ],
          creditPacks: [
            { id: 'starter_pack', name: 'Starter Pack', credits: 300, price: 9 },
            { id: 'value_pack', name: 'Value Pack', credits: 600, price: 15, savings: 'Save $3', popular: true },
            { id: 'pro_pack', name: 'Pro Pack', credits: 1500, price: 35, savings: 'Save $10' },
            { id: 'ultra_pack', name: 'Ultra Pack', credits: 3000, price: 60, savings: 'Save $30' },
          ],
          faqs: [],
        }),
      });
      return;
    }

    if (url.includes('/api/subscription')) {
      if (!authenticated) {
        await route.fulfill({ status: 401, json: { error: 'Unauthorized' } });
        return;
      }
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({
          ...subscription,
          watermarkFreeRemaining: subscription.watermarkFreeExportsRemaining,
          watermarkFreeTotal: subscription.planType === 'free' ? 1 : -1,
        }),
      });
      return;
    }

    if (url.includes('/api/credits/transactions') || url.includes('/api/credits/balance')) {
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({
          subscription,
          balance: subscription.creditsBalance,
          addonBalance: subscription.addonCreditsBalance ?? 0,
          totalBalance:
            subscription.creditsBalance + (subscription.addonCreditsBalance ?? 0),
          transactions: [],
        }),
      });
      return;
    }

    if (url.includes('/api/projects')) {
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({
          projects: [
            {
              id: '11111111-1111-4111-8111-111111111111',
              name: 'E2E Default Project',
              thumbnails: [],
            },
          ],
        }),
      });
      return;
    }

    if (url.includes('/api/thumbnails/ai/models')) {
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({
          configured: true,
          tieredToolIds: ['upscale', 'generate-text'],
          tiers: {
            upscale: {
              toolId: 'upscale',
              defaultTierId: 'standard',
              tiers: [{ id: 'standard', label: 'Standard', credits: 8, isDefault: true }],
            },
            'generate-text': {
              toolId: 'generate-text',
              defaultTierId: 'flash',
              tiers: [
                { id: 'flash', label: 'Flash', credits: 1 },
                { id: 'pro', label: 'Pro', credits: 4 },
              ],
            },
          },
          flatTools: {
            'remove-bg': { toolId: 'remove-bg', credits: 4, modelLabel: 'RMBG 2.0', estimatedTime: '~4s' },
            enhance: { toolId: 'enhance', credits: 4, modelLabel: 'MAI-Image', estimatedTime: '~5s' },
            expand: { toolId: 'expand', credits: 10, modelLabel: 'FLUX Fill', estimatedTime: '~10s' },
            decompose: { toolId: 'decompose', credits: 14, modelLabel: 'Smart Decompose', estimatedTime: '~12s' },
            'decompose-multi': { toolId: 'decompose-multi', credits: 16, modelLabel: 'Multi Decompose', estimatedTime: '~15s' },
            'decompose-full': { toolId: 'decompose-full', credits: 18, modelLabel: 'Full Decompose', estimatedTime: '~16s' },
            'magic-grab': { toolId: 'magic-grab', credits: 12, modelLabel: 'Magic Grab', estimatedTime: '~10s' },
            'magic-grab-cutout': { toolId: 'magic-grab-cutout', credits: 3, modelLabel: 'Magic Grab Cutout', estimatedTime: '~4s' },
            'grab-text': { toolId: 'grab-text', credits: 10, modelLabel: 'Grab Text', estimatedTime: '~9s' },
            'grab-text-ocr': { toolId: 'grab-text-ocr', credits: 2, modelLabel: 'Grab Text OCR', estimatedTime: '~3s' },
            vision: { toolId: 'vision', credits: 2, modelLabel: 'Gemini Vision', estimatedTime: '~2s' },
          },
        }),
      });
      return;
    }

    if (url.includes('/api/notifications')) {
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({ notifications: [], unreadCount: 0, total: 0 }),
      });
      return;
    }

    if (url.includes('/api/thumbnails') && method === 'GET') {
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({ thumbnails: [], total: 0 }),
      });
      return;
    }

    if (url.includes('/api/analytics/stats')) {
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({
          thumbnailsCreated: 12,
          clickThroughRate: 6.4,
          templatesUsed: 3,
          totalViews: 4200,
          projectsCount: 2,
          recentActivity: 5,
        }),
      });
      return;
    }

    if (url.includes('/api/auth/device/verify')) {
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({
          status: 'pending',
          userCode: 'ABCD-EFGH',
          deviceName: 'ThumPiks CLI',
          deviceInfo: { os: 'win32', hostname: 'e2e-host', cliVersion: '1.0.0' },
          scopes: ['thumbnails:generate', 'thumbnails:read'],
          expiresAt: nextMonth.toISOString(),
          activeKeyCount: 1,
          maxActiveKeys: 10,
        }),
      });
      return;
    }

    if (url.includes('/api/reviews')) {
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({ reviews: [], averageRating: 0, total: 0 }),
      });
      return;
    }

    await route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({ ok: true }),
    });
  });
}

/**
 * Emulate prefers-reduced-transparency in Chromium via CDP.
 * Playwright's page.emulateMedia() does not support reducedTransparency.
 */
export async function setReducedTransparency(
  page: Page,
  value: 'reduce' | 'no-preference'
): Promise<void> {
  const cdp = await page.context().newCDPSession(page);
  await cdp.send('Emulation.setEmulatedMedia', {
    features: [{ name: 'prefers-reduced-transparency', value }],
  });
}

export async function dragHandleByDelta(
  page: Page,
  handle: Locator,
  dx: number,
  dy: number,
  steps = 8
): Promise<{ before: { x: number; y: number }; after: { x: number; y: number } }> {
  const box = await handle.boundingBox();
  if (!box) {
    throw new Error('Drag handle boundingBox() returned null');
  }
  const startX = box.x + box.width / 2;
  const startY = box.y + box.height / 2;
  await page.mouse.move(startX, startY);
  await page.mouse.down();
  await page.mouse.move(startX + dx, startY + dy, { steps });
  await page.mouse.up();
  await page.waitForTimeout(150);
  const afterBox = await handle.boundingBox();
  return {
    before: { x: box.x, y: box.y },
    after: afterBox ? { x: afterBox.x, y: afterBox.y } : { x: box.x + dx, y: box.y + dy },
  };
}

export async function runAxeWcagAudit(
  page: Page,
  options: { include?: string[]; exclude?: string[]; disableRules?: string[] } = {}
) {
  let builder = new AxeBuilder({ page }).withTags([
    'wcag2a',
    'wcag2aa',
    'wcag21a',
    'wcag21aa',
  ]);
  for (const inc of options.include ?? []) {
    builder = builder.include(inc);
  }
  for (const exc of options.exclude ?? []) {
    builder = builder.exclude(exc);
  }
  if (options.disableRules?.length) {
    builder = builder.disableRules(options.disableRules);
  }
  const results = await builder.analyze();
  const criticalOrSerious = results.violations.filter(
    (v) => v.impact === 'critical' || v.impact === 'serious'
  );
  return {
    violations: results.violations,
    criticalOrSerious,
    critical: results.violations.filter((v) => v.impact === 'critical'),
  };
}

export async function loginViaUi(
  page: Page,
  baseUrl: string,
  identifier: string,
  password: string
): Promise<void> {
  await seedOnboardingDismissed(page);
  await page.goto(`${baseUrl}/login`, { waitUntil: 'domcontentloaded' });
  await expect(
    page.getByRole('heading', { name: /sign in to your account/i })
  ).toBeVisible({ timeout: 15_000 });

  await page.getByRole('textbox', { name: /username or email/i }).fill(identifier);
  await page.getByRole('textbox', { name: /password/i }).fill(password);
  await page
    .locator('form')
    .getByRole('button', { name: 'Sign In', exact: true })
    .click();

  await page.waitForURL(/\/(dashboard|home)/, { timeout: 20_000 });
}

export async function logoutViaUi(page: Page): Promise<void> {
  const accountMenuBtn = page.getByRole('button', { name: 'Account menu' }).first();
  await expect(accountMenuBtn).toBeVisible({ timeout: 10_000 });
  await page.waitForTimeout(250);
  await accountMenuBtn.click();

  const initialLogoutBtn = page.getByRole('button', { name: 'Log out' }).first();
  await expect(initialLogoutBtn).toBeVisible({ timeout: 5_000 });
  await initialLogoutBtn.click();

  // Confirm 2-step logout ("Are you sure?" -> "Log out")
  await expect(page.getByText('Are you sure?')).toBeVisible({ timeout: 5_000 });
  const confirmLogoutBtn = page.getByRole('button', { name: /log out|retry/i }).last();
  await confirmLogoutBtn.click();

  await page.waitForURL(/\/(login|\/?)$/, { timeout: 15_000 });
}

export const PNG_MAGIC = Buffer.from([0x89, 0x50, 0x4e, 0x47]);
