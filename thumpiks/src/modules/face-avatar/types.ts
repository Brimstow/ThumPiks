import type { FaceAvatarPhoto } from '@prisma/client';

export const FRAMING_PRESETS = [
  '85mm_portrait',
  '50mm_editorial',
  '35mm_vlog',
] as const;

export type FramingPreset = (typeof FRAMING_PRESETS)[number];

export const AVATAR_ANGLES = [
  'front',
  'three_quarter_left',
  'three_quarter_right',
  'profile',
] as const;

export type AvatarAngle = (typeof AVATAR_ANGLES)[number];

export const EXPRESSION_TAGS = [
  'neutral',
  'confident',
  'excited',
  'shocked',
  'skeptical',
  'serious',
  'frustrated',
] as const;

export type ExpressionTag = (typeof EXPRESSION_TAGS)[number];

export const PHOTO_SOURCE_TYPES = [
  'upload',
  'user_asset',
  'brand_photo',
  'youtube_import',
  'clipboard',
  'webcam',
  'expression_pack',
] as const;

export type PhotoSourceType = (typeof PHOTO_SOURCE_TYPES)[number];

export const AVATAR_NAME_MAX_LEN = 60;
export const MAX_BAKED_RECIPE_JSON_BYTES = 16_384;
// 7 MiB binary × 4/3 base64 (9,786,712 chars) + data-URI header fits safely inside Express's 10 MiB JSON limit
export const MAX_AVATAR_IMAGE_DATA_CHARS = 9_850_000;
export const MAX_IMAGE_DIMENSION_PX = 32_768;
export const YOUTUBE_CHANNEL_INPUT_MAX_LEN = 200;
export const YOUTUBE_VIDEO_ID_RE = /^[A-Za-z0-9_-]{11}$/;
export const MIN_CROP_PX = 64;

const HTTP_BAD_REQUEST = 400;
const HTTP_FORBIDDEN = 403;
const HTTP_NOT_FOUND = 404;
const HTTP_CONFLICT = 409;

const EXPRESSION_TAG_SET: ReadonlySet<string> = new Set(EXPRESSION_TAGS);
const FRAMING_PRESET_SET: ReadonlySet<string> = new Set(FRAMING_PRESETS);

export function isValidExpressionTag(value: unknown): value is ExpressionTag {
  return typeof value === 'string' && EXPRESSION_TAG_SET.has(value);
}

export function isValidFramingPreset(value: unknown): value is FramingPreset {
  return typeof value === 'string' && FRAMING_PRESET_SET.has(value);
}

export interface PreserveTraits {
  keepGlasses?: boolean | undefined;
  keepFreckles?: boolean | undefined;
  keepFacialHair?: boolean | undefined;
  keepTattoos?: boolean | undefined;
  keepNaturalAge?: boolean | undefined;
}

export interface NormalizedCropRect {
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface SharpCropRegion {
  left: number;
  top: number;
  width: number;
  height: number;
}

export interface AvatarPhotoCandidate {
  id: string;
  rawUrl: string;
  bakedUrl?: string | null | undefined;
  angle: string;
  expression: string;
  isPrimary: boolean;
  sortOrder: number;
  qualityScore?: number | null | undefined;
}

export interface SelectedAvatarPhoto {
  id: string;
  url: string;
  angle: string;
  expression: string;
  isPrimary: boolean;
}

export interface ParsedYouTubeHandle {
  kind: 'handle';
  value: string;
  normalizedKey: string;
}

export interface ParsedYouTubeChannelId {
  kind: 'channelId';
  value: string;
  normalizedKey: string;
}

export interface ParsedYouTubeUsername {
  kind: 'username';
  value: string;
  normalizedKey: string;
}

export interface ParsedYouTubeLegacyCustom {
  kind: 'legacy_custom';
  value: string;
}

export type ParsedYouTubeChannelInput =
  | ParsedYouTubeHandle
  | ParsedYouTubeChannelId
  | ParsedYouTubeUsername
  | ParsedYouTubeLegacyCustom;

export interface ResolvedAvatarForGeneration {
  avatarId: string;
  faceDataUris: string[];
  promptDirectives: string[];
}

export type FaceAvatarLimitCode =
  | 'AVATAR_LIMIT_REACHED'
  | 'AVATAR_PHOTO_LIMIT_REACHED';

export class FaceAvatarError extends Error {
  readonly statusCode: number;
  readonly code: string;

  constructor(message: string, statusCode: number, code: string) {
    super(message);
    this.name = new.target.name;
    this.statusCode = statusCode;
    this.code = code;
    Object.setPrototypeOf(this, new.target.prototype);
  }
}

export class FaceAvatarNotFoundError extends FaceAvatarError {
  constructor(message = 'Face avatar not found') {
    super(message, HTTP_NOT_FOUND, 'FACE_AVATAR_NOT_FOUND');
  }
}

export class FaceAvatarValidationError extends FaceAvatarError {
  constructor(message: string, code = 'INVALID_FACE_AVATAR_INPUT') {
    super(message, HTTP_BAD_REQUEST, code);
  }
}

export class FaceAvatarLimitError extends FaceAvatarError {
  constructor(
    message: string,
    code: FaceAvatarLimitCode = 'AVATAR_LIMIT_REACHED'
  ) {
    super(message, HTTP_FORBIDDEN, code);
  }
}

export class FaceAvatarConflictError extends FaceAvatarError {
  readonly photos?: FaceAvatarPhoto[] | undefined;

  constructor(
    message = 'Avatar photo list has changed. Please refresh and try again.',
    code = 'PHOTO_LIST_STALE',
    photos?: FaceAvatarPhoto[]
  ) {
    super(message, HTTP_CONFLICT, code);
    this.photos = photos;
  }
}
