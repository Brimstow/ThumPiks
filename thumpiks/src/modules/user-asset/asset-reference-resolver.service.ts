import { getPrisma } from '../../utils/prisma-factory';
import { safeFetchBuffer, SafeUrlError } from '../../utils/safe-fetch.util';
import { sanitizeRasterImageBuffer } from '../../utils/sharp-semaphore.util';
import { logger } from '../../utils/logger';

export const MAX_COMBINED_FACE_REFS = 3;

const HTTP_STATUS_MIN = 100;
const HTTP_BAD_REQUEST = 400;
const HTTP_NOT_FOUND = 404;
const HTTP_TOO_MANY_REQUESTS = 429;
const HTTP_SERVER_ERROR_MIN = 500;
const HTTP_BAD_GATEWAY = 502;
const HTTP_SERVICE_UNAVAILABLE = 503;
const HTTP_GATEWAY_TIMEOUT = 504;
const HTTP_STATUS_MAX = 599;
const MAX_ERROR_CAUSE_DEPTH = 2;
const MAX_ASSET_FETCH_BYTES = 10_485_760; // 10 MiB
const ASSET_FETCH_TIMEOUT_MS = 10_000;
const MIN_SAVED_OVERLAY_DIM = 16;
const MAX_DECODE_PASSES = 2;
const SCHEME_DELIMITER_LEN = 3;
const ASCII_PRINTABLE_MIN = 0x20;
const ASCII_DEL = 0x7f;
const ALLOWED_CLOUDINARY_HOST = 'res.cloudinary.com';
const CLOUDINARY_IMAGE_UPLOAD_PATH_RE = /^\/[^/]+\/image\/upload\//;
const CLOUDINARY_UPLOAD_SPLIT_RE = /^(\/[^/]+\/image\/upload\/)(.+)$/;
const CLOUDINARY_SIGNED_DELIVERY_RE = /^s--[^/]+--\//;
const CLOUDINARY_PNG_NORMALIZE_TRANSFORM = 'pg_1,f_png';
const STANDARD_RASTER_EXTENSIONS: ReadonlySet<string> = new Set([
  'jpg',
  'jpeg',
  'png',
  'webp',
]);
const TIMEOUT_ERROR_CODES: ReadonlySet<string> = new Set([
  'ETIMEDOUT',
  'ECONNABORTED',
  'UND_ERR_CONNECT_TIMEOUT',
  'UND_ERR_HEADERS_TIMEOUT',
  'UND_ERR_BODY_TIMEOUT',
]);
const CLOUDINARY_ALLOWED_HOSTS: ReadonlySet<string> = new Set([
  ALLOWED_CLOUDINARY_HOST,
]);

export class AssetReferenceError extends Error {
  readonly statusCode: number;
  readonly code: string;

  constructor(
    message: string,
    statusCode = HTTP_BAD_REQUEST,
    code = 'INVALID_ASSETS'
  ) {
    super(message);
    this.name = 'AssetReferenceError';
    this.statusCode = statusCode;
    this.code = code;
  }
}

export interface SavedAssetIdsInput {
  faceAssetIds?: string[] | undefined;
  brandPhotoIds?: string[] | undefined;
  logoAssetId?: string | undefined;
  screenshotAssetId?: string | undefined;
}

export interface ResolvedSavedRasterAsset {
  buffer: Buffer;
  dataUri: string;
  mimeType: 'image/png' | 'image/jpeg' | 'image/webp';
  width: number;
  height: number;
}

export interface ResolvedSavedAssets {
  faceDataUris: string[];
  logoDataUri?: string;
  screenshotDataUri?: string;
  logo?: ResolvedSavedRasterAsset;
  screenshot?: ResolvedSavedRasterAsset;
}

export interface ValidateSavedAssetIdsInput extends SavedAssetIdsInput {
  inlineFaceCount: number;
}

