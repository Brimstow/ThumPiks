/**
 * Multi-variant AI Thumbnail Generation Service (Track D1).
 *
 * Design principles:
 * - Functional core (`buildEnrichedPrompt`, `validateVariantInput`,
 *   `normalizeIdempotencyKey`) separated from I/O shell.
 * - Durable cross-replica claim-first idempotency backed by Postgres
 *   (`ApiIdempotencyRecord`) with fenced `lockToken` completion/release and
 *   stale-lease crash recovery.
 * - Single upfront atomic credit reservation -> bounded parallel fan-out
 *   (`MAX_CONCURRENT_VARIANTS = 2`) decoupled from client socket abort ->
 *   single post-batch LIFO partial refund (checking refund return status!) ->
 *   project cache version bump + full storage orphan cleanup on DB failures.
 * - Never returns raw inline `data:image/...` base64 strings in JSON responses.
 */

import crypto from 'crypto';
import { Prisma } from '@prisma/client';
import { v4 as uuidv4 } from 'uuid';
import { getPrisma } from '../../utils/prisma-factory';
import { logger } from '../../utils/logger';
import {
  buildProjectUrl,
  buildStudioPath,
  buildStudioUrl,
} from '../../utils/studio-url.util';
import { CacheService } from '../../services/cache.service';
import { bumpUserProjectCacheVersion } from '../project/project-cache.util';
import {
  getBalance,
  type CreditDeductionReceipt,
} from '../credit/credit.service';
import { safeFetchBuffer } from '../../utils/safe-fetch.util';
import { getStorageService } from '../storage';
import {
  getBrandKitService,
  type BrandKitState,
} from '../brand-kit/brand-kit.service';
import {
  getCreditCostForTier,
  getProviderForTier,
  resolveModelFromTier,
  validateModelTier,
} from './model-tiers.config';
import {
  chargeCreditsWithIdempotency,
  completeIdempotencyWithRetry,
  getSharedApiIdempotencyStore,
  InMemoryApiIdempotencyStore,
  normalizeIdempotencyKey,
  PostgresApiIdempotencyStore,
  refundFullWithIdempotency,
  refundPartialAndCompleteWithIdempotency,
  releaseIdempotencyClaimWithRetry,
  settlePendingRefund,
  startIdempotencyHeartbeat,
  type ApiIdempotencyStore,
  type IdempotencyClaimOutcome,
  type IdempotencyReleaseOptions,
  type IdempotencyScope,
  type PendingRefundSettlement,
} from './thumbnail-idempotency.service';
import {
  VALID_STYLES,
  cometService,
  falService,
  openRouterService,
  zenmuxService,
} from './thumbnail.shared';
import { extractForegroundSubjectMatte } from './foreground-matte.service';
import {
  isAllowedRedirectImageUrl,
  isDataUri,
  normalizeThumbnailImageUrl,
  parseAndValidateInlineImage,
} from './thumbnail-image.util';
import { watermarkImageUrls } from './watermark.service';
import {
  AssetValidationError,
  fetchYouTubeInspireImage,
  sanitizeAndRasterizeUploadedAsset,
  type NormalizedUploadedAsset,
} from './youtube-inspire.util';
import {
  planThumbnailBets,
  sanitizePlannerFallbackReason,
  type PlannedBet,
} from './thumbnail-planner.service';
import {
  buildLayeredCanvasDocument,
  measureHeadlineSubjectOcclusion,
  renderLayeredPreviewPng,
  sanitizeFaceBoxList,
  type BoxRect,
} from './thumbnail-layered-compositor.service';
import { stripNulBytes } from './types';
import {
  AssetReferenceError,
  getAssetReferenceResolver,
  MAX_COMBINED_FACE_REFS,
  validateSavedAssetIds,
  type ResolvedSavedAssets,
  type SavedAssetIdsInput,
} from '../user-asset';
import {
  EXPRESSION_TAGS,
  FaceAvatarError,
  FaceAvatarValidationError,
  getFaceAvatarService,
  isValidAvatarModifier,
  isValidExpressionTag,
  parseAvatarChainInPrompt,
  reduceModifierTokens,
  spliceAvatarChainForGeneration,
  type AvatarModifierToken,
  type ExpressionTag,
  type ResolvedAvatarForGeneration,
} from '../face-avatar';

export interface BrandPromptContext {
  channelName?: string | null;
  primaryColor?: string | null;
  secondaryColor?: string | null;
  fontFamily?: string | null;
  styleNotes?: string | null;
  tone?: string | null;
}

export interface GenerateVariantAssetsInput {
  faces?: unknown;
  faceAssetIds?: unknown;
  brandPhotoIds?: unknown;
  avatarId?: unknown;
  avatarPhotoId?: unknown;
  avatarModifiers?: unknown;
  expression?: unknown;
  logo?: unknown;
  logoAssetId?: unknown;
  screenshot?: unknown;
  screenshotAssetId?: unknown;
  inspire?: unknown;
}

export interface ValidatedVariantAssets {
  faces: string[];
  faceAssetIds?: string[];
  brandPhotoIds?: string[];
  avatarId?: string;
  avatarPhotoId?: string;
  avatarModifiers?: AvatarModifierToken[];
  expression?: ExpressionTag;
  logo?: string;
  logoAssetId?: string;
  screenshot?: string;
  screenshotAssetId?: string;
  inspire?: string;
}

export interface GenerateVariantsInput {
  prompt?: unknown;
  variants?: unknown;
  tier?: unknown;
  style?: unknown;
  projectId?: unknown;
  brandKit?: unknown;
  layered?: unknown;
  persist?: unknown;
  headline?: unknown;
  noText?: unknown;
  assets?: unknown;
}

export interface ValidatedVariantsInput {
  prompt: string;
  variants: number;
  tier: 'flash' | 'standard' | 'pro';
  style: string;
  projectId?: string;
  brandKit?: string | boolean;
  layered: boolean;
  persist: boolean;
  headline?: string;
  noText?: boolean;
  assets?: ValidatedVariantAssets;
}

export interface GeneratedVariantSummary {
  id: string;
  title: string;
  projectId: string | null;
  imageUrl: string;
  exportUrl: string;
  studioPath: string;
  studioUrl: string;
  variationNumber?: number;
  layered?: boolean;
  archetype?: string;
  textLane?: string;
  headline?: string;
  noText?: boolean;
}

export interface GenerateVariantsResponseBody {
  status?: 'completed' | 'partial';
  error?: string;
  code?: string;
  projectId?: string | null;
  projectUrl?: string;
  brandKitApplied?: boolean;
  plannerFallback?: boolean;
  plannerFallbackReason?: string;
  plannerModel?: string;
  warnings?: string[];
  requested?: number;
  succeeded?: number;
  failed?: number;
  creditsCharged?: number;
  creditsRefunded?: number;
  refundPending?: boolean;
  idempotencyStatus?: 'saved' | 'unknown';
  required?: number;
  available?: number;
  variants: GeneratedVariantSummary[];
  errors?: Array<{ index: number; message: string }>;
}

export interface GenerateVariantsResult {
  statusCode: number;
  body: GenerateVariantsResponseBody;
  headers?: Record<string, string>;
  replayed?: boolean;
}

export class InMemoryVariantIdempotencyStore extends InMemoryApiIdempotencyStore<GenerateVariantsResult> {}
export class PostgresVariantIdempotencyStore extends PostgresApiIdempotencyStore<GenerateVariantsResult> {}
export type VariantIdempotencyStore =
  ApiIdempotencyStore<GenerateVariantsResult>;

export {
  normalizeIdempotencyKey,
  getSharedApiIdempotencyStore,
  type IdempotencyScope,
  type IdempotencyReleaseOptions,
  type PendingRefundSettlement,
  type IdempotencyClaimOutcome,
};

export interface GenerateVariantsDeps {
  generateVariant?: (params: {
    prompt: string;
    style: string;
    tier: 'flash' | 'standard' | 'pro';
    variantIndex: number;
    referenceImages?: string[];
    textFree?: boolean;
  }) => Promise<string>;
  resolveBrandContext?: (
    userId: string,
    brandKitArg: string | boolean
  ) => Promise<BrandPromptContext | null>;
  planBets?: typeof planThumbnailBets;
  renderPreview?: typeof renderLayeredPreviewPng;
  detectFaces?: (imageBase64: string) => Promise<BoxRect[]>;
  extractForegroundMatte?: typeof extractForegroundSubjectMatte;
  fetchYouTubeInspire?: typeof fetchYouTubeInspireImage;
  resolveSavedAssets?: (
    userId: string,
    input: SavedAssetIdsInput
  ) => Promise<ResolvedSavedAssets>;
  resolveAvatar?: (
    userId: string,
    avatarId: string,
    expression?: ExpressionTag,
    maxPhotos?: number,
    options?: {
      photoId?: string | undefined;
      modifiers?: readonly AvatarModifierToken[] | undefined;
    }
  ) => Promise<ResolvedAvatarForGeneration>;
  unitCost?: number;
  idempotencyKey?: string;
  idempotencyKeyPresent?: boolean;
  idempotencyStore?: ApiIdempotencyStore<GenerateVariantsResult>;
}

const MAX_PROMPT_LENGTH = 1000;
const MIN_VARIANTS = 1;
const MAX_VARIANTS = 4;
const MAX_CONCURRENT_VARIANTS = 2;
const MAX_BRAND_BLOCK_LENGTH = 350;
const MAX_AVATAR_DIRECTIVES_BLOCK_LENGTH = 1024;
const AVATAR_DIRECTIVES_PREFIX = '\n\n[Subject framing & identity traits: ';
const AVATAR_DIRECTIVES_SUFFIX = ']';
const MAX_PROVIDER_FETCH_BYTES = 25 * 1024 * 1024;
const PROVIDER_FETCH_TIMEOUT_MS = 20_000;
const DEFAULT_PROJECT_NAME = 'AI Generated';
const GENERATE_VARIANTS_ROUTE = 'POST:/api/thumbnails/generate-variants';

function sanitizeBrandField(
  value: string | null | undefined,
  maxLen: number
): string {
  if (!value) return '';
  return value
    .replace(/[\r\n\t]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, maxLen);
}

