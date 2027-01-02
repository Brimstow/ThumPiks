import {
  STUDIO_LOOK_IDS,
  type BakedBeautyEyesTeethControls,
  type BakedBeautyRecipe,
  type BakedBeautySculptControls,
  type BakedBeautySkinControls,
  type SpotHealPoint,
  type StudioLookId,
} from '../types';
import { resolveLookPreset } from './presets';

export const MAX_SPOTS_PER_PHOTO = 20;
export const MAX_SPOT_PHOTO_KEYS = 20;
export const MIN_SPOT_RADIUS = 0.005;
export const MAX_SPOT_RADIUS = 0.08;
export const DEFAULT_SPOT_RADIUS = 0.022;

const LOOK_ID_SET: ReadonlySet<string> = new Set(STUDIO_LOOK_IDS);

function clamp(value: number, min: number, max: number): number {
  if (!Number.isFinite(value)) return min;
  return Math.min(Math.max(value, min), max);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function toFiniteNumber(value: unknown, fallback: number): number {
  return typeof value === 'number' && Number.isFinite(value) ? value : fallback;
}

function resolveLookId(raw: unknown): StudioLookId {
  return typeof raw === 'string' && LOOK_ID_SET.has(raw)
    ? (raw as StudioLookId)
    : 'raw_pore_true';
}

function cloneSpotMap(
  map: Record<string, SpotHealPoint[]>
): Record<string, SpotHealPoint[]> {
  const result: Record<string, SpotHealPoint[]> = {};
  for (const [key, list] of Object.entries(map)) {
    result[key] = list.map(spot => ({ ...spot }));
  }
  return result;
}

export function createDefaultBakedRecipe(
  lookId: StudioLookId = 'raw_pore_true'
): BakedBeautyRecipe {
  const preset = resolveLookPreset(lookId);
  return {
    version: 1,
    lookId: preset.id,
    masterIntensity: 100,
    skin: { ...preset.defaults.skin },
    eyesAndTeeth: { ...preset.defaults.eyesAndTeeth },
    sculpt: { ...preset.defaults.sculpt },
    spotHealsByPhotoId: {},
  };
}

function clampSkin(
  raw: Record<string, unknown> | null,
  fallback: BakedBeautySkinControls
): BakedBeautySkinControls {
  return {
    smooth: clamp(toFiniteNumber(raw?.smooth, fallback.smooth), 0, 100),
    textureClarity: clamp(
      toFiniteNumber(raw?.textureClarity, fallback.textureClarity),
      0,
      100
    ),
    deShine: clamp(toFiniteNumber(raw?.deShine, fallback.deShine), 0, 100),
    rednessBlemish: clamp(
      toFiniteNumber(raw?.rednessBlemish, fallback.rednessBlemish),
      0,
      100
    ),
    darkCircles: clamp(
      toFiniteNumber(raw?.darkCircles, fallback.darkCircles),
      0,
      100
    ),
    nasolabial: clamp(
      toFiniteNumber(raw?.nasolabial, fallback.nasolabial),
      0,
      100
    ),
    warmth: clamp(toFiniteNumber(raw?.warmth, fallback.warmth), -50, 50),
    radiance: clamp(toFiniteNumber(raw?.radiance, fallback.radiance), 0, 100),
  };
}

function clampEyesAndTeeth(
  raw: Record<string, unknown> | null,
  fallback: BakedBeautyEyesTeethControls
): BakedBeautyEyesTeethControls {
  return {
    eyeSparkle: clamp(
      toFiniteNumber(raw?.eyeSparkle, fallback.eyeSparkle),
      0,
      100
    ),
    eyeBrighten: clamp(
      toFiniteNumber(raw?.eyeBrighten, fallback.eyeBrighten),
      0,
      100
    ),
    teethWhiten: clamp(
      toFiniteNumber(raw?.teethWhiten, fallback.teethWhiten),
      0,
      100
    ),
  };
}

function clampSculpt(
  raw: Record<string, unknown> | null,
  fallback: BakedBeautySculptControls
): BakedBeautySculptControls {
  return {
    jawlineSlim: clamp(
      toFiniteNumber(raw?.jawlineSlim, fallback.jawlineSlim),
      -50,
      50
    ),
    eyeEnlarge: clamp(
      toFiniteNumber(raw?.eyeEnlarge, fallback.eyeEnlarge),
      -50,
      50
    ),
    smileLift: clamp(
      toFiniteNumber(raw?.smileLift, fallback.smileLift),
      -50,
      50
    ),
    highCrown: clamp(
      toFiniteNumber(raw?.highCrown, fallback.highCrown),
      -50,
      50
    ),
  };
}

function clampSpotPoint(raw: unknown): SpotHealPoint | null {
  if (!isRecord(raw)) return null;
  const id = typeof raw.id === 'string' ? raw.id.trim().slice(0, 64) : '';
  if (!id) return null;
  return {
    id,
    x: clamp(toFiniteNumber(raw.x, 0.5), 0, 1),
    y: clamp(toFiniteNumber(raw.y, 0.5), 0, 1),
    radius: clamp(
      toFiniteNumber(raw.radius, DEFAULT_SPOT_RADIUS),
      MIN_SPOT_RADIUS,
      MAX_SPOT_RADIUS
    ),
  };
}

function clampSpotMap(raw: unknown): Record<string, SpotHealPoint[]> {
  if (!isRecord(raw)) return {};
  const result: Record<string, SpotHealPoint[]> = {};
  const entries = Object.entries(raw).slice(0, MAX_SPOT_PHOTO_KEYS);
  for (const [photoId, rawList] of entries) {
    if (!photoId.trim() || !Array.isArray(rawList)) continue;
    const spots: SpotHealPoint[] = [];
    for (const item of rawList) {
      if (spots.length >= MAX_SPOTS_PER_PHOTO) break;
      const clamped = clampSpotPoint(item);
      if (clamped) spots.push(clamped);
    }
    result[photoId] = spots;
  }
  return result;
}

export function clampBakedRecipe(recipe: BakedBeautyRecipe): BakedBeautyRecipe {
  const preset = resolveLookPreset(recipe.lookId);
  return {
    version: 1,
    lookId: preset.id,
    masterIntensity: clamp(recipe.masterIntensity, 0, 100),
    skin: clampSkin(
      recipe.skin as unknown as Record<string, unknown>,
      preset.defaults.skin
    ),
    eyesAndTeeth: clampEyesAndTeeth(
      recipe.eyesAndTeeth as unknown as Record<string, unknown>,
      preset.defaults.eyesAndTeeth
    ),
    sculpt: clampSculpt(
      recipe.sculpt as unknown as Record<string, unknown>,
      preset.defaults.sculpt
    ),
    spotHealsByPhotoId: clampSpotMap(recipe.spotHealsByPhotoId),
  };
}

export function parseBakedRecipe(raw: unknown): BakedBeautyRecipe {
  if (!isRecord(raw) || Object.keys(raw).length === 0) {
    return createDefaultBakedRecipe('raw_pore_true');
  }
  const lookId = resolveLookId(raw.lookId);
  const preset = resolveLookPreset(lookId);
  return {
    version: 1,
    lookId: preset.id,
    masterIntensity: clamp(toFiniteNumber(raw.masterIntensity, 100), 0, 100),
    skin: clampSkin(
      isRecord(raw.skin) ? raw.skin : null,
      preset.defaults.skin
    ),
    eyesAndTeeth: clampEyesAndTeeth(
      isRecord(raw.eyesAndTeeth) ? raw.eyesAndTeeth : null,
      preset.defaults.eyesAndTeeth
    ),
    sculpt: clampSculpt(
      isRecord(raw.sculpt) ? raw.sculpt : null,
      preset.defaults.sculpt
    ),
    spotHealsByPhotoId: clampSpotMap(raw.spotHealsByPhotoId),
  };
}

export function applyLookPreset(
  current: BakedBeautyRecipe,
  lookId: StudioLookId
): BakedBeautyRecipe {
  const preset = resolveLookPreset(lookId);
  return {
    version: 1,
    lookId: preset.id,
    masterIntensity: current.masterIntensity,
    skin: { ...preset.defaults.skin },
    eyesAndTeeth: { ...preset.defaults.eyesAndTeeth },
    sculpt: { ...preset.defaults.sculpt },
    spotHealsByPhotoId: cloneSpotMap(current.spotHealsByPhotoId),
  };
}

export function hasLandmarkRecipeDiff(
  base: BakedBeautyRecipe,
  candidate: BakedBeautyRecipe
): boolean {
  return (
    base.skin.darkCircles !== candidate.skin.darkCircles ||
    base.skin.nasolabial !== candidate.skin.nasolabial ||
    base.eyesAndTeeth.eyeSparkle !== candidate.eyesAndTeeth.eyeSparkle ||
    base.eyesAndTeeth.eyeBrighten !== candidate.eyesAndTeeth.eyeBrighten ||
    base.eyesAndTeeth.teethWhiten !== candidate.eyesAndTeeth.teethWhiten ||
    base.sculpt.jawlineSlim !== candidate.sculpt.jawlineSlim ||
    base.sculpt.eyeEnlarge !== candidate.sculpt.eyeEnlarge ||
    base.sculpt.smileLift !== candidate.sculpt.smileLift ||
    base.sculpt.highCrown !== candidate.sculpt.highCrown
  );
}

export function mergeNonLandmarkRecipeEdits(
  savedBase: BakedBeautyRecipe,
  draft: BakedBeautyRecipe
): BakedBeautyRecipe {
  const preservesLandmarks = hasLandmarkRecipeDiff(savedBase, draft);
  return {
    version: 1,
    lookId: preservesLandmarks ? savedBase.lookId : draft.lookId,
    masterIntensity: draft.masterIntensity,
    skin: {
      smooth: draft.skin.smooth,
      textureClarity: draft.skin.textureClarity,
      deShine: draft.skin.deShine,
      rednessBlemish: draft.skin.rednessBlemish,
      darkCircles: savedBase.skin.darkCircles,
      nasolabial: savedBase.skin.nasolabial,
      warmth: draft.skin.warmth,
      radiance: draft.skin.radiance,
    },
    eyesAndTeeth: { ...savedBase.eyesAndTeeth },
    sculpt: { ...savedBase.sculpt },
    spotHealsByPhotoId: cloneSpotMap(draft.spotHealsByPhotoId),
  };
}

export function applyMasterIntensity(
  recipe: BakedBeautyRecipe
): Omit<BakedBeautyRecipe, 'spotHealsByPhotoId'> {
  const factor = clamp(recipe.masterIntensity, 0, 100) / 100;
  return {
    version: 1,
    lookId: recipe.lookId,
    masterIntensity: recipe.masterIntensity,
    skin: {
      smooth: recipe.skin.smooth * factor,
      textureClarity: recipe.skin.textureClarity * factor,
      deShine: recipe.skin.deShine * factor,
      rednessBlemish: recipe.skin.rednessBlemish * factor,
      darkCircles: recipe.skin.darkCircles * factor,
      nasolabial: recipe.skin.nasolabial * factor,
      warmth: recipe.skin.warmth * factor,
      radiance: recipe.skin.radiance * factor,
    },
    eyesAndTeeth: {
      eyeSparkle: recipe.eyesAndTeeth.eyeSparkle * factor,
      eyeBrighten: recipe.eyesAndTeeth.eyeBrighten * factor,
      teethWhiten: recipe.eyesAndTeeth.teethWhiten * factor,
    },
    sculpt: {
      jawlineSlim: recipe.sculpt.jawlineSlim * factor,
      eyeEnlarge: recipe.sculpt.eyeEnlarge * factor,
      smileLift: recipe.sculpt.smileLift * factor,
      highCrown: recipe.sculpt.highCrown * factor,
    },
  };
}

export function getSpotHealsForPhoto(
  recipe: BakedBeautyRecipe,
  photoId: string
): SpotHealPoint[] {
  return recipe.spotHealsByPhotoId[photoId] ?? [];
}

export function addSpotHeal(
  recipe: BakedBeautyRecipe,
  photoId: string,
  point: SpotHealPoint
): BakedBeautyRecipe {
  const existing = recipe.spotHealsByPhotoId[photoId] ?? [];
  if (existing.length >= MAX_SPOTS_PER_PHOTO) {
    return recipe;
  }
  const clamped = clampSpotPoint(point);
  if (!clamped) return recipe;

  const nextMap = cloneSpotMap(recipe.spotHealsByPhotoId);
  const existingKeys = Object.keys(nextMap);
  if (!(photoId in nextMap) && existingKeys.length >= MAX_SPOT_PHOTO_KEYS) {
    return recipe;
  }
  nextMap[photoId] = [...existing.map(s => ({ ...s })), clamped];
  return {
    ...recipe,
    spotHealsByPhotoId: nextMap,
  };
}

export function undoSpotHeal(
  recipe: BakedBeautyRecipe,
  photoId: string
): BakedBeautyRecipe {
  const existing = recipe.spotHealsByPhotoId[photoId];
  if (!existing || existing.length === 0) return recipe;
  const nextMap = cloneSpotMap(recipe.spotHealsByPhotoId);
  nextMap[photoId] = existing.slice(0, -1).map(s => ({ ...s }));
  return {
    ...recipe,
    spotHealsByPhotoId: nextMap,
  };
}

export function clearSpotHealsForPhoto(
  recipe: BakedBeautyRecipe,
  photoId: string
): BakedBeautyRecipe {
  const existing = recipe.spotHealsByPhotoId[photoId];
  if (!existing || existing.length === 0) return recipe;
  const nextMap = cloneSpotMap(recipe.spotHealsByPhotoId);
  nextMap[photoId] = [];
  return {
    ...recipe,
    spotHealsByPhotoId: nextMap,
  };
}

export function isRecipeModified(recipe: BakedBeautyRecipe): boolean {
  const hasAnySlider =
    recipe.skin.smooth !== 0 ||
    recipe.skin.textureClarity !== 0 ||
    recipe.skin.deShine !== 0 ||
    recipe.skin.rednessBlemish !== 0 ||
    recipe.skin.darkCircles !== 0 ||
    recipe.skin.nasolabial !== 0 ||
    recipe.skin.warmth !== 0 ||
    recipe.skin.radiance !== 0 ||
    recipe.eyesAndTeeth.eyeSparkle !== 0 ||
    recipe.eyesAndTeeth.eyeBrighten !== 0 ||
    recipe.eyesAndTeeth.teethWhiten !== 0 ||
    recipe.sculpt.jawlineSlim !== 0 ||
    recipe.sculpt.eyeEnlarge !== 0 ||
    recipe.sculpt.smileLift !== 0 ||
    recipe.sculpt.highCrown !== 0;

  if (hasAnySlider) return true;
  if (recipe.lookId !== 'raw_pore_true') return true;
  return Object.values(recipe.spotHealsByPhotoId).some(list => list.length > 0);
}
