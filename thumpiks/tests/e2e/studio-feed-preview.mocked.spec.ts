import { test, expect } from '@playwright/test';
import * as fs from 'fs';
import * as path from 'path';
import {
  createSyntheticPngDataUri,
  mockBaseApiRoutes,
  runAxeWcagAudit,
  seedEditorStorage,
} from './helpers/e2e-utils';

const BASE_URL = process.env.BASE_URL || 'http://localhost:8556';
const SCREENSHOT_DIR = path.resolve(process.cwd(), 'test-results', 'feed-preview');

let bgDataUri = '';

test.beforeAll(async () => {
  fs.mkdirSync(SCREENSHOT_DIR, { recursive: true });
  bgDataUri = await createSyntheticPngDataUri(1280, 720, { r: 22, g: 32, b: 56 });
});

function buildLayers(collideBottomRight: boolean) {
  return {
    state: {
      layers: [
        {
          id: 'bg-1',
          name: 'Base',
          type: 'image',
          visible: true,
          locked: false,
          opacity: 100,
          blendMode: 'normal',
          transform: { x: 0, y: 0, width: 1280, height: 720, rotation: 0, scaleX: 1, scaleY: 1, skewX: 0, skewY: 0 },
          effects: [],
          src: bgDataUri,
          originalWidth: 1280,
          originalHeight: 720,
          filters: { brightness: 100, contrast: 100, saturation: 100, hue: 0, blur: 0, sharpen: 0, noise: 0, sepia: 0, grayscale: 0, invert: 0 },
        },
        {
          id: 'txt-1',
          name: collideBottomRight ? 'Corner Text' : 'Safe Headline',
          type: 'text',
          visible: true,
          locked: false,
          opacity: 100,
          blendMode: 'normal',
          transform: collideBottomRight
            ? { x: 1020, y: 610, width: 240, height: 90, rotation: 0, scaleX: 1, scaleY: 1, skewX: 0, skewY: 0 }
            : { x: 80, y: 80, width: 420, height: 120, rotation: 0, scaleX: 1, scaleY: 1, skewX: 0, skewY: 0 },
          effects: [],
          content: collideBottomRight ? 'BLOCKED' : 'SAFE TITLE',
          fontFamily: 'Anton',
          fontSize: 72,
          fontWeight: 900,
          fontStyle: 'normal',
          textAlign: 'left',
          fill: '#ffe000',
        },
      ],
      layerOrder: ['bg-1', 'txt-1'],
      selection: { layerIds: [] },
      activeTool: 'select',
      isModified: false,
    },
    version: 0,
  };
}

test.describe('Track A — Live YouTube Feed Preview Modal', { tag: '@ci-mocked' }, () => {
  test('TC-A44–A47: opens in Simple & Pro, Dark/Light, Squint Test, collision pill, focus trap & Escape', async ({
    page,
  }) => {
    await page.setViewportSize({ width: 1600, height: 960 });
    await mockBaseApiRoutes(page, { authenticated: true });
    await seedEditorStorage(page, {
      clearSession: true,
      editorMode: 'simple',
      editorState: buildLayers(true),
    });

    await page.goto(`${BASE_URL}/test-studio`, { waitUntil: 'domcontentloaded' });
    await expect(page.getByRole('heading', { name: 'Thumbnail Studio' })).toBeVisible({
      timeout: 15_000,
    });

    // Simple mode: Feed Preview trigger is still visible
    const feedBtn = page.getByRole('button', { name: 'Feed Preview' });
    await expect(feedBtn).toBeVisible();
    await feedBtn.click();

    const modal = page.getByRole('dialog', { name: 'YouTube Feed Preview' });
    await expect(modal).toBeVisible({ timeout: 5_000 });
    await expect(modal.getByText(/collision\(s\)/i)).toBeVisible();

    // Dark -> Light toggle
    await modal.getByRole('button', { name: /Light Feed/i }).click();
    await expect(modal.getByRole('button', { name: /Dark Feed/i })).toBeVisible();
    await page.screenshot({ path: path.join(SCREENSHOT_DIR, '01-feed-preview-light-collision.png') });

    // Back to Dark + Squint Test
    await modal.getByRole('button', { name: /Dark Feed/i }).click();
    await modal.getByRole('button', { name: /Squint Test/i }).click();
    const hasSquintFilter = await modal.evaluate((el) =>
      el.innerHTML.includes('grayscale(100%) blur(1.4px)')
    );
    expect(hasSquintFilter).toBe(true);
    await page.screenshot({ path: path.join(SCREENSHOT_DIR, '02-feed-preview-dark-squint.png') });

    // Title truncation check (>70 chars -> dynamic desktop+mobile warning, not static label)
    const longTitle =
      'This Is An Intentionally Very Long YouTube Video Title That Exceeds Sixty Characters Easily';
    const titleInput = modal.locator('#yt-feed-title-input');
    await expect(titleInput).toBeVisible();
    await titleInput.fill(longTitle);
    await expect(
      modal.getByText(`${longTitle.length}/70 chars — likely truncated on both desktop and mobile`)
    ).toBeVisible();

    // Focus trap stays inside dialog
    for (let i = 0; i < 12; i++) {
      await page.keyboard.press('Tab');
      const inside = await modal.evaluate((el) => el.contains(document.activeElement));
      expect(inside).toBe(true);
    }

    // Axe audit on open modal
    const axe = await runAxeWcagAudit(page, { include: ['[aria-label="YouTube Feed Preview"]'] });
    if (axe.violations.length > 0) {
      console.log(
        '[AXE Feed Preview violations]',
        axe.violations.map((v) => `${v.impact}: ${v.id} (${v.nodes.length})`)
      );
    }
    expect(axe.critical).toHaveLength(0);

    // Escape closes and restores focus to Feed Preview button
    await page.keyboard.press('Escape');
    await expect(modal).toBeHidden();
    await expect(feedBtn).toBeFocused();

    // Backdrop click also closes cleanly
    await feedBtn.click();
    await expect(modal).toBeVisible();
    await page.getByRole('button', { name: 'Close feed preview backdrop' }).click({ position: { x: 10, y: 10 } });
    await expect(modal).toBeHidden();
  });

  test('TC-A46b: non-colliding headline shows Timestamp clear', async ({ page }) => {
    await page.setViewportSize({ width: 1600, height: 960 });
    await mockBaseApiRoutes(page, { authenticated: true });
    await seedEditorStorage(page, {
      clearSession: true,
      editorMode: 'pro',
      editorState: buildLayers(false),
    });

    await page.goto(`${BASE_URL}/test-studio`, { waitUntil: 'domcontentloaded' });
    await expect(page.getByRole('heading', { name: 'Thumbnail Studio' })).toBeVisible({
      timeout: 15_000,
    });
    await page.getByRole('button', { name: 'Feed Preview' }).click();
    const modal = page.getByRole('dialog', { name: 'YouTube Feed Preview' });
    await expect(modal.getByText('Timestamp clear')).toBeVisible();
  });
});
