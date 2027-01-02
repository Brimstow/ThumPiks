import type { FaceAvatarPhoto, Prisma } from '@prisma/client';
import { v4 as uuidv4 } from 'uuid';
import { logger } from '../../utils/logger';
import { safeFetchBuffer } from '../../utils/safe-fetch.util';
import {
  CLOUDINARY_ALLOWED_HOSTS,
  classifyUpstreamFetchError,
  classifyUpstreamUploadError,
  extractUpstreamHttpStatus,
  hasNonStandardRasterExtension,
  isTimeoutError,
  isUnsupportedFormatError,
  resolveCloudinaryCloudNameFromEnv,
  type ClassifyUpstreamFetchOptions,
} from '../../utils/cloudinary-fetch.util';
import {
  sanitizeRasterImageBuffer,
  type SanitizedRasterImage,
} from '../../utils/sharp-semaphore.util';
import {
  getCloudinaryProvider,
  type CloudinaryProvider,
} from '../storage/cloudinary.provider';
import type { StorageUploadResult } from '../storage/storage.types';
import {
  getFaceAvatarEntitlements,
  isPaidSubscriptionActive,
  type FaceAvatarEntitlements,
} from '../subscription/subscription.config';
import { getCurrentSubscription } from '../subscription/subscription.service';
import {
  AssetReferenceError,
  assertAllowedCloudinaryUrl,
  buildCloudinaryPngNormalizeUrl,
  buildFaceUploadWarnings,
} from '../user-asset';
import {
  buildAvatarSlugMap,
  findBestGalleryExpressionPhoto,
  findMatchingSavedPhotoForModifiers,
  getExpressionDirective,
  resolveAvatarModifierOverrides,
  type AvatarModifierToken,
} from './avatar-chain.pure';
import {
  assertPhotoCapNotReached,
  isPhotoActiveReference,
  isPhotoInReferencePool,
  recipeToPromptDirectives,
  sanitizeCustomLabel,
  selectBestAvatarPhotos,
} from './face-avatar.pure';
import {
  FaceAvatarRepository,
  type CreateFaceAvatarRecordData,
  type FaceAvatarWithPhotos,
  type OwnedSourceAssetRecord,
  type UpdateFaceAvatarPhotoRecordData,
  type UpdateFaceAvatarRecordData,
} from './face-avatar.repository';
import {
  PreserveTraitsSchema,
  type AttachAvatarPhotoInput,
  type CreateFaceAvatarInput,
  type UpdateAvatarPhotoInput,
  type UpdateFaceAvatarInput,
} from './schemas';
import {
  FaceAvatarConflictError,
  FaceAvatarError,
  FaceAvatarLimitError,
  FaceAvatarNotFoundError,
  FaceAvatarValidationError,
  MAX_AVATAR_IMAGE_DATA_CHARS,
  MAX_GALLERY_PHOTOS_PER_AVATAR,
  isValidFramingPreset,
  type AvatarAngle,
  type ExpressionTag,
  type FramingPreset,
  type PhotoSourceType,
  type PreserveTraits,
  type ResolvedAvatarForGeneration,
} from './types';

const BYTES_PER_KIB = 1024;
const MAX_REMOTE_AVATAR_FETCH_MIB = 10;
const MAX_REMOTE_AVATAR_FETCH_BYTES =
  MAX_REMOTE_AVATAR_FETCH_MIB * BYTES_PER_KIB * BYTES_PER_KIB;
const MAX_DIRECT_AVATAR_UPLOAD_MIB = 7;
const MAX_DIRECT_AVATAR_UPLOAD_BYTES =
  MAX_DIRECT_AVATAR_UPLOAD_MIB * BYTES_PER_KIB * BYTES_PER_KIB;
const DIRECT_UPLOAD_TOO_LARGE_MESSAGE = `Image must be ${MAX_DIRECT_AVATAR_UPLOAD_MIB} MB or smaller.`;
const ASSET_FETCH_TIMEOUT_MS = 15_000;
const BASE64_GROUP_CHARS = 4;
const BASE64_GROUP_BYTES = 3;
const DOUBLE_PADDING_CHARS = 2;
const MAX_BASE64_CHARS =
  Math.ceil(MAX_DIRECT_AVATAR_UPLOAD_BYTES / BASE64_GROUP_BYTES) *
  BASE64_GROUP_CHARS;
const MAX_DATA_URI_HEADER_SEARCH_LEN = 128;
const DEFAULT_MAX_GENERATION_PHOTOS = 3;
const DEFAULT_MAX_DELETE_ATTEMPTS = 3;
const DELETE_RETRY_BASE_MS = 250;
const DELETE_RETRY_BACKOFF_FACTOR = 3;
const HTTP_BAD_REQUEST = 400;
const HTTP_UNAUTHORIZED = 401;
const HTTP_FORBIDDEN = 403;
const HTTP_LOCKED = 423;
const HTTP_TOO_MANY_REQUESTS = 429;
const HTTP_CLIENT_CLOSED_REQUEST = 499;
const HTTP_SERVER_ERROR_MIN = 500;

const PERMANENT_DELETE_HTTP_STATUSES: ReadonlySet<number> = new Set([
  HTTP_BAD_REQUEST,
  HTTP_UNAUTHORIZED,
  HTTP_FORBIDDEN,
]);

const TRANSIENT_DELETE_HTTP_STATUSES: ReadonlySet<number> = new Set([
  HTTP_LOCKED,
  HTTP_TOO_MANY_REQUESTS,
  HTTP_CLIENT_CLOSED_REQUEST,
]);

const TRANSIENT_DELETE_NETWORK_CODES: ReadonlySet<string> = new Set([
  'ECONNRESET',
  'ETIMEDOUT',
  'EAI_AGAIN',
  'ENOTFOUND',
  'ECONNREFUSED',
  'EPIPE',
]);

const TRANSIENT_DELETE_MESSAGE_RE =
  /\b(ECONNRESET|ETIMEDOUT|EAI_AGAIN|ENOTFOUND|ECONNREFUSED|EPIPE|423|429|499|5\d{2})\b/;

const DATA_URI_PREFIX = 'data:';
const BASE64_MARKER = ';base64,';
const BASE64_BODY_RE = /^[A-Za-z0-9+/]+={0,2}$/;
const ALLOWED_UPLOAD_FORMATS = ['jpg', 'png', 'webp'] as const;

const AVATAR_FETCH_ERROR_OPTIONS: ClassifyUpstreamFetchOptions = {
  oversize: {
    code: 'IMAGE_TOO_LARGE',
    message: 'Stored avatar photo exceeds the maximum allowed file size.',
  },
  notFound: {
    code: 'AVATAR_PHOTO_STORAGE_NOT_FOUND',
    message: 'One or more avatar photos could not be found in storage.',
  },
  badRequest: {
    code: 'INVALID_AVATAR_PHOTO',
    message: 'Unable to load stored avatar photo.',
  },
  timeout: {
    code: 'UPSTREAM_TIMEOUT',
    message:
      'Timed out loading an avatar photo from storage. Please try again.',
  },
  rateLimited: {
    code: 'UPSTREAM_RATE_LIMITED',
    message:
      'Avatar photo storage is temporarily rate limited. Please try again shortly.',
  },
  storageUnavailable: {
    code: 'UPSTREAM_STORAGE_ERROR',
    message:
      'Avatar photo storage is temporarily unavailable. Please try again.',
  },
};

