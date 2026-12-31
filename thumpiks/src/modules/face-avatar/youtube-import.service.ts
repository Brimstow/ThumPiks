import crypto from 'crypto';
import sharp from 'sharp';
import {
  classifyUpstreamFetchError,
  extractUpstreamHttpStatus,
  isTimeoutError,
  type ClassifyUpstreamFetchOptions,
} from '../../utils/cloudinary-fetch.util';
import { isProductionLike } from '../../utils/env';
import { logger } from '../../utils/logger';
import {
  safeFetchBuffer,
  safeFetchExternalUrl,
} from '../../utils/safe-fetch.util';
import { getService } from '../../utils/service-factory';
import {
  sanitizeRasterImageBuffer,
  sharedSharpSemaphore,
  type SanitizedRasterImage,
} from '../../utils/sharp-semaphore.util';
import {
  computeSharpCropRegion,
  hasControlChars,
  hasPathTraversal,
  parseYouTubeChannelInput,
  stripControlChars,
} from './face-avatar.pure';
import {
  getFaceAvatarService,
  type AttachAvatarPhotoResult,
  type FaceAvatarService,
} from './face-avatar.service';
import {
  YouTubeCommitRequestSchema,
  type YouTubeCommitRequest,
} from './schemas';
import {
  FaceAvatarError,
  FaceAvatarNotFoundError,
  FaceAvatarValidationError,
  YOUTUBE_VIDEO_ID_RE,
  type NormalizedCropRect,
  type ParsedYouTubeChannelInput,
} from './types';

const SECONDS_PER_MINUTE = 60;
const MINUTES_PER_HOUR = 60;
const HOURS_PER_DAY = 24;
const SECONDS_PER_HOUR = MINUTES_PER_HOUR * SECONDS_PER_MINUTE;
const SECONDS_PER_DAY = HOURS_PER_DAY * SECONDS_PER_HOUR;
const DAILY_COUNTER_TTL_SECONDS = SECONDS_PER_DAY + SECONDS_PER_HOUR;
const USER_WINDOW_MINUTES = 10;
const NEGATIVE_CACHE_MINUTES = 45;
const PREVIEW_TOKEN_TTL_MINUTES = 15;
const MILLISECONDS_PER_SECOND = 1000;
const PREVIEW_TOKEN_VERSION = 1;
const PREVIEW_TOKEN_PARTS_COUNT = 2;
const PREVIEW_TOKEN_PURPOSE = 'yt_avatar_import';
const PREVIEW_TOKEN_DOMAIN = 'yt-avatar-import-preview-v1';
const EPHEMERAL_DEV_SIGNING_KEY_BYTES = 32;
const EPHEMERAL_DEV_SIGNING_BUFFER = crypto.randomBytes(
  EPHEMERAL_DEV_SIGNING_KEY_BYTES
);
const UNCONFIGURED_JWT_SENTINEL = ['your', 'secret', 'key'].join('-');
const BASE64URL_RE = /^[A-Za-z0-9_-]+$/;

const BYTES_PER_KIB = 1024;
const MAX_YT_THUMBNAIL_MIB = 5;
const MAX_YT_API_JSON_MIB = 2;
const MAX_YT_API_JSON_BYTES =
  MAX_YT_API_JSON_MIB * BYTES_PER_KIB * BYTES_PER_KIB;

const YT_API_TIMEOUT_MS = 10_000;
const YT_IMG_TIMEOUT_MS = 15_000;
const MAX_SHARP_INPUT_PIXELS = 64_000_000;
const CROP_JPEG_QUALITY = 92;
const CROP_PNG_COMPRESSION_LEVEL = 9;
const UTC_DATE_PREFIX_LEN = 10;
const MAX_CHANNEL_TITLE_LEN = 120;
const MAX_VIDEO_TITLE_LEN = 200;
const MAX_PUBLISHED_AT_LEN = 64;
const MAX_CHANNEL_THUMBNAIL_URL_LEN = 2048;
const HTTPS_SCHEME_PREFIX = 'https://';

const HTTP_OK = 200;
const HTTP_REDIRECT_MIN = 300;
const HTTP_FORBIDDEN = 403;
const HTTP_NOT_FOUND = 404;
const HTTP_TOO_MANY_REQUESTS = 429;
const HTTP_BAD_GATEWAY = 502;
const HTTP_SERVICE_UNAVAILABLE = 503;
const HTTP_GATEWAY_TIMEOUT = 504;

const PLACEHOLDER_API_KEY_PREFIX = 'CHANGE_ME_';
const UPLOADS_PLAYLIST_ID_RE = /^[A-Za-z0-9_-]{2,64}$/;
const CHANNEL_NOT_FOUND_MESSAGE =
  'YouTube channel not found. Try using the @handle or UC... channel ID.';
const LEGACY_CUSTOM_NOT_FOUND_MESSAGE =
  'Legacy /c/ channel URL could not be resolved. Please enter the channel @handle or UC... channel ID instead.';

const YOUTUBE_QUOTA_ERROR_REASONS: ReadonlySet<string> = new Set([
  'quotaExceeded',
  'dailyLimitExceeded',
  'rateLimitExceeded',
  'userRateLimitExceeded',
]);

const YOUTUBE_AVATAR_IMG_ALLOWED_HOSTS: ReadonlySet<string> = new Set([
  'yt3.ggpht.com',
  'yt3.googleusercontent.com',
]);

