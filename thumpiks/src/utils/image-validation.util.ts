export type AllowedImageMime =
  | 'image/png'
  | 'image/jpeg'
  | 'image/webp'
  | 'image/gif';

const ALLOWED_IMAGE_MIMES = new Set<string>([
  'image/png',
  'image/jpeg',
  'image/webp',
  'image/gif',
]);

export type ImageValidationResult =
  | { valid: true; mimeType: AllowedImageMime }
  | { valid: false; error: string };

/**
 * Inspect buffer magic bytes to determine real raster image MIME type.
 * Intentionally excludes SVG/HTML to prevent active content uploads.
 */
export function detectImageMimeFromMagicBytes(
  buffer: Buffer
): AllowedImageMime | null {
  if (buffer.length < 12) {
    // Allow 6-byte minimum only for GIF headers? Real GIFs are larger, keep safe check:
    if (
      buffer.length >= 6 &&
      buffer.subarray(0, 6).toString('ascii') === 'GIF87a'
    ) {
      return 'image/gif';
    }
    if (
      buffer.length >= 6 &&
      buffer.subarray(0, 6).toString('ascii') === 'GIF89a'
    ) {
      return 'image/gif';
    }
    if (
      buffer.length >= 8 &&
      buffer[0] === 0x89 &&
      buffer[1] === 0x50 &&
      buffer[2] === 0x4e &&
      buffer[3] === 0x47 &&
      buffer[4] === 0x0d &&
      buffer[5] === 0x0a &&
      buffer[6] === 0x1a &&
      buffer[7] === 0x0a
    ) {
      return 'image/png';
    }
    if (
      buffer.length >= 3 &&
      buffer[0] === 0xff &&
      buffer[1] === 0xd8 &&
      buffer[2] === 0xff
    ) {
      return 'image/jpeg';
    }
    return null;
  }

  // PNG: 89 50 4E 47 0D 0A 1A 0A
  if (
    buffer[0] === 0x89 &&
    buffer[1] === 0x50 &&
    buffer[2] === 0x4e &&
    buffer[3] === 0x47 &&
    buffer[4] === 0x0d &&
    buffer[5] === 0x0a &&
    buffer[6] === 0x1a &&
    buffer[7] === 0x0a
  ) {
    return 'image/png';
  }

  // JPEG: FF D8 FF
  if (buffer[0] === 0xff && buffer[1] === 0xd8 && buffer[2] === 0xff) {
    return 'image/jpeg';
  }

  // GIF: GIF87a or GIF89a
  const gifSig = buffer.subarray(0, 6).toString('ascii');
  if (gifSig === 'GIF87a' || gifSig === 'GIF89a') {
    return 'image/gif';
  }

  // WebP: RIFF????WEBP
  if (
    buffer.subarray(0, 4).toString('ascii') === 'RIFF' &&
    buffer.subarray(8, 12).toString('ascii') === 'WEBP'
  ) {
    return 'image/webp';
  }

  return null;
}

/**
 * Validate a base64 image upload against an explicit raster MIME allowlist
 * and verify that the binary magic bytes match the declared type.
 */
export function validateBase64ImageUpload(
  declaredMime: string,
  buffer: Buffer
): ImageValidationResult {
  if (!declaredMime || typeof declaredMime !== 'string') {
    return { valid: false, error: 'Missing image MIME type' };
  }

  const normalized =
    declaredMime.trim().toLowerCase() === 'image/jpg'
      ? 'image/jpeg'
      : declaredMime.trim().toLowerCase();

  if (!ALLOWED_IMAGE_MIMES.has(normalized)) {
    return {
      valid: false,
      error:
        'Unsupported image type. Allowed types: image/png, image/jpeg, image/webp, image/gif',
    };
  }

  if (buffer.length === 0) {
    return { valid: false, error: 'Empty image payload' };
  }

  const detectedMime = detectImageMimeFromMagicBytes(buffer);
  if (!detectedMime) {
    return {
      valid: false,
      error: 'File contents do not match a supported image format',
    };
  }

  if (detectedMime !== normalized) {
    return {
      valid: false,
      error: `Image content (${detectedMime}) does not match declared type (${normalized})`,
    };
  }

  return { valid: true, mimeType: detectedMime };
}
