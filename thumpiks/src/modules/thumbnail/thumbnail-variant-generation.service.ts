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
import { Prisma, PrismaClient } from '@prisma/client';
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
  deductCreditsWithReceipt,
  getBalance,
  refundCredits,
  refundPartialCredits,
} from '../credit/credit.service';
import { getStorageService } from '../storage';
import {
  getBrandKitService,
  type BrandKitState,
} from '../brand-kit/brand-kit.service';
import {
  getCreditCostForTier,
  getProviderForTier,
  resolveModelFromTier,
} from './model-tiers.config';
import {
  VALID_STYLES,
  cometService,
  openRouterService,
  zenmuxService,
} from './thumbnail.shared';
import { isDataUri, normalizeThumbnailImageUrl } from './thumbnail-image.util';
import { watermarkImageUrls } from './watermark.service';

export interface BrandPromptContext {
  channelName?: string | null;
  primaryColor?: string | null;
  secondaryColor?: string | null;
  fontFamily?: string | null;
  styleNotes?: string | null;
  tone?: string | null;
}

export interface GenerateVariantsInput {
  prompt?: unknown;
  variants?: unknown;
  tier?: unknown;
  style?: unknown;
  projectId?: unknown;
  brandKit?: unknown;
}

export interface ValidatedVariantsInput {
  prompt: string;
  variants: number;
  tier: 'flash' | 'standard' | 'pro';
  style: string;
  projectId?: string;
  brandKit?: string | boolean;
}

export interface GeneratedVariantSummary {
  id: string;
  title: string;
  projectId: string;
  imageUrl: string;
  exportUrl: string;
  studioPath: string;
  studioUrl: string;
}

