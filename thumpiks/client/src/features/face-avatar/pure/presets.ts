import {
  STUDIO_LOOK_IDS,
  type BakedBeautyEyesTeethControls,
  type BakedBeautySculptControls,
  type BakedBeautySkinControls,
  type StudioLookId,
} from '../types';

export interface StudioLookPresetDefaults {
  skin: BakedBeautySkinControls;
  eyesAndTeeth: BakedBeautyEyesTeethControls;
  sculpt: BakedBeautySculptControls;
}

export interface StudioLookPreset {
  id: StudioLookId;
  label: string;
  shortLabel: string;
  description: string;
  defaults: StudioLookPresetDefaults;
}

const ZERO_SCULPT: BakedBeautySculptControls = {
  jawlineSlim: 0,
  eyeEnlarge: 0,
  smileLift: 0,
  highCrown: 0,
};

export const STUDIO_LOOK_ORDER: readonly StudioLookId[] = STUDIO_LOOK_IDS;

export const STUDIO_LOOK_PRESETS: Record<StudioLookId, StudioLookPreset> = {
  raw_pore_true: {
    id: 'raw_pore_true',
    label: 'Raw Pore-True',
    shortLabel: 'Raw',
    description: 'Zero retouching. Keeps original skin texture and lighting.',
    defaults: {
      skin: {
        smooth: 0,
        textureClarity: 0,
        deShine: 0,
        rednessBlemish: 0,
        darkCircles: 0,
        nasolabial: 0,
        warmth: 0,
        radiance: 0,
      },
      eyesAndTeeth: {
        eyeSparkle: 0,
        eyeBrighten: 0,
        teethWhiten: 0,
      },
      sculpt: { ...ZERO_SCULPT },
    },
  },
  clean_studio: {
    id: 'clean_studio',
    label: 'Clean Studio',
    shortLabel: 'Clean',
    description:
      'Matte de-shine, mild under-eye lift, and subtle redness calm.',
    defaults: {
      skin: {
        smooth: 28,
        textureClarity: 30,
        deShine: 35,
        rednessBlemish: 26,
        darkCircles: 25,
        nasolabial: 18,
        warmth: 4,
        radiance: 14,
      },
      eyesAndTeeth: {
        eyeSparkle: 22,
        eyeBrighten: 18,
        teethWhiten: 16,
      },
      sculpt: { ...ZERO_SCULPT },
    },
  },
  male_crisp: {
    id: 'male_crisp',
    label: 'Male Crisp',
    shortLabel: 'Crisp',
    description: 'Matte T-zone, sharp pore clarity, zero blush or softness.',
    defaults: {
      skin: {
        smooth: 18,
        textureClarity: 42,
        deShine: 44,
        rednessBlemish: 22,
        darkCircles: 20,
        nasolabial: 10,
        warmth: 2,
        radiance: 8,
      },
      eyesAndTeeth: {
        eyeSparkle: 28,
        eyeBrighten: 14,
        teethWhiten: 12,
      },
      sculpt: { ...ZERO_SCULPT },
    },
  },
  high_ctr_pop: {
    id: 'high_ctr_pop',
    label: 'High-CTR Pop',
    shortLabel: 'Pop',
    description:
      'Crisp eyes, gentle teeth brighten, and punchy studio clarity.',
    defaults: {
      skin: {
        smooth: 24,
        textureClarity: 38,
        deShine: 32,
        rednessBlemish: 28,
        darkCircles: 30,
        nasolabial: 16,
        warmth: 6,
        radiance: 24,
      },
      eyesAndTeeth: {
        eyeSparkle: 46,
        eyeBrighten: 34,
        teethWhiten: 28,
      },
      sculpt: { ...ZERO_SCULPT },
    },
  },
  soft_glam: {
    id: 'soft_glam',
    label: 'Soft Glam',
    shortLabel: 'Soft',
    description:
      'Warm studio radiance with gentle pore-safe smoothing and lift.',
    defaults: {
      skin: {
        smooth: 40,
        textureClarity: 22,
        deShine: 28,
        rednessBlemish: 34,
        darkCircles: 34,
        nasolabial: 24,
        warmth: 10,
        radiance: 32,
      },
      eyesAndTeeth: {
        eyeSparkle: 36,
        eyeBrighten: 28,
        teethWhiten: 22,
      },
      sculpt: { ...ZERO_SCULPT },
    },
  },
};

export function resolveLookPreset(lookId: StudioLookId): StudioLookPreset {
  return STUDIO_LOOK_PRESETS[lookId] ?? STUDIO_LOOK_PRESETS.raw_pore_true;
}
