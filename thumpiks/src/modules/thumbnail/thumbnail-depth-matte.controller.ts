/**
 * Zero-Credit Foreground Depth Matte Controller.
 *
 * Powers the 1-click "Behind Subject" toggle in Studio and Quick Edit.
 * Matting results are cached by SHA-256 plate hash (in-memory LRU + persisted
 * inside `generationManifest.foregroundMatteUrl` / `foregroundMattePlateHash`),
 * so repeat toggles incur zero repeat Fal BiRefNet v2 calls.
 */

import fs from 'fs';
import path from 'path';
import type { Response } from 'express';
import { v4 as uuidv4 } from 'uuid';
import { requireUser } from '../../middleware/auth.middleware';
import type { AuthRequest } from '../../types/auth';
import { logger } from '../../utils/logger';
import { getPrisma } from '../../utils/prisma-factory';
import {
  SafeUrlError,
  safeFetchBuffer,
  safeFetchExternalUrl,
} from '../../utils/safe-fetch.util';
import { getStorageService } from '../storage';
import {
  computePlateHash,
  extractForegroundSubjectMatte,
} from './foreground-matte.service';
import {
  isAllowedRedirectImageUrl,
  isDataUri,
  parseAndValidateInlineImage,
} from './thumbnail-image.util';
import { falService } from './thumbnail.shared';

const MAX_INLINE_BYTES = 12 * 1024 * 1024;
const MAX_FETCH_BYTES = 25 * 1024 * 1024;
const FETCH_TIMEOUT_MS = 20_000;
const UPLOADS_ROOT = path.resolve(process.cwd(), 'uploads');

function isInsideRoot(realRoot: string, realTarget: string): boolean {
  const rel = path.relative(realRoot, realTarget);
  return rel !== '' && !rel.startsWith('..') && !path.isAbsolute(rel);
}

async function readLocalUploadSafely(rawUrl: string): Promise<Buffer | null> {
  if (
    !rawUrl.startsWith('/uploads/') ||
    rawUrl.includes('\0') ||
    rawUrl.includes('\\')
  ) {
    return null;
  }
  const relPart = (
    rawUrl.slice('/uploads/'.length).split('?')[0] ?? ''
  ).replace(/^\/+/, '');
  if (!relPart || relPart.includes('\0')) return null;

  const realRoot = await fs.promises.realpath(UPLOADS_ROOT).catch(() => null);
  if (!realRoot) return null;
  const candidate = path.resolve(realRoot, relPart);
  if (!isInsideRoot(realRoot, candidate)) return null;

  // Resolve all intermediate & final symlinks before reading
  const realTarget = await fs.promises.realpath(candidate).catch(() => null);
  if (!realTarget || !isInsideRoot(realRoot, realTarget)) return null;

  const flags = fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0);
  const fh = await fs.promises.open(realTarget, flags).catch(() => null);
  if (!fh) return null;
  try {
    const stat = await fh.stat();
    if (!stat.isFile() || stat.size === 0 || stat.size > MAX_FETCH_BYTES) {
      return null;
    }
    return await fh.readFile();
  } finally {
    await fh.close();
  }
}

async function resolvePlateBufferSafe(
  src: string,
  options: { allowLocalUpload: boolean; allowGenericSafeFetch: boolean }
): Promise<Buffer | null> {
  if (isDataUri(src)) {
    const approxBytes = Math.ceil((src.length * 3) / 4);
    if (approxBytes > MAX_INLINE_BYTES * 1.4) {
      throw new SafeUrlError('Inline image data URI exceeds 12 MiB limit');
    }
    const parsed = parseAndValidateInlineImage(src);
    if (parsed && parsed.buffer.length <= MAX_INLINE_BYTES) {
      return parsed.buffer;
    }
    const commaIdx = src.indexOf(',');
    if (commaIdx < 0) return null;
    const buf = Buffer.from(src.slice(commaIdx + 1), 'base64');
    if (buf.length === 0 || buf.length > MAX_INLINE_BYTES) {
      throw new SafeUrlError('Inline image buffer exceeds size bounds');
    }
    return buf;
  }

  if (options.allowLocalUpload && src.startsWith('/uploads/')) {
    return readLocalUploadSafely(src);
  }

  if (isAllowedRedirectImageUrl(src)) {
    return safeFetchBuffer(src, {
      maxBytes: MAX_FETCH_BYTES,
      timeoutMs: FETCH_TIMEOUT_MS,
      maxRedirects: 2,
    });
  }

  if (options.allowGenericSafeFetch) {
    const fetched = await safeFetchExternalUrl(src, {
      maxBytes: MAX_FETCH_BYTES,
      timeoutMs: FETCH_TIMEOUT_MS,
      maxRedirects: 2,
    });
    return fetched.buffer;
  }

  return null;
}

