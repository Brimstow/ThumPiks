export const CLEAN_ORIGINAL_OMIT = {
  originalImageUrl: true,
  originalPublicId: true,
} as const;

export const THUMBNAIL_LIST_OMIT = {
  imageUrl: true,
  originalImageUrl: true,
  originalPublicId: true,
} as const;

function sanitizeValue(
  value: unknown,
  shouldStrip: boolean,
  visited: WeakMap<object, unknown>
): unknown {
  if (
    !value ||
    typeof value !== 'object' ||
    value instanceof Date ||
    Buffer.isBuffer(value) ||
    value instanceof RegExp
  ) {
    return value;
  }
  if (visited.has(value)) {
    return visited.get(value);
  }
  if (Array.isArray(value)) {
    const arr: unknown[] = [];
    visited.set(value, arr);
    for (const item of value) {
      arr.push(sanitizeValue(item, shouldStrip, visited));
    }
    return arr;
  }
  const result: Record<string, unknown> = {};
  visited.set(value, result);
  for (const [key, val] of Object.entries(value as Record<string, unknown>)) {
    if (key === 'originalPublicId') continue;
    if (shouldStrip && key === 'originalImageUrl') continue;
    result[key] = sanitizeValue(val, shouldStrip, visited);
  }
  return result;
}

export function sanitizeThumbnailForPlan<T>(
  thumbnail: T,
  shouldStrip: boolean
): T {
  return sanitizeValue(thumbnail, shouldStrip, new WeakMap()) as T;
}
