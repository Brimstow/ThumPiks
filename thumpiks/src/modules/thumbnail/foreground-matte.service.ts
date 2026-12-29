/**
 * Foreground Subject Matting & Bounded Plate-Hash Cache Service.
 *
 * Uses Fal BiRefNet v2 (`operating_resolution: '1024x1024'`) to extract soft
 * RGBA foreground subject cutouts for "Text Behind Subject" depth sandwiching.
 * Cutouts are cached in-memory by SHA-256 plate hash (bounded LRU + TTL) and
 * persisted alongside the thumbnail manifest so subsequent toggles and edits
 * incur zero repeat matting cost.
 */

import crypto from 'crypto';
import sharp from 'sharp';
import { safeFetchBuffer } from '../../utils/safe-fetch.util';
import { falService } from './thumbnail.shared';

const MATTE_WIDTH = 1280;
const MATTE_HEIGHT = 720;
const MAX_ENTRIES = 32;
const TTL_MS = 30 * 60 * 1000;

interface CacheEntry {
  cutoutBuffer: Buffer;
  model: string;
  createdAt: number;
}

const matteCache = new Map<string, CacheEntry>();

export function computePlateHash(buffer: Buffer): string {
  return crypto.createHash('sha256').update(buffer).digest('hex').slice(0, 16);
}

export function clearForegroundMatteCache(): void {
  matteCache.clear();
}

function getCachedEntry(plateHash: string): CacheEntry | null {
  const entry = matteCache.get(plateHash);
  if (!entry) return null;
  if (Date.now() - entry.createdAt > TTL_MS) {
    matteCache.delete(plateHash);
    return null;
  }
  // Refresh LRU order
  matteCache.delete(plateHash);
  matteCache.set(plateHash, entry);
  return entry;
}

function setCachedEntry(plateHash: string, entry: CacheEntry): void {
  if (matteCache.has(plateHash)) {
    matteCache.delete(plateHash);
  } else if (matteCache.size >= MAX_ENTRIES) {
    const oldestKey = matteCache.keys().next().value;
    if (oldestKey !== undefined) {
      matteCache.delete(oldestKey);
    }
  }
  matteCache.set(plateHash, entry);
}

export interface ExtractForegroundSubjectMatteParams {
  basePlateBuffer: Buffer;
  falRemoveBg?: (
    dataUri: string
  ) => Promise<{ imageUrl: string; model?: string }>;
  fetchBuffer?: (url: string) => Promise<Buffer | null>;
  bypassCache?: boolean;
}

export interface ExtractForegroundSubjectMatteResult {
  cutoutBuffer: Buffer;
  plateHash: string;
  model: string;
  cached: boolean;
}

export async function extractForegroundSubjectMatte(
  params: ExtractForegroundSubjectMatteParams
): Promise<ExtractForegroundSubjectMatteResult> {
  const plateHash = computePlateHash(params.basePlateBuffer);
  if (!params.bypassCache) {
    const hit = getCachedEntry(plateHash);
    if (hit) {
      return {
        cutoutBuffer: hit.cutoutBuffer,
        plateHash,
        model: hit.model,
        cached: true,
      };
    }
  }

  const normalizedJpeg = await sharp(params.basePlateBuffer, {
    failOn: 'error',
    limitInputPixels: 25_000_000,
    animated: false,
  })
    .autoOrient()
    .resize(MATTE_WIDTH, MATTE_HEIGHT, { fit: 'cover', position: 'centre' })
    .jpeg({ quality: 92 })
    .toBuffer();

  const dataUri = `data:image/jpeg;base64,${normalizedJpeg.toString('base64')}`;

  const removeFn =
    params.falRemoveBg ??
    ((uri: string) =>
      falService.removeBackground(uri, { operatingResolution: '1024x1024' }));
  const res = await removeFn(dataUri);
  const outUrl = res?.imageUrl;
  if (!outUrl) {
    throw new Error('Foreground matte provider returned no image URL');
  }

  const fetcher =
    params.fetchBuffer ??
    (async (url: string): Promise<Buffer | null> => {
      if (url.startsWith('data:image/')) {
        const commaIdx = url.indexOf(',');
        if (commaIdx < 0) return null;
        return Buffer.from(url.slice(commaIdx + 1), 'base64');
      }
      return safeFetchBuffer(url);
    });

  const rawCutout = await fetcher(outUrl);
  if (!rawCutout || rawCutout.length === 0) {
    throw new Error('Failed to download foreground matte PNG');
  }

  const cutoutBuffer = await sharp(rawCutout, {
    failOn: 'error',
    limitInputPixels: 25_000_000,
    animated: false,
  })
    .resize(MATTE_WIDTH, MATTE_HEIGHT, { fit: 'cover', position: 'centre' })
    .ensureAlpha()
    .png({ compressionLevel: 6 })
    .toBuffer();

  const model = res.model || 'fal-ai/birefnet/v2';
  setCachedEntry(plateHash, { cutoutBuffer, model, createdAt: Date.now() });

  return {
    cutoutBuffer,
    plateHash,
    model,
    cached: false,
  };
}
