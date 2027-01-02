import { expect, test } from '@playwright/test';
import {
  createSyntheticPngBuffer,
  seedOnboardingDismissed,
} from './helpers/e2e-utils';
import {
  assertSolidNonBlankPng,
  assertWebGL2Available,
  createSeededAvatar,
  createSeededPhoto,
  createTransparentCutoutPngBuffer,
  getFixturePath,
  makeFixtureUrl,
  measureCanvasRegionDelta,
  openQuickEditWithFixture,
  seedStudioWithImageLayer,
  setupFaceAvatarMocks,
  waitForRafTicks,
} from './helpers/face-avatar-e2e';

test.describe('Face Polish Modal & Async AI Studio Passes', { tag: ['@ci-mocked', '@face-avatar'] }, () => {
  test.beforeEach(async ({ page }) => {
    await seedOnboardingDismissed(page);
  });

  test('FA-FP-01/02/05: 2-face MediaPipe detection, per-face mask targeting, and single-face guard for AI passes', async ({
    page,
  }) => {
    await setupFaceAvatarMocks(page);
    await openQuickEditWithFixture(page, getFixturePath('face-two-people.jpg'));
    await assertWebGL2Available(page);

    await page.getByRole('button', { name: 'Face Polish' }).click();
    const dialog = page.getByRole('dialog');
    await expect(
      dialog.getByRole('heading', { name: /Face Polish/i })
    ).toBeVisible();

    const targetGroup = dialog.getByRole('group', {
      name: 'Target face selection',
    });
    await expect(targetGroup).toBeVisible({ timeout: 30_000 });
    await expect(
      targetGroup.getByRole('button', { name: 'All Faces (2)' })
    ).toHaveAttribute('aria-pressed', 'true');

    const canvas = dialog.locator('canvas');
    await expect(canvas).toBeVisible();
    await waitForRafTicks(page, 4);
    await assertSolidNonBlankPng(await canvas.screenshot());

    // FA-FP-05: Multi-face guard on AI Studio Passes tab
    await dialog.getByRole('tab', { name: 'AI Studio Passes' }).click();
    await expect(
      dialog.getByText(/Multiple faces detected — select a single face/i)
    ).toBeVisible();
    await expect(
      dialog.getByRole('button', { name: 'Run Natural Skin Texture' })
    ).toBeDisabled();
    await expect(
      dialog.getByRole('button', { name: 'Run Match Scene Lighting' })
    ).toBeEnabled();

    await targetGroup.getByRole('button', { name: 'Face 1' }).click();
    await expect(
      dialog.getByRole('button', { name: 'Run Natural Skin Texture' })
    ).toBeEnabled();

    // FA-FP-02: Per-face WebGL2 delta check across both left & right ROIs
    // (dedupeFaces sorts largest face area first, so Face 1 may be left OR right)
    const leftFaceRoi = { xPct: 0.12, yPct: 0.15, wPct: 0.22, hPct: 0.42 };
    const rightFaceRoi = { xPct: 0.65, yPct: 0.15, wPct: 0.22, hPct: 0.42 };

    await dialog.getByRole('tab', { name: /Live Retouch/ }).click();
    const baseline = await canvas.screenshot();
    await dialog
      .getByRole('group', { name: 'Studio look presets' })
      .getByRole('button', { name: 'High-CTR Pop' })
      .click();
    await waitForRafTicks(page, 4);
    const afterFace1 = await canvas.screenshot();
    const f1Left = await measureCanvasRegionDelta(baseline, afterFace1, leftFaceRoi);
    const f1Right = await measureCanvasRegionDelta(baseline, afterFace1, rightFaceRoi);
    expect(Math.max(f1Left.meanDeltaRgb, f1Right.meanDeltaRgb)).toBeGreaterThan(0.25);
    expect(Math.min(f1Left.meanDeltaRgb, f1Right.meanDeltaRgb)).toBeLessThan(0.05);

    const firstWasLeft = f1Left.meanDeltaRgb > f1Right.meanDeltaRgb;
    const firstRoi = firstWasLeft ? leftFaceRoi : rightFaceRoi;
    const secondRoi = firstWasLeft ? rightFaceRoi : leftFaceRoi;

    await targetGroup.getByRole('button', { name: 'Face 2' }).click();
    await waitForRafTicks(page, 4);
    const afterFace2 = await canvas.screenshot();
    const f2FirstRoi = await measureCanvasRegionDelta(baseline, afterFace2, firstRoi);
    const f2SecondRoi = await measureCanvasRegionDelta(baseline, afterFace2, secondRoi);
    expect(f2SecondRoi.meanDeltaRgb).toBeGreaterThan(0.25);
    expect(f2FirstRoi.meanDeltaRgb).toBeLessThan(0.05);

    await dialog.getByRole('button', { name: 'Apply Polish' }).click();
    await expect(dialog).toBeHidden({ timeout: 15_000 });
  });

  test('FA-FP-03: 0-face warm background disables face sliders & face-crop AI passes while keeping Tap-to-Heal & Match Scene Lighting', async ({
    page,
  }) => {
    await setupFaceAvatarMocks(page);
    const warmBuf = await createSyntheticPngBuffer(960, 540, {
      r: 225,
      g: 165,
      b: 120,
    });
    await openQuickEditWithFixture(page, {
      name: 'no-face-warm.png',
      mimeType: 'image/png',
      buffer: warmBuf,
    });

    await page.getByRole('button', { name: 'Face Polish' }).click();
    const dialog = page.getByRole('dialog');
    await expect(
      dialog.getByText(/No face detected in this thumbnail/i)
    ).toBeVisible({ timeout: 30_000 });

    await expect(dialog.locator('#beauty-skin-smooth')).toBeDisabled();
    await expect(
      dialog.getByRole('button', { name: /Tap-to-Heal/ })
    ).toBeEnabled();

    await dialog.getByRole('tab', { name: 'AI Studio Passes' }).click();
    await expect(
      dialog.getByRole('button', { name: 'Run Natural Skin Texture' })
    ).toBeDisabled();
    await expect(
      dialog.getByRole('button', { name: 'Run Fix Glasses Glare' })
    ).toBeDisabled();
    await expect(
      dialog.getByRole('button', { name: 'Run Swap Expression' })
    ).toBeDisabled();
    await expect(
      dialog.getByRole('button', { name: 'Run Match Scene Lighting' })
    ).toBeEnabled();
  });

  test('FA-FP-04: loads & saves Avatar Polish Default without spot heals', async ({
    page,
  }) => {
    const state = await setupFaceAvatarMocks(page, {
      initialAvatars: [
        createSeededAvatar({
          id: 'av-def',
          name: 'Kells',
          postGenRecipeJson: {
            version: 1,
            lookId: 'soft_glam',
            masterIntensity: 85,
            skin: {
              smooth: 30,
              textureClarity: 20,
              deShine: 10,
              rednessBlemish: 15,
              darkCircles: 10,
              nasolabial: 5,
              warmth: 10,
              radiance: 10,
            },
            eyesAndTeeth: { eyeSparkle: 15, eyeBrighten: 10, teethWhiten: 10 },
            sculpt: { jawlineSlim: 0, eyeEnlarge: 0, smileLift: 0, highCrown: 0 },
            spotHealsByPhotoId: {},
          },
        }),
      ],
    });

    await openQuickEditWithFixture(page, getFixturePath('face-single.jpg'));
    await page.getByRole('button', { name: 'Face Polish' }).click();
    const dialog = page.getByRole('dialog');
    await expect(dialog.getByText('Detecting faces…')).toBeHidden({
      timeout: 30_000,
    });

    await dialog.getByRole('button', { name: 'Load Default' }).click();
    await expect(
      dialog.getByText('Loaded default polish from Kells.')
    ).toBeVisible();
    await expect(dialog.locator('#beauty-skin-smooth')).toHaveValue('30');

    await dialog.locator('#beauty-skin-smooth').fill('72');
    // Place a spot heal so the assertion genuinely proves spotHealsByPhotoId stripping
    await dialog.getByRole('button', { name: /Tap-to-Heal/ }).click();
    const canvasBox = await dialog.locator('canvas').boundingBox();
    expect(canvasBox).not.toBeNull();
    await page.mouse.click(
      canvasBox!.x + canvasBox!.width * 0.5,
      canvasBox!.y + canvasBox!.height * 0.45
    );
    await dialog.getByRole('button', { name: 'Save as Avatar Default' }).click();
    await expect
      .poll(() => state.patchRequests.length, { timeout: 10_000 })
      .toBe(1);
    const saved = state.patchRequests[0].body.postGenRecipeJson as {
      skin: { smooth: number };
      spotHealsByPhotoId: Record<string, unknown>;
    };
    expect(saved.skin.smooth).toBe(72);
    expect(saved.spotHealsByPhotoId).toEqual({});
  });

  test('FA-FP-06/07/08: AI pass lifecycle — pause/resume, concurrent edit conflict, Apply AI Result, and Revert', async ({
    page,
  }) => {
    const state = await setupFaceAvatarMocks(page);
    state.polishJobSequence = [
      {
        id: 'pj-life',
        avatarId: null,
        passType: 'pore_restore',
        tier: 'standard',
        status: 'queued',
        modelLabel: 'Seedream 5.5',
        resultUrl: null,
        resultWidth: null,
        resultHeight: null,
        creditsReserved: 10,
        creditsRefunded: 0,
        errorMessage: null,
        createdAt: '2027-01-01T00:00:00.000Z',
        updatedAt: '2027-01-01T00:00:00.000Z',
      },
      {
        id: 'pj-life',
        avatarId: null,
        passType: 'pore_restore',
        tier: 'standard',
        status: 'processing',
        modelLabel: 'Seedream 5.5',
        resultUrl: null,
        resultWidth: null,
        resultHeight: null,
        creditsReserved: 10,
        creditsRefunded: 0,
        errorMessage: null,
        createdAt: '2027-01-01T00:00:00.000Z',
        updatedAt: '2027-01-01T00:00:01.000Z',
      },
      {
        id: 'pj-life',
        avatarId: null,
        passType: 'pore_restore',
        tier: 'standard',
        status: 'completed',
        modelLabel: 'Seedream 5.5',
        resultUrl: makeFixtureUrl('polished-out.jpg'),
        resultWidth: 512,
        resultHeight: 512,
        creditsReserved: 10,
        creditsRefunded: 0,
        errorMessage: null,
        createdAt: '2027-01-01T00:00:00.000Z',
        updatedAt: '2027-01-01T00:00:02.000Z',
      },
    ];
    state.holdPolishAtIndex = 1;

    await openQuickEditWithFixture(page, getFixturePath('face-single.jpg'));
    await page.getByRole('button', { name: 'Face Polish' }).click();
    const dialog = page.getByRole('dialog');
    await expect(dialog.getByText('Detecting faces…')).toBeHidden({
      timeout: 30_000,
    });

    // Apply live retouch edit before starting AI pass
    await dialog.locator('#beauty-skin-smooth').fill('40');

    await dialog.getByRole('tab', { name: 'AI Studio Passes' }).click();
    await dialog
      .getByRole('group', { name: 'AI Studio Pass quality tier' })
      .getByRole('button', { name: /Standard/ })
      .click();
    await dialog.getByRole('button', { name: 'Run Natural Skin Texture' }).click();

    await expect(
      dialog.getByRole('button', { name: 'Stop waiting for AI pass' })
    ).toBeVisible({ timeout: 10_000 });
    await expect(dialog.getByRole('button', { name: 'Apply Polish' })).toBeDisabled();
    expect(state.polishStartRequests.length).toBe(1);

    // Pause polling (does NOT re-submit POST)
    await dialog.getByRole('button', { name: 'Stop waiting for AI pass' }).click();
    await expect(dialog.getByRole('button', { name: 'Check Status' })).toBeVisible();
    await expect(
      dialog.getByRole('button', { name: 'Run Natural Skin Texture' })
    ).toBeDisabled();

    // Edit Live Retouch while paused to trigger conflict banner on completion
    await dialog.getByRole('tab', { name: /Live Retouch/ }).click();
    await dialog.locator('#beauty-skin-smooth').fill('75');

    // Release mock job to completed and resume polling
    state.holdPolishAtIndex = undefined;
    await dialog.getByRole('tab', { name: 'AI Studio Passes' }).click();
    await dialog.getByRole('button', { name: 'Check Status' }).click();

    await expect(
      dialog.getByText(/Your AI Studio Pass finished while you edited Live Retouch/i)
    ).toBeVisible({ timeout: 15_000 });
    expect(state.polishStartRequests.length).toBe(1);

    // Choose Apply AI Result -> resets live sliders + shows Revert AI Pass
    await dialog.getByRole('button', { name: 'Apply AI Result' }).click();
    await expect(dialog.getByRole('button', { name: 'Revert AI Pass' })).toBeVisible();
    await dialog.getByRole('tab', { name: /Live Retouch/ }).click();
    await expect(dialog.locator('#beauty-skin-smooth')).toHaveValue('0');

    // Revert restores pre-AI recipe (40)
    await dialog.getByRole('tab', { name: 'AI Studio Passes' }).click();
    await dialog.getByRole('button', { name: 'Revert AI Pass' }).click();
    await expect(
      dialog.getByRole('button', { name: 'Revert AI Pass' })
    ).toBeHidden();
    await dialog.getByRole('tab', { name: /Live Retouch/ }).click();
    await expect(dialog.locator('#beauty-skin-smooth')).toHaveValue('40');
  });

  test('FA-FP-09/10: handles AI pass failure refund alert and Swap Expression picker payload', async ({
    page,
  }) => {
    const state = await setupFaceAvatarMocks(page, {
      initialAvatars: [
        createSeededAvatar({
          id: 'av-swap',
          name: 'Kells',
          photos: [
            createSeededPhoto({
              id: 'p-ref',
              avatarId: 'av-swap',
              rawUrl: makeFixtureUrl('face-single.jpg'),
              isPrimary: true,
              pool: 'reference',
            }),
            createSeededPhoto({
              id: 'p-expr-shock',
              avatarId: 'av-swap',
              rawUrl: makeFixtureUrl('expr-shocked.jpg'),
              expression: 'shocked',
              isPrimary: false,
              pool: 'gallery',
              isActiveReference: false,
            }),
          ],
        }),
      ],
    });

    state.polishJobSequence = [
      {
        id: 'pj-fail',
        avatarId: null,
        passType: 'glare_fix',
        tier: 'pro',
        status: 'queued',
        modelLabel: 'Nano Banana 3',
        resultUrl: null,
        resultWidth: null,
        resultHeight: null,
        creditsReserved: 20,
        creditsRefunded: 0,
        errorMessage: null,
        createdAt: '2027-01-01T00:00:00.000Z',
        updatedAt: '2027-01-01T00:00:00.000Z',
      },
      {
        id: 'pj-fail',
        avatarId: null,
        passType: 'glare_fix',
        tier: 'pro',
        status: 'failed',
        modelLabel: 'Nano Banana 3',
        resultUrl: null,
        resultWidth: null,
        resultHeight: null,
        creditsReserved: 20,
        creditsRefunded: 20,
        errorMessage: 'Provider timeout',
        createdAt: '2027-01-01T00:00:00.000Z',
        updatedAt: '2027-01-01T00:00:01.000Z',
      },
    ];

    await openQuickEditWithFixture(page, getFixturePath('face-single.jpg'));
    await page.getByRole('button', { name: 'Face Polish' }).click();
    const dialog = page.getByRole('dialog');
    await expect(dialog.getByText('Detecting faces…')).toBeHidden({
      timeout: 30_000,
    });

    await dialog.getByRole('tab', { name: 'AI Studio Passes' }).click();
    await dialog.getByRole('button', { name: 'Run Fix Glasses Glare' }).click();
    await expect(dialog.getByRole('alert')).toContainText(/Provider timeout/i, {
      timeout: 15_000,
    });

    // FA-FP-10: Swap Expression initially disabled until expression thumbnail picked
    const swapBtn = dialog.getByRole('button', { name: 'Run Swap Expression' });
    await expect(swapBtn).toBeDisabled();
    await dialog
      .getByRole('group', { name: 'Expression reference photos' })
      .getByRole('button', { name: /Shocked/i })
      .click();
    await expect(swapBtn).toBeEnabled();

    state.polishJobSequence = undefined;
    await swapBtn.click();
    await expect
      .poll(() => state.polishStartRequests.length, { timeout: 10_000 })
      .toBe(2);
    expect(state.polishStartRequests[1].body).toMatchObject({
      passType: 'expression_swap',
      avatarId: 'av-swap',
      expressionPhotoId: 'p-expr-shock',
    });
  });

  test('FA-FP-11: Studio mount wires transparent cutout preserveAlpha guard on Match Scene Lighting', async ({
    page,
  }) => {
    const cutoutBuf = await createTransparentCutoutPngBuffer(512, 512);
    await setupFaceAvatarMocks(page, {
      extraFixtures: {
        'cutout-face.png': { buffer: cutoutBuf, contentType: 'image/png' },
      },
    });
    await seedStudioWithImageLayer(
      page,
      makeFixtureUrl('cutout-face.png'),
      512,
      512
    );

    await page.goto('/test-studio', { waitUntil: 'domcontentloaded' });
    const polishBtn = page.getByRole('button', { name: 'Face Polish' });
    await expect(polishBtn).toBeVisible({ timeout: 20_000 });
    await polishBtn.click();

    const dialog = page.getByRole('dialog');
    await expect(
      dialog.getByRole('heading', { name: /Face Polish · /i })
    ).toBeVisible();
    await dialog.getByRole('tab', { name: 'AI Studio Passes' }).click();
    await expect(
      dialog.getByText(/Unavailable on transparent cutout layers/i)
    ).toBeVisible();
    await expect(
      dialog.getByRole('button', { name: 'Run Match Scene Lighting' })
    ).toBeDisabled();
  });
});