export interface ValidatedSavedAssetIdsSuccess {
  ok: true;
  faceAssetIds: string[];
  brandPhotoIds: string[];
  logoAssetId?: string;
  screenshotAssetId?: string;
}

export interface ValidatedSavedAssetIdsFailure {
  ok: false;
  code: 'INVALID_ASSETS';
  error: string;
}

export type ValidateSavedAssetIdsResult =
  | ValidatedSavedAssetIdsSuccess
  | ValidatedSavedAssetIdsFailure;

export interface AssetReferenceRecord {
  id: string;
  url: string;
}

export interface AssetReferencePrismaLike {
  userAsset: {
    findMany(args: {
      where: { id: { in: string[] }; userId: string };
      select: { id: true; url: true };
    }): Promise<AssetReferenceRecord[]>;
  };
  brandPhoto: {
    findMany(args: {
      where: { id: { in: string[] }; userId: string };
      select: { id: true; url: true };
    }): Promise<AssetReferenceRecord[]>;
  };
}

export interface AssetReferenceResolverDeps {
  prisma?: AssetReferencePrismaLike | undefined;
  fetchBuffer?: ((url: string) => Promise<Buffer>) | undefined;
  cloudinaryCloudName?: string | null | undefined;
}

function trimOptionalId(value: string | undefined): string | undefined {
  if (typeof value !== 'string') {
    return undefined;
  }
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

function dedupeTrimmedIds(ids: readonly string[] | undefined): string[] {
  if (!Array.isArray(ids) || ids.length === 0) {
    return [];
  }
  const seen = new Set<string>();
  const deduped: string[] = [];
  for (const raw of ids) {
    const trimmed = trimOptionalId(raw);
    if (trimmed && !seen.has(trimmed)) {
      seen.add(trimmed);
      deduped.push(trimmed);
    }
  }
  return deduped;
}

/**
 * Pure Functional Core helper: trim, deduplicate, and enforce the combined
 * face-reference cap across inline uploads, saved UserAssets, and BrandPhotos.
 */
export function validateSavedAssetIds(
  input: ValidateSavedAssetIdsInput
): ValidateSavedAssetIdsResult {
  const faceAssetIds = dedupeTrimmedIds(input.faceAssetIds);
  const brandPhotoIds = dedupeTrimmedIds(input.brandPhotoIds);
  const logoAssetId = trimOptionalId(input.logoAssetId);
  const screenshotAssetId = trimOptionalId(input.screenshotAssetId);

  const inlineCount =
    Number.isFinite(input.inlineFaceCount) && input.inlineFaceCount > 0
      ? Math.floor(input.inlineFaceCount)
      : 0;

  const combinedFaceRefs =
    inlineCount + faceAssetIds.length + brandPhotoIds.length;
  if (combinedFaceRefs > MAX_COMBINED_FACE_REFS) {
    return {
      ok: false,
      code: 'INVALID_ASSETS',
      error: `You can combine at most ${MAX_COMBINED_FACE_REFS} face reference photos per generation.`,
    };
  }

  return {
    ok: true,
    faceAssetIds,
    brandPhotoIds,
    ...(logoAssetId !== undefined ? { logoAssetId } : {}),
    ...(screenshotAssetId !== undefined ? { screenshotAssetId } : {}),
  };
}

function extractRawPathname(rawUrl: string): string {
  const schemeEnd = rawUrl.indexOf('://');
  const afterScheme =
    schemeEnd >= 0 ? rawUrl.slice(schemeEnd + SCHEME_DELIMITER_LEN) : rawUrl;
  const pathStartIndex = afterScheme.search(/[/\\]/);
  if (pathStartIndex < 0) {
    return '';
  }
  const pathAndTail = afterScheme.slice(pathStartIndex);
  const tailIndex = pathAndTail.search(/[?#]/);
  return tailIndex >= 0 ? pathAndTail.slice(0, tailIndex) : pathAndTail;
}

function decodeSegmentSafely(segment: string): string | null {
  let current = segment;
  for (let pass = 0; pass < MAX_DECODE_PASSES; pass += 1) {
    try {
      const decoded = decodeURIComponent(current);
      if (decoded === current) {
        return current;
      }
      current = decoded;
    } catch {
      return null;
    }
  }
  return current;
}

function hasUnsafeSegment(segment: string): boolean {
  if (segment === '..') {
    return true;
  }
  const decoded = decodeSegmentSafely(segment);
  if (decoded === null || decoded === '..') {
    return true;
  }
  return decoded.includes('/') || decoded.includes('\\');
}

function hasPathTraversal(pathValue: string): boolean {
  if (pathValue.includes('\\') || /%2e%2e/i.test(pathValue)) {
    return true;
  }
  return pathValue.split('/').some(hasUnsafeSegment);
}

function hasAsciiControlChar(value: string): boolean {
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code < ASCII_PRINTABLE_MIN || code === ASCII_DEL) {
      return true;
    }
  }
  return false;
}

function hasDisallowedRawUrlChars(value: string): boolean {
  return (
    value.includes('\\') || /%5c/i.test(value) || hasAsciiControlChar(value)
  );
}

function isAllowedCloudinaryOrigin(parsed: URL): boolean {
  return (
    parsed.protocol === 'https:' &&
    parsed.hostname.toLowerCase() === ALLOWED_CLOUDINARY_HOST &&
    !parsed.username &&
    !parsed.password &&
    !parsed.port
  );
}

function parseAllowedCloudinaryOrigin(rawUrl: string): {
  parsed: URL;
  trimmed: string;
} {
  if (typeof rawUrl !== 'string' || hasDisallowedRawUrlChars(rawUrl)) {
    throw new AssetReferenceError('Invalid saved asset URL');
  }

  const trimmed = rawUrl.trim();
  if (!trimmed) {
    throw new AssetReferenceError('Invalid saved asset URL');
  }

  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new AssetReferenceError('Invalid saved asset URL');
  }

  if (!isAllowedCloudinaryOrigin(parsed)) {
    throw new AssetReferenceError('Invalid saved asset URL');
  }

  return { parsed, trimmed };
}

