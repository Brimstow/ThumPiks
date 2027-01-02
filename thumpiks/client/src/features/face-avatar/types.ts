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
  'custom',
] as const;

export type ExpressionTag = (typeof EXPRESSION_TAGS)[number];

export const PHOTO_POOLS = ['reference', 'gallery'] as const;

export type PhotoPool = (typeof PHOTO_POOLS)[number];

export const TRAIT_MODES = ['auto', 'keep', 'remove'] as const;

export type TraitMode = (typeof TRAIT_MODES)[number];

export const MAX_GALLERY_PHOTOS_PER_AVATAR = 50;
export const CUSTOM_EXPRESSION_MAX_LEN = 120;
export const CUSTOM_LABEL_MAX_LEN = 48;

export const PHOTO_SOURCE_TYPES = [
  'upload',
  'user_asset',
  'brand_photo',
  'youtube_import',
  'clipboard',
  'webcam',
  'expression_pack',
  'photo_variant',
] as const;

export type PhotoSourceType = (typeof PHOTO_SOURCE_TYPES)[number];

export interface PreserveTraits {
  keepGlasses?: boolean | TraitMode;
  keepFreckles?: boolean | TraitMode;
  keepFacialHair?: boolean | TraitMode;
  keepTattoos?: boolean | TraitMode;
  keepNaturalAge?: boolean | TraitMode;
  keepPiercings?: boolean | TraitMode;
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
  pool?: PhotoPool;
  isActiveReference?: boolean;
  customLabel?: string | null;
  modelLabel?: string | null;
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
  postGenRecipeJson?: Record<string, unknown>;
  createdAt: string;
  updatedAt: string;
  photos: FaceAvatarPhotoRecord[];
}

export const PHOTO_VARIANT_PRESETS = [
  'clean_shaven',
  'light_stubble',
  'goatee',
  'full_beard',
  'hair_color',
  'remove_glasses',
  'add_glasses',
  'remove_piercings',
  'custom',
] as const;

export type PhotoVariantPreset = (typeof PHOTO_VARIANT_PRESETS)[number];

export const HAIR_COLOR_SWATCHES = [
  'blonde',
  'jet_black',
  'chestnut',
  'copper_red',
  'silver_gray',
  'vivid_blue',
] as const;

export type HairColorSwatch = (typeof HAIR_COLOR_SWATCHES)[number];

export interface CreatePhotoVariantInput {
  preset: PhotoVariantPreset;
  hairColor?: HairColorSwatch;
  customPrompt?: string;
  customLabel?: string;
  tier?: ExpressionPackTier;
  targetPool?: PhotoPool;
}

export const AVATAR_MODIFIER_TOKENS = [
  'clean-shaven',
  'stubble',
  'goatee',
  'full-beard',
  'glasses',
  'no-glasses',
  'no-piercings',
  'blonde-hair',
  'black-hair',
  'chestnut-hair',
  'copper-hair',
  'silver-hair',
  'blue-hair',
  'confident',
  'excited',
  'shocked',
  'skeptical',
  'serious',
  'frustrated',
] as const;

export type AvatarModifierToken = (typeof AVATAR_MODIFIER_TOKENS)[number];

export interface AvatarSelectionSummary {
  id: string;
  name: string;
  previewUrl: string | null;
  photoCount: number;
  expression?: ExpressionTag;
  photoId?: string;
  photoLabel?: string;
  modifiers?: AvatarModifierToken[];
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
  postGenRecipeJson?: Record<string, unknown>;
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
  pool?: PhotoPool;
  isActiveReference?: boolean;
  customLabel?: string | null;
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

export const STUDIO_LOOK_IDS = [
  'raw_pore_true',
  'clean_studio',
  'male_crisp',
  'high_ctr_pop',
  'soft_glam',
] as const;

export type StudioLookId = (typeof STUDIO_LOOK_IDS)[number];

export interface SpotHealPoint {
  id: string;
  x: number;
  y: number;
  radius: number;
}

export interface BakedBeautySkinControls {
  smooth: number;
  textureClarity: number;
  deShine: number;
  rednessBlemish: number;
  darkCircles: number;
  nasolabial: number;
  warmth: number;
  radiance: number;
}

export interface BakedBeautyEyesTeethControls {
  eyeSparkle: number;
  eyeBrighten: number;
  teethWhiten: number;
}

export interface BakedBeautySculptControls {
  jawlineSlim: number;
  eyeEnlarge: number;
  smileLift: number;
  highCrown: number;
}

export interface BakedBeautyRecipe {
  version: 1;
  lookId: StudioLookId;
  masterIntensity: number;
  skin: BakedBeautySkinControls;
  eyesAndTeeth: BakedBeautyEyesTeethControls;
  sculpt: BakedBeautySculptControls;
  spotHealsByPhotoId: Record<string, SpotHealPoint[]>;
}

export type ExpressionPackTier = 'standard' | 'pro';

export const EXPRESSION_PACK_REACTIONS = [
  'confident',
  'excited',
  'shocked',
  'skeptical',
  'serious',
  'frustrated',
] as const;

export type ExpressionPackReaction = (typeof EXPRESSION_PACK_REACTIONS)[number];

export type ExpressionSlotStatus =
  | 'pending'
  | 'processing'
  | 'completed'
  | 'failed';

export type ExpressionSlotExpression = ExpressionPackReaction | 'custom';

export interface ExpressionPackSlot {
  expression: ExpressionSlotExpression;
  status: ExpressionSlotStatus;
  photoId?: string | null;
  error?: string | null;
  customLabel?: string | null;
}

export interface StartExpressionPackOptions {
  tier?: ExpressionPackTier;
  reactions?: ExpressionPackReaction[];
  customPrompt?: string;
  customLabel?: string;
}

export type ExpressionPackJobStatus =
  | 'queued'
  | 'processing'
  | 'completed'
  | 'partial'
  | 'failed';

export interface ExpressionPackJobRecord {
  id: string;
  avatarId: string;
  status: ExpressionPackJobStatus;
  slots: ExpressionPackSlot[];
  creditsReserved: number;
  creditsRefunded: number;
  createdAt: string;
  updatedAt: string;
}

export interface ExpressionPackTierPricing {
  tier: ExpressionPackTier;
  label: string;
  modelLabel: string;
  creditsPerReaction: number;
  totalCredits: number;
}

export const POST_GEN_PASS_TYPES = [
  'pore_restore',
  'relight',
  'glare_fix',
  'expression_swap',
] as const;

export type PostGenPassType = (typeof POST_GEN_PASS_TYPES)[number];

export interface NormalizedFaceBox {
  x: number;
  y: number;
  width: number;
  height: number;
}

export type PostGenPolishJobStatus =
  | 'queued'
  | 'processing'
  | 'completed'
  | 'failed';

export interface PostGenPolishJobRecord {
  id: string;
  avatarId: string | null;
  passType: PostGenPassType;
  tier: ExpressionPackTier;
  status: PostGenPolishJobStatus;
  modelLabel: string | null;
  resultUrl: string | null;
  resultWidth: number | null;
  resultHeight: number | null;
  creditsReserved: number;
  creditsRefunded: number;
  errorMessage: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface StartPostGenPolishInput {
  sourceImage: string;
  passType: PostGenPassType;
  tier?: ExpressionPackTier;
  faceBox?: NormalizedFaceBox;
  avatarId?: string;
  expressionPhotoId?: string;
  preserveAlpha?: boolean;
}