export type FaceAvatarCloudinaryLike = Pick<
  CloudinaryProvider,
  'uploadFromBuffer' | 'delete'
>;

export interface FaceAvatarServiceDeps {
  repository?: FaceAvatarRepository | undefined;
  cloudinary?: FaceAvatarCloudinaryLike | undefined;
  fetchBuffer?: ((url: string) => Promise<Buffer>) | undefined;
  getEntitlements?:
    | ((userId: string) => Promise<FaceAvatarEntitlements>)
    | undefined;
  expectedCloudName?: string | null | undefined;
  sleep?: ((ms: number) => Promise<void>) | undefined;
  maxDeleteAttempts?: number | undefined;
}

export interface AttachAvatarPhotoResult {
  photo: FaceAvatarPhoto;
  warnings: string[];
}

export interface DeleteAvatarPhotoResult {
  deleted: true;
  promotedPrimaryPhotoId: string | null;
}

export interface PhotoAttachmentPreflight {
  avatar: FaceAvatarWithPhotos;
  entitlements: FaceAvatarEntitlements;
}

export interface AttachSanitizedBufferInput {
  userId: string;
  avatarId: string;
  sanitized: SanitizedRasterImage;
  sourceType: PhotoSourceType;
  sourceAssetRefId?: string | null | undefined;
  angle?: AvatarAngle | undefined;
  expression?: ExpressionTag | undefined;
  isPrimary?: boolean | undefined;
  entitlements?: FaceAvatarEntitlements | undefined;
}

function defaultFetchBuffer(url: string): Promise<Buffer> {
  return safeFetchBuffer(url, {
    maxBytes: MAX_REMOTE_AVATAR_FETCH_BYTES,
    timeoutMs: ASSET_FETCH_TIMEOUT_MS,
    maxRedirects: 0,
    allowHttp: false,
    allowedHosts: CLOUDINARY_ALLOWED_HOSTS,
  });
}

async function defaultGetEntitlements(
  userId: string
): Promise<FaceAvatarEntitlements> {
  const sub = await getCurrentSubscription(userId);
  const isPaidActive = sub ? isPaidSubscriptionActive(sub) : false;
  return getFaceAvatarEntitlements(sub?.planType, isPaidActive);
}

function extractBase64Body(rawDataUri: string): string {
  if (rawDataUri.length > MAX_AVATAR_IMAGE_DATA_CHARS) {
    throw new FaceAvatarValidationError(
      DIRECT_UPLOAD_TOO_LARGE_MESSAGE,
      'IMAGE_TOO_LARGE'
    );
  }

  const trimmed = rawDataUri.trim();
  const headerSlice = trimmed.slice(0, MAX_DATA_URI_HEADER_SEARCH_LEN);
  const markerIdx = headerSlice.indexOf(BASE64_MARKER);
  if (
    !headerSlice.startsWith(DATA_URI_PREFIX) ||
    markerIdx <= DATA_URI_PREFIX.length
  ) {
    throw new FaceAvatarValidationError(
      'Invalid image data URI. Expected base64-encoded image data.',
      'INVALID_IMAGE_DATA_URI'
    );
  }

  const mimePart = headerSlice.slice(DATA_URI_PREFIX.length, markerIdx);
  if (mimePart.includes(';') || mimePart.trim().length === 0) {
    throw new FaceAvatarValidationError(
      'Invalid image data URI. Expected base64-encoded image data.',
      'INVALID_IMAGE_DATA_URI'
    );
  }

  return trimmed.slice(markerIdx + BASE64_MARKER.length);
}

function computeBase64Padding(cleaned: string): number {
  if (cleaned.endsWith('==')) {
    return DOUBLE_PADDING_CHARS;
  }
  return cleaned.endsWith('=') ? 1 : 0;
}

export function decodeBase64DataUri(rawDataUri: string): Buffer {
  const payloadPart = extractBase64Body(rawDataUri);
  const cleaned = payloadPart.replace(/\s+/g, '');
  if (cleaned.length > MAX_BASE64_CHARS) {
    throw new FaceAvatarValidationError(
      DIRECT_UPLOAD_TOO_LARGE_MESSAGE,
      'IMAGE_TOO_LARGE'
    );
  }

  if (
    cleaned.length === 0 ||
    cleaned.length % BASE64_GROUP_CHARS !== 0 ||
    !BASE64_BODY_RE.test(cleaned)
  ) {
    throw new FaceAvatarValidationError(
      'Invalid base64 image payload.',
      'INVALID_IMAGE_DATA_URI'
    );
  }

  const decodedBytes =
    (cleaned.length / BASE64_GROUP_CHARS) * BASE64_GROUP_BYTES -
    computeBase64Padding(cleaned);
  if (decodedBytes <= 0 || decodedBytes > MAX_DIRECT_AVATAR_UPLOAD_BYTES) {
    throw new FaceAvatarValidationError(
      DIRECT_UPLOAD_TOO_LARGE_MESSAGE,
      'IMAGE_TOO_LARGE'
    );
  }

  return Buffer.from(cleaned, 'base64');
}

function toFaceAvatarFetchError(err: unknown): FaceAvatarError {
  if (err instanceof FaceAvatarError) {
    return err;
  }
  const classified = classifyUpstreamFetchError(
    err,
    AVATAR_FETCH_ERROR_OPTIONS
  );
  return new FaceAvatarError(
    classified.message,
    classified.statusCode,
    classified.code
  );
}

function toFaceAvatarUploadError(err: unknown): FaceAvatarError {
  if (err instanceof FaceAvatarError) {
    return err;
  }
  const classified = classifyUpstreamUploadError(err);
  return new FaceAvatarError(
    classified.message,
    classified.statusCode,
    classified.code
  );
}

function collectAvatarPublicIds(photos: readonly FaceAvatarPhoto[]): string[] {
  const publicIds = new Set<string>();
  for (const photo of photos) {
    const rawId = photo.rawPublicId.trim();
    if (rawId.length > 0) {
      publicIds.add(rawId);
    }
    const bakedId = photo.bakedPublicId?.trim();
    if (bakedId && bakedId.length > 0) {
      publicIds.add(bakedId);
    }
  }
  return Array.from(publicIds);
}

function computeNextSortOrder(photos: readonly FaceAvatarPhoto[]): number {
  if (photos.length === 0) {
    return 0;
  }
  let maxOrder = 0;
  for (const photo of photos) {
    if (photo.sortOrder > maxOrder) {
      maxOrder = photo.sortOrder;
    }
  }
  return maxOrder + 1;
}

function buildUpdateAvatarRecordData(
  input: UpdateFaceAvatarInput
): UpdateFaceAvatarRecordData {
  return {
    ...(input.name !== undefined ? { name: input.name } : {}),
    ...(input.isDefault !== undefined ? { isDefault: input.isDefault } : {}),
    ...(input.framingPreset !== undefined
      ? { framingPreset: input.framingPreset }
      : {}),
    ...(input.preserveTraitsJson !== undefined
      ? {
          preserveTraitsJson:
            input.preserveTraitsJson as unknown as Prisma.InputJsonValue,
        }
      : {}),
    ...(input.bakedRecipeJson !== undefined
      ? {
          bakedRecipeJson:
            input.bakedRecipeJson as unknown as Prisma.InputJsonValue,
        }
      : {}),
    ...(input.postGenRecipeJson !== undefined
      ? {
          postGenRecipeJson:
            input.postGenRecipeJson as unknown as Prisma.InputJsonValue,
        }
      : {}),
  };
}