/**
 * Pure Functional Core guard: enforce strict HTTPS Cloudinary origin, reject
 * credentials, non-standard ports, path traversal, and cross-cloud paths.
 */
export function assertAllowedCloudinaryUrl(
  rawUrl: string,
  expectedCloudName: string | null
): string {
  const { parsed, trimmed } = parseAllowedCloudinaryOrigin(rawUrl);

  const rawPathname = extractRawPathname(trimmed);
  if (hasPathTraversal(rawPathname) || hasPathTraversal(parsed.pathname)) {
    throw new AssetReferenceError('Invalid saved asset URL');
  }

  const normalizedCloudName = expectedCloudName?.trim() ?? '';
  if (normalizedCloudName.length > 0) {
    if (!parsed.pathname.startsWith(`/${normalizedCloudName}/image/upload/`)) {
      throw new AssetReferenceError('Invalid saved asset URL');
    }
  } else if (!CLOUDINARY_IMAGE_UPLOAD_PATH_RE.test(parsed.pathname)) {
    throw new AssetReferenceError('Invalid saved asset URL');
  }

  return parsed.toString();
}

function parseSafeCloudinaryUploadUrl(
  rawUrl: string
): { parsed: URL; prefix: string; rest: string } | null {
  if (typeof rawUrl !== 'string' || hasDisallowedRawUrlChars(rawUrl)) {
    return null;
  }

  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    return null;
  }

  if (!isAllowedCloudinaryOrigin(parsed)) {
    return null;
  }

  if (
    hasPathTraversal(extractRawPathname(rawUrl)) ||
    hasPathTraversal(parsed.pathname)
  ) {
    return null;
  }

  const match = CLOUDINARY_UPLOAD_SPLIT_RE.exec(parsed.pathname);
  if (!match) {
    return null;
  }

  const [, prefix, rest] = match;
  if (!prefix || !rest) {
    return null;
  }

  return { parsed, prefix, rest };
}

