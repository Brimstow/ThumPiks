export { default as faceAvatarRoutes } from './face-avatar.routes';

export {
  FaceAvatarService,
  getFaceAvatarService,
  setFaceAvatarServiceForTest,
} from './face-avatar.service';

export {
  YouTubeImportService,
  getYouTubeImportService,
  setYouTubeImportServiceForTest,
  type YouTubeChannelPreviewResult,
} from './youtube-import.service';

export {
  ExpressionPackService,
  getExpressionPackService,
  setExpressionPackServiceForTest,
  type PublicExpressionPackJob,
} from './expression-pack.service';

export {
  ExpressionPackQueueService,
  getExpressionPackQueue,
} from './expression-pack.worker';

export {
  AVATAR_MODIFIER_TOKENS,
  isValidAvatarModifier,
  parseAvatarChainInPrompt,
  reduceModifierTokens,
  spliceAvatarChainForGeneration,
  toAvatarSlug,
  type AvatarModifierToken,
  type ParsedAvatarChain,
} from './avatar-chain.pure';

export {
  HAIR_COLOR_SWATCHES,
  PHOTO_VARIANT_PRESETS,
  type HairColorSwatch,
  type PhotoVariantPreset,
} from './photo-variant.pure';

export {
  AVATAR_ANGLES,
  EXPRESSION_TAGS,
  FRAMING_PRESETS,
  FaceAvatarConflictError,
  FaceAvatarError,
  FaceAvatarLimitError,
  FaceAvatarNotFoundError,
  FaceAvatarValidationError,
  isValidExpressionTag,
  isValidFramingPreset,
  type AvatarAngle,
  type ExpressionTag,
  type FramingPreset,
  type PreserveTraits,
  type ResolvedAvatarForGeneration,
} from './types';
