import { PrismaClient } from '@prisma/client';
import { z } from 'zod';
import { getPrisma } from '../../utils/prisma-factory';
import { getCloudinaryProvider } from '../storage/cloudinary.provider';
import type {
  StorageDeleteOptions,
  StorageDeleteResult,
  StorageUploadOptions,
  StorageUploadResult,
} from '../storage/storage.types';
import { sanitizeRasterImageBuffer } from '../../utils/sharp-semaphore.util';
import {
  analyzeImageSharpness,
  type PortraitSharpnessResult,
} from '../../utils/image-sharpness.util';
import { safeFetchBuffer, SafeUrlError } from '../../utils/safe-fetch.util';
import { v4 as uuidv4 } from 'uuid';
import { logger } from '../../utils/logger';

const defaultPrisma = getPrisma();
const MAX_URL_FACE_FETCH_BYTES = 10_485_760; // 10 MiB
const URL_FACE_FETCH_TIMEOUT_MS = 15_000;

export type UserAssetType = 'face' | 'background' | 'logo' | 'other';

export interface UploadUserAssetInput {
  userId: string;
  type: UserAssetType;
  buffer: Buffer;
  name?: string | undefined;
  mimeType?: string | undefined;
}

export interface UploadUserAssetFromUrlInput {
  userId: string;
  type: UserAssetType;
  url: string;
  name?: string | undefined;
}

export type FetchUrlBufferFn = (url: string) => Promise<Buffer>;

function defaultFetchUrlBuffer(url: string): Promise<Buffer> {
  return safeFetchBuffer(url, {
    maxBytes: MAX_URL_FACE_FETCH_BYTES,
    timeoutMs: URL_FACE_FETCH_TIMEOUT_MS,
  });
}

export interface CloudinaryProviderLike {
  uploadFromBuffer(
    buffer: Buffer,
    options?: StorageUploadOptions
  ): Promise<StorageUploadResult>;
  uploadFromUrl(
    url: string,
    options?: StorageUploadOptions
  ): Promise<StorageUploadResult>;
  delete(
    publicId: string,
    options?: StorageDeleteOptions
  ): Promise<StorageDeleteResult>;
}

export interface FaceUploadWarningInput {
  type: string;
  faces?: number[][] | undefined;
  qualityScore?: number | undefined;
  localSharpness?: Pick<PortraitSharpnessResult, 'isBlurry'> | null | undefined;
}

export const FACE_UPLOAD_WARNINGS = {
  NO_FACE:
    'No face was detected in this photo. Choose a clear, front-facing headshot for best likeness.',
  MULTIPLE_FACES:
    'Multiple faces were detected. Crop to a single clear face for best likeness.',
  BLURRY:
    'Advisory: This photo looks slightly blurry. You can still use it, but soft or out-of-focus photos may cause likeness drift, overly smooth skin, or weaker expressions — click the photo to inspect at 1:1 and avoid setting it as Primary if you have a sharper shot.',
} as const;

const MIN_SHARP_FOCUS_SCORE = 0.45;
const FACE_ALLOWED_FORMATS = ['jpg', 'png', 'webp'];
const MAX_REORDER_USER_ASSETS = 200;
const USER_ASSET_ID_MAX_LEN = 128;
const HTTP_BAD_REQUEST = 400;
const HTTP_CONFLICT = 409;

export const ReorderUserAssetsSchema = z
  .object({
    assetIds: z
      .array(z.string().trim().min(1).max(USER_ASSET_ID_MAX_LEN))
      .min(1, 'At least one asset ID is required')
      .max(
        MAX_REORDER_USER_ASSETS,
        `Cannot reorder more than ${MAX_REORDER_USER_ASSETS} assets at once`
      )
      .refine(
        ids => new Set(ids).size === ids.length,
        'Duplicate asset IDs are not allowed'
      ),
  })
  .strict();

export class UnsupportedImageFormatError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'UnsupportedImageFormatError';
  }
}

export class UserAssetValidationError extends Error {
  readonly statusCode = HTTP_BAD_REQUEST;
  readonly code: string;

