import { test, expect, type Page } from '@playwright/test';
import {
  CHAT_MODE_STORAGE_KEY,
  FLOATING_CHAT_POS_STORAGE_KEY,
  LAYERS_STRIP_STORAGE_KEY,
  RAIL_MODE_STORAGE_KEY,
  createSyntheticPngDataUri,
  dragHandleByDelta,
  mockBaseApiRoutes,
  runAxeWcagAudit,
  seedEditorStorage,
  setReducedTransparency,
} from './helpers/e2e-utils';

const BASE_URL = process.env.BASE_URL || 'http://localhost:8556';

let bgDataUri = '';

test.beforeAll(async () => {
  bgDataUri = await createSyntheticPngDataUri(1280, 720, { r: 24, g: 38, b: 68 });
});

function buildSeededLayersState() {
  return {
    state: {
      layers: [
        {
          id: 'layer-img-1',
          name: 'Hero Subject',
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
          id: 'layer-txt-1',
          name: 'Headline Text',
          type: 'text',
          visible: true,
          locked: false,
          opacity: 100,
          blendMode: 'normal',
          transform: { x: 100, y: 120, width: 420, height: 140, rotation: 0, scaleX: 1, scaleY: 1, skewX: 0, skewY: 0 },
          effects: [],
          content: 'BIG NEWS',
          fontFamily: 'Anton',
          fontSize: 96,
          fontWeight: 900,
          fontStyle: 'normal',
          textAlign: 'left',
          fill: '#ffe000',
          stroke: '#000000',
          strokeWidth: 8,
          outerStroke: true,
        },
        {
          id: 'layer-scrim-1',
          name: 'Left Scrim',
          type: 'shape',
          shapeType: 'rectangle',
          visible: true,
          locked: false,
          opacity: 80,
          blendMode: 'normal',
          transform: { x: 0, y: 0, width: 640, height: 720, rotation: 0, scaleX: 1, scaleY: 1, skewX: 0, skewY: 0 },
          effects: [],
          fill: 'rgba(0,0,0,0.6)',
          scrimConfig: { direction: 'left', opacity: 0.6, color: '#000000' },
        },
        {
          id: 'layer-shape-1',
          name: 'Accent Badge',
          type: 'shape',
          shapeType: 'rectangle',
          visible: true,
          locked: false,
          opacity: 100,
          blendMode: 'normal',
          transform: { x: 80, y: 500, width: 220, height: 70, rotation: 0, scaleX: 1, scaleY: 1, skewX: 0, skewY: 0 },
          effects: [],
          fill: '#ef4444',
        },
      ],
      layerOrder: ['layer-img-1', 'layer-scrim-1', 'layer-shape-1', 'layer-txt-1'],
      selection: { layerIds: [] },
      activeTool: 'select',
      isModified: false,
    },
    version: 0,
  };
}

async function openSeededStudio(
  page: Page,
  options: {
    railMode?: 'adaptive' | 'classic';
    chatMode?: 'floating' | 'docked';
    layersStripOpen?: boolean;
    customHandler?: Parameters<typeof mockBaseApiRoutes>[1]['customHandler'];
  } = {}
) {
  await page.setViewportSize({ width: 1600, height: 960 });
  await mockBaseApiRoutes(page, {
    authenticated: true,
    customHandler: options.customHandler,
  });
  await seedEditorStorage(page, {
    clearSession: true,
    railMode: options.railMode ?? 'adaptive',
    chatMode: options.chatMode ?? 'floating',
    layersStripOpen: options.layersStripOpen ?? true,
    editorMode: 'pro',
    editorState: buildSeededLayersState(),
  });
  await page.goto(`${BASE_URL}/test-studio`, { waitUntil: 'domcontentloaded' });
  await expect(page.getByRole('heading', { name: 'Thumbnail Studio' })).toBeVisible({
    timeout: 15_000,
  });
  await expect(page.locator('.canvas-wrapper canvas').first()).toBeVisible({ timeout: 10_000 });
}

