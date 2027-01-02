import { expect, test } from '@playwright/test';
import { runAxeWcagAudit, seedOnboardingDismissed } from './helpers/e2e-utils';
import {
  createSeededAvatar,
  createSeededPhoto,
  makeFixtureUrl,
  setupFaceAvatarMocks,
} from './helpers/face-avatar-e2e';

test.describe('Face Avatars — Expressions, Photo Variants & Prompt Chains', { tag: ['@ci-mocked', '@face-avatar'] }, () => {
  test.beforeEach(async ({ page }) => {
    await seedOnboardingDismissed(page);
  });

  test('FA-EX-01/02/03: Expression Studio dynamic pricing, partial refund across tab switch, and Custom Expression', async ({
    page,
  }) => {
    const state = await setupFaceAvatarMocks(page, {
      initialAvatars: [
        createSeededAvatar({
          id: 'av-ex',
          name: 'Kells',
          photos: [
            createSeededPhoto({
              id: 'p-ex-1',
              avatarId: 'av-ex',
              rawUrl: makeFixtureUrl('face-single.jpg'),
              isPrimary: true,
            }),
          ],
        }),
      ],
    });

    state.expressionJobSequence = [
      {
        id: 'ej-1',
        avatarId: 'av-ex',
        status: 'queued',
        slots: [
          { expression: 'shocked', status: 'pending' },
          { expression: 'excited', status: 'pending' },
        ],
        creditsReserved: 40,
        creditsRefunded: 0,
        createdAt: '2027-01-01T00:00:00.000Z',
        updatedAt: '2027-01-01T00:00:00.000Z',
      },
      {
        id: 'ej-1',
        avatarId: 'av-ex',
        status: 'processing',
        slots: [
          { expression: 'shocked', status: 'completed', photoId: 'gp-shocked-1' },
          { expression: 'excited', status: 'pending' },
        ],
        creditsReserved: 40,
        creditsRefunded: 0,
        createdAt: '2027-01-01T00:00:00.000Z',
        updatedAt: '2027-01-01T00:00:01.000Z',
      },
      {
        id: 'ej-1',
        avatarId: 'av-ex',
        status: 'partial',
        slots: [
          { expression: 'shocked', status: 'completed', photoId: 'gp-shocked-1' },
          { expression: 'excited', status: 'failed', error: 'Safety filter' },
        ],
        creditsReserved: 40,
        creditsRefunded: 20,
        createdAt: '2027-01-01T00:00:00.000Z',
        updatedAt: '2027-01-01T00:00:02.000Z',
      },
    ];

    await page.goto('/dashboard/avatars', { waitUntil: 'domcontentloaded' });
    await expect(page.getByRole('heading', { name: 'Face Avatars' })).toBeVisible({
      timeout: 15_000,
    });

    await page.getByRole('tab', { name: /Expression Studio/ }).click();
    await expect(
      page.getByRole('button', { name: 'Generate 6 Reactions (120 cr)' })
    ).toBeVisible();

    await page.getByRole('button', { name: 'Clear' }).click();
    await page.getByRole('button', { name: 'Shocked', exact: true }).click();
    await page.getByRole('button', { name: 'Excited', exact: true }).click();
    await expect(
      page.getByRole('button', { name: 'Generate 2 Reactions (40 cr)' })
    ).toBeVisible();

    // Switch tier to Standard (10 cr) -> 20 cr, then back to Pro (20 cr) -> 40 cr
    const tierGroup = page.getByRole('group', { name: 'Expression pack quality tier' });
    await tierGroup.getByRole('button', { name: /Standard/ }).click();
    await expect(
      page.getByRole('button', { name: 'Generate 2 Reactions (20 cr)' })
    ).toBeVisible();
    await tierGroup.getByRole('button', { name: /Pro/ }).click();

    // FA-EX-02: Start job, switch to Reference Pool tab, verify polling survives
    await page.getByRole('button', { name: 'Generate 2 Reactions (40 cr)' }).click();
    await expect
      .poll(() => state.expressionStartRequests.length, { timeout: 10_000 })
      .toBe(1);
    expect(state.expressionStartRequests[0].idempotencyKey).toBeTruthy();

    const pollsBeforeHide = state.expressionPollIndex.get('ej-1') ?? 0;
    await page.getByRole('tab', { name: /Reference Pool/ }).click();
    await expect
      .poll(() => state.expressionPollIndex.get('ej-1') ?? 0, {
        timeout: 10_000,
      })
      .toBeGreaterThan(pollsBeforeHide);
    await page.getByRole('tab', { name: /Expression Studio/ }).click();

    await expect(
      page.getByText(/Refunded 20 cr for failed slots/i)
    ).toBeVisible({ timeout: 15_000 });
    await expect(page.locator('[data-testid="gallery-photo-card"]')).toHaveCount(1);

    // FA-EX-03: Custom Expression mode + quick chip
    await page
      .getByRole('group', { name: 'Expression generation mode' })
      .getByRole('button', { name: 'Custom Expression' })
      .click();
    await page.getByRole('button', { name: '+ Mind Blown' }).click();
    await expect(
      page.getByRole('textbox', { name: 'Custom expression label' })
    ).toHaveValue('Mind Blown');
    await expect(
      page.getByRole('textbox', { name: 'Custom expression prompt' })
    ).not.toHaveValue('');
  });

  test('FA-EX-04: shows upgrade paywall banner when Expression Studio returns 403', async ({
    page,
  }) => {
    const state = await setupFaceAvatarMocks(page);
    state.failExpressionUpgrade = true;

    await page.goto('/dashboard/avatars', { waitUntil: 'domcontentloaded' });
    await page.getByRole('tab', { name: /Expression Studio/ }).click();
    await page.getByRole('button', { name: /Generate 6 Reactions/ }).click();

    await expect(
      page.getByText(
        /The Expression Studio is available on Starter, Creator Pro, and Ultra Pro plans/i
      )
    ).toBeVisible({ timeout: 10_000 });
    await expect(page.getByRole('link', { name: 'Upgrade Plan' })).toHaveAttribute(
      'href',
      '/dashboard/pricing'
    );
  });

  test('FA-EX-05/06: creates Hair Color variant and reuses Idempotency-Key across retry', async ({
    page,
  }) => {
    const state = await setupFaceAvatarMocks(page);

    await page.goto('/dashboard/avatars', { waitUntil: 'domcontentloaded' });
    await expect(page.locator('[data-testid="avatar-photo-card"]')).toHaveCount(1);

    // FA-EX-05: Copper Hair variant
    await page.getByRole('button', { name: 'Photo actions' }).first().click();
    await page.getByRole('menuitem', { name: 'Create Variant…' }).click();
    await expect(
      page.getByRole('heading', { name: 'Create Photo Variant' })
    ).toBeVisible();

    await page
      .getByRole('group', { name: 'Variant category' })
      .getByRole('button', { name: 'Hair Color' })
      .click();
    await page
      .getByRole('group', { name: 'Hair color swatches' })
      .getByRole('button', { name: 'Copper' })
      .click();
    await page.getByRole('button', { name: 'References' }).click();
    await page.getByRole('button', { name: 'Seedream' }).click();
    await page.getByRole('button', { name: 'Create Variant · 10 cr' }).click();

    await expect
      .poll(() => state.variantRequests.length, { timeout: 10_000 })
      .toBe(1);
    expect(state.variantRequests[0].body).toMatchObject({
      preset: 'hair_color',
      hairColor: 'copper_red',
      tier: 'standard',
      targetPool: 'reference',
    });
    expect(state.variantRequests[0].idempotencyKey).toBeTruthy();

    await expect(
      page.getByText(/Variant "Copper Hair" is ready!/i)
    ).toBeVisible({ timeout: 15_000 });

    // FA-EX-06: Custom Edit retry reuses same Idempotency-Key
    state.failNextVariantPost = { status: 500, error: 'Transient error' };
    await page.getByRole('button', { name: 'Photo actions' }).first().click();
    await page.getByRole('menuitem', { name: 'Create Variant…' }).click();
    await page
      .getByRole('group', { name: 'Variant category' })
      .getByRole('button', { name: 'Custom Edit' })
      .click();
    await page.getByLabel('Appearance tweak').fill('remove baseball cap');
    await page.getByRole('button', { name: /Create Variant/ }).click();
    await expect(page.getByRole('alert')).toHaveText(/Transient error/i);

    await page.getByRole('button', { name: /Create Variant/ }).click();
    await expect
      .poll(() => state.variantRequests.length, { timeout: 10_000 })
      .toBe(3);
    expect(state.variantRequests[2].idempotencyKey).toBe(
      state.variantRequests[1].idempotencyKey
    );
    await expect(
      page.getByRole('heading', { name: 'Create Photo Variant' })
    ).toBeHidden({ timeout: 10_000 });
    await expect(page.getByText(/is ready!/i)).toBeVisible({ timeout: 15_000 });
  });

  test('FA-EX-07/08: @avatar(traits) autocomplete, conflict hint, typo fix, and a11y on Create+', async ({
    page,
  }) => {
    await setupFaceAvatarMocks(page);

    await page.goto('/dashboard/create-plus', { waitUntil: 'domcontentloaded' });
    await page.getByText('AI Text Prompt').first().click();
    const prompt = page.locator('#prompt');
    await expect(prompt).toBeVisible({ timeout: 10_000 });
    await expect(prompt).not.toHaveAttribute('role', 'combobox');

    await prompt.click();
    await prompt.pressSequentially('@ke');
    const listbox = page.getByRole('listbox', {
      name: 'Avatar and modifier suggestions',
    });
    await expect(listbox).toBeVisible();
    await page.keyboard.press('Enter');
    await expect(prompt).toHaveValue('@kells()');

    await prompt.pressSequentially('clean');
    await page.keyboard.press('Tab');
    await prompt.pressSequentially('glasse');
    await page.keyboard.press('Enter');

    const chain = page.locator('[aria-label="Parsed avatar chain"]');
    await expect(chain).toBeVisible();
    await expect(chain).toContainText('@kells');
    await expect(chain).toContainText('clean-shaven');
    await expect(chain).toContainText('glasses');

    const axe = await runAxeWcagAudit(page, { include: ['[aria-label="Parsed avatar chain"]'] });
    expect(axe.criticalOrSerious).toEqual([]);

    await page.getByRole('button', { name: 'Remove modifier clean-shaven' }).click();
    await expect(chain).not.toContainText('clean-shaven');

    // FA-EX-08: Conflict & typo fix suggestion
    await prompt.fill('@kells(clean-shaven, full-beard, glases)');
    await expect(page.getByText(/full-beard overrides clean-shaven/i)).toBeVisible();
    await page.getByRole('button', { name: 'Did you mean "glasses"?' }).click();
    await expect(prompt).toHaveValue('@kells(clean-shaven, full-beard, glasses)');

    await page.getByRole('button', { name: 'Remove @kells from prompt' }).click();
    await expect(chain).toHaveCount(0);
  });

  test('FA-EX-09: @avatar(traits) helper works in Quick Edit AI Generate', async ({
    page,
  }) => {
    await setupFaceAvatarMocks(page);

    await page.goto('/dashboard/quick-edit', { waitUntil: 'domcontentloaded' });
    await page.getByRole('heading', { name: 'AI Generate' }).click();
    await expect(
      page.getByRole('heading', { name: 'Generate with AI' })
    ).toBeVisible({ timeout: 10_000 });

    const textarea = page.locator('textarea').first();
    await textarea.click();
    await textarea.pressSequentially('@ke');
    const listbox = page.getByRole('listbox', {
      name: 'Avatar and modifier suggestions',
    });
    await expect(listbox).toBeVisible();
    await listbox.getByRole('option', { name: /@kells/ }).click();
    await textarea.pressSequentially('excited');
    await page.keyboard.press('Enter');
    await expect(
      page.locator('[aria-label="Parsed avatar chain"]')
    ).toContainText('excited');
  });
});
