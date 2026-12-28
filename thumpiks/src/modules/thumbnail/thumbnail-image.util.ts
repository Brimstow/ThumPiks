/**
 * Shared pure helpers for safe thumbnail list URL projection and binary
 * serving of legacy inline `data:` image rows (`GET /api/thumbnails/:id/image`).
 */

export const ALLOWED_THUMBNAIL_IMAGE_MIMES = new Set([
  'image/png',
  'image/jpeg',
  'image/webp',
  'image/gif',
]);

const INLINE_IMAGE_DATA_URL_RE =
  /^data:(image\/(?:png|jpeg|webp|gif));base64,([A-Za-z0-9+/=\s]+)$/i;

const ALLOWED_REDIRECT_HOSTS = new Set(['res.cloudinary.com']);

/**
 * RFC 3986 §3.1 case-insensitive check for inline `data:` URIs.
 */
export function isDataUri(value?: string | null): boolean {
  return typeof value === 'string' && /^data:/i.test(value);
}

/**
 * Resolve the list-safe URL for a thumbnail row.
 * Prefers the inline `displayImageUrl` column, falls back to `rawImageUrl`
 * (for legacy rows or mocks), falls back to `/api/thumbnails/${id}/image`
 * for unbackfilled rows (`displayImageUrl === null` with omitted `imageUrl`),
 * rewrites inline `data:` URLs to the authenticated binary endpoint, and
 * appends `?v=${editCount}` when edited.
 */
export function normalizeThumbnailImageUrl(
  id: string,
  displayImageUrl?: string | null,
  rawImageUrl?: string | null,
  editCount?: number
): string {
  let candidate = '';
  if (typeof displayImageUrl === 'string' && displayImageUrl.length > 0) {
    candidate = displayImageUrl;
  } else if (typeof rawImageUrl === 'string' && rawImageUrl.length > 0) {
    candidate = rawImageUrl;
  } else if (displayImageUrl === null && rawImageUrl === undefined && id) {
    candidate = `/api/thumbnails/${id}/image`;
  }

  if (!candidate) {
    return '';
  }

  // Keep `/api/thumbnails/${id}/image` intentionally origin-relative: the frontend
  // runs with `COEP: credentialless` and relies on the same-origin `/api/*` proxy
  // (Netlify `_redirects` / Vite proxy) so HttpOnly auth cookies are attached.
  const resolved = isDataUri(candidate)
    ? `/api/thumbnails/${id}/image`
    : candidate;

  if (
    resolved.startsWith('/api/thumbnails/') &&
    typeof editCount === 'number' &&
    editCount > 0 &&
    !resolved.includes('?v=')
  ) {
    return `${resolved}?v=${editCount}`;
  }

  return resolved;
}

export function detectImageMimeFromBuffer(
  buffer: Buffer
): 'image/png' | 'image/jpeg' | 'image/webp' | 'image/gif' {
  if (matchesMagicBytes('image/jpeg', buffer)) return 'image/jpeg';
  if (matchesMagicBytes('image/webp', buffer)) return 'image/webp';
  if (matchesMagicBytes('image/gif', buffer)) return 'image/gif';
  return 'image/png';
}

function matchesMagicBytes(mimeType: string, buffer: Buffer): boolean {
  if (mimeType === 'image/png') {
    return (
      buffer.length >= 8 &&
      buffer[0] === 0x89 &&
      buffer[1] === 0x50 &&
      buffer[2] === 0x4e &&
      buffer[3] === 0x47 &&
      buffer[4] === 0x0d &&
      buffer[5] === 0x0a &&
      buffer[6] === 0x1a &&
      buffer[7] === 0x0a
    );
  }

  if (mimeType === 'image/jpeg') {
    return (
      buffer.length >= 3 &&
      buffer[0] === 0xff &&
      buffer[1] === 0xd8 &&
      buffer[2] === 0xff
    );
  }

  if (mimeType === 'image/webp') {
    return (
      buffer.length >= 12 &&
      buffer.subarray(0, 4).toString('ascii') === 'RIFF' &&
      buffer.subarray(8, 12).toString('ascii') === 'WEBP'
    );
  }

  if (mimeType === 'image/gif') {
    return (
      buffer.length >= 4 && buffer.subarray(0, 4).toString('ascii') === 'GIF8'
    );
  }

  return false;
}

/**
 * Parse and validate an inline base64 raster `data:` URL.
 * Strictly allows PNG, JPEG, WebP, and GIF (rejecting SVG and mismatched magic bytes).
 */
export function parseAndValidateInlineImage(
  dataUrl: string
): { mimeType: string; buffer: Buffer } | null {
  const match = INLINE_IMAGE_DATA_URL_RE.exec(dataUrl);
  if (!match) {
    return null;
  }

  const mimeType = match[1]?.toLowerCase();
  const base64Data = match[2];
  if (
    !mimeType ||
    !base64Data ||
    !ALLOWED_THUMBNAIL_IMAGE_MIMES.has(mimeType)
  ) {
    return null;
  }

  const buffer = Buffer.from(base64Data.replace(/\s+/g, ''), 'base64');
  if (buffer.length === 0 || !matchesMagicBytes(mimeType, buffer)) {
    return null;
  }

  return { mimeType, buffer };
}

/**
 * Allowlist check for redirecting `/api/thumbnails/:id/image` to external CDN URLs.
 * Fails closed against open redirects.
 */
export function isAllowedRedirectImageUrl(url: string): boolean {
  try {
    const parsed = new URL(url);
    return (
      parsed.protocol === 'https:' &&
      ALLOWED_REDIRECT_HOSTS.has(parsed.hostname.toLowerCase())
    );
  } catch {
    return false;
  }
}
