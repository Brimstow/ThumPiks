import crypto from 'crypto';
import sharp from 'sharp';
import axios from 'axios';
import { WATERMARK_CONFIG } from '../../config/watermark.config';
import {
  getPlanById,
  isPaidSubscriptionActive,
  type SubscriptionEntitlementLike,
} from '../subscription/subscription.config';
import { logger } from '../../utils/logger';
import { isDataUri, parseAndValidateInlineImage } from './thumbnail-image.util';

const MAX_WATERMARK_SOURCE_BYTES = 25 * 1024 * 1024;

// Lazy imports to avoid pulling Prisma/billing at module parse time
// (prevents test failures in image-processing tests that mock fs)
const lazyGetCurrentSubscription = () =>
  import('../subscription/subscription.service').then(
    m => m.getCurrentSubscription
  );
const lazyGetStorageService = () =>
  import('../storage').then(m => m.getStorageService);
const lazyGetPrisma = () =>
  import('../../utils/prisma-factory').then(m => m.getPrisma);
const lazyGetCacheService = () =>
  import('../../services/cache.service').then(m => m.CacheService);

/** TTL in days for clean originals before they are eligible for cleanup. */
const CLEAN_ORIGINAL_TTL_DAYS = 45;

/** TTL in seconds (24h) for server-side clean-original bindings in cache. */
export const CLEAN_ORIGINAL_BINDING_TTL_SECONDS = 86400;

export interface ServerCleanOriginalBinding {
  originalImageUrl: string;
  originalPublicId: string;
}

function getCleanOriginalCacheKey(userId: string, displayUrl: string): string {
  const hash = crypto.createHash('sha256').update(displayUrl).digest('hex');
  return `ai:original:u:${userId}:${hash}`;
}

/**
 * Record a server-trusted mapping from a watermarked display URL to its clean
 * original URL and Cloudinary public ID, strictly scoped to `userId`.
 */
export async function recordServerCleanOriginal(
  userId: string,
  displayUrl: string,
  originalImageUrl: string,
  originalPublicId: string
): Promise<void> {
  try {
    const CacheService = await lazyGetCacheService();
    const key = getCleanOriginalCacheKey(userId, displayUrl);
    await CacheService.getInstance().set(
      key,
      { originalImageUrl, originalPublicId },
      CLEAN_ORIGINAL_BINDING_TTL_SECONDS
    );
  } catch (error) {
    logger.warn('[Watermark] Failed to cache clean-original binding', {
      userId,
      error: error instanceof Error ? error.message : String(error),
    });
  }
}

/**
 * Resolve a previously recorded server-trusted clean original binding for
 * `(userId, displayUrl)`. Returns `null` on miss or error.
 */
export async function resolveServerCleanOriginal(
  userId: string,
  displayUrl: string
): Promise<ServerCleanOriginalBinding | null> {
  try {
    const CacheService = await lazyGetCacheService();
    const key = getCleanOriginalCacheKey(userId, displayUrl);
    const entry =
      await CacheService.getInstance().get<ServerCleanOriginalBinding>(key);
    if (
      entry &&
      typeof entry.originalImageUrl === 'string' &&
      entry.originalImageUrl.length > 0 &&
      typeof entry.originalPublicId === 'string' &&
      entry.originalPublicId.length > 0
    ) {
      return {
        originalImageUrl: entry.originalImageUrl,
        originalPublicId: entry.originalPublicId,
      };
    }
    return null;
  } catch (error) {
    logger.warn('[Watermark] Failed to resolve clean-original binding', {
      userId,
      error: error instanceof Error ? error.message : String(error),
    });
    return null;
  }
}

// =========================================================================
// Types
// =========================================================================

