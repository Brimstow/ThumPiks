/**
 * Deterministic Thumbnail PNG Export Service (Track D1).
 *
 * Production hardening for single-replica Railway containers:
 * - `sharp.cache(false)` + `sharp.concurrency(1)` to avoid glibc RSS plateaus.
 * - Bounded export semaphore (`MAX_CONCURRENT_EXPORTS = 3`,
 *   `MAX_EXPORT_QUEUE = 10`, 10s wait timeout -> `503 EXPORT_BUSY`) wrapping
 *   BOTH source fetch/decode AND Sharp rendering to strictly bound memory.
 * - Streaming 25 MiB cap + `maxRedirects: 0` + trusted Cloudinary allowlist.
 * - `failOn: 'error'`, `limitInputPixels: 25_000_000`, `animated: false`.
 * - Strict free-tier watermark enforcement: inline/legacy fallbacks without a
 *   separate clean original are explicitly watermarked before export.
 */

import sharp from 'sharp';
import { getPrisma } from '../../utils/prisma-factory';
import { safeFetchBuffer } from '../../utils/safe-fetch.util';
import { getCurrentSubscription } from '../subscription/subscription.service';
import {
  getTypographyEntitlements,
  isPaidSubscriptionActive,
} from '../subscription/subscription.config';
import { getTypographyFeatureFlags } from '../../config/feature-flags.config';
import { extractLayerTextureRequirements } from './text-texture.util';
import {
  applyFreemiumWatermark,
  isCleanOriginalExpired,
} from './watermark.service';
import {
  isAllowedRedirectImageUrl,
  isDataUri,
  parseAndValidateInlineImage,
} from './thumbnail-image.util';

// Configure Sharp once at module load to prevent glibc arena RSS bloat
if (typeof sharp.cache === 'function') {
  sharp.cache(false);
}
if (typeof sharp.concurrency === 'function') {
  sharp.concurrency(1);
}

export const DEFAULT_EXPORT_WIDTH = 1280;
export const DEFAULT_EXPORT_HEIGHT = 720;
const MIN_EXPORT_DIMENSION = 256;
const MAX_EXPORT_DIMENSION = 3840;
const MAX_INPUT_PIXELS = 25_000_000;
const MAX_SOURCE_BYTES = 25 * 1024 * 1024;
const EXPORT_FETCH_TIMEOUT_MS = 15_000;
const PNG_COMPRESSION_LEVEL = 6;
const MAX_CONCURRENT_EXPORTS = 3;
const MAX_EXPORT_QUEUE = 10;
const EXPORT_QUEUE_TIMEOUT_MS = 10_000;

export interface ExportParams {
  width: number;
  height: number;
  format: 'png';
  applyWatermark?: boolean;
}

export interface ExportThumbnailResult {
  buffer: Buffer;
  filename: string;
  width: number;
  height: number;
  format: 'png';
}

export class ExportError extends Error {
  readonly statusCode: number;
  readonly code: string;

  constructor(statusCode: number, code: string, message: string) {
    super(message);
    this.name = 'ExportError';
    this.statusCode = statusCode;
    this.code = code;
  }
}

interface ExportWaiter {
  grant: () => void;
  timer: NodeJS.Timeout;
}

let activeExports = 0;
const waitQueue: ExportWaiter[] = [];

function createBusyError(): ExportError {
  return new ExportError(
    503,
    'EXPORT_BUSY',
    'Export service is busy; please retry shortly'
  );
}

async function acquireExportSlot(): Promise<void> {
  if (activeExports < MAX_CONCURRENT_EXPORTS) {
    activeExports += 1;
    return;
  }

  if (waitQueue.length >= MAX_EXPORT_QUEUE) {
    throw createBusyError();
  }

  await new Promise<void>((resolve, reject) => {
    const waiter: ExportWaiter = {
      grant: () => {
        clearTimeout(waiter.timer);
        activeExports += 1;
        resolve();
      },
      timer: setTimeout(() => {
        const idx = waitQueue.indexOf(waiter);
        if (idx >= 0) {
          waitQueue.splice(idx, 1);
        }
        reject(createBusyError());
      }, EXPORT_QUEUE_TIMEOUT_MS),
    };
    waiter.timer.unref?.();
    waitQueue.push(waiter);
  });
}

function releaseExportSlot(): void {
  activeExports = Math.max(0, activeExports - 1);
  const next = waitQueue.shift();
  if (next) {
    next.grant();
  }
}

