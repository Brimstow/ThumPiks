import {
  resolveLookPreset,
  STUDIO_LOOK_ORDER,
  STUDIO_LOOK_PRESETS,
} from '../presets';
import {
  addSpotHeal,
  applyLookPreset,
  applyMasterIntensity,
  clearSpotHealsForPhoto,
  createDefaultBakedRecipe,
  hasLandmarkRecipeDiff,
  isRecipeModified,
  MAX_SPOTS_PER_PHOTO,
  mergeNonLandmarkRecipeEdits,
  parseBakedRecipe,
  undoSpotHeal,
} from '../recipe';
import {
  computeFaceMetricsFromLandmarks,
  recipeToWebGLUniforms,
} from '../uniforms';

function buildSyntheticLandmarks(scale = 1, cx = 0.5, cy = 0.5) {
  const points = Array.from({ length: 478 }, () => ({ x: cx, y: cy }));
  // Forehead top (10) & chin bottom (152)
  points[10] = { x: cx, y: cy - 0.22 * scale };
  points[152] = { x: cx, y: cy + 0.22 * scale };
  // Cheek/jaw sides (234, 454, 172, 397)
  points[234] = { x: cx - 0.16 * scale, y: cy };
  points[454] = { x: cx + 0.16 * scale, y: cy };
  points[172] = { x: cx - 0.12 * scale, y: cy + 0.11 * scale };
  points[397] = { x: cx + 0.12 * scale, y: cy + 0.11 * scale };
  // Eye corners
  points[33] = { x: cx - 0.08 * scale, y: cy - 0.05 * scale };
  points[133] = { x: cx - 0.03 * scale, y: cy - 0.05 * scale };
  points[362] = { x: cx + 0.03 * scale, y: cy - 0.05 * scale };
  points[263] = { x: cx + 0.08 * scale, y: cy - 0.05 * scale };
  // Under-eye & nasolabial proxies
  points[145] = { x: cx - 0.055 * scale, y: cy - 0.02 * scale };
  points[374] = { x: cx + 0.055 * scale, y: cy - 0.02 * scale };
  points[205] = { x: cx - 0.07 * scale, y: cy + 0.04 * scale };
  points[425] = { x: cx + 0.07 * scale, y: cy + 0.04 * scale };
  // Mouth corners (61, 291)
  points[61] = { x: cx - 0.06 * scale, y: cy + 0.1 * scale };
  points[291] = { x: cx + 0.06 * scale, y: cy + 0.1 * scale };
  return points;
}

