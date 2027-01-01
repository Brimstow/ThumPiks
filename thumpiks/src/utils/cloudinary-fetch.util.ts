import { SafeUrlError } from './safe-fetch.util';

export const ALLOWED_CLOUDINARY_HOST = 'res.cloudinary.com';

export const CLOUDINARY_ALLOWED_HOSTS: ReadonlySet<string> = new Set([
  ALLOWED_CLOUDINARY_HOST,
]);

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

const STANDARD_RASTER_EXTENSIONS: ReadonlySet<string> = new Set([
  'jpg',
  'jpeg',
  'png',
  'webp',
]);

const TIMEOUT_ERROR_NAMES: ReadonlySet<string> = new Set([
  'AbortError',
  'TimeoutError',
]);

const TIMEOUT_ERROR_CODES: ReadonlySet<string> = new Set([
  'ETIMEDOUT',
  'ECONNABORTED',
  'UND_ERR_CONNECT_TIMEOUT',
  'UND_ERR_HEADERS_TIMEOUT',
  'UND_ERR_BODY_TIMEOUT',
]);

interface ErrorLikeShape {
  name?: unknown;
  message?: unknown;
  code?: unknown;
  status?: unknown;
  statusCode?: unknown;
  // Cloudinary SDK attaches `http_code` on upload/API errors
  http_code?: unknown;
  cause?: unknown;
}

export interface ClassifiedUpstreamError {
  statusCode: number;
  code: string;
  message: string;
}

export interface UpstreamErrorOverride {
  code?: string | undefined;
  message?: string | undefined;
}

export interface ClassifyUpstreamFetchOptions {
  oversize?: UpstreamErrorOverride | undefined;
  notFound?: UpstreamErrorOverride | undefined;
  badRequest?: UpstreamErrorOverride | undefined;
  timeout?: UpstreamErrorOverride | undefined;
  rateLimited?: UpstreamErrorOverride | undefined;
  storageUnavailable?: UpstreamErrorOverride | undefined;
}

function nonEmptyOrNull(value: string | undefined): string | null {
  const trimmed = value?.trim();
  return trimmed && trimmed.length > 0 ? trimmed : null;
}

/**
 * Resolve the configured Cloudinary cloud name from environment variables,
 * preferring `CLOUDINARY_URL` over `CLOUDINARY_CLOUD_NAME` to match
 * `CloudinaryProvider`.
 */