async function uploadCutoutBestEffort(
  cutoutBuffer: Buffer,
  fallbackDataUri: string
): Promise<string> {
  const storage = getStorageService();
  try {
    const available =
      typeof storage.isAvailable === 'function'
        ? await storage.isAvailable()
        : true;
    if (!available) return fallbackDataUri;
    const uploaded = await storage.uploadThumbnail(cutoutBuffer, {
      folder: 'thumpiks/thumbnails',
      tags: ['depth-matte'],
      publicId: `fg-matte-${uuidv4()}`,
    });
    return uploaded.secureUrl || fallbackDataUri;
  } catch (err) {
    logger.warn('Depth matte upload failed; returning inline data URI', {
      error: err instanceof Error ? err.message : String(err),
    });
    return fallbackDataUri;
  }
}

/**
 * POST /api/thumbnails/:id/depth-matte (0 credits)
 * Lazily extracts and caches the foreground subject alpha cutout for a saved thumbnail.
 */
export async function getOrCreateDepthMatteForThumbnail(
  req: AuthRequest,
  res: Response
): Promise<Response | void> {
  const user = requireUser(req, res);
  if (!user) return;

  const id = req.params.id;
  if (!id || typeof id !== 'string') {
    return res.status(400).json({ error: 'Thumbnail ID is required' });
  }

  try {
    const prisma = getPrisma();
    const thumbnail = await prisma.thumbnail.findFirst({
      where: { id, userId: user.id, deletedAt: null },
      select: {
        id: true,
        imageUrl: true,
        displayImageUrl: true,
        parameters: true,
      },
    });
    if (!thumbnail) {
      return res
        .status(404)
        .json({ code: 'THUMBNAIL_NOT_FOUND', error: 'Thumbnail not found' });
    }

    const existingParams = (
      thumbnail.parameters && typeof thumbnail.parameters === 'object'
        ? (thumbnail.parameters as Record<string, unknown>)
        : {}
    ) as Record<string, unknown>;
    const manifest = (
      existingParams.generationManifest &&
      typeof existingParams.generationManifest === 'object'
        ? { ...(existingParams.generationManifest as Record<string, unknown>) }
        : {}
    ) as Record<string, unknown>;

    const doc = existingParams.canvasDocument as
      | { layers?: Array<{ id?: string; src?: string }> }
      | undefined;
    const bgLayer = Array.isArray(doc?.layers)
      ? doc.layers.find(l => l.id === 'bg-plate')
      : undefined;
    const fallbackSrc =
      thumbnail.displayImageUrl &&
      !thumbnail.displayImageUrl.startsWith('/api/thumbnails/')
        ? thumbnail.displayImageUrl
        : thumbnail.imageUrl;
    const plateSrc = bgLayer?.src || fallbackSrc;
    // Only permit local /uploads/ reads when plateSrc matches a server-owned DB column
    // (prevents a caller from editing canvasDocument bg-plate.src to read another user's local file).
    const isServerOwnedLocalPath =
      plateSrc === thumbnail.imageUrl || plateSrc === thumbnail.displayImageUrl;

    const plateBuffer = await resolvePlateBufferSafe(plateSrc, {
      allowLocalUpload: isServerOwnedLocalPath,
      allowGenericSafeFetch: false,
    });
    if (!plateBuffer || plateBuffer.length === 0) {
      return res.status(400).json({
        code: 'DISALLOWED_IMAGE_URL',
        error: 'Could not load background plate image for depth matting',
      });
    }

    const plateHash = computePlateHash(plateBuffer);
    if (
      typeof manifest.foregroundMatteUrl === 'string' &&
      manifest.foregroundMatteUrl.length > 0 &&
      manifest.foregroundMattePlateHash === plateHash
    ) {
      return res.status(200).json({
        foregroundSubjectUrl: manifest.foregroundMatteUrl,
        plateHash,
        cached: true,
        model: 'cached',
      });
    }

    if (!falService.isConfigured()) {
      return res.status(503).json({
        code: 'MATTING_UNAVAILABLE',
        error: 'Foreground subject matting is not configured on this server.',
      });
    }

    const matte = await extractForegroundSubjectMatte({
      basePlateBuffer: plateBuffer,
    });
    const dataUri = `data:image/png;base64,${matte.cutoutBuffer.toString('base64')}`;
    const foregroundSubjectUrl = await uploadCutoutBestEffort(
      matte.cutoutBuffer,
      dataUri
    );

    // Only persist external/object-storage URLs (never bloat Postgres JSONB with multi-MB base64 data URIs).
    if (
      !isDataUri(foregroundSubjectUrl) &&
      typeof prisma.$executeRaw === 'function'
    ) {
      const patchJson = JSON.stringify({
        foregroundMatteUrl: foregroundSubjectUrl,
        foregroundMattePlateHash: plateHash,
      });
      await prisma.$executeRaw`
        UPDATE "Thumbnail"
        SET "parameters" = jsonb_set(
          CASE WHEN jsonb_typeof("parameters") = 'object' THEN "parameters" ELSE '{}'::jsonb END,
          '{generationManifest}',
          (
            CASE
              WHEN jsonb_typeof("parameters"->'generationManifest') = 'object'
                THEN "parameters"->'generationManifest'
              ELSE '{}'::jsonb
            END
          ) || CAST(${patchJson} AS jsonb),
          true
        )
        WHERE "id" = ${thumbnail.id}
          AND "userId" = ${user.id}
          AND "deletedAt" IS NULL
      `;
    }

    return res.status(200).json({
      foregroundSubjectUrl,
      plateHash,
      cached: matte.cached,
      model: matte.model,
    });
  } catch (err) {
    if (err instanceof SafeUrlError) {
      return res.status(400).json({ code: 'INVALID_URL', error: err.message });
    }
    logger.error(
      'Depth matte generation failed for thumbnail',
      err instanceof Error ? err : new Error(String(err)),
      { userId: user.id, thumbnailId: id }
    );
    return res.status(502).json({
      code: 'DEPTH_MATTE_FAILED',
      error:
        err instanceof Error
          ? err.message
          : 'Failed to generate foreground subject matte',
    });
  }
}