describe('Beauty Studio Pure Core', () => {
  describe('presets', () => {
    it('defines all 5 studio look presets with conservative defaults and zero warp', () => {
      expect(STUDIO_LOOK_ORDER).toEqual([
        'raw_pore_true',
        'clean_studio',
        'male_crisp',
        'high_ctr_pop',
        'soft_glam',
      ]);
      for (const id of STUDIO_LOOK_ORDER) {
        const preset = resolveLookPreset(id);
        expect(preset.id).toBe(id);
        expect(preset.defaults.sculpt.jawlineSlim).toBe(0);
        expect(preset.defaults.sculpt.eyeEnlarge).toBe(0);
        expect(preset.defaults.sculpt.smileLift).toBe(0);
        expect(preset.defaults.sculpt.highCrown).toBe(0);
        expect(preset.defaults.skin.smooth).toBeLessThanOrEqual(50);
      }
      expect(STUDIO_LOOK_PRESETS.raw_pore_true.defaults.skin.smooth).toBe(0);
    });
  });

  describe('recipe operations', () => {
    it('creates default raw_pore_true recipe and reports unmodified', () => {
      const recipe = createDefaultBakedRecipe();
      expect(recipe.lookId).toBe('raw_pore_true');
      expect(recipe.masterIntensity).toBe(100);
      expect(isRecipeModified(recipe)).toBe(false);
    });

    it('preserves per-photo spot heals when switching look presets', () => {
      let recipe = createDefaultBakedRecipe('raw_pore_true');
      recipe = addSpotHeal(recipe, 'photo-a', {
        id: 'h1',
        x: 0.4,
        y: 0.5,
        radius: 0.02,
      });
      recipe = addSpotHeal(recipe, 'photo-b', {
        id: 'h2',
        x: 0.6,
        y: 0.5,
        radius: 0.025,
      });

      const switched = applyLookPreset(recipe, 'clean_studio');
      expect(switched.lookId).toBe('clean_studio');
      expect(switched.spotHealsByPhotoId['photo-a']).toHaveLength(1);
      expect(switched.spotHealsByPhotoId['photo-b']).toHaveLength(1);
      expect(isRecipeModified(switched)).toBe(true);
    });

    it('caps spot heals at 20 per photo and supports undo/clear per photo', () => {
      let recipe = createDefaultBakedRecipe();
      for (let i = 0; i < MAX_SPOTS_PER_PHOTO + 5; i += 1) {
        recipe = addSpotHeal(recipe, 'photo-a', {
          id: `spot-${i}`,
          x: 0.5,
          y: 0.5,
          radius: 0.02,
        });
      }
      recipe = addSpotHeal(recipe, 'photo-b', {
        id: 'other',
        x: 0.3,
        y: 0.4,
        radius: 0.02,
      });

      expect(recipe.spotHealsByPhotoId['photo-a']).toHaveLength(
        MAX_SPOTS_PER_PHOTO
      );
      const undone = undoSpotHeal(recipe, 'photo-a');
      expect(undone.spotHealsByPhotoId['photo-a']).toHaveLength(
        MAX_SPOTS_PER_PHOTO - 1
      );
      expect(undone.spotHealsByPhotoId['photo-b']).toHaveLength(1);

      const cleared = clearSpotHealsForPhoto(undone, 'photo-a');
      expect(cleared.spotHealsByPhotoId['photo-a']).toEqual([]);
      expect(cleared.spotHealsByPhotoId['photo-b']).toHaveLength(1);
    });

    it('scales effective values by masterIntensity', () => {
      const base = applyLookPreset(createDefaultBakedRecipe(), 'clean_studio');
      const half = applyMasterIntensity({ ...base, masterIntensity: 50 });
      expect(half.skin.smooth).toBeCloseTo(base.skin.smooth * 0.5, 5);
      expect(half.eyesAndTeeth.eyeSparkle).toBeCloseTo(
        base.eyesAndTeeth.eyeSparkle * 0.5,
        5
      );
      const zero = applyMasterIntensity({ ...base, masterIntensity: 0 });
      expect(zero.skin.smooth).toBe(0);
      expect(zero.skin.warmth).toBe(0);
    });

    it('safely parses empty or malformed raw recipes into clamped defaults', () => {
      expect(parseBakedRecipe({})).toEqual(createDefaultBakedRecipe());
      expect(parseBakedRecipe(null)).toEqual(createDefaultBakedRecipe());
      const parsed = parseBakedRecipe({
        version: 1,
        lookId: 'soft_glam',
        masterIntensity: 999,
        skin: { smooth: -20, warmth: 120 },
        sculpt: { jawlineSlim: -999 },
        spotHealsByPhotoId: {
          p1: [{ id: 'a', x: 2, y: -1, radius: 0.9 }],
        },
      });
      expect(parsed.lookId).toBe('soft_glam');
      expect(parsed.masterIntensity).toBe(100);
      expect(parsed.skin.smooth).toBe(0);
      expect(parsed.skin.warmth).toBe(50);
      expect(parsed.sculpt.jawlineSlim).toBe(-50);
      expect(parsed.spotHealsByPhotoId.p1[0]).toEqual({
        id: 'a',
        x: 1,
        y: 0,
        radius: 0.08,
      });
    });

    it('detects diffs across all 9 landmark-gated fields only', () => {
      const base = createDefaultBakedRecipe('clean_studio');
      const skinOnly = addSpotHeal(
        {
          ...base,
          lookId: 'high_ctr_pop',
          masterIntensity: 80,
          skin: {
            ...base.skin,
            smooth: 55,
            textureClarity: 40,
            deShine: 60,
            rednessBlemish: 12,
            warmth: 10,
            radiance: 30,
          },
        },
        'photo-1',
        { id: 's1', x: 0.2, y: 0.3, radius: 0.02 }
      );
      expect(hasLandmarkRecipeDiff(base, skinOnly)).toBe(false);

      const landmarkVariants = [
        { ...base, skin: { ...base.skin, darkCircles: base.skin.darkCircles + 1 } },
        { ...base, skin: { ...base.skin, nasolabial: base.skin.nasolabial + 1 } },
        {
          ...base,
          eyesAndTeeth: {
            ...base.eyesAndTeeth,
            eyeSparkle: base.eyesAndTeeth.eyeSparkle + 1,
          },
        },
        {
          ...base,
          eyesAndTeeth: {
            ...base.eyesAndTeeth,
            eyeBrighten: base.eyesAndTeeth.eyeBrighten + 1,
          },
        },
        {
          ...base,
          eyesAndTeeth: {
            ...base.eyesAndTeeth,
            teethWhiten: base.eyesAndTeeth.teethWhiten + 1,
          },
        },
        { ...base, sculpt: { ...base.sculpt, jawlineSlim: 5 } },
        { ...base, sculpt: { ...base.sculpt, eyeEnlarge: -5 } },
        { ...base, sculpt: { ...base.sculpt, smileLift: 5 } },
        { ...base, sculpt: { ...base.sculpt, highCrown: -5 } },
      ];
      for (const variant of landmarkVariants) {
        expect(hasLandmarkRecipeDiff(base, variant)).toBe(true);
      }
    });

    it('merges previewed non-landmark edits while preserving saved landmark fields and lookId on diff', () => {
      const savedBase = {
        ...createDefaultBakedRecipe('clean_studio'),
        sculpt: {
          jawlineSlim: 10,
          eyeEnlarge: 5,
          smileLift: 4,
          highCrown: -2,
        },
      };
      const draft = addSpotHeal(
        {
          ...applyLookPreset(savedBase, 'high_ctr_pop'),
          masterIntensity: 75,
        },
        'p-nf',
        { id: 'spot-1', x: 0.4, y: 0.6, radius: 0.02 }
      );

      const merged = mergeNonLandmarkRecipeEdits(savedBase, draft);
      expect(merged.lookId).toBe('clean_studio');
      expect(merged.masterIntensity).toBe(75);
      expect(merged.skin).toEqual({
        ...draft.skin,
        darkCircles: savedBase.skin.darkCircles,
        nasolabial: savedBase.skin.nasolabial,
      });
      expect(merged.eyesAndTeeth).toEqual(savedBase.eyesAndTeeth);
      expect(merged.sculpt).toEqual(savedBase.sculpt);
      expect(merged.spotHealsByPhotoId).toEqual(draft.spotHealsByPhotoId);

      // Deep-clone check on spotHealsByPhotoId
      draft.spotHealsByPhotoId['p-nf'][0].x = 0.99;
      expect(merged.spotHealsByPhotoId['p-nf'][0].x).toBe(0.4);

      // Preserves draft.lookId when no landmark fields differ
      const skinOnlyDraft = {
        ...savedBase,
        lookId: 'high_ctr_pop' as const,
        skin: { ...savedBase.skin, smooth: 44 },
      };
      expect(mergeNonLandmarkRecipeEdits(savedBase, skinOnlyDraft).lookId).toBe(
        'high_ctr_pop'
      );
    });
  });

  describe('landmark metrics & WebGL uniforms', () => {
    it('computes normalized face metrics from 478 landmarks', () => {
      const metrics = computeFaceMetricsFromLandmarks(
        buildSyntheticLandmarks(1)
      );
      expect(metrics.hasFace).toBe(true);
      expect(metrics.faceHeightRatio).toBeCloseTo(0.44, 2);
      expect(metrics.faceWidthRatio).toBeCloseTo(0.32, 2);
    });

    it('clamps all warp displacements to <= 0.45 * radius', () => {
      const metrics = computeFaceMetricsFromLandmarks(
        buildSyntheticLandmarks(1)
      );
      const recipe = {
        ...createDefaultBakedRecipe('clean_studio'),
        sculpt: {
          jawlineSlim: 50,
          eyeEnlarge: 50,
          smileLift: 50,
          highCrown: 50,
        },
      };
      const uniforms = recipeToWebGLUniforms(recipe, 'p1', metrics, 1.0);
      for (const handle of uniforms.warpHandles) {
        const mag = Math.hypot(handle.dx, handle.dy);
        expect(mag).toBeLessThanOrEqual(handle.radius * 0.45 + 1e-6);
      }
      expect(Math.abs(uniforms.eyeEnlargeStrength)).toBeLessThanOrEqual(0.45);
    });

    it('fades out warps below 14% face height and smooth below 7%', () => {
      const mediumSmall = computeFaceMetricsFromLandmarks(
        buildSyntheticLandmarks(0.28)
      ); // height ~0.123 < 0.14
      const tiny = computeFaceMetricsFromLandmarks(
        buildSyntheticLandmarks(0.12)
      ); // height ~0.053 < 0.07

      const recipe = {
        ...createDefaultBakedRecipe('clean_studio'),
        sculpt: {
          jawlineSlim: 50,
          eyeEnlarge: 50,
          smileLift: 50,
          highCrown: 50,
        },
      };
      const medUniforms = recipeToWebGLUniforms(recipe, 'p1', mediumSmall, 1.0);
      expect(medUniforms.showCropHint).toBe(true);
      expect(medUniforms.warpGate).toBe(0);
      expect(medUniforms.smooth).toBeGreaterThan(0);

      const tinyUniforms = recipeToWebGLUniforms(recipe, 'p1', tiny, 1.0);
      expect(tinyUniforms.showCropHint).toBe(true);
      expect(tinyUniforms.warpGate).toBe(0);
      expect(tinyUniforms.smooth).toBe(0);
    });

    it('falls back cleanly with zero landmarks (YCbCr mode)', () => {
      const noFace = computeFaceMetricsFromLandmarks([]);
      expect(noFace.hasFace).toBe(false);
      const recipe = applyLookPreset(
        createDefaultBakedRecipe(),
        'clean_studio'
      );
      const uniforms = recipeToWebGLUniforms(recipe, 'p1', noFace, 1.0);
      expect(uniforms.hasLandmarks).toBe(0);
      expect(uniforms.warpGate).toBe(0);
      expect(uniforms.smooth).toBeGreaterThan(0);
    });

    it('packs only the active photo spot heals into the fixed 20-spot buffer', () => {
      const metrics = computeFaceMetricsFromLandmarks(
        buildSyntheticLandmarks(1)
      );
      let recipe = createDefaultBakedRecipe();
      recipe = addSpotHeal(recipe, 'photo-a', {
        id: 'a1',
        x: 0.42,
        y: 0.55,
        radius: 0.025,
      });
      recipe = addSpotHeal(recipe, 'photo-b', {
        id: 'b1',
        x: 0.77,
        y: 0.33,
        radius: 0.03,
      });

      const uA = recipeToWebGLUniforms(recipe, 'photo-a', metrics, 1.0);
      expect(uA.spotCount).toBe(1);
      expect(uA.spotsBuffer.length).toBe(20 * 4);
      expect(uA.spotsBuffer[0]).toBeCloseTo(0.42, 4);
      expect(uA.spotsBuffer[1]).toBeCloseTo(0.55, 4);

      const uC = recipeToWebGLUniforms(recipe, 'photo-c', metrics, 1.0);
      expect(uC.spotCount).toBe(0);
    });
  });
});
