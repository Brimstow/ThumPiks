import { z } from 'zod';
import { sanitizeAvatarName } from './face-avatar.pure';
import {
  AVATAR_ANGLES,
  AVATAR_NAME_MAX_LEN,
  EXPRESSION_TAGS,
  FRAMING_PRESETS,
  MAX_AVATAR_IMAGE_DATA_CHARS,
  MAX_BAKED_RECIPE_JSON_BYTES,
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

export const PreserveTraitsSchema = z
  .object({
    keepGlasses: z.boolean().optional(),
    keepFreckles: z.boolean().optional(),
    keepFacialHair: z.boolean().optional(),
    keepTattoos: z.boolean().optional(),
    keepNaturalAge: z.boolean().optional(),
  })
  .strict();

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
  );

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

export type CreateFaceAvatarInput = z.infer<typeof CreateFaceAvatarSchema>;
export type UpdateFaceAvatarInput = z.infer<typeof UpdateFaceAvatarSchema>;
export type AttachAvatarPhotoInput = z.infer<typeof AttachAvatarPhotoSchema>;
export type UpdateAvatarPhotoInput = z.infer<typeof UpdateAvatarPhotoSchema>;
export type ReorderAvatarPhotosInput = z.infer<
  typeof ReorderAvatarPhotosSchema
>;
export type YouTubePreviewRequest = z.infer<typeof YouTubePreviewRequestSchema>;
export type YouTubeCommitRequest = z.infer<typeof YouTubeCommitRequestSchema>;
