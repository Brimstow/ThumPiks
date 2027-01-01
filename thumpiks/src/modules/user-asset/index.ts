export {
  AssetReferenceResolver,
  AssetReferenceError,
  getAssetReferenceResolver,
  validateSavedAssetIds,
  assertAllowedCloudinaryUrl,
  buildCloudinaryPngNormalizeUrl,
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
  FACE_UPLOAD_WARNINGS,
  ReorderUserAssetsSchema,
  UnsupportedImageFormatError,
  UserAssetValidationError,
  UserAssetConflictError,
  type UploadUserAssetInput,
  type UploadUserAssetFromUrlInput,
  type FetchUrlBufferFn,
} from './user-asset.service';