export interface WatermarkResult {
  /** URLs to display in the UI (watermarked for free, clean for paid). */
  displayUrls: string[];
  /** Cloudinary public IDs for watermarked display assets (for cleanup/storage). Present when watermarked. */
  displayPublicIds?: string[];
  /** Clean original URLs (always un-watermarked). Same as displayUrls for paid users. */
  originalUrls: string[];
  /** Cloudinary public IDs for clean originals (for cleanup). Empty for paid users. */
  originalPublicIds: string[];
  /** True when the user is on a watermarked tier (clean originals must NOT be exposed in JSON). */
  watermarked: boolean;
}

export interface WatermarkFreeStatus {
  /** How many free clean exports remain this period. -1 = unlimited (paid user). */
  remaining: number;
  /** Total allowance per period. -1 = unlimited (paid user). */
  total: number;
}

export interface ConsumeResult {
  success: boolean;
  remaining: number;
}

// =========================================================================
// Core watermark functions (unchanged API)
// =========================================================================

/**
 * Checks whether a given plan type requires freemium watermarking.
 * Derives the answer from subscription.config.ts (single source of truth).
 * Fails closed: unknown/missing plans require watermarking.
 */
export function shouldApplyWatermark(planType: string): boolean {
  const plan = getPlanById(planType);
  return !plan || plan.features.watermark === true;
}

/**
 * Checks whether a subscription requires freemium watermarking.
 * Fails closed on null, free, unknown plans, inactive statuses, or expired periods.
 */
export function shouldApplyWatermarkForSubscription(
  subscription: SubscriptionEntitlementLike | null | undefined,
  now: Date = new Date()
): boolean {
  return !isPaidSubscriptionActive(subscription, now);
}

/**
 * Apply a diagonal tiled "ThumPiks" text watermark to an image buffer.
 *
 * Uses Sharp SVG composite with a <pattern> element for tiling.
 * Visual parameters are read from the shared WATERMARK_CONFIG.
 */
export async function applyFreemiumWatermark(
  imageBuffer: Buffer
): Promise<Buffer> {
  const metadata = await sharp(imageBuffer).metadata();
  const width = metadata.width ?? 1280;
  const height = metadata.height ?? 720;

  const {
    text,
    opacity,
    angleDegrees,
    fontFamily,
    fontWeight,
    color,
    strokeColor,
    strokeWidthRatio,
    fontSizeRatio,
    fontSizeMin,
    spacingXRatio,
    spacingYRatio,
  } = WATERMARK_CONFIG;

  const fontSize = Math.max(Math.round(width * fontSizeRatio), fontSizeMin);
  const spacingX = Math.max(Math.round(width * spacingXRatio), fontSize * 4);
  const spacingY = Math.max(Math.round(height * spacingYRatio), fontSize * 3);
  const strokeWidth = Math.max(fontSize * strokeWidthRatio, 0.5);

  // Escape XML special characters in the watermark text
  const safeText = text
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');

  // Build an SVG with a tiled, rotated pattern covering the entire image.
  const svg = `<svg width="${width}" height="${height}" xmlns="http://www.w3.org/2000/svg">
  <defs>
    <pattern id="wm" width="${spacingX}" height="${spacingY}"
             patternUnits="userSpaceOnUse"
             patternTransform="rotate(${angleDegrees})">
      <text x="${spacingX * 0.1}" y="${spacingY * 0.5}"
            font-family="${fontFamily}" font-weight="${fontWeight}"
            font-size="${fontSize}" fill="${color}" opacity="${opacity}"
            stroke="${strokeColor}" stroke-width="${strokeWidth}"
            paint-order="stroke">${safeText}</text>
    </pattern>
  </defs>
  <rect width="100%" height="100%" fill="url(#wm)" />
</svg>`;

  const watermarkedBuffer = await sharp(imageBuffer)
    .composite([{ input: Buffer.from(svg), gravity: 'northwest' }])
    .toBuffer();

  return watermarkedBuffer;
}

// =========================================================================
// Watermark + clean original storage
// =========================================================================