function buildUpdatePhotoRecordData(
  input: UpdateAvatarPhotoInput
): UpdateFaceAvatarPhotoRecordData {
  const customLabel =
    input.customLabel === undefined
      ? undefined
      : input.customLabel === null
        ? null
        : sanitizeCustomLabel(input.customLabel) || null;
  return {
    ...(input.angle !== undefined ? { angle: input.angle } : {}),
    ...(input.expression !== undefined ? { expression: input.expression } : {}),
    ...(input.isPrimary !== undefined ? { isPrimary: input.isPrimary } : {}),
    ...(input.sortOrder !== undefined ? { sortOrder: input.sortOrder } : {}),
    ...(input.pool !== undefined ? { pool: input.pool } : {}),
    ...(input.isActiveReference !== undefined
      ? { isActiveReference: input.isActiveReference }
      : {}),
    ...(customLabel !== undefined ? { customLabel } : {}),
  };
}

function defaultSleep(ms: number): Promise<void> {
  return new Promise(resolve => {
    setTimeout(resolve, ms);
  });
}

function unwrapCloudinaryError(err: unknown): unknown {
  if (typeof err === 'object' && err !== null && 'error' in err) {
    const nested = (err as { error?: unknown }).error;
    if (nested !== undefined) {
      return nested;
    }
  }
  return err;
}

function extractErrorMessage(value: unknown): string {
  if (value instanceof Error) {
    return value.message;
  }
  if (typeof value === 'object' && value !== null && 'message' in value) {
    const msg = (value as { message?: unknown }).message;
    if (typeof msg === 'string') {
      return msg;
    }
  }
  return typeof value === 'string' ? value : '';
}

function extractErrorCode(value: unknown): string | null {
  if (typeof value !== 'object' || value === null) {
    return null;
  }
  const shape = value as { code?: unknown; cause?: unknown };
  if (typeof shape.code === 'string' && shape.code.length > 0) {
    return shape.code;
  }
  if (shape.cause !== undefined && shape.cause !== value) {
    return extractErrorCode(shape.cause);
  }
  return null;
}

interface DeleteFailureClassification {
  retryable: boolean;
  reason: string;
}

function classifyDeleteHttpStatus(status: number): DeleteFailureClassification {
  if (PERMANENT_DELETE_HTTP_STATUSES.has(status)) {
    return { retryable: false, reason: `http_${status}` };
  }
  const retryable =
    TRANSIENT_DELETE_HTTP_STATUSES.has(status) ||
    status >= HTTP_SERVER_ERROR_MIN;
  return { retryable, reason: `http_${status}` };
}

function classifyTransientDeleteCause(
  inner: unknown,
  err: unknown,
  message: string
): DeleteFailureClassification | null {
  const code = extractErrorCode(inner) ?? extractErrorCode(err);
  if (code !== null && TRANSIENT_DELETE_NETWORK_CODES.has(code)) {
    return { retryable: true, reason: code };
  }
  if (isTimeoutError(inner) || isTimeoutError(err)) {
    return { retryable: true, reason: 'timeout' };
  }
  const msgMatch = TRANSIENT_DELETE_MESSAGE_RE.exec(message);
  return msgMatch?.[1] ? { retryable: true, reason: msgMatch[1] } : null;
}

function classifyDeleteThrownError(err: unknown): DeleteFailureClassification {
  const inner = unwrapCloudinaryError(err);
  const message = extractErrorMessage(inner) || extractErrorMessage(err);
  if (/cloudinary not configured/i.test(message)) {
    return { retryable: false, reason: 'cloudinary_not_configured' };
  }

  const status =
    extractUpstreamHttpStatus(inner) ?? extractUpstreamHttpStatus(err);
  if (status !== null) {
    return classifyDeleteHttpStatus(status);
  }

  const transient = classifyTransientDeleteCause(inner, err, message);
  if (transient !== null) {
    return transient;
  }

  return {
    retryable: false,
    reason: inner instanceof Error ? inner.name : 'unexpected_error',
  };
}

function parsePreserveTraits(raw: unknown): PreserveTraits {
  const parsed = PreserveTraitsSchema.safeParse(raw);
  return parsed.success ? parsed.data : {};
}

export class FaceAvatarService {
  private repository: FaceAvatarRepository | undefined;
  private readonly cloudinary: FaceAvatarCloudinaryLike | undefined;
  private readonly fetchBuffer: (url: string) => Promise<Buffer>;
  private readonly getEntitlements: (
    userId: string
  ) => Promise<FaceAvatarEntitlements>;
  private readonly expectedCloudName: string | null;
  private readonly sleep: (ms: number) => Promise<void>;
  private readonly maxDeleteAttempts: number;

  constructor(deps: FaceAvatarServiceDeps = {}) {
    this.repository = deps.repository;
    this.cloudinary = deps.cloudinary;
    this.fetchBuffer = deps.fetchBuffer ?? defaultFetchBuffer;
    this.getEntitlements = deps.getEntitlements ?? defaultGetEntitlements;
    this.expectedCloudName =
      deps.expectedCloudName !== undefined
        ? deps.expectedCloudName
        : resolveCloudinaryCloudNameFromEnv();
    this.sleep = deps.sleep ?? defaultSleep;
    this.maxDeleteAttempts = Math.max(
      1,
      Math.floor(deps.maxDeleteAttempts ?? DEFAULT_MAX_DELETE_ATTEMPTS)
    );
  }

  private getRepository(): FaceAvatarRepository {
    this.repository ??= new FaceAvatarRepository();
    return this.repository;
  }

  private getCloudinary(): FaceAvatarCloudinaryLike {
    return this.cloudinary ?? getCloudinaryProvider();
  }

  private validateCloudinarySourceUrl(rawUrl: string): string {
    try {
      return assertAllowedCloudinaryUrl(rawUrl, this.expectedCloudName);
    } catch (err) {
      if (err instanceof AssetReferenceError) {
        throw new FaceAvatarValidationError(
          'Invalid stored photo URL.',
          'INVALID_SOURCE_URL'
        );
      }
      throw err;
    }
  }

  private resolveValidatedNormalizeUrl(validatedUrl: string): string | null {
    const candidate = buildCloudinaryPngNormalizeUrl(validatedUrl);
    if (!candidate || candidate === validatedUrl) {
      return null;
    }
    return this.validateCloudinarySourceUrl(candidate);
  }

  private async sanitizeOrThrow(
    buffer: Buffer,
    context: Record<string, string>
  ): Promise<SanitizedRasterImage> {
    try {
      return await sanitizeRasterImageBuffer(buffer);
    } catch (err) {
      logger.warn('Face avatar image sanitization failed', {
        ...context,
        error: err instanceof Error ? err.message : String(err),
      });
      throw new FaceAvatarValidationError(
        'Invalid or unsupported image file. Please provide a valid JPG, PNG, or WebP image.',
        'INVALID_AVATAR_IMAGE'
      );
    }
  }

