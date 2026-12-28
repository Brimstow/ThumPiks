import { test, expect, type Page } from '@playwright/test';
import sharp from 'sharp';
import * as fs from 'fs';
import * as path from 'path';

const BASE_URL = process.env.BASE_URL || 'http://localhost:8556';
const SCREENSHOT_DIR = path.resolve(process.cwd(), 'test-results', 'editor-framing');

const ONBOARDING_STORAGE_KEY = 'thumpiks_onboarding_prefs';
const ONBOARDING_DISMISSED = JSON.stringify({
  quickEditOverlayEnabled: false,
  quickEditOverlayDismissed: true,
  quickEditOverlaySeen: true,
  dashboardTourSeen: true,
  editorTourSeen: true,
  tipsEnabled: false,
  spotlights: {},
});

let landscapeUrl = '';
let portraitUrl = '';

async function buildCornerMarkedImage(w: number, h: number, bg: { r: number; g: number; b: number }) {
  const mark = Math.max(40, Math.round(Math.min(w, h) * 0.08));
  const buf = await sharp({
    create: { width: w, height: h, channels: 4, background: { ...bg, alpha: 1 } },
  })
    .composite([
      // Crisp bright border frame + 4 distinct color corner squares
      { input: await sharp({ create: { width: w, height: 10, channels: 4, background: { r: 255, g: 255, b: 255, alpha: 1 } } }).png().toBuffer(), left: 0, top: 0 },
      { input: await sharp({ create: { width: w, height: 10, channels: 4, background: { r: 255, g: 255, b: 255, alpha: 1 } } }).png().toBuffer(), left: 0, top: h - 10 },
      { input: await sharp({ create: { width: 10, height: h, channels: 4, background: { r: 255, g: 255, b: 255, alpha: 1 } } }).png().toBuffer(), left: 0, top: 0 },
      { input: await sharp({ create: { width: 10, height: h, channels: 4, background: { r: 255, g: 255, b: 255, alpha: 1 } } }).png().toBuffer(), left: w - 10, top: 0 },
      // TL red, TR green, BL yellow, BR cyan
      { input: await sharp({ create: { width: mark, height: mark, channels: 4, background: { r: 239, g: 68, b: 68, alpha: 1 } } }).png().toBuffer(), left: 10, top: 10 },
      { input: await sharp({ create: { width: mark, height: mark, channels: 4, background: { r: 34, g: 197, b: 94, alpha: 1 } } }).png().toBuffer(), left: w - mark - 10, top: 10 },
      { input: await sharp({ create: { width: mark, height: mark, channels: 4, background: { r: 234, g: 179, b: 8, alpha: 1 } } }).png().toBuffer(), left: 10, top: h - mark - 10 },
      { input: await sharp({ create: { width: mark, height: mark, channels: 4, background: { r: 6, g: 182, b: 212, alpha: 1 } } }).png().toBuffer(), left: w - mark - 10, top: h - mark - 10 },
      // Center orange circle/square marker
      { input: await sharp({ create: { width: Math.round(mark * 2), height: Math.round(mark * 2), channels: 4, background: { r: 249, g: 115, b: 22, alpha: 1 } } }).png().toBuffer(), left: Math.round(w / 2 - mark), top: Math.round(h / 2 - mark) },
    ])
    .png()
    .toBuffer();

  return `data:image/png;base64,${buf.toString('base64')}`;
}

test.beforeAll(async () => {
  fs.mkdirSync(SCREENSHOT_DIR, { recursive: true });
  landscapeUrl = await buildCornerMarkedImage(1280, 720, { r: 24, g: 38, b: 68 });
  portraitUrl = await buildCornerMarkedImage(1080, 1920, { r: 44, g: 24, b: 68 });
});

