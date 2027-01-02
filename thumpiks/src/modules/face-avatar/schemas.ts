import { z } from 'zod';
import { sanitizeAvatarName } from './face-avatar.pure';
import {
  HAIR_COLOR_SWATCHES,
  PHOTO_VARIANT_PRESETS,
} from './photo-variant.pure';
import { POST_GEN_PASS_TYPES } from './post-gen-polish.pure';
import {
  AVATAR_ANGLES,
  AVATAR_NAME_MAX_LEN,
  CUSTOM_EXPRESSION_MAX_LEN,
  CUSTOM_LABEL_MAX_LEN,
  EXPRESSION_PACK_REACTIONS,
  EXPRESSION_TAGS,
  FRAMING_PRESETS,
  MAX_AVATAR_IMAGE_DATA_CHARS,
  MAX_BAKED_RECIPE_JSON_BYTES,
  PHOTO_POOLS,
  TRAIT_MODES,
  YOUTUBE_CHANNEL_INPUT_MAX_LEN,
  YOUTUBE_VIDEO_ID_RE,
} from './types';

const SOURCE_ASSET_ID_MAX_LEN = 128;
const PHOTO_ID_MAX_LEN = 128;
const MAX_REORDER_PHOTOS = 20;
const PREVIEW_TOKEN_MAX_LEN = 4096;
const SORT_ORDER_MAX = 1000;
const CROP_ORIGIN_MAX = 0.95;
const CROP_SIZE_MIN = 0.05;
const AVATAR_NAME_RAW_MULTIPLIER = 4;
const AVATAR_NAME_RAW_MAX_LEN =
  AVATAR_NAME_MAX_LEN * AVATAR_NAME_RAW_MULTIPLIER;
const MAX_JSON_INSPECTION_DEPTH = 16;
const MAX_JSON_INSPECTION_NODES = 1024;

const FORBIDDEN_JSON_KEYS: ReadonlySet<string> = new Set([
  '__proto__',
  'constructor',
  'prototype',
]);

interface JsonInspectionState {
  visitedNodes: number;
  readonly ancestors: Set<object>;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    return false;
  }
  const proto: unknown = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function isSafeJsonPrimitive(value: unknown): boolean {
  if (value === null) {
    return true;
  }
  const kind = typeof value;
  if (kind === 'string' || kind === 'boolean') {
    return true;
  }
  return kind === 'number' && Number.isFinite(value);
}

function isSafeJsonArray(
  arr: readonly unknown[],
  depth: number,
  state: JsonInspectionState
): boolean {
  if (state.ancestors.has(arr)) {
    return false;
  }
  state.ancestors.add(arr);
  for (const item of arr) {
    if (!isSafeJsonValue(item, depth + 1, state)) {
      state.ancestors.delete(arr);
      return false;
    }
  }
  state.ancestors.delete(arr);
  return true;
}

function isSafeJsonObject(
  obj: Record<string, unknown>,
  depth: number,
  state: JsonInspectionState
): boolean {
  if (state.ancestors.has(obj)) {
    return false;
  }
  state.ancestors.add(obj);
  for (const key of Object.keys(obj)) {
    if (
      FORBIDDEN_JSON_KEYS.has(key) ||
      !isSafeJsonValue(obj[key], depth + 1, state)
    ) {
      state.ancestors.delete(obj);
      return false;
    }
  }
  state.ancestors.delete(obj);
  return true;
}

function isSafeJsonValue(
  value: unknown,
  depth: number,
  state: JsonInspectionState
): boolean {
  state.visitedNodes += 1;
  if (
    depth > MAX_JSON_INSPECTION_DEPTH ||
    state.visitedNodes > MAX_JSON_INSPECTION_NODES
  ) {
    return false;
  }
  if (isSafeJsonPrimitive(value)) {
    return true;
  }
  if (Array.isArray(value)) {
    return isSafeJsonArray(value, depth, state);
  }
  if (isPlainObject(value)) {
    return isSafeJsonObject(value, depth, state);
  }
  return false;
}

function isSafeJsonTree(value: Record<string, unknown>): boolean {
  const state: JsonInspectionState = {
    visitedNodes: 0,
    ancestors: new Set<object>(),
  };
  return isSafeJsonValue(value, 0, state);
}

function isWithinBakedRecipeSizeLimit(value: Record<string, unknown>): boolean {
  try {
    const serialized = JSON.stringify(value);
    if (typeof serialized !== 'string') {
      return false;
    }
    return Buffer.byteLength(serialized, 'utf8') <= MAX_BAKED_RECIPE_JSON_BYTES;
  } catch {
    return false;
  }
}