  private async fetchRemoteBufferOrThrow(
    url: string,
    context: Record<string, string>
  ): Promise<Buffer> {
    try {
      const buffer = await this.fetchBuffer(url);
      if (buffer.length > MAX_REMOTE_AVATAR_FETCH_BYTES) {
        throw new FaceAvatarValidationError(
          `Image file exceeds the ${MAX_REMOTE_AVATAR_FETCH_MIB} MiB limit.`,
          'IMAGE_TOO_LARGE'
        );
      }
      return buffer;
    } catch (err) {
      logger.warn('Failed to fetch face avatar source image', {
        ...context,
        error: err instanceof Error ? err.message : String(err),
      });
      throw toFaceAvatarFetchError(err);
    }
  }

  private async fetchAndSanitizeCloudinaryUrl(
    validatedUrl: string,
    context: Record<string, string>
  ): Promise<SanitizedRasterImage> {
    const normalizedUrl = this.resolveValidatedNormalizeUrl(validatedUrl);
    const shouldPreNormalize =
      hasNonStandardRasterExtension(validatedUrl) && normalizedUrl !== null;

    const firstUrl = shouldPreNormalize ? normalizedUrl : validatedUrl;
    const rawBuffer = await this.fetchRemoteBufferOrThrow(firstUrl, context);

    try {
      return await sanitizeRasterImageBuffer(rawBuffer);
    } catch (err) {
      if (
        !shouldPreNormalize &&
        normalizedUrl !== null &&
        isUnsupportedFormatError(err)
      ) {
        const retryBuffer = await this.fetchRemoteBufferOrThrow(
          normalizedUrl,
          context
        );
        return this.sanitizeOrThrow(retryBuffer, context);
      }
      logger.warn('Face avatar source image sanitization failed', {
        ...context,
        error: err instanceof Error ? err.message : String(err),
      });
      throw new FaceAvatarValidationError(
        'Invalid or unsupported image file. Please provide a valid JPG, PNG, or WebP image.',
        'INVALID_AVATAR_IMAGE'
      );
    }
  }

  private async attemptCloudinaryDelete(
    publicId: string,
    attempt: number,
    context: Record<string, string>
  ): Promise<
    { succeeded: true } | ({ succeeded: false } & DeleteFailureClassification)
  > {
    try {
      const result = await this.getCloudinary().delete(publicId, {
        invalidate: true,
      });
      if (result?.success === true) {
        return { succeeded: true };
      }
      logger.warn('Cloudinary destroy returned success=false', {
        ...context,
        publicId,
        attempt,
        maxAttempts: this.maxDeleteAttempts,
      });
      return {
        succeeded: false,
        retryable: true,
        reason: 'delete_returned_false',
      };
    } catch (err) {
      const classified = classifyDeleteThrownError(err);
      logger.warn('Cloudinary destroy threw an error', {
        ...context,
        publicId,
        attempt,
        maxAttempts: this.maxDeleteAttempts,
        retryable: classified.retryable,
        error: err instanceof Error ? err.message : String(err),
      });
      return { succeeded: false, ...classified };
    }
  }

  private async destroyCloudinaryAsset(
    publicId: string,
    context: Record<string, string>
  ): Promise<void> {
    let attempts = 0;
    let lastReason = 'unknown';

    for (let attempt = 1; attempt <= this.maxDeleteAttempts; attempt += 1) {
      attempts = attempt;
      const outcome = await this.attemptCloudinaryDelete(
        publicId,
        attempt,
        context
      );
      if (outcome.succeeded) {
        return;
      }
      lastReason = outcome.reason;
      if (!outcome.retryable || attempt >= this.maxDeleteAttempts) {
        break;
      }
      const delayMs =
        DELETE_RETRY_BASE_MS * DELETE_RETRY_BACKOFF_FACTOR ** (attempt - 1);
      await this.sleep(delayMs);
    }

    logger.error(
      'Failed to destroy Cloudinary asset after retries; manual orphan cleanup required',
      undefined,
      {
        ...context,
        event: 'cloudinary_orphan_cleanup_failed',
        publicId,
        attempts,
        failureReason: lastReason,
      }
    );
  }

  private async lookupOwnedSourceAsset(
    userId: string,
    sourceType: 'user_asset' | 'brand_photo',
    sourceAssetId: string
  ): Promise<OwnedSourceAssetRecord> {
    const repo = this.getRepository();
    const record =
      sourceType === 'user_asset'
        ? await repo.findOwnedUserAsset(sourceAssetId, userId)
        : await repo.findOwnedBrandPhoto(sourceAssetId, userId);

    if (!record) {
      throw new FaceAvatarNotFoundError('Source photo not found');
    }
    return record;
  }

  async listAvatars(userId: string): Promise<FaceAvatarWithPhotos[]> {
    return this.getRepository().listByUser(userId);
  }

  async getAvatarById(
    userId: string,
    avatarId: string
  ): Promise<FaceAvatarWithPhotos> {
    const avatar = await this.getRepository().findByIdForUser(avatarId, userId);
    if (!avatar) {
      throw new FaceAvatarNotFoundError();
    }
    return avatar;
  }

  async createAvatar(
    userId: string,
    input: CreateFaceAvatarInput
  ): Promise<FaceAvatarWithPhotos> {
    const entitlements = await this.getEntitlements(userId);
    const repo = this.getRepository();

    return repo.withUserLock(userId, async tx => {
      const existingCount = await repo.countByUser(userId, tx);
      if (
        entitlements.maxFaceAvatars !== -1 &&
        existingCount >= entitlements.maxFaceAvatars
      ) {
        throw new FaceAvatarLimitError(
          `Your ${entitlements.tier} plan allows up to ${entitlements.maxFaceAvatars} face avatar(s). Upgrade to create more.`,
          'AVATAR_LIMIT_REACHED'
        );
      }

      const isDefault = existingCount === 0 || input.isDefault === true;
      if (isDefault && existingCount > 0) {
        await repo.clearDefaultForUser(userId, undefined, tx);
      }

      const createData: CreateFaceAvatarRecordData = {
        userId,
        name: input.name,
        isDefault,
        ...(input.framingPreset !== undefined
          ? { framingPreset: input.framingPreset }
          : {}),
        ...(input.preserveTraitsJson !== undefined
          ? {
              preserveTraitsJson:
                input.preserveTraitsJson as unknown as Prisma.InputJsonValue,
            }
          : {}),
      };

      return repo.createAvatar(createData, tx);
    });
  }

  async updateAvatar(
    userId: string,
    avatarId: string,
    input: UpdateFaceAvatarInput
  ): Promise<FaceAvatarWithPhotos> {
    const repo = this.getRepository();

    return repo.withUserLock(userId, async tx => {
      const existing = await repo.findByIdForUser(avatarId, userId, tx);
      if (!existing) {
        throw new FaceAvatarNotFoundError();
      }

      if (input.isDefault === true) {
        await repo.clearDefaultForUser(userId, avatarId, tx);
      }

      const updated = await repo.updateAvatarForUser(
        avatarId,
        userId,
        buildUpdateAvatarRecordData(input),
        tx
      );
      if (!updated) {
        throw new FaceAvatarNotFoundError();
      }
      return updated;
    });
  }