/**
 * Watermark an array of image URLs if the user is on a free-tier plan.
 *
 * For paid users the URLs pass through unchanged.
 * For free users each image is:
 *   1. Fetched from the provider URL
 *   2. Clean buffer uploaded to permanent storage (thumpiks/originals/)
 *   3. Watermarked buffer uploaded to permanent storage (thumpiks/thumbnails/)
 *   4. Both URLs returned so the caller can store both
 */
export async function watermarkImageUrls(
  userId: string,
  imageUrls: string[],
  options?: { skipCleanOriginalUpload?: boolean }
): Promise<WatermarkResult> {
  // Determine the user's active paid entitlement (fails closed)
  const subscription = await (await lazyGetCurrentSubscription())(userId);

  if (isPaidSubscriptionActive(subscription)) {
    // Active paid users — pass through unchanged
    return {
      displayUrls: imageUrls,
      originalUrls: imageUrls,
      originalPublicIds: [],
      watermarked: false,
    };
  }

  const skipCleanOriginalUpload = options?.skipCleanOriginalUpload === true;
  const displayUrls: string[] = [];
  const displayPublicIds: string[] = [];
  const originalUrls: string[] = [];
  const originalPublicIds: string[] = [];

  // Watermark each image in parallel
  await Promise.all(
    imageUrls.map(async (url, index) => {
      try {
        let cleanBuffer: Buffer;
        if (isDataUri(url)) {
          const commaIdx = url.indexOf(',');
          const b64Len = commaIdx >= 0 ? url.length - commaIdx - 1 : 0;
          const estimatedBytes = Math.floor((b64Len * 3) / 4);
          if (estimatedBytes > MAX_WATERMARK_SOURCE_BYTES) {
            throw new Error('Inline image exceeds maximum allowed size');
          }
          const parsed = parseAndValidateInlineImage(url);
          if (!parsed) {
            throw new Error('Invalid inline image data URI for watermarking');
          }
          cleanBuffer = parsed.buffer;
        } else {
          // Fetch remote provider image with explicit byte bounds
          const response = await axios.get<ArrayBuffer>(url, {
            responseType: 'arraybuffer',
            timeout: 15_000,
            maxContentLength: MAX_WATERMARK_SOURCE_BYTES,
            maxBodyLength: MAX_WATERMARK_SOURCE_BYTES,
            headers: { 'User-Agent': 'ThumPiks/1.0' },
          });
          cleanBuffer = Buffer.from(response.data);
        }

        const storage = (await lazyGetStorageService())();
        const isAvailable = await storage.isAvailable();

        if (isAvailable) {
          let cleanSecureUrl = '';
          let cleanPublicId = '';
          if (!skipCleanOriginalUpload) {
            // Upload clean original to permanent storage
            const cleanResult = await storage.uploadCleanOriginal(cleanBuffer);
            cleanSecureUrl = cleanResult.secureUrl;
            cleanPublicId = cleanResult.publicId;
          }
          originalUrls[index] = cleanSecureUrl;
          originalPublicIds[index] = cleanPublicId;

          // Apply watermark and upload to permanent storage
          const wmBuffer = await applyFreemiumWatermark(cleanBuffer);
          const wmResult = await storage.uploadThumbnail(wmBuffer, {
            tags: ['watermarked', 'freemium'],
          });
          displayUrls[index] = wmResult.secureUrl;
          displayPublicIds[index] = wmResult.publicId;
          if (!skipCleanOriginalUpload) {
            await recordServerCleanOriginal(
              userId,
              wmResult.secureUrl,
              cleanSecureUrl,
              cleanPublicId
            );
          }
        } else {
          // Fallback: base64 data URLs (no clean original storage)
          const wmBuffer = await applyFreemiumWatermark(cleanBuffer);
          displayUrls[index] =
            `data:image/png;base64,${wmBuffer.toString('base64')}`;
          displayPublicIds[index] = '';
          originalUrls[index] = skipCleanOriginalUpload
            ? ''
            : `data:image/png;base64,${cleanBuffer.toString('base64')}`;
          originalPublicIds[index] = '';
        }
      } catch (error) {
        logger.error(
          '[Watermark] Failed to apply mandatory free-tier watermark',
          error instanceof Error ? error : new Error(String(error)),
          { userId, url }
        );
        throw new Error('Failed to apply watermark to generated image');
      }
    })
  );

  return {
    displayUrls,
    displayPublicIds,
    originalUrls,
    originalPublicIds,
    watermarked: true,
  };
}