function sanitizeAvatarDirective(value: string): string {
  return value
    .replace(/[\r\n\t]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function buildAvatarDirectivesBlock(
  avatarDirectives?: readonly string[] | null
): string {
  if (!avatarDirectives || avatarDirectives.length === 0) {
    return '';
  }

  const sanitized = Array.from(
    new Set(
      avatarDirectives
        .map(sanitizeAvatarDirective)
        .filter(directive => directive.length > 0)
    )
  );
  if (sanitized.length === 0) {
    return '';
  }

  const budget =
    MAX_AVATAR_DIRECTIVES_BLOCK_LENGTH -
    AVATAR_DIRECTIVES_PREFIX.length -
    AVATAR_DIRECTIVES_SUFFIX.length;
  const joined = sanitized.join(' ');
  const body =
    joined.length > budget
      ? joined.slice(0, Math.max(0, budget)).trim()
      : joined;
  if (!body) {
    return '';
  }

  return `${AVATAR_DIRECTIVES_PREFIX}${body}${AVATAR_DIRECTIVES_SUFFIX}`;
}

function appendMissingAvatarDirectives(
  scenePrompt: string,
  avatarDirectives?: readonly string[]
): string {
  if (!avatarDirectives || avatarDirectives.length === 0) {
    return scenePrompt;
  }
  const fullBlock = buildAvatarDirectivesBlock(avatarDirectives);
  if (!fullBlock) {
    return scenePrompt;
  }
  const normalizedScene = sanitizeAvatarDirective(scenePrompt);
  if (normalizedScene.includes(sanitizeAvatarDirective(fullBlock))) {
    return scenePrompt;
  }
  const deduplicated = Array.from(
    new Set(
      avatarDirectives
        .map(sanitizeAvatarDirective)
        .filter(directive => directive.length > 0)
    )
  );
  const missing = deduplicated.filter(
    directive => !normalizedScene.includes(directive)
  );
  const block = buildAvatarDirectivesBlock(missing);
  return block ? `${scenePrompt}${block}` : scenePrompt;
}

/**
 * Pure Functional Core: enrich user prompt with optional Brand Kit context
 * and server-owned face-avatar framing/preserve-traits directives.
 * Places user prompt FIRST, strips control characters/newlines, caps total
 * appended brand block at <= 350 characters, and includes non-override guidance.
 */
export function buildEnrichedPrompt(
  userPrompt: string,
  brandContext?: BrandPromptContext | null,
  avatarDirectives?: readonly string[] | null
): string {
  let enriched = userPrompt;

  if (brandContext) {
    const parts: string[] = [];
    const channel = sanitizeBrandField(brandContext.channelName, 60);
    const primary = sanitizeBrandField(brandContext.primaryColor, 20);
    const secondary = sanitizeBrandField(brandContext.secondaryColor, 20);
    const font = sanitizeBrandField(brandContext.fontFamily, 40);
    const tone = sanitizeBrandField(brandContext.tone, 40);
    const notes = sanitizeBrandField(brandContext.styleNotes, 80);

    if (channel) parts.push(`brand=${channel}`);
    if (primary) parts.push(`primary=${primary}`);
    if (secondary) parts.push(`secondary=${secondary}`);
    if (font) parts.push(`font=${font}`);
    if (tone) parts.push(`tone=${tone}`);
    if (notes) parts.push(`notes=${notes}`);

    if (parts.length > 0) {
      const prefix = '\n\n[Brand styling — do not override the user prompt: ';
      const suffix = ']';
      const budget = MAX_BRAND_BLOCK_LENGTH - prefix.length - suffix.length;
      const joined = parts.join('; ');
      const body =
        joined.length > budget
          ? joined.slice(0, Math.max(0, budget)).trim()
          : joined;

      if (body) {
        enriched = `${enriched}${prefix}${body}${suffix}`;
      }
    }
  }

  const avatarBlock = buildAvatarDirectivesBlock(avatarDirectives);
  if (avatarBlock) {
    enriched = `${enriched}${avatarBlock}`;
  }

  return enriched;
}

function errorResult(
  statusCode: number,
  code: string,
  error: string,
  extra: Partial<GenerateVariantsResponseBody> = {}
): GenerateVariantsResult {
  return {
    statusCode,
    body: {
      code,
      error,
      variants: [],
      ...extra,
    },
  };
}

const MAX_HEADLINE_LENGTH = 80;
const MAX_RAW_ASSET_ID_ARRAY_LEN = 20;
const MAX_ASSET_ID_LENGTH = 128;
const HTTP_BAD_REQUEST = 400;
const C0_CONTROL_MAX = 0x1f;
const C1_CONTROL_MIN = 0x7f;
const C1_CONTROL_MAX = 0x9f;

function hasControlChars(value: string): boolean {
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (
      code <= C0_CONTROL_MAX ||
      (code >= C1_CONTROL_MIN && code <= C1_CONTROL_MAX)
    ) {
      return true;
    }
  }
  return false;
}

function parseOptionalAvatarId(
  raw: unknown
): string | undefined | GenerateVariantsResult {
  if (raw === undefined || raw === null) {
    return undefined;
  }
  if (typeof raw !== 'string') {
    return invalidAssetsError('assets.avatarId must be a non-empty string');
  }
  if (
    raw.length === 0 ||
    raw.length > MAX_ASSET_ID_LENGTH ||
    raw.trim() !== raw ||
    hasControlChars(raw)
  ) {
    return invalidAssetsError(
      `assets.avatarId must be a trimmed string of 1 to ${MAX_ASSET_ID_LENGTH} characters without control characters`
    );
  }
  return raw;
}

function parseOptionalAvatarModifiers(
  raw: unknown,
  avatarId: string | undefined
): AvatarModifierToken[] | undefined | GenerateVariantsResult {
  if (raw === undefined || raw === null) {
    return undefined;
  }
  if (!Array.isArray(raw)) {
    return invalidAssetsError('assets.avatarModifiers must be an array');
  }
  if (raw.length > 8) {
    return invalidAssetsError(
      'assets.avatarModifiers may contain at most 8 entries'
    );
  }
  const mods: AvatarModifierToken[] = [];
  for (const entry of raw) {
    if (!isValidAvatarModifier(entry)) {
      return invalidAssetsError(`Invalid avatar modifier: ${String(entry)}`);
    }
    mods.push(entry);
  }
  const reducedMods = reduceModifierTokens(mods).modifiers;
  if (reducedMods.length > 0 && !avatarId) {
    return invalidAssetsError(
      'assets.avatarModifiers requires assets.avatarId'
    );
  }
  return reducedMods.length > 0 ? reducedMods : undefined;
}

function parseOptionalExpression(
  raw: unknown,
  avatarId: string | undefined
): ExpressionTag | undefined | GenerateVariantsResult {
  if (raw === undefined || raw === null) {
    return undefined;
  }
  if (!isValidExpressionTag(raw)) {
    return invalidAssetsError(
      `assets.expression must be one of: ${EXPRESSION_TAGS.join(', ')}`
    );
  }
  if (!avatarId) {
    return invalidAssetsError('assets.expression requires assets.avatarId');
  }
  return raw;
}

function invalidAssetsError(
  message: string,
  code = 'INVALID_ASSETS'
): GenerateVariantsResult {
  return errorResult(HTTP_BAD_REQUEST, code, message);
}

function isErrorResult(value: unknown): value is GenerateVariantsResult {
  return typeof value === 'object' && value !== null && 'statusCode' in value;
}

function sha256Short(value: string): string {
  return crypto.createHash('sha256').update(value).digest('hex');
}

function parseAssetIdArray(
  raw: unknown,
  fieldName: string
): string[] | undefined | GenerateVariantsResult {
  if (raw === undefined) {
    return undefined;
  }
  if (!Array.isArray(raw)) {
    return invalidAssetsError(
      `${fieldName} must be an array of non-empty strings`
    );
  }
  if (raw.length > MAX_RAW_ASSET_ID_ARRAY_LEN) {
    return invalidAssetsError(
      `${fieldName} may contain at most ${MAX_RAW_ASSET_ID_ARRAY_LEN} entries`
    );
  }
  const ids: string[] = [];
  for (const entry of raw) {
    if (typeof entry !== 'string') {
      return invalidAssetsError(
        `Each ${fieldName} entry must be a non-empty string`
      );
    }
    const trimmed = entry.trim();
    if (trimmed.length === 0 || trimmed.length > MAX_ASSET_ID_LENGTH) {
      return invalidAssetsError(
        `Each ${fieldName} entry must be between 1 and ${MAX_ASSET_ID_LENGTH} characters`
      );
    }
    ids.push(trimmed);
  }
  return ids;
}

function parseOptionalAssetId(
  raw: unknown,
  fieldName: string
): string | undefined | GenerateVariantsResult {
  if (raw === undefined) {
    return undefined;
  }
  if (typeof raw !== 'string') {
    return invalidAssetsError(`${fieldName} must be a non-empty string`);
  }
  const trimmed = raw.trim();
  if (trimmed.length === 0 || trimmed.length > MAX_ASSET_ID_LENGTH) {
    return invalidAssetsError(
      `${fieldName} must be between 1 and ${MAX_ASSET_ID_LENGTH} characters`
    );
  }
  return trimmed;
}

function parseInlineFaces(
  rawFaces: unknown
): string[] | GenerateVariantsResult {
  if (rawFaces === undefined) {
    return [];
  }
  if (!Array.isArray(rawFaces)) {
    return invalidAssetsError(
      'assets.faces must be an array of image data URIs'
    );
  }
  if (rawFaces.length > MAX_COMBINED_FACE_REFS) {
    return invalidAssetsError(
      `At most ${MAX_COMBINED_FACE_REFS} face reference images are allowed`
    );
  }
  const faces: string[] = [];
  for (const entry of rawFaces) {
    if (typeof entry !== 'string' || entry.trim().length === 0) {
      return invalidAssetsError(
        'Each assets.faces entry must be a non-empty string'
      );
    }
    faces.push(entry.trim());
  }
  return faces;
}

function trimOptionalString(raw: unknown): string | undefined {
  if (typeof raw !== 'string') {
    return undefined;
  }
  const trimmed = raw.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

interface ParsedSavedAssetRefs {
  faceAssetIds?: string[];
  brandPhotoIds?: string[];
  logoAssetId?: string;
  screenshotAssetId?: string;
}

function parseSavedAssetRefs(
  input: GenerateVariantAssetsInput
): ParsedSavedAssetRefs | GenerateVariantsResult {
  const faceAssetIds = parseAssetIdArray(
    input.faceAssetIds,
    'assets.faceAssetIds'
  );
  if (isErrorResult(faceAssetIds)) return faceAssetIds;

  const brandPhotoIds = parseAssetIdArray(
    input.brandPhotoIds,
    'assets.brandPhotoIds'
  );
  if (isErrorResult(brandPhotoIds)) return brandPhotoIds;

  const logoAssetId = parseOptionalAssetId(
    input.logoAssetId,
    'assets.logoAssetId'
  );
  if (isErrorResult(logoAssetId)) return logoAssetId;

  const screenshotAssetId = parseOptionalAssetId(
    input.screenshotAssetId,
    'assets.screenshotAssetId'
  );
  if (isErrorResult(screenshotAssetId)) return screenshotAssetId;

  return {
    ...(faceAssetIds !== undefined ? { faceAssetIds } : {}),
    ...(brandPhotoIds !== undefined ? { brandPhotoIds } : {}),
    ...(logoAssetId !== undefined ? { logoAssetId } : {}),
    ...(screenshotAssetId !== undefined ? { screenshotAssetId } : {}),
  };
}

function assembleValidatedAssets(params: {
  faces: string[];
  faceAssetIds: string[];
  brandPhotoIds: string[];
  avatarId?: string;
  avatarPhotoId?: string;
  avatarModifiers?: AvatarModifierToken[];
  expression?: ExpressionTag;
  logo?: string;
  logoAssetId?: string;
  screenshot?: string;
  screenshotAssetId?: string;
  inspire?: string;
}): ValidatedVariantAssets {
  return {
    faces: params.faces,
    ...(params.faceAssetIds.length > 0
      ? { faceAssetIds: params.faceAssetIds }
      : {}),
    ...(params.brandPhotoIds.length > 0
      ? { brandPhotoIds: params.brandPhotoIds }
      : {}),
    ...(params.avatarId ? { avatarId: params.avatarId } : {}),
    ...(params.avatarPhotoId ? { avatarPhotoId: params.avatarPhotoId } : {}),
    ...(params.avatarModifiers?.length
      ? { avatarModifiers: params.avatarModifiers }
      : {}),
    ...(params.expression ? { expression: params.expression } : {}),
    ...(params.logo ? { logo: params.logo } : {}),
    ...(params.logoAssetId ? { logoAssetId: params.logoAssetId } : {}),
    ...(params.screenshot ? { screenshot: params.screenshot } : {}),
    ...(params.screenshotAssetId
      ? { screenshotAssetId: params.screenshotAssetId }
      : {}),
    ...(params.inspire ? { inspire: params.inspire } : {}),
  };
}

function validateVariantAssets(
  rawAssets: unknown,
  layered: boolean
): ValidatedVariantAssets | undefined | GenerateVariantsResult {
  if (rawAssets === undefined || rawAssets === null) {
    return undefined;
  }
  if (typeof rawAssets !== 'object' || Array.isArray(rawAssets)) {
    return invalidAssetsError('assets must be an object');
  }
  const input = rawAssets as GenerateVariantAssetsInput;
  const faces = parseInlineFaces(input.faces);
  if (isErrorResult(faces)) return faces;

  const savedRefs = parseSavedAssetRefs(input);
  if (isErrorResult(savedRefs)) return savedRefs;

  const avatarId = parseOptionalAvatarId(input.avatarId);
  if (isErrorResult(avatarId)) return avatarId;

  const avatarPhotoId = parseOptionalAssetId(
    input.avatarPhotoId,
    'assets.avatarPhotoId'
  );
  if (isErrorResult(avatarPhotoId)) return avatarPhotoId;
  if (avatarPhotoId && !avatarId) {
    return invalidAssetsError('assets.avatarPhotoId requires assets.avatarId');
  }

  const avatarModifiers = parseOptionalAvatarModifiers(
    input.avatarModifiers,
    avatarId
  );
  if (isErrorResult(avatarModifiers)) return avatarModifiers;

  const expression = parseOptionalExpression(input.expression, avatarId);
  if (isErrorResult(expression)) return expression;

  const logo = trimOptionalString(input.logo);
  const screenshot = trimOptionalString(input.screenshot);
  const inspire = trimOptionalString(input.inspire);

  if (logo && savedRefs.logoAssetId) {
    return invalidAssetsError(
      'Cannot specify both assets.logo and assets.logoAssetId'
    );
  }
  if (screenshot && savedRefs.screenshotAssetId) {
    return invalidAssetsError(
      'Cannot specify both assets.screenshot and assets.screenshotAssetId'
    );
  }

  const savedCheck = validateSavedAssetIds({
    inlineFaceCount: faces.length,
    ...savedRefs,
  });
  if (!savedCheck.ok) {
    return invalidAssetsError(savedCheck.error, savedCheck.code);
  }

  const explicitFaceCount =
    faces.length +
    savedCheck.faceAssetIds.length +
    savedCheck.brandPhotoIds.length;
  if (avatarId && explicitFaceCount >= MAX_COMBINED_FACE_REFS) {
    return invalidAssetsError(
      `Cannot combine a face avatar when ${MAX_COMBINED_FACE_REFS} face references are already attached.`
    );
  }

  const hasLayeredOnlyAsset = Boolean(
    logo ??
      savedCheck.logoAssetId ??
      screenshot ??
      savedCheck.screenshotAssetId ??
      inspire
  );
  if (!layered && hasLayeredOnlyAsset) {
    return invalidAssetsError(
      'logo, screenshot, and inspire assets require layered: true; only face references are supported in flat mode'
    );
  }

  const hasAnyAsset =
    faces.length > 0 ||
    savedCheck.faceAssetIds.length > 0 ||
    savedCheck.brandPhotoIds.length > 0 ||
    Boolean(avatarId) ||
    hasLayeredOnlyAsset;
  if (!hasAnyAsset) {
    return undefined;
  }

  return assembleValidatedAssets({
    faces,
    faceAssetIds: savedCheck.faceAssetIds,
    brandPhotoIds: savedCheck.brandPhotoIds,
    ...(avatarId ? { avatarId } : {}),
    ...(avatarPhotoId ? { avatarPhotoId } : {}),
    ...(avatarModifiers ? { avatarModifiers } : {}),
    ...(expression ? { expression } : {}),
    ...(logo ? { logo } : {}),
    ...(savedCheck.logoAssetId ? { logoAssetId: savedCheck.logoAssetId } : {}),
    ...(screenshot ? { screenshot } : {}),
    ...(savedCheck.screenshotAssetId
      ? { screenshotAssetId: savedCheck.screenshotAssetId }
      : {}),
    ...(inspire ? { inspire } : {}),
  });
}

function validateVariantInput(
  raw: GenerateVariantsInput
): ValidatedVariantsInput | GenerateVariantsResult {
  const prompt = typeof raw.prompt === 'string' ? raw.prompt.trim() : '';
  if (prompt.length === 0 || prompt.length > MAX_PROMPT_LENGTH) {
    return errorResult(
      400,
      'INVALID_PROMPT',
      `Prompt must be between 1 and ${MAX_PROMPT_LENGTH} characters`
    );
  }

  const variantsRaw = raw.variants === undefined ? 1 : Number(raw.variants);
  if (
    !Number.isInteger(variantsRaw) ||
    variantsRaw < MIN_VARIANTS ||
    variantsRaw > MAX_VARIANTS
  ) {
    return errorResult(
      400,
      'INVALID_VARIANTS',
      `variants must be an integer between ${MIN_VARIANTS} and ${MAX_VARIANTS}`
    );
  }

  const tierCheck = validateModelTier(raw.tier, 'generate');
  if (!tierCheck.ok) {
    return errorResult(400, tierCheck.code, tierCheck.error);
  }
  const tierRaw = tierCheck.tier;

  const styleRaw =
    raw.style === undefined ? 'bold' : String(raw.style).toLowerCase();
  if (!(VALID_STYLES as readonly string[]).includes(styleRaw)) {
    return errorResult(
      400,
      'INVALID_STYLE',
      `style must be one of: ${VALID_STYLES.join(', ')}`
    );
  }

  const projectId =
    typeof raw.projectId === 'string' && raw.projectId.trim().length > 0
      ? raw.projectId.trim()
      : undefined;

  let brandKit: string | boolean | undefined;
  if (typeof raw.brandKit === 'boolean') {
    brandKit = raw.brandKit;
  } else if (
    typeof raw.brandKit === 'string' &&
    raw.brandKit.trim().length > 0
  ) {
    brandKit = raw.brandKit.trim();
  }

  // Raw API defaults layered=false for Google AIP-180 backward compatibility;
  // Web UI and CLI explicitly pass layered=true by default.
  if (raw.layered !== undefined && typeof raw.layered !== 'boolean') {
    return errorResult(400, 'INVALID_INPUT', 'layered must be a boolean');
  }
  const layered = raw.layered === true;

  if (raw.persist !== undefined && typeof raw.persist !== 'boolean') {
    return errorResult(
      HTTP_BAD_REQUEST,
      'INVALID_INPUT',
      'persist must be a boolean'
    );
  }
  const persist = raw.persist !== false;

  let headline: string | undefined;
  if (raw.headline !== undefined) {
    if (typeof raw.headline !== 'string') {
      return errorResult(400, 'INVALID_HEADLINE', 'headline must be a string');
    }
    const trimmed = raw.headline.trim();
    if (trimmed.length > MAX_HEADLINE_LENGTH) {
      return errorResult(
        400,
        'INVALID_HEADLINE',
        `headline must be at most ${MAX_HEADLINE_LENGTH} characters`
      );
    }
    if (trimmed.length > 0) {
      headline = trimmed;
    }
  }

  const assetsResult = validateVariantAssets(raw.assets, layered);
  if (assetsResult && 'statusCode' in assetsResult) {
    return assetsResult;
  }
  const assets = assetsResult;

  const noText = raw.noText === true;
  return {
    prompt,
    variants: variantsRaw,
    tier: tierRaw as 'flash' | 'standard' | 'pro',
    style: styleRaw,
    ...(projectId !== undefined ? { projectId } : {}),
    ...(brandKit !== undefined ? { brandKit } : {}),
    layered,
    persist,
    ...(headline !== undefined ? { headline } : {}),
    ...(noText ? { noText: true } : {}),
    ...(assets !== undefined ? { assets } : {}),
  };
}

function extractBrandContextFromKit(
  kit: BrandKitState,
  selector: string | boolean
): BrandPromptContext | null {
  const styles = Array.isArray(kit.styles) ? kit.styles : [];
  const palettes = Array.isArray(kit.colorPalettes) ? kit.colorPalettes : [];
  const fonts = Array.isArray(kit.fonts) ? kit.fonts : [];
  const voice = kit.brandVoice;

  const isExplicitNamed =
    typeof selector === 'string' &&
    selector !== 'auto' &&
    selector !== 'default';

  const matchedStyle = isExplicitNamed
    ? styles.find(
        s =>
          String((s as Record<string, unknown>).id ?? '') === selector ||
          String((s as Record<string, unknown>).name ?? '').toLowerCase() ===
            selector.toLowerCase()
      )
    : styles[0];

  const matchedPalette = isExplicitNamed
    ? palettes.find(
        p =>
          String(p.id ?? '') === selector ||
          String(p.name ?? '').toLowerCase() === selector.toLowerCase()
      )
    : (palettes.find(p => p.isPrimary === true) ?? palettes[0]);

  if (isExplicitNamed && !matchedStyle && !matchedPalette) {
    return null;
  }

  const colors = Array.isArray(
    (matchedPalette as { colors?: Array<{ hex?: string }> } | undefined)?.colors
  )
    ? ((matchedPalette as { colors: Array<{ hex?: string }> }).colors ?? [])
    : [];

  const schemeColors = Array.isArray(matchedStyle?.colorScheme)
    ? matchedStyle.colorScheme
    : [];

  const primaryColor = colors[0]?.hex ?? schemeColors[0] ?? null;
  const secondaryColor = colors[1]?.hex ?? schemeColors[1] ?? null;

  const headingFont = fonts.find(
    f => (f as Record<string, unknown>).role === 'heading'
  );
  const fontFamily =
    matchedStyle?.fontPairing?.heading ??
    (typeof (headingFont as Record<string, unknown> | undefined)?.fontFamily ===
    'string'
      ? String((headingFont as Record<string, unknown>).fontFamily)
      : null);

  const tone = voice && typeof voice.tone === 'string' ? voice.tone : null;
  const styleNotes =
    voice && typeof voice.description === 'string' ? voice.description : null;

  const ctx: BrandPromptContext = {
    ...(primaryColor ? { primaryColor } : {}),
    ...(secondaryColor ? { secondaryColor } : {}),
    ...(fontFamily ? { fontFamily } : {}),
    ...(tone ? { tone } : {}),
    ...(styleNotes ? { styleNotes } : {}),
  };

  return Object.keys(ctx).length > 0 ? ctx : null;
}

async function defaultResolveBrandContext(
  userId: string,
  selector: string | boolean
): Promise<BrandPromptContext | null> {
  const kit = await getBrandKitService().getBrandKit(userId);
  return extractBrandContextFromKit(kit, selector);
}

async function defaultGenerateSingleVariant(params: {
  prompt: string;
  style: string;
  tier: 'flash' | 'standard' | 'pro';
  variantIndex: number;
  referenceImages?: string[];
  textFree?: boolean;
}): Promise<string> {
  const provider = getProviderForTier(params.tier);
  const model = resolveModelFromTier(params.tier, 'generate');

  let urls: string[];
  if (provider === 'comet') {
    urls = await cometService.generateImages(params.prompt, params.style);
  } else if (provider === 'zenmux') {
    urls = await zenmuxService.generateImages(params.prompt, params.style);
  } else {
    urls = await openRouterService.generateImages(
      params.prompt,
      model ?? undefined,
      params.style,
      params.referenceImages?.length || params.textFree
        ? {
            referenceImages: params.referenceImages,
            textFree: params.textFree,
          }
        : undefined
    );
  }

  const first = urls[0];
  if (!first) {
    throw new Error('AI provider returned no image');
  }
  return first;
}

function buildAssetFingerprint(
  assets: ValidatedVariantAssets | undefined
): Record<string, unknown> | null {
  if (!assets) {
    return null;
  }
  return {
    faces: assets.faces.map(sha256Short),
    ...(assets.faceAssetIds?.length
      ? { faceAssetIds: assets.faceAssetIds }
      : {}),
    ...(assets.brandPhotoIds?.length
      ? { brandPhotoIds: assets.brandPhotoIds }
      : {}),
    ...(assets.avatarId ? { avatarId: assets.avatarId } : {}),
    ...(assets.avatarPhotoId ? { avatarPhotoId: assets.avatarPhotoId } : {}),
    ...(assets.avatarModifiers?.length
      ? { avatarModifiers: assets.avatarModifiers }
      : {}),
    ...(assets.expression ? { expression: assets.expression } : {}),
    logo: assets.logo ? sha256Short(assets.logo) : null,
    ...(assets.logoAssetId ? { logoAssetId: assets.logoAssetId } : {}),
    screenshot: assets.screenshot ? sha256Short(assets.screenshot) : null,
    ...(assets.screenshotAssetId
      ? { screenshotAssetId: assets.screenshotAssetId }
      : {}),
    inspire: assets.inspire ? sha256Short(assets.inspire) : null,
  };
}

export function buildPayloadFingerprint(input: ValidatedVariantsInput): string {
  const assetHashes = buildAssetFingerprint(input.assets);

  return crypto
    .createHash('sha256')
    .update(
      JSON.stringify({
        prompt: input.prompt,
        variants: input.variants,
        tier: input.tier,
        style: input.style,
        projectId: input.projectId ?? null,
        brandKit: input.brandKit ?? null,
        layered: Boolean(input.layered),
        headline: input.headline ?? null,
        ...(input.persist === false ? { persist: false } : {}),
        assets: assetHashes,
      })
    )
    .digest('hex');
}

async function resolveExistingProjectId(
  userId: string,
  explicitProjectId?: string
): Promise<{ found: boolean; projectId: string | null }> {
  const prisma = getPrisma();
  if (explicitProjectId) {
    const owned = await prisma.project.findFirst({
      where: { id: explicitProjectId, userId },
      select: { id: true },
    });
    return { found: Boolean(owned), projectId: owned?.id ?? null };
  }

  const existing = await prisma.project.findFirst({
    where: { userId, name: DEFAULT_PROJECT_NAME },
    select: { id: true },
  });
  return { found: true, projectId: existing?.id ?? null };
}

async function createDefaultProject(userId: string): Promise<string> {
  const prisma = getPrisma();
  const created = await prisma.project.create({
    data: {
      id: uuidv4(),
      name: DEFAULT_PROJECT_NAME,
      description: 'Auto-created project for AI-generated thumbnails',
      userId,
      updatedAt: new Date(),
    },
    select: { id: true },
  });
  return created.id;
}

function detectRasterMime(buffer: Buffer): string {
  if (
    buffer.length >= 3 &&
    buffer[0] === 0xff &&
    buffer[1] === 0xd8 &&
    buffer[2] === 0xff
  ) {
    return 'image/jpeg';
  }
  if (
    buffer.length >= 12 &&
    buffer.subarray(0, 4).toString('ascii') === 'RIFF' &&
    buffer.subarray(8, 12).toString('ascii') === 'WEBP'
  ) {
    return 'image/webp';
  }
  if (
    buffer.length >= 4 &&
    buffer.subarray(0, 4).toString('ascii') === 'GIF8'
  ) {
    return 'image/gif';
  }
  return 'image/png';
}

async function tryUploadBufferWithFallback(
  buffer: Buffer,
  fileName: string,
  inlineFallback: string
): Promise<{ imageUrl: string; publicId?: string }> {
  const storage = getStorageService();
  try {
    const available =
      typeof storage.isAvailable === 'function'
        ? await storage.isAvailable()
        : true;
    if (!available) {
      return { imageUrl: inlineFallback };
    }

    const uploaded = await storage.uploadThumbnail(buffer, {
      folder: 'thumpiks/thumbnails',
      tags: ['ai-generated', 'cli'],
      ...(fileName ? { publicId: fileName } : {}),
    });
    return {
      imageUrl: uploaded.secureUrl,
      ...(uploaded.publicId ? { publicId: uploaded.publicId } : {}),
    };
  } catch (err) {
    logger.warn(
      'Variant storage upload failed; preserving inline fallback image',
      {
        fileName,
        error: err instanceof Error ? err.message : String(err),
      }
    );
    return { imageUrl: inlineFallback };
  }
}

async function uploadVariantIfNeeded(
  rawUrl: string,
  fileName: string,
  options?: { preserveInlineFallback?: boolean }
): Promise<{ imageUrl: string; publicId?: string }> {
  // Already persisted on allowlisted Cloudinary CDN
  if (isAllowedRedirectImageUrl(rawUrl)) {
    return { imageUrl: rawUrl };
  }

  if (isDataUri(rawUrl)) {
    if (options?.preserveInlineFallback) {
      return { imageUrl: rawUrl };
    }
    const parsed = parseAndValidateInlineImage(rawUrl);
    const buffer = parsed
      ? parsed.buffer
      : Buffer.from(
          rawUrl.includes(',') ? rawUrl.slice(rawUrl.indexOf(',') + 1) : rawUrl,
          'base64'
        );
    return tryUploadBufferWithFallback(buffer, fileName, rawUrl);
  }

  // Normalize expiring external provider URLs (Replicate/Comet/OpenRouter/ZenMux)
  // to durable Cloudinary storage at generation time so /export always succeeds.
  const fetchedBuffer = await safeFetchBuffer(rawUrl, {
    maxBytes: MAX_PROVIDER_FETCH_BYTES,
    timeoutMs: PROVIDER_FETCH_TIMEOUT_MS,
    maxRedirects: 2,
  });
  const mime = detectRasterMime(fetchedBuffer);
  const inlineFallback = `data:${mime};base64,${fetchedBuffer.toString('base64')}`;
  return tryUploadBufferWithFallback(fetchedBuffer, fileName, inlineFallback);
}

async function runWithConcurrencyLimit<T, R>(
  items: T[],
  limit: number,
  worker: (item: T, index: number) => Promise<R>
): Promise<PromiseSettledResult<R>[]> {
  const results: PromiseSettledResult<R>[] = new Array(items.length);
  let cursor = 0;

  const runners = Array.from(
    { length: Math.min(limit, items.length) },
    async () => {
      while (cursor < items.length) {
        const currentIndex = cursor;
        cursor += 1;
        const item = items[currentIndex]!;
        try {
          const value = await worker(item, currentIndex);
          results[currentIndex] = { status: 'fulfilled', value };
        } catch (reason) {
          results[currentIndex] = { status: 'rejected', reason };
        }
      }
    }
  );

  await Promise.all(runners);
  return results;
}

export function buildLayeredVariantTitle(
  headline: string,
  archetype: string,
  maxTotalLength = 64
): string {
  const cleanHeadline = headline.replace(/\s+/g, ' ').trim();
  const cleanArchetype = archetype.trim();
  const suffix = cleanArchetype ? ` (${cleanArchetype})` : '';
  if (!cleanHeadline) {
    return cleanArchetype || 'Thumbnail';
  }
  const budget = Math.max(0, maxTotalLength - Array.from(suffix).length);
  if (budget === 0) {
    return Array.from(cleanArchetype || cleanHeadline)
      .slice(0, maxTotalLength)
      .join('');
  }
  const headChars = Array.from(cleanHeadline);
  if (headChars.length <= budget) {
    return `${cleanHeadline}${suffix}`;
  }
  const slice = headChars.slice(0, budget).join('');
  const lastSpace = slice.lastIndexOf(' ');
  const head = (
    lastSpace >= Math.floor(slice.length * 0.4)
      ? slice.slice(0, lastSpace)
      : slice
  ).trim();
  return `${head}${suffix}`;
}

export function buildVariantTitle(
  prompt: string,
  index: number,
  total: number
): string {
  const clean = prompt.replace(/\s+/g, ' ').trim();
  let base = clean;
  if (clean.length > 48) {
    const slice = clean.slice(0, 48);
    const lastSpace = slice.lastIndexOf(' ');
    base = (lastSpace >= 20 ? slice.slice(0, lastSpace) : slice).trim();
  }
  return total > 1 ? `${base} (${index + 1})` : base;
}

async function deleteStorageAssetsBestEffort(
  publicIds: Array<string | undefined>
): Promise<void> {
  const uniqueIds = Array.from(
    new Set(
      publicIds.filter(
        (pid): pid is string => typeof pid === 'string' && pid.length > 0
      )
    )
  );
  if (uniqueIds.length === 0) {
    return;
  }
  const storage = getStorageService();
  await Promise.allSettled(
    uniqueIds.map(publicId =>
      storage.delete(publicId).catch(cleanupErr => {
        logger.warn('Orphan storage cleanup failed after DB error', {
          publicId,
          error:
            cleanupErr instanceof Error
              ? cleanupErr.message
              : String(cleanupErr),
        });
      })
    )
  );
}

async function resolveBufferFromRawImage(
  rawUrl: string
): Promise<Buffer | null> {
  if (isDataUri(rawUrl)) {
    const parsed = parseAndValidateInlineImage(rawUrl);
    if (parsed) return parsed.buffer;
    const body = rawUrl.includes(',')
      ? rawUrl.slice(rawUrl.indexOf(',') + 1)
      : rawUrl;
    return Buffer.from(body, 'base64');
  }
  if (isAllowedRedirectImageUrl(rawUrl) || /^https?:\/\//i.test(rawUrl)) {
    return safeFetchBuffer(rawUrl, {
      maxBytes: MAX_PROVIDER_FETCH_BYTES,
      timeoutMs: PROVIDER_FETCH_TIMEOUT_MS,
      maxRedirects: 2,
    });
  }
  return null;
}

interface ResolvedBatchAssets {
  faceDataUris: string[];
  avatarStartIndex?: number;
  avatarPromptDirectives?: string[];
  logo?: NormalizedUploadedAsset;
  screenshot?: NormalizedUploadedAsset;
  inspireDataUri?: string;
  inspireVideoId?: string;
}

function buildSavedAssetIdsInput(
  assets: ValidatedVariantAssets
): SavedAssetIdsInput | null {
  const hasFaces = (assets.faceAssetIds?.length ?? 0) > 0;
  const hasBrandPhotos = (assets.brandPhotoIds?.length ?? 0) > 0;
  const hasLogo = Boolean(assets.logoAssetId);
  const hasScreenshot = Boolean(assets.screenshotAssetId);

  if (!hasFaces && !hasBrandPhotos && !hasLogo && !hasScreenshot) {
    return null;
  }

  return {
    ...(hasFaces ? { faceAssetIds: assets.faceAssetIds } : {}),
    ...(hasBrandPhotos ? { brandPhotoIds: assets.brandPhotoIds } : {}),
    ...(assets.logoAssetId ? { logoAssetId: assets.logoAssetId } : {}),
    ...(assets.screenshotAssetId
      ? { screenshotAssetId: assets.screenshotAssetId }
      : {}),
  };
}

async function applySavedAssets(
  userId: string,
  savedInput: SavedAssetIdsInput,
  deps: GenerateVariantsDeps,
  out: ResolvedBatchAssets
): Promise<void> {
  const resolveSaved =
    deps.resolveSavedAssets ??
    ((uid: string, req: SavedAssetIdsInput) =>
      getAssetReferenceResolver().resolveSavedAssets(uid, req));
  const resolvedSaved = await resolveSaved(userId, savedInput);
  for (const faceUri of resolvedSaved.faceDataUris) {
    out.faceDataUris.push(faceUri);
  }
  if (resolvedSaved.logo) {
    out.logo = {
      buffer: resolvedSaved.logo.buffer,
      dataUri: resolvedSaved.logo.dataUri,
      mimeType: resolvedSaved.logo.mimeType,
      width: resolvedSaved.logo.width,
      height: resolvedSaved.logo.height,
      wasRasterizedSvg: false,
    };
  } else if (resolvedSaved.logoDataUri) {
    out.logo = await sanitizeAndRasterizeUploadedAsset(
      resolvedSaved.logoDataUri,
      'logo'
    );
  }
  if (resolvedSaved.screenshot) {
    out.screenshot = {
      buffer: resolvedSaved.screenshot.buffer,
      dataUri: resolvedSaved.screenshot.dataUri,
      mimeType: resolvedSaved.screenshot.mimeType,
      width: resolvedSaved.screenshot.width,
      height: resolvedSaved.screenshot.height,
      wasRasterizedSvg: false,
    };
  } else if (resolvedSaved.screenshotDataUri) {
    out.screenshot = await sanitizeAndRasterizeUploadedAsset(
      resolvedSaved.screenshotDataUri,
      'screenshot'
    );
  }
}

async function applyAvatarAsset(
  userId: string,
  assets: ValidatedVariantAssets,
  deps: GenerateVariantsDeps,
  out: ResolvedBatchAssets
): Promise<void> {
  if (!assets.avatarId) {
    return;
  }
  const remainingAvatarSlots = MAX_COMBINED_FACE_REFS - out.faceDataUris.length;
  if (remainingAvatarSlots <= 0) {
    throw new FaceAvatarValidationError(
      `Cannot combine a face avatar when ${MAX_COMBINED_FACE_REFS} face references are already attached.`,
      'INVALID_ASSETS'
    );
  }
  const startRefIndex = out.faceDataUris.length + 1;
  const resolveAvatar =
    deps.resolveAvatar ??
    ((
      uid: string,
      aid: string,
      expr?: ExpressionTag,
      max?: number,
      opts?: {
        photoId?: string | undefined;
        modifiers?: readonly AvatarModifierToken[] | undefined;
        startRefIndex?: number | undefined;
      }
    ) =>
      getFaceAvatarService().resolveAvatarForGeneration(
        uid,
        aid,
        expr,
        max,
        opts
      ));
  const hasResolveOpts =
    Boolean(assets.avatarPhotoId) ||
    Boolean(assets.avatarModifiers && assets.avatarModifiers.length > 0) ||
    startRefIndex > 1;
  const resolvedAvatar = hasResolveOpts
    ? await resolveAvatar(
        userId,
        assets.avatarId,
        assets.expression,
        remainingAvatarSlots,
        {
          ...(assets.avatarPhotoId ? { photoId: assets.avatarPhotoId } : {}),
          ...(assets.avatarModifiers && assets.avatarModifiers.length > 0
            ? { modifiers: assets.avatarModifiers }
            : {}),
          ...(startRefIndex > 1 ? { startRefIndex } : {}),
        }
      )
    : await resolveAvatar(
        userId,
        assets.avatarId,
        assets.expression,
        remainingAvatarSlots
      );
  const usableFaceUris = resolvedAvatar.faceDataUris
    .filter(uri => typeof uri === 'string' && uri.trim().length > 0)
    .slice(0, remainingAvatarSlots);
  if (usableFaceUris.length === 0) {
    throw new FaceAvatarValidationError(
      'Selected face avatar has no photos. Add at least one photo first.',
      'AVATAR_EMPTY'
    );
  }
  out.avatarStartIndex = out.faceDataUris.length + 1;
  for (const faceUri of usableFaceUris) {
    out.faceDataUris.push(faceUri);
  }
  if (resolvedAvatar.promptDirectives.length > 0) {
    out.avatarPromptDirectives = resolvedAvatar.promptDirectives;
  }
}

async function resolveTypedAssets(
  userId: string,
  assets: ValidatedVariantAssets | undefined,
  deps: GenerateVariantsDeps
): Promise<ResolvedBatchAssets> {
  const out: ResolvedBatchAssets = { faceDataUris: [] };
  if (!assets) return out;

  for (const faceRaw of assets.faces) {
    const normalized = await sanitizeAndRasterizeUploadedAsset(faceRaw, 'face');
    out.faceDataUris.push(normalized.dataUri);
  }

  const savedInput = buildSavedAssetIdsInput(assets);
  if (savedInput) {
    await applySavedAssets(userId, savedInput, deps, out);
  }

  if (assets.avatarId) {
    await applyAvatarAsset(userId, assets, deps, out);
  }

  if (assets.logo) {
    out.logo = await sanitizeAndRasterizeUploadedAsset(assets.logo, 'logo');
  }

  if (assets.screenshot) {
    out.screenshot = await sanitizeAndRasterizeUploadedAsset(
      assets.screenshot,
      'screenshot'
    );
  }

  if (assets.inspire) {
    if (isDataUri(assets.inspire)) {
      const normalized = await sanitizeAndRasterizeUploadedAsset(
        assets.inspire,
        'inspire'
      );
      out.inspireDataUri = normalized.dataUri;
    } else {
      const ytFetch = deps.fetchYouTubeInspire ?? fetchYouTubeInspireImage;
      const yt = await ytFetch(assets.inspire);
      out.inspireDataUri = yt.dataUri;
      out.inspireVideoId = yt.videoId;
    }
  }

  return out;
}

export function checkScreenshotLegibilityWarning(
  width: number,
  height: number
): string | null {
  if (
    !Number.isFinite(width) ||
    !Number.isFinite(height) ||
    height <= 0 ||
    width <= 0
  ) {
    return null;
  }
  const ratio = width / height;
  if (ratio > 2.5) {
    return `Screenshot aspect ratio (${ratio.toFixed(2)}:1) exceeds 2.5:1; it may be unreadable at 168x94 mobile scale. Crop to a taller focused widget (<= 2.5:1).`;
  }
  if (ratio < 0.4) {
    return `Screenshot aspect ratio (${ratio.toFixed(2)}:1) is very tall/narrow; it may be unreadable at 168x94 mobile scale. Crop to a wider focused region (>= 0.4:1).`;
  }
  return null;
}

async function persistSingleVariant(params: {
  userId: string;
  projectId: string | null;
  persist?: boolean;
  title: string;
  prompt: string;
  style: string;
  tier: string;
  variationNumber: number;
  rawImageUrl: string;
  layered?: boolean;
  noText?: boolean;
  bet?: PlannedBet;
  plannerFallback?: boolean;
  plannerFallbackReason?: string;
  plannerModel?: string;
  logoAsset?: NormalizedUploadedAsset;
  logoUrl?: string;
  screenshotAsset?: NormalizedUploadedAsset;
  screenshotUrl?: string;
  inspireVideoId?: string;
  renderPreview?: typeof renderLayeredPreviewPng;
  detectFaces?: (imageBase64: string) => Promise<BoxRect[]>;
  extractForegroundMatte?: typeof extractForegroundSubjectMatte;
}): Promise<GeneratedVariantSummary> {
  const prisma = getPrisma();
  const shouldPersist = params.persist !== false;

  const cleanupIds: Array<string | undefined> = [];
  let basePlateUrl: string | undefined;
  let plateWatermarked = false;
  let canvasDocument: ReturnType<typeof buildLayeredCanvasDocument> | undefined;
  let detectedFaceBoxes: BoxRect[] = [];
  let resolvedTextLane: string | undefined;
  let previewSourceUrl = params.rawImageUrl;
  let foregroundMatteUrl: string | undefined;
  let foregroundMattePlateHash: string | undefined;
  let foregroundMatteBuffer: Buffer | undefined;

  try {
    if (params.layered && params.bet) {
      // 1. Resolve the CLEAN base plate buffer BEFORE watermarking the plate
      //    so preview compositing happens strictly on clean pixels (single watermark pass).
      let cleanBasePlateBuffer: Buffer | null = null;
      try {
        cleanBasePlateBuffer = await resolveBufferFromRawImage(
          params.rawImageUrl
        );
      } catch (bufErr) {
        logger.warn(
          'Could not resolve clean base plate buffer before watermarking',
          {
            userId: params.userId,
            error: bufErr instanceof Error ? bufErr.message : String(bufErr),
          }
        );
      }

      const cleanPlateDataUri = cleanBasePlateBuffer
        ? `data:${detectRasterMime(cleanBasePlateBuffer)};base64,${cleanBasePlateBuffer.toString('base64')}`
        : null;
      const plateWmInput =
        isDataUri(params.rawImageUrl) ||
        isAllowedRedirectImageUrl(params.rawImageUrl) ||
        !cleanPlateDataUri
          ? params.rawImageUrl
          : cleanPlateDataUri;

      // 2. Watermark/upload base plate CONCURRENTLY with best-effort post-plate face detection
      //    so face detection latency overlaps with storage I/O instead of blocking sequentially.
      const detectFacesTask: Promise<BoxRect[]> = cleanPlateDataUri
        ? (async () => {
            try {
              const detector =
                params.detectFaces ??
                (b64 => openRouterService.detectFaceRegions(b64));
              const faces = await detector(cleanPlateDataUri);
              return sanitizeFaceBoxList(faces);
            } catch (faceErr) {
              logger.warn(
                'Post-plate face detection failed; using lane defaults',
                {
                  userId: params.userId,
                  error:
                    faceErr instanceof Error
                      ? faceErr.message
                      : String(faceErr),
                }
              );
              return [];
            }
          })()
        : Promise.resolve([]);

      const uploadPlateTask = shouldPersist
        ? (async () => {
            const plateWm = await watermarkImageUrls(
              params.userId,
              [plateWmInput],
              {
                skipCleanOriginalUpload: true,
              }
            );
            const wmFlag = Boolean(plateWm.watermarked);
            const plateCandidate = plateWm.displayUrls[0] ?? plateWmInput;
            cleanupIds.push(plateWm.displayPublicIds?.[0]);

            const plateUpload = await uploadVariantIfNeeded(
              plateCandidate,
              `plate-${uuidv4()}`,
              {
                preserveInlineFallback: wmFlag && isDataUri(plateCandidate),
              }
            );
            cleanupIds.push(plateUpload.publicId);
            return { plateUpload, wmFlag };
          })()
        : Promise.resolve({
            plateUpload: { imageUrl: 'ephemeral://plate' },
            wmFlag: false,
          });

      const [{ plateUpload, wmFlag }, facesResult] = await Promise.all([
        uploadPlateTask,
        detectFacesTask,
      ]);
      plateWatermarked = wmFlag;
      basePlateUrl = plateUpload.imageUrl;
      detectedFaceBoxes = facesResult;

      // 2b. Optional lazy foreground subject matting when planner chose behind-subject depth
      if (
        params.bet.typographyDna?.textDepth === 'behind-subject' &&
        cleanBasePlateBuffer &&
        (params.extractForegroundMatte || falService.isConfigured())
      ) {
        try {
          const matteFn =
            params.extractForegroundMatte ?? extractForegroundSubjectMatte;
          const matte = await matteFn({
            basePlateBuffer: cleanBasePlateBuffer,
            cacheScope: params.userId,
          });
          const fgUpload = shouldPersist
            ? await uploadVariantIfNeeded(
                `data:image/png;base64,${matte.cutoutBuffer.toString('base64')}`,
                `fg-matte-${uuidv4()}`
              )
            : { imageUrl: 'ephemeral://fg-matte', publicId: undefined };
          cleanupIds.push(fgUpload.publicId);
          // Only persist non-inline URLs into Postgres JSONB (never bloat DB rows during storage outages).
          if (!isDataUri(fgUpload.imageUrl)) {
            foregroundMatteUrl = fgUpload.imageUrl;
            foregroundMattePlateHash = matte.plateHash;
          }
          foregroundMatteBuffer = matte.cutoutBuffer;
        } catch (matteErr) {
          logger.warn(
            'Foreground subject matting failed during generation; degrading textDepth to front',
            {
              userId: params.userId,
              error:
                matteErr instanceof Error ? matteErr.message : String(matteErr),
            }
          );
        }
      }

      canvasDocument = buildLayeredCanvasDocument({
        bet: params.bet,
        basePlateUrl,
        ...(params.screenshotUrl
          ? { screenshotUrl: params.screenshotUrl }
          : {}),
        ...(params.logoUrl ? { logoUrl: params.logoUrl } : {}),
        ...(params.logoAsset && params.logoAsset.height > 0
          ? {
              logoAspectRatio: params.logoAsset.width / params.logoAsset.height,
            }
          : {}),
        ...(params.screenshotAsset && params.screenshotAsset.height > 0
          ? {
              screenshotAspectRatio:
                params.screenshotAsset.width / params.screenshotAsset.height,
            }
          : {}),
        ...(detectedFaceBoxes.length > 0
          ? { faceBoxes: detectedFaceBoxes }
          : {}),
        ...(foregroundMatteUrl
          ? {
              foregroundSubjectUrl: foregroundMatteUrl,
              ...(foregroundMattePlateHash
                ? { foregroundPlateHash: foregroundMattePlateHash }
                : {}),
            }
          : { textDepthOverride: 'front' as const }),
      });

      // Readability occlusion guard: auto-downgrade if empty, full-frame, or >30% occluded
      let activeFgBuffer: Buffer | undefined;
      if (foregroundMatteBuffer) {
        try {
          const metrics = await measureHeadlineSubjectOcclusion(
            canvasDocument,
            foregroundMatteBuffer
          );
          if (
            metrics.subjectCoverageRatio < 0.03 ||
            metrics.subjectCoverageRatio > 0.92 ||
            metrics.totalOverlapRatio > 0.3
          ) {
            logger.info(
              'Auto-depth downgraded to front by readability occlusion guard',
              {
                userId: params.userId,
                subjectCoverageRatio: Number(
                  metrics.subjectCoverageRatio.toFixed(3)
                ),
                totalOverlapRatio: Number(metrics.totalOverlapRatio.toFixed(3)),
              }
            );
            const hl = canvasDocument.layers.find(
              l => (l as { id?: string }).id === 'headline-text'
            ) as { textDepth?: string } | undefined;
            if (hl) hl.textDepth = 'front';
            const fg = canvasDocument.layers.find(
              l => (l as { id?: string }).id === 'foreground-subject'
            ) as { visible?: boolean } | undefined;
            if (fg) fg.visible = false;
          } else {
            activeFgBuffer = foregroundMatteBuffer;
          }
        } catch (occErr) {
          logger.warn(
            'Occlusion check failed; downgrading textDepth to front',
            {
              userId: params.userId,
              error: occErr instanceof Error ? occErr.message : String(occErr),
            }
          );
          const hl = canvasDocument.layers.find(
            l => (l as { id?: string }).id === 'headline-text'
          ) as { textDepth?: string } | undefined;
          if (hl) hl.textDepth = 'front';
          const fg = canvasDocument.layers.find(
            l => (l as { id?: string }).id === 'foreground-subject'
          ) as { visible?: boolean } | undefined;
          if (fg) fg.visible = false;
        }
      }

      const scrimLayer = canvasDocument.layers.find(
        l => (l as { id?: string }).id === 'adaptive-scrim'
      ) as { scrimConfig?: { direction?: string } } | undefined;
      const dirToLane: Record<string, string> = {
        left: 'left-third',
        right: 'right-third',
        top: 'top-band',
        bottom: 'bottom-band',
      };
      resolvedTextLane =
        (scrimLayer?.scrimConfig?.direction &&
          dirToLane[scrimLayer.scrimConfig.direction]) ||
        params.bet.textLane;

      // 3. Render deterministic preview PNG from the CLEAN base plate buffer
      try {
        if (cleanBasePlateBuffer) {
          const renderer = params.renderPreview ?? renderLayeredPreviewPng;
          const compositedPng = await renderer({
            basePlateBuffer: cleanBasePlateBuffer,
            doc: canvasDocument,
            ...(params.screenshotAsset
              ? { screenshotBuffer: params.screenshotAsset.buffer }
              : {}),
            ...(params.logoAsset
              ? { logoBuffer: params.logoAsset.buffer }
              : {}),
            ...(activeFgBuffer
              ? { foregroundSubjectBuffer: activeFgBuffer }
              : {}),
          });
          previewSourceUrl = `data:image/png;base64,${compositedPng.toString('base64')}`;
        } else {
          previewSourceUrl = plateWmInput;
        }
      } catch (renderErr) {
        logger.warn(
          'Layered preview compositing failed; falling back to clean base plate for single-pass watermarking',
          {
            userId: params.userId,
            error:
              renderErr instanceof Error
                ? renderErr.message
                : String(renderErr),
          }
        );
        // Use clean plate (never watermarked plate) so final watermarkImageUrls
        // watermarks once and preserves a clean originalImageUrl.
        previewSourceUrl = plateWmInput;
      }
    }

    const wmResult = shouldPersist
      ? await watermarkImageUrls(params.userId, [previewSourceUrl])
      : await watermarkImageUrls(params.userId, [previewSourceUrl], {
          skipCleanOriginalUpload: true,
        });
    const displayCandidate = wmResult.displayUrls[0] ?? previewSourceUrl;
    const originalCandidate = wmResult.originalUrls[0];
    const wmDisplayPublicId = wmResult.displayPublicIds?.[0] || undefined;
    const cleanOriginalPublicId = wmResult.watermarked
      ? wmResult.originalPublicIds?.[0] || undefined
      : undefined;
    cleanupIds.push(wmDisplayPublicId, cleanOriginalPublicId);

    const uploaded = await uploadVariantIfNeeded(
      displayCandidate,
      `variant-${uuidv4()}`,
      {
        preserveInlineFallback:
          wmResult.watermarked && isDataUri(displayCandidate),
      }
    );
    const displayPublicId = uploaded.publicId ?? wmDisplayPublicId;
    cleanupIds.push(uploaded.publicId, displayPublicId);

    const variantMetadata =
      params.layered && params.bet
        ? {
            layered: true,
            archetype: params.bet.archetype,
            textLane: resolvedTextLane ?? params.bet.textLane,
            headline: params.bet.headline,
            ...(params.bet.typographyDna?.textMode === 'none'
              ? { noText: true }
              : {}),
          }
        : params.noText
          ? { noText: true }
          : {};

    if (!shouldPersist) {
      const ephemeralImageUrl = isDataUri(uploaded.imageUrl)
        ? uploaded.imageUrl
        : normalizeThumbnailImageUrl('', uploaded.imageUrl, undefined, 0);
      return {
        id: '',
        title: params.title,
        projectId: null,
        imageUrl: ephemeralImageUrl,
        exportUrl: '',
        studioPath: '',
        studioUrl: '',
        variationNumber: params.variationNumber,
        ...variantMetadata,
      };
    }

    const id = uuidv4();
    const displayImageUrl = isDataUri(uploaded.imageUrl)
      ? `/api/thumbnails/${id}/image`
      : uploaded.imageUrl;

    const parametersPayload = stripNulBytes({
      style: params.style,
      tier: params.tier,
      variation: params.variationNumber,
      aiGenerated: true,
      ...(params.layered && params.bet && canvasDocument
        ? {
            layered: true,
            ...(plateWatermarked ? { plateWatermarked: true } : {}),
            canvasDocument,
            generationManifest: {
              archetype: params.bet.archetype,
              textLane: resolvedTextLane ?? params.bet.textLane,
              textPreset: params.bet.textPreset,
              headline: params.bet.headline,
              ...(params.bet.typographyDna?.textMode === 'none'
                ? { textMode: 'none' }
                : {}),
              palette: params.bet.palette,
              plannerFallback: Boolean(params.plannerFallback),
              ...(params.plannerFallbackReason
                ? { plannerFallbackReason: params.plannerFallbackReason }
                : {}),
              plannerModel: params.plannerModel ?? null,
              hasLogo: Boolean(params.logoUrl),
              hasScreenshot: Boolean(params.screenshotUrl),
              inspireVideoId: params.inspireVideoId ?? null,
              ...(params.bet.assetSlot
                ? { assetSlot: params.bet.assetSlot }
                : {}),
              ...(detectedFaceBoxes.length > 0
                ? { faceBoxes: detectedFaceBoxes }
                : {}),
              ...(foregroundMatteUrl && foregroundMattePlateHash
                ? {
                    foregroundMatteUrl,
                    foregroundMattePlateHash,
                  }
                : {}),
            },
          }
        : {}),
    });

    const saved = await prisma.thumbnail.create({
      data: {
        id,
        title: params.title,
        imageUrl: uploaded.imageUrl,
        displayImageUrl,
        prompt: params.prompt,
        projectId: params.projectId!,
        userId: params.userId,
        parameters: parametersPayload as unknown as Prisma.InputJsonValue,
        ...(displayPublicId ? { storagePublicId: displayPublicId } : {}),
        ...(wmResult.watermarked && originalCandidate
          ? { originalImageUrl: originalCandidate }
          : {}),
        ...(cleanOriginalPublicId
          ? { originalPublicId: cleanOriginalPublicId }
          : {}),
      },
      select: {
        id: true,
        title: true,
        projectId: true,
        displayImageUrl: true,
      },
    });

    // Bump per-user project cache version so project lists/trees reflect new thumbnails
    await bumpUserProjectCacheVersion(
      CacheService.getInstance(),
      params.userId
    ).catch(cacheErr => {
      logger.warn('Failed to bump project cache version after variant create', {
        userId: params.userId,
        error: cacheErr instanceof Error ? cacheErr.message : String(cacheErr),
      });
    });

    const safeImageUrl = normalizeThumbnailImageUrl(
      saved.id,
      saved.displayImageUrl,
      undefined,
      0
    );

    return {
      id: saved.id,
      title: saved.title,
      projectId: saved.projectId,
      imageUrl: safeImageUrl,
      exportUrl: `/api/thumbnails/${encodeURIComponent(saved.id)}/export`,
      studioPath: buildStudioPath(saved.id),
      studioUrl: buildStudioUrl(saved.id),
      ...variantMetadata,
    };
  } catch (persistErr) {
    await deleteStorageAssetsBestEffort(cleanupIds);
    throw persistErr;
  }
}

export async function generateThumbnailVariants(
  userId: string,
  rawInput: GenerateVariantsInput,
  deps: GenerateVariantsDeps = {}
): Promise<GenerateVariantsResult> {
  // 1. Upfront validation (NEVER cached by Idempotency-Key, 0 credits deducted)
  const validated = validateVariantInput(rawInput);
  if ('statusCode' in validated) {
    return validated;
  }

  // 2. Durable atomic claim-first idempotency check
  const hasIdempotencyHeader =
    deps.idempotencyKeyPresent === true || deps.idempotencyKey !== undefined;
  const normalizedKey = hasIdempotencyHeader
    ? normalizeIdempotencyKey(deps.idempotencyKey)
    : null;
  if (hasIdempotencyHeader && !normalizedKey) {
    return errorResult(
      400,
      'INVALID_IDEMPOTENCY_KEY',
      'Idempotency-Key must be a non-empty printable ASCII string up to 255 characters'
    );
  }
  const idemStore = deps.idempotencyStore ?? getSharedApiIdempotencyStore();
  const idemScope: IdempotencyScope | null = normalizedKey
    ? {
        userId,
        route: GENERATE_VARIANTS_ROUTE,
        idempotencyKey: normalizedKey,
      }
    : null;
  let lockToken: string | null = null;

  if (idemScope) {
    const fingerprint = buildPayloadFingerprint(validated);
    const claim = await idemStore.claim(idemScope, fingerprint);
    if (claim.status === 'mismatch') {
      return errorResult(
        422,
        'IDEMPOTENCY_PAYLOAD_MISMATCH',
        'Idempotency-Key was already used with a different request payload'
      );
    }
    if (claim.status === 'in_flight') {
      return errorResult(
        409,
        'IDEMPOTENCY_IN_PROGRESS',
        'A request with this Idempotency-Key is currently in progress'
      );
    }
    if (claim.status === 'completed') {
      return {
        ...claim.result,
        replayed: true,
        headers: {
          ...(claim.result.headers ?? {}),
          'Idempotent-Replayed': 'true',
        },
      };
    }
    if (claim.status === 'refund_pending') {
      return settlePendingRefund(
        userId,
        idemScope,
        claim.lockToken,
        claim.settlement,
        idemStore
      );
    }
    lockToken = claim.lockToken;
  }

  const releaseClaim = async (
    allowChargedAfterFullRefund = false
  ): Promise<void> => {
    if (!idemScope || !lockToken) {
      return;
    }
    const released = await releaseIdempotencyClaimWithRetry(
      idemStore,
      idemScope,
      lockToken,
      allowChargedAfterFullRefund,
      userId
    );
    if (released) {
      lockToken = null;
    }
  };

  let receipt: CreditDeductionReceipt | null = null;
  let enrichedPrompt = validated.prompt;
  let projectId: string | null = null;
  let brandKitApplied = false;
  let brandContext: BrandPromptContext | null = null;
  let resolvedAssets: ResolvedBatchAssets = { faceDataUris: [] };
  let unitCost = 0;

  try {
    // 3. Ownership check for explicit projectId / lookup existing default (never create early)
    if (validated.persist) {
      const projectLookup = await resolveExistingProjectId(
        userId,
        validated.projectId
      );
      if (!projectLookup.found) {
        await releaseClaim();
        return errorResult(
          404,
          'PROJECT_NOT_FOUND',
          'Project not found or access denied'
        );
      }
      projectId = projectLookup.projectId;
    }

    // 3a. Parse optional inline `@slug(param1, param2)` chain from prompt
    let promptForGeneration = validated.prompt;
    let effectiveAssets = validated.assets;
    let matchedInlineChain: ReturnType<typeof parseAvatarChainInPrompt> = null;
    const rawInlineChain = parseAvatarChainInPrompt(validated.prompt);
    if (rawInlineChain) {
      let resolvedChain = rawInlineChain;
      if (!effectiveAssets?.avatarId && !deps.resolveAvatar) {
        try {
          const userAvatars = await getFaceAvatarService().listAvatars(userId);
          resolvedChain =
            parseAvatarChainInPrompt(validated.prompt, userAvatars) ??
            rawInlineChain;
        } catch {
          // Leave rawInlineChain unresolved; fallback strips stray syntax cleanly
        }
      } else if (effectiveAssets?.avatarId) {
        resolvedChain = {
          ...rawInlineChain,
          avatarId: effectiveAssets.avatarId,
        };
      }

      if (resolvedChain.avatarId) {
        matchedInlineChain = resolvedChain;
        // Merge explicit picker modifiers + inline chain modifiers with last-wins per-axis reduction
        const mergedMods = reduceModifierTokens([
          ...(effectiveAssets?.avatarModifiers ?? []),
          ...resolvedChain.modifiers,
        ]).modifiers;
        const nextExpression =
          resolvedChain.expression ?? effectiveAssets?.expression;
        effectiveAssets = {
          ...(effectiveAssets ?? { faces: [] }),
          avatarId: resolvedChain.avatarId,
          ...(nextExpression ? { expression: nextExpression } : {}),
          ...(mergedMods.length > 0 ? { avatarModifiers: mergedMods } : {}),
        };
      }
    }

    // 3b. Validate & normalize typed reference assets BEFORE deducting credits
    if (effectiveAssets) {
      try {
        resolvedAssets = await resolveTypedAssets(
          userId,
          effectiveAssets,
          deps
        );
      } catch (assetErr) {
        if (assetErr instanceof FaceAvatarError) {
          await releaseClaim();
          return errorResult(
            assetErr.statusCode,
            assetErr.code,
            assetErr.message
          );
        }
        if (assetErr instanceof AssetReferenceError) {
          await releaseClaim();
          return errorResult(
            assetErr.statusCode,
            assetErr.code,
            assetErr.message
          );
        }
        if (assetErr instanceof AssetValidationError) {
          await releaseClaim();
          return errorResult(HTTP_BAD_REQUEST, assetErr.code, assetErr.message);
        }
        throw assetErr;
      }
    }

    if (rawInlineChain) {
      if (matchedInlineChain) {
        const avatarRefIndex = resolvedAssets.avatarStartIndex ?? 1;
        promptForGeneration = spliceAvatarChainForGeneration(
          validated.prompt,
          matchedInlineChain,
          `the person from Reference Image ${avatarRefIndex}`
        );
      } else {
        promptForGeneration = spliceAvatarChainForGeneration(
          validated.prompt,
          null
        );
      }
      if (promptForGeneration.trim().length === 0) {
        promptForGeneration = 'Eye-catching YouTube creator thumbnail portrait';
      }
    }

    // 4. Optional Brand Kit resolution BEFORE deducting credits
    if (validated.brandKit !== undefined && validated.brandKit !== false) {
      const resolver = deps.resolveBrandContext ?? defaultResolveBrandContext;
      const isAuto =
        validated.brandKit === 'auto' || validated.brandKit === true;
      const resolved = await resolver(userId, validated.brandKit);

      if (!resolved && !isAuto) {
        await releaseClaim();
        return errorResult(
          400,
          'BRAND_KIT_NOT_FOUND',
          'Requested brand kit was not found or is empty'
        );
      }

      if (resolved) {
        brandContext = resolved;
        brandKitApplied = true;
      }
    }

    // 5. Atomic upfront credit reservation + transactional 'charged' recovery point
    unitCost =
      deps.unitCost ?? getCreditCostForTier(validated.tier, 'generate');
    const totalCost = unitCost * validated.variants;
    receipt = await chargeCreditsWithIdempotency({
      userId,
      amount: totalCost,
      description: `Variant generation (${validated.variants}x ${validated.tier})`,
      idemScope,
      lockToken,
      idemStore,
    });

    if (!receipt) {
      const available = await getBalance(userId);
      await releaseClaim();
      return errorResult(402, 'INSUFFICIENT_CREDITS', 'Insufficient credits', {
        required: totalCost,
        available,
      });
    }

    enrichedPrompt = buildEnrichedPrompt(
      promptForGeneration,
      brandContext,
      resolvedAssets.avatarPromptDirectives
    );
  } catch (preExecError) {
    if (!receipt) {
      await releaseClaim();
    }
    throw preExecError;
  }

  const totalCost = unitCost * validated.variants;
  const generateFn = deps.generateVariant ?? defaultGenerateSingleVariant;
  const indices = Array.from({ length: validated.variants }, (_, i) => i);

  // 5b. Two-Stage Planner pass (0 extra credits) + upload shared crisp assets
  let plannedBets: PlannedBet[] | undefined;
  let plannerFallback: boolean | undefined;
  let plannerFallbackReason: string | undefined;
  let plannerModel: string | undefined;
  let uploadedLogo: { imageUrl: string; publicId?: string } | undefined;
  let uploadedScreenshot: { imageUrl: string; publicId?: string } | undefined;
  const warnings: string[] = [];

  if (resolvedAssets.screenshot) {
    const shotWarn = checkScreenshotLegibilityWarning(
      resolvedAssets.screenshot.width,
      resolvedAssets.screenshot.height
    );
    if (shotWarn) warnings.push(shotWarn);
  }

  if (validated.layered) {
    try {
      const plannerFn = deps.planBets ?? planThumbnailBets;
      const planResult = await plannerFn({
        prompt: enrichedPrompt,
        style: validated.style,
        variants: validated.variants,
        ...(validated.headline ? { headlineOverride: validated.headline } : {}),
        ...(validated.noText ? { noText: true } : {}),
        brandContext,
        hasFaceRefs: resolvedAssets.faceDataUris.length > 0,
        faceRefCount: resolvedAssets.faceDataUris.length,
        hasLogo: Boolean(resolvedAssets.logo),
        hasScreenshot: Boolean(resolvedAssets.screenshot),
        ...(resolvedAssets.inspireDataUri
          ? { inspireImageDataUri: resolvedAssets.inspireDataUri }
          : {}),
      });
      plannedBets = planResult.bets;
      plannerFallback = planResult.plannerFallback;
      plannerFallbackReason = planResult.plannerFallback
        ? sanitizePlannerFallbackReason(planResult.fallbackReason)
        : undefined;
      plannerModel = planResult.plannerModel;

      if (resolvedAssets.logo) {
        uploadedLogo = validated.persist
          ? await uploadVariantIfNeeded(
              resolvedAssets.logo.dataUri,
              `logo-${uuidv4()}`
            )
          : { imageUrl: 'ephemeral://logo' };
      }
      if (resolvedAssets.screenshot) {
        uploadedScreenshot = validated.persist
          ? await uploadVariantIfNeeded(
              resolvedAssets.screenshot.dataUri,
              `shot-${uuidv4()}`
            )
          : { imageUrl: 'ephemeral://screenshot' };
      }
    } catch (prepError) {
      await deleteStorageAssetsBestEffort([
        uploadedLogo?.publicId,
        uploadedScreenshot?.publicId,
      ]);
      const prepMessage =
        prepError instanceof Error ? prepError.message : String(prepError);
      const refundReason = `Layered preparation failed: ${prepMessage}`;
      const buildPrepResult = (
        refunded: boolean,
        idempotencyStatus?: 'saved' | 'unknown'
      ): GenerateVariantsResult =>
        errorResult(
          502,
          'GENERATION_FAILED',
          'Failed to prepare layered thumbnail generation',
          {
            requested: validated.variants,
            succeeded: 0,
            failed: validated.variants,
            creditsCharged: refunded ? 0 : totalCost,
            creditsRefunded: refunded ? totalCost : 0,
            ...(refunded ? {} : { refundPending: true }),
            ...(idempotencyStatus ? { idempotencyStatus } : {}),
            ...(validated.layered && plannerFallback !== undefined
              ? {
                  plannerFallback,
                  ...(plannerFallbackReason ? { plannerFallbackReason } : {}),
                  ...(plannerModel ? { plannerModel } : {}),
                }
              : {}),
            ...(warnings.length > 0 ? { warnings } : {}),
            errors: [{ index: 0, message: prepMessage }],
          }
        );
      const refundOutcome = await refundFullWithIdempotency({
        userId,
        amount: totalCost,
        reason: refundReason,
        receipt,
        idemScope,
        lockToken,
        idemStore,
        buildPendingResult: () => buildPrepResult(false),
        context: { route: GENERATE_VARIANTS_ROUTE, phase: 'layered-prep' },
      });
      if (refundOutcome.consumedLockToken) {
        lockToken = null;
      }
      return buildPrepResult(
        refundOutcome.refunded,
        refundOutcome.idempotencyStatus
      );
    }
  }

  // Lazy per-batch default project creation (only runs once a variant succeeds)
  let createProjectPromise: Promise<string> | null = null;
  const getOrCreateTargetProjectId = async (): Promise<string> => {
    if (projectId) {
      return projectId;
    }
    if (!createProjectPromise) {
      createProjectPromise = createDefaultProject(userId).then(id => {
        projectId = id;
        return id;
      });
    }
    return createProjectPromise;
  };

  // 6. Bounded parallel fan-out decoupled from client socket close, with
  // fenced lease renewal so long batches never lose their idempotency claim.
  const stopHeartbeat = startIdempotencyHeartbeat(
    userId,
    idemScope,
    lockToken,
    idemStore
  );

  let settled: PromiseSettledResult<GeneratedVariantSummary>[];
  try {
    settled = await runWithConcurrencyLimit(
      indices,
      MAX_CONCURRENT_VARIANTS,
      async (_item, index) => {
        const bet = plannedBets?.[index];
        const renderPrompt =
          validated.layered && bet
            ? appendMissingAvatarDirectives(
                bet.scenePrompt,
                resolvedAssets.avatarPromptDirectives
              )
            : enrichedPrompt;
        const rawImageUrl = await generateFn({
          prompt: renderPrompt,
          style: validated.style,
          tier: validated.tier,
          variantIndex: index,
          ...(resolvedAssets.faceDataUris.length > 0
            ? { referenceImages: resolvedAssets.faceDataUris }
            : {}),
          ...(validated.layered || validated.noText ? { textFree: true } : {}),
        });

        const targetProjectId = validated.persist
          ? await getOrCreateTargetProjectId()
          : null;
        return persistSingleVariant({
          userId,
          projectId: targetProjectId,
          persist: validated.persist,
          title:
            validated.layered && bet?.headline
              ? buildLayeredVariantTitle(bet.headline, bet.archetype)
              : buildVariantTitle(validated.prompt, index, validated.variants),
          prompt: validated.prompt,
          style: validated.style,
          tier: validated.tier,
          variationNumber: index + 1,
          rawImageUrl,
          layered: validated.layered,
          ...(validated.noText ? { noText: true } : {}),
          ...(bet ? { bet } : {}),
          ...(plannerFallback !== undefined ? { plannerFallback } : {}),
          ...(plannerFallbackReason ? { plannerFallbackReason } : {}),
          ...(plannerModel !== undefined ? { plannerModel } : {}),
          ...(resolvedAssets.logo ? { logoAsset: resolvedAssets.logo } : {}),
          ...(uploadedLogo ? { logoUrl: uploadedLogo.imageUrl } : {}),
          ...(resolvedAssets.screenshot
            ? { screenshotAsset: resolvedAssets.screenshot }
            : {}),
          ...(uploadedScreenshot
            ? { screenshotUrl: uploadedScreenshot.imageUrl }
            : {}),
          ...(resolvedAssets.inspireVideoId
            ? { inspireVideoId: resolvedAssets.inspireVideoId }
            : {}),
          ...(deps.renderPreview ? { renderPreview: deps.renderPreview } : {}),
          ...(deps.detectFaces ? { detectFaces: deps.detectFaces } : {}),
          ...(deps.extractForegroundMatte
            ? { extractForegroundMatte: deps.extractForegroundMatte }
            : {}),
        });
      }
    );
  } finally {
    stopHeartbeat();
  }

  const variants: GeneratedVariantSummary[] = [];
  const errors: Array<{ index: number; message: string }> = [];

  for (let i = 0; i < settled.length; i += 1) {
    const outcome = settled[i]!;
    if (outcome.status === 'fulfilled') {
      variants.push(outcome.value);
    } else {
      errors.push({
        index: i,
        message:
          outcome.reason instanceof Error
            ? outcome.reason.message
            : String(outcome.reason),
      });
    }
  }

  // 7. Single post-batch settlement — ALWAYS check boolean refund outcome
  const succeeded = variants.length;
  const failed = validated.variants - succeeded;
  let finalResult: GenerateVariantsResult;

  if (succeeded === 0) {
    // Clean up shared logo/screenshot assets if zero variants persisted
    await deleteStorageAssetsBestEffort([
      uploadedLogo?.publicId,
      uploadedScreenshot?.publicId,
    ]);
    const refundReason = 'All variant generations failed';
    const buildAllFailedResult = (
      refunded: boolean,
      idempotencyStatus?: 'saved' | 'unknown'
    ): GenerateVariantsResult =>
      errorResult(
        502,
        'GENERATION_FAILED',
        'All requested thumbnail variants failed to generate',
        {
          requested: validated.variants,
          succeeded: 0,
          failed,
          creditsCharged: refunded ? 0 : totalCost,
          creditsRefunded: refunded ? totalCost : 0,
          ...(!refunded ? { refundPending: true } : {}),
          ...(idempotencyStatus ? { idempotencyStatus } : {}),
          ...(validated.layered && plannerFallback !== undefined
            ? {
                plannerFallback,
                ...(plannerFallbackReason ? { plannerFallbackReason } : {}),
                ...(plannerModel ? { plannerModel } : {}),
              }
            : {}),
          ...(warnings.length > 0 ? { warnings } : {}),
          errors,
        }
      );
    const refundOutcome = await refundFullWithIdempotency({
      userId,
      amount: totalCost,
      reason: refundReason,
      receipt,
      idemScope,
      lockToken,
      idemStore,
      buildPendingResult: () => buildAllFailedResult(false),
      context: { route: GENERATE_VARIANTS_ROUTE, phase: 'all-failed' },
    });
    if (refundOutcome.consumedLockToken) {
      lockToken = null;
    }
    finalResult = buildAllFailedResult(
      refundOutcome.refunded,
      refundOutcome.idempotencyStatus
    );
  } else {
    const expectedRefund = failed * unitCost;
    const refundReason = `${failed} of ${validated.variants} variant generations failed`;
    const resolvedProjectId = validated.persist
      ? (projectId ?? variants[0]?.projectId ?? '')
      : null;
    const buildSuccessResult = (opts: {
      creditsCharged: number;
      creditsRefunded: number;
      refundPending?: boolean;
      idempotencyStatus?: 'saved' | 'unknown';
    }): GenerateVariantsResult => ({
      statusCode: 200,
      body: {
        status: failed > 0 ? 'partial' : 'completed',
        projectId: resolvedProjectId,
        ...(validated.persist && resolvedProjectId !== null
          ? { projectUrl: buildProjectUrl(resolvedProjectId) }
          : {}),
        brandKitApplied,
        ...(validated.layered && plannerFallback !== undefined
          ? {
              plannerFallback,
              ...(plannerFallbackReason ? { plannerFallbackReason } : {}),
              ...(plannerModel ? { plannerModel } : {}),
            }
          : {}),
        ...(warnings.length > 0 ? { warnings } : {}),
        requested: validated.variants,
        succeeded,
        failed,
        creditsCharged: opts.creditsCharged,
        creditsRefunded: opts.creditsRefunded,
        ...(opts.refundPending ? { refundPending: true } : {}),
        ...(opts.idempotencyStatus
          ? { idempotencyStatus: opts.idempotencyStatus }
          : {}),
        variants,
        ...(errors.length > 0 ? { errors } : {}),
      },
    });

    if (failed > 0) {
      const settledResult = buildSuccessResult({
        creditsCharged: succeeded * unitCost,
        creditsRefunded: expectedRefund,
        ...(idemScope ? { idempotencyStatus: 'saved' } : {}),
      });
      const refundOutcome = await refundPartialAndCompleteWithIdempotency({
        userId,
        refundAmount: expectedRefund,
        reason: refundReason,
        receipt,
        idemScope,
        lockToken,
        idemStore,
        settledResult,
        buildPendingResult: () =>
          buildSuccessResult({
            creditsCharged: totalCost,
            creditsRefunded: 0,
            refundPending: true,
          }),
        context: { route: GENERATE_VARIANTS_ROUTE, phase: 'partial-failed' },
      });
      if (refundOutcome.consumedLockToken) {
        lockToken = null;
      }
      finalResult = buildSuccessResult({
        creditsCharged: refundOutcome.refunded
          ? succeeded * unitCost
          : totalCost,
        creditsRefunded: refundOutcome.creditsRefunded,
        ...(refundOutcome.refundPending ? { refundPending: true } : {}),
        ...(refundOutcome.idempotencyStatus
          ? { idempotencyStatus: refundOutcome.idempotencyStatus }
          : {}),
      });
    } else {
      finalResult = buildSuccessResult({
        creditsCharged: succeeded * unitCost,
        creditsRefunded: 0,
      });
      if (idemScope && lockToken) {
        const saved = await completeIdempotencyWithRetry(
          idemStore,
          idemScope,
          lockToken,
          {
            ...finalResult,
            body: {
              ...finalResult.body,
              idempotencyStatus: 'saved',
            },
          },
          userId
        );
        if (saved) {
          lockToken = null;
        }
        finalResult = {
          ...finalResult,
          body: {
            ...finalResult.body,
            idempotencyStatus: saved ? 'saved' : 'unknown',
          },
        };
      }
    }
  }

  return finalResult;
}
