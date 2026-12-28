/**
 * SSRF-safe YouTube inspiration thumbnail fetcher & OWASP-hardened typed asset
 * normalizer for Editor PR 3 (layered generation + typed reference inputs).
 */

import sharp from 'sharp';
import { Resvg } from '@resvg/resvg-js';

export type TypedAssetRole = 'face' | 'logo' | 'screenshot' | 'inspire';

export interface YouTubeInspireResult {
  videoId: string;
  size: 'maxresdefault' | 'sddefault' | 'hqdefault';
  dataUri: string;
  buffer: Buffer;
  width: number;
  height: number;
}

export interface NormalizedUploadedAsset {
  buffer: Buffer;
  dataUri: string;
  mimeType: 'image/png' | 'image/jpeg' | 'image/webp';
  width: number;
  height: number;
  wasRasterizedSvg: boolean;
}

export interface FetchYouTubeInspireDeps {
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
  maxBytes?: number;
}

export class AssetValidationError extends Error {
  readonly code: string;

  constructor(message: string, code = 'INVALID_ASSETS') {
    super(message);
    this.name = 'AssetValidationError';
    this.code = code;
  }
}

const YOUTUBE_ID_RE = /^[A-Za-z0-9_-]{11}$/;
const MAX_ASSET_BYTES = 5 * 1024 * 1024;
const MAX_SVG_BYTES = 1 * 1024 * 1024;
const MAX_SVG_DIM = 1024;
const MAX_INPUT_PIXELS = 25_000_000;
const DEFAULT_YT_TIMEOUT_MS = 8_000;
const YT_SIZES = ['maxresdefault', 'sddefault', 'hqdefault'] as const;

const UNSAFE_SVG_PATTERNS: Array<{ re: RegExp; reason: string }> = [
  {
    re: /<!doctype/i,
    reason: 'DOCTYPE declarations are forbidden in SVG uploads',
  },
  {
    re: /<!entity/i,
    reason: 'ENTITY declarations are forbidden in SVG uploads',
  },
  {
    re: /<\s*script\b/i,
    reason: 'Script elements are forbidden in SVG uploads',
  },
  {
    re: /<\s*image\b/i,
    reason: 'Embedded <image> elements are forbidden in SVG uploads',
  },
  {
    re: /\bon[a-z]+\s*=/i,
    reason: 'Inline event handlers are forbidden in SVG uploads',
  },
  {
    re: /<\s*foreignobject\b/i,
    reason: 'foreignObject elements are forbidden in SVG uploads',
  },
  {
    re: /javascript\s*:/i,
    reason: 'javascript: URLs are forbidden in SVG uploads',
  },
  {
    re: /(?:xlink:)?href\s*=\s*(?:["']\s*(?!#)|[^"'\s>#])/i,
    reason: 'Non-fragment href references are forbidden in SVG uploads',
  },
];

// Keep sharp glibc arena usage bounded inside single-replica containers
if (typeof sharp.cache === 'function') {
  sharp.cache(false);
}
if (typeof sharp.concurrency === 'function') {
  sharp.concurrency(1);
}

/**
 * Strictly extract an 11-character YouTube video ID from supported YouTube URL
 * shapes (or accept a bare 11-char ID). Rejects every other host to prevent SSRF.
 */
export function extractYouTubeVideoId(input: string): string | null {
  const trimmed = input.trim();
  if (!trimmed) return null;

  if (YOUTUBE_ID_RE.test(trimmed)) {
    return trimmed;
  }

  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return null;
  }

  if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
    return null;
  }

  const host = parsed.hostname
    .toLowerCase()
    .replace(/^www\./, '')
    .replace(/^m\./, '');

  if (host === 'youtu.be') {
    const id = parsed.pathname.split('/').filter(Boolean)[0] ?? '';
    return YOUTUBE_ID_RE.test(id) ? id : null;
  }

  if (host === 'youtube.com' || host === 'youtube-nocookie.com') {
    if (parsed.pathname === '/watch') {
      const id = parsed.searchParams.get('v') ?? '';
      return YOUTUBE_ID_RE.test(id) ? id : null;
    }
    const parts = parsed.pathname.split('/').filter(Boolean);
    if (
      parts.length >= 2 &&
      (parts[0] === 'shorts' || parts[0] === 'embed' || parts[0] === 'live')
    ) {
      const id = parts[1] ?? '';
      return YOUTUBE_ID_RE.test(id) ? id : null;
    }
  }

  return null;
}

