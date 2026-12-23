/**
 * Polar Webhook Routes
 *
 * Handles incoming Polar webhook events for subscription and order lifecycle.
 * Uses @polar-sh/sdk validateEvent() for signature verification and persists
 * `webhook-id` in `ProcessedWebhookEvent` for cross-replica idempotency.
 *
 * POST /api/polar/webhook
 */

import { Router, Request, Response } from 'express';
// Use require() because moduleResolution: "node" can't resolve @polar-sh/sdk subpath exports
// eslint-disable-next-line @typescript-eslint/no-var-requires
const {
  validateEvent,
  WebhookVerificationError,
} = require('@polar-sh/sdk/webhooks');
import {
  handlePolarSubscriptionActive,
  handlePolarSubscriptionCancelled,
  handlePolarSubscriptionRenewed,
  handlePolarSubscriptionUpdated,
} from '../subscription/subscription.service';
import { addPurchasedCredits } from '../credit/credit.service';
import { executeIdempotentWebhook } from './webhook-idempotency.service';
import { logger } from '../../utils/logger';

type PolarDateValue = Date | string | null | undefined;

interface PolarOrderSubscription {
  current_period_start?: PolarDateValue;
  currentPeriodStart?: PolarDateValue;
  current_period_end?: PolarDateValue;
  currentPeriodEnd?: PolarDateValue;
}

interface PolarWebhookEvent {
  type: string;
  data: {
    id: string;
    status?: string;
    metadata?: Record<string, string>;
    customer_id?: string;
    customerId?: string;
    subscription_id?: string;
    subscriptionId?: string;
    subscription?: PolarOrderSubscription | null;
    product_id?: string;
    productId?: string;
    billing_reason?: string;
    billingReason?: string;
    current_period_start?: PolarDateValue;
    currentPeriodStart?: PolarDateValue;
    current_period_end?: PolarDateValue;
    currentPeriodEnd?: PolarDateValue;
    cancel_at_period_end?: boolean;
    cancelAtPeriodEnd?: boolean;
  };
}

interface RawBodyRequest extends Request {
  rawBody?: Buffer;
}

const router = Router();

/**
 * Parse a Polar timestamp that may be either a Date (from SDK validateEvent)
 * or an ISO string into a valid Date, or undefined when missing/invalid.
 */
export function parseOptionalDate(value: PolarDateValue): Date | undefined {
  if (!value) return undefined;
  const parsed =
    value instanceof Date ? new Date(value.getTime()) : new Date(value);
  return Number.isNaN(parsed.getTime()) ? undefined : parsed;
}

/**
 * Extract billing period bounds from a Polar order payload, preferring the
 * nested `order.subscription` object emitted by @polar-sh/sdk v0.x/v1.x.
 */
export function extractPolarOrderPeriod(order: PolarWebhookEvent['data']): {
  periodStart?: Date | undefined;
  periodEnd?: Date | undefined;
} {
  const periodStart = parseOptionalDate(
    order.subscription?.currentPeriodStart ??
      order.subscription?.current_period_start ??
      order.currentPeriodStart ??
      order.current_period_start
  );
  const periodEnd = parseOptionalDate(
    order.subscription?.currentPeriodEnd ??
      order.subscription?.current_period_end ??
      order.currentPeriodEnd ??
      order.current_period_end
  );
  return { periodStart, periodEnd };
}

/**
 * POST /api/polar/webhook
 *
 * Polar sends standard-webhook headers:
 *   webhook-id, webhook-timestamp, webhook-signature
 *
 * The raw body is already captured by the JSON parser (req.rawBody).
 */
