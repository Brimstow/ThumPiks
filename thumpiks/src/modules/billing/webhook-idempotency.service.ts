/**
 * Webhook Idempotency Service
 *
 * Centralizes cross-replica deduplication for Stripe and Polar webhook events
 * so routes and controllers never touch Prisma directly.
 *
 * Uses crash-safe post-handler recording (`findUnique` -> `handler()` ->
 * `createMany({ skipDuplicates: true })`): if a handler throws or the process
 * crashes mid-processing, no `ProcessedWebhookEvent` record is inserted, so
 * the provider's retry is never dropped. Downstream credit/renewal mutations
 * remain protected by their own DB unique constraints (`polarOrderId`,
 * `stripePaymentId`, `refundOfTransactionId`).
 */

import { getPrisma } from '../../utils/prisma-factory';

export type WebhookProvider = 'stripe' | 'polar';

export interface WebhookIdempotencyPrisma {
  processedWebhookEvent: {
    findUnique: (args: {
      where: {
        provider_webhookId: {
          provider: string;
          webhookId: string;
        };
      };
      select: { id: true };
    }) => Promise<{ id: string } | null>;
    createMany: (args: {
      data: Array<{
        provider: string;
        webhookId: string;
        eventType: string;
      }>;
      skipDuplicates: boolean;
    }) => Promise<{ count: number }>;
  };
}

export interface ExecuteIdempotentWebhookParams<T> {
  provider: WebhookProvider;
  webhookId: string;
  eventType: string;
  handler: () => Promise<T>;
  prisma?: WebhookIdempotencyPrisma;
}

/**
 * Execute a webhook handler once per `[provider, webhookId]`, recording
 * completion only after the handler resolves cleanly.
 */
export async function executeIdempotentWebhook<T>(
  params: ExecuteIdempotentWebhookParams<T>
): Promise<{ duplicate: boolean }> {
  const db = params.prisma ?? getPrisma();

  const existing = await db.processedWebhookEvent.findUnique({
    where: {
      provider_webhookId: {
        provider: params.provider,
        webhookId: params.webhookId,
      },
    },
    select: { id: true },
  });

  if (existing) {
    return { duplicate: true };
  }

  await params.handler();

  await db.processedWebhookEvent.createMany({
    data: [
      {
        provider: params.provider,
        webhookId: params.webhookId,
        eventType: params.eventType,
      },
    ],
    skipDuplicates: true,
  });

  return { duplicate: false };
}