const YT_THUMBNAIL_FETCH_ERROR_OPTIONS: ClassifyUpstreamFetchOptions = {
  oversize: {
    code: 'IMAGE_TOO_LARGE',
    message: `YouTube thumbnail exceeds the ${MAX_YT_THUMBNAIL_MIB} MiB limit.`,
  },
  notFound: {
    code: 'YOUTUBE_THUMBNAIL_NOT_FOUND',
    message: 'YouTube video thumbnail could not be found.',
  },
  badRequest: {
    code: 'INVALID_YOUTUBE_THUMBNAIL',
    message: 'Unable to fetch the requested YouTube thumbnail.',
  },
  timeout: {
    code: 'UPSTREAM_TIMEOUT',
    message: 'Timed out fetching YouTube thumbnail. Please try again.',
  },
  rateLimited: {
    code: 'UPSTREAM_RATE_LIMITED',
    message: 'YouTube image service is temporarily rate limited.',
  },
  storageUnavailable: {
    code: 'UPSTREAM_YOUTUBE_ERROR',
    message: 'YouTube image service is temporarily unavailable.',
  },
};

export const YOUTUBE_API_BASE = 'https://www.googleapis.com/youtube/v3';
export const YOUTUBE_API_ALLOWED_HOSTS: ReadonlySet<string> = new Set([
  'www.googleapis.com',
]);
export const YOUTUBE_IMG_ALLOWED_HOSTS: ReadonlySet<string> = new Set([
  'i.ytimg.com',
]);
export const POSITIVE_CACHE_TTL_SECONDS = SECONDS_PER_DAY;
export const NEGATIVE_CACHE_TTL_SECONDS =
  NEGATIVE_CACHE_MINUTES * SECONDS_PER_MINUTE;
export const USER_WINDOW_TTL_SECONDS = USER_WINDOW_MINUTES * SECONDS_PER_MINUTE;
export const USER_WINDOW_LIMIT = 5;
export const USER_DAILY_LIMIT = 15;
export const COMMIT_USER_WINDOW_LIMIT = 15;
export const COMMIT_USER_DAILY_LIMIT = 30;
export const PREVIEW_TOKEN_TTL_SECONDS =
  PREVIEW_TOKEN_TTL_MINUTES * SECONDS_PER_MINUTE;
export const GLOBAL_DAILY_UNIT_BUDGET = 5_000;
export const MAX_YT_THUMBNAIL_BYTES =
  MAX_YT_THUMBNAIL_MIB * BYTES_PER_KIB * BYTES_PER_KIB;
export const MAX_PLAYLIST_RESULTS = 15;

export interface YouTubeImportCacheAdapter {
  get<T>(key: string): Promise<T | null>;
  set(key: string, value: unknown, ttlSeconds?: number): Promise<void>;
  increment(key: string, ttlSeconds: number): Promise<number>;
  isSharedStoreAvailable?(): boolean;
}

export interface YouTubeChannelVideoPreview {
  videoId: string;
  title: string;
  previewUrl: string;
  publishedAt?: string | undefined;
}

interface CachedYouTubeChannelPreview {
  channelId: string;
  channelTitle: string;
  channelThumbnailUrl: string | null;
  videos: YouTubeChannelVideoPreview[];
}

export interface YouTubeChannelPreviewResult
  extends CachedYouTubeChannelPreview {
  previewToken: string;
}

export type YouTubeCommitInput = YouTubeCommitRequest;

export interface YouTubeImportServiceDeps {
  cache?: YouTubeImportCacheAdapter | undefined;
  fetchJson?:
    | ((url: string) => Promise<{ status: number; body: unknown }>)
    | undefined;
  fetchImageBuffer?:
    | ((url: string) => Promise<{ status: number; buffer: Buffer }>)
    | undefined;
  avatarService?:
    | Pick<
        FaceAvatarService,
        'preflightPhotoAttachment' | 'attachSanitizedBuffer'
      >
    | undefined;
  apiKey?: string | null | undefined;
  signingSecret?: string | null | undefined;
  requireSharedQuotaStore?: boolean | undefined;
  now?: (() => Date) | undefined;
}

interface ResolvedChannelLookup {
  readonly cacheKey: string;
  readonly queryParamName: 'forHandle' | 'id' | 'forUsername';
  readonly queryParamValue: string;
  readonly isLegacyCustom: boolean;
}

interface ExtractedChannelDetails {
  readonly channelId: string;
  readonly channelTitle: string;
  readonly channelThumbnailUrl: string | null;
  readonly uploadsPlaylistId: string | null;
}

type ParsedChannelListResponse =
  | { readonly kind: 'found'; readonly details: ExtractedChannelDetails }
  | { readonly kind: 'empty' }
  | { readonly kind: 'malformed' };

class YouTubeChannelNotFoundError extends FaceAvatarNotFoundError {
  override readonly code = 'YOUTUBE_CHANNEL_NOT_FOUND';

  constructor(message: string) {
    super(message);
  }
}

function isPlaceholderYouTubeKey(key: string): boolean {
  return key.startsWith(PLACEHOLDER_API_KEY_PREFIX);
}

function createDefaultCacheAdapter(): YouTubeImportCacheAdapter {
  const cache = getService('cache');
  return {
    get: <T>(key: string) => cache.get<T>(key),
    set: (key: string, value: unknown, ttlSeconds?: number) =>
      cache.set(key, value, ttlSeconds),
    increment: (key: string, ttlSeconds: number) =>
      cache.increment(key, ttlSeconds),
    isSharedStoreAvailable: () => cache.isRedisReady(),
  };
}

function createInvalidPreviewTokenError(): FaceAvatarError {
  return new FaceAvatarError(
    'Invalid or expired YouTube preview session. Please fetch the channel thumbnails again.',
    HTTP_FORBIDDEN,
    'INVALID_PREVIEW_TOKEN'
  );
}

function createUnavailableImportError(): FaceAvatarError {
  return new FaceAvatarError(
    'YouTube channel import is temporarily unavailable. Please upload a photo directly or try again shortly.',
    HTTP_SERVICE_UNAVAILABLE,
    'YOUTUBE_IMPORT_UNAVAILABLE'
  );
}

