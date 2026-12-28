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
} from './model-tiers.config';
import {
  VALID_STYLES,
  cometService,
  openRouterService,
  zenmuxService,
} from './thumbnail.shared';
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
  type PlannedBet,
} from './thumbnail-planner.service';
import {
  buildLayeredCanvasDocument,
  renderLayeredPreviewPng,
} from './thumbnail-layered-compositor.service';
import { stripNulBytes } from './types';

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
  logo?: unknown;
  screenshot?: unknown;
  inspire?: unknown;
}

export interface ValidatedVariantAssets {
  faces: string[];
  logo?: string;
  screenshot?: string;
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
  headline?: unknown;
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
  headline?: string;
  assets?: ValidatedVariantAssets;
}

export interface GeneratedVariantSummary {
  id: string;
  title: string;
  projectId: string;
  imageUrl: string;
  exportUrl: string;
  studioPath: string;
  studioUrl: string;
  layered?: boolean;
  archetype?: string;
  textLane?: string;
  headline?: string;
}

export interface GenerateVariantsResponseBody {
  status?: 'completed' | 'partial';
  error?: string;
  code?: string;
  projectId?: string;
  projectUrl?: string;
  brandKitApplied?: boolean;
  plannerFallback?: boolean;
  plannerModel?: string;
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

export interface PendingRefundSettlement {
  kind: 'full' | 'partial';
  amount: number;
  reason: string;
  receipt: CreditDeductionReceipt;
  baseResult: GenerateVariantsResult;
}

export type IdempotencyClaimOutcome =
  | { status: 'claimed'; lockToken: string }
  | { status: 'in_flight' }
  | { status: 'mismatch' }
  | { status: 'completed'; result: GenerateVariantsResult }
  | {
      status: 'refund_pending';
      lockToken: string;
      settlement: PendingRefundSettlement;
    };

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
  markChargedInTx?(
    tx: Prisma.TransactionClient,
    scope: IdempotencyScope,
    lockToken: string
  ): Promise<void>;
  markRefundPending?(
    scope: IdempotencyScope,
    lockToken: string,
    settlement: PendingRefundSettlement
  ): Promise<void>;
  markRefunded?(scope: IdempotencyScope, lockToken: string): Promise<void>;
  markRefundedInTx?(
    tx: Prisma.TransactionClient,
    scope: IdempotencyScope,
    lockToken: string
  ): Promise<void>;
  releaseSettlementLease?(
    scope: IdempotencyScope,
    lockToken: string
  ): Promise<void>;
  renew?(scope: IdempotencyScope, lockToken: string): Promise<void>;
  complete(
    scope: IdempotencyScope,
    lockToken: string,
    result: GenerateVariantsResult
  ): Promise<void>;
  completeInTx?(
    tx: Prisma.TransactionClient,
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
    referenceImages?: string[];
    textFree?: boolean;
  }) => Promise<string>;
  resolveBrandContext?: (
    userId: string,
    brandKitArg: string | boolean
  ) => Promise<BrandPromptContext | null>;
  planBets?: typeof planThumbnailBets;
  renderPreview?: typeof renderLayeredPreviewPng;
  fetchYouTubeInspire?: typeof fetchYouTubeInspireImage;
  unitCost?: number;
  idempotencyKey?: string;
  idempotencyKeyPresent?: boolean;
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
const REFUND_SETTLE_LEASE_MS = 30 * 1000;
const IDEMPOTENCY_HEARTBEAT_MS = 90 * 1000;
const IDEMPOTENCY_CLEANUP_INTERVAL_MS = 10 * 60 * 1000;
const COMPLETE_MAX_ATTEMPTS = 3;
const COMPLETE_RETRY_DELAY_MS = 50;
const MAX_PROVIDER_FETCH_BYTES = 25 * 1024 * 1024;
const PROVIDER_FETCH_TIMEOUT_MS = 20_000;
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
      status:
        | 'processing'
        | 'charged'
        | 'refund_pending'
        | 'completed'
        | 'refunded';
      lockToken: string | null;
      lockedAt: number;
      expiresAt: number;
      result?: GenerateVariantsResult;
      settlement?: PendingRefundSettlement;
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

    if (existing) {
      // Unsettled 'charged' records must NEVER be reclaimed, even past expiresAt
      if (existing.status === 'charged') {
        if (existing.requestHash !== requestHash) {
          return { status: 'mismatch' };
        }
        return { status: 'in_flight' };
      }

      // Recoverable 'refund_pending' records settle via retry without re-charging
      if (existing.status === 'refund_pending' && existing.settlement) {
        if (existing.requestHash !== requestHash) {
          return { status: 'mismatch' };
        }
        if (existing.lockedAt + REFUND_SETTLE_LEASE_MS > now) {
          return { status: 'in_flight' };
        }
        const lockToken = uuidv4();
        this.records.set(k, {
          ...existing,
          lockToken,
          lockedAt: now,
          expiresAt: now + IDEMPOTENCY_TTL_MS,
        });
        return {
          status: 'refund_pending',
          lockToken,
          settlement: existing.settlement,
        };
      }

      if (existing.status !== 'refunded' && existing.expiresAt > now) {
        if (existing.requestHash !== requestHash) {
          return { status: 'mismatch' };
        }
        if (existing.status === 'completed' && existing.result) {
          return { status: 'completed', result: existing.result };
        }
        if (existing.lockedAt + IDEMPOTENCY_LEASE_MS > now) {
          return { status: 'in_flight' };
        }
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

  async markRefundPending(
    scope: IdempotencyScope,
    lockToken: string,
    settlement: PendingRefundSettlement
  ): Promise<void> {
    const k = this.key(scope);
    const existing = this.records.get(k);
    if (
      (existing?.status !== 'processing' &&
        existing?.status !== 'charged' &&
        existing?.status !== 'refund_pending') ||
      existing.lockToken !== lockToken
    ) {
      throw new Error('Idempotency refund_pending fence lost');
    }
    this.records.set(k, {
      ...existing,
      status: 'refund_pending',
      lockToken: null,
      lockedAt: 0,
      settlement,
    });
  }

  async markRefunded(
    scope: IdempotencyScope,
    lockToken: string
  ): Promise<void> {
    const k = this.key(scope);
    const existing = this.records.get(k);
    if (
      (existing?.status !== 'charged' &&
        existing?.status !== 'refund_pending') ||
      existing.lockToken !== lockToken
    ) {
      throw new Error('Idempotency refunded fence lost');
    }
    this.records.set(k, {
      requestHash: existing.requestHash,
      status: 'refunded',
      lockToken: null,
      lockedAt: Date.now(),
      expiresAt: Date.now() + IDEMPOTENCY_TTL_MS,
    });
  }

  async releaseSettlementLease(
    scope: IdempotencyScope,
    lockToken: string
  ): Promise<void> {
    const k = this.key(scope);
    const existing = this.records.get(k);
    if (
      existing?.status === 'refund_pending' &&
      existing.lockToken === lockToken
    ) {
      this.records.set(k, { ...existing, lockToken: null, lockedAt: 0 });
    }
  }

  async renew(scope: IdempotencyScope, lockToken: string): Promise<void> {
    const k = this.key(scope);
    const existing = this.records.get(k);
    if (
      (existing?.status === 'processing' || existing?.status === 'charged') &&
      existing.lockToken === lockToken
    ) {
      const now = Date.now();
      this.records.set(k, {
        ...existing,
        lockedAt: now,
        expiresAt: now + IDEMPOTENCY_TTL_MS,
      });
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
      (existing?.status !== 'processing' &&
        existing?.status !== 'charged' &&
        existing?.status !== 'refund_pending') ||
      existing.lockToken !== lockToken
    ) {
      throw new Error('Idempotency completion fence lost');
    }
    this.records.set(k, {
      requestHash: existing.requestHash,
      status: 'completed',
      lockToken: null,
      lockedAt: existing.lockedAt,
      expiresAt: Date.now() + IDEMPOTENCY_TTL_MS,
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
    // NEVER prune unsettled 'charged' or 'refund_pending' records on TTL expiry
    void this.prisma.apiIdempotencyRecord
      .deleteMany({
        where: {
          status: { in: ['completed', 'refunded', 'processing'] },
          expiresAt: { lt: now },
        },
      })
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

    // 1. Unsettled 'charged' records must NEVER be reclaimed or expired
    if (existing.status === 'charged') {
      if (existing.requestHash !== requestHash) {
        return { status: 'mismatch' };
      }
      return { status: 'in_flight' };
    }

    // 2. Recoverable 'refund_pending' records settle on same-key retry
    if (existing.status === 'refund_pending') {
      if (existing.requestHash !== requestHash) {
        return { status: 'mismatch' };
      }
      const settleCutoff = new Date(now.getTime() - REFUND_SETTLE_LEASE_MS);
      if (existing.lockedAt.getTime() > settleCutoff.getTime()) {
        return { status: 'in_flight' };
      }
      const settlement =
        existing.responseBody as unknown as PendingRefundSettlement | null;
      if (!settlement?.receipt || !settlement.baseResult) {
        return { status: 'in_flight' };
      }
      const leased = await this.prisma.apiIdempotencyRecord.updateMany({
        where: {
          id: existing.id,
          status: 'refund_pending',
          lockedAt: { lte: settleCutoff },
        },
        data: {
          lockToken,
          lockedAt: now,
          expiresAt,
        },
      });
      return leased.count === 1
        ? { status: 'refund_pending', lockToken, settlement }
        : { status: 'in_flight' };
    }

    // 3. Previously refunded full-failure records may be safely reclaimed
    if (existing.status === 'refunded') {
      const reclaimed = await this.prisma.apiIdempotencyRecord.updateMany({
        where: {
          id: existing.id,
          status: 'refunded',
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

    // 4. Expired settled ('completed') or pre-charge ('processing') records
    if (existing.expiresAt.getTime() <= now.getTime()) {
      const reclaimed = await this.prisma.apiIdempotencyRecord.updateMany({
        where: {
          id: existing.id,
          status: { in: ['completed', 'processing'] },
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
    await this.markChargedInTx(this.prisma, scope, lockToken);
  }

  async markChargedInTx(
    tx: Prisma.TransactionClient,
    scope: IdempotencyScope,
    lockToken: string
  ): Promise<void> {
    const updated = await tx.apiIdempotencyRecord.updateMany({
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
    if (updated.count !== 1) {
      throw new Error('Idempotency charged fence lost or affected 0 rows');
    }
  }

  async markRefundPending(
    scope: IdempotencyScope,
    lockToken: string,
    settlement: PendingRefundSettlement
  ): Promise<void> {
    const updated = await this.prisma.apiIdempotencyRecord.updateMany({
      where: {
        userId: scope.userId,
        route: scope.route,
        idempotencyKey: scope.idempotencyKey,
        status: { in: ['processing', 'charged', 'refund_pending'] },
        lockToken,
      },
      data: {
        status: 'refund_pending',
        lockToken: null,
        lockedAt: new Date(0),
        responseStatus: settlement.baseResult.statusCode,
        responseBody: settlement as unknown as never,
      },
    });
    if (updated.count !== 1) {
      throw new Error(
        'Idempotency refund_pending fence lost or affected 0 rows'
      );
    }
  }

  async markRefunded(
    scope: IdempotencyScope,
    lockToken: string
  ): Promise<void> {
    await this.markRefundedInTx(this.prisma, scope, lockToken);
  }

  async markRefundedInTx(
    tx: Prisma.TransactionClient,
    scope: IdempotencyScope,
    lockToken: string
  ): Promise<void> {
    const updated = await tx.apiIdempotencyRecord.updateMany({
      where: {
        userId: scope.userId,
        route: scope.route,
        idempotencyKey: scope.idempotencyKey,
        status: { in: ['charged', 'refund_pending'] },
        lockToken,
      },
      data: {
        status: 'refunded',
        lockToken: null,
        responseStatus: null,
        responseBody: Prisma.DbNull,
      },
    });
    if (updated.count !== 1) {
      throw new Error('Idempotency refunded fence lost or affected 0 rows');
    }
  }

  async releaseSettlementLease(
    scope: IdempotencyScope,
    lockToken: string
  ): Promise<void> {
    await this.prisma.apiIdempotencyRecord.updateMany({
      where: {
        userId: scope.userId,
        route: scope.route,
        idempotencyKey: scope.idempotencyKey,
        status: 'refund_pending',
        lockToken,
      },
      data: {
        lockToken: null,
        lockedAt: new Date(0),
      },
    });
  }

  async renew(scope: IdempotencyScope, lockToken: string): Promise<void> {
    const now = new Date();
    await this.prisma.apiIdempotencyRecord.updateMany({
      where: {
        userId: scope.userId,
        route: scope.route,
        idempotencyKey: scope.idempotencyKey,
        status: { in: ['processing', 'charged'] },
        lockToken,
      },
      data: {
        lockedAt: now,
        expiresAt: new Date(now.getTime() + IDEMPOTENCY_TTL_MS),
      },
    });
  }

  async complete(
    scope: IdempotencyScope,
    lockToken: string,
    result: GenerateVariantsResult
  ): Promise<void> {
    await this.completeInTx(this.prisma, scope, lockToken, result);
  }

  async completeInTx(
    tx: Prisma.TransactionClient,
    scope: IdempotencyScope,
    lockToken: string,
    result: GenerateVariantsResult
  ): Promise<void> {
    const updated = await tx.apiIdempotencyRecord.updateMany({
      where: {
        userId: scope.userId,
        route: scope.route,
        idempotencyKey: scope.idempotencyKey,
        status: { in: ['processing', 'charged', 'refund_pending'] },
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

const MAX_HEADLINE_LENGTH = 80;
const MAX_FACE_REFS = 3;

function sha256Short(value: string): string {
  return crypto.createHash('sha256').update(value).digest('hex');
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

  // Raw API defaults layered=false for Google AIP-180 backward compatibility;
  // Web UI and CLI explicitly pass layered=true by default.
  if (raw.layered !== undefined && typeof raw.layered !== 'boolean') {
    return errorResult(400, 'INVALID_INPUT', 'layered must be a boolean');
  }
  const layered = raw.layered === true;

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

  let assets: ValidatedVariantAssets | undefined;
  if (raw.assets !== undefined && raw.assets !== null) {
    if (typeof raw.assets !== 'object' || Array.isArray(raw.assets)) {
      return errorResult(400, 'INVALID_ASSETS', 'assets must be an object');
    }
    const a = raw.assets as GenerateVariantAssetsInput;
    const faces: string[] = [];
    if (a.faces !== undefined) {
      if (!Array.isArray(a.faces)) {
        return errorResult(
          400,
          'INVALID_ASSETS',
          'assets.faces must be an array of image data URIs'
        );
      }
      if (a.faces.length > MAX_FACE_REFS) {
        return errorResult(
          400,
          'INVALID_ASSETS',
          `At most ${MAX_FACE_REFS} face reference images are allowed`
        );
      }
      for (const f of a.faces) {
        if (typeof f !== 'string' || f.trim().length === 0) {
          return errorResult(
            400,
            'INVALID_ASSETS',
            'Each assets.faces entry must be a non-empty string'
          );
        }
        faces.push(f.trim());
      }
    }

    const logo =
      typeof a.logo === 'string' && a.logo.trim().length > 0
        ? a.logo.trim()
        : undefined;
    const screenshot =
      typeof a.screenshot === 'string' && a.screenshot.trim().length > 0
        ? a.screenshot.trim()
        : undefined;
    const inspire =
      typeof a.inspire === 'string' && a.inspire.trim().length > 0
        ? a.inspire.trim()
        : undefined;

    if (faces.length > 0 || logo || screenshot || inspire) {
      if (!layered && (logo || screenshot || inspire)) {
        return errorResult(
          400,
          'INVALID_ASSETS',
          'logo, screenshot, and inspire assets require layered: true; only face references are supported in flat mode'
        );
      }
      assets = {
        faces,
        ...(logo ? { logo } : {}),
        ...(screenshot ? { screenshot } : {}),
        ...(inspire ? { inspire } : {}),
      };
    }
  }

  return {
    prompt,
    variants: variantsRaw,
    tier: tierRaw as 'flash' | 'standard' | 'pro',
    style: styleRaw,
    ...(projectId !== undefined ? { projectId } : {}),
    ...(brandKit !== undefined ? { brandKit } : {}),
    layered,
    ...(headline !== undefined ? { headline } : {}),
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

function buildPayloadFingerprint(input: ValidatedVariantsInput): string {
  const assetHashes = input.assets
    ? {
        faces: input.assets.faces.map(sha256Short),
        logo: input.assets.logo ? sha256Short(input.assets.logo) : null,
        screenshot: input.assets.screenshot
          ? sha256Short(input.assets.screenshot)
          : null,
        inspire: input.assets.inspire
          ? sha256Short(input.assets.inspire)
          : null,
      }
    : null;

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
  logo?: NormalizedUploadedAsset;
  screenshot?: NormalizedUploadedAsset;
  inspireDataUri?: string;
  inspireVideoId?: string;
}

async function resolveTypedAssets(
  assets: ValidatedVariantAssets | undefined,
  deps: GenerateVariantsDeps
): Promise<ResolvedBatchAssets> {
  const out: ResolvedBatchAssets = { faceDataUris: [] };
  if (!assets) return out;

  for (const faceRaw of assets.faces) {
    const normalized = await sanitizeAndRasterizeUploadedAsset(faceRaw, 'face');
    out.faceDataUris.push(normalized.dataUri);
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

async function persistSingleVariant(params: {
  userId: string;
  projectId: string;
  title: string;
  prompt: string;
  style: string;
  tier: string;
  variationNumber: number;
  rawImageUrl: string;
  layered?: boolean;
  bet?: PlannedBet;
  plannerFallback?: boolean;
  plannerModel?: string;
  logoAsset?: NormalizedUploadedAsset;
  logoUrl?: string;
  screenshotAsset?: NormalizedUploadedAsset;
  screenshotUrl?: string;
  inspireVideoId?: string;
  renderPreview?: typeof renderLayeredPreviewPng;
}): Promise<GeneratedVariantSummary> {
  const prisma = getPrisma();

  const cleanupIds: Array<string | undefined> = [];
  let basePlateUrl: string | undefined;
  let canvasDocument: ReturnType<typeof buildLayeredCanvasDocument> | undefined;
  let previewSourceUrl = params.rawImageUrl;

  try {
    if (params.layered && params.bet) {
      // 1. Watermark the base plate for free-tier users BEFORE persisting or
      // embedding it in canvasDocument so no clean URL leaks to clients.
      const plateWm = await watermarkImageUrls(params.userId, [
        params.rawImageUrl,
      ]);
      const plateCandidate = plateWm.displayUrls[0] ?? params.rawImageUrl;
      cleanupIds.push(
        plateWm.displayPublicIds?.[0],
        plateWm.watermarked ? plateWm.originalPublicIds?.[0] : undefined
      );

      const plateUpload = await uploadVariantIfNeeded(
        plateCandidate,
        `plate-${uuidv4()}`,
        {
          preserveInlineFallback:
            plateWm.watermarked && isDataUri(plateCandidate),
        }
      );
      basePlateUrl = plateUpload.imageUrl;
      cleanupIds.push(plateUpload.publicId);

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
      });

      // 2. Render deterministic preview PNG from the watermark-safe plate
      try {
        const basePlateBuffer = await resolveBufferFromRawImage(plateCandidate);
        if (basePlateBuffer) {
          const renderer = params.renderPreview ?? renderLayeredPreviewPng;
          const compositedPng = await renderer({
            basePlateBuffer,
            doc: canvasDocument,
            ...(params.screenshotAsset
              ? { screenshotBuffer: params.screenshotAsset.buffer }
              : {}),
            ...(params.logoAsset
              ? { logoBuffer: params.logoAsset.buffer }
              : {}),
          });
          previewSourceUrl = `data:image/png;base64,${compositedPng.toString('base64')}`;
        }
      } catch (renderErr) {
        logger.warn(
          'Layered preview compositing failed; falling back to watermark-safe base plate for display',
          {
            userId: params.userId,
            error:
              renderErr instanceof Error
                ? renderErr.message
                : String(renderErr),
          }
        );
        previewSourceUrl = basePlateUrl;
      }
    }

    const wmResult = await watermarkImageUrls(params.userId, [
      previewSourceUrl,
    ]);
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
            canvasDocument,
            generationManifest: {
              archetype: params.bet.archetype,
              textLane: params.bet.textLane,
              textPreset: params.bet.textPreset,
              headline: params.bet.headline,
              palette: params.bet.palette,
              plannerFallback: Boolean(params.plannerFallback),
              plannerModel: params.plannerModel ?? null,
              hasLogo: Boolean(params.logoUrl),
              hasScreenshot: Boolean(params.screenshotUrl),
              inspireVideoId: params.inspireVideoId ?? null,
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
        projectId: params.projectId,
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
      ...(params.layered && params.bet
        ? {
            layered: true,
            archetype: params.bet.archetype,
            textLane: params.bet.textLane,
            headline: params.bet.headline,
          }
        : {}),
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
    const token = lockToken;
    for (let attempt = 1; attempt <= COMPLETE_MAX_ATTEMPTS; attempt += 1) {
      try {
        await idemStore.release(
          idemScope,
          token,
          allowChargedAfterFullRefund
            ? { allowChargedAfterFullRefund: true }
            : undefined
        );
        lockToken = null;
        return;
      } catch (err) {
        logger.warn('Failed to release idempotency claim', {
          userId,
          attempt,
          maxAttempts: COMPLETE_MAX_ATTEMPTS,
          error: err instanceof Error ? err.message : String(err),
        });
        if (attempt < COMPLETE_MAX_ATTEMPTS) {
          await new Promise(resolve =>
            setTimeout(resolve, COMPLETE_RETRY_DELAY_MS * attempt)
          );
        }
      }
    }
  };

  let receipt: Awaited<ReturnType<typeof deductCreditsWithReceipt>> = null;
  let enrichedPrompt = validated.prompt;
  let projectId: string | null = null;
  let brandKitApplied = false;
  let brandContext: BrandPromptContext | null = null;
  let resolvedAssets: ResolvedBatchAssets = { faceDataUris: [] };
  let unitCost = 0;

  try {
    // 3. Ownership check for explicit projectId / lookup existing default (never create early)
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

    // 3b. Validate & normalize typed reference assets BEFORE deducting credits
    if (validated.assets) {
      try {
        resolvedAssets = await resolveTypedAssets(validated.assets, deps);
      } catch (assetErr) {
        await releaseClaim();
        const code =
          assetErr instanceof AssetValidationError
            ? assetErr.code
            : 'INVALID_ASSETS';
        const message =
          assetErr instanceof Error ? assetErr.message : String(assetErr);
        return errorResult(400, code, message);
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
    let markedChargedInTx = false;
    receipt = await deductCreditsWithReceipt(
      userId,
      totalCost,
      `Variant generation (${validated.variants}x ${validated.tier})`,
      undefined,
      idemScope && lockToken && typeof idemStore.markChargedInTx === 'function'
        ? {
            onBeforeCommit: async (tx: Prisma.TransactionClient) => {
              await idemStore.markChargedInTx!(tx, idemScope, lockToken!);
              markedChargedInTx = true;
            },
          }
        : undefined
    );

    if (!receipt) {
      const available = await getBalance(userId);
      await releaseClaim();
      return errorResult(402, 'INSUFFICIENT_CREDITS', 'Insufficient credits', {
        required: totalCost,
        available,
      });
    }

    // Fallback for stores without transactional markChargedInTx: if transition
    // fails, immediately refund and abort instead of swallowing the error.
    if (
      idemScope &&
      lockToken &&
      !markedChargedInTx &&
      typeof idemStore.markCharged === 'function'
    ) {
      try {
        await idemStore.markCharged(idemScope, lockToken);
      } catch (err) {
        await refundCredits(
          userId,
          totalCost,
          'Idempotency charge state transition failed',
          receipt
        );
        throw err;
      }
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

  // 5b. Two-Stage Planner pass (0 extra credits) + upload shared crisp assets
  let plannedBets: PlannedBet[] | undefined;
  let plannerFallback: boolean | undefined;
  let plannerModel: string | undefined;
  let uploadedLogo: { imageUrl: string; publicId?: string } | undefined;
  let uploadedScreenshot: { imageUrl: string; publicId?: string } | undefined;

  if (validated.layered) {
    try {
      const plannerFn = deps.planBets ?? planThumbnailBets;
      const planResult = await plannerFn({
        prompt: enrichedPrompt,
        style: validated.style,
        variants: validated.variants,
        ...(validated.headline ? { headlineOverride: validated.headline } : {}),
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
      plannerModel = planResult.plannerModel;

      if (resolvedAssets.logo) {
        uploadedLogo = await uploadVariantIfNeeded(
          resolvedAssets.logo.dataUri,
          `logo-${uuidv4()}`
        );
      }
      if (resolvedAssets.screenshot) {
        uploadedScreenshot = await uploadVariantIfNeeded(
          resolvedAssets.screenshot.dataUri,
          `shot-${uuidv4()}`
        );
      }
    } catch (prepError) {
      await deleteStorageAssetsBestEffort([
        uploadedLogo?.publicId,
        uploadedScreenshot?.publicId,
      ]);
      const prepMessage =
        prepError instanceof Error ? prepError.message : String(prepError);
      const refundReason = `Layered preparation failed: ${prepMessage}`;
      let markedPrepRefundedInTx = false;
      const refunded = await refundCredits(
        userId,
        totalCost,
        refundReason,
        receipt,
        idemScope &&
          lockToken &&
          typeof idemStore.markRefundedInTx === 'function'
          ? {
              onBeforeCommit: async (tx: Prisma.TransactionClient) => {
                await idemStore.markRefundedInTx!(tx, idemScope, lockToken!);
                markedPrepRefundedInTx = true;
              },
            }
          : undefined
      );
      const prepFailResult = errorResult(
        502,
        'GENERATION_FAILED',
        'Failed to prepare layered thumbnail generation',
        {
          requested: validated.variants,
          succeeded: 0,
          failed: validated.variants,
          creditsCharged: refunded ? 0 : totalCost,
          creditsRefunded: refunded ? totalCost : 0,
          ...(!refunded ? { refundPending: true } : {}),
          errors: [{ index: 0, message: prepMessage }],
        }
      );
      if (idemScope && lockToken) {
        if (!refunded && typeof idemStore.markRefundPending === 'function') {
          await idemStore
            .markRefundPending(idemScope, lockToken, {
              kind: 'full',
              amount: totalCost,
              reason: refundReason,
              receipt,
              baseResult: prepFailResult,
            })
            .catch(() => {});
          lockToken = null;
        } else if (markedPrepRefundedInTx) {
          lockToken = null;
        } else if (refunded && typeof idemStore.markRefunded === 'function') {
          await idemStore
            .markRefunded(idemScope, lockToken)
            .then(() => {
              lockToken = null;
            })
            .catch(async () => {
              await releaseClaim(true);
            });
        } else {
          await releaseClaim(refunded);
        }
      }
      return prepFailResult;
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
        const bet = plannedBets?.[index];
        const renderPrompt =
          validated.layered && bet ? bet.scenePrompt : enrichedPrompt;
        const rawImageUrl = await generateFn({
          prompt: renderPrompt,
          style: validated.style,
          tier: validated.tier,
          variantIndex: index,
          ...(resolvedAssets.faceDataUris.length > 0
            ? { referenceImages: resolvedAssets.faceDataUris }
            : {}),
          ...(validated.layered ? { textFree: true } : {}),
        });

        const targetProjectId = await getOrCreateTargetProjectId();
        return persistSingleVariant({
          userId,
          projectId: targetProjectId,
          title: buildVariantTitle(
            validated.layered && bet?.headline
              ? `${bet.headline} — ${validated.prompt}`
              : validated.prompt,
            index,
            validated.variants
          ),
          prompt: validated.prompt,
          style: validated.style,
          tier: validated.tier,
          variationNumber: index + 1,
          rawImageUrl,
          layered: validated.layered,
          ...(bet ? { bet } : {}),
          ...(plannerFallback !== undefined ? { plannerFallback } : {}),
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
  let markedRefundedInTx = false;
  let finalResult: GenerateVariantsResult;
  let pendingSettlement: PendingRefundSettlement | null = null;

  if (succeeded === 0) {
    // Clean up shared logo/screenshot assets if zero variants persisted
    await deleteStorageAssetsBestEffort([
      uploadedLogo?.publicId,
      uploadedScreenshot?.publicId,
    ]);
    const refundReason = 'All variant generations failed';
    const refunded = await refundCredits(
      userId,
      totalCost,
      refundReason,
      receipt,
      idemScope && lockToken && typeof idemStore.markRefundedInTx === 'function'
        ? {
            onBeforeCommit: async (tx: Prisma.TransactionClient) => {
              await idemStore.markRefundedInTx!(tx, idemScope, lockToken!);
              markedRefundedInTx = true;
            },
          }
        : undefined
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
    if (refundFailed) {
      pendingSettlement = {
        kind: 'full',
        amount: totalCost,
        reason: refundReason,
        receipt,
        baseResult: finalResult,
      };
    }
  } else {
    const expectedRefund = failed * unitCost;
    const refundReason = `${failed} of ${validated.variants} variant generations failed`;
    let creditsRefunded = 0;
    let creditsCharged = succeeded * unitCost;

    if (failed > 0) {
      const refunded = await refundPartialCredits(
        userId,
        expectedRefund,
        refundReason,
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

    const resolvedProjectId = projectId ?? variants[0]?.projectId ?? '';
    finalResult = {
      statusCode: 200,
      body: {
        status: failed > 0 ? 'partial' : 'completed',
        projectId: resolvedProjectId,
        projectUrl: buildProjectUrl(resolvedProjectId),
        brandKitApplied,
        ...(validated.layered && plannerFallback !== undefined
          ? { plannerFallback, ...(plannerModel ? { plannerModel } : {}) }
          : {}),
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
    if (refundFailed) {
      pendingSettlement = {
        kind: 'partial',
        amount: expectedRefund,
        reason: refundReason,
        receipt,
        baseResult: finalResult,
      };
    }
  }

  // Persist final idempotency state:
  // - Failed refund -> recoverable 'refund_pending' (retried on same-key retry)
  // - Success / partial settled -> 'completed'
  // - Verified full 502 refund -> 'refunded' (committed in refund tx or fallback)
  if (idemScope && lockToken) {
    if (pendingSettlement) {
      const token = lockToken;
      let saved = false;
      for (let attempt = 1; attempt <= COMPLETE_MAX_ATTEMPTS; attempt += 1) {
        try {
          if (typeof idemStore.markRefundPending === 'function') {
            await idemStore.markRefundPending(
              idemScope,
              token,
              pendingSettlement
            );
          } else {
            await idemStore.complete(idemScope, token, {
              ...finalResult,
              body: { ...finalResult.body, idempotencyStatus: 'saved' },
            });
          }
          lockToken = null;
          saved = true;
          break;
        } catch (err) {
          logger.error(
            'Failed to persist refund_pending idempotency record',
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
          idempotencyStatus: saved ? 'saved' : 'unknown',
        },
      };
    } else if (finalResult.statusCode < 500) {
      const token = lockToken;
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
          lockToken = null;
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
          idempotencyStatus: saved ? 'saved' : 'unknown',
        },
      };
    } else if (markedRefundedInTx) {
      lockToken = null;
    } else if (typeof idemStore.markRefunded === 'function') {
      const token = lockToken;
      let marked = false;
      for (let attempt = 1; attempt <= COMPLETE_MAX_ATTEMPTS; attempt += 1) {
        try {
          await idemStore.markRefunded(idemScope, token);
          lockToken = null;
          marked = true;
          break;
        } catch (err) {
          logger.warn('Failed to mark idempotency record refunded', {
            userId,
            attempt,
            error: err instanceof Error ? err.message : String(err),
          });
          if (attempt < COMPLETE_MAX_ATTEMPTS) {
            await new Promise(resolve =>
              setTimeout(resolve, COMPLETE_RETRY_DELAY_MS * attempt)
            );
          }
        }
      }
      if (!marked) {
        await releaseClaim(true);
      }
    } else {
      await releaseClaim(true);
    }
  }

  return finalResult;
}

async function settlePendingRefund(
  userId: string,
  idemScope: IdempotencyScope,
  lockToken: string,
  settlement: PendingRefundSettlement,
  idemStore: VariantIdempotencyStore
): Promise<GenerateVariantsResult> {
  if (settlement.kind === 'full') {
    let markedInTx = false;
    const refunded = await refundCredits(
      userId,
      settlement.amount,
      settlement.reason,
      settlement.receipt,
      typeof idemStore.markRefundedInTx === 'function'
        ? {
            onBeforeCommit: async (tx: Prisma.TransactionClient) => {
              await idemStore.markRefundedInTx!(tx, idemScope, lockToken);
              markedInTx = true;
            },
          }
        : undefined
    );

    if (!refunded) {
      await idemStore
        .releaseSettlementLease?.(idemScope, lockToken)
        .catch(() => {});
      return settlement.baseResult;
    }

    if (!markedInTx) {
      if (typeof idemStore.markRefunded === 'function') {
        await idemStore.markRefunded(idemScope, lockToken).catch(err => {
          logger.warn('Standalone markRefunded failed after settlement', {
            userId,
            error: err instanceof Error ? err.message : String(err),
          });
        });
      } else {
        await idemStore
          .release(idemScope, lockToken, { allowChargedAfterFullRefund: true })
          .catch(() => {});
      }
    }

    const restBody: GenerateVariantsResponseBody = {
      ...settlement.baseResult.body,
    };
    delete restBody.refundPending;
    return {
      ...settlement.baseResult,
      body: {
        ...restBody,
        creditsCharged: 0,
        creditsRefunded: settlement.amount,
        idempotencyStatus: 'saved',
      },
    };
  }

  const restBody: GenerateVariantsResponseBody = {
    ...settlement.baseResult.body,
  };
  delete restBody.refundPending;
  const chargedBeforeRefund =
    settlement.baseResult.body.creditsCharged ?? settlement.receipt.amount;
  const settledResult: GenerateVariantsResult = {
    ...settlement.baseResult,
    body: {
      ...restBody,
      creditsCharged: Math.max(0, chargedBeforeRefund - settlement.amount),
      creditsRefunded: settlement.amount,
      idempotencyStatus: 'saved',
    },
  };

  let completedInTx = false;
  const refunded = await refundPartialCredits(
    userId,
    settlement.amount,
    settlement.reason,
    settlement.receipt,
    typeof idemStore.completeInTx === 'function'
      ? {
          onBeforeCommit: async (tx: Prisma.TransactionClient) => {
            await idemStore.completeInTx!(
              tx,
              idemScope,
              lockToken,
              settledResult
            );
            completedInTx = true;
          },
        }
      : undefined
  );

  if (!refunded) {
    await idemStore
      .releaseSettlementLease?.(idemScope, lockToken)
      .catch(() => {});
    return settlement.baseResult;
  }

  if (!completedInTx) {
    await idemStore.complete(idemScope, lockToken, settledResult);
  }

  return {
    ...settledResult,
    replayed: true,
    headers: {
      ...(settledResult.headers ?? {}),
      'Idempotent-Replayed': 'true',
    },
  };
}