/**
 * Execute an export task within the bounded concurrency semaphore.
 * Exported for unit testing queue saturation and timeout behavior.
 */
export async function withExportSemaphore<T>(
  task: () => Promise<T>
): Promise<T> {
  await acquireExportSlot();
  try {
    return await task();
  } finally {
    releaseExportSlot();
  }
}

export function validateExportParams(raw: {
  width?: unknown;
  height?: unknown;
  format?: unknown;
}): ExportParams {
  const width =
    raw.width === undefined ? DEFAULT_EXPORT_WIDTH : Number(raw.width);
  const height =
    raw.height === undefined ? DEFAULT_EXPORT_HEIGHT : Number(raw.height);
  const format =
    raw.format === undefined ? 'png' : String(raw.format).toLowerCase();

  if (
    !Number.isInteger(width) ||
    width < MIN_EXPORT_DIMENSION ||
    width > MAX_EXPORT_DIMENSION
  ) {
    throw new ExportError(
      400,
      'INVALID_DIMENSIONS',
      `width must be an integer between ${MIN_EXPORT_DIMENSION} and ${MAX_EXPORT_DIMENSION}`
    );
  }

  if (
    !Number.isInteger(height) ||
    height < MIN_EXPORT_DIMENSION ||
    height > MAX_EXPORT_DIMENSION
  ) {
    throw new ExportError(
      400,
      'INVALID_DIMENSIONS',
      `height must be an integer between ${MIN_EXPORT_DIMENSION} and ${MAX_EXPORT_DIMENSION}`
    );
  }

  if (format !== 'png') {
    throw new ExportError(
      400,
      'UNSUPPORTED_FORMAT',
      'Only png export format is supported in V1'
    );
  }

  return { width, height, format: 'png' };
}

export async function renderThumbnailExportPng(
  sourceBuffer: Buffer,
  params: ExportParams
): Promise<Buffer> {
  const resized = await sharp(sourceBuffer, {
    failOn: 'error',
    limitInputPixels: MAX_INPUT_PIXELS,
    animated: false,
  })
    .autoOrient()
    .resize(params.width, params.height, {
      fit: 'cover',
      position: 'centre',
    })
    .toColorspace('srgb')
    .png({
      compressionLevel: PNG_COMPRESSION_LEVEL,
      force: true,
    })
    .toBuffer();

  if (params.applyWatermark) {
    return applyFreemiumWatermark(resized);
  }

  return resized;
}

function buildSafeExportFilename(thumbnailId: string): string {
  const safeId =
    thumbnailId.replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 48) || 'export';
  return `thumbnail-${safeId}.png`;
}