interface PreviewTokenPayload {
  v: number;
  purpose: string;
  uid: string;
  vids: string[];
  exp: number;
}

function isValidPreviewPayloadForCommit(
  parsed: unknown,
  userId: string,
  videoId: string,
  nowSec: number
): boolean {
  if (!isRecord(parsed)) {
    return false;
  }
  const hasValidHeader =
    parsed.v === PREVIEW_TOKEN_VERSION &&
    parsed.purpose === PREVIEW_TOKEN_PURPOSE &&
    parsed.uid === userId;
  const hasValidExpiry =
    typeof parsed.exp === 'number' &&
    Number.isFinite(parsed.exp) &&
    parsed.exp > nowSec;
  const hasMatchingVideo =
    Array.isArray(parsed.vids) &&
    parsed.vids.every(entry => typeof entry === 'string') &&
    parsed.vids.includes(videoId);
  return hasValidHeader && hasValidExpiry && hasMatchingVideo;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function asTrimmedString(value: unknown): string | null {
  if (typeof value !== 'string') {
    return null;
  }
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : null;
}

function sanitizeDisplayText(raw: string, maxLength: number): string {
  const collapsed = stripControlChars(raw).replace(/\s+/g, ' ').trim();
  return collapsed.length > maxLength
    ? collapsed.slice(0, maxLength).trim()
    : collapsed;
}

function redactApiKey(text: string, apiKey: string): string {
  let sanitized = text.replace(/([?&]key=)[^&\s"'<>]+/gi, '$1[REDACTED]');
  if (apiKey.length > 0) {
    sanitized = sanitized.split(apiKey).join('[REDACTED]');
    const encoded = encodeURIComponent(apiKey);
    if (encoded !== apiKey) {
      sanitized = sanitized.split(encoded).join('[REDACTED]');
    }
  }
  return sanitized;
}

function formatUtcDateKey(date: Date): string {
  return date.toISOString().slice(0, UTC_DATE_PREFIX_LEN);
}

function resolveChannelLookup(
  parsed: ParsedYouTubeChannelInput
): ResolvedChannelLookup {
  switch (parsed.kind) {
    case 'handle':
      return {
        cacheKey: parsed.normalizedKey,
        queryParamName: 'forHandle',
        queryParamValue: parsed.value,
        isLegacyCustom: false,
      };
    case 'channelId':
      return {
        cacheKey: parsed.normalizedKey,
        queryParamName: 'id',
        queryParamValue: parsed.value,
        isLegacyCustom: false,
      };
    case 'username':
      return {
        cacheKey: parsed.normalizedKey,
        queryParamName: 'forUsername',
        queryParamValue: parsed.value,
        isLegacyCustom: false,
      };
    case 'legacy_custom':
      return {
        cacheKey: `handle:${parsed.value.toLowerCase()}`,
        queryParamName: 'forHandle',
        queryParamValue: parsed.value,
        isLegacyCustom: true,
      };
  }
}

function hasDisallowedThumbnailAuthority(candidate: string): boolean {
  if (!candidate.toLowerCase().startsWith(HTTPS_SCHEME_PREFIX)) {
    return true;
  }
  const rest = candidate.slice(HTTPS_SCHEME_PREFIX.length);
  const authorityEnd = rest.search(/[/?#]/);
  const authority = authorityEnd === -1 ? rest : rest.slice(0, authorityEnd);
  return (
    authority.length === 0 || authority.includes('@') || authority.includes(':')
  );
}

function isAllowedParsedThumbnailUrl(parsed: URL): boolean {
  const hasCredentialsOrPort =
    parsed.username.length > 0 ||
    parsed.password.length > 0 ||
    parsed.port.length > 0;
  return (
    parsed.protocol === 'https:' &&
    !hasCredentialsOrPort &&
    YOUTUBE_AVATAR_IMG_ALLOWED_HOSTS.has(parsed.hostname.toLowerCase())
  );
}

function sanitizeChannelThumbnailUrl(rawUrl: unknown): string | null {
  if (typeof rawUrl !== 'string' || hasControlChars(rawUrl)) {
    return null;
  }
  const candidate = rawUrl.trim();
  const isCandidateSafe =
    candidate.length > 0 &&
    candidate.length <= MAX_CHANNEL_THUMBNAIL_URL_LEN &&
    !hasPathTraversal(candidate) &&
    !hasDisallowedThumbnailAuthority(candidate);
  if (!isCandidateSafe) {
    return null;
  }
  try {
    const parsed = new URL(candidate);
    return isAllowedParsedThumbnailUrl(parsed) ? parsed.toString() : null;
  } catch {
    return null;
  }
}

function extractFirstThumbnailUrl(thumbnails: unknown): string | null {
  if (!isRecord(thumbnails)) {
    return null;
  }
  for (const key of ['high', 'medium', 'default'] as const) {
    const entry = thumbnails[key];
    if (isRecord(entry)) {
      const safeUrl = sanitizeChannelThumbnailUrl(entry.url);
      if (safeUrl) {
        return safeUrl;
      }
    }
  }
  return null;
}

function extractUploadsPlaylistId(contentDetails: unknown): string | null {
  if (!isRecord(contentDetails)) {
    return null;
  }
  const related = contentDetails.relatedPlaylists;
  if (!isRecord(related)) {
    return null;
  }
  const uploads = asTrimmedString(related.uploads);
  return uploads && UPLOADS_PLAYLIST_ID_RE.test(uploads) ? uploads : null;
}

function buildExtractedChannelDetails(
  first: Record<string, unknown>,
  channelId: string
): ExtractedChannelDetails {
  const snippet = isRecord(first.snippet) ? first.snippet : null;
  const rawTitle = asTrimmedString(snippet?.title) ?? channelId;
  return {
    channelId,
    channelTitle: sanitizeDisplayText(rawTitle, MAX_CHANNEL_TITLE_LEN),
    channelThumbnailUrl: extractFirstThumbnailUrl(snippet?.thumbnails),
    uploadsPlaylistId: extractUploadsPlaylistId(first.contentDetails),
  };
}

function parseChannelListResponse(body: unknown): ParsedChannelListResponse {
  if (!isRecord(body)) {
    return { kind: 'malformed' };
  }
  if (body.items === undefined) {
    const isEmptyChannelList =
      body.kind === 'youtube#channelListResponse' || isRecord(body.pageInfo);
    return isEmptyChannelList ? { kind: 'empty' } : { kind: 'malformed' };
  }
  if (!Array.isArray(body.items)) {
    return { kind: 'malformed' };
  }
  if (body.items.length === 0) {
    return { kind: 'empty' };
  }
  const first: unknown = body.items[0];
  if (!isRecord(first)) {
    return { kind: 'malformed' };
  }
  const channelId = asTrimmedString(first.id);
  if (!channelId) {
    return { kind: 'malformed' };
  }
  return {
    kind: 'found',
    details: buildExtractedChannelDetails(first, channelId),
  };
}

function extractSingleVideoPreview(
  item: unknown
): YouTubeChannelVideoPreview | null {
  if (!isRecord(item) || !isRecord(item.snippet)) {
    return null;
  }
  const resourceId = item.snippet.resourceId;
  if (!isRecord(resourceId)) {
    return null;
  }
  const videoId = asTrimmedString(resourceId.videoId);
  if (!videoId || !YOUTUBE_VIDEO_ID_RE.test(videoId)) {
    return null;
  }
  const rawTitle = asTrimmedString(item.snippet.title) ?? '';
  const rawPublishedAt = asTrimmedString(item.snippet.publishedAt);
  const cleanedPublishedAt = rawPublishedAt
    ? sanitizeDisplayText(rawPublishedAt, MAX_PUBLISHED_AT_LEN)
    : '';
  return {
    videoId,
    title: sanitizeDisplayText(rawTitle, MAX_VIDEO_TITLE_LEN),
    previewUrl: `https://i.ytimg.com/vi/${videoId}/hqdefault.jpg`,
    ...(cleanedPublishedAt.length > 0
      ? { publishedAt: cleanedPublishedAt }
      : {}),
  };
}

function extractPlaylistVideos(body: unknown): YouTubeChannelVideoPreview[] {
  if (!isRecord(body) || !Array.isArray(body.items)) {
    return [];
  }
  const seen = new Set<string>();
  const videos: YouTubeChannelVideoPreview[] = [];
  for (const item of body.items) {
    if (videos.length >= MAX_PLAYLIST_RESULTS) {
      break;
    }
    const preview = extractSingleVideoPreview(item);
    if (preview && !seen.has(preview.videoId)) {
      seen.add(preview.videoId);
      videos.push(preview);
    }
  }
  return videos;
}

function isYouTubeQuotaErrorBody(body: unknown): boolean {
  if (!isRecord(body) || !isRecord(body.error)) {
    return true;
  }
  const errors = body.error.errors;
  if (!Array.isArray(errors) || errors.length === 0) {
    return true;
  }
  return errors.some(
    entry =>
      isRecord(entry) &&
      typeof entry.reason === 'string' &&
      YOUTUBE_QUOTA_ERROR_REASONS.has(entry.reason)
  );
}

function createYouTubeQuotaError(): FaceAvatarError {
  return new FaceAvatarError(
    'Daily YouTube import quota reached. Please try again tomorrow.',
    HTTP_SERVICE_UNAVAILABLE,
    'YOUTUBE_QUOTA_EXCEEDED'
  );
}

function mapYouTubeHttpStatusError(
  status: number,
  body: unknown
): FaceAvatarError {
  if (
    status === HTTP_TOO_MANY_REQUESTS ||
    (status === HTTP_FORBIDDEN && isYouTubeQuotaErrorBody(body))
  ) {
    return createYouTubeQuotaError();
  }
  return new FaceAvatarError(
    'Unable to load channel data from YouTube. Please try again.',
    HTTP_BAD_GATEWAY,
    'UPSTREAM_YOUTUBE_ERROR'
  );
}

function mapYouTubeThrownError(err: unknown): FaceAvatarError {
  if (err instanceof FaceAvatarError) {
    return err;
  }
  if (isTimeoutError(err)) {
    return new FaceAvatarError(
      'Timed out communicating with YouTube. Please try again.',
      HTTP_GATEWAY_TIMEOUT,
      'UPSTREAM_TIMEOUT'
    );
  }
  const status = extractUpstreamHttpStatus(err);
  if (status === HTTP_TOO_MANY_REQUESTS || status === HTTP_FORBIDDEN) {
    return createYouTubeQuotaError();
  }
  return new FaceAvatarError(
    'Unable to load channel data from YouTube. Please try again.',
    HTTP_BAD_GATEWAY,
    'UPSTREAM_YOUTUBE_ERROR'
  );
}

function mapThumbnailFetchError(err: unknown): FaceAvatarError {
  if (err instanceof FaceAvatarError) {
    return err;
  }
  const classified = classifyUpstreamFetchError(
    err,
    YT_THUMBNAIL_FETCH_ERROR_OPTIONS
  );
  return new FaceAvatarError(
    classified.message,
    classified.statusCode,
    classified.code
  );
}

async function defaultFetchJson(
  url: string
): Promise<{ status: number; body: unknown }> {
  let res: Awaited<ReturnType<typeof safeFetchExternalUrl>>;
  try {
    res = await safeFetchExternalUrl(url, {
      allowedHosts: YOUTUBE_API_ALLOWED_HOSTS,
      allowHttp: false,
      maxRedirects: 0,
      maxBytes: MAX_YT_API_JSON_BYTES,
      timeoutMs: YT_API_TIMEOUT_MS,
      headers: { Accept: 'application/json' },
    });
  } catch (err) {
    const status = extractUpstreamHttpStatus(err);
    if (status !== null) {
      return { status, body: null };
    }
    throw err;
  }

  try {
    const parsed: unknown = JSON.parse(res.buffer.toString('utf8'));
    return { status: res.status, body: parsed };
  } catch {
    throw new FaceAvatarError(
      'Unable to load channel data from YouTube. Please try again.',
      HTTP_BAD_GATEWAY,
      'UPSTREAM_YOUTUBE_ERROR'
    );
  }
}

async function defaultFetchImageBuffer(
  url: string
): Promise<{ status: number; buffer: Buffer }> {
  try {
    const buffer = await safeFetchBuffer(url, {
      allowedHosts: YOUTUBE_IMG_ALLOWED_HOSTS,
      allowHttp: false,
      maxRedirects: 0,
      maxBytes: MAX_YT_THUMBNAIL_BYTES,
      timeoutMs: YT_IMG_TIMEOUT_MS,
    });
    return { status: HTTP_OK, buffer };
  } catch (err) {
    if (extractUpstreamHttpStatus(err) === HTTP_NOT_FOUND) {
      return { status: HTTP_NOT_FOUND, buffer: Buffer.alloc(0) };
    }
    throw err;
  }
}

function buildYouTubeApiUrl(
  endpoint: 'channels' | 'playlistItems',
  params: Record<string, string>
): string {
  const query = new URLSearchParams(params);
  return `${YOUTUBE_API_BASE}/${endpoint}?${query.toString()}`;
}

export class YouTubeImportService {
  private cache: YouTubeImportCacheAdapter | undefined;
  private readonly fetchJson: (
    url: string
  ) => Promise<{ status: number; body: unknown }>;
  private readonly fetchImageBuffer: (
    url: string
  ) => Promise<{ status: number; buffer: Buffer }>;
  private readonly avatarService:
    | Pick<
        FaceAvatarService,
        'preflightPhotoAttachment' | 'attachSanitizedBuffer'
      >
    | undefined;
  private readonly apiKeyOverride: string | null | undefined;
  private readonly signingSecretOverride: string | null | undefined;
  private readonly requireSharedQuotaStore: boolean;
  private readonly now: () => Date;

  constructor(deps: YouTubeImportServiceDeps = {}) {
    this.cache = deps.cache;
    this.fetchJson = deps.fetchJson ?? defaultFetchJson;
    this.fetchImageBuffer = deps.fetchImageBuffer ?? defaultFetchImageBuffer;
    this.avatarService = deps.avatarService;
    this.apiKeyOverride = deps.apiKey;
    this.signingSecretOverride = deps.signingSecret;
    this.requireSharedQuotaStore =
      deps.requireSharedQuotaStore ?? isProductionLike();
    this.now = deps.now ?? (() => new Date());
  }

  private getCache(): YouTubeImportCacheAdapter {
    this.cache ??= createDefaultCacheAdapter();
    return this.cache;
  }

  private assertSharedQuotaStoreReady(operation: 'preview' | 'commit'): void {
    const cache = this.getCache();
    if (
      this.requireSharedQuotaStore &&
      cache.isSharedStoreAvailable &&
      !cache.isSharedStoreAvailable()
    ) {
      logger.warn('YouTube import failed closed because Redis is unavailable', {
        event: 'youtube_import_fail_closed_no_redis',
        operation,
      });
      throw createUnavailableImportError();
    }
  }

  private derivePreviewSigningKey(): Buffer {
    const rawSecret =
      this.signingSecretOverride !== undefined
        ? this.signingSecretOverride
        : (process.env.JWT_SECRET ?? null);
    const trimmed = rawSecret?.trim() ?? '';
    const isMissingOrPlaceholder =
      trimmed.length === 0 || trimmed === UNCONFIGURED_JWT_SENTINEL;

    let effectiveKeyMaterial: string | Buffer;
    if (isMissingOrPlaceholder) {
      if (isProductionLike()) {
        logger.error(
          'YouTube preview signing secret is missing in production-like environment'
        );
        throw createUnavailableImportError();
      }
      effectiveKeyMaterial = EPHEMERAL_DEV_SIGNING_BUFFER;
    } else {
      effectiveKeyMaterial = trimmed;
    }

    return crypto
      .createHmac('sha256', effectiveKeyMaterial)
      .update(PREVIEW_TOKEN_DOMAIN)
      .digest();
  }

  private signPreviewToken(
    userId: string,
    videoIds: readonly string[]
  ): string {
    const key = this.derivePreviewSigningKey();
    const nowSec = Math.floor(this.now().getTime() / MILLISECONDS_PER_SECOND);
    const payload: PreviewTokenPayload = {
      v: PREVIEW_TOKEN_VERSION,
      purpose: PREVIEW_TOKEN_PURPOSE,
      uid: userId,
      vids: [...videoIds],
      exp: nowSec + PREVIEW_TOKEN_TTL_SECONDS,
    };
    const payloadB64 = Buffer.from(JSON.stringify(payload), 'utf8').toString(
      'base64url'
    );
    const sigB64 = crypto
      .createHmac('sha256', key)
      .update(payloadB64)
      .digest('base64url');
    return `${payloadB64}.${sigB64}`;
  }

  private splitSignedToken(token: string): [string, string] | null {
    const parts = token.split('.');
    if (parts.length !== PREVIEW_TOKEN_PARTS_COUNT) {
      return null;
    }
    const [payloadB64, sigB64] = parts;
    if (
      !payloadB64 ||
      !sigB64 ||
      !BASE64URL_RE.test(payloadB64) ||
      !BASE64URL_RE.test(sigB64)
    ) {
      return null;
    }
    return [payloadB64, sigB64];
  }

  private isValidTokenSignature(
    key: Buffer,
    payloadB64: string,
    sigB64: string
  ): boolean {
    const expectedBuf = crypto
      .createHmac('sha256', key)
      .update(payloadB64)
      .digest();
    const actualBuf = Buffer.from(sigB64, 'base64url');
    return (
      actualBuf.length === expectedBuf.length &&
      actualBuf.toString('base64url') === sigB64 &&
      crypto.timingSafeEqual(expectedBuf, actualBuf)
    );
  }

  private verifyPreviewToken(
    userId: string,
    videoId: string,
    token: string
  ): void {
    const key = this.derivePreviewSigningKey();
    const split = this.splitSignedToken(token);
    if (!split) {
      throw createInvalidPreviewTokenError();
    }

    const [payloadB64, sigB64] = split;
    if (!this.isValidTokenSignature(key, payloadB64, sigB64)) {
      throw createInvalidPreviewTokenError();
    }

    let parsed: unknown;
    try {
      parsed = JSON.parse(
        Buffer.from(payloadB64, 'base64url').toString('utf8')
      );
    } catch {
      throw createInvalidPreviewTokenError();
    }

    const nowSec = Math.floor(this.now().getTime() / MILLISECONDS_PER_SECOND);
    if (!isValidPreviewPayloadForCommit(parsed, userId, videoId, nowSec)) {
      throw createInvalidPreviewTokenError();
    }
  }

  private getAvatarService(): Pick<
    FaceAvatarService,
    'preflightPhotoAttachment' | 'attachSanitizedBuffer'
  > {
    return this.avatarService ?? getFaceAvatarService();
  }

  private requireConfiguredApiKey(): string {
    const rawKey =
      this.apiKeyOverride !== undefined
        ? this.apiKeyOverride
        : (process.env.YOUTUBE_API_KEY ?? null);
    const trimmed = rawKey?.trim() ?? '';
    if (trimmed.length === 0 || isPlaceholderYouTubeKey(trimmed)) {
      throw new FaceAvatarError(
        'YouTube channel import is not configured.',
        HTTP_SERVICE_UNAVAILABLE,
        'YOUTUBE_NOT_CONFIGURED'
      );
    }
    return trimmed;
  }

  private async enforceUserRateLimits(
    userId: string,
    utcDateKey: string
  ): Promise<void> {
    this.assertSharedQuotaStoreReady('preview');
    const cache = this.getCache();
    const windowKey = `yt-import:rl:user:${userId}:10m`;
    const windowCount = await cache.increment(
      windowKey,
      USER_WINDOW_TTL_SECONDS
    );
    if (windowCount > USER_WINDOW_LIMIT) {
      throw new FaceAvatarError(
        'Too many YouTube channel lookups. Please wait a few minutes.',
        HTTP_TOO_MANY_REQUESTS,
        'YOUTUBE_IMPORT_RATE_LIMITED'
      );
    }

    const dailyKey = `yt-import:rl:user:${userId}:day:${utcDateKey}`;
    const dailyCount = await cache.increment(
      dailyKey,
      DAILY_COUNTER_TTL_SECONDS
    );
    if (dailyCount > USER_DAILY_LIMIT) {
      throw new FaceAvatarError(
        'Too many YouTube channel lookups. Please wait a few minutes.',
        HTTP_TOO_MANY_REQUESTS,
        'YOUTUBE_IMPORT_RATE_LIMITED'
      );
    }
  }

  private async enforceCommitRateLimits(
    userId: string,
    utcDateKey: string
  ): Promise<void> {
    this.assertSharedQuotaStoreReady('commit');
    const cache = this.getCache();
    const windowKey = `yt-import:commit-rl:user:${userId}:10m`;
    const windowCount = await cache.increment(
      windowKey,
      USER_WINDOW_TTL_SECONDS
    );
    if (windowCount > COMMIT_USER_WINDOW_LIMIT) {
      throw new FaceAvatarError(
        'Too many YouTube thumbnail imports. Please wait a few minutes.',
        HTTP_TOO_MANY_REQUESTS,
        'YOUTUBE_IMPORT_RATE_LIMITED'
      );
    }

    const dailyKey = `yt-import:commit-rl:user:${userId}:day:${utcDateKey}`;
    const dailyCount = await cache.increment(
      dailyKey,
      DAILY_COUNTER_TTL_SECONDS
    );
    if (dailyCount > COMMIT_USER_DAILY_LIMIT) {
      throw new FaceAvatarError(
        'Too many YouTube thumbnail imports. Please wait a few minutes.',
        HTTP_TOO_MANY_REQUESTS,
        'YOUTUBE_IMPORT_RATE_LIMITED'
      );
    }
  }

  private async reserveGlobalDailyUnit(utcDateKey: string): Promise<void> {
    const budgetKey = `yt-import:budget:${utcDateKey}`;
    const usedUnits = await this.getCache().increment(
      budgetKey,
      DAILY_COUNTER_TTL_SECONDS
    );
    if (usedUnits > GLOBAL_DAILY_UNIT_BUDGET) {
      throw createYouTubeQuotaError();
    }
  }

  private async requestYouTubeApiJson(
    endpoint: 'channels' | 'playlistItems',
    params: Record<string, string>,
    apiKey: string,
    utcDateKey: string,
    allowNotFound = false
  ): Promise<{ status: number; body: unknown }> {
    await this.reserveGlobalDailyUnit(utcDateKey);
    const url = buildYouTubeApiUrl(endpoint, { ...params, key: apiKey });

    let response: { status: number; body: unknown };
    try {
      response = await this.fetchJson(url);
    } catch (err) {
      const rawMsg = err instanceof Error ? err.message : String(err);
      logger.warn('YouTube Data API request failed', {
        endpoint,
        error: redactApiKey(rawMsg, apiKey),
      });
      throw mapYouTubeThrownError(err);
    }

    if (allowNotFound && response.status === HTTP_NOT_FOUND) {
      return response;
    }

    if (response.status < HTTP_OK || response.status >= HTTP_REDIRECT_MIN) {
      logger.warn('YouTube Data API returned non-OK status', {
        endpoint,
        status: response.status,
      });
      throw mapYouTubeHttpStatusError(response.status, response.body);
    }

    return response;
  }

  private async fetchUploadsVideos(
    uploadsPlaylistId: string | null,
    apiKey: string,
    utcDateKey: string
  ): Promise<YouTubeChannelVideoPreview[]> {
    if (!uploadsPlaylistId) {
      return [];
    }
    const response = await this.requestYouTubeApiJson(
      'playlistItems',
      {
        part: 'snippet',
        playlistId: uploadsPlaylistId,
        maxResults: String(MAX_PLAYLIST_RESULTS),
      },
      apiKey,
      utcDateKey,
      true
    );
    if (response.status === HTTP_NOT_FOUND) {
      return [];
    }
    return extractPlaylistVideos(response.body);
  }

  private async readCachedChannelPreview(
    lookup: ResolvedChannelLookup
  ): Promise<CachedYouTubeChannelPreview | null> {
    const cache = this.getCache();
    const cached = await cache.get<CachedYouTubeChannelPreview>(
      `yt-import:preview:${lookup.cacheKey}`
    );
    if (cached) {
      return {
        channelId: cached.channelId,
        channelTitle: cached.channelTitle,
        channelThumbnailUrl: cached.channelThumbnailUrl,
        videos: cached.videos,
      };
    }

    const negativeHit = await cache.get<boolean>(
      `yt-import:notfound:${lookup.cacheKey}`
    );
    if (negativeHit) {
      throw new YouTubeChannelNotFoundError(
        lookup.isLegacyCustom
          ? LEGACY_CUSTOM_NOT_FOUND_MESSAGE
          : CHANNEL_NOT_FOUND_MESSAGE
      );
    }

    return null;
  }

  private async resolveChannelDetailsOrThrow(
    lookup: ResolvedChannelLookup,
    body: unknown
  ): Promise<ExtractedChannelDetails> {
    const parsedChannel = parseChannelListResponse(body);
    if (parsedChannel.kind === 'malformed') {
      logger.warn('YouTube Data API returned malformed channel list payload', {
        endpoint: 'channels',
      });
      throw new FaceAvatarError(
        'Unable to load channel data from YouTube. Please try again.',
        HTTP_BAD_GATEWAY,
        'UPSTREAM_YOUTUBE_ERROR'
      );
    }
    if (parsedChannel.kind === 'empty') {
      await this.getCache().set(
        `yt-import:notfound:${lookup.cacheKey}`,
        true,
        NEGATIVE_CACHE_TTL_SECONDS
      );
      throw new YouTubeChannelNotFoundError(
        lookup.isLegacyCustom
          ? LEGACY_CUSTOM_NOT_FOUND_MESSAGE
          : CHANNEL_NOT_FOUND_MESSAGE
      );
    }
    return parsedChannel.details;
  }

  private async fetchAndCacheChannelPreview(
    lookup: ResolvedChannelLookup,
    apiKey: string,
    utcDateKey: string
  ): Promise<CachedYouTubeChannelPreview> {
    const channelRes = await this.requestYouTubeApiJson(
      'channels',
      {
        part: 'snippet,contentDetails',
        [lookup.queryParamName]: lookup.queryParamValue,
      },
      apiKey,
      utcDateKey
    );

    const details = await this.resolveChannelDetailsOrThrow(
      lookup,
      channelRes.body
    );
    const videos = await this.fetchUploadsVideos(
      details.uploadsPlaylistId,
      apiKey,
      utcDateKey
    );
    const cachedPreview: CachedYouTubeChannelPreview = {
      channelId: details.channelId,
      channelTitle: details.channelTitle,
      channelThumbnailUrl: details.channelThumbnailUrl,
      videos,
    };

    await this.getCache().set(
      `yt-import:preview:${lookup.cacheKey}`,
      cachedPreview,
      POSITIVE_CACHE_TTL_SECONDS
    );
    return cachedPreview;
  }

  async previewChannelThumbnails(
    userId: string,
    channelInput: string
  ): Promise<YouTubeChannelPreviewResult> {
    const apiKey = this.requireConfiguredApiKey();
    const lookup = resolveChannelLookup(parseYouTubeChannelInput(channelInput));
    const utcDateKey = formatUtcDateKey(this.now());

    await this.enforceUserRateLimits(userId, utcDateKey);

    const preview =
      (await this.readCachedChannelPreview(lookup)) ??
      (await this.fetchAndCacheChannelPreview(lookup, apiKey, utcDateKey));

    const previewToken = this.signPreviewToken(
      userId,
      preview.videos.map(video => video.videoId)
    );
    return { ...preview, previewToken };
  }

  private async fetchThumbnailCandidate(
    url: string,
    videoId: string,
    variant: 'maxresdefault' | 'hqdefault'
  ): Promise<{ status: number; buffer: Buffer }> {
    try {
      const response = await this.fetchImageBuffer(url);
      if (response.buffer.length > MAX_YT_THUMBNAIL_BYTES) {
        throw new FaceAvatarValidationError(
          `YouTube thumbnail exceeds the ${MAX_YT_THUMBNAIL_MIB} MiB limit.`,
          'IMAGE_TOO_LARGE'
        );
      }
      return response;
    } catch (err) {
      if (extractUpstreamHttpStatus(err) === HTTP_NOT_FOUND) {
        return { status: HTTP_NOT_FOUND, buffer: Buffer.alloc(0) };
      }
      logger.warn('Failed to fetch YouTube thumbnail image', {
        videoId,
        variant,
        error: err instanceof Error ? err.name : 'UnknownError',
      });
      throw mapThumbnailFetchError(err);
    }
  }

  private async fetchYouTubeThumbnailBuffer(videoId: string): Promise<Buffer> {
    const maxresUrl = `https://i.ytimg.com/vi/${videoId}/maxresdefault.jpg`;
    const primary = await this.fetchThumbnailCandidate(
      maxresUrl,
      videoId,
      'maxresdefault'
    );

    let finalResponse = primary;
    if (primary.status === HTTP_NOT_FOUND) {
      const fallbackUrl = `https://i.ytimg.com/vi/${videoId}/hqdefault.jpg`;
      finalResponse = await this.fetchThumbnailCandidate(
        fallbackUrl,
        videoId,
        'hqdefault'
      );
    }

    if (finalResponse.status === HTTP_NOT_FOUND) {
      throw new FaceAvatarError(
        'YouTube video thumbnail could not be found.',
        HTTP_NOT_FOUND,
        'YOUTUBE_THUMBNAIL_NOT_FOUND'
      );
    }
    if (
      finalResponse.status < HTTP_OK ||
      finalResponse.status >= HTTP_REDIRECT_MIN
    ) {
      throw mapThumbnailFetchError({ status: finalResponse.status });
    }
    return finalResponse.buffer;
  }

  private async cropSanitizedThumbnail(
    sanitized: SanitizedRasterImage,
    crop: NormalizedCropRect,
    videoId: string
  ): Promise<SanitizedRasterImage> {
    try {
      const region = computeSharpCropRegion(
        sanitized.width,
        sanitized.height,
        crop
      );
      return await sharedSharpSemaphore.run(async () => {
        const extracted = sharp(sanitized.buffer, {
          limitInputPixels: MAX_SHARP_INPUT_PIXELS,
          failOn: 'error',
        }).extract(region);
        const encoded =
          sanitized.format === 'png'
            ? extracted.png({ compressionLevel: CROP_PNG_COMPRESSION_LEVEL })
            : extracted.jpeg({ quality: CROP_JPEG_QUALITY, mozjpeg: true });
        const { data, info } = await encoded.toBuffer({
          resolveWithObject: true,
        });
        const format = sanitized.format === 'png' ? 'png' : 'jpeg';
        const mimeType = format === 'png' ? 'image/png' : 'image/jpeg';
        return {
          buffer: data,
          format,
          mimeType,
          width: info.width,
          height: info.height,
        };
      });
    } catch (err) {
      if (err instanceof FaceAvatarError) {
        throw err;
      }
      logger.warn('YouTube thumbnail crop failed', {
        videoId,
        error: err instanceof Error ? err.message : String(err),
      });
      throw new FaceAvatarValidationError(
        'Invalid or unsupported YouTube thumbnail image.',
        'INVALID_AVATAR_IMAGE'
      );
    }
  }

  private async sanitizeAndCropThumbnail(
    rawBuffer: Buffer,
    crop: NormalizedCropRect | undefined,
    videoId: string
  ): Promise<SanitizedRasterImage> {
    let sanitized: SanitizedRasterImage;
    try {
      sanitized = await sanitizeRasterImageBuffer(rawBuffer);
    } catch (err) {
      logger.warn('YouTube thumbnail sanitization failed', {
        videoId,
        error: err instanceof Error ? err.message : String(err),
      });
      throw new FaceAvatarValidationError(
        'Invalid or unsupported YouTube thumbnail image.',
        'INVALID_AVATAR_IMAGE'
      );
    }

    if (!crop) {
      return sanitized;
    }

    return this.cropSanitizedThumbnail(sanitized, crop, videoId);
  }

  async commitYouTubeVideoCrop(
    userId: string,
    avatarId: string,
    input: YouTubeCommitInput
  ): Promise<AttachAvatarPhotoResult> {
    const parsed = YouTubeCommitRequestSchema.safeParse(input);
    if (!parsed.success) {
      const issueMessage =
        parsed.error.issues[0]?.message ?? 'Invalid YouTube crop input.';
      throw new FaceAvatarValidationError(
        issueMessage,
        'INVALID_YOUTUBE_COMMIT_INPUT'
      );
    }

    const { videoId, previewToken, crop } = parsed.data;
    this.verifyPreviewToken(userId, videoId, previewToken);

    const utcDateKey = formatUtcDateKey(this.now());
    await this.enforceCommitRateLimits(userId, utcDateKey);

    const avatarService = this.getAvatarService();
    const preflight = await avatarService.preflightPhotoAttachment(
      userId,
      avatarId
    );

    const rawBuffer = await this.fetchYouTubeThumbnailBuffer(videoId);
    const sanitized = await this.sanitizeAndCropThumbnail(
      rawBuffer,
      crop,
      videoId
    );

    return avatarService.attachSanitizedBuffer({
      userId,
      avatarId,
      sourceType: 'youtube_import',
      sourceAssetRefId: videoId,
      sanitized,
      entitlements: preflight.entitlements,
    });
  }
}

let instance: YouTubeImportService | null = null;

export function getYouTubeImportService(): YouTubeImportService {
  instance ??= new YouTubeImportService();
  return instance;
}

export function setYouTubeImportServiceForTest(
  service: YouTubeImportService | null
): void {
  instance = service;
}
