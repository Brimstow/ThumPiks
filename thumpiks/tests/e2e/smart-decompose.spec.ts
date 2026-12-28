import { test, expect, type Page } from '@playwright/test';
import sharp from 'sharp';
import * as fs from 'fs';
import * as path from 'path';

const BASE_URL = process.env.BASE_URL || 'http://localhost:8556';
const SCREENSHOT_DIR = path.resolve(process.cwd(), 'test-results', 'smart-decompose');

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

let sourcePngUrl = '';
let cleanPlateUrl = '';
let subjectCutoutUrl = '';
let childGrabUrl = '';

test.beforeAll(async () => {
  fs.mkdirSync(SCREENSHOT_DIR, { recursive: true });

  // Source 1280x720 dark blue background with a red subject rect on the right + yellow block on left
  const sourceBuf = await sharp({
    create: { width: 1280, height: 720, channels: 4, background: { r: 18, g: 32, b: 68, alpha: 1 } },
  })
    .composite([
      {
        input: await sharp({
          create: { width: 260, height: 420, channels: 4, background: { r: 220, g: 48, b: 48, alpha: 1 } },
        }).png().toBuffer(),
        left: 820,
        top: 180,
      },
      {
        input: await sharp({
          create: { width: 320, height: 110, channels: 4, background: { r: 255, g: 224, b: 0, alpha: 1 } },
        }).png().toBuffer(),
        left: 120,
        top: 140,
      },
    ])
    .png()
    .toBuffer();

  // Clean plate: solid teal-blue background (distinct from source so swap is visually obvious)
  const cleanBuf = await sharp({
    create: { width: 1280, height: 720, channels: 4, background: { r: 20, g: 64, b: 84, alpha: 1 } },
  })
    .png()
    .toBuffer();

  // Tight-cropped cutout: 260x420 red subject with crisp border
  const subjectBuf = await sharp({
    create: { width: 260, height: 420, channels: 4, background: { r: 230, g: 55, b: 55, alpha: 1 } },
  })
    .png()
    .toBuffer();

  // Tight-cropped child grab: 80x80 cyan emblem
  const childBuf = await sharp({
    create: { width: 80, height: 80, channels: 4, background: { r: 0, g: 220, b: 255, alpha: 1 } },
  })
    .png()
    .toBuffer();

  sourcePngUrl = `data:image/png;base64,${sourceBuf.toString('base64')}`;
  cleanPlateUrl = `data:image/png;base64,${cleanBuf.toString('base64')}`;
  subjectCutoutUrl = `data:image/png;base64,${subjectBuf.toString('base64')}`;
  childGrabUrl = `data:image/png;base64,${childBuf.toString('base64')}`;
});