  constructor(message: string, code = 'INVALID_USER_ASSET_INPUT') {
    super(message);
    this.name = 'UserAssetValidationError';
    this.code = code;
    Object.setPrototypeOf(this, new.target.prototype);
  }
}

export class UserAssetConflictError extends Error {
  readonly statusCode = HTTP_CONFLICT;
  readonly code: string;

  constructor(
    message = 'One or more assets no longer exist or do not belong to your account.',
    code = 'ASSET_LIST_STALE'
  ) {
    super(message);
    this.name = 'UserAssetConflictError';
    this.code = code;
    Object.setPrototypeOf(this, new.target.prototype);
  }
}

/**
 * Pure Functional Core helper: derive non-blocking quality/likeness warnings
 * from Cloudinary face detection and focus analysis results.
 */
export function buildFaceUploadWarnings(
  input: FaceUploadWarningInput
): string[] {
  if (input.type !== 'face') {
    return [];
  }

  const warnings: string[] = [];

  if (Array.isArray(input.faces)) {
    if (input.faces.length === 0) {
      warnings.push(FACE_UPLOAD_WARNINGS.NO_FACE);
    } else if (input.faces.length > 1) {
      warnings.push(FACE_UPLOAD_WARNINGS.MULTIPLE_FACES);
    }
  }

  if (typeof input.localSharpness?.isBlurry === 'boolean') {
    if (input.localSharpness.isBlurry) {
      warnings.push(FACE_UPLOAD_WARNINGS.BLURRY);
    }
  } else if (
    typeof input.qualityScore === 'number' &&
    Number.isFinite(input.qualityScore) &&
    input.qualityScore < MIN_SHARP_FOCUS_SCORE
  ) {
    warnings.push(FACE_UPLOAD_WARNINGS.BLURRY);
  }

  return warnings;
}

export class UserAssetService {
  private prisma: PrismaClient;
  private cloudinaryProvider: CloudinaryProviderLike | undefined;
  private fetchUrlBuffer: FetchUrlBufferFn;

  constructor(
    prisma?: PrismaClient,
    cloudinaryProvider?: CloudinaryProviderLike,
    fetchUrlBuffer?: FetchUrlBufferFn
  ) {
    this.prisma = prisma || defaultPrisma;
    this.cloudinaryProvider = cloudinaryProvider;
    this.fetchUrlBuffer = fetchUrlBuffer ?? defaultFetchUrlBuffer;
  }

  private getCloudinary(): CloudinaryProviderLike {
    return this.cloudinaryProvider ?? getCloudinaryProvider();
  }

  private async cleanupOrphanedAsset(publicId: string): Promise<void> {
    try {
      const deleteResult = await this.getCloudinary().delete(publicId);
      if (!deleteResult?.success) {
        logger.warn(
          'Failed to clean up orphaned Cloudinary asset after DB create failure',
          {
            publicId,
            reason: 'delete returned success=false',
          }
        );
      }
    } catch (cleanupError) {
      logger.warn(
        'Failed to clean up orphaned Cloudinary asset after DB create failure',
        {
          publicId,
          error:
            cleanupError instanceof Error
              ? cleanupError.message
              : String(cleanupError),
        }
      );
    }
  }

  private async persistUploadedAsset(
    data: {
      userId: string;
      type: UserAssetType;
      name?: string | undefined;
      mimeType?: string | undefined;
    },
    result: StorageUploadResult
  ) {
    try {
      return await this.prisma.userAsset.create({
        data: {
          id: uuidv4(),
          userId: data.userId,
          type: data.type,
          url: result.secureUrl,
          publicId: result.publicId,
          name: data.name ? data.name : null,
          sizeBytes: result.bytes,
          mimeType: data.mimeType ? data.mimeType : result.format,
          width: result.width,
          height: result.height,
        },
      });
    } catch (dbError) {
      await this.cleanupOrphanedAsset(result.publicId);
      throw dbError;
    }
  }

