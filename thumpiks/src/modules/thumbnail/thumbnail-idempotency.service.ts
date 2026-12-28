/**
 * Shared Transactional API Idempotency Service.
 *
 * Extracted from thumbnail-variant-generation.service.ts so both variant
 * generation and surgical edits share one Postgres store, one singleton,
 * one fencing contract, and identical lock ordering:
 *   Subscription -> CreditTransaction -> ApiIdempotencyRecord
 */

import { Prisma, PrismaClient } from '@prisma/client';
import { v4 as uuidv4 } from 'uuid';
import { getPrisma } from '../../utils/prisma-factory';
import { logger } from '../../utils/logger';
import {
  deductCreditsWithReceipt,
  refundCredits,
  refundPartialCredits,
  type CreditDeductionReceipt,
} from '../credit/credit.service';
import { safeRefundCredits } from '../credit/credit-refund.util';

export const MAX_IDEMPOTENCY_KEY_LENGTH = 255;
export const IDEMPOTENCY_TTL_MS = 24 * 60 * 60 * 1000;
export const IDEMPOTENCY_LEASE_MS = 5 * 60 * 1000;
export const REFUND_SETTLE_LEASE_MS = 30 * 1000;
export const IDEMPOTENCY_HEARTBEAT_MS = 90 * 1000;
export const IDEMPOTENCY_CLEANUP_INTERVAL_MS = 10 * 60 * 1000;
export const COMPLETE_MAX_ATTEMPTS = 3;
export const COMPLETE_RETRY_DELAY_MS = 50;

export interface IdempotentResult<TBody = Record<string, unknown>> {
  statusCode: number;
  body: TBody;
  headers?: Record<string, string>;
  replayed?: boolean;
}

export interface IdempotencyScope {
  userId: string;
  route: string;
  idempotencyKey: string;
}

export interface PendingRefundSettlement<
  TResult extends IdempotentResult<object> = IdempotentResult<
    Record<string, unknown>
  >,
> {
  kind: 'full' | 'partial';
  amount: number;
  reason: string;
  receipt: CreditDeductionReceipt;
  baseResult: TResult;
}

export type IdempotencyClaimOutcome<
  TResult extends IdempotentResult<object> = IdempotentResult<
    Record<string, unknown>
  >,
> =
  | { status: 'claimed'; lockToken: string }
  | { status: 'in_flight' }
  | { status: 'mismatch' }
  | { status: 'completed'; result: TResult }
  | {
      status: 'refund_pending';
      lockToken: string;
      settlement: PendingRefundSettlement<TResult>;
    };

export interface IdempotencyReleaseOptions {
  /** Only true after verified full credit refund on a 502 all-failed batch. */
  allowChargedAfterFullRefund?: boolean;
}

export interface ApiIdempotencyStore<
  TResult extends IdempotentResult<object> = IdempotentResult<
    Record<string, unknown>
  >,