/**
 * Pure Functional Core helper: build a Cloudinary `pg_1,f_png/` delivery URL
 * for unsigned `/image/upload/` assets so legacy formats (GIF, AVIF, ICO) are
 * converted server-side to a first-frame PNG before local Sharp sanitization.
 * Returns `null` for signed URLs (`s--...--/`) to avoid breaking signatures,
 * and for non-Cloudinary, non-upload, or traversal/control-char URLs.
 */
export function buildCloudinaryPngNormalizeUrl(
  validatedUrl: string
): string | null {
  const parts = parseSafeCloudinaryUploadUrl(validatedUrl);
  if (!parts) {
    return null;
  }

  const { parsed, prefix, rest } = parts;
  if (CLOUDINARY_SIGNED_DELIVERY_RE.test(rest)) {
    return null;
  }

  if (rest.startsWith(`${CLOUDINARY_PNG_NORMALIZE_TRANSFORM}/`)) {
    return parsed.toString();
  }

  parsed.pathname = `${prefix}${CLOUDINARY_PNG_NORMALIZE_TRANSFORM}/${rest}`;
  return parsed.toString();
}

function hasNonStandardRasterExtension(validatedUrl: string): boolean {
  try {
    const { pathname } = new URL(validatedUrl);
    const lastSegment = pathname.split('/').pop() ?? '';
    const extMatch = /\.([a-z0-9]+)$/i.exec(lastSegment);
    if (!extMatch?.[1]) {
      return false;
    }
    return !STANDARD_RASTER_EXTENSIONS.has(extMatch[1].toLowerCase());
  } catch {
    return false;
  }
}

function isUnsupportedFormatError(err: unknown): boolean {
  if (!(err instanceof Error)) {
    return false;
  }
  return (
    err.name === 'UnsupportedImageFormatError' ||
    /^Unsupported image format\b/i.test(err.message)
  );
}

interface ErrorLikeShape {
  name?: unknown;
  message?: unknown;
  code?: unknown;
  status?: unknown;
  statusCode?: unknown;
  cause?: unknown;
}

const TIMEOUT_ERROR_NAMES: ReadonlySet<string> = new Set([
  'AbortError',
  'TimeoutError',
]);

function matchesTimeoutFields(shape: ErrorLikeShape): boolean {
  if (typeof shape.name === 'string' && TIMEOUT_ERROR_NAMES.has(shape.name)) {
    return true;
  }
  if (typeof shape.code === 'string' && TIMEOUT_ERROR_CODES.has(shape.code)) {
    return true;
  }
  return (
    typeof shape.message === 'string' &&
    /\b(?:timed?\s*out|timeout)\b/i.test(shape.message)
  );
}

function isTimeoutError(err: unknown, depth = 0): boolean {
  if (!err || typeof err !== 'object' || depth > MAX_ERROR_CAUSE_DEPTH) {
    return false;
  }
  const shape = err as ErrorLikeShape;
  if (matchesTimeoutFields(shape)) {
    return true;
  }
  return shape.cause !== undefined && isTimeoutError(shape.cause, depth + 1);
}

function isValidHttpStatus(value: unknown): value is number {
  return (
    typeof value === 'number' &&
    Number.isInteger(value) &&
    value >= HTTP_STATUS_MIN &&
    value <= HTTP_STATUS_MAX
  );
}