export async function exportThumbnailForUser(
  userId: string,
  thumbnailId: string,
  rawParams: { width?: unknown; height?: unknown; format?: unknown } = {}
): Promise<ExportThumbnailResult> {
  const params = validateExportParams(rawParams);
  const prisma = getPrisma();

  const thumbnail = await prisma.thumbnail.findUnique({
    where: { id: thumbnailId },
    select: {
      id: true,
      userId: true,
      deletedAt: true,
      createdAt: true,
      editCount: true,
      title: true,
      displayImageUrl: true,
      imageUrl: true,
      parameters: true,
      // Read ONLY server-side for upgraded paid-user clean exports or to verify
      // displayImageUrl is separated from a clean original — never returned.
      originalImageUrl: true,
    },
  });

  if (!thumbnail || thumbnail.deletedAt) {
    throw new ExportError(404, 'THUMBNAIL_NOT_FOUND', 'Thumbnail not found');
  }

  if (thumbnail.userId !== userId) {
    throw new ExportError(403, 'FORBIDDEN', 'Forbidden');
  }

  const subscription = await getCurrentSubscription(userId);
  const paidActive = isPaidSubscriptionActive(subscription);
  const needsWatermark = !paidActive;
  const paramsObj =
    thumbnail.parameters && typeof thumbnail.parameters === 'object'
      ? (thumbnail.parameters as Record<string, unknown>)
      : null;

  // Wave 3C-2: Enforce server-side texture-fill entitlements on export
  const docLayers = Array.isArray(
    (paramsObj?.canvasDocument as { layers?: unknown } | undefined)?.layers
  )
    ? ((paramsObj?.canvasDocument as { layers: unknown[] }).layers ?? [])
    : Array.isArray(paramsObj?.layers)
      ? (paramsObj.layers as unknown[])
      : [];
  // Wave 3C-2: Enforce server-side texture-fill entitlements on export when enabled
  // Only block edited/textured renders so unedited plain AI plates remain downloadable
  const rasterMayContainTextures =
    (thumbnail.editCount ?? 0) > 0 || paramsObj?.texturedRenderApplied === true;
  if (
    docLayers.length > 0 &&
    rasterMayContainTextures &&
    getTypographyFeatureFlags().textureFills
  ) {
    const texReq = extractLayerTextureRequirements(docLayers);
    if (texReq.hasCustom || texReq.hasBuiltin) {
      const texEntitlements = getTypographyEntitlements(
        subscription?.planType,
        paidActive
      );
      if (texReq.hasCustom && texEntitlements.textureFills !== 'custom') {
        throw new ExportError(
          403,
          'UPGRADE_REQUIRED',
          'Exporting custom uploaded text textures requires Ultra Pro'
        );
      }
      if (texReq.hasBuiltin && texEntitlements.textureFills === 'preview') {
        throw new ExportError(
          403,
          'UPGRADE_REQUIRED',
          'Exporting texture-masked text fills requires Creator Pro'
        );
      }
    }
  }
  const isSurgicalWatermarked =
    paramsObj?.surgicalEditWatermarked === true &&
    (typeof paramsObj.surgicalEditWatermarkedEditCount !== 'number' ||
      paramsObj.surgicalEditWatermarkedEditCount ===
        (thumbnail.editCount ?? 0));
  const isUnedited = (thumbnail.editCount ?? 0) === 0;
  const isOriginalTrusted = isUnedited || isSurgicalWatermarked;
  const isOriginalFresh =
    !(thumbnail.createdAt instanceof Date) ||
    !isCleanOriginalExpired(thumbnail.createdAt);
  const canUseCleanOriginal =
    !needsWatermark &&
    Boolean(thumbnail.originalImageUrl) &&
    isOriginalTrusted &&
    isOriginalFresh;

  const usedApiRelativeDisplay = Boolean(
    thumbnail.displayImageUrl?.startsWith('/api/thumbnails/')
  );
  const candidateUrl =
    canUseCleanOriginal && thumbnail.originalImageUrl
      ? thumbnail.originalImageUrl
      : thumbnail.displayImageUrl && !usedApiRelativeDisplay
        ? thumbnail.displayImageUrl
        : thumbnail.imageUrl;

  if (!candidateUrl) {
    throw new ExportError(
      404,
      'IMAGE_NOT_AVAILABLE',
      'Thumbnail image is not available'
    );
  }

  // Only treat display/imageUrl as already watermarked when a distinct clean
  // original exists and the thumbnail is unedited or carries a matching
  // server-side surgicalEditWatermarked flag (preventing stacked watermarks).
  const hasValidSeparateOriginal =
    Boolean(thumbnail.originalImageUrl) &&
    thumbnail.originalImageUrl !== candidateUrl &&
    isOriginalTrusted;
  const mustApplyWatermark =
    needsWatermark && !hasValidSeparateOriginal && !isSurgicalWatermarked;

  return withExportSemaphore(async () => {
    let sourceBuffer: Buffer;
    if (isDataUri(candidateUrl)) {
      const parsed = parseAndValidateInlineImage(candidateUrl);
      if (!parsed) {
        throw new ExportError(
          415,
          'UNSUPPORTED_IMAGE_FORMAT',
          'Unsupported inline image format'
        );
      }
      sourceBuffer = parsed.buffer;
    } else {
      if (!isAllowedRedirectImageUrl(candidateUrl)) {
        throw new ExportError(
          400,
          'DISALLOWED_IMAGE_URL',
          'Thumbnail image origin is not allowlisted for export'
        );
      }

      sourceBuffer = await safeFetchBuffer(candidateUrl, {
        maxBytes: MAX_SOURCE_BYTES,
        timeoutMs: EXPORT_FETCH_TIMEOUT_MS,
        maxRedirects: 0,
        allowedHosts: new Set(['res.cloudinary.com']),
      });
    }

    const buffer = await renderThumbnailExportPng(sourceBuffer, {
      ...params,
      applyWatermark: mustApplyWatermark,
    });

    return {
      buffer,
      filename: buildSafeExportFilename(thumbnail.id),
      width: params.width,
      height: params.height,
      format: 'png',
    };
  });
}