> {
  claim(
    scope: IdempotencyScope,
    requestHash: string
  ): Promise<IdempotencyClaimOutcome<TResult>>;
  markCharged?(scope: IdempotencyScope, lockToken: string): Promise<void>;
  markChargedInTx?(
    tx: Prisma.TransactionClient,
    scope: IdempotencyScope,
    lockToken: string
  ): Promise<void>;
  markRefundPending?(
    scope: IdempotencyScope,
    lockToken: string,
    settlement: PendingRefundSettlement<TResult>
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
    result: TResult
  ): Promise<void>;
  completeInTx?(
    tx: Prisma.TransactionClient,
    scope: IdempotencyScope,
    lockToken: string,
    result: TResult
  ): Promise<void>;
  release(
    scope: IdempotencyScope,
    lockToken: string,
    options?: IdempotencyReleaseOptions
  ): Promise<void>;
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

/**
 * In-memory idempotency store used by lightweight unit tests.
 */
export class InMemoryApiIdempotencyStore<
  TResult extends IdempotentResult<object> = IdempotentResult<
    Record<string, unknown>
  >,
> implements ApiIdempotencyStore<TResult>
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
      result?: TResult;
      settlement?: PendingRefundSettlement<TResult>;
    }
  >();

  private key(scope: IdempotencyScope): string {
    return `${scope.userId}:${scope.route}:${scope.idempotencyKey}`;
  }

  async claim(
    scope: IdempotencyScope,
    requestHash: string
  ): Promise<IdempotencyClaimOutcome<TResult>> {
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
    if (existing?.status !== 'processing' || existing.lockToken !== lockToken) {
      throw new Error('Idempotency charged fence lost');
    }
    this.records.set(k, {
      ...existing,
      status: 'charged',
      lockedAt: Date.now(),
    });
  }

  async markRefundPending(
    scope: IdempotencyScope,
    lockToken: string,
    settlement: PendingRefundSettlement<TResult>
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
    result: TResult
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
export class PostgresApiIdempotencyStore<
  TResult extends IdempotentResult<object> = IdempotentResult<
    Record<string, unknown>
  >,
> implements ApiIdempotencyStore<TResult>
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
  ): Promise<IdempotencyClaimOutcome<TResult>> {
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
        existing.responseBody as unknown as PendingRefundSettlement<TResult> | null;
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
          body: existing.responseBody as unknown as TResult['body'],
        } as TResult,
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
    settlement: PendingRefundSettlement<TResult>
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
    result: TResult
  ): Promise<void> {
    await this.completeInTx(this.prisma, scope, lockToken, result);
  }

  async completeInTx(
    tx: Prisma.TransactionClient,
    scope: IdempotencyScope,
    lockToken: string,
    result: TResult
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

let sharedApiIdempotencyStore: PostgresApiIdempotencyStore | null = null;
export function getSharedApiIdempotencyStore<
  TResult extends IdempotentResult<object> = IdempotentResult<
    Record<string, unknown>
  >,
>(): ApiIdempotencyStore<TResult> {
  if (!sharedApiIdempotencyStore) {
    sharedApiIdempotencyStore = new PostgresApiIdempotencyStore();
  }
  return sharedApiIdempotencyStore as unknown as ApiIdempotencyStore<TResult>;
}

// =========================================================================
// Shared Transactional Helpers
// =========================================================================

async function delayRetry(attempt: number): Promise<void> {
  if (attempt < COMPLETE_MAX_ATTEMPTS) {
    await new Promise(resolve =>
      setTimeout(resolve, COMPLETE_RETRY_DELAY_MS * attempt)
    );
  }
}

function logCriticalBillingReconciliation(
  userId: string,
  amount: number,
  reason: string,
  transactionId: string,
  error?: unknown,
  context?: Record<string, unknown>
): void {
  logger.error(
    'CRITICAL: Credit refund failed; manual reconciliation required',
    error instanceof Error ? error : new Error('Credit refund returned false'),
    {
      category: 'billing-reconciliation',
      userId,
      amount,
      reason,
      transactionId,
      ...context,
    }
  );
}

/**
 * Start a periodic lease-renewal heartbeat for an active idempotency claim.
 * Returns a stop callback that clears the timer safely.
 */
export function startIdempotencyHeartbeat<
  TResult extends IdempotentResult<object>,
>(
  userId: string,
  idemScope: IdempotencyScope | null,
  lockToken: string | null,
  idemStore: ApiIdempotencyStore<TResult>
): () => void {
  if (!idemScope || !lockToken || typeof idemStore.renew !== 'function') {
    return () => {};
  }
  const activeToken = lockToken;
  const timer = setInterval(() => {
    void idemStore.renew?.(idemScope, activeToken).catch(err => {
      logger.warn('Failed to renew idempotency lease (non-fatal)', {
        userId,
        error: err instanceof Error ? err.message : String(err),
      });
    });
  }, IDEMPOTENCY_HEARTBEAT_MS);
  timer.unref?.();
  return () => clearInterval(timer);
}

/**
 * Persist a `completed` idempotency record with retry.
 */
export async function completeIdempotencyWithRetry<
  TResult extends IdempotentResult<object>,
>(
  idemStore: ApiIdempotencyStore<TResult>,
  idemScope: IdempotencyScope,
  lockToken: string,
  result: TResult,
  userId: string
): Promise<boolean> {
  for (let attempt = 1; attempt <= COMPLETE_MAX_ATTEMPTS; attempt += 1) {
    try {
      await idemStore.complete(idemScope, lockToken, result);
      return true;
    } catch (err) {
      logger.error(
        'Failed to persist completed idempotency record',
        err instanceof Error ? err : new Error(String(err)),
        { userId, attempt, maxAttempts: COMPLETE_MAX_ATTEMPTS }
      );
      await delayRetry(attempt);
    }
  }
  return false;
}

/**
 * Release an idempotency claim with retry.
 */
export async function releaseIdempotencyClaimWithRetry<
  TResult extends IdempotentResult<object>,
>(
  idemStore: ApiIdempotencyStore<TResult>,
  idemScope: IdempotencyScope,
  lockToken: string,
  allowChargedAfterFullRefund: boolean,
  userId: string
): Promise<boolean> {
  for (let attempt = 1; attempt <= COMPLETE_MAX_ATTEMPTS; attempt += 1) {
    try {
      await idemStore.release(
        idemScope,
        lockToken,
        allowChargedAfterFullRefund
          ? { allowChargedAfterFullRefund: true }
          : undefined
      );
      return true;
    } catch (err) {
      logger.warn('Failed to release idempotency claim', {
        userId,
        attempt,
        maxAttempts: COMPLETE_MAX_ATTEMPTS,
        error: err instanceof Error ? err.message : String(err),
      });
      await delayRetry(attempt);
    }
  }
  return false;
}

async function markRefundedWithRetry<TResult extends IdempotentResult<object>>(
  idemStore: ApiIdempotencyStore<TResult>,
  idemScope: IdempotencyScope,
  lockToken: string,
  userId: string
): Promise<boolean> {
  if (typeof idemStore.markRefunded !== 'function') {
    return false;
  }
  for (let attempt = 1; attempt <= COMPLETE_MAX_ATTEMPTS; attempt += 1) {
    try {
      await idemStore.markRefunded(idemScope, lockToken);
      return true;
    } catch (err) {
      logger.warn('Failed to mark idempotency record refunded', {
        userId,
        attempt,
        error: err instanceof Error ? err.message : String(err),
      });
      await delayRetry(attempt);
    }
  }
  return false;
}

async function markRefundPendingWithRetry<
  TResult extends IdempotentResult<object>,
>(
  idemStore: ApiIdempotencyStore<TResult>,
  idemScope: IdempotencyScope,
  lockToken: string,
  settlement: PendingRefundSettlement<TResult>,
  userId: string
): Promise<boolean> {
  for (let attempt = 1; attempt <= COMPLETE_MAX_ATTEMPTS; attempt += 1) {
    try {
      if (typeof idemStore.markRefundPending === 'function') {
        await idemStore.markRefundPending(idemScope, lockToken, settlement);
      } else {
        await idemStore.complete(idemScope, lockToken, {
          ...settlement.baseResult,
          body: {
            ...(settlement.baseResult.body as Record<string, unknown>),
            idempotencyStatus: 'saved',
          } as TResult['body'],
        });
      }
      return true;
    } catch (err) {
      logger.error(
        'Failed to persist refund_pending idempotency record',
        err instanceof Error ? err : new Error(String(err)),
        { userId, attempt, maxAttempts: COMPLETE_MAX_ATTEMPTS }
      );
      await delayRetry(attempt);
    }
  }
  return false;
}

/**
 * Atomically deduct credits and transition the idempotency record to `'charged'`
 * inside the same DB transaction (`Subscription -> CreditTransaction -> ApiIdempotencyRecord`).
 * Falls back to standalone `markCharged` for stores without `markChargedInTx`,
 * refunding immediately if that transition throws.
 */
export async function chargeCreditsWithIdempotency<
  TResult extends IdempotentResult<object>,
>(params: {
  userId: string;
  amount: number;
  description: string;
  thumbnailId?: string;
  idemScope: IdempotencyScope | null;
  lockToken: string | null;
  idemStore: ApiIdempotencyStore<TResult>;
}): Promise<CreditDeductionReceipt | null> {
  const {
    userId,
    amount,
    description,
    thumbnailId,
    idemScope,
    lockToken,
    idemStore,
  } = params;

  let markedChargedInTx = false;
  const useTxHook =
    Boolean(idemScope) &&
    Boolean(lockToken) &&
    typeof idemStore.markChargedInTx === 'function';

  const receipt = useTxHook
    ? await deductCreditsWithReceipt(userId, amount, description, thumbnailId, {
        onBeforeCommit: async (tx: Prisma.TransactionClient) => {
          await idemStore.markChargedInTx!(tx, idemScope!, lockToken!);
          markedChargedInTx = true;
        },
      })
    : await deductCreditsWithReceipt(userId, amount, description, thumbnailId);

  if (!receipt) {
    return null;
  }

  if (
    idemScope &&
    lockToken &&
    !markedChargedInTx &&
    typeof idemStore.markCharged === 'function'
  ) {
    try {
      await idemStore.markCharged(idemScope, lockToken);
    } catch (err) {
      await safeRefundCredits(
        userId,
        amount,
        'Idempotency charge state transition failed',
        receipt,
        { route: idemScope.route }
      );
      throw err;
    }
  }

  return receipt;
}

export interface RefundIdempotencyOutcome {
  refunded: boolean;
  creditsRefunded: number;
  refundPending: boolean;
  consumedLockToken: boolean;
  idempotencyStatus?: 'saved' | 'unknown';
}

/**
 * Refund the full charge and transition the idempotency record atomically to
 * `'refunded'` (with `P2002` short-circuit fallback). On refund failure,
 * persists a recoverable `'refund_pending'` record and logs CRITICAL alert.
 */
export async function refundFullWithIdempotency<
  TResult extends IdempotentResult<object>,
>(params: {
  userId: string;
  amount: number;
  reason: string;
  receipt: CreditDeductionReceipt;
  idemScope: IdempotencyScope | null;
  lockToken: string | null;
  idemStore: ApiIdempotencyStore<TResult>;
  buildPendingResult?: () => TResult;
  context?: Record<string, unknown>;
}): Promise<RefundIdempotencyOutcome> {
  const {
    userId,
    amount,
    reason,
    receipt,
    idemScope,
    lockToken,
    idemStore,
    buildPendingResult,
    context,
  } = params;

  let markedRefundedInTx = false;
  let refunded = false;
  let refundError: unknown = null;

  const useRefundTxHook =
    Boolean(idemScope) &&
    Boolean(lockToken) &&
    typeof idemStore.markRefundedInTx === 'function';

  try {
    refunded = useRefundTxHook
      ? await refundCredits(userId, amount, reason, receipt, {
          onBeforeCommit: async (tx: Prisma.TransactionClient) => {
            await idemStore.markRefundedInTx!(tx, idemScope!, lockToken!);
            markedRefundedInTx = true;
          },
        })
      : await refundCredits(userId, amount, reason, receipt);
  } catch (err) {
    refundError = err;
    refunded = false;
  }

  if (!refunded) {
    logCriticalBillingReconciliation(
      userId,
      amount,
      reason,
      receipt.transactionId,
      refundError,
      context
    );
    if (idemScope && lockToken && buildPendingResult) {
      const baseResult = buildPendingResult();
      const saved = await markRefundPendingWithRetry(
        idemStore,
        idemScope,
        lockToken,
        {
          kind: 'full',
          amount,
          reason,
          receipt,
          baseResult,
        },
        userId
      );
      return {
        refunded: false,
        creditsRefunded: 0,
        refundPending: true,
        consumedLockToken: saved,
        idempotencyStatus: saved ? 'saved' : 'unknown',
      };
    }
    return {
      refunded: false,
      creditsRefunded: 0,
      refundPending: true,
      consumedLockToken: false,
    };
  }

  // Refund succeeded (or idempotent P2002 short-circuit)
  if (!idemScope || !lockToken) {
    return {
      refunded: true,
      creditsRefunded: amount,
      refundPending: false,
      consumedLockToken: false,
    };
  }

  if (markedRefundedInTx) {
    return {
      refunded: true,
      creditsRefunded: amount,
      refundPending: false,
      consumedLockToken: true,
    };
  }

  const marked = await markRefundedWithRetry(
    idemStore,
    idemScope,
    lockToken,
    userId
  );
  if (!marked) {
    await releaseIdempotencyClaimWithRetry(
      idemStore,
      idemScope,
      lockToken,
      true,
      userId
    );
  }
  return {
    refunded: true,
    creditsRefunded: amount,
    refundPending: false,
    consumedLockToken: true,
  };
}

/**
 * Partially refund credits and atomically complete the idempotency record
 * inside the same DB transaction (with `P2002` short-circuit fallback).
 * On refund failure, persists a recoverable `'refund_pending'` record.
 */
export async function refundPartialAndCompleteWithIdempotency<
  TResult extends IdempotentResult<object>,
>(params: {
  userId: string;
  refundAmount: number;
  reason: string;
  receipt: CreditDeductionReceipt;
  idemScope: IdempotencyScope | null;
  lockToken: string | null;
  idemStore: ApiIdempotencyStore<TResult>;
  settledResult: TResult;
  buildPendingResult: () => TResult;
  context?: Record<string, unknown>;
}): Promise<RefundIdempotencyOutcome> {
  const {
    userId,
    refundAmount,
    reason,
    receipt,
    idemScope,
    lockToken,
    idemStore,
    settledResult,
    buildPendingResult,
    context,
  } = params;

  let completedInTx = false;
  let refunded = false;
  let refundError: unknown = null;

  const useCompleteTxHook =
    Boolean(idemScope) &&
    Boolean(lockToken) &&
    typeof idemStore.completeInTx === 'function';

  try {
    refunded = useCompleteTxHook
      ? await refundPartialCredits(userId, refundAmount, reason, receipt, {
          onBeforeCommit: async (tx: Prisma.TransactionClient) => {
            await idemStore.completeInTx!(
              tx,
              idemScope!,
              lockToken!,
              settledResult
            );
            completedInTx = true;
          },
        })
      : await refundPartialCredits(userId, refundAmount, reason, receipt);
  } catch (err) {
    refundError = err;
    refunded = false;
  }

  if (!refunded) {
    logCriticalBillingReconciliation(
      userId,
      refundAmount,
      reason,
      receipt.transactionId,
      refundError,
      context
    );
    if (idemScope && lockToken) {
      const baseResult = buildPendingResult();
      const saved = await markRefundPendingWithRetry(
        idemStore,
        idemScope,
        lockToken,
        {
          kind: 'partial',
          amount: refundAmount,
          reason,
          receipt,
          baseResult,
        },
        userId
      );
      return {
        refunded: false,
        creditsRefunded: 0,
        refundPending: true,
        consumedLockToken: saved,
        idempotencyStatus: saved ? 'saved' : 'unknown',
      };
    }
    return {
      refunded: false,
      creditsRefunded: 0,
      refundPending: true,
      consumedLockToken: false,
    };
  }

  if (!idemScope || !lockToken) {
    return {
      refunded: true,
      creditsRefunded: refundAmount,
      refundPending: false,
      consumedLockToken: false,
    };
  }

  if (completedInTx) {
    return {
      refunded: true,
      creditsRefunded: refundAmount,
      refundPending: false,
      consumedLockToken: true,
      idempotencyStatus: 'saved',
    };
  }

  const saved = await completeIdempotencyWithRetry(
    idemStore,
    idemScope,
    lockToken,
    settledResult,
    userId
  );
  return {
    refunded: true,
    creditsRefunded: refundAmount,
    refundPending: false,
    consumedLockToken: saved,
    idempotencyStatus: saved ? 'saved' : 'unknown',
  };
}

/**
 * Settle a previously recorded `'refund_pending'` claim on same-key retry
 * (both `'full'` and `'partial'`). Releases the settlement lease if the retry
 * refund still fails so subsequent retries can try again.
 */
export async function settlePendingRefund<
  TBody extends {
    creditsCharged?: number;
    creditsRefunded?: number;
    refundPending?: boolean;
    idempotencyStatus?: 'saved' | 'unknown';
  },
  TResult extends IdempotentResult<TBody> = IdempotentResult<TBody>,
>(
  userId: string,
  idemScope: IdempotencyScope,
  lockToken: string,
  settlement: PendingRefundSettlement<TResult>,
  idemStore: ApiIdempotencyStore<TResult>
): Promise<TResult> {
  if (settlement.kind === 'full') {
    let markedInTx = false;
    let refunded = false;
    let refundError: unknown = null;
    try {
      refunded = await refundCredits(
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
    } catch (err) {
      refundError = err;
      refunded = false;
    }

    if (!refunded) {
      logCriticalBillingReconciliation(
        userId,
        settlement.amount,
        settlement.reason,
        settlement.receipt.transactionId,
        refundError,
        { route: idemScope.route, settlement: 'full' }
      );
      await idemStore
        .releaseSettlementLease?.(idemScope, lockToken)
        .catch(() => {});
      return settlement.baseResult;
    }

    if (!markedInTx) {
      const marked = await markRefundedWithRetry(
        idemStore,
        idemScope,
        lockToken,
        userId
      );
      if (!marked) {
        await releaseIdempotencyClaimWithRetry(
          idemStore,
          idemScope,
          lockToken,
          true,
          userId
        );
      }
    }

    const restBody: TBody = {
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

  const restBody: TBody = {
    ...settlement.baseResult.body,
  };
  delete restBody.refundPending;
  const chargedBeforeRefund =
    typeof settlement.baseResult.body.creditsCharged === 'number'
      ? settlement.baseResult.body.creditsCharged
      : settlement.receipt.amount;
  const settledResult: TResult = {
    ...settlement.baseResult,
    body: {
      ...restBody,
      creditsCharged: Math.max(0, chargedBeforeRefund - settlement.amount),
      creditsRefunded: settlement.amount,
      idempotencyStatus: 'saved',
    },
  };

  let completedInTx = false;
  let refunded = false;
  let refundError: unknown = null;
  try {
    refunded = await refundPartialCredits(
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
  } catch (err) {
    refundError = err;
    refunded = false;
  }

  if (!refunded) {
    logCriticalBillingReconciliation(
      userId,
      settlement.amount,
      settlement.reason,
      settlement.receipt.transactionId,
      refundError,
      { route: idemScope.route, settlement: 'partial' }
    );
    await idemStore
      .releaseSettlementLease?.(idemScope, lockToken)
      .catch(() => {});
    return settlement.baseResult;
  }

  if (!completedInTx) {
    await completeIdempotencyWithRetry(
      idemStore,
      idemScope,
      lockToken,
      settledResult,
      userId
    );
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