const SanitizedAvatarNameSchema = z
  .string()
  .max(AVATAR_NAME_RAW_MAX_LEN)
  .transform(sanitizeAvatarName)
  .pipe(
    z
      .string()
      .min(1, 'Avatar name is required')
      .max(
        AVATAR_NAME_MAX_LEN,
        `Avatar name must be ${AVATAR_NAME_MAX_LEN} characters or fewer`
      )
  );

const TraitValueSchema = z.union([z.boolean(), z.enum(TRAIT_MODES)]);

export const PreserveTraitsSchema = z
  .object({
    keepGlasses: TraitValueSchema.optional(),
    keepFreckles: TraitValueSchema.optional(),
    keepFacialHair: TraitValueSchema.optional(),
    keepTattoos: TraitValueSchema.optional(),
    keepNaturalAge: TraitValueSchema.optional(),
    keepPiercings: TraitValueSchema.optional(),
  })
  .strict();

export const STUDIO_LOOK_IDS = [
  'raw_pore_true',
  'clean_studio',
  'male_crisp',
  'high_ctr_pop',
  'soft_glam',
] as const;

export const StudioLookIdSchema = z.enum(STUDIO_LOOK_IDS);

export const EXPRESSION_PACK_TIERS = ['standard', 'pro'] as const;

export const ExpressionPackTierSchema = z.enum(EXPRESSION_PACK_TIERS);

export const MAX_SPOTS_PER_PHOTO = 20;
export const MAX_SPOT_PHOTO_KEYS = 20;

export const SpotHealPointSchema = z
  .object({
    id: z.string().trim().min(1).max(64),
    x: z.number().finite().min(0).max(1),
    y: z.number().finite().min(0).max(1),
    radius: z.number().finite().min(0.005).max(0.08),
  })
  .strict();

export const BakedBeautyRecipeSchema = z
  .object({
    version: z.literal(1),
    lookId: StudioLookIdSchema,
    masterIntensity: z.number().finite().min(0).max(100),
    skin: z
      .object({
        smooth: z.number().finite().min(0).max(100),
        textureClarity: z.number().finite().min(0).max(100),
        deShine: z.number().finite().min(0).max(100),
        rednessBlemish: z.number().finite().min(0).max(100),
        darkCircles: z.number().finite().min(0).max(100),
        nasolabial: z.number().finite().min(0).max(100),
        warmth: z.number().finite().min(-50).max(50),
        radiance: z.number().finite().min(0).max(100),
      })
      .strict(),
    eyesAndTeeth: z
      .object({
        eyeSparkle: z.number().finite().min(0).max(100),
        eyeBrighten: z.number().finite().min(0).max(100),
        teethWhiten: z.number().finite().min(0).max(100),
      })
      .strict(),
    sculpt: z
      .object({
        jawlineSlim: z.number().finite().min(-50).max(50),
        eyeEnlarge: z.number().finite().min(-50).max(50),
        smileLift: z.number().finite().min(-50).max(50),
        highCrown: z.number().finite().min(-50).max(50),
      })
      .strict(),
    spotHealsByPhotoId: z
      .record(
        z.string().trim().min(1).max(PHOTO_ID_MAX_LEN),
        z.array(SpotHealPointSchema).max(MAX_SPOTS_PER_PHOTO)
      )
      .refine(
        map => Object.keys(map).length <= MAX_SPOT_PHOTO_KEYS,
        `Spot heal map cannot exceed ${MAX_SPOT_PHOTO_KEYS} photos`
      ),
  })
  .strict();

function isValidBakedRecipeObject(value: Record<string, unknown>): boolean {
  if (Object.keys(value).length === 0) {
    return true;
  }
  return BakedBeautyRecipeSchema.safeParse(value).success;
}

export const BakedRecipeJsonSchema = z
  .unknown()
  .refine(isPlainObject, 'Recipe JSON must be a plain object')
  .refine(
    isSafeJsonTree,
    'Recipe JSON contains disallowed keys, cycles, non-JSON values, or excessive nesting'
  )
  .pipe(z.record(z.string(), z.unknown()))
  .refine(
    isWithinBakedRecipeSizeLimit,
    `Recipe JSON must be ${MAX_BAKED_RECIPE_JSON_BYTES} bytes or fewer`
  )
  .refine(isValidBakedRecipeObject, 'Invalid beauty studio recipe payload');

function hasEmptySpotHeals(value: Record<string, unknown>): boolean {
  const spotMap = value.spotHealsByPhotoId;
  if (spotMap === undefined) {
    return true;
  }
  return isPlainObject(spotMap) && Object.keys(spotMap).length === 0;
}

export const PostGenRecipeJsonSchema = BakedRecipeJsonSchema.refine(
  hasEmptySpotHeals,
  'Avatar default post-gen polish recipe cannot store photo-specific spot heals'
);

