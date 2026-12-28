import { test, expect, type Page } from '@playwright/test';
import * as fs from 'fs';
import * as path from 'path';

/**
 * Visual Showcase & E2E Regression Suite for ThumPiks Canvas Editor Enhancements
 *
 * Uses the auth-free /test-studio route with stubbed /api/** responses so all
 * new Canvas 2D features play out visibly in headed Chromium:
 *   1. Simple / Pro mode + Feed Preview visibility
 *   2. YouTube Typography Presets, Highlight Word, Curve Slider, Warps & 7:1 Scrim
 *   3. Cutout Sticker Outline, Glow, Rim Light, UI Card, Built-in SVG Logo & Callouts
 *   4. Direct Manipulation (Select drag, corner resize scaling fontSize, rotation handle)
 *   5. Live YouTube Feed Preview (168x94 & 320x180, Dark/Light, truncation, squint, collision)
 *
 * Run headed:
 *   npx playwright test tests/e2e/canvas-editor-enhancements.spec.ts --project=chromium --workers=1
 */

const BASE_URL = process.env.BASE_URL || 'http://localhost:8556';
const SCREENSHOT_DIR = path.resolve(process.cwd(), 'test-results', 'visual-showcase');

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

test.beforeAll(() => {
  fs.mkdirSync(SCREENSHOT_DIR, { recursive: true });
});

async function setupStudioPage(page: Page) {
  await page.setViewportSize({ width: 1600, height: 960 });

  // Stub backend API calls so /test-studio runs smoothly without a live backend
  await page.route('**/api/**', async (route) => {
    const url = route.request().url();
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
    if (url.includes('/auth/me')) {
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({ user: null }),
      });
      return;
    }
    await route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({ ok: true }),
    });
  });

  // Start each test with a fresh canvas and dismissed onboarding overlay
  await page.addInitScript(
    (args) => {
      try {
        sessionStorage.removeItem('thumpiks-editor-state');
        localStorage.setItem(args.key, args.value);
        localStorage.setItem('thumpiks_editor_rail_mode', 'classic');
        localStorage.setItem('thumpiks_editor_chat_mode', 'docked');
        localStorage.setItem('editor-chat-collapsed', 'true');
      } catch {
        // Ignore storage restrictions
      }
    },
    { key: ONBOARDING_STORAGE_KEY, value: ONBOARDING_DISMISSED }
  );

  await page.goto(`${BASE_URL}/test-studio`, { waitUntil: 'domcontentloaded' });
  await page.waitForSelector('h1:has-text("Thumbnail Studio")', { timeout: 15_000 });
  await page.waitForSelector('.canvas-wrapper canvas', { timeout: 10_000 });
  await page.waitForSelector('.tools-panel', { timeout: 10_000 });

  // Fit canvas to viewport for clear visual inspection
  const fitBtn = page.locator('button[title*="Fit"], button:has-text("Fit")').first();
  if (await fitBtn.isVisible().catch(() => false)) {
    await fitBtn.click().catch(() => {});
  }
}

async function getCanvasGeometry(page: Page) {
  const canvas = page.locator('.canvas-wrapper canvas').first();
  const rect = await canvas.boundingBox();
  if (!rect) throw new Error('Main canvas bounding box not found');
  const dims = await canvas.evaluate((el) => {
    const c = el as HTMLCanvasElement;
    return { width: c.width, height: c.height };
  });
  return {
    rect,
    logicalW: dims.width,
    logicalH: dims.height,
    toScreen(cx: number, cy: number) {
      return {
        x: rect.x + cx * (rect.width / dims.width),
        y: rect.y + cy * (rect.height / dims.height),
      };
    },
  };
}

async function getCanvasDataUrl(page: Page): Promise<string> {
  return page.locator('.canvas-wrapper canvas').first().evaluate((el) => {
    return (el as HTMLCanvasElement).toDataURL('image/png');
  });
}

async function getPropertyNumber(page: Page, label: string): Promise<number> {
  const row = page
    .locator('.properties-row')
    .filter({ has: page.locator('.properties-label', { hasText: new RegExp(`^${label}$`) }) })
    .first();
  const val = await row.locator('input[type="number"]').first().inputValue();
  return Number(val);
}

