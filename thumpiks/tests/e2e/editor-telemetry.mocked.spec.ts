import { test, expect } from '@playwright/test';
import {
  createSyntheticPngDataUri,
  mockBaseApiRoutes,
  seedEditorStorage,
} from './helpers/e2e-utils';

const BASE_URL = process.env.BASE_URL || 'http://localhost:8556';

let bgDataUri = '';

test.beforeAll(async () => {
  bgDataUri = await createSyntheticPngDataUri(1280, 720, { r: 20, g: 30, b: 50 });
});

interface TelemetryEvent {
  kind: string;
  severity: string;
  action?: string;
  message: string;
  stateSnapshot?: Record<string, unknown>;
  breadcrumbs?: Array<{ kind: string; action: string }>;
}

test.describe('Track A — Editor Telemetry & Isolated UX Budget (PR #42 & #45)', { tag: '@ci-mocked' }, () => {
  test('TC-A60–A64: layout_switched metadata, 10-event UX cap isolated from crashes, redaction & <=32KiB', async ({
    page,
  }) => {
    const batches: Array<{ bytes: number; events: TelemetryEvent[] }> = [];

    await page.setViewportSize({ width: 1600, height: 960 });
    await mockBaseApiRoutes(page, {
      authenticated: true,
      customHandler: async (url, method, route) => {
        if (url.includes('/api/telemetry/client-events') && method === 'POST') {
          const raw = route.request().postData() || '{}';
          const parsed = JSON.parse(raw) as { events?: TelemetryEvent[] };
          batches.push({
            bytes: Buffer.byteLength(raw, 'utf8'),
            events: parsed.events ?? [],
          });
          await route.fulfill({
            status: 202,
            json: { success: true, accepted: parsed.events?.length ?? 0 },
          });
          return true;
        }
        return false;
      },
    });

    await seedEditorStorage(page, {
      clearSession: true,
      railMode: 'adaptive',
      chatMode: 'floating',
      editorState: {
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
          ],
          layerOrder: ['bg-1'],
          selection: { layerIds: [] },
          activeTool: 'select',
          isModified: false,
        },
        version: 0,
      },
    });

    // Swallow the intentional probe error so Playwright doesn't fail the test
    page.on('pageerror', (err) => {
      if (!err.message.includes('telemetry-budget-probe') && !err.message.includes('REDACTED_PROBE')) {
        throw err;
      }
    });

    await page.goto(`${BASE_URL}/test-studio`, { waitUntil: 'domcontentloaded' });
    await expect(page.getByRole('heading', { name: 'Thumbnail Studio' })).toBeVisible({
      timeout: 15_000,
    });

    const railTablist = page.getByRole('tablist', { name: 'Tool rail mode' });
    const adaptiveTab = railTablist.getByRole('tab', { name: 'Adaptive rail' });
    const classicTab = railTablist.getByRole('tab', { name: 'Classic rail' });

    // Toggle rail 12 times (exceeds MAX_SESSION_UX_EVENTS = 10)
    for (let i = 0; i < 6; i++) {
      await classicTab.click();
      await adaptiveTab.click();
    }
    await page.waitForTimeout(300);

    const allEventsAfterToggle = batches.flatMap((b) => b.events);
    const uxEvents = allEventsAfterToggle.filter((e) => e.kind === 'layout_switched');
    expect(uxEvents.length).toBe(10);
    expect(uxEvents[0]).toMatchObject({
      kind: 'layout_switched',
      severity: 'info',
      action: 'rail:adaptive_to_classic',
    });
    expect(uxEvents[0].stateSnapshot?.railMode).toBe('classic');
    expect(
      uxEvents[0].breadcrumbs?.some(
        (b) => b.kind === 'layout_switch' && b.action === 'rail:adaptive_to_classic'
      )
    ).toBe(true);

    // Trigger an uncaught window error AFTER exhausting the UX budget
    await page.evaluate(() => {
      setTimeout(() => {
        throw new Error(
          'telemetry-budget-probe REDACTED_PROBE data:image/png;base64,iVBORw0KGgoAAAANSUhEUg=='
        );
      }, 0);
    });
    await page.waitForTimeout(400);

    const allEventsFinal = batches.flatMap((b) => b.events);
    const crashEvent = allEventsFinal.find(
      (e) => e.kind === 'window_error' && e.message.includes('telemetry-budget-probe')
    );
    expect(crashEvent, 'window_error must still emit after UX budget (10) is exhausted').toBeDefined();
    expect(crashEvent!.message).toContain('[REDACTED_DATA_URI]');
    expect(crashEvent!.message).not.toContain('iVBORw0KGgo');

    // Every emitted batch must be <= 32 KiB
    for (const batch of batches) {
      expect(batch.bytes).toBeLessThanOrEqual(32_768);
    }

    // Verify bfcache-safe flush listener pattern (no crash on visibilitychange/pagehide)
    await page.evaluate(() => {
      window.dispatchEvent(new Event('pagehide'));
      document.dispatchEvent(new Event('visibilitychange'));
    });
  });
});
