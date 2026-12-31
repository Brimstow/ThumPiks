export {
  AssetReferenceResolver,
  AssetReferenceError,
  getAssetReferenceResolver,
  validateSavedAssetIds,
  assertAllowedCloudinaryUrl,
  MAX_COMBINED_FACE_REFS,
  type SavedAssetIdsInput,
  type ResolvedSavedRasterAsset,
  type ResolvedSavedAssets,
  type AssetReferenceResolverDeps,
  type ValidateSavedAssetIdsInput,
  type ValidateSavedAssetIdsResult,
} from './asset-reference-resolver.service';

export {
  UserAssetService,
  getUserAssetService,
  buildFaceUploadWarnings,
  UnsupportedImageFormatError,
  type UploadUserAssetInput,
} from './user-asset.service';