  async deleteAvatar(userId: string, avatarId: string): Promise<void> {
    const repo = this.getRepository();
    const publicIds = await repo.withUserLock(userId, async tx => {
      const avatar = await repo.findByIdForUser(avatarId, userId, tx);
      if (!avatar) {
        throw new FaceAvatarNotFoundError();
      }
      const ids = collectAvatarPublicIds(avatar.photos);
      const deleted = await repo.deleteAvatarForUser(avatarId, userId, tx);
      if (!deleted) {
        throw new FaceAvatarNotFoundError();
      }
      return ids;
    });

    for (const publicId of publicIds) {
      await this.destroyCloudinaryAsset(publicId, {
        avatarId,
        userId,
        reason: 'delete_avatar',
      });
    }
  }

  async preflightPhotoAttachment(
    userId: string,
    avatarId: string
  ): Promise<PhotoAttachmentPreflight> {
    const entitlements = await this.getEntitlements(userId);
    const avatar = await this.getAvatarById(userId, avatarId);
    const refCount = avatar.photos.filter(p =>
      isPhotoInReferencePool(p)
    ).length;
    assertPhotoCapNotReached(refCount, entitlements);
    return { avatar, entitlements };
  }

  async attachPhoto(
    userId: string,
    avatarId: string,
    input: AttachAvatarPhotoInput
  ): Promise<AttachAvatarPhotoResult> {
    const { avatar, entitlements } = await this.preflightPhotoAttachment(
      userId,
      avatarId
    );

    let sanitized: SanitizedRasterImage;
    let sourceAssetRefId: string | null = null;

    if (
      input.sourceType === 'upload' ||
      input.sourceType === 'clipboard' ||
      input.sourceType === 'webcam'
    ) {
      const rawBuffer = decodeBase64DataUri(input.imageData);
      sanitized = await this.sanitizeOrThrow(rawBuffer, { userId, avatarId });
    } else {
      const source = await this.lookupOwnedSourceAsset(
        userId,
        input.sourceType,
        input.sourceAssetId
      );
      const validatedUrl = this.validateCloudinarySourceUrl(source.url);
      sanitized = await this.fetchAndSanitizeCloudinaryUrl(validatedUrl, {
        userId,
        avatarId,
        sourceAssetId: source.id,
      });
      sourceAssetRefId = source.id;
    }

    return this.uploadAndPersistSanitizedBuffer(avatar, entitlements, {
      userId,
      avatarId: avatar.id,
      sanitized,
      sourceType: input.sourceType,
      sourceAssetRefId,
      angle: input.angle,
      expression: input.expression,
      isPrimary: input.isPrimary,
      entitlements,
    });
  }

  private async persistUploadedPhotoLocked(
    ownedAvatarId: string,
    input: AttachSanitizedBufferInput,
    entitlements: FaceAvatarEntitlements,
    uploadResult: {
      secureUrl: string;
      publicId: string;
      qualityScore?: number | undefined;
    }
  ): Promise<FaceAvatarPhoto> {
    const repo = this.getRepository();
    return repo.withUserLock(input.userId, async tx => {
      const owned = await repo.findByIdForUser(ownedAvatarId, input.userId, tx);
      if (!owned) {
        throw new FaceAvatarNotFoundError();
      }

      const currentCount = await repo.countPhotosByAvatar(
        owned.id,
        tx,
        'reference'
      );
      assertPhotoCapNotReached(currentCount, entitlements);

      const isPrimary = currentCount === 0 || input.isPrimary === true;
      if (isPrimary && currentCount > 0) {
        await repo.clearPrimaryPhoto(owned.id, undefined, tx);
      }

      const refPhotos = owned.photos.filter(p => isPhotoInReferencePool(p));
      return repo.createPhoto(
        {
          avatarId: owned.id,
          sourceType: input.sourceType,
          sourceAssetRefId: input.sourceAssetRefId ?? null,
          rawUrl: uploadResult.secureUrl,
          rawPublicId: uploadResult.publicId,
          angle: input.angle ?? 'front',
          expression: input.expression ?? 'neutral',
          qualityScore: uploadResult.qualityScore ?? null,
          isPrimary,
          sortOrder: computeNextSortOrder(refPhotos),
          pool: 'reference',
          isActiveReference: true,
        },
        tx
      );
    });
  }

  private async uploadBufferOrThrow(
    userId: string,
    ownedAvatarId: string,
    buffer: Buffer
  ): Promise<StorageUploadResult> {
    try {
      return await this.getCloudinary().uploadFromBuffer(buffer, {
        folder: `face-avatars/${userId}/${ownedAvatarId}`,
        publicId: `raw-${uuidv4()}`,
        allowedFormats: [...ALLOWED_UPLOAD_FORMATS],
        faces: true,
        qualityAnalysis: true,
      });
    } catch (err) {
      logger.warn('Cloudinary upload failed for face avatar photo', {
        avatarId: ownedAvatarId,
        userId,
        error: err instanceof Error ? err.message : String(err),
      });
      throw toFaceAvatarUploadError(err);
    }
  }

  private async uploadAndPersistSanitizedBuffer(
    owned: FaceAvatarWithPhotos,
    entitlements: FaceAvatarEntitlements,
    input: AttachSanitizedBufferInput
  ): Promise<AttachAvatarPhotoResult> {
    const uploadResult = await this.uploadBufferOrThrow(
      input.userId,
      owned.id,
      input.sanitized.buffer
    );

    let photo: FaceAvatarPhoto;
    try {
      photo = await this.persistUploadedPhotoLocked(
        owned.id,
        input,
        entitlements,
        uploadResult
      );
    } catch (err) {
      await this.destroyCloudinaryAsset(uploadResult.publicId, {
        avatarId: owned.id,
        userId: input.userId,
        reason: 'orphan_rollback',
      });
      throw err;
    }

    const warnings = buildFaceUploadWarnings({
      type: 'face',
      faces: uploadResult.faces,
      qualityScore: uploadResult.qualityScore,
    });
    return { photo, warnings };
  }

  async attachSanitizedBuffer(
    input: AttachSanitizedBufferInput
  ): Promise<AttachAvatarPhotoResult> {
    const entitlements =
      input.entitlements ?? (await this.getEntitlements(input.userId));
    const owned = await this.getAvatarById(input.userId, input.avatarId);
    const refCount = owned.photos.filter(p => isPhotoInReferencePool(p)).length;
    assertPhotoCapNotReached(refCount, entitlements);

    return this.uploadAndPersistSanitizedBuffer(owned, entitlements, input);
  }