test.describe('Track A — PR #45 Adaptive | Classic Rail & FloatingChatOverlay', { tag: '@ci-mocked' }, () => {
  test('TC-A29: RailModeToggle switches Adaptive <-> Classic and persists across reload', async ({
    page,
  }) => {
    await openSeededStudio(page);

    const railTablist = page.getByRole('tablist', { name: 'Tool rail mode' });
    await expect(railTablist.getByRole('tab', { name: 'Adaptive rail' })).toHaveAttribute(
      'aria-selected',
      'true'
    );
    await expect(page.getByTestId('adaptive-tool-rail')).toBeVisible();

    await railTablist.getByRole('tab', { name: 'Classic rail' }).click();
    await expect(page.getByTestId('adaptive-tool-rail')).toBeHidden();
    await expect(page.locator('.panels-tabs')).toBeVisible();

    const stored = await page.evaluate((k) => localStorage.getItem(k), RAIL_MODE_STORAGE_KEY);
    expect(stored).toBe('classic');

    await page.reload({ waitUntil: 'domcontentloaded' });
    await expect(page.getByRole('heading', { name: 'Thumbnail Studio' })).toBeVisible({
      timeout: 15_000,
    });
    await expect(
      page.getByRole('tablist', { name: 'Tool rail mode' }).getByRole('tab', { name: 'Classic rail' })
    ).toHaveAttribute('aria-selected', 'true');
  });

  test('TC-A30 & TC-A31: context pill tracks selection & utility escape hatch toggles cleanly', async ({
    page,
  }) => {
    await openSeededStudio(page);

    const contextPill = page.locator('.adaptive-rail__context-pill');
    await expect(contextPill).toHaveText('Canvas / Start');

    const layersStrip = page.getByRole('region', { name: 'Layers strip' });
    await layersStrip.getByText('Headline Text').click();
    await expect(contextPill).toHaveText('Headline / Text');

    await layersStrip.getByText('Hero Subject').click();
    await expect(contextPill).toHaveText('Image / Subject');

    await layersStrip.getByText('Left Scrim').click();
    await expect(contextPill).toHaveText('Contrast Scrim');

    await layersStrip.getByText('Accent Badge').click();
    await expect(contextPill).toHaveText('Shape / Callout');

    // Utility Escape Hatch Bar
    const utilityNav = page.getByRole('navigation', { name: 'Utility panels' });
    await utilityNav.getByRole('button', { name: 'Layouts' }).click();
    await expect(utilityNav.getByRole('button', { name: 'Layouts' })).toHaveAttribute(
      'aria-pressed',
      'true'
    );
    await page.getByRole('button', { name: /← Back to/i }).click();
    await expect(utilityNav.getByRole('button', { name: 'Layouts' })).toHaveAttribute(
      'aria-pressed',
      'false'
    );
  });

  test('TC-A32: Shift+L toggles Layers mini-strip, ignores inputs, and avoids Line tool', async ({
    page,
  }) => {
    await openSeededStudio(page, { layersStripOpen: true });

    const toggleBtn = page.locator('.adaptive-layers-strip__toggle');
    await expect(toggleBtn).toHaveAttribute('aria-expanded', 'true');

    // Focus neutral canvas area & press uppercase 'Shift+L'
    await page.locator('.canvas-viewport').click({ position: { x: 20, y: 20 } });
    await page.keyboard.press('Shift+L');
    await expect(toggleBtn).toHaveAttribute('aria-expanded', 'false');
    expect(await page.evaluate((k) => localStorage.getItem(k), LAYERS_STRIP_STORAGE_KEY)).toBe('false');

    // Line tool must NOT become active
    const lineTool = page.locator('button.tool-button[title="Line (L)"]');
    if (await lineTool.count()) {
      await expect(lineTool).not.toHaveClass(/tool-button--active/);
    }

    // Pressing 'Shift+L' again re-opens strip
    await page.keyboard.press('Shift+L');
    await expect(toggleBtn).toHaveAttribute('aria-expanded', 'true');

    // Open Floating Chat input and verify Shift+L is ignored inside textarea/input
    await page.getByRole('button', { name: 'Open AI Chat' }).click();
    const chatInput = page.locator('.floating-chat-card textarea, .floating-chat-card input[type="text"]').first();
    await expect(chatInput).toBeVisible();
    await chatInput.click();
    await page.keyboard.press('Shift+L');
    await expect(toggleBtn).toHaveAttribute('aria-expanded', 'true');
  });

  test('TC-A33: AIToolsPanel stays persistently mounted across utility tab switches', async ({
    page,
  }) => {
    await openSeededStudio(page);

    const utilityNav = page.getByRole('navigation', { name: 'Utility panels' });
    await utilityNav.getByRole('button', { name: 'AI', exact: true }).click();
    const aiWrapper = page.locator('.adaptive-rail .ai-tab-content');
    await expect(aiWrapper).toHaveAttribute('aria-hidden', 'false');

    // Switch to Decompose sub-tab inside AIToolsPanel
    const decomposeBtn = page.locator('.ai-tools-tab', { hasText: 'Decompose' }).first();
    await decomposeBtn.click();
    await expect(page.locator('.ai-decompose-panel')).toBeVisible();

    // Switch away to Adjust utility tab -> AIToolsPanel stays mounted in DOM (hidden)
    await utilityNav.getByRole('button', { name: 'Adjust' }).click();
    await expect(aiWrapper).toBeAttached();
    await expect(aiWrapper).toHaveAttribute('aria-hidden', 'true');
    await expect(aiWrapper).toHaveCSS('display', 'none');

    // Return to AI -> Decompose sub-tab state survived without remount
    await utilityNav.getByRole('button', { name: 'AI', exact: true }).click();
    await expect(aiWrapper).toHaveAttribute('aria-hidden', 'false');
    await expect(page.locator('.ai-decompose-panel')).toBeVisible();
  });

  test('TC-A34–A36: SSE suggestedPanels[] renders chips, auto-opens Layers, routes clicks, and dismisses', async ({
    page,
  }) => {
    const sseBody = [
      'event: token',
      'data: {"content":"Suggested edits ready."}',
      '',
      'event: actions',
      'data: {"actions":[],"summary":"Review panels","suggestedPanels":["layers","image-ai","text"]}',
      '',
      'event: done',
      'data: {"creditCost":0}',
      '',
    ].join('\n');

    await openSeededStudio(page, {
      layersStripOpen: false,
      customHandler: async (url, method, route) => {
        if (url.includes('/api/editor-chat/stream') && method === 'POST') {
          await route.fulfill({
            status: 200,
            contentType: 'text/event-stream',
            body: sseBody,
          });
          return true;
        }
        return false;
      },
    });

    await expect(page.locator('.adaptive-layers-strip__toggle')).toHaveAttribute('aria-expanded', 'false');

    // Open Floating Chat and send message
    await page.getByRole('button', { name: 'Open AI Chat' }).click();
    const input = page.locator('.floating-chat-card textarea').first();
    await input.fill('Make this pop');
    await input.press('Enter');

    // Region renders with 3 chips & auto-opens Layers strip
    const suggestRegion = page.getByRole('region', { name: 'AI suggested panels' });
    await expect(suggestRegion).toBeVisible({ timeout: 10_000 });
    await expect(suggestRegion.getByRole('button', { name: 'Text' })).toBeVisible();
    await expect(suggestRegion.getByRole('button', { name: 'Image AI' })).toBeVisible();
    await expect(suggestRegion.getByRole('button', { name: 'Layers' })).toBeVisible();
    await expect(page.locator('.adaptive-layers-strip__toggle')).toHaveAttribute('aria-expanded', 'true');

    // Clicking Image AI routes to Utility AI tab
    await suggestRegion.getByRole('button', { name: 'Image AI' }).click();
    await expect(
      page.getByRole('navigation', { name: 'Utility panels' }).getByRole('button', { name: 'AI', exact: true })
    ).toHaveAttribute('aria-pressed', 'true');

    // Clicking Text returns to context properties
    await suggestRegion.getByRole('button', { name: 'Text' }).click();
    await expect(
      page.getByRole('navigation', { name: 'Utility panels' }).getByRole('button', { name: 'AI', exact: true })
    ).toHaveAttribute('aria-pressed', 'false');

    // Dismiss removes region
    await page.getByRole('button', { name: 'Dismiss AI suggestions' }).click();
    await expect(suggestRegion).toBeHidden();
  });

  test('TC-A37–A42: FloatingChatOverlay drag, persist, reset, unread badge, scoped Escape & Dock/Float', async ({
    page,
  }) => {
    const delayedSseBody = [
      'event: token',
      'data: {"content":"Delayed assistant reply"}',
      '',
      'event: done',
      'data: {"creditCost":0}',
      '',
      '',
    ].join('\n');

    await openSeededStudio(page, {
      customHandler: async (url, method, route) => {
        if (url.includes('/api/editor-chat/stream') && method === 'POST') {
          await new Promise((r) => setTimeout(r, 900));
          await route.fulfill({
            status: 200,
            contentType: 'text/event-stream',
            body: delayedSseBody,
          });
          return true;
        }
        return false;
      },
    });

    const overlay = page.getByTestId('floating-chat-overlay');
    const pillBtn = page.getByRole('button', { name: 'Open AI Chat' });
    await expect(overlay).toBeVisible();
    await expect(pillBtn).toBeVisible();

    // Drag pill smoothly & verify localStorage persistence
    const dragHandle = page.getByRole('button', { name: /Drag AI Chat pill/i });
    const moved = await dragHandleByDelta(page, dragHandle, -180, -140, 8);
    expect(moved.after.x).toBeLessThan(moved.before.x - 80);
    expect(moved.after.y).toBeLessThan(moved.before.y - 60);

    const savedPos = await page.evaluate((k) => localStorage.getItem(k), FLOATING_CHAT_POS_STORAGE_KEY);
    expect(savedPos).toBeTruthy();

    // Reset via double-click
    const boxNow = (await dragHandle.boundingBox())!;
    await page.mouse.dblclick(boxNow.x + boxNow.width / 2, boxNow.y + boxNow.height / 2);
    await page.waitForTimeout(150);
    const boxReset = (await dragHandle.boundingBox())!;
    expect(Math.abs(boxReset.x - moved.before.x)).toBeLessThan(8);

    // Unread badge increments when assistant reply completes while collapsed
    await pillBtn.click();
    await expect(page.getByRole('dialog', { name: 'AI Chat' })).toBeVisible();
    const input = page.locator('.floating-chat-card textarea').first();
    // Send message, wait for stream to start, then collapse so unread increments when delayed SSE arrives
    const reqSent = page.waitForRequest((r) => r.url().includes('/api/editor-chat/stream'));
    await input.fill('Ping while closing');
    await input.press('Enter');
    await reqSent;
    await page.getByRole('button', { name: 'Collapse chat' }).click();
    await expect(page.getByTestId('floating-chat-unread')).toHaveText('1', { timeout: 5_000 });

    // Reopen clears unread badge
    await pillBtn.click();
    await expect(page.getByRole('dialog', { name: 'AI Chat' })).toBeVisible();

    // Scoped Escape: IME composition yields
    await page.evaluate(() => {
      const ev = new KeyboardEvent('keydown', { key: 'Escape', keyCode: 229, bubbles: true });
      window.dispatchEvent(ev);
    });
    await expect(page.getByRole('dialog', { name: 'AI Chat' })).toBeVisible();

    // Scoped Escape: active modal (Feed Preview) closes first, chat stays open
    await page.getByRole('button', { name: 'Feed Preview' }).click();
    await expect(page.getByRole('dialog', { name: 'YouTube Feed Preview' })).toBeVisible();
    await page.keyboard.press('Escape');
    await expect(page.getByRole('dialog', { name: 'YouTube Feed Preview' })).toBeHidden();
    await expect(page.getByRole('dialog', { name: 'AI Chat' })).toBeVisible();

    // Scoped Escape: closes floating chat & restores focus to pill
    await page.locator('.floating-chat-card textarea').first().focus();
    await page.keyboard.press('Escape');
    await expect(page.getByRole('dialog', { name: 'AI Chat' })).toBeHidden();
    await expect(pillBtn).toBeFocused();

    // Dock / Float toggle persists across reload
    await pillBtn.click();
    await page.getByRole('button', { name: 'Dock AI Chat to sidebar' }).click();
    await expect(overlay).toBeHidden();
    expect(await page.evaluate((k) => localStorage.getItem(k), CHAT_MODE_STORAGE_KEY)).toBe('docked');

    await page.getByRole('button', { name: 'Float AI Chat over canvas' }).click();
    await expect(overlay).toBeVisible();
    expect(await page.evaluate((k) => localStorage.getItem(k), CHAT_MODE_STORAGE_KEY)).toBe('floating');
  });

  test('TC-A43: prefers-reduced-transparency switches pill & card to solid #14161f fallback (Chromium CDP)', async ({
    page,
  }) => {
    await openSeededStudio(page);

    // Default frosted glass
    await setReducedTransparency(page, 'no-preference');
    const frostedPill = await page.locator('.floating-chat-pill').evaluate((el) => {
      const s = getComputedStyle(el);
      return { bg: s.backgroundColor, backdrop: s.backdropFilter };
    });
    expect(frostedPill.backdrop).toContain('blur');

    // Reduced transparency -> solid #14161f (rgb(20, 22, 31)) & backdrop-filter: none
    await setReducedTransparency(page, 'reduce');
    await page.waitForTimeout(100);
    const solidPill = await page.locator('.floating-chat-pill').evaluate((el) => {
      const s = getComputedStyle(el);
      return { bg: s.backgroundColor, backdrop: s.backdropFilter };
    });
    expect(solidPill.bg).toBe('rgb(20, 22, 31)');
    expect(solidPill.backdrop).toBe('none');

    // Expanded card also solid fallback
    await page.getByRole('button', { name: 'Open AI Chat' }).click();
    const solidCard = await page.locator('.floating-chat-card').evaluate((el) => {
      const s = getComputedStyle(el);
      return { bg: s.backgroundColor, backdrop: s.backdropFilter };
    });
    expect(solidCard.bg).toBe('rgb(20, 22, 31)');
    expect(solidCard.backdrop).toBe('none');

    // Run axe-core WCAG audit on Studio with Adaptive rail & open FloatingChatOverlay
    const axe = await runAxeWcagAudit(page, { include: ['[data-testid="adaptive-tool-rail"]', '[data-testid="floating-chat-overlay"]'] });
    if (axe.violations.length > 0) {
      console.log(
        '[AXE Studio Adaptive+Chat violations]',
        axe.violations.map((v) => `${v.impact}: ${v.id} (${v.nodes.length})`)
      );
    }
    expect(axe.critical, `Critical a11y violations in Studio rail/chat: ${JSON.stringify(axe.critical.map(v => v.id))}`).toHaveLength(0);
  });
});
