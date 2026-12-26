import { SafeUrlError } from './safe-fetch.util';
import {
  sanitizeSvgStrict,
  stripLeadingSvgPrologue,
} from './svg-sanitizer.util';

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

/**
 * Detect AVIF container magic bytes (`ftyp` box with `avif`/`avis` major or compatible brand).
 */
export function detectAvifMagicBytes(buffer: Buffer): boolean {
  if (buffer.length < 12) {
    return false;
  }
  const boxSize = buffer.readUInt32BE(0);
  if (boxSize < 12) {
    return false;
  }
  const boxType = buffer.subarray(4, 8).toString('ascii');
  if (boxType !== 'ftyp') {
    return false;
  }
  const majorBrand = buffer.subarray(8, 12).toString('ascii');
  if (majorBrand === 'avif' || majorBrand === 'avis') {
    return true;
  }
  if (majorBrand === 'mif1' || majorBrand === 'msf1') {
    const limit = Math.min(boxSize, buffer.length);
    for (let offset = 16; offset + 4 <= limit; offset += 4) {
      const compatBrand = buffer.subarray(offset, offset + 4).toString('ascii');
      if (compatBrand === 'avif' || compatBrand === 'avis') {
        return true;
      }
    }
  }
  return false;
}

/**
 * Detect Windows ICO header and validate ICONDIRENTRY bounds strictly.
 */
export function detectIcoMagicBytes(buffer: Buffer): boolean {
  if (buffer.length < 22) {
    return false;
  }
  if (
    buffer[0] !== 0x00 ||
    buffer[1] !== 0x00 ||
    buffer[2] !== 0x01 ||
    buffer[3] !== 0x00
  ) {
    return false;
  }
  const count = buffer.readUInt16LE(4);
  if (count < 1 || count > 64) {
    return false;
  }
  const dirEnd = 6 + 16 * count;
  if (buffer.length < dirEnd) {
    return false;
  }
  for (let i = 0; i < count; i++) {
    const entryOffset = 6 + 16 * i;
    const bytesInRes = buffer.readUInt32LE(entryOffset + 8);
    const imageOffset = buffer.readUInt32LE(entryOffset + 12);
    if (
      bytesInRes === 0 ||
      imageOffset < dirEnd ||
      imageOffset + bytesInRes > buffer.length
    ) {
      return false;
    }
  }
  return true;
}

const ALLOWED_BRAND_ASSET_MIMES = new Set([
  '',
  'application/octet-stream',
  'binary/octet-stream',
  'image/png',
  'image/jpeg',
  'image/jpg',
  'image/webp',
  'image/gif',
  'image/avif',
  'image/x-icon',
  'image/vnd.microsoft.icon',
]);

/**
 * Unified validator for Brand Kit image uploads (URL-fetched or base64-decoded).
 * Accepts PNG, JPEG, WebP, GIF, AVIF, ICO — and strictly sanitized SVG only when
 * `options.allowSvg` is true (logos only). Throws `SafeUrlError` on invalid inputs.
 */
export function validateBrandAssetBuffer(
  buffer: Buffer,
  declaredMime: string,
  options: { allowSvg: boolean }
): { mimeType: string; buffer: Buffer } {
  if (!Buffer.isBuffer(buffer) || buffer.length === 0) {
    throw new SafeUrlError('URL did not return a supported image');
  }

  const normalizedMime =
    (declaredMime || '').split(';')[0]?.trim().toLowerCase() || '';
  const isAllowedDeclared =
    ALLOWED_BRAND_ASSET_MIMES.has(normalizedMime) ||
    (options.allowSvg && normalizedMime === 'image/svg+xml');

  if (!isAllowedDeclared) {
    throw new SafeUrlError('URL did not return a supported image');
  }

  const rasterMime = detectImageMimeFromMagicBytes(buffer);
  if (rasterMime) {
    return { mimeType: rasterMime, buffer };
  }

  if (detectAvifMagicBytes(buffer)) {
    return { mimeType: 'image/avif', buffer };
  }

  if (detectIcoMagicBytes(buffer)) {
    return { mimeType: 'image/x-icon', buffer };
  }

  if (options.allowSvg && !buffer.includes(0)) {
    const rawText = buffer.toString('utf8');
    if (/<!ENTITY/i.test(rawText) || /<!DOCTYPE\b[^>]*\[/i.test(rawText)) {
      throw new SafeUrlError('URL did not return a supported image');
    }
    const stripped = stripLeadingSvgPrologue(rawText);
    if (/^<svg\b/i.test(stripped)) {
      let sanitized: string;
      try {
        sanitized = sanitizeSvgStrict(rawText);
      } catch {
        throw new SafeUrlError('URL did not return a supported image');
      }
      return {
        mimeType: 'image/svg+xml',
        buffer: Buffer.from(sanitized, 'utf8'),
      };
    }
  }

  throw new SafeUrlError('URL did not return a supported image');
}