  async updatePhoto(
    userId: string,
    avatarId: string,
    photoId: string,
    input: UpdateAvatarPhotoInput
  ): Promise<FaceAvatarPhoto> {
    const repo = this.getRepository();
    const entitlements =
      input.pool === 'reference' ? await this.getEntitlements(userId) : null;

    return repo.withUserLock(userId, async tx => {
      const existing = await repo.findPhotoTripleBound(
        photoId,
        avatarId,
        userId,
        tx
      );
      if (!existing) {
        throw new FaceAvatarNotFoundError('Face avatar photo not found');
      }

      const currentPool = existing.pool === 'gallery' ? 'gallery' : 'reference';
      const targetPool = input.pool ?? currentPool;
      const updateData = buildUpdatePhotoRecordData(input);
      let shouldPromoteNextPrimary = false;

      if (targetPool === 'gallery') {
        if (input.isPrimary === true) {
          throw new FaceAvatarValidationError(
            'Move photo to Reference Pool before setting it as Primary.',
            'INVALID_PRIMARY_TARGET'
          );
        }
        if (currentPool === 'reference') {
          const currentGalleryCount = await repo.countPhotosByAvatar(
            avatarId,
            tx,
            'gallery'
          );
          if (currentGalleryCount >= MAX_GALLERY_PHOTOS_PER_AVATAR) {
            throw new FaceAvatarLimitError(
              `Expression gallery limit reached (${MAX_GALLERY_PHOTOS_PER_AVATAR} photos per avatar). Delete old takes to move more.`,
              'AVATAR_GALLERY_LIMIT_REACHED'
            );
          }
        }
        updateData.isPrimary = false;
        updateData.isActiveReference = false;
        if (existing.isPrimary && currentPool === 'reference') {
          shouldPromoteNextPrimary = true;
        }
      } else {
        // targetPool === 'reference'
        if (currentPool === 'gallery') {
          const currentRefCount = await repo.countPhotosByAvatar(
            avatarId,
            tx,
            'reference'
          );
          if (entitlements) {
            assertPhotoCapNotReached(currentRefCount, entitlements);
          }
          const refPhotos = await repo.listPhotosByAvatar(
            avatarId,
            tx,
            'reference'
          );
          updateData.isActiveReference = input.isActiveReference ?? true;
          if (input.sortOrder === undefined) {
            updateData.sortOrder = computeNextSortOrder(refPhotos);
          }
          if (currentRefCount === 0) {
            updateData.isPrimary = true;
            updateData.isActiveReference = true;
          }
        }

        const effectiveActive =
          updateData.isActiveReference ?? existing.isActiveReference;
        if (input.isPrimary === true) {
          await repo.clearPrimaryPhoto(avatarId, photoId, tx);
          updateData.isActiveReference = true;
          if (input.sortOrder === undefined) {
            const refPhotos = await repo.listPhotosByAvatar(
              avatarId,
              tx,
              'reference'
            );
            const remaining = refPhotos.filter(p => p.id !== photoId);
            for (let index = 0; index < remaining.length; index += 1) {
              await repo.updatePhoto(
                remaining[index]!.id,
                avatarId,
                { sortOrder: index + 1 },
                tx
              );
            }
            updateData.sortOrder = 0;
          }
        } else if (!effectiveActive && existing.isPrimary) {
          updateData.isPrimary = false;
          shouldPromoteNextPrimary = true;
        }
      }

      const updated = await repo.updatePhoto(photoId, avatarId, updateData, tx);
      if (!updated) {
        throw new FaceAvatarNotFoundError('Face avatar photo not found');
      }

      if (shouldPromoteNextPrimary) {
        await this.promoteNextPrimaryPhoto(repo, avatarId, tx);
      }

      return updated;
    });
  }

  async reorderAvatarPhotos(
    userId: string,
    avatarId: string,
    photoIds: string[]
  ): Promise<FaceAvatarPhoto[]> {
    if (photoIds.length === 0) {
      throw new FaceAvatarValidationError('At least one photo ID is required');
    }
    if (new Set(photoIds).size !== photoIds.length) {
      throw new FaceAvatarValidationError(
        'Duplicate photo IDs are not allowed'
      );
    }

    const repo = this.getRepository();

    return repo.withUserLock(userId, async tx => {
      const avatar = await repo.findByIdForUser(avatarId, userId, tx);
      if (!avatar) {
        throw new FaceAvatarNotFoundError();
      }

      const existingRefPhotos = await repo.listPhotosByAvatar(
        avatarId,
        tx,
        'reference'
      );
      const existingIds = new Set(existingRefPhotos.map(p => p.id));
      const isExactPermutation =
        photoIds.length === existingRefPhotos.length &&
        photoIds.every(id => existingIds.has(id));

      if (!isExactPermutation) {
        const allPhotos = await repo.listPhotosByAvatar(avatarId, tx);
        throw new FaceAvatarConflictError(
          'Avatar photo list has changed. Please refresh and try again.',
          'PHOTO_LIST_STALE',
          allPhotos
        );
      }

      return repo.reorderPhotos(avatarId, photoIds, tx);
    });
  }

  private async promoteNextPrimaryPhoto(
    repo: FaceAvatarRepository,
    avatarId: string,
    tx: Prisma.TransactionClient
  ): Promise<string | null> {
    const nextPrimary = await repo.findNextPrimaryPhoto(avatarId, tx);
    if (!nextPrimary) {
      return null;
    }
    await repo.updatePhoto(nextPrimary.id, avatarId, { isPrimary: true }, tx);
    return nextPrimary.id;
  }

  async bakePhoto(
    userId: string,
    avatarId: string,
    photoId: string,
    rawBuffer: Buffer
  ): Promise<FaceAvatarPhoto> {
    const repo = this.getRepository();
    const existing = await repo.findPhotoTripleBound(photoId, avatarId, userId);
    if (!existing) {
      throw new FaceAvatarNotFoundError('Face avatar photo not found');
    }

    const sanitized = await this.sanitizeOrThrow(rawBuffer, {
      userId,
      avatarId,
      photoId,
      operation: 'bake',
    });

    const uploadResult = await this.getCloudinary()
      .uploadFromBuffer(sanitized.buffer, {
        folder: `face-avatars/${userId}/${avatarId}`,
        publicId: `baked-${uuidv4()}`,
        allowedFormats: [...ALLOWED_UPLOAD_FORMATS],
      })
      .catch(err => {
        logger.warn('Cloudinary upload failed for baked face avatar photo', {
          avatarId,
          photoId,
          userId,
          error: err instanceof Error ? err.message : String(err),
        });
        throw toFaceAvatarUploadError(err);
      });

    let updatedPhoto: FaceAvatarPhoto;
    let previousBakedPublicId: string | null = null;

    try {
      const txResult = await repo.withUserLock(userId, async tx => {
        const locked = await repo.findPhotoTripleBound(
          photoId,
          avatarId,
          userId,
          tx
        );
        if (!locked) {
          throw new FaceAvatarNotFoundError('Face avatar photo not found');
        }
        const saved = await repo.updatePhotoBake(
          photoId,
          avatarId,
          {
            bakedUrl: uploadResult.secureUrl,
            bakedPublicId: uploadResult.publicId,
          },
          tx
        );
        if (!saved) {
          throw new FaceAvatarNotFoundError('Face avatar photo not found');
        }
        return {
          photo: saved,
          prevBakedId: locked.bakedPublicId?.trim() || null,
        };
      });
      updatedPhoto = txResult.photo;
      previousBakedPublicId = txResult.prevBakedId;
    } catch (err) {
      await this.destroyCloudinaryAsset(uploadResult.publicId, {
        avatarId,
        photoId,
        userId,
        reason: 'bake_orphan_rollback',
      });
      throw err;
    }

    if (
      previousBakedPublicId &&
      previousBakedPublicId !== uploadResult.publicId
    ) {
      await this.destroyCloudinaryAsset(previousBakedPublicId, {
        avatarId,
        photoId,
        userId,
        reason: 'replace_bake',
      });
    }

    return updatedPhoto;
  }