export function resolveCloudinaryCloudNameFromEnv(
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

/**
 * Returns true if the URL's final path segment has an explicit extension that
 * is not one of the standard Sharp-allowed raster extensions (jpg/jpeg/png/webp).
 */
export function hasNonStandardRasterExtension(validatedUrl: string): boolean {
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

/**
 * Returns true when an error indicates an unsupported raster image format
 * (e.g. GIF/AVIF/ICO rejected by `sanitizeRasterImageBuffer`).
 */
export function isUnsupportedFormatError(err: unknown): boolean {
  if (!(err instanceof Error)) {
    return false;
  }
  return (
    err.name === 'UnsupportedImageFormatError' ||
    /^Unsupported image format\b/i.test(err.message)
  );
}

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

export function isTimeoutError(err: unknown, depth = 0): boolean {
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

export function extractUpstreamHttpStatus(err: unknown): number | null {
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
  if (isValidHttpStatus(shape.http_code)) {
    return shape.http_code;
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

function makeResult(
  statusCode: number,
  defaultCode: string,
  defaultMessage: string,
  override?: UpstreamErrorOverride
): ClassifiedUpstreamError {
  return {
    statusCode,
    code: override?.code ?? defaultCode,
    message: override?.message ?? defaultMessage,
  };
}

function classifySafeUrlError(
  err: SafeUrlError,
  options: ClassifyUpstreamFetchOptions
): ClassifiedUpstreamError {
  if (/exceeds maximum allowed size/i.test(err.message)) {
    return makeResult(
      HTTP_BAD_REQUEST,
      'INVALID_ASSETS',
      'Image exceeds the maximum allowed file size.',
      options.oversize
    );
  }
  if (/unable to resolve|unable to reach/i.test(err.message)) {
    return makeResult(
      HTTP_BAD_GATEWAY,
      'UPSTREAM_STORAGE_ERROR',
      'Asset storage is temporarily unavailable. Please try again.',
      options.storageUnavailable
    );
  }
  return makeResult(
    HTTP_BAD_REQUEST,
    'INVALID_ASSETS',
    'Unable to load stored image asset.',
    options.badRequest
  );
}

function classifyHttpStatus(
  upstreamStatus: number,
  options: ClassifyUpstreamFetchOptions
): ClassifiedUpstreamError {
  if (upstreamStatus === HTTP_TOO_MANY_REQUESTS) {
    return makeResult(
      HTTP_SERVICE_UNAVAILABLE,
      'UPSTREAM_RATE_LIMITED',
      'Asset storage is temporarily rate limited. Please try again shortly.',
      options.rateLimited
    );
  }
  if (upstreamStatus === HTTP_NOT_FOUND) {
    return makeResult(
      HTTP_NOT_FOUND,
      'ASSET_NOT_FOUND',
      'Requested image asset could not be found in storage.',
      options.notFound
    );
  }
  if (
    upstreamStatus >= HTTP_BAD_REQUEST &&
    upstreamStatus < HTTP_SERVER_ERROR_MIN
  ) {
    return makeResult(
      HTTP_BAD_REQUEST,
      'INVALID_ASSETS',
      'Unable to load stored image asset.',
      options.badRequest
    );
  }
  return makeResult(
    HTTP_BAD_GATEWAY,
    'UPSTREAM_STORAGE_ERROR',
    'Asset storage is temporarily unavailable. Please try again.',
    options.storageUnavailable
  );
}

/**
 * Pure RFC 9110 classifier for upstream image fetch errors (timeouts, DNS/socket
 * errors, rate limits, 404s, oversize responses) without leaking raw internal details.
 */
export function classifyUpstreamFetchError(
  err: unknown,
  options: ClassifyUpstreamFetchOptions = {}
): ClassifiedUpstreamError {
  if (isTimeoutError(err)) {
    return makeResult(
      HTTP_GATEWAY_TIMEOUT,
      'UPSTREAM_TIMEOUT',
      'Timed out loading stored image asset. Please try again.',
      options.timeout
    );
  }
  if (err instanceof SafeUrlError) {
    return classifySafeUrlError(err, options);
  }

  const message = err instanceof Error ? err.message : String(err);
  if (/exceeds maximum allowed size|payload too large/i.test(message)) {
    return makeResult(
      HTTP_BAD_REQUEST,
      'INVALID_ASSETS',
      'Image exceeds the maximum allowed file size.',
      options.oversize
    );
  }

  const upstreamStatus = extractUpstreamHttpStatus(err);
  if (upstreamStatus !== null) {
    return classifyHttpStatus(upstreamStatus, options);
  }

  return makeResult(
    HTTP_BAD_GATEWAY,
    'UPSTREAM_STORAGE_ERROR',
    'Asset storage is temporarily unavailable. Please try again.',
    options.storageUnavailable
  );
}

/**
 * Pure RFC 9110 classifier for upstream storage upload errors (e.g. Cloudinary SDK
 * failures). Never leaks credentials, cloud_name, or raw SDK messages.
 */
export function classifyUpstreamUploadError(
  err: unknown
): ClassifiedUpstreamError {
  if (isTimeoutError(err)) {
    return {
      statusCode: HTTP_GATEWAY_TIMEOUT,
      code: 'UPSTREAM_TIMEOUT',
      message: 'Timed out uploading image to storage. Please try again.',
    };
  }

  const upstreamStatus = extractUpstreamHttpStatus(err);
  if (upstreamStatus === HTTP_TOO_MANY_REQUESTS) {
    return {
      statusCode: HTTP_SERVICE_UNAVAILABLE,
      code: 'UPSTREAM_RATE_LIMITED',
      message:
        'Image storage is temporarily rate limited. Please try again shortly.',
    };
  }

  return {
    statusCode: HTTP_BAD_GATEWAY,
    code: 'UPSTREAM_STORAGE_ERROR',
    message: 'Image storage is temporarily unavailable. Please try again.',
  };
}
