/**
 * Webhook Idempotency Service
 *
 * Centralizes cross-replica deduplication for Stripe and Polar webhook events
 * so routes and controllers never touch Prisma directly.
 *
 * Uses an atomic claim-first state machine backed by `(provider, webhookId)`
 * uniqueness and a per-attempt `lockToken` fencing UUID:
 *   1. `createMany({ skipDuplicates: true })` inserts a `status: 'processing'`
 *      claim row with a unique `lockToken`. Only the single winner executes
 *      `handler()`.
 *   2. While `handler()` runs, a fenced heartbeat renews `lockedAt` every
 *      `leaseTtlMs / 3` (capped by `maxLeaseDurationMs`, `.unref()`ed so it
 *      never blocks shutdown or Jest exit).
 *   3. On success, fenced `updateMany` matching `lockToken` transitions the
 *      row to `status: 'completed'` -> `processed`.
 *   4. On handler error, fenced `deleteMany` matching `lockToken` deletes ONLY
 *      this worker's claim row and rethrows so the provider retry can re-claim.
 *   5. Concurrent losers read the existing row and release their DB connection
 *      immediately: `'completed'` -> `duplicate` (200), stale `'processing'`
 *      (> leaseTtlMs, crash recovery) -> atomic conditional lease takeover with
 *      a fresh `lockToken`, fresh `'processing'` -> `in_progress`
 *      (503 Retry-After: 5).
 */

import { randomUUID } from 'crypto';
import { getPrisma } from '../../utils/prisma-factory';
import { logger } from '../../utils/logger';

export type WebhookProvider = 'stripe' | 'polar';

export type WebhookIdempotencyOutcome =
  | 'processed'
  | 'duplicate'
  | 'in_progress';

export const WEBHOOK_LEASE_TTL_MS = 120_000;

export interface WebhookIdempotencyPrisma {
  processedWebhookEvent: {
    findUnique: (args: {
      where: {
        provider_webhookId: {
          provider: string;
          webhookId: string;
        };
      };
      select: { id: true; status: true; lockedAt: true };
    }) => Promise<{
      id: string;
      status: string;
      lockedAt: Date;
    } | null>;
    createMany: (args: {
      data: Array<{
        provider: string;
        webhookId: string;
        eventType: string;
        status: string;
        lockedAt: Date;
        lockToken: string;
      }>;
      skipDuplicates: boolean;
    }) => Promise<{ count: number }>;
    update?: (args: {
      where: {
        provider_webhookId: {
          provider: string;
          webhookId: string;
        };
      };
      data: {
        status: string;
        processedAt: Date;
      };
    }) => Promise<unknown>;
    updateMany: (args: {
      where: {
        provider: string;
        webhookId: string;
        status: string;
        lockedAt?: { lt: Date };
        lockToken?: string;
      };
      data: {
        lockedAt?: Date;
        status?: string;
        processedAt?: Date;
        lockToken?: string | null;
      };
    }) => Promise<{ count: number }>;
    deleteMany: (args: {
      where: {
        provider: string;
        webhookId: string;
        status: string;
        lockToken: string;
      };
    }) => Promise<{ count: number }>;
  };
}

export interface ExecuteIdempotentWebhookParams<T> {
  provider: WebhookProvider;
  webhookId: string;
  eventType: string;
  handler: () => Promise<T>;
  prisma?: WebhookIdempotencyPrisma;
  leaseTtlMs?: number;
  heartbeatIntervalMs?: number;
  maxLeaseDurationMs?: number;
}

export interface ExecuteIdempotentWebhookResult {
  duplicate: boolean;
  inProgress: boolean;
  outcome: WebhookIdempotencyOutcome;
}

/**
 * Execute a webhook handler once per `[provider, webhookId]` using an atomic
 * claim-first lease fenced by `lockToken` with periodic heartbeat renewal so
 * concurrent duplicate deliveries never double-execute or clobber a new claim.
 */