// =========================================================================
// Watermark-free export quota
// =========================================================================

/**
 * Get the current watermark-free export status for a user.
 *
 * Uses a lazy-reset pattern: if the reset date has passed, the counter
 * is reset and the date advanced by 30 days — no cron job needed.
 */
export async function getWatermarkFreeStatus(
  userId: string
): Promise<WatermarkFreeStatus> {
  const prisma = (await lazyGetPrisma())();
  const subscription = await prisma.subscription.findFirst({
    where: { userId },
    orderBy: { createdAt: 'desc' },
  });

  if (!subscription) {
    return { remaining: 0, total: 0 };
  }

  const plan = getPlanById(subscription.planType);
  if (!plan) {
    return { remaining: 0, total: 0 };
  }

  const now = new Date();
  let allowance = plan.features.watermarkFreeExports;

  // Paid users: unlimited ONLY when subscription is actively paid
  if (allowance === -1) {
    if (isPaidSubscriptionActive(subscription, now)) {
      return { remaining: -1, total: -1 };
    }
    const freePlan = getPlanById('free');
    allowance = freePlan?.features.watermarkFreeExports ?? 0;
  }

  // Lazy reset using atomic CAS so concurrent callers don't clobber post-reset usage
  if (now >= subscription.watermarkFreeResetDate) {
    const nextReset = new Date(now);
    nextReset.setDate(nextReset.getDate() + 30);

    const resetResult = await prisma.subscription.updateMany({
      where: {
        id: subscription.id,
        watermarkFreeResetDate: { lte: now },
      },
      data: {
        watermarkFreeUsed: 0,
        watermarkFreeResetDate: nextReset,
      },
    });

    if (resetResult.count === 1) {
      return { remaining: allowance, total: allowance };
    }

    const refreshed = await prisma.subscription.findUnique({
      where: { id: subscription.id },
      select: { watermarkFreeUsed: true },
    });
    const currentUsed =
      refreshed?.watermarkFreeUsed ?? subscription.watermarkFreeUsed;
    return {
      remaining: Math.max(0, allowance - currentUsed),
      total: allowance,
    };
  }

  const remaining = Math.max(0, allowance - subscription.watermarkFreeUsed);
  return { remaining, total: allowance };
}

/**
 * Consume one watermark-free export for the user.
 *
 * Returns `{ success: true }` if consumed, `{ success: false }` if none left.
 * Uses atomic increment to prevent race conditions across tabs.
 */
export async function consumeWatermarkFreeExport(
  userId: string
): Promise<ConsumeResult> {
  const status = await getWatermarkFreeStatus(userId);

  // Paid users don't consume from a counter
  if (status.remaining === -1) {
    return { success: true, remaining: -1 };
  }

  if (status.remaining <= 0) {
    return { success: false, remaining: 0 };
  }

  // Atomic increment
  const prisma = (await lazyGetPrisma())();
  const subscription = await prisma.subscription.findFirst({
    where: { userId },
    orderBy: { createdAt: 'desc' },
  });

  if (!subscription) {
    return { success: false, remaining: 0 };
  }

  // Atomic conditional increment to prevent over-consumption under concurrency
  const updated = await prisma.subscription.updateMany({
    where: {
      id: subscription.id,
      watermarkFreeUsed: { lt: status.total },
    },
    data: {
      watermarkFreeUsed: { increment: 1 },
    },
  });

  if (updated.count === 0) {
    return { success: false, remaining: 0 };
  }

  logger.info('Watermark-free export consumed', {
    userId,
    remaining: status.remaining - 1,
  });

  return { success: true, remaining: status.remaining - 1 };
}