  async deletePhoto(
    userId: string,
    avatarId: string,
    photoId: string
  ): Promise<DeleteAvatarPhotoResult> {
    const repo = this.getRepository();
    const { publicIds, promotedPrimaryPhotoId } = await repo.withUserLock(
      userId,
      async tx => {
        const lockedPhoto = await repo.findPhotoTripleBound(
          photoId,
          avatarId,
          userId,
          tx
        );
        if (!lockedPhoto) {
          throw new FaceAvatarNotFoundError('Face avatar photo not found');
        }

        const ids = collectAvatarPublicIds([lockedPhoto]);
        const deleted = await repo.deletePhoto(photoId, avatarId, tx);
        if (!deleted) {
          throw new FaceAvatarNotFoundError('Face avatar photo not found');
        }

        const promotedId = lockedPhoto.isPrimary
          ? await this.promoteNextPrimaryPhoto(repo, avatarId, tx)
          : null;
        return { publicIds: ids, promotedPrimaryPhotoId: promotedId };
      }
    );

    for (const publicId of publicIds) {
      await this.destroyCloudinaryAsset(publicId, {
        avatarId,
        photoId,
        userId,
        reason: 'delete_photo',
      });
    }

    return { deleted: true, promotedPrimaryPhotoId };
  }

  private async fetchPhotosAsDataUris(
    userId: string,
    avatarId: string,
    entries: ReadonlyArray<{ photoId: string; url: string }>
  ): Promise<string[]> {
    const faceDataUris: string[] = [];
    for (const entry of entries) {
      const context = { userId, avatarId, photoId: entry.photoId };
      const rawBuffer = await this.fetchRemoteBufferOrThrow(entry.url, context);
      const sanitized = await this.sanitizeOrThrow(rawBuffer, context);
      faceDataUris.push(
        `data:${sanitized.mimeType};base64,${sanitized.buffer.toString('base64')}`
      );
    }
    return faceDataUris;
  }

  async resolveSinglePhotoDataUri(
    userId: string,
    avatarId: string,
    photoId: string
  ): Promise<string> {
    const repo = this.getRepository();
    const photo = await repo.findPhotoTripleBound(photoId, avatarId, userId);
    if (!photo) {
      throw new FaceAvatarNotFoundError('Face avatar photo not found');
    }
    const rawUrl = photo.bakedUrl?.trim() || photo.rawUrl.trim();
    const validatedUrl = this.validateCloudinarySourceUrl(rawUrl);
    const uris = await this.fetchPhotosAsDataUris(userId, avatarId, [
      { photoId: photo.id, url: validatedUrl },
    ]);
    const first = uris[0];
    if (!first) {
      throw new FaceAvatarValidationError(
        'Could not load source avatar photo.',
        'AVATAR_PHOTO_UNAVAILABLE'
      );
    }
    return first;
  }

  async findAvatarBySlugForUser(
    userId: string,
    slug: string
  ): Promise<FaceAvatarWithPhotos | null> {
    const normalizedSlug = slug.trim().toLowerCase();
    if (normalizedSlug.length === 0) return null;
    const avatars = await this.listAvatars(userId);
    const slugged = buildAvatarSlugMap(avatars);
    return slugged.find(a => a.slug === normalizedSlug) ?? null;
  }