export interface GenerateVariantsResponseBody {
  status?: 'completed' | 'partial';
  error?: string;
  code?: string;
  projectId?: string;
  projectUrl?: string;
  brandKitApplied?: boolean;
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

export interface IdempotencyScope {
  userId: string;
  route: string;
  idempotencyKey: string;
}

export type IdempotencyClaimOutcome =
  | { status: 'claimed'; lockToken: string }
  | { status: 'in_flight' }
  | { status: 'mismatch' }
  | { status: 'completed'; result: GenerateVariantsResult };

export interface IdempotencyReleaseOptions {
  /** Only true after verified full credit refund on a 502 all-failed batch. */
  allowChargedAfterFullRefund?: boolean;
}

export interface VariantIdempotencyStore {
  claim(
    scope: IdempotencyScope,
    requestHash: string
  ): Promise<IdempotencyClaimOutcome>;
  markCharged?(scope: IdempotencyScope, lockToken: string): Promise<void>;
  renew?(scope: IdempotencyScope, lockToken: string): Promise<void>;
  complete(
    scope: IdempotencyScope,
    lockToken: string,
    result: GenerateVariantsResult
  ): Promise<void>;
  release(
    scope: IdempotencyScope,
    lockToken: string,
    options?: IdempotencyReleaseOptions
  ): Promise<void>;
}

export interface GenerateVariantsDeps {
  generateVariant?: (params: {
    prompt: string;
    style: string;
    tier: 'flash' | 'standard' | 'pro';
    variantIndex: number;
  }) => Promise<string>;
  resolveBrandContext?: (
    userId: string,
    brandKitArg: string | boolean
  ) => Promise<BrandPromptContext | null>;
  unitCost?: number;
  idempotencyKey?: string;
  idempotencyStore?: VariantIdempotencyStore;
}

const VALID_TIERS = new Set(['flash', 'standard', 'pro']);
const MAX_PROMPT_LENGTH = 1000;
const MIN_VARIANTS = 1;
const MAX_VARIANTS = 4;
const MAX_CONCURRENT_VARIANTS = 2;
const MAX_BRAND_BLOCK_LENGTH = 350;
const MAX_IDEMPOTENCY_KEY_LENGTH = 255;
const IDEMPOTENCY_TTL_MS = 24 * 60 * 60 * 1000;
const IDEMPOTENCY_LEASE_MS = 5 * 60 * 1000;
const IDEMPOTENCY_HEARTBEAT_MS = 90 * 1000;
const IDEMPOTENCY_CLEANUP_INTERVAL_MS = 10 * 60 * 1000;
const COMPLETE_MAX_ATTEMPTS = 3;
const COMPLETE_RETRY_DELAY_MS = 50;
const DEFAULT_PROJECT_NAME = 'AI Generated';
const GENERATE_VARIANTS_ROUTE = 'POST:/api/thumbnails/generate-variants';

/**
 * In-memory idempotency store used by lightweight unit tests.
 */
export class InMemoryVariantIdempotencyStore
  implements VariantIdempotencyStore
{
  private readonly records = new Map<
    string,
    {
      requestHash: string;
      status: 'processing' | 'charged' | 'completed';
      lockToken: string | null;
      lockedAt: number;
      expiresAt: number;
      result?: GenerateVariantsResult;
    }
  >();

  private key(scope: IdempotencyScope): string {
    return `${scope.userId}:${scope.route}:${scope.idempotencyKey}`;
  }

  async claim(
    scope: IdempotencyScope,
    requestHash: string
  ): Promise<IdempotencyClaimOutcome> {
    const k = this.key(scope);
    const now = Date.now();
    const existing = this.records.get(k);

    if (existing && existing.expiresAt > now) {
      if (existing.requestHash !== requestHash) {
        return { status: 'mismatch' };
      }
      if (existing.status === 'completed' && existing.result) {
        return { status: 'completed', result: existing.result };
      }
      // Once credits have been deducted ('charged'), never allow stale-lease takeover
      if (existing.status === 'charged') {
        return { status: 'in_flight' };
      }
      if (existing.lockedAt + IDEMPOTENCY_LEASE_MS > now) {
        return { status: 'in_flight' };
      }
    }

    const lockToken = uuidv4();
    this.records.set(k, {
      requestHash,
      status: 'processing',
      lockToken,
      lockedAt: now,
      expiresAt: now + IDEMPOTENCY_TTL_MS,
    });
    return { status: 'claimed', lockToken };
  }

  async markCharged(scope: IdempotencyScope, lockToken: string): Promise<void> {
    const k = this.key(scope);
    const existing = this.records.get(k);
    if (existing?.status === 'processing' && existing.lockToken === lockToken) {
      this.records.set(k, {
        ...existing,
        status: 'charged',
        lockedAt: Date.now(),
      });
    }
  }

  async renew(scope: IdempotencyScope, lockToken: string): Promise<void> {
    const k = this.key(scope);
    const existing = this.records.get(k);
    if (
      (existing?.status === 'processing' || existing?.status === 'charged') &&
      existing.lockToken === lockToken
    ) {
      this.records.set(k, { ...existing, lockedAt: Date.now() });
    }
  }

  async complete(
    scope: IdempotencyScope,
    lockToken: string,
    result: GenerateVariantsResult
  ): Promise<void> {
    const k = this.key(scope);
    const existing = this.records.get(k);
    if (
      (existing?.status !== 'processing' && existing?.status !== 'charged') ||
      existing.lockToken !== lockToken
    ) {
      throw new Error('Idempotency completion fence lost');
    }
    this.records.set(k, {
      ...existing,
      status: 'completed',
      lockToken: null,
      result,
    });
  }

  async release(
    scope: IdempotencyScope,
    lockToken: string,
    options?: IdempotencyReleaseOptions
  ): Promise<void> {
    const k = this.key(scope);
    const existing = this.records.get(k);
    if (existing?.lockToken !== lockToken) {
      return;
    }
    const allowedStatus = options?.allowChargedAfterFullRefund
      ? existing.status === 'processing' || existing.status === 'charged'
      : existing.status === 'processing';
    if (allowedStatus) {
      this.records.delete(k);
    }
  }
}

/**
 * Durable cross-replica idempotency store backed by PostgreSQL
 * (`ApiIdempotencyRecord`) with atomic claim-first fencing and stale-lease recovery.
 */
export class PostgresVariantIdempotencyStore
  implements VariantIdempotencyStore
{
  private readonly prisma: PrismaClient;
  private lastCleanupAt = 0;

  constructor(prisma?: PrismaClient) {
    this.prisma = prisma ?? getPrisma();
  }

  private scheduleExpiredCleanup(now: Date): void {
    if (now.getTime() - this.lastCleanupAt < IDEMPOTENCY_CLEANUP_INTERVAL_MS) {
      return;
    }
    this.lastCleanupAt = now.getTime();
    void this.prisma.apiIdempotencyRecord
      .deleteMany({ where: { expiresAt: { lt: now } } })
      .catch(err => {
        logger.warn('Failed to prune expired idempotency records (non-fatal)', {
          error: err instanceof Error ? err.message : String(err),
        });
      });
  }

  async claim(
    scope: IdempotencyScope,
    requestHash: string
  ): Promise<IdempotencyClaimOutcome> {
    const now = new Date();
    this.scheduleExpiredCleanup(now);
    const expiresAt = new Date(now.getTime() + IDEMPOTENCY_TTL_MS);
    const lockToken = uuidv4();

    const inserted = await this.prisma.apiIdempotencyRecord.createMany({
      data: [
        {
          id: uuidv4(),
          userId: scope.userId,
          route: scope.route,
          idempotencyKey: scope.idempotencyKey,
          requestHash,
          status: 'processing',
          lockToken,
          lockedAt: now,
          expiresAt,
        },
      ],
      skipDuplicates: true,
    });

    if (inserted.count === 1) {
      return { status: 'claimed', lockToken };
    }

    const existing = await this.prisma.apiIdempotencyRecord.findUnique({
      where: {
        userId_route_idempotencyKey: {
          userId: scope.userId,
          route: scope.route,
          idempotencyKey: scope.idempotencyKey,
        },
      },
    });

    if (!existing) {
      return { status: 'in_flight' };
    }

    // Expired record: atomically replace for reuse
    if (existing.expiresAt.getTime() <= now.getTime()) {
      const reclaimed = await this.prisma.apiIdempotencyRecord.updateMany({
        where: {
          id: existing.id,
          expiresAt: { lte: now },
        },
        data: {
          requestHash,
          status: 'processing',
          lockToken,
          lockedAt: now,
          responseStatus: null,
          responseBody: Prisma.DbNull,
          expiresAt,
        },
      });
      return reclaimed.count === 1
        ? { status: 'claimed', lockToken }
        : { status: 'in_flight' };
    }

    if (existing.requestHash !== requestHash) {
      return { status: 'mismatch' };
    }

    if (
      existing.status === 'completed' &&
      existing.responseStatus !== null &&
      existing.responseBody !== null
    ) {
      return {
        status: 'completed',
        result: {
          statusCode: existing.responseStatus,
          body: existing.responseBody as unknown as GenerateVariantsResponseBody,
        },
      };
    }

    // Once credits have been deducted ('charged'), never allow stale-lease takeover
    if (existing.status === 'charged') {
      return { status: 'in_flight' };
    }

    // Stale processing lease takeover applies strictly to pre-charge crashes
    const staleCutoff = new Date(now.getTime() - IDEMPOTENCY_LEASE_MS);
    if (
      existing.status === 'processing' &&
      existing.lockedAt.getTime() <= staleCutoff.getTime()
    ) {
      const takenOver = await this.prisma.apiIdempotencyRecord.updateMany({
        where: {
          id: existing.id,
          status: 'processing',
          lockedAt: { lte: staleCutoff },
        },
        data: {
          lockToken,
          lockedAt: now,
          expiresAt,
        },
      });
      if (takenOver.count === 1) {
        return { status: 'claimed', lockToken };
      }
    }

    return { status: 'in_flight' };
  }

  async markCharged(scope: IdempotencyScope, lockToken: string): Promise<void> {
    await this.prisma.apiIdempotencyRecord.updateMany({
      where: {
        userId: scope.userId,
        route: scope.route,
        idempotencyKey: scope.idempotencyKey,
        status: 'processing',
        lockToken,
      },
      data: {
        status: 'charged',
        lockedAt: new Date(),
      },
    });
  }

  async renew(scope: IdempotencyScope, lockToken: string): Promise<void> {
    await this.prisma.apiIdempotencyRecord.updateMany({
      where: {
        userId: scope.userId,
        route: scope.route,
        idempotencyKey: scope.idempotencyKey,
        status: { in: ['processing', 'charged'] },
        lockToken,
      },
      data: {
        lockedAt: new Date(),
      },
    });
  }

  async complete(
    scope: IdempotencyScope,
    lockToken: string,
    result: GenerateVariantsResult
  ): Promise<void> {
    const updated = await this.prisma.apiIdempotencyRecord.updateMany({
      where: {
        userId: scope.userId,
        route: scope.route,
        idempotencyKey: scope.idempotencyKey,
        status: { in: ['processing', 'charged'] },
        lockToken,
      },
      data: {
        status: 'completed',
        lockToken: null,
        responseStatus: result.statusCode,
        responseBody: result.body as unknown as never,
      },
    });
    if (updated.count !== 1) {
      throw new Error('Idempotency completion fence lost or affected 0 rows');
    }
  }

  async release(
    scope: IdempotencyScope,
    lockToken: string,
    options?: IdempotencyReleaseOptions
  ): Promise<void> {
    await this.prisma.apiIdempotencyRecord.deleteMany({
      where: {
        userId: scope.userId,
        route: scope.route,
        idempotencyKey: scope.idempotencyKey,
        status: options?.allowChargedAfterFullRefund
          ? { in: ['processing', 'charged'] }
          : 'processing',
        lockToken,
      },
    });
  }
}

let sharedPostgresStore: PostgresVariantIdempotencyStore | null = null;
function getDefaultIdempotencyStore(): VariantIdempotencyStore {
  if (!sharedPostgresStore) {
    sharedPostgresStore = new PostgresVariantIdempotencyStore();
  }
  return sharedPostgresStore;
}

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

/**
 * Pure Functional Core: enrich user prompt with optional Brand Kit context.
 * Places user prompt FIRST, strips control characters/newlines, caps total
 * appended block at <= 350 characters, and includes non-override guidance.
 */
export function buildEnrichedPrompt(
  userPrompt: string,
  brandContext?: BrandPromptContext | null
): string {
  if (!brandContext) {
    return userPrompt;
  }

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

  if (parts.length === 0) {
    return userPrompt;
  }

  const prefix = '\n\n[Brand styling — do not override the user prompt: ';
  const suffix = ']';
  const budget = MAX_BRAND_BLOCK_LENGTH - prefix.length - suffix.length;
  const joined = parts.join('; ');
  const body =
    joined.length > budget
      ? joined.slice(0, Math.max(0, budget)).trim()
      : joined;

  if (!body) {
    return userPrompt;
  }

  const block = `${prefix}${body}${suffix}`;
  return `${userPrompt}${block}`;
}

/**
 * Normalize an incoming Idempotency-Key header (accepts unquoted ASCII strings
 * or RFC 9651 quoted strings up to 255 chars).
 */
export function normalizeIdempotencyKey(
  raw: string | undefined
): string | null {
  if (!raw || typeof raw !== 'string') {
    return null;
  }
  let trimmed = raw.trim();
  if (trimmed.length >= 2 && trimmed.startsWith('"') && trimmed.endsWith('"')) {
    trimmed = trimmed.slice(1, -1).trim();
  }
  if (
    trimmed.length === 0 ||
    trimmed.length > MAX_IDEMPOTENCY_KEY_LENGTH ||
    !/^[\x21-\x7e]+$/.test(trimmed)
  ) {
    return null;
  }
  return trimmed;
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

  const tierRaw = raw.tier === undefined ? 'standard' : String(raw.tier);
  if (!VALID_TIERS.has(tierRaw)) {
    return errorResult(
      400,
      'INVALID_TIER',
      'tier must be one of: flash, standard, pro'
    );
  }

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

  return {
    prompt,
    variants: variantsRaw,
    tier: tierRaw as 'flash' | 'standard' | 'pro',
    style: styleRaw,
    ...(projectId !== undefined ? { projectId } : {}),
    ...(brandKit !== undefined ? { brandKit } : {}),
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
      params.style
    );
  }