function extractUpstreamHttpStatus(err: unknown): number | null {
  if (!err || typeof err !== 'object' || err instanceof SafeUrlError) {
    return null;
  }
  const shape = err as ErrorLikeShape;
  if (isValidHttpStatus(shape.status)) {
    return shape.status;
  }
  if (isValidHttpStatus(shape.statusCode)) {
    return shape.statusCode;
  }
  if (typeof shape.message === 'string') {
    const match =
      /\b(?:failed to fetch url|http|status(?:\s+code)?)\s*[:(]?\s*([1-5]\d{2})\b/i.exec(
        shape.message
      );
    if (match?.[1]) {
      return Number(match[1]);
    }
  }
  return null;
}

function classifySafeUrlFetchError(err: SafeUrlError): AssetReferenceError {
  if (/exceeds maximum allowed size/i.test(err.message)) {
    return new AssetReferenceError(
      'One or more saved reference assets exceed the maximum allowed file size.',
      HTTP_BAD_REQUEST,
      'INVALID_ASSETS'
    );
  }
  if (/unable to resolve|unable to reach/i.test(err.message)) {
    return new AssetReferenceError(
      'Asset storage is temporarily unavailable. Please try again.',
      HTTP_BAD_GATEWAY,
      'UPSTREAM_STORAGE_ERROR'
    );
  }
  return new AssetReferenceError(
    'Unable to load one or more saved reference assets.',
    HTTP_BAD_REQUEST,
    'INVALID_ASSETS'
  );
}

function classifyUpstreamHttpStatus(
  upstreamStatus: number
): AssetReferenceError {
  if (upstreamStatus === HTTP_TOO_MANY_REQUESTS) {
    return new AssetReferenceError(
      'Asset storage is temporarily rate limited. Please try again shortly.',
      HTTP_SERVICE_UNAVAILABLE,
      'UPSTREAM_RATE_LIMITED'
    );
  }
  if (upstreamStatus === HTTP_NOT_FOUND) {
    return new AssetReferenceError(
      'One or more saved reference assets could not be found in storage.',
      HTTP_NOT_FOUND,
      'ASSET_NOT_FOUND'
    );
  }
  if (
    upstreamStatus >= HTTP_BAD_REQUEST &&
    upstreamStatus < HTTP_SERVER_ERROR_MIN
  ) {
    return new AssetReferenceError(
      'Unable to load one or more saved reference assets.',
      HTTP_BAD_REQUEST,
      'INVALID_ASSETS'
    );
  }
  return new AssetReferenceError(
    'Asset storage is temporarily unavailable. Please try again.',
    HTTP_BAD_GATEWAY,
    'UPSTREAM_STORAGE_ERROR'
  );
}

function classifyAssetFetchError(err: unknown): AssetReferenceError {
  if (err instanceof AssetReferenceError) {
    return err;
  }
  if (isTimeoutError(err)) {
    return new AssetReferenceError(
      'Timed out loading a saved reference asset. Please try again.',
      HTTP_GATEWAY_TIMEOUT,
      'UPSTREAM_TIMEOUT'
    );
  }
  if (err instanceof SafeUrlError) {
    return classifySafeUrlFetchError(err);
  }

  const message = err instanceof Error ? err.message : String(err);
  if (/exceeds maximum allowed size|payload too large/i.test(message)) {
    return new AssetReferenceError(
      'One or more saved reference assets exceed the maximum allowed file size.',
      HTTP_BAD_REQUEST,
      'INVALID_ASSETS'
    );
  }

  const upstreamStatus = extractUpstreamHttpStatus(err);
  if (upstreamStatus !== null) {
    return classifyUpstreamHttpStatus(upstreamStatus);
  }

  return new AssetReferenceError(
    'Asset storage is temporarily unavailable. Please try again.',
    HTTP_BAD_GATEWAY,
    'UPSTREAM_STORAGE_ERROR'
  );
}

function assertMinimumOverlayDimensions(
  asset: ResolvedSavedRasterAsset,
  role: 'logo' | 'screenshot'
): void {
  if (
    asset.width < MIN_SAVED_OVERLAY_DIM ||
    asset.height < MIN_SAVED_OVERLAY_DIM
  ) {
    throw new AssetReferenceError(
      `Saved ${role} image is too small (${asset.width}x${asset.height}). Minimum is ${MIN_SAVED_OVERLAY_DIM}x${MIN_SAVED_OVERLAY_DIM}.`,
      HTTP_BAD_REQUEST,
      'INVALID_ASSET_IMAGE'
    );
  }
}

function nonEmptyOrNull(value: string | undefined): string | null {
  const trimmed = value?.trim();
  return trimmed && trimmed.length > 0 ? trimmed : null;
}

function resolveCloudinaryCloudNameFromEnv(
  env: NodeJS.ProcessEnv = process.env
): string | null {
  const cloudinaryUrl = nonEmptyOrNull(env.CLOUDINARY_URL);
  if (cloudinaryUrl) {
    const match = /^cloudinary:\/\/[^:]+:[^@]+@([^/?#]+)/.exec(cloudinaryUrl);
    const fromUrl = nonEmptyOrNull(match?.[1]);
    if (fromUrl) {
      return fromUrl;
    }
  }
  return nonEmptyOrNull(env.CLOUDINARY_CLOUD_NAME);
}

function defaultFetchBuffer(url: string): Promise<Buffer> {
  return safeFetchBuffer(url, {
    maxBytes: MAX_ASSET_FETCH_BYTES,
    timeoutMs: ASSET_FETCH_TIMEOUT_MS,
    maxRedirects: 0,
    allowHttp: false,
    allowedHosts: CLOUDINARY_ALLOWED_HOSTS,
  });
}

function ensureOwnedIds(
  requestedIds: readonly string[],
  recordMap: ReadonlyMap<string, string>,
  notFoundMessage: string
): void {
  for (const id of requestedIds) {
    if (!recordMap.has(id)) {
      throw new AssetReferenceError(
        notFoundMessage,
        HTTP_NOT_FOUND,
        'ASSET_NOT_FOUND'
      );
    }
  }
}

interface NormalizedSavedAssetIds {
  faceAssetIds: string[];
  brandPhotoIds: string[];
  logoAssetId: string | undefined;
  screenshotAssetId: string | undefined;
  userAssetIds: string[];
}

function validateAndCollectSavedAssetIds(
  input: SavedAssetIdsInput
): NormalizedSavedAssetIds {
  const validated = validateSavedAssetIds({ ...input, inlineFaceCount: 0 });
  if (!validated.ok) {
    throw new AssetReferenceError(
      validated.error,
      HTTP_BAD_REQUEST,
      validated.code
    );
  }

  const userAssetIds = dedupeTrimmedIds([
    ...validated.faceAssetIds,
    ...(validated.logoAssetId !== undefined ? [validated.logoAssetId] : []),
    ...(validated.screenshotAssetId !== undefined
      ? [validated.screenshotAssetId]
      : []),
  ]);

  return {
    faceAssetIds: validated.faceAssetIds,
    brandPhotoIds: validated.brandPhotoIds,
    logoAssetId: validated.logoAssetId,
    screenshotAssetId: validated.screenshotAssetId,
    userAssetIds,
  };
}

export class AssetReferenceResolver {
  private readonly prisma: AssetReferencePrismaLike | undefined;
  private readonly fetchBuffer: (url: string) => Promise<Buffer>;
  private readonly cloudinaryCloudName: string | null;

  constructor(deps: AssetReferenceResolverDeps = {}) {
    this.prisma = deps.prisma;
    this.fetchBuffer = deps.fetchBuffer ?? defaultFetchBuffer;
    this.cloudinaryCloudName =
      deps.cloudinaryCloudName !== undefined
        ? deps.cloudinaryCloudName
        : resolveCloudinaryCloudNameFromEnv();
  }

  private getPrismaClient(): AssetReferencePrismaLike {
    return this.prisma ?? (getPrisma() as unknown as AssetReferencePrismaLike);
  }

  private async loadOwnedRecords(
    userId: string,
    userAssetIds: string[],
    brandPhotoIds: string[]
  ): Promise<{
    userAssetMap: Map<string, string>;
    brandPhotoMap: Map<string, string>;
  }> {
    const prisma = this.getPrismaClient();
    const [userAssets, brandPhotos] = await Promise.all([
      userAssetIds.length > 0
        ? prisma.userAsset.findMany({
            where: { id: { in: userAssetIds }, userId },
            select: { id: true, url: true },
          })
        : Promise.resolve<AssetReferenceRecord[]>([]),
      brandPhotoIds.length > 0
        ? prisma.brandPhoto.findMany({
            where: { id: { in: brandPhotoIds }, userId },
            select: { id: true, url: true },
          })
        : Promise.resolve<AssetReferenceRecord[]>([]),
    ]);

    return {
      userAssetMap: new Map(userAssets.map(item => [item.id, item.url])),
      brandPhotoMap: new Map(brandPhotos.map(item => [item.id, item.url])),
    };
  }

  private validateUrlsForIds(
    ids: readonly string[],
    recordMap: ReadonlyMap<string, string>
  ): Map<string, string> {
    const validated = new Map<string, string>();
    for (const id of ids) {
      const rawUrl = recordMap.get(id) ?? '';
      validated.set(
        id,
        assertAllowedCloudinaryUrl(rawUrl, this.cloudinaryCloudName)
      );
    }
    return validated;
  }

  private async fetchBufferOrThrow(
    assetId: string,
    url: string
  ): Promise<Buffer> {
    try {
      return await this.fetchBuffer(url);
    } catch (err) {
      logger.warn('Failed to fetch saved reference asset', {
        assetId,
        error: err instanceof Error ? err.message : String(err),
      });
      throw classifyAssetFetchError(err);
    }
  }

  private resolveValidatedNormalizeUrl(validatedUrl: string): string | null {
    const candidate = buildCloudinaryPngNormalizeUrl(validatedUrl);
    if (!candidate || candidate === validatedUrl) {
      return null;
    }
    return assertAllowedCloudinaryUrl(candidate, this.cloudinaryCloudName);
  }

  private async sanitizeOrThrow(
    assetId: string,
    buffer: Buffer,
    logContext: string
  ) {
    try {
      return await sanitizeRasterImageBuffer(buffer);
    } catch (err) {
      logger.warn(logContext, {
        assetId,
        error: err instanceof Error ? err.message : String(err),
      });
      throw new AssetReferenceError(
        'One or more saved reference assets are invalid or use an unsupported image format.'
      );
    }
  }

  private async sanitizeWithNormalizedRetry(
    assetId: string,
    rawBuffer: Buffer,
    normalizedUrl: string | null,
    alreadyNormalized: boolean
  ) {
    try {
      return await sanitizeRasterImageBuffer(rawBuffer);
    } catch (err) {
      if (
        !alreadyNormalized &&
        normalizedUrl !== null &&
        isUnsupportedFormatError(err)
      ) {
        const normalizedBuffer = await this.fetchBufferOrThrow(
          assetId,
          normalizedUrl
        );
        return this.sanitizeOrThrow(
          assetId,
          normalizedBuffer,
          'Failed to sanitize normalized saved reference asset'
        );
      }
      logger.warn('Failed to sanitize saved reference asset', {
        assetId,
        error: err instanceof Error ? err.message : String(err),
      });
      throw new AssetReferenceError(
        'One or more saved reference assets are invalid or use an unsupported image format.'
      );
    }
  }

  private async fetchAndSanitize(
    assetId: string,
    validatedUrl: string,
    cache: Map<string, ResolvedSavedRasterAsset>
  ): Promise<ResolvedSavedRasterAsset> {
    const cached = cache.get(validatedUrl);
    if (cached !== undefined) {
      return cached;
    }

    const normalizedUrl = this.resolveValidatedNormalizeUrl(validatedUrl);
    const preferNormalizedFirst =
      normalizedUrl !== null && hasNonStandardRasterExtension(validatedUrl);

    const initialUrl = preferNormalizedFirst ? normalizedUrl : validatedUrl;
    const rawBuffer = await this.fetchBufferOrThrow(assetId, initialUrl);
    const sanitized = await this.sanitizeWithNormalizedRetry(
      assetId,
      rawBuffer,
      normalizedUrl,
      preferNormalizedFirst
    );

    const dataUri = `data:${sanitized.mimeType};base64,${sanitized.buffer.toString('base64')}`;
    const resolvedAsset: ResolvedSavedRasterAsset = {
      buffer: sanitized.buffer,
      dataUri,
      mimeType: sanitized.mimeType,
      width: sanitized.width,
      height: sanitized.height,
    };
    cache.set(validatedUrl, resolvedAsset);
    return resolvedAsset;
  }

  async resolveSavedAssets(
    userId: string,
    input: SavedAssetIdsInput
  ): Promise<ResolvedSavedAssets> {
    const normalized = validateAndCollectSavedAssetIds(input);

    if (
      normalized.userAssetIds.length === 0 &&
      normalized.brandPhotoIds.length === 0
    ) {
      return { faceDataUris: [] };
    }

    const { userAssetMap, brandPhotoMap } = await this.loadOwnedRecords(
      userId,
      normalized.userAssetIds,
      normalized.brandPhotoIds
    );

    ensureOwnedIds(
      normalized.userAssetIds,
      userAssetMap,
      'One or more requested saved assets were not found'
    );
    ensureOwnedIds(
      normalized.brandPhotoIds,
      brandPhotoMap,
      'One or more requested brand photos were not found'
    );

    const validatedUserAssets = this.validateUrlsForIds(
      normalized.userAssetIds,
      userAssetMap
    );
    const validatedBrandPhotos = this.validateUrlsForIds(
      normalized.brandPhotoIds,
      brandPhotoMap
    );

    return this.resolveSequentially(
      normalized,
      validatedUserAssets,
      validatedBrandPhotos
    );
  }

  private async resolveOptionalOverlay(
    assetId: string | undefined,
    role: 'logo' | 'screenshot',
    validatedUserAssets: ReadonlyMap<string, string>,
    cache: Map<string, ResolvedSavedRasterAsset>
  ): Promise<ResolvedSavedRasterAsset | undefined> {
    if (assetId === undefined) {
      return undefined;
    }
    const resolved = await this.fetchAndSanitize(
      assetId,
      validatedUserAssets.get(assetId)!,
      cache
    );
    assertMinimumOverlayDimensions(resolved, role);
    return resolved;
  }

  private async resolveSequentially(
    ids: NormalizedSavedAssetIds,
    validatedUserAssets: ReadonlyMap<string, string>,
    validatedBrandPhotos: ReadonlyMap<string, string>
  ): Promise<ResolvedSavedAssets> {
    const cache = new Map<string, ResolvedSavedRasterAsset>();
    const faceDataUris: string[] = [];

    for (const id of ids.faceAssetIds) {
      faceDataUris.push(
        (await this.fetchAndSanitize(id, validatedUserAssets.get(id)!, cache))
          .dataUri
      );
    }

    for (const id of ids.brandPhotoIds) {
      faceDataUris.push(
        (await this.fetchAndSanitize(id, validatedBrandPhotos.get(id)!, cache))
          .dataUri
      );
    }

    const logo = await this.resolveOptionalOverlay(
      ids.logoAssetId,
      'logo',
      validatedUserAssets,
      cache
    );
    const screenshot = await this.resolveOptionalOverlay(
      ids.screenshotAssetId,
      'screenshot',
      validatedUserAssets,
      cache
    );

    return {
      faceDataUris,
      ...(logo !== undefined ? { logo, logoDataUri: logo.dataUri } : {}),
      ...(screenshot !== undefined
        ? { screenshot, screenshotDataUri: screenshot.dataUri }
        : {}),
    };
  }
}

let resolverInstance: AssetReferenceResolver | null = null;

export function getAssetReferenceResolver(): AssetReferenceResolver {
  resolverInstance ??= new AssetReferenceResolver();
  return resolverInstance;
}