async function setPropertyNumber(page: Page, label: string, value: number) {
  const row = page
    .locator('.properties-row')
    .filter({ has: page.locator('.properties-label', { hasText: new RegExp(`^${label}$`) }) })
    .first();
  const input = row.locator('input[type="number"]').first();
  await input.fill(String(value));
  await input.dispatchEvent('change');
}

async function setPropertyRange(page: Page, label: string, value: number) {
  const row = page
    .locator('.properties-row')
    .filter({ has: page.locator('.properties-label', { hasText: new RegExp(`^${label}$`) }) })
    .first();
  const slider = row.locator('input[type="range"]').first();
  await slider.fill(String(value));
  await slider.dispatchEvent('input');
  await slider.dispatchEvent('change');
}

async function createTextLayerAtCenter(page: Page, content = 'STOP CODING') {
  const geo = await getCanvasGeometry(page);
  await page.locator('button.tool-button[title="Text (T)"]').click();
  const pt = geo.toScreen(geo.logicalW * 0.3, geo.logicalH * 0.3);
  await page.mouse.click(pt.x, pt.y);

  // If inline textarea opened, fill it directly and blur cleanly (Escape clears selection!)
  const inlineTextarea = page.locator('textarea.inline-edit-textarea');
  if (await inlineTextarea.isVisible({ timeout: 1500 }).catch(() => false)) {
    await inlineTextarea.fill(content);
    await inlineTextarea.blur();
  }

  // Open Props tab and ensure the new text layer is selected
  await page.locator('.panels-tab:has-text("Props")').click();
  const contentInput = page
    .locator('.properties-row')
    .filter({ has: page.locator('.properties-label', { hasText: /^Content$/ }) })
    .first()
    .locator('input[type="text"]');

  if (!(await contentInput.isVisible({ timeout: 1000 }).catch(() => false))) {
    await page.locator('.panels-tab:has-text("Layers")').click();
    await page.locator('[role="list"][aria-label="Layer list"] [role="listitem"], .layer-item').first().click();
    await page.locator('.panels-tab:has-text("Props")').click();
  }

  await contentInput.fill(content);

  // Let Point Text auto-fit its box naturally at display size
  await setPropertyNumber(page, 'Size', 120);
  await page.waitForTimeout(250);
}