router.post('/webhook', async (req: RawBodyRequest, res: Response) => {
  const webhookSecret = process.env.POLAR_WEBHOOK_SECRET;

  if (!webhookSecret) {
    logger.error('POLAR_WEBHOOK_SECRET is not configured');
    return res.status(500).json({ error: 'Webhook secret not configured' });
  }

  // Polar uses standard-webhook headers for signature verification
  const webhookId = ((req.headers['webhook-id'] as string) || '').trim();
  const headers: Record<string, string> = {
    'webhook-id': webhookId,
    'webhook-timestamp': (req.headers['webhook-timestamp'] as string) || '',
    'webhook-signature': (req.headers['webhook-signature'] as string) || '',
  };

  if (!webhookId) {
    logger.warn('Rejected Polar webhook missing webhook-id header');
    return res.status(400).json({ error: 'Missing webhook-id header' });
  }

  // Use raw body for signature verification
  const rawBody = req.rawBody;
  if (!rawBody) {
    logger.error('Raw body not available for Polar webhook verification');
    return res.status(400).json({ error: 'Raw body not available' });
  }

  let event: PolarWebhookEvent;

  try {
    event = validateEvent(
      rawBody.toString('utf-8'),
      headers,
      webhookSecret
    ) as PolarWebhookEvent;
  } catch (err: unknown) {
    if (err instanceof WebhookVerificationError) {
      logger.error('Polar webhook signature verification failed', err as Error);
      return res.status(400).json({ error: 'Invalid webhook signature' });
    }
    logger.error('Polar webhook parsing failed', err as Error);
    return res.status(400).json({ error: 'Invalid webhook payload' });
  }

  try {
    const { duplicate } = await executeIdempotentWebhook({
      provider: 'polar',
      webhookId,
      eventType: event.type,
      handler: async () => {
        switch (event.type) {
          // ── Checkout Events ─────────────────────────────────────────
          case 'checkout.created':
          case 'checkout.updated': {
            const checkout = event.data;

            // Only act on successful subscription checkouts
            if (checkout.status !== 'succeeded') {
              logger.info('Polar checkout event (non-succeeded)', {
                status: checkout.status,
                checkoutId: checkout.id,
              });
              break;
            }

            const metadata = checkout.metadata || {};
            if (metadata.type === 'credit_pack_purchase') {
              logger.info(
                'Skipping subscription activation for credit pack checkout',
                {
                  checkoutId: checkout.id,
                }
              );
              break;
            }

            const userId = metadata.userId || '';
            const planId = metadata.planId || '';
            const billingCycle =
              (metadata.billingCycle as 'monthly' | 'annual') || 'monthly';
            const customerId =
              checkout.customer_id || checkout.customerId || '';
            // subscription_id may be null on checkout.updated; subscription.active fills it later
            const subscriptionId =
              checkout.subscription_id || checkout.subscriptionId || '';
            const productId = checkout.product_id || checkout.productId;

            if (!userId || !planId) {
              logger.error(
                'Polar checkout.succeeded missing metadata',
                undefined,
                {
                  checkoutId: checkout.id,
                  userId,
                  planId,
                }
              );
              break;
            }

            await handlePolarSubscriptionActive({
              subscriptionId,
              customerId,
              userId,
              planId,
              billingCycle,
              polarProductId: productId,
            });

            logger.info(
              'Polar checkout.succeeded handled — subscription activated',
              {
                checkoutId: checkout.id,
                userId,
                planId,
                billingCycle,
                customerId,
                subscriptionId: subscriptionId || '(pending)',
              }
            );
            break;
          }

          // ── Subscription Events ──────────────────────────────────────
          case 'subscription.active': {
            const sub = event.data;
            const metadata = sub.metadata || {};
            const periodStart = parseOptionalDate(
              sub.current_period_start || sub.currentPeriodStart
            );
            const periodEnd = parseOptionalDate(
              sub.current_period_end || sub.currentPeriodEnd
            );
            const productId = sub.product_id || sub.productId;

            // If metadata exists, do full activation (fallback if checkout event missed)
            if (metadata.userId && metadata.planId) {
              await handlePolarSubscriptionActive({
                subscriptionId: sub.id,
                customerId: sub.customerId || sub.customer_id || '',
                userId: metadata.userId,
                planId: metadata.planId,
                billingCycle:
                  (metadata.billingCycle as 'monthly' | 'annual') || 'monthly',
                periodStart,
                periodEnd,
                polarProductId: productId,
              });
            } else {
              // No metadata — sync status/period without blindly resetting credits
              await handlePolarSubscriptionUpdated({
                subscriptionId: sub.id,
                status: sub.status || 'active',
                cancelAtPeriodEnd:
                  sub.cancel_at_period_end ?? sub.cancelAtPeriodEnd,
                currentPeriodStart: periodStart,
                currentPeriodEnd: periodEnd,
                productId,
              });
            }

            logger.info('Polar subscription.active handled', {
              subscriptionId: sub.id,
              userId: metadata.userId || '(no metadata)',
            });
            break;
          }

          case 'subscription.canceled': {
            const sub = event.data;
            await handlePolarSubscriptionCancelled(sub.id);

            logger.info('Polar subscription.canceled handled', {
              subscriptionId: sub.id,
            });
            break;
          }

          case 'subscription.revoked': {
            const sub = event.data;
            await handlePolarSubscriptionCancelled(sub.id);

            logger.info('Polar subscription.revoked handled', {
              subscriptionId: sub.id,
            });
            break;
          }

          case 'subscription.updated': {
            const sub = event.data;
            await handlePolarSubscriptionUpdated({
              subscriptionId: sub.id,
              status: sub.status,
              cancelAtPeriodEnd:
                sub.cancel_at_period_end ?? sub.cancelAtPeriodEnd,
              currentPeriodStart: parseOptionalDate(
                sub.current_period_start || sub.currentPeriodStart
              ),
              currentPeriodEnd: parseOptionalDate(
                sub.current_period_end || sub.currentPeriodEnd
              ),
              productId: sub.product_id || sub.productId,
            });

            logger.info('Polar subscription.updated handled', {
              subscriptionId: sub.id,
              status: sub.status,
            });
            break;
          }

          // ── Order Events (Credit Packs & Subscription Renewals) ─────
          case 'order.paid': {
            const order = event.data;
            const metadata = order.metadata || {};
            const billingReason = order.billing_reason || order.billingReason;
            const subscriptionId =
              order.subscription_id || order.subscriptionId;

            if (
              metadata.type === 'credit_pack_purchase' &&
              metadata.userId &&
              metadata.packId
            ) {
              await addPurchasedCredits(
                metadata.userId,
                metadata.packId,
                order.id,
                'polar'
              );

              logger.info('Polar credit pack purchase completed', {
                orderId: order.id,
                userId: metadata.userId,
                packId: metadata.packId,
              });
            } else if (
              billingReason === 'subscription_cycle' &&
              subscriptionId
            ) {
              const { periodStart, periodEnd } = extractPolarOrderPeriod(order);
              await handlePolarSubscriptionRenewed(subscriptionId, {
                orderId: order.id,
                periodStart,
                periodEnd,
              });

              logger.info('Polar subscription cycle order handled', {
                orderId: order.id,
                subscriptionId,
              });
            }
            break;
          }

          default:
            logger.info('Unhandled Polar webhook event type', {
              type: event.type,
            });
        }
      },
    });

    if (duplicate) {
      logger.info('Duplicate Polar webhook ignored (idempotent)', {
        webhookId,
        eventType: event.type,
      });
      return res.status(200).json({ received: true, duplicate: true });
    }

    return res.status(200).json({ received: true });
  } catch (error) {
    logger.error('Polar webhook processing failed', error as Error, {
      webhookId,
      eventType: event.type,
    });
    return res.status(500).json({ error: 'Webhook processing failed' });
  }
});

export default router;