  private async sanitizeFaceBuffer(buffer: Buffer) {
    try {
      return await sanitizeRasterImageBuffer(buffer);
    } catch (err) {
      if (
        err instanceof Error &&
        /^Unsupported image format\b/i.test(err.message)
      ) {
        throw new UnsupportedImageFormatError(err.message);
      }
      logger.warn('Face image sanitization failed', {
        error: err instanceof Error ? err.message : String(err),
      });
      throw new UnsupportedImageFormatError(
        'Invalid or corrupted image file. Please upload a valid JPG, PNG, or WebP image.'
      );
    }
  }

  async uploadAsset(data: UploadUserAssetInput) {
    const { asset } = await this.uploadAssetWithWarnings(data);
    return asset;
  }

  async uploadAssetWithWarnings(data: UploadUserAssetInput) {
    const cloudinary = this.getCloudinary();
    const uploadOptions: StorageUploadOptions = {
      folder: `user-assets/${data.userId}/${data.type}s`,
      tags: [data.type, data.userId],
    };

    let uploadBuffer = data.buffer;
    let effectiveMimeType = data.mimeType;
    let localSharpness: PortraitSharpnessResult | null | undefined;

    if (data.type === 'face') {
      const sanitized = await this.sanitizeFaceBuffer(data.buffer);
      uploadBuffer = sanitized.buffer;
      effectiveMimeType = sanitized.mimeType;
      localSharpness = await analyzeImageSharpness(uploadBuffer);
      uploadOptions.faces = true;
      uploadOptions.qualityAnalysis = true;
      uploadOptions.allowedFormats = [...FACE_ALLOWED_FORMATS];
    }

    const result = await cloudinary.uploadFromBuffer(
      uploadBuffer,
      uploadOptions
    );
    const asset = await this.persistUploadedAsset(
      { ...data, mimeType: effectiveMimeType },
      result
    );
    const warnings = buildFaceUploadWarnings({
      type: data.type,
      faces: result.faces,
      qualityScore: result.qualityScore,
      localSharpness,
    });

    logger.info('User asset uploaded', {
      assetId: asset.id,
      type: data.type,
      userId: data.userId,
      warningCount: warnings.length,
    });
    return { asset, warnings };
  }

  private async fetchFaceUrlBuffer(url: string): Promise<Buffer> {
    let rawBuffer: Buffer;
    try {
      rawBuffer = await this.fetchUrlBuffer(url);
    } catch (err) {
      if (
        err instanceof SafeUrlError &&
        /exceeds maximum allowed size/i.test(err.message)
      ) {
        throw new UnsupportedImageFormatError(
          'File size must be less than 10MB'
        );
      }
      if (
        err instanceof SafeUrlError ||
        err instanceof UnsupportedImageFormatError
      ) {
        throw err;
      }
      logger.warn('Failed to fetch face image from URL', {
        error: err instanceof Error ? err.message : String(err),
      });
      throw new Error('Failed to fetch face image from URL');
    }

    if (rawBuffer.length > MAX_URL_FACE_FETCH_BYTES) {
      throw new UnsupportedImageFormatError('File size must be less than 10MB');
    }
    return rawBuffer;
  }

  async uploadAssetFromUrlWithWarnings(data: UploadUserAssetFromUrlInput) {
    if (data.type === 'face') {
      const rawBuffer = await this.fetchFaceUrlBuffer(data.url);
      return this.uploadAssetWithWarnings({
        userId: data.userId,
        type: 'face',
        buffer: rawBuffer,
        name: data.name,
      });
    }

    const cloudinary = this.getCloudinary();

    const uploadOptions: StorageUploadOptions = {
      folder: `user-assets/${data.userId}/${data.type}s`,
      tags: [data.type, data.userId],
    };
    const result = await cloudinary.uploadFromUrl(data.url, uploadOptions);

    const asset = await this.persistUploadedAsset(data, result);

    logger.info('User asset uploaded from URL', {
      assetId: asset.id,
      type: data.type,
      userId: data.userId,
    });
    return { asset, warnings: [] as string[] };
  }