/**
 * Refund one previously consumed watermark-free export for the user.
 *
 * Uses an atomic conditional decrement so the counter never goes below 0.
 * Returns true if a unit was refunded, false otherwise.
 */
export async function refundWatermarkFreeExport(
  userId: string
): Promise<boolean> {
  const prisma = (await lazyGetPrisma())();
  const subscription = await prisma.subscription.findFirst({
    where: { userId },
    orderBy: { createdAt: 'desc' },
  });

  if (!subscription) {
    return false;
  }

  const updated = await prisma.subscription.updateMany({
    where: {
      id: subscription.id,
      watermarkFreeUsed: { gt: 0 },
    },
    data: {
      watermarkFreeUsed: { decrement: 1 },
    },
  });

  return updated.count > 0;
}

// =========================================================================
// Cleanup expired clean originals
// =========================================================================

/**
 * Delete clean originals older than 45 days from Cloudinary and null out
 * the DB fields. Call via admin endpoint or external cron.
 */
export async function cleanupExpiredOriginals(): Promise<number> {
  const prisma = (await lazyGetPrisma())();
  const cutoffDate = new Date();
  cutoffDate.setDate(cutoffDate.getDate() - CLEAN_ORIGINAL_TTL_DAYS);

  const expired = await prisma.thumbnail.findMany({
    where: {
      originalImageUrl: { not: null },
      originalPublicId: { not: null },
      createdAt: { lt: cutoffDate },
    },
    select: { id: true, originalPublicId: true },
  });

  if (expired.length === 0) {
    logger.info('[Cleanup] No expired clean originals found');
    return 0;
  }

  const storage = (await lazyGetStorageService())();
  let cleaned = 0;

  for (const thumbnail of expired) {
    try {
      if (thumbnail.originalPublicId) {
        const hasUnsafeChars =
          thumbnail.originalPublicId.includes('..') ||
          Array.from(thumbnail.originalPublicId).some(
            ch => ch.charCodeAt(0) <= 0x1f
          );
        if (hasUnsafeChars) {
          logger.warn(
            '[Cleanup] Skipping unsafe originalPublicId (leaving DB row intact for investigation)',
            {
              thumbnailId: thumbnail.id,
            }
          );
          continue;
        } else {
          const otherRefs = await prisma.thumbnail.count({
            where: {
              originalPublicId: thumbnail.originalPublicId,
              id: { not: thumbnail.id },
            },
          });
          if (otherRefs === 0) {
            await storage.delete(thumbnail.originalPublicId);
          } else {
            logger.warn(
              '[Cleanup] Skipping delete for shared originalPublicId',
              {
                thumbnailId: thumbnail.id,
                otherRefs,
              }
            );
          }
        }
      }

      await prisma.thumbnail.update({
        where: { id: thumbnail.id },
        data: {
          originalImageUrl: null,
          originalPublicId: null,
        },
      });

      cleaned++;
    } catch (error) {
      logger.error('[Cleanup] Failed to clean up original', error as Error, {
        thumbnailId: thumbnail.id,
      });
      // Continue with next — don't let one failure block the batch
    }
  }

  logger.info(
    `[Cleanup] Cleaned ${cleaned}/${expired.length} expired originals`
  );
  return cleaned;
}

/**
 * Check if a thumbnail's clean original has expired (older than 45 days).
 */
export function isCleanOriginalExpired(createdAt: Date): boolean {
  const cutoffDate = new Date();
  cutoffDate.setDate(cutoffDate.getDate() - CLEAN_ORIGINAL_TTL_DAYS);
  return createdAt < cutoffDate;
}
