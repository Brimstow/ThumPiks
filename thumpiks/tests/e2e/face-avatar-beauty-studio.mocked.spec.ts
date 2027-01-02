import { expect, test } from '@playwright/test';
import {
  createSyntheticPngDataUri,
  dragHandleByDelta,
  seedOnboardingDismissed,
} from './helpers/e2e-utils';
import {
  assertSolidNonBlankPng,
  assertWebGL2Available,
  createSeededAvatar,
  createSeededPhoto,
  makeFixtureUrl,
  measureCanvasRegionDelta,
  setupFaceAvatarMocks,
  waitForBeautyCanvasReady,
  waitForRafTicks,
} from './helpers/face-avatar-e2e';

test.describe('Face Avatars — Beauty Studio (WebGL2 + MediaPipe)', { tag: ['@ci-mocked', '@face-avatar'] }, () => {
  test.beforeEach(async ({ page }) => {
    await seedOnboardingDismissed(page);
  });

  test('FA-BS-01/02/03: opens Beauty Studio with real WebGL2 + MediaPipe, applies look/sliders, Eyes & Teeth, Subtle Sculpt, and resets cleanly', async ({
    page,
  }) => {
    await setupFaceAvatarMocks(page, {
      initialAvatars: [
        createSeededAvatar({
          id: 'av-bs-1',
          name: 'Kells',
          photos: [
            createSeededPhoto({
              id: 'p-bs-1',
              avatarId: 'av-bs-1',
              rawUrl: makeFixtureUrl('face-single.jpg'),
              isPrimary: true,
            }),
          ],
        }),
      ],
    });

    await page.goto('/dashboard/avatars', { waitUntil: 'domcontentloaded' });
    await assertWebGL2Available(page);
    await expect(page.getByRole('heading', { name: 'Face Avatars' })).toBeVisible({
      timeout: 15_000,
    });

    await page.getByRole('button', { name: 'Beauty Studio' }).first().click();
    await expect(page.getByRole('heading', { name: /Beauty Studio — / })).toBeVisible();

    const canvas = page.locator('[data-testid="beauty-studio-canvas"]');
    await waitForBeautyCanvasReady(page, canvas);

    // Confirm real WebGL2 canvas (no 2D fallback image)
    await expect(page.locator('[data-testid="beauty-studio-fallback-img"]')).toHaveCount(0);
    await expect(
      page.getByText(/No clear face landmarks detected/i)
    ).toHaveCount(0);

    const baselinePng = await canvas.screenshot();
    await assertSolidNonBlankPng(baselinePng);

    // FA-BS-02: Apply High-CTR Pop preset and measure real face-ROI pixel delta
    const presetsGroup = page.getByRole('group', { name: 'Studio look presets' });
    await presetsGroup.getByRole('button', { name: 'High-CTR Pop' }).click();
    await expect(
      presetsGroup.getByRole('button', { name: 'High-CTR Pop' })
    ).toHaveAttribute('aria-pressed', 'true');
    await waitForRafTicks(page, 4);

    const afterLookPng = await canvas.screenshot();
    const lookDelta = await measureCanvasRegionDelta(baselinePng, afterLookPng, {
      xPct: 0.25,
      yPct: 0.15,
      wPct: 0.5,
      hPct: 0.6,
    });
    expect(lookDelta.meanDeltaRgb).toBeGreaterThan(0.3);
    expect(lookDelta.maxChannelDelta).toBeGreaterThanOrEqual(5);

    const bgDelta = await measureCanvasRegionDelta(baselinePng, afterLookPng, {
      xPct: 0.02,
      yPct: 0.02,
      wPct: 0.12,
      hPct: 0.12,
    });
    expect(bgDelta.meanDeltaRgb).toBeLessThan(0.25);

    // Reset All returns near baseline
    await page.getByRole('button', { name: 'Reset All' }).click();
    await waitForRafTicks(page, 4);
    const resetPng = await canvas.screenshot();
    const resetDelta = await measureCanvasRegionDelta(baselinePng, resetPng, {
      xPct: 0.25,
      yPct: 0.15,
      wPct: 0.5,
      hPct: 0.6,
    });
    expect(resetDelta.meanDeltaRgb).toBeLessThan(1.5);

    // FA-BS-03: Eyes & Teeth accordion + Subtle Sculpt double-click reset
    const eyesBtn = page.getByRole('button', { name: 'Eyes & Teeth' });
    await eyesBtn.click();
    await expect(eyesBtn).toHaveAttribute('aria-expanded', 'true');
    await page.locator('#beauty-eye-brighten').fill('90');
    await page.locator('#beauty-teeth-whiten').fill('85');
    await waitForRafTicks(page, 4);
    const afterEyesPng = await canvas.screenshot();
    const eyesDelta = await measureCanvasRegionDelta(baselinePng, afterEyesPng, {
      xPct: 0.28,
      yPct: 0.25,
      wPct: 0.44,
      hPct: 0.45,
    });
    expect(eyesDelta.meanDeltaRgb).toBeGreaterThan(0.02);
    expect(eyesDelta.maxChannelDelta).toBeGreaterThanOrEqual(4);

    const sculptBtn = page.getByRole('button', { name: 'Subtle Sculpt' });
    await sculptBtn.click();
    await expect(sculptBtn).toHaveAttribute('aria-expanded', 'true');
    const jawSlider = page.locator('#beauty-sculpt-jaw');
    await jawSlider.fill('45');
    expect(await jawSlider.inputValue()).toBe('45');
    await jawSlider.dblclick();
    await expect(jawSlider).toHaveValue('0');
  });

  test('FA-BS-04/05: supports Zoom + Tap-to-Heal spot pins/undo/clear and Before/After Split Wipe + Space flash', async ({
    page,
  }) => {
    await setupFaceAvatarMocks(page);

    await page.goto('/dashboard/avatars', { waitUntil: 'domcontentloaded' });
    await assertWebGL2Available(page);
    await page.getByRole('button', { name: 'Beauty Studio' }).first().click();
    const canvas = page.locator('[data-testid="beauty-studio-canvas"]');
    await waitForBeautyCanvasReady(page, canvas);

    // FA-BS-04: 2x zoom + Tap-to-Heal spot placement
    await page
      .getByRole('group', { name: 'Preview zoom controls' })
      .getByRole('button', { name: '2×' })
      .click();
    const healToggle = page.getByRole('button', { name: /Tap-to-Heal/ });
    await healToggle.click();
    await expect(healToggle).toHaveAttribute('aria-pressed', 'true');
    await page
      .getByRole('group', { name: 'Spot heal brush size' })
      .getByRole('button', { name: 'Wide' })
      .click();

    const beforeSpotPng = await canvas.screenshot();
    const overlay = page.locator('[data-testid="spot-heal-overlay"]');
    const box = await overlay.boundingBox();
    expect(box).not.toBeNull();
    await page.mouse.click(box!.x + box!.width * 0.5, box!.y + box!.height * 0.45);
    await waitForRafTicks(page, 4);

    // Toggle pins on to verify persistent marker
    const pinsBtn = page.getByRole('button', { name: 'Toggle spot heal pin markers' });
    await pinsBtn.click();
    await expect(pinsBtn).toHaveAttribute('aria-pressed', 'true');
    await expect(page.locator('[data-testid="spot-heal-pin"]')).toHaveCount(1);

    const afterSpotPng = await canvas.screenshot();
    const spotDelta = await measureCanvasRegionDelta(beforeSpotPng, afterSpotPng);
    expect(spotDelta.maxChannelDelta).toBeGreaterThan(0);

    // Undo then re-tap and Clear
    await page.getByRole('button', { name: 'Undo last spot heal' }).click();
    await expect(page.locator('[data-testid="spot-heal-pin"]')).toHaveCount(0);
    await page.mouse.click(box!.x + box!.width * 0.52, box!.y + box!.height * 0.46);
    await expect(page.locator('[data-testid="spot-heal-pin"]')).toHaveCount(1);
    await page.getByRole('button', { name: 'Clear spot heals for this photo' }).click();
    await expect(page.locator('[data-testid="spot-heal-pin"]')).toHaveCount(0);

    // Disable heal mode before testing comparison shortcuts
    await healToggle.click();

    // FA-BS-05: Split Wipe & Hold Original (canvas remains mounted across modes)
    const compareGroup = page.getByRole('group', { name: 'Comparison mode' });
    await compareGroup.getByRole('button', { name: 'Split Wipe' }).click();
    await expect(canvas).toHaveCount(1);

    const divider = page.getByRole('slider', { name: 'Before and after split divider' });
    await expect(divider).toHaveAttribute('aria-valuenow', '50');
    const clip = page.locator('[data-testid="before-after-split-clip"]');
    const clipBefore = await clip.evaluate((el) => getComputedStyle(el).clipPath);
    await dragHandleByDelta(page, divider, 60, 0, 6);
    const clipAfter = await clip.evaluate((el) => getComputedStyle(el).clipPath);
    expect(clipAfter).not.toBe(clipBefore);

    await divider.focus();
    await page.keyboard.press('Home');
    await expect(divider).toHaveAttribute('aria-valuenow', '0');
    await page.keyboard.press('End');
    await expect(divider).toHaveAttribute('aria-valuenow', '100');

    // Hold Original + Space hold-to-flash
    await compareGroup.getByRole('button', { name: 'Hold Original' }).click();
    await expect(canvas).toHaveCount(1);
    // Blur button so Space triggers comparison hold-to-flash
    await page.evaluate(() => (document.activeElement as HTMLElement | null)?.blur());
    await page.keyboard.down('Space');
    await expect(page.getByText('Showing Original')).toBeVisible();
    await page.keyboard.up('Space');
    await expect(page.getByText('Showing Original')).toBeHidden();
  });

  test('FA-BS-06/07: saves baked JPEG + recipe with partial-failure retry and bakes full reference pool', async ({
    page,
  }) => {
    const state = await setupFaceAvatarMocks(page, {
      initialAvatars: [
        createSeededAvatar({
          id: 'av-bake',
          name: 'Kells',
          photos: [
            createSeededPhoto({
              id: 'p-1',
              avatarId: 'av-bake',
              rawUrl: makeFixtureUrl('face-single.jpg'),
              isPrimary: true,
              sortOrder: 0,
            }),
            createSeededPhoto({
              id: 'p-2',
              avatarId: 'av-bake',
              rawUrl: makeFixtureUrl('face-single.jpg'),
              isPrimary: false,
              sortOrder: 1,
            }),
          ],
        }),
      ],
    });
    state.failNextRecipePatch = { status: 500, error: 'DB temporarily busy' };

    await page.goto('/dashboard/avatars', { waitUntil: 'domcontentloaded' });
    await page.getByRole('button', { name: 'Beauty Studio' }).first().click();
    const canvas = page.locator('[data-testid="beauty-studio-canvas"]');
    await waitForBeautyCanvasReady(page, canvas);

    await page
      .getByRole('group', { name: 'Studio look presets' })
      .getByRole('button', { name: 'Clean Studio' })
      .click();
    await page.getByRole('button', { name: 'Save & Bake Photo' }).click();

    await expect(
      page.getByRole('button', { name: 'Retry Saving Recipe' })
    ).toBeVisible({ timeout: 15_000 });
    expect(state.bakeRequests.length).toBe(1);
    expect(state.bakeRequests[0].contentType).toBe('image/jpeg');
    expect(state.bakeRequests[0].bytes).toBeGreaterThan(1000);

    // Retry only persists recipe (no duplicate /bake upload)
    await page.getByRole('button', { name: 'Retry Saving Recipe' }).click();
    await expect(
      page.getByText('Polished photo and beauty recipe saved.')
    ).toBeVisible({ timeout: 15_000 });
    expect(state.bakeRequests.length).toBe(1);

    // FA-BS-07: Apply to Reference Pool (2)
    await page.getByRole('button', { name: 'Apply to Reference Pool (2)' }).click();
    await expect
      .poll(() => state.bakeRequests.length, { timeout: 25_000 })
      .toBe(3);
    expect(
      state.bakeRequests
        .slice(1)
        .map((r) => r.photoId)
        .sort()
    ).toEqual(['p-1', 'p-2']);
  });

  test('FA-BS-08: detects no-face warm image and displays skin-tone fallback banner', async ({
    page,
  }) => {
    const warmUri = await createSyntheticPngDataUri(960, 540, {
      r: 225,
      g: 165,
      b: 120,
    });
    await setupFaceAvatarMocks(page, {
      initialAvatars: [
        createSeededAvatar({
          id: 'av-noface',
          name: 'WarmBG',
          photos: [
            createSeededPhoto({
              id: 'p-nf',
              avatarId: 'av-noface',
              rawUrl: warmUri,
              isPrimary: true,
            }),
          ],
        }),
      ],
    });

    await page.goto('/dashboard/avatars', { waitUntil: 'domcontentloaded' });
    await page.getByRole('button', { name: 'Beauty Studio' }).first().click();
    await expect(
      page.getByText(/No clear face landmarks detected/i)
    ).toBeVisible({ timeout: 30_000 });
    await expect(page.locator('#beauty-skin-smooth')).toBeEnabled();
    await expect(page.locator('#beauty-skin-dark-circles')).toBeDisabled();
    await expect(page.locator('#beauty-skin-nasolabial')).toBeDisabled();
    await page.getByRole('button', { name: 'Eyes & Teeth' }).click();
    await expect(page.locator('#beauty-eye-brighten')).toBeDisabled();
    await page.getByRole('button', { name: 'Subtle Sculpt' }).click();
    await expect(page.locator('#beauty-sculpt-jaw')).toBeDisabled();
  });
});
