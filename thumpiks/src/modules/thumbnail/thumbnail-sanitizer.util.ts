export const CLEAN_ORIGINAL_OMIT = {
  originalImageUrl: true,
  originalPublicId: true,
} as const;

export const THUMBNAIL_LIST_OMIT = {
  imageUrl: true,
  originalImageUrl: true,
  originalPublicId: true,
} as const;

export function sanitizeThumbnailForPlan<T>(
  thumbnail: T,
  shouldStrip: boolean
): T {
  if (!thumbnail || typeof thumbnail !== 'object') {
    return thumbnail;
  }
  const record = thumbnail as Record<string, unknown>;
  const { originalPublicId: ignoredOriginalPublicId, ...withoutPublicId } =
    record;
  void ignoredOriginalPublicId;
  if (!shouldStrip) {
    return withoutPublicId as T;
  }
  const { originalImageUrl: ignoredOriginalImageUrl, ...withoutOriginals } =
    withoutPublicId;
  void ignoredOriginalImageUrl;
  return withoutOriginals as T;
}