async function setupRoutes(page: Page) {
  await page.addInitScript(({ key, val }) => {
    window.localStorage.setItem(key, val);
    window.sessionStorage.clear();
  }, { key: ONBOARDING_STORAGE_KEY, val: ONBOARDING_DISMISSED });

  await page.route('**/api/**', async route => {
    const url = route.request().url();
    if (url.includes('/api/user/profile') || url.includes('/auth/me')) {
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({
          user: { id: 'e2e-user', email: 'e2e@example.com', name: 'E2E User', role: 'USER', emailVerified: true },
        }),
      });
      return;
    }
    if (url.includes('/subscription')) {
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({
          subscription: { planType: 'pro', creditsBalance: 500, watermarkFreeExportsRemaining: 10 },
          shouldWatermark: false,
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
    if (url.includes('/api/thumbnails/landscape-1')) {
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({
          thumbnail: {
            id: 'landscape-1',
            title: 'Corner Marked Landscape',
            imageUrl: landscapeUrl,
            parameters: {},
          },
        }),
      });
      return;
    }
    if (url.includes('/api/thumbnails/portrait-1')) {
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({
          thumbnail: {
            id: 'portrait-1',
            title: 'Corner Marked Portrait',
            imageUrl: portraitUrl,
            parameters: {},
          },
        }),
      });
      return;
    }
    await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({}) });
  });
}

test('editor opens landscape and portrait thumbnails fully with full-height viewport and auto-fit zoom', { tag: '@ci-mocked' }, async ({ page }) => {
  await page.setViewportSize({ width: 1600, height: 960 });
  await setupRoutes(page);

  // 1) Landscape 1280x720
  await page.goto(`${BASE_URL}/studio/landscape-1`, { waitUntil: 'domcontentloaded' });
  await expect(page.getByText('1280 × 720')).toBeVisible({ timeout: 15000 });
  await expect(page.getByText('Background')).toBeVisible();
  await page.waitForTimeout(400);

  const landscapeMetrics = await page.evaluate(() => {
    const vp = document.querySelector('.canvas-viewport')?.getBoundingClientRect();
    const controls = document.querySelector('.canvas-controls')?.getBoundingClientRect();
    const wrapper = document.querySelector('.canvas-wrapper')?.getBoundingClientRect();
    const zoomText = document.querySelector('.zoom-control__value')?.textContent?.trim();
    return { vp, controls, wrapper, zoomText, vh: window.innerHeight };
  });

  // Canvas viewport fills nearly the entire height (header 48 + controls 32 = 80px overhead)
  expect(landscapeMetrics.vp!.height).toBeGreaterThan(800);
  // Controls bar sits pinned at the bottom of the screen (within 4px of vh)
  expect(Math.abs(landscapeMetrics.controls!.bottom - landscapeMetrics.vh)).toBeLessThan(4);
  // Auto-fit zoom on 1600x960 for 1280x720 should be well above old hardcoded 50%
  const zoomPct = parseInt(landscapeMetrics.zoomText || '0', 10);
  expect(zoomPct).toBeGreaterThan(70);

  await page.screenshot({ path: path.join(SCREENSHOT_DIR, '01-landscape-1280x720.png') });

  // 2) Portrait 1080x1920
  await page.goto(`${BASE_URL}/studio/portrait-1`, { waitUntil: 'domcontentloaded' });
  await expect(page.getByText('1080 × 1920')).toBeVisible({ timeout: 15000 });
  await page.waitForTimeout(400);

  const portraitMetrics = await page.evaluate(() => {
    const vp = document.querySelector('.canvas-viewport')?.getBoundingClientRect();
    const wrapper = document.querySelector('.canvas-wrapper')?.getBoundingClientRect();
    const zoomText = document.querySelector('.zoom-control__value')?.textContent?.trim();
    return { vp, wrapper, zoomText };
  });

  expect(portraitMetrics.wrapper!.height).toBeLessThanOrEqual(portraitMetrics.vp!.height);
  expect(portraitMetrics.wrapper!.width).toBeLessThanOrEqual(portraitMetrics.vp!.width);
  expect(parseInt(portraitMetrics.zoomText || '0', 10)).toBeLessThan(60);

  await page.screenshot({ path: path.join(SCREENSHOT_DIR, '02-portrait-1080x1920.png') });
});