async function readResponseWithCap(
  res: Response,
  maxBytes: number
): Promise<Buffer> {
  const contentLenHeader = res.headers.get('content-length');
  if (contentLenHeader) {
    const declared = Number(contentLenHeader);
    if (Number.isFinite(declared) && declared > maxBytes) {
      throw new AssetValidationError(
        `YouTube thumbnail exceeds ${Math.round(maxBytes / (1024 * 1024))} MiB cap`
      );
    }
  }

  if (!res.body || typeof res.body.getReader !== 'function') {
    const arr = await res.arrayBuffer();
    if (arr.byteLength > maxBytes) {
      throw new AssetValidationError(
        `YouTube thumbnail exceeds ${Math.round(maxBytes / (1024 * 1024))} MiB cap`
      );
    }
    return Buffer.from(arr);
  }

  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;

  try {
    let chunk = await reader.read();
    while (!chunk.done) {
      if (chunk.value) {
        total += chunk.value.byteLength;
        if (total > maxBytes) {
          await reader.cancel();
          throw new AssetValidationError(
            `YouTube thumbnail exceeds ${Math.round(maxBytes / (1024 * 1024))} MiB cap`
          );
        }
        chunks.push(chunk.value);
      }
      chunk = await reader.read();
    }
  } finally {
    reader.releaseLock();
  }

  return Buffer.concat(chunks.map(c => Buffer.from(c)));
}

/**
 * Fetch a YouTube inspiration thumbnail strictly from `https://i.ytimg.com/vi/<id>/<size>.jpg`.
 * Never fetches arbitrary user-supplied URLs. Guards against YouTube's 120×90 grey-box
 * placeholder returned on ~12% of videos lacking maxresdefault.
 */
export async function fetchYouTubeInspireImage(
  urlOrId: string,
  deps: FetchYouTubeInspireDeps = {}
): Promise<YouTubeInspireResult> {
  const videoId = extractYouTubeVideoId(urlOrId);
  if (!videoId) {
    throw new AssetValidationError(
      'Invalid YouTube inspiration URL. Provide a youtube.com/watch, youtu.be, shorts, or embed URL.'
    );
  }

  const fetchImpl = deps.fetchImpl ?? globalThis.fetch;
  if (typeof fetchImpl !== 'function') {
    throw new AssetValidationError(
      'Fetch implementation unavailable for YouTube inspire'
    );
  }

  const timeoutMs = deps.timeoutMs ?? DEFAULT_YT_TIMEOUT_MS;
  const maxBytes = deps.maxBytes ?? MAX_ASSET_BYTES;
  let lastError: string | null = null;

  for (const size of YT_SIZES) {
    const targetUrl = `https://i.ytimg.com/vi/${videoId}/${size}.jpg`;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);

    try {
      const res = await fetchImpl(targetUrl, {
        method: 'GET',
        redirect: 'error',
        signal: controller.signal,
      });

      if (!res.ok) {
        lastError = `${size}: HTTP ${res.status}`;
        continue;
      }

      const buf = await readResponseWithCap(res, maxBytes);
      if (buf.length === 0) {
        lastError = `${size}: empty response body`;
        continue;
      }

      const meta = await sharp(buf, {
        failOn: 'error',
        limitInputPixels: MAX_INPUT_PIXELS,
        animated: false,
      }).metadata();

      const width = meta.width ?? 0;
      const height = meta.height ?? 0;

      // Guard against YouTube's 120x90 grey-box placeholder JPEG
      if (width <= 121 || height <= 91) {
        lastError = `${size}: placeholder image (${width}x${height})`;
        continue;
      }

      const dataUri = `data:image/jpeg;base64,${buf.toString('base64')}`;
      return {
        videoId,
        size,
        dataUri,
        buffer: buf,
        width,
        height,
      };
    } catch (err) {
      if (err instanceof AssetValidationError) {
        throw err;
      }
      lastError =
        err instanceof Error
          ? `${size}: ${err.message}`
          : `${size}: ${String(err)}`;
    } finally {
      clearTimeout(timer);
    }
  }

  throw new AssetValidationError(
    `Could not fetch a valid YouTube thumbnail for video ${videoId}${lastError ? ` (${lastError})` : ''}`
  );
}