test.describe('Canvas Editor Enhancements - Visual Showcase', () => {
  test.beforeEach(async ({ page }) => {
    await setupStudioPage(page);
  });

  test('1. Studio loads and Feed Preview stays visible in Simple and Pro modes', async ({ page }) => {
    const feedBtn = page.getByRole('button', { name: /Feed Preview/i });
    await expect(feedBtn).toBeVisible();

    // Switch to Simple mode
    await page.getByRole('tab', { name: /Simple mode/i }).click();
    await expect(feedBtn).toBeVisible();
    // Pro-only Heatmap button hides in Simple mode
    await expect(page.getByRole('button', { name: /Heatmap/i })).toBeHidden();

    // Switch back to Pro mode
    await page.getByRole('tab', { name: /Pro mode/i }).click();
    await expect(feedBtn).toBeVisible();
    await expect(page.getByRole('button', { name: /Heatmap/i })).toBeVisible();
  });

  test('2. YouTube Typography Presets, Word Highlight, Curve, Warps & 7:1 Scrim', async ({ page }) => {
    await createTextLayerAtCenter(page, 'STOP CODING');
    const before = await getCanvasDataUrl(page);

    // Cycle through the 6 modern YouTube presets
    for (const presetName of ['Beast', 'Fire', 'Neon Lime', 'Marker Box', 'Clean Glass', 'Canva Lift', 'Beast']) {
      await page.locator('.style-preset-card', { hasText: presetName }).click();
      await page.waitForTimeout(180);
    }

    // Assert Point Text auto-grew beyond old hardcoded 400x100 so glyphs stay inside the box
    const beastW = await getPropertyNumber(page, 'Width');
    const beastH = await getPropertyNumber(page, 'Height');
    expect(beastW).toBeGreaterThan(400);
    expect(beastH).toBeGreaterThan(100);

    // Highlight second word ("CODING") in Alarm Red using StyledRun[] chips
    const codingChipRow = page
      .locator('.properties-section div')
      .filter({ hasText: /^CODING/ })
      .first();
    await codingChipRow.getByRole('button', { name: 'R', exact: true }).click();
    await page.waitForTimeout(200);

    // Add Adaptive 7:1 Contrast Scrim behind the text layer
    await page.getByRole('button', { name: /Add Adaptive 7:1 Scrim Behind Text/i }).click();
    await page.waitForTimeout(250);

    // Re-select text layer from Layers tab to showcase Curve & Warps
    await page.locator('.panels-tab:has-text("Layers")').click();
    await expect(page.getByText('7:1 Contrast Scrim')).toBeVisible();
    await page.locator('[role="listitem"][aria-label*="type: text"]').first().click();
    await page.locator('.panels-tab:has-text("Props")').click();

    // Bend text with Canva-style Curve slider (+65 rainbow, -45 smile)
    await setPropertyRange(page, 'Curve', 65);
    await page.waitForTimeout(300);
    await setPropertyRange(page, 'Curve', -45);
    await page.waitForTimeout(300);

    // Test Arch and Wave warps
    await page.getByRole('button', { name: 'Arch', exact: true }).click();
    await page.waitForTimeout(280);
    await page.getByRole('button', { name: 'Wave', exact: true }).click();
    await page.waitForTimeout(280);

    // Set a bold rainbow curve for the visual snapshot
    await setPropertyRange(page, 'Curve', 48);
    await page.waitForTimeout(350);

    // Curved box must auto-expand vertically to wrap the bent arc and outer stroke
    const curvedX = await getPropertyNumber(page, 'X');
    const curvedY = await getPropertyNumber(page, 'Y');
    const curvedW = await getPropertyNumber(page, 'Width');
    const curvedH = await getPropertyNumber(page, 'Height');
    expect(curvedH).toBeGreaterThan(beastH);

    const after = await getCanvasDataUrl(page);
    expect(after).not.toBe(before);

    await page.screenshot({ path: path.join(SCREENSHOT_DIR, '01-typography-curve-scrim.png') });

    // Double-click curved text layer to open floating live-edit pill (no flat textarea mismatch)
    await page.locator('button.tool-button[title="Select (V)"]').click();
    const geo = await getCanvasGeometry(page);
    const arcCenter = geo.toScreen(curvedX + curvedW / 2, curvedY + curvedH / 2);
    await page.mouse.dblclick(arcCenter.x, arcCenter.y);
    const curvedPillInput = page.locator('textarea.inline-edit-textarea--curved');
    await expect(curvedPillInput).toBeVisible();
    await curvedPillInput.fill('STOP CODING!');
    await page.waitForTimeout(250);
    await page.screenshot({ path: path.join(SCREENSHOT_DIR, '01b-curved-live-edit-pill.png') });
    await page.keyboard.press('Escape');
    await expect(curvedPillInput).toBeHidden();
  });

  test('3. Cutout Sticker Outline, Glow, Rim Light, UI Card, SVG Logo & Bold Callouts', async ({ page }) => {
    await page.locator('.panels-tab:has-text("Props")').click();
    const blank = await getCanvasDataUrl(page);

    // Insert built-in YouTube SVG logo via Quick Insert
    await page.getByRole('button', { name: 'YouTube', exact: true }).click();
    await page.waitForTimeout(350);

    // Toggle Cutout & Depth effects
    const cutoutSection = page.locator('.properties-section', { hasText: 'Cutout & Depth' });
    for (const label of ['Outline', 'Glow', 'Rim Light', 'Contact', 'UI Card']) {
      const row = cutoutSection
        .locator('.properties-row')
        .filter({ has: page.locator('.properties-label', { hasText: new RegExp(`^${label}$`) }) })
        .first();
      await row.locator('input[type="checkbox"]').check();
      await page.waitForTimeout(180);
    }

    // Add bold YouTube callouts (Arrow + Circle)
    await page.getByRole('button', { name: 'Arrow', exact: true }).click();
    await page.waitForTimeout(200);
    await setPropertyNumber(page, 'X', 220);
    await setPropertyNumber(page, 'Y', 380);

    await page.getByRole('button', { name: 'Circle', exact: true }).click();
    await page.waitForTimeout(200);
    await setPropertyNumber(page, 'X', 820);
    await setPropertyNumber(page, 'Y', 240);

    await page.waitForTimeout(300);
    const rendered = await getCanvasDataUrl(page);
    expect(rendered).not.toBe(blank);

    await page.screenshot({ path: path.join(SCREENSHOT_DIR, '02-cutout-outline-callouts.png') });
  });

  test('4. Direct Manipulation: Select drag, corner resize scales fontSize, rotation handle', async ({ page }) => {
    await createTextLayerAtCenter(page, 'DRAG ME');
    await page.locator('.style-preset-card', { hasText: 'Neon Lime' }).click();

    // Ensure Select (V) tool is active
    await page.locator('button.tool-button[title="Select (V)"]').click();

    const startX = await getPropertyNumber(page, 'X');
    const startY = await getPropertyNumber(page, 'Y');
    const startW = await getPropertyNumber(page, 'Width');
    const startH = await getPropertyNumber(page, 'Height');
    const startSize = await getPropertyNumber(page, 'Size');
    const startRot = await getPropertyNumber(page, 'Rotation');

    const geo = await getCanvasGeometry(page);

    // 1. Drag layer center by (+140, +80) using default Select tool
    const center = geo.toScreen(startX + startW / 2, startY + startH / 2);
    const dragTarget = geo.toScreen(startX + startW / 2 + 140, startY + startH / 2 + 80);
    await page.mouse.move(center.x, center.y);
    await page.mouse.down();
    await page.mouse.move(dragTarget.x, dragTarget.y, { steps: 6 });
    await page.mouse.up();
    await page.waitForTimeout(250);

    const movedX = await getPropertyNumber(page, 'X');
    const movedY = await getPropertyNumber(page, 'Y');
    const movedW = await getPropertyNumber(page, 'Width');
    const movedH = await getPropertyNumber(page, 'Height');
    expect(movedX).toBeGreaterThan(startX + 40);
    expect(movedY).toBeGreaterThan(startY + 20);

    // 2. Drag bottom-right (se) resize handle outward to proportionally scale fontSize
    const seHandle = geo.toScreen(movedX + movedW, movedY + movedH);
    const seTarget = geo.toScreen(movedX + movedW + 180, movedY + movedH + 80);
    await page.mouse.move(seHandle.x, seHandle.y);
    await page.mouse.down();
    await page.mouse.move(seTarget.x, seTarget.y, { steps: 6 });
    await page.mouse.up();
    await page.waitForTimeout(250);

    const resizedW = await getPropertyNumber(page, 'Width');
    const resizedH = await getPropertyNumber(page, 'Height');
    const resizedX = await getPropertyNumber(page, 'X');
    const resizedY = await getPropertyNumber(page, 'Y');
    const resizedSize = await getPropertyNumber(page, 'Size');
    expect(resizedW).toBeGreaterThan(movedW + 40);
    expect(resizedSize).toBeGreaterThan(startSize);

    // 3. Drag top rotation handle sideways (28px above top-center in logical canvas space)
    const rotHandle = geo.toScreen(resizedX + resizedW / 2, resizedY - 28);
    const rotTarget = geo.toScreen(resizedX + resizedW / 2 + 120, resizedY + 20);
    await page.mouse.move(rotHandle.x, rotHandle.y);
    await page.mouse.down();
    await page.mouse.move(rotTarget.x, rotTarget.y, { steps: 6 });
    await page.mouse.up();
    await page.waitForTimeout(300);

    const endRot = await getPropertyNumber(page, 'Rotation');
    expect(endRot).not.toBe(startRot);

    await page.screenshot({ path: path.join(SCREENSHOT_DIR, '03-direct-manipulation.png') });
  });

  test('5. Live YouTube Feed Preview: Dark/Light, truncation, squint test & collision warning', async ({ page }) => {
    // Type "WAIT WHAT?" live via the Text tool and verify ZERO overflow inside the purple typing box
    const geo = await getCanvasGeometry(page);
    await page.locator('button.tool-button[title="Text (T)"]').click();
    const pt = geo.toScreen(geo.logicalW * 0.28, geo.logicalH * 0.28);
    await page.mouse.click(pt.x, pt.y);

    const inlineTextarea = page.locator('textarea.inline-edit-textarea');
    await expect(inlineTextarea).toBeVisible();
    await inlineTextarea.fill('WAIT WHAT?');
    await page.waitForTimeout(250);

    const typingMetrics = await inlineTextarea.evaluate((el: HTMLTextAreaElement) => ({
      scrollW: el.scrollWidth,
      clientW: el.clientWidth,
      scrollH: el.scrollHeight,
      clientH: el.clientHeight,
    }));
    expect(typingMetrics.scrollW).toBeLessThanOrEqual(typingMetrics.clientW + 2);
    expect(typingMetrics.scrollH).toBeLessThanOrEqual(typingMetrics.clientH + 2);
    await page.screenshot({ path: path.join(SCREENSHOT_DIR, '00-inline-typing-fit.png') });

    await inlineTextarea.blur();
    await page.locator('.panels-tab:has-text("Props")').click();
    await setPropertyNumber(page, 'Size', 120);
    await page.locator('.style-preset-card', { hasText: 'Fire' }).click();
    await page.waitForTimeout(250);
    const fireHeight = await getPropertyNumber(page, 'Height');
    await page.screenshot({ path: path.join(SCREENSHOT_DIR, '04a-wait-what-canvas-box.png') });

    // Narrow Width manually -> automatically wraps onto 2 lines and grows Height cleanly
    await setPropertyNumber(page, 'Width', 420);
    await page.waitForTimeout(250);
    const wrappedHeight = await getPropertyNumber(page, 'Height');
    expect(wrappedHeight).toBeGreaterThan(fireHeight);

    // Position wrapped text intentionally in the bottom-right duration-badge zone
    await setPropertyNumber(page, 'X', 1340);
    await setPropertyNumber(page, 'Y', 760);
    await page.waitForTimeout(250);

    // Open Live YouTube Feed Preview modal
    await page.getByRole('button', { name: /Feed Preview/i }).click();
    const dialog = page.getByRole('dialog', { name: /YouTube Feed Preview/i });
    await expect(dialog).toBeVisible();
    await expect(dialog.getByText(/Home Feed Grid/i)).toBeVisible();
    await expect(dialog.getByText(/Up Next \/ Mobile/i)).toBeVisible();
    await expect(dialog.getByText(/overlaps Duration Badge/i)).toBeVisible();

    await page.screenshot({ path: path.join(SCREENSHOT_DIR, '04-feed-mock-dark.png') });

    // Check 50-char sidebar warning and 70-char desktop truncation warning
    const titleInput = page.locator('#yt-feed-title-input');
    await titleInput.fill('A'.repeat(60));
    await expect(dialog.getByText(/60\/50 chars/i)).toBeVisible();
    await titleInput.fill('I Tested Every AI Thumbnail Editor So You Do Not Have To In 2026 Honest Review');
    await expect(dialog.getByText(/likely truncated on both desktop and mobile/i)).toBeVisible();

    // Toggle Squint Test and Light Feed
    await dialog.getByRole('button', { name: /Squint Test/i }).click();
    await dialog.getByRole('button', { name: /Light Feed/i }).click();
    await page.waitForTimeout(250);

    await page.screenshot({ path: path.join(SCREENSHOT_DIR, '05-feed-mock-light.png') });

    // Close with Escape key
    await page.keyboard.press('Escape');
    await expect(dialog).toBeHidden();
  });
});