  const first = urls[0];
  if (!first) {
    throw new Error('AI provider returned no image');
  }
  return first;
}

function buildPayloadFingerprint(input: ValidatedVariantsInput): string {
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
      })
    )
    .digest('hex');
}

async function resolveOrCreateProjectId(
  userId: string,
  explicitProjectId?: string
): Promise<string | null> {
  const prisma = getPrisma();
  if (explicitProjectId) {
    const owned = await prisma.project.findFirst({
      where: { id: explicitProjectId, userId },
      select: { id: true },
    });
    return owned?.id ?? null;
  }

  const existing = await prisma.project.findFirst({
    where: { userId, name: DEFAULT_PROJECT_NAME },
    select: { id: true },
  });
  if (existing) {
    return existing.id;
  }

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

async function uploadVariantIfNeeded(
  rawUrl: string,
  fileName: string
): Promise<{ imageUrl: string; publicId?: string }> {
  const storage = getStorageService();
  if (isDataUri(rawUrl)) {
    const commaIdx = rawUrl.indexOf(',');
    const base64Data = commaIdx >= 0 ? rawUrl.slice(commaIdx + 1) : rawUrl;
    const buffer = Buffer.from(base64Data, 'base64');
    const uploaded = await storage.uploadThumbnail(buffer, {
      folder: 'thumpiks/thumbnails',
      tags: ['ai-generated', 'cli'],
      ...(fileName ? { publicId: fileName } : {}),
    });
    return {
      imageUrl: uploaded.secureUrl,
      ...(uploaded.publicId ? { publicId: uploaded.publicId } : {}),
    };
  }
  return { imageUrl: rawUrl };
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

function buildVariantTitle(
  prompt: string,
  index: number,
  total: number
): string {
  const base = prompt.slice(0, 48).trim();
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

async function persistSingleVariant(params: {
  userId: string;
  projectId: string;
  title: string;
  prompt: string;
  style: string;
  tier: string;
  variationNumber: number;
  rawImageUrl: string;
}): Promise<GeneratedVariantSummary> {
  const prisma = getPrisma();

  const wmResult = await watermarkImageUrls(params.userId, [
    params.rawImageUrl,
  ]);
  const displayCandidate = wmResult.displayUrls[0] ?? params.rawImageUrl;
  const originalCandidate = wmResult.originalUrls[0];
  const wmDisplayPublicId = wmResult.displayPublicIds?.[0] || undefined;
  const cleanOriginalPublicId = wmResult.watermarked
    ? wmResult.originalPublicIds?.[0] || undefined
    : undefined;

  const uploaded = await uploadVariantIfNeeded(
    displayCandidate,
    `variant-${uuidv4()}`
  );
  const displayPublicId = uploaded.publicId ?? wmDisplayPublicId;
  const id = uuidv4();
  const displayImageUrl = isDataUri(uploaded.imageUrl)
    ? `/api/thumbnails/${id}/image`
    : uploaded.imageUrl;

  try {
    const saved = await prisma.thumbnail.create({
      data: {
        id,
        title: params.title,
        imageUrl: uploaded.imageUrl,
        displayImageUrl,
        prompt: params.prompt,
        projectId: params.projectId,
        userId: params.userId,
        parameters: {
          style: params.style,
          tier: params.tier,
          variation: params.variationNumber,
          aiGenerated: true,
        },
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
    };
  } catch (dbError) {
    await deleteStorageAssetsBestEffort([
      uploaded.publicId,
      displayPublicId,
      cleanOriginalPublicId,
    ]);
    throw dbError;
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
  const normalizedKey = normalizeIdempotencyKey(deps.idempotencyKey);
  const idemStore = deps.idempotencyStore ?? getDefaultIdempotencyStore();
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
    lockToken = claim.lockToken;
  }

  const releaseClaim = async (
    allowChargedAfterFullRefund = false
  ): Promise<void> => {
    if (idemScope && lockToken) {
      const token = lockToken;
      lockToken = null;
      await idemStore
        .release(
          idemScope,
          token,
          allowChargedAfterFullRefund
            ? { allowChargedAfterFullRefund: true }
            : undefined
        )
        .catch(err => {
          logger.warn('Failed to release idempotency claim (non-fatal)', {
            userId,
            error: err instanceof Error ? err.message : String(err),
          });
        });
    }
  };

  let receipt: Awaited<ReturnType<typeof deductCreditsWithReceipt>> = null;
  let enrichedPrompt = validated.prompt;
  let projectId: string | null = null;
  let brandKitApplied = false;
  let unitCost = 0;

  try {
    // 3. Ownership check for explicit projectId (fail closed, 0 credits deducted)
    projectId = await resolveOrCreateProjectId(userId, validated.projectId);
    if (!projectId) {
      await releaseClaim();
      return errorResult(
        404,
        'PROJECT_NOT_FOUND',
        'Project not found or access denied'
      );
    }

    // 4. Optional Brand Kit resolution BEFORE deducting credits
    let brandContext: BrandPromptContext | null = null;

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

    // 5. Atomic upfront credit reservation (all-or-nothing)
    unitCost =
      deps.unitCost ?? getCreditCostForTier(validated.tier, 'generate');
    const totalCost = unitCost * validated.variants;
    receipt = await deductCreditsWithReceipt(
      userId,
      totalCost,
      `Variant generation (${validated.variants}x ${validated.tier})`
    );

    if (!receipt) {
      const available = await getBalance(userId);
      await releaseClaim();
      return errorResult(402, 'INSUFFICIENT_CREDITS', 'Insufficient credits', {
        required: totalCost,
        available,
      });
    }

    // Recovery point: mark record 'charged' immediately after credit deduction
    // commits so stale-lease takeover can NEVER re-charge/re-run AI inference.
    if (idemScope && lockToken && typeof idemStore.markCharged === 'function') {
      await idemStore.markCharged(idemScope, lockToken).catch(err => {
        logger.error(
          'Failed to transition idempotency record to charged recovery point',
          err instanceof Error ? err : new Error(String(err)),
          { userId, transactionId: receipt?.transactionId }
        );
      });
    }

    enrichedPrompt = buildEnrichedPrompt(validated.prompt, brandContext);
  } catch (preExecError) {
    if (!receipt) {
      await releaseClaim();
    }
    throw preExecError;
  }

  const totalCost = unitCost * validated.variants;
  const generateFn = deps.generateVariant ?? defaultGenerateSingleVariant;
  const indices = Array.from({ length: validated.variants }, (_, i) => i);

  // 6. Bounded parallel fan-out decoupled from client socket close, with
  // fenced lease renewal so long batches never lose their idempotency claim.
  let heartbeatTimer: NodeJS.Timeout | undefined;
  if (idemScope && lockToken && typeof idemStore.renew === 'function') {
    const activeToken = lockToken;
    heartbeatTimer = setInterval(() => {
      void idemStore.renew?.(idemScope, activeToken).catch(err => {
        logger.warn('Failed to renew idempotency lease (non-fatal)', {
          userId,
          error: err instanceof Error ? err.message : String(err),
        });
      });
    }, IDEMPOTENCY_HEARTBEAT_MS);
    heartbeatTimer.unref?.();
  }

  let settled: PromiseSettledResult<GeneratedVariantSummary>[];
  try {
    settled = await runWithConcurrencyLimit(
      indices,
      MAX_CONCURRENT_VARIANTS,
      async (_item, index) => {
        const rawImageUrl = await generateFn({
          prompt: enrichedPrompt,
          style: validated.style,
          tier: validated.tier,
          variantIndex: index,
        });

        return persistSingleVariant({
          userId,
          projectId: projectId!,
          title: buildVariantTitle(validated.prompt, index, validated.variants),
          prompt: validated.prompt,
          style: validated.style,
          tier: validated.tier,
          variationNumber: index + 1,
          rawImageUrl,
        });
      }
    );
  } finally {
    if (heartbeatTimer) {
      clearInterval(heartbeatTimer);
    }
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
  let refundFailed = false;
  let finalResult: GenerateVariantsResult;

  if (succeeded === 0) {
    const refunded = await refundCredits(
      userId,
      totalCost,
      'All variant generations failed',
      receipt
    );
    if (!refunded) {
      refundFailed = true;
      logger.error(
        'Credit refund failed after all variant generations failed',
        new Error('refundCredits returned false'),
        {
          userId,
          transactionId: receipt.transactionId,
          amount: totalCost,
        }
      );
    }
    finalResult = errorResult(
      502,
      'GENERATION_FAILED',
      'All requested thumbnail variants failed to generate',
      {
        requested: validated.variants,
        succeeded: 0,
        failed,
        creditsCharged: refunded ? 0 : totalCost,
        creditsRefunded: refunded ? totalCost : 0,
        ...(refundFailed ? { refundPending: true } : {}),
        errors,
      }
    );
  } else {
    const expectedRefund = failed * unitCost;
    let creditsRefunded = 0;
    let creditsCharged = succeeded * unitCost;

    if (failed > 0) {
      const refunded = await refundPartialCredits(
        userId,
        expectedRefund,
        `${failed} of ${validated.variants} variant generations failed`,
        receipt
      );
      if (refunded) {
        creditsRefunded = expectedRefund;
      } else {
        refundFailed = true;
        creditsCharged = totalCost;
        logger.error(
          'Partial credit refund failed after variant generation failures',
          new Error('refundPartialCredits returned false'),
          {
            userId,
            transactionId: receipt.transactionId,
            expectedRefund,
          }
        );
      }
    }

    finalResult = {
      statusCode: 200,
      body: {
        status: failed > 0 ? 'partial' : 'completed',
        projectId,
        projectUrl: buildProjectUrl(projectId),
        brandKitApplied,
        requested: validated.variants,
        succeeded,
        failed,
        creditsCharged,
        creditsRefunded,
        ...(refundFailed ? { refundPending: true } : {}),
        variants,
        ...(errors.length > 0 ? { errors } : {}),
      },
    };
  }

  // Persist completion for ALL post-deduction outcomes (including refundPending
  // when credits were NOT restored) so retries never double-charge or double-generate.
  // Release (allowing 'charged') only after a verified full credit refund on 502.
  if (idemScope && lockToken) {
    if (finalResult.statusCode < 500 || refundFailed) {
      const token = lockToken;
      lockToken = null;
      let saved = false;
      for (let attempt = 1; attempt <= COMPLETE_MAX_ATTEMPTS; attempt += 1) {
        try {
          await idemStore.complete(idemScope, token, {
            ...finalResult,
            body: {
              ...finalResult.body,
              idempotencyStatus: 'saved',
            },
          });
          saved = true;
          break;
        } catch (err) {
          logger.error(
            'Failed to persist completed idempotency record',
            err instanceof Error ? err : new Error(String(err)),
            { userId, attempt, maxAttempts: COMPLETE_MAX_ATTEMPTS }
          );
          if (attempt < COMPLETE_MAX_ATTEMPTS) {
            await new Promise(resolve =>
              setTimeout(resolve, COMPLETE_RETRY_DELAY_MS * attempt)
            );
          }
        }
      }
      finalResult = {
        ...finalResult,
        body: {
          ...finalResult.body,
          // 'unknown' (not 'false') accurately signals a lost/failed ack —
          // the 'charged' row stays locked so retries return 409 instead of double-charging.
          idempotencyStatus: saved ? 'saved' : 'unknown',
        },
      };
    } else {
      await releaseClaim(true);
    }
  }

  return finalResult;
}