/**
 * Parse a `data:image/...;base64,...` URI (or raw UTF-8 SVG payload) and reject
 * oversized or disallowed formats before any AI or storage call.
 */
function parseAssetDataUri(raw: string): { mime: string; buffer: Buffer } {
  const trimmed = raw.trim();
  const match = /^data:([^;,]+);base64,([A-Za-z0-9+/=\s]+)$/i.exec(trimmed);
  if (!match) {
    throw new AssetValidationError(
      'Uploaded asset must be a base64 data URI (data:image/<type>;base64,...).'
    );
  }

  const mime = (match[1] ?? '').toLowerCase();
  const base64Body = (match[2] ?? '').replace(/\s+/g, '');

  // Quick pre-decode upper bound check
  const estimatedBytes = Math.ceil((base64Body.length * 3) / 4);
  if (estimatedBytes > MAX_ASSET_BYTES + 16) {
    throw new AssetValidationError(
      'Uploaded asset exceeds maximum size of 5 MiB.'
    );
  }

  const buffer = Buffer.from(base64Body, 'base64');
  if (buffer.length === 0) {
    throw new AssetValidationError('Uploaded asset image payload is empty.');
  }
  if (buffer.length > MAX_ASSET_BYTES) {
    throw new AssetValidationError(
      'Uploaded asset exceeds maximum size of 5 MiB.'
    );
  }

  return { mime, buffer };
}

/**
 * Validate SVG content against OWASP XSS/XXE/SSRF vectors and rasterize cleanly
 * to a transparent PNG via @resvg/resvg-js (never stores or serves raw SVG).
 */
export function sanitizeAndRasterizeSvgBuffer(svgBuffer: Buffer): {
  buffer: Buffer;
  width: number;
  height: number;
} {
  if (svgBuffer.length > MAX_SVG_BYTES) {
    throw new AssetValidationError('SVG logo exceeds maximum size of 1 MiB.');
  }

  const text = svgBuffer.toString('utf8');
  if (text.includes('<!--')) {
    throw new AssetValidationError(
      'XML comments are forbidden in SVG uploads',
      'UNSAFE_SVG_ASSET'
    );
  }
  if (!/<svg[\s>]/i.test(text)) {
    throw new AssetValidationError(
      'Invalid SVG payload: missing <svg> root element.'
    );
  }

  for (const rule of UNSAFE_SVG_PATTERNS) {
    if (rule.re.test(text)) {
      throw new AssetValidationError(rule.reason, 'UNSAFE_SVG_ASSET');
    }
  }

  const MAX_SVG_PIXELS = MAX_SVG_DIM * MAX_SVG_DIM;
  const MAX_SVG_ASPECT_RATIO = 20;

  try {
    // Two-step geometry probe: parse usvg tree BEFORE allocating a Pixmap
    const probe = new Resvg(text, {
      font: { loadSystemFonts: false },
    });
    const probeW = probe.width;
    const probeH = probe.height;
    if (
      !Number.isFinite(probeW) ||
      !Number.isFinite(probeH) ||
      probeW <= 0 ||
      probeH <= 0
    ) {
      throw new AssetValidationError(
        'SVG logo has invalid or zero dimensions.'
      );
    }
    const aspectRatio = Math.max(probeW / probeH, probeH / probeW);
    if (aspectRatio > MAX_SVG_ASPECT_RATIO) {
      throw new AssetValidationError(
        `SVG logo aspect ratio (${aspectRatio.toFixed(1)}:1) exceeds safety limit of ${MAX_SVG_ASPECT_RATIO}:1.`
      );
    }

    const fitTo =
      probeW >= probeH
        ? {
            mode: 'width' as const,
            value: Math.min(MAX_SVG_DIM, Math.max(1, Math.ceil(probeW))),
          }
        : {
            mode: 'height' as const,
            value: Math.min(MAX_SVG_DIM, Math.max(1, Math.ceil(probeH))),
          };

    const resvg = new Resvg(text, {
      fitTo,
      font: { loadSystemFonts: false },
    });
    if (
      !Number.isFinite(resvg.width) ||
      !Number.isFinite(resvg.height) ||
      resvg.width <= 0 ||
      resvg.height <= 0 ||
      resvg.width > MAX_SVG_DIM ||
      resvg.height > MAX_SVG_DIM ||
      resvg.width * resvg.height > MAX_SVG_PIXELS
    ) {
      throw new AssetValidationError(
        'SVG logo output dimensions exceed safety limits.'
      );
    }
    const rendered = resvg.render();
    const pngBuffer = rendered.asPng();
    return {
      buffer: Buffer.from(pngBuffer),
      width: rendered.width,
      height: rendered.height,
    };
  } catch (err) {
    if (err instanceof AssetValidationError) {
      throw err;
    }
    throw new AssetValidationError(
      `Failed to rasterize SVG logo safely: ${err instanceof Error ? err.message : String(err)}`
    );
  }
}