export const StartExpressionPackSchema = z
  .object({
    tier: ExpressionPackTierSchema.optional(),
    reactions: z
      .array(z.enum(EXPRESSION_PACK_REACTIONS))
      .min(1)
      .max(EXPRESSION_PACK_REACTIONS.length)
      .refine(
        items => new Set(items).size === items.length,
        'Duplicate reactions are not allowed'
      )
      .optional(),
    customPrompt: z
      .string()
      .trim()
      .min(1)
      .max(CUSTOM_EXPRESSION_MAX_LEN)
      .optional(),
    customLabel: z.string().trim().min(1).max(CUSTOM_LABEL_MAX_LEN).optional(),
  })
  .strict()
  .refine(
    obj => !(obj.reactions && obj.customPrompt),
    'Choose either preset reactions or a custom expression prompt, not both'
  );

export const RegenerateExpressionSlotSchema = z
  .object({
    tier: ExpressionPackTierSchema.optional(),
  })
  .strict();

export const CreateFaceAvatarSchema = z
  .object({
    name: SanitizedAvatarNameSchema,
    isDefault: z.boolean().optional(),
    framingPreset: z.enum(FRAMING_PRESETS).optional(),
    preserveTraitsJson: PreserveTraitsSchema.optional(),
  })
  .strict();

export const UpdateFaceAvatarSchema = z
  .object({
    name: SanitizedAvatarNameSchema.optional(),
    isDefault: z.boolean().optional(),
    framingPreset: z.enum(FRAMING_PRESETS).optional(),
    preserveTraitsJson: PreserveTraitsSchema.optional(),
    bakedRecipeJson: BakedRecipeJsonSchema.optional(),
    postGenRecipeJson: PostGenRecipeJsonSchema.optional(),
  })
  .strict()
  .refine(
    obj => Object.values(obj).some(v => v !== undefined),
    'At least one field must be provided for update'
  );

const PhotoMetadataFields = {
  angle: z.enum(AVATAR_ANGLES).optional(),
  expression: z.enum(EXPRESSION_TAGS).optional(),
  isPrimary: z.boolean().optional(),
};

function makeImageDataBranch<T extends 'upload' | 'clipboard' | 'webcam'>(
  sourceType: T
) {
  return z
    .object({
      sourceType: z.literal(sourceType),
      imageData: z.string().trim().min(1).max(MAX_AVATAR_IMAGE_DATA_CHARS),
      ...PhotoMetadataFields,
    })
    .strict();
}

function makeAssetRefBranch<T extends 'user_asset' | 'brand_photo'>(
  sourceType: T
) {
  return z
    .object({
      sourceType: z.literal(sourceType),
      sourceAssetId: z.string().trim().min(1).max(SOURCE_ASSET_ID_MAX_LEN),
      ...PhotoMetadataFields,
    })
    .strict();
}

export const AttachAvatarPhotoSchema = z.discriminatedUnion('sourceType', [
  makeImageDataBranch('upload'),
  makeImageDataBranch('clipboard'),
  makeImageDataBranch('webcam'),
  makeAssetRefBranch('user_asset'),
  makeAssetRefBranch('brand_photo'),
]);

export const UpdateAvatarPhotoSchema = z
  .object({
    angle: z.enum(AVATAR_ANGLES).optional(),
    expression: z.enum(EXPRESSION_TAGS).optional(),
    isPrimary: z.boolean().optional(),
    sortOrder: z.number().int().min(0).max(SORT_ORDER_MAX).optional(),
    pool: z.enum(PHOTO_POOLS).optional(),
    isActiveReference: z.boolean().optional(),
    customLabel: z
      .string()
      .trim()
      .min(1)
      .max(CUSTOM_LABEL_MAX_LEN)
      .nullable()
      .optional(),
  })
  .strict()
  .refine(
    obj => Object.values(obj).some(v => v !== undefined),
    'At least one field must be provided for update'
  );

export const ReorderAvatarPhotosSchema = z
  .object({
    photoIds: z
      .array(z.string().trim().min(1).max(PHOTO_ID_MAX_LEN))
      .min(1)
      .max(MAX_REORDER_PHOTOS)
      .refine(
        ids => new Set(ids).size === ids.length,
        'Duplicate photo IDs are not allowed'
      ),
  })
  .strict();

export const NormalizedCropRectSchema = z
  .object({
    x: z.number().finite().min(0).max(CROP_ORIGIN_MAX),
    y: z.number().finite().min(0).max(CROP_ORIGIN_MAX),
    width: z.number().finite().min(CROP_SIZE_MIN).max(1),
    height: z.number().finite().min(CROP_SIZE_MIN).max(1),
  })
  .strict()
  .refine(
    rect => rect.x + rect.width <= 1 && rect.y + rect.height <= 1,
    'Crop rectangle must fit within normalized [0, 1] bounds'
  );

