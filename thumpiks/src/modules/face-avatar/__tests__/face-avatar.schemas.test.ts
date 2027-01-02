import {
  BakedBeautyRecipeSchema,
  BakedRecipeJsonSchema,
  ExpressionPackTierSchema,
  RegenerateExpressionSlotSchema,
  SpotHealPointSchema,
  StartExpressionPackSchema,
  StudioLookIdSchema,
  UpdateFaceAvatarSchema,
} from '../schemas';

function makeValidRecipe() {
  return {
    version: 1 as const,
    lookId: 'clean_studio' as const,
    masterIntensity: 80,
    skin: {
      smooth: 35,
      textureClarity: 25,
      deShine: 40,
      rednessBlemish: 30,
      darkCircles: 25,
      nasolabial: 20,
      warmth: 5,
      radiance: 15,
    },
    eyesAndTeeth: {
      eyeSparkle: 30,
      eyeBrighten: 20,
      teethWhiten: 15,
    },
    sculpt: {
      jawlineSlim: 0,
      eyeEnlarge: 0,
      smileLift: 0,
      highCrown: 0,
    },
    spotHealsByPhotoId: {
      'photo-1': [{ id: 'spot-1', x: 0.45, y: 0.52, radius: 0.02 }],
    } as Record<
      string,
      Array<{ id: string; x: number; y: number; radius: number }>
    >,
  };
}

