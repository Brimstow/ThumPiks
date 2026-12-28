import { Request, Response } from 'express';
import { AuthRequest } from '../../types/auth';
import {
  createCheckoutSession,
  getCurrentSubscription,
  ensureFreeSubscription,
  cancelSubscription,
  deductCredits,
  handleCheckoutComplete,
  handleSubscriptionRenewed,
  handleSubscriptionCancelled,
  completeDemoCheckout,
} from './subscription.service';
import {
  getPublicPlans,
  getPublicCreditPacks,
  PRICING_FAQS,
} from './subscription.config';
import { getCurrentPricing } from './pricing.service';
import {
  addPurchasedCredits,
  CREDIT_PACKS,
  isValidPositiveInt4,
} from '../credit/credit.service';
import { executeIdempotentWebhook } from '../billing';
import { logger } from '../../utils/logger';
import {
  getWatermarkFreeStatus,
  consumeWatermarkFreeExport,
} from '../thumbnail/watermark.service';
import { BillingError } from '../billing/billing-provider.interface';
import { ValidationError } from '../../utils/errors';
import {
  isDemoBillingAllowed,
  isDemoBillingEmailAllowed,
} from '../../utils/env';
import { verifyDemoCreditPackSession } from '../billing/demo-checkout-token.util';

/**
 * Get public pricing plans, credit packs, and FAQs
 * GET /api/subscription/plans
 * Public — no authentication required
 */
export const getPlans = async (_req: Request, res: Response) => {
  try {
    const plans = getPublicPlans();

    return res.status(200).json({
      plans,
      creditPacks: getPublicCreditPacks(),
      faqs: PRICING_FAQS,
    });
  } catch (error: unknown) {
    logger.error(
      'Failed to retrieve pricing plans',
      error instanceof Error ? error : new Error(String(error))
    );

    return res.status(500).json({
      error: 'Failed to retrieve pricing plans',
    });
  }
};

/**
 * Create Stripe Checkout Session for subscription upgrade
 * POST /api/subscription/create-checkout
 * Body: { planId, billingCycle }
 * Requires authentication
 */
export const createCheckout = async (req: AuthRequest, res: Response) => {
  try {
    const { planId, billingCycle } = req.body;
    const userId = req.user?.id;
    const email = req.user?.email;

    if (!userId || !email) {
      return res.status(401).json({
        error: 'Authentication required',
      });
    }

    if (!planId || !billingCycle) {
      return res.status(400).json({
        error: 'Plan ID and billing cycle are required',
      });
    }

    if (!['monthly', 'annual'].includes(billingCycle)) {
      return res.status(400).json({
        error: 'Billing cycle must be "monthly" or "annual"',
      });
    }

    const result = await createCheckoutSession({
      userId,
      planId,
      billingCycle: billingCycle as 'monthly' | 'annual',
      email,
    });

    return res.status(200).json(result);
  } catch (error: unknown) {
    logger.error(
      'Checkout session creation failed',
      error instanceof Error ? error : new Error(String(error)),
      {
        userId: req.user?.id || '',
        planId: req.body.planId,
      }
    );

    if (error instanceof ValidationError) {
      return res.status(400).json({
        error: error.message,
      });
    }

    if (error instanceof BillingError) {
      return res.status(422).json({
        error: error.userMessage,
        code: error.code,
      });
    }

    return res.status(500).json({
      error: 'Failed to create checkout session',
    });
  }
};

/**
 * Get current user's subscription details
 * GET /api/subscription/current
 * Requires authentication
 */
export const getCurrent = async (req: AuthRequest, res: Response) => {
  try {
    const userId = req.user?.id;

    if (!userId) {
      return res.status(401).json({
        error: 'Authentication required',
      });
    }

    const subscription = await getCurrentSubscription(userId);

    if (!subscription) {
      return res.status(404).json({
        error: 'No active subscription found',
      });
    }

    // Enrich with watermark-free export status
    const wmStatus = await getWatermarkFreeStatus(userId);

    return res.status(200).json({
      ...subscription,
      watermarkFreeRemaining: wmStatus.remaining,
      watermarkFreeTotal: wmStatus.total,
    });
  } catch (error: unknown) {
    logger.error(
      'Failed to get current subscription',
      error instanceof Error ? error : new Error(String(error)),
      {
        userId: req.user?.id || '',
      }
    );

    return res.status(500).json({
      error: 'Failed to retrieve subscription',
    });
  }
};

/**
 * Use one watermark-free export
 * POST /api/subscription/use-watermark-free-export
 * Requires authentication
 */