  async uploadAssetFromUrl(data: UploadUserAssetFromUrlInput) {
    const { asset } = await this.uploadAssetFromUrlWithWarnings(data);
    return asset;
  }

  async getAssetsByUser(userId: string, type?: string) {
    const where: Record<string, unknown> = { userId };
    if (type) {
      where.type = type;
    }

    return this.prisma.userAsset.findMany({
      where,
      orderBy: [{ sortOrder: 'asc' }, { createdAt: 'desc' }],
    });
  }

  async reorderAssets(userId: string, assetIds: string[]) {
    const parsed = ReorderUserAssetsSchema.safeParse({ assetIds });
    if (!parsed.success) {
      throw new UserAssetValidationError(
        parsed.error.issues[0]?.message ?? 'Invalid assetIds'
      );
    }

    const normalizedIds = parsed.data.assetIds;

    return this.prisma.$transaction(async tx => {
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${'user_assets:' + userId}))`;

      const found = await tx.userAsset.findMany({
        where: { userId, id: { in: normalizedIds } },
        select: { id: true },
      });

      if (found.length !== normalizedIds.length) {
        throw new UserAssetConflictError(
          'One or more assets no longer exist or do not belong to your account.',
          'ASSET_LIST_STALE'
        );
      }

      for (let index = 0; index < normalizedIds.length; index += 1) {
        const assetId = normalizedIds[index]!;
        await tx.userAsset.updateMany({
          where: { id: assetId, userId },
          data: { sortOrder: index },
        });
      }

      return tx.userAsset.findMany({
        where: { userId, id: { in: normalizedIds } },
        orderBy: [{ sortOrder: 'asc' }, { createdAt: 'desc' }],
      });
    });
  }

  async getAssetById(id: string) {
    return this.prisma.userAsset.findUnique({ where: { id } });
  }

  async deleteAsset(id: string, userId: string) {
    const asset = await this.prisma.userAsset.findUnique({ where: { id } });

    if (!asset) {
      throw new Error('Asset not found');
    }

    if (asset.userId !== userId) {
      throw new Error('Forbidden');
    }

    // Delete from Cloudinary
    try {
      const cloudinary = this.getCloudinary();
      await cloudinary.delete(asset.publicId);
      logger.info('Cloudinary asset deleted', { publicId: asset.publicId });
    } catch (err) {
      logger.warn('Cloudinary delete failed (asset may already be removed)', {
        error: String(err),
      });
    }

    // Delete from DB
    await this.prisma.userAsset.delete({ where: { id } });

    logger.info('User asset deleted', { assetId: id, userId });
    return { success: true };
  }

  async recategorizeAsset(
    id: string,
    newType: 'face' | 'background' | 'logo' | 'other',
    userId: string
  ) {
    const asset = await this.prisma.userAsset.findUnique({ where: { id } });

    if (!asset) {
      throw new Error('Asset not found');
    }
    if (asset.userId !== userId) {
      throw new Error('Forbidden');
    }

    const updated = await this.prisma.userAsset.update({
      where: { id },
      data: { type: newType },
    });

    logger.info('User asset recategorized', { assetId: id, newType });
    return updated;
  }

  async getStorageUsage(
    userId: string
  ): Promise<{ totalBytes: number; count: number }> {
    const result = await this.prisma.userAsset.aggregate({
      where: { userId },
      _sum: { sizeBytes: true },
      _count: true,
    });

    return {
      totalBytes: result._sum.sizeBytes || 0,
      count: result._count,
    };
  }

  async getAssetCountByType(userId: string): Promise<Record<string, number>> {
    const assets = await this.prisma.userAsset.groupBy({
      by: ['type'],
      where: { userId },
      _count: true,
    });

    const counts: Record<string, number> = {};
    for (const a of assets) {
      counts[a.type] = a._count;
    }
    return counts;
  }
}

// Singleton
let instance: UserAssetService | null = null;

export function getUserAssetService(): UserAssetService {
  if (!instance) {
    instance = new UserAssetService();
  }
  return instance;
}
