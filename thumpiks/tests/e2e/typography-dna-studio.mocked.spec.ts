import fs from 'fs/promises';
import { test, expect, type Page } from '@playwright/test';
import {
  PNG_MAGIC,
  createSyntheticPngDataUri,
  mockBaseApiRoutes,
  seedEditorStorage,
} from './helpers/e2e-utils';

const BASE_URL = process.env.BASE_URL || 'http://localhost:8556';

let bgDataUri = '';
let cutoutDataUri = '';

test.beforeAll(async () => {
  bgDataUri = await createSyntheticPngDataUri(1280, 720, { r: 18, g: 24, b: 38 });
  // Semi-transparent synthetic RGBA cutout representing an isolated subject plate
  cutoutDataUri = await createSyntheticPngDataUri(1280, 720, {
    r: 220,
    g: 170,
    b: 140,
    alpha: 0.9,
  });
});

function buildTypographySeedState() {
  return {
    state: {
      layers: [
        {
          id: 'bg-plate',
          name: 'Hero Subject',
          type: 'image',
          visible: true,
          locked: false,
          opacity: 100,
          blendMode: 'normal',
          transform: {
            x: 0,
            y: 0,
            width: 1280,
            height: 720,
            rotation: 0,
            scaleX: 1,
            scaleY: 1,
            skewX: 0,
            skewY: 0,
          },
          effects: [],
          src: bgDataUri,
          originalWidth: 1280,
          originalHeight: 720,
          filters: {
            brightness: 100,
            contrast: 100,
            saturation: 100,
            hue: 0,
            blur: 0,
            sharpen: 0,
            noise: 0,
            sepia: 0,
            grayscale: 0,
            invert: 0,
          },
        },
        {
          id: 'adaptive-scrim',
          name: 'Left Scrim',
          type: 'shape',
          shapeType: 'rectangle',
          visible: true,
          locked: false,
          opacity: 85,
          blendMode: 'normal',
          transform: {
            x: 0,
            y: 0,
            width: 1280,
            height: 720,
            rotation: 0,
            scaleX: 1,
            scaleY: 1,
            skewX: 0,
            skewY: 0,
          },
          effects: [],
          fill: '#05070B',
          scrimConfig: { direction: 'left', opacity: 0.85, color: '#05070B', coverage: 0.6 },
        },
        {
          id: 'headline-text',
          name: 'Headline Text',
          type: 'text',
          visible: true,
          locked: false,
          opacity: 100,
          blendMode: 'normal',
          transform: {
            x: 80,
            y: 120,
            width: 640,
            height: 160,
            rotation: 0,
            scaleX: 1,
            scaleY: 1,
            skewX: 0,
            skewY: 0,
          },
          effects: [],
          content: 'LOCAL AI',
          fontFamily: 'Anton',
          fontSize: 104,
          fontWeight: 900,
          fontStyle: 'normal',
          textAlign: 'left',
          fill: '#FFFFFF',
          stroke: '#000000',
          strokeWidth: 0,
          outerStroke: true,
          liftShadow: true,
        },
      ],
      layerOrder: ['bg-plate', 'adaptive-scrim', 'headline-text'],
      selection: { layerIds: [] },
      activeTool: 'select',
      isModified: false,
    },
    version: 0,
  };
}

async function openSeededStudio(
  page: Page,
  customHandler?: Parameters<typeof mockBaseApiRoutes>[1]['customHandler']
) {
  await page.setViewportSize({ width: 1600, height: 960 });
  await mockBaseApiRoutes(page, {
    authenticated: true,
    customHandler,
  });
  await seedEditorStorage(page, {
    clearSession: true,
    railMode: 'adaptive',
    chatMode: 'floating',
    layersStripOpen: true,
    editorMode: 'pro',
    editorState: buildTypographySeedState(),
  });
  await page.goto(`${BASE_URL}/dashboard/editor`, { waitUntil: 'domcontentloaded' });
  await expect(page.getByRole('heading', { name: 'Thumbnail Studio' })).toBeVisible({
    timeout: 20_000,
  });
  await expect(page.locator('.canvas-wrapper canvas').first()).toBeVisible({ timeout: 10_000 });
}