export async function executeIdempotentWebhook<T>(
  params: ExecuteIdempotentWebhookParams<T>
): Promise<ExecuteIdempotentWebhookResult> {
  const db = params.prisma ?? getPrisma();
  const leaseTtlMs = params.leaseTtlMs ?? WEBHOOK_LEASE_TTL_MS;
  const heartbeatIntervalMs =
    params.heartbeatIntervalMs ?? Math.max(1_000, Math.floor(leaseTtlMs / 3));
  const maxLeaseDurationMs = params.maxLeaseDurationMs ?? leaseTtlMs * 5;
  const now = new Date();
  const lockToken = randomUUID();
  const key = {
    provider: params.provider,
    webhookId: params.webhookId,
  };

  const tryInsertClaim = () =>
    db.processedWebhookEvent.createMany({
      data: [
        {
          provider: params.provider,
          webhookId: params.webhookId,
          eventType: params.eventType,
          status: 'processing',
          lockedAt: now,
          lockToken,
        },
      ],
      skipDuplicates: true,
    });

  const claimed = await tryInsertClaim();
  let hasLock = claimed.count === 1;

  if (!hasLock) {
    const existing = await db.processedWebhookEvent.findUnique({
      where: { provider_webhookId: key },
      select: { id: true, status: true, lockedAt: true },
    });

    if (!existing) {
      // Previous worker likely failed and deleted its claim row mid-race; retry once.
      const retried = await tryInsertClaim();
      if (retried.count === 1) {
        hasLock = true;
      } else {
        return { duplicate: false, inProgress: true, outcome: 'in_progress' };
      }
    } else if (existing.status === 'completed') {
      return { duplicate: true, inProgress: false, outcome: 'duplicate' };
    } else {
      const cutoff = new Date(now.getTime() - leaseTtlMs);
      if (existing.lockedAt < cutoff) {
        const stolen = await db.processedWebhookEvent.updateMany({
          where: {
            provider: params.provider,
            webhookId: params.webhookId,
            status: 'processing',
            lockedAt: { lt: cutoff },
          },
          data: { lockedAt: now, lockToken },
        });
        if (stolen.count === 1) {
          hasLock = true;
        } else {
          return { duplicate: false, inProgress: true, outcome: 'in_progress' };
        }
      } else {
        return { duplicate: false, inProgress: true, outcome: 'in_progress' };
      }
    }
  }

  const startedAt = Date.now();
  let leaseLost = false;
  const heartbeat = setInterval(() => {
    if (Date.now() - startedAt >= maxLeaseDurationMs) {
      clearInterval(heartbeat);
      return;
    }
    void db.processedWebhookEvent
      .updateMany({
        where: {
          provider: params.provider,
          webhookId: params.webhookId,
          status: 'processing',
          lockToken,
        },
        data: { lockedAt: new Date() },
      })
      .then(result => {
        if (result.count === 0) {
          leaseLost = true;
          clearInterval(heartbeat);
        }
      })
      .catch(() => {
        // Ignore transient renewal errors; next tick or fenced finalize handles state.
      });
  }, heartbeatIntervalMs);
  heartbeat.unref?.();

  try {
    await params.handler();
  } catch (err) {
    await db.processedWebhookEvent
      .deleteMany({
        where: {
          provider: params.provider,
          webhookId: params.webhookId,
          status: 'processing',
          lockToken,
        },
      })
      .catch(() => {
        // Best-effort cleanup so provider retries can re-claim
      });
    throw err;
  } finally {
    clearInterval(heartbeat);
  }

  if (leaseLost) {
    logger.warn('Webhook lease lost before completion', {
      provider: params.provider,
      webhookId: params.webhookId,
      eventType: params.eventType,
    });
    return { duplicate: false, inProgress: false, outcome: 'processed' };
  }

  const finalized = await db.processedWebhookEvent.updateMany({
    where: {
      provider: params.provider,
      webhookId: params.webhookId,
      status: 'processing',
      lockToken,
    },
    data: {
      status: 'completed',
      processedAt: new Date(),
      lockToken: null,
    },
  });

  if (finalized.count === 0) {
    logger.warn('Webhook claim was replaced before finalization', {
      provider: params.provider,
      webhookId: params.webhookId,
      eventType: params.eventType,
    });
  }

  return { duplicate: false, inProgress: false, outcome: 'processed' };
}