export const useWatermarkFreeExport = async (
  req: AuthRequest,
  res: Response
) => {
  try {
    const userId = req.user?.id;

    if (!userId) {
      return res.status(401).json({
        error: 'Authentication required',
      });
    }

    const result = await consumeWatermarkFreeExport(userId);

    if (!result.success) {
      return res.status(403).json({
        error: 'No watermark-free exports remaining this month',
        remaining: result.remaining,
      });
    }

    return res.status(200).json({
      success: true,
      remaining: result.remaining,
    });
  } catch (error: unknown) {
    logger.error(
      'Failed to use watermark-free export',
      error instanceof Error ? error : new Error(String(error)),
      {
        userId: req.user?.id || '',
      }
    );

    return res.status(500).json({
      error: 'Failed to process watermark-free export',
    });
  }
};

/**
 * Cancel current subscription
 * POST /api/subscription/cancel
 * Requires authentication
 */
export const cancel = async (req: AuthRequest, res: Response) => {
  try {
    const userId = req.user?.id;

    if (!userId) {
      return res.status(401).json({
        error: 'Authentication required',
      });
    }

    const result = await cancelSubscription(userId);

    return res.status(200).json(result);
  } catch (error: unknown) {
    logger.error(
      'Subscription cancellation failed',
      error instanceof Error ? error : new Error(String(error)),
      {
        userId: req.user?.id || '',
      }
    );

    const message = error instanceof Error ? error.message : String(error);
    if (message.includes('No active subscription')) {
      return res.status(404).json({
        error: message,
      });
    }

    return res.status(500).json({
      error: 'Failed to cancel subscription',
    });
  }
};

/**
 * Stripe webhook handler
 * POST /api/subscription/webhook
 * Handles: checkout.session.completed, customer.subscription.updated, customer.subscription.deleted
 */
export const webhook = async (req: Request, res: Response) => {
  const webhookSecret = process.env.STRIPE_WEBHOOK_SECRET;
  if (!webhookSecret) {
    logger.error('STRIPE_WEBHOOK_SECRET is not configured');
    return res.status(500).json({ error: 'Webhook secret not configured' });
  }

  const sig = req.headers['stripe-signature'];
  if (!sig) {
    return res.status(400).json({
      error: 'Missing Stripe signature',
    });
  }

  const rawBody = (req as Request & { rawBody?: Buffer }).rawBody;
  if (!rawBody) {
    logger.error('Raw body not available for Stripe webhook verification');
    return res.status(400).json({
      error: 'Raw body not available',
    });
  }

  // eslint-disable-next-line @typescript-eslint/no-var-requires
  const stripe = require('stripe')(process.env.STRIPE_SECRET_KEY);
  let event: {
    id: string;
    type: string;
    data: { object: Record<string, unknown> };
  };

  try {
    event = stripe.webhooks.constructEvent(rawBody, sig, webhookSecret);
  } catch (err: unknown) {
    const errMessage = err instanceof Error ? err.message : String(err);
    logger.error(
      'Webhook signature verification failed',
      err instanceof Error ? err : new Error(errMessage)
    );
    return res.status(400).json({
      error: `Webhook Error: ${errMessage}`,
    });
  }

  try {
    const { duplicate, inProgress } = await executeIdempotentWebhook({
      provider: 'stripe',
      webhookId: event.id,
      eventType: event.type,
      handler: async () => {
        // Handle the event
        switch (event.type) {
          case 'checkout.session.completed': {
            const session = event.data.object as {
              id: string;
              metadata?: Record<string, string>;
            };

            // Check if this is a credit pack purchase or subscription
            if (session.metadata?.type === 'credit_pack_purchase') {
              // Handle credit pack purchase
              await addPurchasedCredits(
                session.metadata.userId || '',
                session.metadata.packId || '',
                session.id,
                'stripe'
              );
              logger.info('Credit pack purchase completed', {
                userId: session.metadata.userId || '',
                packId: session.metadata.packId || '',
                credits: session.metadata.credits || '',
              });
            } else {
              // Handle subscription checkout
              await handleCheckoutComplete(
                session as unknown as Parameters<
                  typeof handleCheckoutComplete
                >[0]
              );
            }
            break;
          }

          case 'customer.subscription.updated': {
            const subscription = event.data.object;
            await handleSubscriptionRenewed(
              subscription as unknown as Parameters<
                typeof handleSubscriptionRenewed
              >[0]
            );
            break;
          }

          case 'customer.subscription.deleted': {
            const subscription = event.data.object;
            await handleSubscriptionCancelled(
              subscription as unknown as Parameters<
                typeof handleSubscriptionCancelled
              >[0]
            );
            break;
          }

          default:
            logger.info('Unhandled webhook event type', { type: event.type });
        }
      },
    });

    if (inProgress) {
      res.set('Retry-After', '5');
      logger.info('Concurrent Stripe webhook still processing (retryable)', {
        webhookId: event.id,
        eventType: event.type,
      });
      return res.status(503).json({
        received: false,
        retryable: true,
        error: 'Webhook event is currently being processed',
      });
    }

    if (duplicate) {
      logger.info('Duplicate Stripe webhook ignored (idempotent)', {
        webhookId: event.id,
        eventType: event.type,
      });
      return res.status(200).json({ received: true, duplicate: true });
    }

    return res.status(200).json({ received: true });
  } catch (error: unknown) {
    logger.error(
      'Webhook processing failed',
      error instanceof Error ? error : new Error(String(error)),
      {
        webhookId: event.id,
        eventType: event.type,
      }
    );

    return res.status(500).json({
      error: 'Webhook processing failed',
    });
  }
};