  async resolveAvatarForGeneration(
    userId: string,
    avatarId: string,
    expression?: ExpressionTag,
    maxPhotos = DEFAULT_MAX_GENERATION_PHOTOS,
    options?: {
      photoId?: string | undefined;
      modifiers?: readonly AvatarModifierToken[] | undefined;
      startRefIndex?: number | undefined;
    }
  ): Promise<ResolvedAvatarForGeneration> {
    const avatar = await this.getAvatarById(userId, avatarId);
    if (avatar.photos.length === 0) {
      throw new FaceAvatarValidationError(
        'Selected face avatar has no photos. Add at least one photo first.',
        'AVATAR_EMPTY'
      );
    }

    const baseTraits = parsePreserveTraits(avatar.preserveTraitsJson);
    const modifiers = options?.modifiers ?? [];
    const overrides =
      modifiers.length > 0
        ? resolveAvatarModifierOverrides(baseTraits, modifiers)
        : null;
    const effectiveTraits = overrides ? overrides.effectiveTraits : baseTraits;
    const effectiveExpression = overrides?.expressionOverride ?? expression;
    const effectiveLimit = Math.max(
      1,
      Math.min(DEFAULT_MAX_GENERATION_PHOTOS, Math.floor(maxPhotos))
    );
    const startRefIndex =
      typeof options?.startRefIndex === 'number' &&
      Number.isInteger(options.startRefIndex) &&
      options.startRefIndex >= 1
        ? options.startRefIndex
        : 1;

    const resolveUrl = (photo: FaceAvatarPhoto): string =>
      photo.bakedUrl?.trim() || photo.rawUrl.trim();
    const hasActiveRefPhotos = avatar.photos.some(
      p => isPhotoActiveReference(p) && resolveUrl(p).length > 0
    );

    let pickedPhotos: Array<{ id: string; url: string }> = [];
    let matchedGalleryExpressionPhoto: FaceAvatarPhoto | null = null;
    let canFallbackToActivePoolOnGalleryError = false;

    if (options?.photoId) {
      const explicit = avatar.photos.find(p => p.id === options.photoId);
      if (!explicit) {
        throw new FaceAvatarNotFoundError('Selected avatar photo not found');
      }
      if (
        explicit.sourceType === 'photo_variant' ||
        overrides?.hasAppearanceOverride
      ) {
        // Anti-bleed: single-ref lock when using a variant or overriding appearance traits
        pickedPhotos = [{ id: explicit.id, url: resolveUrl(explicit) }];
      } else {
        pickedPhotos = [{ id: explicit.id, url: resolveUrl(explicit) }];
        if (effectiveLimit > 1) {
          const extras = selectBestAvatarPhotos(
            avatar.photos.filter(p => p.id !== explicit.id),
            effectiveExpression,
            effectiveLimit - 1
          );
          for (const extra of extras) {
            pickedPhotos.push({ id: extra.id, url: extra.url });
          }
        }
      }
    } else if (modifiers.length > 0) {
      const matched = findMatchingSavedPhotoForModifiers(
        avatar.photos,
        modifiers,
        effectiveExpression
      );
      if (matched?.matchKind === 'variant') {
        pickedPhotos = [
          { id: matched.photo.id, url: resolveUrl(matched.photo) },
        ];
      } else if (
        matched?.matchKind === 'expression' &&
        hasActiveRefPhotos &&
        effectiveLimit > 1
      ) {
        matchedGalleryExpressionPhoto = matched.photo;
        canFallbackToActivePoolOnGalleryError = true;
        pickedPhotos = [
          { id: matched.photo.id, url: resolveUrl(matched.photo) },
        ];
        if (!overrides?.hasAppearanceOverride) {
          const extras = selectBestAvatarPhotos(
            avatar.photos.filter(p => p.id !== matched.photo.id),
            undefined,
            effectiveLimit - 1
          );
          for (const extra of extras) {
            pickedPhotos.push({ id: extra.id, url: extra.url });
          }
        }
      } else if (matched?.matchKind === 'expression' && !hasActiveRefPhotos) {
        pickedPhotos = [];
      } else {
        const cap = overrides?.hasAppearanceOverride ? 1 : effectiveLimit;
        pickedPhotos = selectBestAvatarPhotos(
          avatar.photos,
          effectiveExpression,
          cap
        ).map(p => ({ id: p.id, url: p.url }));
      }
    } else {
      const hasActiveRefExpressionMatch =
        effectiveExpression !== undefined &&
        effectiveExpression !== 'neutral' &&
        avatar.photos.some(
          p =>
            isPhotoActiveReference(p) &&
            p.expression === effectiveExpression &&
            resolveUrl(p).length > 0
        );
      // Require effectiveLimit > 1 so a synthetic Expression Pack photo never displaces
      // the only available slot for a ground-truth active Reference Pool identity anchor.
      const galleryMatch =
        effectiveExpression !== undefined &&
        effectiveExpression !== 'neutral' &&
        hasActiveRefPhotos &&
        effectiveLimit > 1 &&
        !hasActiveRefExpressionMatch
          ? findBestGalleryExpressionPhoto(avatar.photos, effectiveExpression)
          : null;

      if (galleryMatch) {
        matchedGalleryExpressionPhoto = galleryMatch;
        canFallbackToActivePoolOnGalleryError = true;
        pickedPhotos = [{ id: galleryMatch.id, url: resolveUrl(galleryMatch) }];
        const extras = selectBestAvatarPhotos(
          avatar.photos.filter(p => p.id !== galleryMatch.id),
          undefined,
          effectiveLimit - 1
        );
        for (const extra of extras) {
          pickedPhotos.push({ id: extra.id, url: extra.url });
        }
      } else {
        pickedPhotos = selectBestAvatarPhotos(
          avatar.photos,
          effectiveExpression,
          effectiveLimit
        ).map(p => ({ id: p.id, url: p.url }));
      }
    }

    if (pickedPhotos.length === 0) {
      const hasAnyActive = avatar.photos.some(p => isPhotoActiveReference(p));
      throw new FaceAvatarValidationError(
        hasAnyActive
          ? 'Selected face avatar has no usable photos.'
          : 'Enable at least one active photo in your Avatar Reference Pool before generating.',
        'NO_ACTIVE_REFERENCE_PHOTOS'
      );
    }

    let faceDataUris: string[];
    let usedGalleryFallback = false;

    if (
      matchedGalleryExpressionPhoto &&
      canFallbackToActivePoolOnGalleryError
    ) {
      const firstPicked = pickedPhotos[0]!;
      const restPicked = pickedPhotos.slice(1);
      const rawUrlCandidate = matchedGalleryExpressionPhoto.rawUrl.trim();
      const bakedUrlCandidate = matchedGalleryExpressionPhoto.bakedUrl?.trim();
      let firstDataUri: string | null = null;

      try {
        const validatedFirstUrl = this.validateCloudinarySourceUrl(
          firstPicked.url
        );
        const fetchedFirst = await this.fetchPhotosAsDataUris(
          userId,
          avatarId,
          [{ photoId: firstPicked.id, url: validatedFirstUrl }]
        );
        firstDataUri = fetchedFirst[0] ?? null;
      } catch (err) {
        if (
          bakedUrlCandidate &&
          rawUrlCandidate &&
          rawUrlCandidate !== bakedUrlCandidate
        ) {
          try {
            const validatedRawUrl =
              this.validateCloudinarySourceUrl(rawUrlCandidate);
            const retriedRaw = await this.fetchPhotosAsDataUris(
              userId,
              avatarId,
              [
                {
                  photoId: matchedGalleryExpressionPhoto.id,
                  url: validatedRawUrl,
                },
              ]
            );
            firstDataUri = retriedRaw[0] ?? null;
          } catch (rawErr) {
            logger.warn(
              'Promoted gallery expression photo failed on baked and raw URL; falling back to active Reference Pool',
              {
                userId,
                avatarId,
                photoId: matchedGalleryExpressionPhoto.id,
                error:
                  rawErr instanceof Error ? rawErr.message : String(rawErr),
              }
            );
          }
        } else {
          logger.warn(
            'Promoted gallery expression photo failed to load; falling back to active Reference Pool',
            {
              userId,
              avatarId,
              photoId: matchedGalleryExpressionPhoto.id,
              error: err instanceof Error ? err.message : String(err),
            }
          );
        }
      }

      if (firstDataUri) {
        const validatedRest = restPicked.map(photo => ({
          photoId: photo.id,
          url: this.validateCloudinarySourceUrl(photo.url),
        }));
        const restDataUris =
          validatedRest.length > 0
            ? await this.fetchPhotosAsDataUris(userId, avatarId, validatedRest)
            : [];
        faceDataUris = [firstDataUri, ...restDataUris];
      } else {
        usedGalleryFallback = true;
        const fallbackCap = overrides?.hasAppearanceOverride
          ? 1
          : effectiveLimit;
        const fallbackPicked = selectBestAvatarPhotos(
          avatar.photos,
          effectiveExpression,
          fallbackCap
        );
        if (fallbackPicked.length === 0) {
          throw new FaceAvatarValidationError(
            'Selected face avatar has no usable photos.',
            'NO_ACTIVE_REFERENCE_PHOTOS'
          );
        }
        const validatedFallback = fallbackPicked.map(photo => ({
          photoId: photo.id,
          url: this.validateCloudinarySourceUrl(photo.url),
        }));
        faceDataUris = await this.fetchPhotosAsDataUris(
          userId,
          avatarId,
          validatedFallback
        );
      }
    } else {
      const validatedEntries = pickedPhotos.map(photo => ({
        photoId: photo.id,
        url: this.validateCloudinarySourceUrl(photo.url),
      }));
      faceDataUris = await this.fetchPhotosAsDataUris(
        userId,
        avatarId,
        validatedEntries
      );
    }

    const framingPreset: FramingPreset = isValidFramingPreset(
      avatar.framingPreset
    )
      ? avatar.framingPreset
      : '85mm_portrait';
    const standaloneExpressionDirective =
      effectiveExpression &&
      effectiveExpression !== 'neutral' &&
      !overrides?.expressionOverride
        ? getExpressionDirective(effectiveExpression)
        : null;
    const roleAssignmentDirective =
      matchedGalleryExpressionPhoto &&
      !usedGalleryFallback &&
      effectiveExpression &&
      faceDataUris.length > 1
        ? (() => {
            const anchorStart = startRefIndex + 1;
            const anchorEnd = startRefIndex + faceDataUris.length - 1;
            const anchorLabel =
              anchorStart === anchorEnd
                ? `Reference Image ${anchorStart}`
                : `Reference Images ${anchorStart}-${anchorEnd}`;
            return `Reference Image ${startRefIndex} shows the exact target ${effectiveExpression} facial expression to match; ${anchorLabel} anchor the subject's ground-truth facial identity, skin tone, and features.`;
          })()
        : null;
    // Place expression & role-assignment directives ahead of framing/traits so prompt budget truncation never strips them.
    const promptDirectives = [
      ...(roleAssignmentDirective ? [roleAssignmentDirective] : []),
      ...(standaloneExpressionDirective ? [standaloneExpressionDirective] : []),
      ...(overrides?.modifierDirectives ?? []),
      ...recipeToPromptDirectives(framingPreset, effectiveTraits),
    ];

    return { avatarId: avatar.id, faceDataUris, promptDirectives };
  }
}

let instance: FaceAvatarService | null = null;

export function getFaceAvatarService(): FaceAvatarService {
  instance ??= new FaceAvatarService();
  return instance;
}

export function setFaceAvatarServiceForTest(
  service: FaceAvatarService | null
): void {
  instance = service;
}
