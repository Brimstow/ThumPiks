import { expect, request as playwrightRequest, test } from '@playwright/test';
import { loginViaUi } from './helpers/e2e-utils';
import {
  assertWebGL2Available,
  getFixturePath,
  measureCanvasRegionDelta,
  waitForBeautyCanvasReady,
  waitForRafTicks,
} from './helpers/face-avatar-e2e';

const BASE_URL = process.env.BASE_URL || 'http://localhost:8556';
const TEST_EMAIL = process.env.E2E_TEST_EMAIL || 'tester1@example.com';
const TEST_PASSWORD = process.env.E2E_TEST_PASSWORD || 'Test123!';
const IS_LOOPBACK_TARGET = ['localhost', '127.0.0.1', '::1'].includes(
  new URL(BASE_URL).hostname
);

test.describe('Face Avatars — Local Live Integration (0 AI Credits)', { tag: ['@local-live'] }, () => {
  test.describe.configure({ mode: 'serial' });
  test.skip(
    !IS_LOOPBACK_TARGET && process.env.ALLOW_REMOTE_LOCAL_LIVE !== '1',
    `Refusing to mutate non-loopback BASE_URL (${BASE_URL}) without ALLOW_REMOTE_LOCAL_LIVE=1`
  );

  const uniqueName = `E2E-PW-${Date.now()}`;
  const renamedName = `${uniqueName}-Renamed`;
  const createdAvatarIds: string[] = [];
  let savedStorageState: Awaited<
    ReturnType<import('@playwright/test').BrowserContext['storageState']>
  > | null = null;

  test.afterAll(async () => {
    if (createdAvatarIds.length === 0 || !savedStorageState) return;
    const api = await playwrightRequest.newContext({
      baseURL: BASE_URL,
      storageState: savedStorageState,
    });
    try {
      for (const id of createdAvatarIds) {
        const res = await api.delete(`/api/face-avatars/${encodeURIComponent(id)}`);
        expect(
          [200, 204, 404].includes(res.status()),
          `Cleanup DELETE /api/face-avatars/${id} failed with HTTP ${res.status()}`
        ).toBe(true);
      }
    } finally {
      await api.dispose();
    }
  });

  test('FA-LL-01..05: full CRUD, real upload, WebGL2 Beauty Studio bake, DB reload persistence, and delete cleanup', async ({
    page,
  }) => {
    // FA-LL-01: Real login + create avatar
    await loginViaUi(page, BASE_URL, TEST_EMAIL, TEST_PASSWORD);
    savedStorageState = await page.context().storageState();

    await page.goto(`${BASE_URL}/dashboard/avatars`, {
      waitUntil: 'domcontentloaded',
    });
    await assertWebGL2Available(page);
    await expect(page.getByRole('heading', { name: 'Face Avatars' })).toBeVisible({
      timeout: 15_000,
    });

    const createPromise = page.waitForResponse(
      (res) =>
        res.url().includes('/api/face-avatars') &&
        res.request().method() === 'POST' &&
        !res.url().includes('/photos') &&
        !res.url().includes('/expression-pack')
    );

    const newBtn = page.getByRole('button', { name: /New Avatar|Create Avatar/i }).first();
    await newBtn.click();
    await page.getByLabel('New avatar name').fill(uniqueName);
    await page.getByRole('button', { name: 'Create Avatar', exact: true }).click();

    const createRes = await createPromise;
    expect([200, 201]).toContain(createRes.status());
    const createJson = (await createRes.json()) as { avatar: { id: string } };
    const avatarId = createJson.avatar.id;
    createdAvatarIds.push(avatarId);

    // FA-LL-02: Real file upload via setInputFiles
    const uploadPromise = page.waitForResponse(
      (res) =>
        res.url().includes(`/api/face-avatars/${avatarId}/photos`) &&
        res.request().method() === 'POST'
    );
    await page.getByLabel('Upload face photo').setInputFiles(
      getFixturePath('face-single.jpg')
    );
    const uploadRes = await uploadPromise;
    expect([200, 201]).toContain(uploadRes.status());
    await expect(page.locator('[data-testid="avatar-photo-card"]')).toHaveCount(1, {
      timeout: 20_000,
    });

    // FA-LL-03: Appearance popover (Framing preset + trait mode) & reload persistence
    await page.getByRole('button', { name: /Appearance/i }).click();
    const framingPatchPromise = page.waitForResponse(
      (res) =>
        res.url().includes(`/api/face-avatars/${avatarId}`) &&
        res.request().method() === 'PATCH'
    );
    await page.getByLabel('Framing preset').selectOption('35mm_vlog');
    expect((await framingPatchPromise).status()).toBe(200);

    const traitPatchPromise = page.waitForResponse(
      (res) =>
        res.url().includes(`/api/face-avatars/${avatarId}`) &&
        res.request().method() === 'PATCH'
    );
    await page
      .getByRole('group', { name: 'Glasses trait mode' })
      .getByRole('button', { name: 'Keep' })
      .click();
    expect((await traitPatchPromise).status()).toBe(200);

    await page.reload({ waitUntil: 'domcontentloaded' });
    await expect(page.getByRole('heading', { name: 'Face Avatars' })).toBeVisible({
      timeout: 15_000,
    });
    await page.getByRole('button', { name: new RegExp(uniqueName) }).click();
    await expect(page.getByText(/35mm Vlog/i)).toBeVisible();
    await expect(page.getByText(/Glasses:\s*Keep/i)).toBeVisible();

    // FA-LL-04: Real WebGL2 Beauty Studio + MediaPipe + real POST /bake + reload persistence
    await page.getByRole('button', { name: 'Beauty Studio' }).first().click();
    const canvas = page.locator('[data-testid="beauty-studio-canvas"]');
    await waitForBeautyCanvasReady(page, canvas);

    const baselinePng = await canvas.screenshot();
    await page
      .getByRole('group', { name: 'Studio look presets' })
      .getByRole('button', { name: 'High-CTR Pop' })
      .click();
    await waitForRafTicks(page, 4);
    const editedPng = await canvas.screenshot();
    const delta = await measureCanvasRegionDelta(baselinePng, editedPng, {
      xPct: 0.25,
      yPct: 0.15,
      wPct: 0.5,
      hPct: 0.6,
    });
    expect(delta.meanDeltaRgb).toBeGreaterThan(0.3);
    expect(delta.maxChannelDelta).toBeGreaterThanOrEqual(5);

    const bakePromise = page.waitForResponse(
      (res) =>
        res.url().includes(`/api/face-avatars/${avatarId}/photos/`) &&
        res.url().includes('/bake') &&
        res.request().method() === 'POST'
    );
    const recipePromise = page.waitForResponse(
      (res) =>
        res.url().includes(`/api/face-avatars/${avatarId}`) &&
        res.request().method() === 'PATCH'
    );
    recipePromise.catch(() => null);
    await page.getByRole('button', { name: 'Save & Bake Photo' }).click();
    expect((await bakePromise).status()).toBe(200);
    expect((await recipePromise).status()).toBe(200);
    await expect(
      page.getByText('Polished photo and beauty recipe saved.')
    ).toBeVisible({ timeout: 20_000 });

    // Verify bake & recipe actually persisted across full page reload
    await page.reload({ waitUntil: 'domcontentloaded' });
    await expect(page.getByRole('heading', { name: 'Face Avatars' })).toBeVisible({
      timeout: 15_000,
    });
    const getRes = await page.request.get(
      `${BASE_URL}/api/face-avatars/${encodeURIComponent(avatarId)}`
    );
    expect(getRes.status()).toBe(200);
    const getJson = (await getRes.json()) as {
      avatar: {
        bakedRecipeJson?: { lookId?: string };
        photos: Array<{ bakedUrl?: string | null }>;
      };
    };
    expect(getJson.avatar.bakedRecipeJson?.lookId).toBe('high_ctr_pop');
    expect(getJson.avatar.photos[0]?.bakedUrl).toBeTruthy();

    // FA-LL-05: Rename & delete cleanly through UI
    await page.getByRole('button', { name: new RegExp(uniqueName) }).first().click();
    await page.getByRole('button', { name: 'Avatar options' }).click();
    await page.getByRole('menuitem', { name: 'Rename avatar' }).click();
    await page.getByLabel('Avatar name').fill(renamedName);
    await page.getByRole('button', { name: 'Save Name' }).click();
    await expect(page.getByRole('button', { name: new RegExp(renamedName) }).first()).toBeVisible({
      timeout: 15_000,
    });

    const deletePromise = page.waitForResponse(
      (res) =>
        res.url().includes(`/api/face-avatars/${avatarId}`) &&
        res.request().method() === 'DELETE'
    );
    await page.getByRole('button', { name: 'Avatar options' }).click();
    await page.getByRole('menuitem', { name: 'Delete avatar' }).click();
    await page.getByRole('button', { name: 'Confirm Delete' }).click();
    expect([200, 204]).toContain((await deletePromise).status());
  });
});