async function setupWithSeededLayer(page: Page) {
  await page.setViewportSize({ width: 1600, height: 960 });

  const capturedPayloads: Array<{ url: string; body: Record<string, unknown> }> = [];

  await page.route('**/api/**', async route => {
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
      await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ user: null }) });
      return;
    }
    if (url.includes('/api/thumbnails/ai/models')) {
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({
          configured: true,
          tiers: {},
          flatTools: {
            decompose: { toolId: 'decompose', credits: 14, modelLabel: 'Smart Decompose', estimatedTime: '~12s' },
            'decompose-multi': { toolId: 'decompose-multi', credits: 16, modelLabel: 'Multi Decompose', estimatedTime: '~15s' },
            'decompose-full': { toolId: 'decompose-full', credits: 18, modelLabel: 'Full Decompose', estimatedTime: '~16s' },
            'magic-grab': { toolId: 'magic-grab', credits: 12, modelLabel: 'Magic Grab', estimatedTime: '~10s' },
            'grab-text': { toolId: 'grab-text', credits: 10, modelLabel: 'Grab Text', estimatedTime: '~9s' },
          },
          tieredToolIds: [],
        }),
      });
      return;
    }
    if (url.includes('/api/thumbnails/ai/decompose')) {
      const body = JSON.parse(route.request().postData() || '{}') as Record<string, unknown>;
      capturedPayloads.push({ url, body });
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({
          success: true,
          mode: body.mode || 'quick',
          provider: 'fal',
          sourceSize: { width: 1280, height: 720 },
          background: {
            name: 'Clean Plate Background',
            imageUrl: cleanPlateUrl,
            bounds: { x: 0, y: 0, width: 1280, height: 720 },
            cleanPlateStatus: 'clean',
          },
          layers: [
            {
              name: 'Foreground Subject',
              imageUrl: subjectCutoutUrl,
              bounds: { x: 820, y: 180, width: 260, height: 420 },
              score: 0.12,
              zOrder: 1,
            },
          ],
          textBlocks: body.includeText
            ? [
                {
                  text: 'STOP',
                  bounds: { x: 120, y: 140, width: 320, height: 110 },
                  fontFamily: 'Anton',
                  fontWeight: 900,
                  fontStyle: 'normal',
                  textAlign: 'left',
                  isUppercase: true,
                  rotationDeg: 0,
                  fill: '#ffe000',
                  stroke: '#000000',
                  strokeWidth: 8,
                  hasShadow: true,
                  confidence: 0.98,
                },
              ]
            : undefined,
          pipeline: 'fal:birefnet+connected-components+clean',
        }),
      });
      return;
    }
    if (url.includes('/api/thumbnails/ai/magic-grab')) {
      const body = JSON.parse(route.request().postData() || '{}') as Record<string, unknown>;
      capturedPayloads.push({ url, body });
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({
          success: true,
          provider: 'fal',
          sourceSize: { width: 260, height: 420 },
          grabbedLayer: {
            name: 'Grab: emblem',
            imageUrl: childGrabUrl,
            bounds: { x: 90, y: 120, width: 80, height: 80 },
            score: 0.06,
            zOrder: 1,
          },
          updatedSourceImageUrl: subjectCutoutUrl,
          cleanPlateStatus: 'clean',
        }),
      });
      return;
    }
    if (url.includes('/api/thumbnails/ai/grab-text')) {
      const body = JSON.parse(route.request().postData() || '{}') as Record<string, unknown>;
      capturedPayloads.push({ url, body });
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({
          success: true,
          provider: 'fal',
          sourceSize: { width: 1280, height: 720 },
          textBlocks: [
            {
              text: 'EPIC!',
              bounds: { x: 140, y: 160, width: 360, height: 120 },
              fontFamily: 'Anton',
              fontWeight: 900,
              fontStyle: 'normal',
              textAlign: 'left',
              isUppercase: true,
              rotationDeg: -2,
              fill: '#ffe600',
              stroke: '#000000',
              strokeWidth: 8,
              hasShadow: true,
              confidence: 0.99,
            },
          ],
          updatedSourceImageUrl: cleanPlateUrl,
          cleanPlateStatus: 'clean',
        }),
      });
      return;
    }
    await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ ok: true }) });
  });

  // Seed a single 1280x720 source image layer scaled onto 1920x1080 canvas
  const seededState = {
    state: {
      layers: [
        {
          id: 'src-layer-1',
          name: 'Thumbnail Base',
          type: 'image',
          visible: true,
          locked: false,
          opacity: 100,
          blendMode: 'normal',
          transform: {
            x: 0,
            y: 0,
            width: 1920,
            height: 1080,
            rotation: 0,
            scaleX: 1,
            scaleY: 1,
            skewX: 0,
            skewY: 0,
          },
          effects: [],
          src: sourcePngUrl,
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
      ],
      layerOrder: ['src-layer-1'],
      selection: { layerIds: ['src-layer-1'] },
      activeTool: 'select',
      isModified: false,
    },
    version: 0,
  };

  await page.addInitScript(
    args => {
      try {
        sessionStorage.setItem('thumpiks-editor-state', JSON.stringify(args.seeded));
        sessionStorage.setItem(
          'thumpiks-ai-tools',
          JSON.stringify({ state: { activeTab: 'decompose' }, version: 0 })
        );
        localStorage.setItem(args.key, args.value);
        localStorage.setItem('editor-chat-collapsed', 'true');
      } catch {
        // Ignore storage restrictions
      }
    },
    { key: ONBOARDING_STORAGE_KEY, value: ONBOARDING_DISMISSED, seeded: seededState }
  );

  await page.goto(`${BASE_URL}/test-studio`, { waitUntil: 'domcontentloaded' });
  await page.waitForSelector('h1:has-text("Thumbnail Studio")', { timeout: 15_000 });
  await page.waitForSelector('.canvas-wrapper canvas', { timeout: 10_000 });

  // Open AI right-panel tab explicitly and click Decompose tool tab inside AIToolsPanel
  await page.getByRole('button', { name: 'AI', exact: true }).click();
  await page.waitForSelector('.ai-tools-panel', { timeout: 10_000 });
  const decomposeToolBtn = page.locator('.ai-tools-tab', { hasText: 'Decompose' }).first();
  if (await decomposeToolBtn.isVisible().catch(() => false)) {
    await decomposeToolBtn.click();
  }
  await page.waitForSelector('.ai-decompose-panel', { timeout: 10_000 });

  return capturedPayloads;
}

async function readEditorLayers(page: Page) {
  await page.waitForTimeout(450); // allow 300ms Zustand sync debounce
  return page.evaluate(() => {
    const raw = sessionStorage.getItem('thumpiks-editor-state');
    if (!raw) return [];
    const parsed = JSON.parse(raw) as { state?: { layers?: Array<Record<string, unknown>> } };
    return parsed.state?.layers ?? [];
  });
}