test('both floating toolbars sit clear of canvas/Ask AI, drag smoothly, and snap back on double-click', { tag: '@ci-mocked' }, async ({ page }) => {
  await page.setViewportSize({ width: 1600, height: 960 });
  await setupRoutes(page);

  await page.goto(`${BASE_URL}/studio/landscape-1`, { waitUntil: 'domcontentloaded' });
  await expect(page.getByText('1280 × 720')).toBeVisible({ timeout: 15000 });
  await expect(page.getByText('Background')).toBeVisible();
  await page.waitForTimeout(400);

  // Select Background layer from Layers panel
  await page.getByText('Background').first().click();
  await expect(page.locator('.contextual-toolbar')).toBeVisible();
  await expect(page.locator('.floating-toolbar')).toBeVisible();
  await page.waitForTimeout(300);

  const rects = await page.evaluate(() => {
    const get = (sel: string) => {
      const el = document.querySelector(sel);
      if (!el) return null;
      const r = el.getBoundingClientRect();
      return { left: r.left, top: r.top, right: r.right, bottom: r.bottom, width: r.width, height: r.height };
    };
    return {
      canvas: get('.canvas-wrapper'),
      ctx: get('.contextual-toolbar'),
      flt: get('.floating-toolbar'),
      askAi: get('.ai-command-trigger'),
      controls: get('.canvas-controls'),
    };
  });

  const overlaps = (a: { left: number; top: number; right: number; bottom: number }, b: { left: number; top: number; right: number; bottom: number }) =>
    !(a.right <= b.left || a.left >= b.right || a.bottom <= b.top || a.top >= b.bottom);

  expect(rects.ctx).not.toBeNull();
  expect(rects.flt).not.toBeNull();
  expect(rects.canvas).not.toBeNull();
  expect(rects.askAi).not.toBeNull();
  expect(rects.controls).not.toBeNull();

  // Neither toolbar should overlap each other, Ask AI, or the bottom controls bar
  expect(overlaps(rects.ctx!, rects.flt!)).toBe(false);
  expect(overlaps(rects.ctx!, rects.controls!)).toBe(false);
  expect(overlaps(rects.flt!, rects.askAi!)).toBe(false);
  // Contextual toolbar sits below the rendered canvas
  expect(rects.ctx!.top).toBeGreaterThanOrEqual(rects.canvas!.bottom - 1);

  await page.screenshot({ path: path.join(SCREENSHOT_DIR, '03-both-toolbars-default.png') });

  // Drag ContextualToolbar via its grip handle
  const handle = page.getByRole('button', { name: /Drag contextual toolbar/i });
  const hb = (await handle.boundingBox())!;
  const beforeTop = rects.ctx!.top;
  await page.mouse.move(hb.x + hb.width / 2, hb.y + hb.height / 2);
  await page.mouse.down();
  await page.mouse.move(hb.x + hb.width / 2 - 140, hb.y + hb.height / 2 - 220, { steps: 6 });
  await page.mouse.up();
  await page.waitForTimeout(200);

  const afterDragTop = (await page.locator('.contextual-toolbar').boundingBox())!.y;
  expect(afterDragTop).toBeLessThan(beforeTop - 100);
  await page.screenshot({ path: path.join(SCREENSHOT_DIR, '04-toolbar-dragged.png') });

  // Double-click grip handle to snap back below canvas
  const handleAfter = (await handle.boundingBox())!;
  await page.mouse.dblclick(handleAfter.x + handleAfter.width / 2, handleAfter.y + handleAfter.height / 2);
  await page.waitForTimeout(200);
  const resetTop = (await page.locator('.contextual-toolbar').boundingBox())!.y;
  expect(Math.abs(resetTop - beforeTop)).toBeLessThan(4);
});

test('TC-A28: switching between documents enforces documentId store isolation', { tag: '@ci-mocked' }, async ({ page }) => {
  await page.setViewportSize({ width: 1600, height: 960 });
  await setupRoutes(page);

  await page.goto(`${BASE_URL}/studio/landscape-1`, { waitUntil: 'domcontentloaded' });
  await expect(page.getByText('1280 × 720')).toBeVisible({ timeout: 15000 });
  await page.getByText('Background').first().click();

  // Navigate to portrait-1 -> must hydrate cleanly with 1080x1920 and zero stale landscape state
  await page.goto(`${BASE_URL}/studio/portrait-1`, { waitUntil: 'domcontentloaded' });
  await expect(page.getByText('1080 × 1920')).toBeVisible({ timeout: 15000 });
  await expect(page.getByText('1280 × 720')).toBeHidden();
});