describe('Face Avatar M2 Schemas', () => {
  describe('StudioLookIdSchema', () => {
    it('accepts all 5 canonical studio look IDs', () => {
      for (const look of [
        'raw_pore_true',
        'clean_studio',
        'male_crisp',
        'high_ctr_pop',
        'soft_glam',
      ]) {
        expect(StudioLookIdSchema.parse(look)).toBe(look);
      }
    });

    it('rejects unknown look IDs', () => {
      expect(StudioLookIdSchema.safeParse('glamour_extreme').success).toBe(
        false
      );
    });
  });

  describe('SpotHealPointSchema', () => {
    it('accepts bounded normalized coordinates', () => {
      expect(
        SpotHealPointSchema.safeParse({
          id: 's-1',
          x: 0.5,
          y: 0.25,
          radius: 0.03,
        }).success
      ).toBe(true);
    });

    it('rejects out-of-range coordinates and radius', () => {
      expect(
        SpotHealPointSchema.safeParse({
          id: 's-1',
          x: 1.2,
          y: 0.25,
          radius: 0.03,
        }).success
      ).toBe(false);
      expect(
        SpotHealPointSchema.safeParse({
          id: 's-1',
          x: 0.5,
          y: 0.25,
          radius: 0.001,
        }).success
      ).toBe(false);
      expect(
        SpotHealPointSchema.safeParse({
          id: 's-1',
          x: 0.5,
          y: 0.25,
          radius: 0.2,
        }).success
      ).toBe(false);
    });
  });

  describe('BakedBeautyRecipeSchema', () => {
    it('accepts a valid recipe with per-photo spot heals', () => {
      const recipe = makeValidRecipe();
      expect(BakedBeautyRecipeSchema.safeParse(recipe).success).toBe(true);
    });

    it('rejects removed M2 fields (flyawayCleanup, extra keys)', () => {
      const recipe = makeValidRecipe();
      const withFlyaway = {
        ...recipe,
        eyesAndTeeth: { ...recipe.eyesAndTeeth, flyawayCleanup: 20 },
      };
      expect(BakedBeautyRecipeSchema.safeParse(withFlyaway).success).toBe(
        false
      );
    });

    it('rejects duplicate highCrown inside eyesAndTeeth', () => {
      const recipe = makeValidRecipe();
      const withDup = {
        ...recipe,
        eyesAndTeeth: { ...recipe.eyesAndTeeth, highCrown: 20 },
      };
      expect(BakedBeautyRecipeSchema.safeParse(withDup).success).toBe(false);
    });

    it('rejects out-of-range sculpt values', () => {
      const recipe = makeValidRecipe();
      recipe.sculpt.jawlineSlim = 75;
      expect(BakedBeautyRecipeSchema.safeParse(recipe).success).toBe(false);
      recipe.sculpt.jawlineSlim = -51;
      expect(BakedBeautyRecipeSchema.safeParse(recipe).success).toBe(false);
    });

    it('rejects more than 20 spot heals for a single photo', () => {
      const recipe = makeValidRecipe();
      recipe.spotHealsByPhotoId['photo-1'] = Array.from(
        { length: 21 },
        (_, idx) => ({
          id: `spot-${idx}`,
          x: 0.5,
          y: 0.5,
          radius: 0.02,
        })
      );
      expect(BakedBeautyRecipeSchema.safeParse(recipe).success).toBe(false);
    });

    it('rejects more than 20 photo keys in spotHealsByPhotoId', () => {
      const recipe = makeValidRecipe();
      const tooMany: Record<
        string,
        Array<{ id: string; x: number; y: number; radius: number }>
      > = {};
      for (let i = 0; i < 21; i += 1) {
        tooMany[`photo-${i}`] = [];
      }
      recipe.spotHealsByPhotoId = tooMany;
      expect(BakedBeautyRecipeSchema.safeParse(recipe).success).toBe(false);
    });
  });

  describe('BakedRecipeJsonSchema', () => {
    it('accepts empty legacy object {}', () => {
      expect(BakedRecipeJsonSchema.safeParse({}).success).toBe(true);
    });

    it('accepts a valid BakedBeautyRecipe object', () => {
      expect(BakedRecipeJsonSchema.safeParse(makeValidRecipe()).success).toBe(
        true
      );
    });

    it('rejects prototype pollution keys', () => {
      const poisoned = JSON.parse('{"__proto__":{"polluted":true}}') as unknown;
      expect(BakedRecipeJsonSchema.safeParse(poisoned).success).toBe(false);
    });

    it('rejects invalid non-empty objects', () => {
      expect(BakedRecipeJsonSchema.safeParse({ foo: 'bar' }).success).toBe(
        false
      );
    });

    it('accepts empty-spot postGenRecipeJson and rejects photo-specific spot heals or poisoned payloads', () => {
      const validDefault = { ...makeValidRecipe(), spotHealsByPhotoId: {} };
      expect(
        UpdateFaceAvatarSchema.safeParse({
          postGenRecipeJson: validDefault,
        }).success
      ).toBe(true);
      expect(
        UpdateFaceAvatarSchema.safeParse({
          postGenRecipeJson: makeValidRecipe(),
        }).success
      ).toBe(false);
      const poisoned = JSON.parse('{"__proto__":{"polluted":true}}') as unknown;
      expect(
        UpdateFaceAvatarSchema.safeParse({ postGenRecipeJson: poisoned })
          .success
      ).toBe(false);
    });
  });

  describe('ExpressionPack schemas', () => {
    it('validates standard and pro tiers only', () => {
      expect(ExpressionPackTierSchema.parse('standard')).toBe('standard');
      expect(ExpressionPackTierSchema.parse('pro')).toBe('pro');
      expect(ExpressionPackTierSchema.safeParse('flash').success).toBe(false);
    });

    it('rejects unknown fields in start/regenerate payloads', () => {
      expect(StartExpressionPackSchema.safeParse({}).success).toBe(true);
      expect(StartExpressionPackSchema.safeParse({ tier: 'pro' }).success).toBe(
        true
      );
      expect(
        StartExpressionPackSchema.safeParse({ tier: 'pro', extra: true })
          .success
      ).toBe(false);
      expect(
        RegenerateExpressionSlotSchema.safeParse({ tier: 'standard' }).success
      ).toBe(true);
      expect(
        RegenerateExpressionSlotSchema.safeParse({ prompt: 'inject' }).success
      ).toBe(false);
    });
  });
});