test.describe('PR 2 — 3-Tier Smart Decompose / Magic Grab / Grab Text', { tag: '@ci-mocked' }, () => {
  test('Tier 1 Decompose + Multi-Object + Text, Tier 2 Magic Grab, Tier 3 Grab Text & Single Undo', async ({
    page,
  }) => {
    const payloads = await setupWithSeededLayer(page);

    // Verify 3-tier segmented tabs render
    await expect(page.getByRole('tab', { name: 'Decompose' })).toBeVisible();
    await expect(page.getByRole('tab', { name: 'Magic Grab' })).toBeVisible();
    await expect(page.getByRole('tab', { name: 'Grab Text' })).toBeVisible();

    // Toggle Multi-Object + Also Grab Text -> button reflects 18 cr
    await page.getByLabel(/VLM Multi-Object/i).check();
    await page.getByLabel(/Also Grab Text/i).check();
    const decomposeBtn = page.getByRole('button', { name: /Smart Decompose \(18 cr\)/i });
    await expect(decomposeBtn).toBeVisible();
    await decomposeBtn.click();

    await expect(page.getByText('Extracted 1 Cutouts')).toBeVisible({ timeout: 10_000 });
    expect(payloads[0]?.body).toMatchObject({ mode: 'multi-object', includeText: true });

    const tier1Layers = await readEditorLayers(page);
    expect(tier1Layers).toHaveLength(3);
    const subjectLayer = tier1Layers.find(l => l.name === 'Foreground Subject') as {
      transform: { x: number; y: number; width: number; height: number };
    };
    expect(subjectLayer).toBeDefined();
    expect(subjectLayer.transform.x).toBeCloseTo(1230, 1);
    expect(subjectLayer.transform.y).toBeCloseTo(270, 1);
    expect(subjectLayer.transform.width).toBeCloseTo(390, 1);
    expect(subjectLayer.transform.height).toBeCloseTo(630, 1);

    const stopTextLayer = tier1Layers.find(l => l.name === 'Text: STOP') as {
      type: string;
      outerStroke: boolean;
      fill: string;
      stroke: string;
    };
    expect(stopTextLayer).toMatchObject({
      type: 'text',
      outerStroke: true,
      fill: '#ffe000',
      stroke: '#000000',
    });

    await page.screenshot({ path: path.join(SCREENSHOT_DIR, '01-tier1-smart-decompose.png') });

    // Verify single Ctrl+Z reverts the entire batched Smart Decompose operation
    await page.keyboard.press('Control+z');
    const afterUndoLayers = await readEditorLayers(page);
    expect(afterUndoLayers).toHaveLength(1);

    // Switch to Tier 2 Magic Grab and run prompt grab
    await page.getByRole('tab', { name: 'Magic Grab' }).click();
    await page.getByPlaceholder(/jersey emblem/i).fill('emblem');
    await page.getByRole('button', { name: /Magic Grab \(12 cr\)/i }).click();
    await page.waitForTimeout(500);
    expect(payloads.some(p => p.url.includes('/magic-grab') && p.body.prompt === 'emblem')).toBe(true);

    const tier2Layers = await readEditorLayers(page);
    const grabLayer = tier2Layers.find(l => l.name === 'Grab: emblem') as {
      type: string;
      transform: { width: number; height: number };
    };
    expect(grabLayer).toBeDefined();
    expect(grabLayer.type).toBe('image');
    expect(grabLayer.transform.width).toBeLessThan(1920);
    expect(grabLayer.transform.height).toBeLessThan(1080);

    await page.screenshot({ path: path.join(SCREENSHOT_DIR, '02-tier2-magic-grab.png') });

    // Undo Magic Grab so the 1280x720 base layer is selected cleanly for Tier 3 Grab Text
    await page.keyboard.press('Control+z');
    await readEditorLayers(page);

    // Switch to Tier 3 Grab Text and run OCR + erase
    await page.getByRole('tab', { name: 'Grab Text' }).click();
    await page.getByRole('button', { name: /Grab Text \(10 cr\)/i }).click();
    await expect(page.getByText('Detected Text (1)')).toBeVisible({ timeout: 10_000 });
    expect(payloads.some(p => p.url.includes('/grab-text'))).toBe(true);

    const tier3Layers = await readEditorLayers(page);
    const epicTextLayer = tier3Layers.find(l => l.name === 'Text: EPIC!') as {
      type: string;
      outerStroke: boolean;
      fill: string;
      stroke: string;
    };
    expect(epicTextLayer).toMatchObject({
      type: 'text',
      outerStroke: true,
      fill: '#ffe600',
      stroke: '#000000',
    });

    await page.screenshot({ path: path.join(SCREENSHOT_DIR, '03-tier3-grab-text.png') });
  });
});