/**
 * Deduct credits from user's subscription
 * POST /api/subscription/deduct-credits
 * Body: { amount, thumbnailId }
 * Requires authentication
 */
export const deduct = async (req: AuthRequest, res: Response) => {
  try {
    const { amount } = req.body;
    const userId = req.user?.id;

    if (!userId) {
      return res.status(401).json({
        error: 'Authentication required',
      });
    }

    if (!isValidPositiveInt4(amount)) {
      return res.status(400).json({
        error: 'Valid positive integer credit amount is required',
      });
    }

    const result = await deductCredits(
      userId,
      amount,
      'Manual credit deduction via subscription API'
    );

    if (!result) {
      return res.status(402).json({
        error: 'Insufficient credits',
      });
    }

    return res.status(200).json(result);
  } catch (error: unknown) {
    logger.error(
      'Credit deduction failed',
      error instanceof Error ? error : new Error(String(error)),
      {
        userId: req.user?.id || '',
        amount: req.body.amount,
      }
    );

    const message = error instanceof Error ? error.message : String(error);
    if (message.includes('Insufficient credits')) {
      return res.status(402).json({
        error: message,
      });
    }

    return res.status(500).json({
      error: 'Failed to deduct credits',
    });
  }
};

/**
 * Get phase-aware pricing (beta discounts, spots left, time remaining)
 * GET /api/pricing/current
 * Public — no authentication required
 */
export const getPricing = async (_req: Request, res: Response) => {
  try {
    const pricing = await getCurrentPricing();
    return res.status(200).json(pricing);
  } catch (error: unknown) {
    logger.error(
      'Failed to retrieve current pricing',
      error instanceof Error ? error : new Error(String(error))
    );
    return res.status(500).json({
      error: 'Failed to retrieve pricing data',
    });
  }
};

/**
 * Complete demo checkout (dev environment only)
 * POST /api/subscription/demo-complete
 * Body: { session, plan, cycle }
 * Requires authentication
 */
export const demoComplete = async (req: AuthRequest, res: Response) => {
  try {
    const { session, plan, cycle, type } = req.body;
    const userId = req.user?.id;

    if (!userId) {
      return res.status(401).json({
        error: 'Authentication required',
      });
    }

    if (
      !isDemoBillingAllowed() ||
      !isDemoBillingEmailAllowed(req.user?.email)
    ) {
      return res.status(403).json({
        error: 'Demo checkout is disabled in this environment',
      });
    }

    if (!session || !plan || !cycle) {
      return res.status(400).json({
        error: 'Session, plan, and cycle are required',
      });
    }

    const isCreditPack =
      type === 'credit_pack' || CREDIT_PACKS.some(p => p.id === plan);
    if (isCreditPack) {
      if (!CREDIT_PACKS.some(p => p.id === plan)) {
        return res.status(400).json({
          error: 'Invalid credit pack ID',
        });
      }

      const verified = verifyDemoCreditPackSession(
        String(session),
        userId,
        String(plan)
      );
      if (!verified) {
        return res.status(400).json({
          error: 'Invalid or expired demo checkout session',
        });
      }

      let added: boolean;
      try {
        added = await addPurchasedCredits(
          userId,
          plan,
          `demo_pack:${verified.sid}`,
          'demo'
        );
      } catch (err) {
        if (err instanceof Error && err.message === 'No subscription found') {
          await ensureFreeSubscription(userId);
          added = await addPurchasedCredits(
            userId,
            plan,
            `demo_pack:${verified.sid}`,
            'demo'
          );
        } else {
          throw err;
        }
      }

      return res.status(200).json({
        success: true,
        type: 'credit_pack',
        alreadyApplied: !added,
        message: added
          ? 'Demo credits added successfully'
          : 'Demo credits were already applied for this session',
      });
    }

    if (cycle !== 'monthly' && cycle !== 'annual') {
      return res.status(400).json({
        error: 'Invalid billing cycle for subscription plan',
      });
    }

    await completeDemoCheckout(userId, plan, cycle, session);

    return res.status(200).json({
      success: true,
      message: 'Demo subscription created successfully',
    });
  } catch (error: unknown) {
    logger.error(
      'Demo checkout completion failed',
      error instanceof Error ? error : new Error(String(error)),
      {
        userId: req.user?.id || '',
        plan: req.body.plan,
      }
    );

    const message = error instanceof Error ? error.message : String(error);
    return res.status(500).json({
      error: message || 'Failed to complete demo checkout',
    });
  }
};