export const YouTubePreviewRequestSchema = z
  .object({
    channelInput: z.string().trim().min(1).max(YOUTUBE_CHANNEL_INPUT_MAX_LEN),
  })
  .strict();

export const YouTubeCommitRequestSchema = z
  .object({
    videoId: z.string().regex(YOUTUBE_VIDEO_ID_RE),
    previewToken: z.string().trim().min(1).max(PREVIEW_TOKEN_MAX_LEN),
    crop: NormalizedCropRectSchema.optional(),
  })
  .strict();

export const CreatePhotoVariantSchema = z
  .object({
    preset: z.enum(PHOTO_VARIANT_PRESETS),
    hairColor: z.enum(HAIR_COLOR_SWATCHES).optional(),
    customPrompt: z.string().max(CUSTOM_EXPRESSION_MAX_LEN).optional(),
    customLabel: z.string().max(CUSTOM_LABEL_MAX_LEN).optional(),
    tier: ExpressionPackTierSchema.optional().default('pro'),
    targetPool: z.enum(PHOTO_POOLS).optional().default('gallery'),
  })
  .strict()
  .superRefine((val, ctx) => {
    if (val.preset === 'hair_color' && !val.hairColor) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['hairColor'],
        message: 'Select a hair color swatch for this variant.',
      });
    }
    if (val.preset === 'custom') {
      const trimmed = val.customPrompt?.trim() ?? '';
      if (trimmed.length === 0) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ['customPrompt'],
          message: 'Describe the appearance edit you want.',
        });
      }
    }
  });

export type CreateFaceAvatarInput = z.infer<typeof CreateFaceAvatarSchema>;
export type UpdateFaceAvatarInput = z.infer<typeof UpdateFaceAvatarSchema>;
export type AttachAvatarPhotoInput = z.infer<typeof AttachAvatarPhotoSchema>;
export type UpdateAvatarPhotoInput = z.infer<typeof UpdateAvatarPhotoSchema>;
export type ReorderAvatarPhotosInput = z.infer<
  typeof ReorderAvatarPhotosSchema
>;
export type YouTubePreviewRequest = z.infer<typeof YouTubePreviewRequestSchema>;
export type YouTubeCommitRequest = z.infer<typeof YouTubeCommitRequestSchema>;
export type StudioLookId = z.infer<typeof StudioLookIdSchema>;
export type SpotHealPoint = z.infer<typeof SpotHealPointSchema>;
export type BakedBeautyRecipe = z.infer<typeof BakedBeautyRecipeSchema>;
export type ExpressionPackTier = z.infer<typeof ExpressionPackTierSchema>;
export type StartExpressionPackInput = z.infer<
  typeof StartExpressionPackSchema
>;
export type RegenerateExpressionSlotInput = z.infer<
  typeof RegenerateExpressionSlotSchema
>;
export const PostGenPassTypeSchema = z.enum(POST_GEN_PASS_TYPES);

export const NormalizedFaceBoxSchema = z
  .object({
    x: z.number().finite().min(0).max(1),
    y: z.number().finite().min(0).max(1),
    width: z.number().finite().gt(0.01).max(1),
    height: z.number().finite().gt(0.01).max(1),
  })
  .strict();

export const StartPostGenPolishSchema = z
  .object({
    sourceImage: z.string().trim().min(1).max(MAX_AVATAR_IMAGE_DATA_CHARS),
    passType: PostGenPassTypeSchema,
    tier: ExpressionPackTierSchema.optional().default('pro'),
    faceBox: NormalizedFaceBoxSchema.optional(),
    avatarId: z.string().uuid().optional(),
    expressionPhotoId: z.string().uuid().optional(),
    preserveAlpha: z.boolean().optional(),
  })
  .strict()
  .refine(
    data =>
      data.sourceImage.startsWith('https://') ||
      data.sourceImage.startsWith('data:image/'),
    'sourceImage must be an https:// URL or image data URI'
  )
  .superRefine((val, ctx) => {
    if (val.passType !== 'relight' && !val.faceBox) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['faceBox'],
        message: 'A detected face bounding box is required for this pass.',
      });
    }
    if (val.passType === 'expression_swap') {
      if (!val.avatarId) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ['avatarId'],
          message: 'Select an avatar for Swap Expression.',
        });
      }
      if (!val.expressionPhotoId) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ['expressionPhotoId'],
          message: 'Select an expression reference photo.',
        });
      }
    }
  });

export type CreatePhotoVariantInput = z.infer<typeof CreatePhotoVariantSchema>;
export type PostGenPassTypeInput = z.infer<typeof PostGenPassTypeSchema>;
export type StartPostGenPolishInput = z.infer<typeof StartPostGenPolishSchema>;
