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

export interface PreserveTraits {
  keepGlasses?: boolean;
  keepFreckles?: boolean;
  keepFacialHair?: boolean;
  keepTattoos?: boolean;
  keepNaturalAge?: boolean;
}

export interface FaceAvatarPhotoRecord {
  id: string;
  avatarId: string;
  sourceType: PhotoSourceType;
  sourceAssetRefId?: string | null;
  rawUrl: string;
  bakedUrl?: string | null;
  angle: AvatarAngle;
  expression: ExpressionTag;
  qualityScore?: number | null;
  isPrimary: boolean;
  sortOrder: number;
  createdAt: string;
}

export interface FaceAvatarRecord {
  id: string;
  userId: string;
  name: string;
  isDefault: boolean;
  framingPreset: FramingPreset;
  preserveTraitsJson: PreserveTraits;
  bakedRecipeJson: Record<string, unknown>;
  createdAt: string;
  updatedAt: string;
  photos: FaceAvatarPhotoRecord[];
}

export interface AvatarSelectionSummary {
  id: string;
  name: string;
  previewUrl: string | null;
  photoCount: number;
  expression?: ExpressionTag;
}

export interface YouTubeVideoPreview {
  videoId: string;
  title: string;
  previewUrl: string;
  publishedAt?: string | null;
}

export interface YouTubeChannelPreview {
  channelId: string;
  channelTitle: string;
  channelThumbnailUrl: string | null;
  previewToken: string;
  videos: YouTubeVideoPreview[];
}

export interface NormalizedCropRect {
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface CreateFaceAvatarInput {
  name: string;
  isDefault?: boolean;
  framingPreset?: FramingPreset;
  preserveTraitsJson?: PreserveTraits;
}

export interface UpdateFaceAvatarInput {
  name?: string;
  isDefault?: boolean;
  framingPreset?: FramingPreset;
  preserveTraitsJson?: PreserveTraits;
  bakedRecipeJson?: Record<string, unknown>;
}

export interface AttachAvatarPhotoMetadata {
  angle?: AvatarAngle;
  expression?: ExpressionTag;
  isPrimary?: boolean;
}

export type AttachAvatarPhotoInput =
  | ({
      sourceType: 'upload' | 'clipboard' | 'webcam';
      imageData: string;
    } & AttachAvatarPhotoMetadata)
  | ({
      sourceType: 'user_asset' | 'brand_photo';
      sourceAssetId: string;
    } & AttachAvatarPhotoMetadata);

export interface UpdateAvatarPhotoInput {
  angle?: AvatarAngle;
  expression?: ExpressionTag;
  isPrimary?: boolean;
  sortOrder?: number;
}

export interface CommitYouTubeVideoInput {
  videoId: string;
  previewToken: string;
  crop?: NormalizedCropRect;
}

export interface AttachAvatarPhotoResponse {
  photo: FaceAvatarPhotoRecord;
  warnings: string[];
}