/**
 * POST /api/thumbnails/depth-matte (0 credits)
 * Stateless plate-hash-cached foreground matting for unsaved Studio / Quick Edit images.
 */
export async function extractDepthMatteForImage(
  req: AuthRequest,
  res: Response
): Promise<Response | void> {
  const user = requireUser(req, res);
  if (!user) return;

  const rawUrl = (req.body as { imageUrl?: unknown } | undefined)?.imageUrl;
  if (typeof rawUrl !== 'string' || !rawUrl.trim()) {
    return res.status(400).json({
      code: 'INVALID_IMAGE_URL',
      error: 'imageUrl is required',
    });
  }

  try {
    // Stateless endpoint never reads local /uploads/ files (prevents cross-user local file reads).
    const plateBuffer = await resolvePlateBufferSafe(rawUrl.trim(), {
      allowLocalUpload: false,
      allowGenericSafeFetch: true,
    });
    if (!plateBuffer || plateBuffer.length === 0) {
      return res.status(400).json({
        code: 'INVALID_IMAGE_URL',
        error: 'Could not load imageUrl for depth matting',
      });
    }

    if (!falService.isConfigured()) {
      return res.status(503).json({
        code: 'MATTING_UNAVAILABLE',
        error: 'Foreground subject matting is not configured on this server.',
      });
    }

    const matte = await extractForegroundSubjectMatte({
      basePlateBuffer: plateBuffer,
    });

    return res.status(200).json({
      foregroundSubjectUrl: `data:image/png;base64,${matte.cutoutBuffer.toString('base64')}`,
      plateHash: matte.plateHash,
      cached: matte.cached,
      model: matte.model,
    });
  } catch (err) {
    if (err instanceof SafeUrlError) {
      return res
        .status(400)
        .json({ code: 'DISALLOWED_IMAGE_URL', error: err.message });
    }
    logger.error(
      'Stateless depth matte generation failed',
      err instanceof Error ? err : new Error(String(err)),
      { userId: user.id }
    );
    return res.status(502).json({
      code: 'DEPTH_MATTE_FAILED',
      error:
        err instanceof Error
          ? err.message
          : 'Failed to generate foreground subject matte',
    });
  }
}