/**
 * Validate, sanitize, and normalize a typed asset uploaded via API/CLI/Web UI.
 * SVG uploads are strictly restricted to the `logo` role and rasterized to PNG.
 */
export async function sanitizeAndRasterizeUploadedAsset(
  rawDataUri: string,
  role: TypedAssetRole
): Promise<NormalizedUploadedAsset> {
  const { mime, buffer } = parseAssetDataUri(rawDataUri);

  if (mime === 'image/svg+xml') {
    if (role !== 'logo') {
      throw new AssetValidationError(
        `SVG images are only supported for the logo slot (received for ${role}).`
      );
    }
    const rasterized = sanitizeAndRasterizeSvgBuffer(buffer);
    const finalBuffer =
      rasterized.width > MAX_SVG_DIM || rasterized.height > MAX_SVG_DIM
        ? await sharp(rasterized.buffer, {
            failOn: 'error',
            limitInputPixels: MAX_INPUT_PIXELS,
          })
            .resize(MAX_SVG_DIM, MAX_SVG_DIM, {
              fit: 'inside',
              withoutEnlargement: true,
            })
            .png({ compressionLevel: 6 })
            .toBuffer()
        : rasterized.buffer;
    const finalMeta = await sharp(finalBuffer).metadata();
    return {
      buffer: finalBuffer,
      dataUri: `data:image/png;base64,${finalBuffer.toString('base64')}`,
      mimeType: 'image/png',
      width: finalMeta.width ?? rasterized.width,
      height: finalMeta.height ?? rasterized.height,
      wasRasterizedSvg: true,
    };
  }

  if (mime !== 'image/png' && mime !== 'image/jpeg' && mime !== 'image/webp') {
    throw new AssetValidationError(
      `Unsupported image format "${mime}" for ${role}. Allowed: PNG, JPEG, WebP${role === 'logo' ? ', SVG' : ''}.`
    );
  }

  let meta: sharp.Metadata;
  try {
    meta = await sharp(buffer, {
      failOn: 'error',
      limitInputPixels: MAX_INPUT_PIXELS,
      animated: false,
    }).metadata();
  } catch (err) {
    throw new AssetValidationError(
      `Corrupted or invalid image bytes for ${role}: ${err instanceof Error ? err.message : String(err)}`
    );
  }

  const detected = meta.format;
  if (detected !== 'png' && detected !== 'jpeg' && detected !== 'webp') {
    throw new AssetValidationError(
      `Image bytes do not match an allowed raster format for ${role}.`
    );
  }

  const width = meta.width ?? 0;
  const height = meta.height ?? 0;
  if (width < 16 || height < 16) {
    throw new AssetValidationError(
      `Uploaded ${role} image is too small (${width}x${height}). Minimum is 16x16.`
    );
  }

  const outMime: 'image/png' | 'image/jpeg' | 'image/webp' =
    detected === 'png'
      ? 'image/png'
      : detected === 'webp'
        ? 'image/webp'
        : 'image/jpeg';

  return {
    buffer,
    dataUri: `data:${outMime};base64,${buffer.toString('base64')}`,
    mimeType: outMime,
    width,
    height,
    wasRasterizedSvg: false,
  };
}