test.describe(
  'Track A — Typography DNA, Depth Matte & Framing Studio Controls',
  { tag: '@ci-mocked' },
  () => {
    test('Pass 2 + Wave 2B + Wave 2C controls toggle cleanly, cache depth-matte, and export valid PNG', async ({
      page,
    }) => {
      const pageErrors: string[] = [];
      const consoleErrors: string[] = [];
      page.on('pageerror', (err) => pageErrors.push(err.message));
      page.on('console', (msg) => {
        if (msg.type() === 'error') {
          const text = msg.text();
          // Shared mockBaseApiRoutes catches EventSource SSE URLs with JSON stub
          if (text.includes('EventSource') && text.includes('text/event-stream')) return;
          consoleErrors.push(text);
        }
      });

      let depthMatteCalls = 0;
      let lastDepthMatteBody: unknown = null;

      await openSeededStudio(page, async (url, method, route) => {
        if (url.includes('/api/thumbnails/depth-matte') && method === 'POST') {
          depthMatteCalls += 1;
          lastDepthMatteBody = route.request().postDataJSON();
          await route.fulfill({
            status: 200,
            json: {
              foregroundSubjectUrl: cutoutDataUri,
              plateHash: 'deadbeef01234567',
              cached: false,
              model: 'fal-ai/birefnet/v2',
            },
          });
          return true;
        }
        return false;
      });

      const layersStrip = page.getByRole('region', { name: 'Layers strip' });

      // 1. Quick Insert Frame Border creates layer once; clicking again toggles visibility without duplicating
      const frameBtn = page.getByRole('button', { name: /^Frame$/ });
      await expect(frameBtn).toBeVisible();
      await frameBtn.click();
      await expect(layersStrip.getByText('Frame Border')).toHaveCount(1);
      await frameBtn.click();
      await expect(layersStrip.getByText('Frame Border')).toHaveCount(1);
      // Turn frame border back on for visual/export exercise
      await frameBtn.click();

      // 2. Quick Insert Header Bar creates layer once; clicking again toggles visibility without duplicating
      const headerBarBtn = page.getByRole('button', { name: /^Header Bar$/ });
      await expect(headerBarBtn).toBeVisible();
      await headerBarBtn.click();
      await expect(layersStrip.getByText('Header Bar')).toHaveCount(1);
      await headerBarBtn.click();
      await expect(layersStrip.getByText('Header Bar')).toHaveCount(1);
      // Turn header bar back on for visual/export exercise
      await headerBarBtn.click();

      // 3. Select Headline Text -> reveals Swoop, Card, Light Mode, Behind Subject chips
      await layersStrip.getByText('Headline Text').click();
      await expect(page.locator('.adaptive-rail__context-pill')).toHaveText('Headline / Text');

      const swoopBtn = page.getByRole('button', { name: /^Swoop$/ });
      const cardBtn = page.getByRole('button', { name: /^Card$/ });
      const lightModeBtn = page.getByRole('button', { name: /^Light Mode$/ });
      const behindBtn = page.getByRole('button', { name: /^Behind Subject$/ });

      await expect(swoopBtn).toBeVisible();
      await expect(cardBtn).toBeVisible();
      await expect(lightModeBtn).toBeVisible();
      await expect(behindBtn).toBeVisible();

      // 4. Toggle Swoop active
      await swoopBtn.click();
      await expect(swoopBtn).toHaveClass(/properties-chip--active/);

      // 5. Toggle Card active
      await cardBtn.click();
      await expect(cardBtn).toHaveClass(/properties-chip--active/);

      // 6. Toggle Light Mode active
      await lightModeBtn.click();
      await expect(lightModeBtn).toHaveClass(/properties-chip--active/);

      // 7. Toggle Behind Subject ON -> calls stateless POST /api/thumbnails/depth-matte once
      await behindBtn.click();
      await expect(behindBtn).toHaveClass(/properties-chip--active/, { timeout: 10_000 });
      expect(depthMatteCalls).toBe(1);
      expect(lastDepthMatteBody).toEqual({ imageUrl: bgDataUri });
      await expect(layersStrip.getByText('Subject Foreground')).toHaveCount(1);

      // 8. Toggle Behind Subject OFF and back ON -> reuses cached foreground layer (0 extra calls)
      await behindBtn.click();
      await expect(behindBtn).not.toHaveClass(/properties-chip--active/);
      expect(depthMatteCalls).toBe(1);

      await behindBtn.click();
      await expect(behindBtn).toHaveClass(/properties-chip--active/);
      expect(depthMatteCalls).toBe(1);
      await expect(layersStrip.getByText('Subject Foreground')).toHaveCount(1);

      // 9. Export downloads a valid PNG with all active layers/effects
      const exportBtn = page.getByRole('button', { name: /^export$/i }).first();
      const [download] = await Promise.all([
        page.waitForEvent('download', { timeout: 15_000 }),
        exportBtn.click(),
      ]);
      const dlPath = await download.path();
      expect(dlPath).toBeTruthy();
      const pngBuf = await fs.readFile(dlPath!);
      expect(pngBuf.subarray(0, 4)).toEqual(PNG_MAGIC);
      expect(pngBuf.length).toBeGreaterThan(1000);

      expect(pageErrors, `Unexpected page errors: ${pageErrors.join(' | ')}`).toHaveLength(0);
      expect(consoleErrors, `Unexpected console errors: ${consoleErrors.join(' | ')}`).toHaveLength(
        0
      );
    });
  }
);
