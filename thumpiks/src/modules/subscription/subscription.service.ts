/**
 * Subscription Service
 *
 * Handles subscription operations and database synchronization.
 * Uses the BillingProvider abstraction to support Stripe, Polar, and Demo modes.
 */

import crypto from 'crypto';
import Stripe from 'stripe';
import {
  ACTIVE_SUBSCRIPTION_STATUSES,
  getProviderProductId,
  getPlanById,
  isPaidSubscriptionActive,
} from './subscription.config';

export { ACTIVE_SUBSCRIPTION_STATUSES, isPaidSubscriptionActive };
import { getActiveDiscountId } from './pricing.service';
import { getBillingProvider, getBillingProviderByName } from '../billing';
import type { BillingProviderName } from '../billing';
import { isPrismaUniqueConstraintError } from '../credit/credit.service';
import { getPrisma } from '../../utils/prisma-factory';
import { logger } from '../../utils/logger';
import { getClientUrl, isDemoBillingAllowed } from '../../utils/env';
import { getService } from '../../utils/service-factory';

const prisma = getPrisma();

export interface CreateCheckoutSessionParams {
  userId: string;
  planId: string;
  billingCycle: 'monthly' | 'annual';
  email: string;
}

export interface SubscriptionData {
  id: string;
  planType: string;
  creditsBalance: number;
  creditsUsed: number;
  addonCreditsBalance: number;
  addonCreditsUsed: number;
  periodStart: Date;
  periodEnd: Date;
  status: 'active' | 'cancelled' | 'expired';
  stripeSubscriptionId?: string | undefined;
  polarSubscriptionId?: string | undefined;
  billingProvider: string;
}

export interface PolarSubscriptionActiveData {
  subscriptionId: string;
  customerId: string;
  userId: string;
  planId: string;
  billingCycle: 'monthly' | 'annual';
  periodStart?: Date | undefined;
  periodEnd?: Date | undefined;
  polarProductId?: string | undefined;
}

export interface PolarSubscriptionUpdatedData {
  subscriptionId: string;
  status?: string | undefined;
  cancelAtPeriodEnd?: boolean | undefined;
  currentPeriodStart?: Date | undefined;
  currentPeriodEnd?: Date | undefined;
  productId?: string | undefined;
}

export interface PolarRenewalOptions {
  periodStart?: Date | undefined;
  periodEnd?: Date | undefined;
  orderId?: string | undefined;
}

/**
 * Create checkout session for new subscription.
 * Uses the active billing provider (Stripe, Polar, or Demo).
 */
export async function createCheckoutSession(
  params: CreateCheckoutSessionParams
): Promise<{ sessionId: string; url: string }> {
  const { userId, planId, billingCycle, email } = params;
  const provider = getBillingProvider();

  const productId = getProviderProductId(
    planId,
    billingCycle,
    provider.providerName
  );

  if (!productId && provider.providerName !== 'demo') {
    throw new Error(
      `No ${provider.providerName} product ID configured for plan "${planId}" (${billingCycle})`
    );
  }

  const clientUrl = getClientUrl();

  // Fetch active beta discount (if any) to auto-apply at checkout
  const discountId =
    provider.providerName === 'polar'
      ? ((await getActiveDiscountId(billingCycle)) ?? undefined)
      : undefined;

  return provider.createCheckoutSession({
    userId,
    email,
    planId,
    billingCycle,
    productId,
    successUrl: `${clientUrl}/dashboard?subscription=success`,
    cancelUrl: `${clientUrl}/pricing?subscription=cancelled`,
    discountId,
    allowDiscountCodes: provider.providerName === 'polar',
  });
}

/**
 * Get user's current subscription
 */
export async function getCurrentSubscription(
  userId: string
): Promise<SubscriptionData | null> {
  try {
    const subscription = await prisma.subscription.findFirst({
      where: { userId },
      orderBy: { createdAt: 'desc' },
    });

    if (!subscription) {
      return null;
    }

    const now = new Date();
    let status: 'active' | 'cancelled' | 'expired';
    if (
      subscription.status === 'cancelled' ||
      subscription.status === 'revoked'
    ) {
      status = 'cancelled';
    } else if (
      !ACTIVE_SUBSCRIPTION_STATUSES.has(subscription.status) ||
      !(subscription.periodEnd instanceof Date) ||
      subscription.periodEnd <= now
    ) {
      status = 'expired';
    } else {
      status = 'active';
    }

    return {
      id: subscription.id,
      planType: subscription.planType,
      creditsBalance: subscription.creditsBalance,
      creditsUsed: subscription.creditsUsed,
      addonCreditsBalance: subscription.addonCreditsBalance,
      addonCreditsUsed: subscription.addonCreditsUsed,
      periodStart: subscription.periodStart,
      periodEnd: subscription.periodEnd,
      status,
      stripeSubscriptionId: subscription.stripeSubscriptionId || undefined,
      polarSubscriptionId: subscription.polarSubscriptionId || undefined,
      billingProvider: subscription.billingProvider,
    };
  } catch (error) {
    logger.error('Failed to get subscription', error as Error, { userId });
    throw error;
  }
}

/**
 * Cancel subscription (at period end).
 * Uses the provider that originally created the subscription.
 */
export async function cancelSubscription(userId: string): Promise<void> {
  try {
    const subscription = await prisma.subscription.findFirst({
      where: { userId },
      orderBy: { createdAt: 'desc' },
    });

    if (!subscription) {
      throw new Error('No active subscription found');
    }

    const providerName = subscription.billingProvider as BillingProviderName;
    const provider = getBillingProviderByName(providerName);

    // Determine the provider-specific subscription ID
    const providerSubId =
      providerName === 'polar'
        ? subscription.polarSubscriptionId
        : subscription.stripeSubscriptionId;

    if (!providerSubId) {
      throw new Error(`No ${providerName} subscription ID found`);
    }

    await provider.cancelSubscription(providerSubId);

    logger.info('Subscription cancelled', {
      userId,
      subscriptionId: subscription.id,
      provider: providerName,
    });
  } catch (error) {
    logger.error('Failed to cancel subscription', error as Error, { userId });
    throw error;
  }
}

// ---------------------------------------------------------------------------
// deductCredits — re-exported from credit.service.ts (single source of truth)
// ---------------------------------------------------------------------------
export {
  deductCredits,
  deductCreditsWithReceipt,
  type CreditDeductionReceipt,
} from '../credit/credit.service';

function computePeriodBounds(
  billingCycle: 'monthly' | 'annual',
  periodStart?: Date,
  periodEnd?: Date
): { periodStart: Date; periodEnd: Date } {
  const start = periodStart ?? new Date();
  if (periodEnd) {
    return { periodStart: start, periodEnd };
  }
  const end = new Date(start);
  if (billingCycle === 'annual') {
    end.setFullYear(end.getFullYear() + 1);
  } else {
    end.setMonth(end.getMonth() + 1);
  }
  return { periodStart: start, periodEnd: end };
}

/**
 * Find an existing subscription record safe to update in place for the given
 * billing provider. Looks up by exact provider subscription ID first, then
 * falls back ONLY to free/none/demo or same-provider rows so a checkout on
 * one real provider never clobbers an active paid subscription on another.
 */
async function findUpdatableSubscription(
  userId: string,
  provider: 'stripe' | 'polar' | 'demo',
  providerSubId?: string
) {
  if (providerSubId) {
    const byProviderId = await prisma.subscription.findFirst({
      where:
        provider === 'polar'
          ? { polarSubscriptionId: providerSubId }
          : { stripeSubscriptionId: providerSubId },
    });
    if (byProviderId) {
      return byProviderId;
    }
  }

  const allowedProviders = Array.from(new Set([provider, 'none', 'demo']));
  return prisma.subscription.findFirst({
    where: {
      userId,
      OR: [{ billingProvider: { in: allowedProviders } }, { planType: 'free' }],
    },
    orderBy: { createdAt: 'desc' },
  });
}

// =========================================================================
// Webhook Handlers (called by subscription.controller.ts)
// =========================================================================

/**
 * Handle successful Stripe checkout (called by webhook)
 */
export async function handleCheckoutComplete(
  session: Stripe.Checkout.Session
): Promise<void> {
  const userId = session.metadata?.userId;
  const planId = session.metadata?.planId;
  const billingCycle =
    (session.metadata?.billingCycle as 'monthly' | 'annual') || 'monthly';

  if (!userId || !planId) {
    logger.error('Missing metadata in checkout session', undefined, {
      sessionId: session.id,
    });
    return;
  }

  const plan = getPlanById(planId);
  if (!plan) {
    logger.error('Invalid plan ID', undefined, { planId });
    return;
  }

  const { periodStart, periodEnd } = computePeriodBounds(billingCycle);
  const stripeSubId =
    typeof session.subscription === 'string' && session.subscription.length > 0
      ? session.subscription
      : undefined;

  try {
    const existingSub = await findUpdatableSubscription(
      userId,
      'stripe',
      stripeSubId
    );

    if (existingSub) {
      await prisma.subscription.update({
        where: { id: existingSub.id },
        data: {
          planType: planId,
          billingCycle,
          status: 'active',
          cancelAtPeriodEnd: false,
          creditsBalance: plan.credits,
          creditsUsed: 0,
          periodStart,
          periodEnd,
          ...(stripeSubId ? { stripeSubscriptionId: stripeSubId } : {}),
          billingProvider: 'stripe',
        },
      });
    } else {
      await prisma.subscription.create({
        data: {
          id: `sub_${crypto.randomUUID()}`,
          userId,
          planType: planId,
          billingCycle,
          status: 'active',
          cancelAtPeriodEnd: false,
          creditsBalance: plan.credits,
          creditsUsed: 0,
          periodStart,
          periodEnd,
          ...(stripeSubId ? { stripeSubscriptionId: stripeSubId } : {}),
          billingProvider: 'stripe',
        },
      });
    }

    if (stripeSubId) {
      await prisma.user.update({
        where: { id: userId },
        data: { stripeSubscriptionId: stripeSubId },
      });
    }

    logger.info('Subscription created/updated from Stripe checkout', {
      userId,
      planId,
    });
  } catch (error) {
    logger.error('Failed to handle checkout complete', error as Error, {
      userId,
      planId,
    });
    throw error;
  }
}

/**
 * Handle Stripe subscription renewal (called by webhook)
 */
export async function handleSubscriptionRenewed(
  stripeSubscription: Stripe.Subscription
): Promise<void> {
  const userId = stripeSubscription.metadata?.userId;

  if (!userId) {
    logger.error('Missing userId in subscription metadata', undefined, {
      subscriptionId: stripeSubscription.id,
    });
    return;
  }

  try {
    const subscription = await prisma.subscription.findFirst({
      where: { stripeSubscriptionId: stripeSubscription.id },
    });

    if (!subscription) {
      logger.error('Subscription not found in database', undefined, {
        stripeSubscriptionId: stripeSubscription.id,
      });
      return;
    }

    const plan = getPlanById(subscription.planType);
    if (!plan) {
      logger.error('Invalid plan type', undefined, {
        planType: subscription.planType,
      });
      return;
    }

    const periodStart = new Date(
      (stripeSubscription as unknown as { current_period_start: number })
        .current_period_start * 1000
    );
    const periodEnd = new Date(
      (stripeSubscription as unknown as { current_period_end: number })
        .current_period_end * 1000
    );

    await prisma.subscription.update({
      where: { id: subscription.id },
      data: {
        creditsBalance: plan.credits,
        creditsUsed: 0,
        watermarkFreeUsed: 0,
        watermarkFreeResetDate: periodStart,
        periodStart,
        periodEnd,
      },
    });

    logger.info('Subscription renewed', {
      userId,
      subscriptionId: subscription.id,
    });
  } catch (error) {
    logger.error('Failed to handle subscription renewal', error as Error, {
      userId,
    });
    throw error;
  }
}

/**
 * Handle Stripe subscription cancellation (called by webhook)
 */
export async function handleSubscriptionCancelled(
  stripeSubscription: Stripe.Subscription
): Promise<void> {
  try {
    const subscription = await prisma.subscription.findFirst({
      where: { stripeSubscriptionId: stripeSubscription.id },
    });

    if (!subscription) {
      logger.error('Subscription not found for cancellation', undefined, {
        stripeSubscriptionId: stripeSubscription.id,
      });
      return;
    }

    await prisma.subscription.update({
      where: { id: subscription.id },
      data: {
        cancelAtPeriodEnd: true,
        status: 'cancelled',
      },
    });

    logger.info('Subscription marked cancelled', {
      subscriptionId: subscription.id,
      periodEnd: subscription.periodEnd,
    });
  } catch (error) {
    logger.error('Failed to handle subscription cancellation', error as Error);
    throw error;
  }
}

// =========================================================================
// Polar Webhook Handlers
// =========================================================================

/**
 * Handle Polar subscription created/activated.
 * Updates the user's latest subscription (or matching polarSubscriptionId)
 * in place so upgrades/downgrades never create duplicate rows or wipe
 * non-expiring `addonCreditsBalance`.
 */
export async function handlePolarSubscriptionActive(
  data: PolarSubscriptionActiveData
): Promise<void> {
  const {
    subscriptionId,
    customerId,
    userId,
    planId,
    billingCycle,
    periodStart: providedStart,
    periodEnd: providedEnd,
    polarProductId,
  } = data;

  const plan = getPlanById(planId);
  if (!plan) {
    logger.error('Invalid plan ID from Polar webhook', undefined, { planId });
    return;
  }

  const normalizedSubId = subscriptionId?.trim() || undefined;
  const normalizedCustomerId = customerId?.trim() || undefined;
  const normalizedProductId = polarProductId?.trim() || undefined;
  const { periodStart, periodEnd } = computePeriodBounds(
    billingCycle,
    providedStart,
    providedEnd
  );

  try {
    if (normalizedCustomerId) {
      await prisma.user.update({
        where: { id: userId },
        data: { polarCustomerId: normalizedCustomerId },
      });
    }

    const existingSub = await findUpdatableSubscription(
      userId,
      'polar',
      normalizedSubId
    );

    if (existingSub) {
      await prisma.subscription.update({
        where: { id: existingSub.id },
        data: {
          planType: planId,
          billingCycle,
          status: 'active',
          cancelAtPeriodEnd: false,
          creditsBalance: plan.credits,
          creditsUsed: 0,
          periodStart,
          periodEnd,
          billingProvider: 'polar',
          ...(normalizedSubId ? { polarSubscriptionId: normalizedSubId } : {}),
          ...(normalizedProductId
            ? { polarProductId: normalizedProductId }
            : {}),
        },
      });
    } else {
      await prisma.subscription.create({
        data: {
          id: `sub_${crypto.randomUUID()}`,
          userId,
          planType: planId,
          billingCycle,
          status: 'active',
          cancelAtPeriodEnd: false,
          creditsBalance: plan.credits,
          creditsUsed: 0,
          periodStart,
          periodEnd,
          billingProvider: 'polar',
          ...(normalizedSubId ? { polarSubscriptionId: normalizedSubId } : {}),
          ...(normalizedProductId
            ? { polarProductId: normalizedProductId }
            : {}),
        },
      });
    }

    logger.info('Subscription created/updated from Polar webhook', {
      userId,
      planId,
      billingCycle,
      polarSubscriptionId: normalizedSubId || '(pending)',
    });

    // Notify user of subscription activation (fire-and-forget)
    const router = getService('notificationRouter');
    router
      .routeToUser(userId, {
        type: 'subscription_activated',
        title: 'Subscription Activated',
        message: `Your ${plan.name} plan is now active with ${plan.credits} credits.`,
        priority: 'normal',
        actionUrl: '/dashboard/credits',
        metadata: { planId, credits: plan.credits, billingCycle },
      })
      .catch(() => {});
  } catch (error) {
    logger.error('Failed to handle Polar subscription', error as Error, {
      userId,
      planId,
    });
    throw error;
  }
}

/**
 * Handle Polar subscription updates (cancel toggles, metadata edits, period syncs).
 * NEVER resets monthly credits: Polar emits `subscription.cycled` /
 * `subscription.updated` before payment settles, so paid credit renewals are
 * driven exclusively by `order.paid` (`billing_reason === 'subscription_cycle'`).
 */
export async function handlePolarSubscriptionUpdated(
  data: PolarSubscriptionUpdatedData
): Promise<void> {
  const {
    subscriptionId,
    status,
    cancelAtPeriodEnd,
    currentPeriodStart,
    currentPeriodEnd,
    productId,
  } = data;

  try {
    const subscription = await prisma.subscription.findFirst({
      where: { polarSubscriptionId: subscriptionId },
    });

    if (!subscription) {
      logger.warn('Polar subscription not found for update', {
        polarSubscriptionId: subscriptionId,
      });
      return;
    }

    let nextStatus = subscription.status;
    if (status === 'canceled' || status === 'cancelled') {
      nextStatus = 'cancelled';
    } else if (status === 'revoked') {
      nextStatus = 'revoked';
    } else if (status === 'active') {
      const willCancel =
        cancelAtPeriodEnd ?? subscription.cancelAtPeriodEnd ?? false;
      nextStatus = willCancel ? 'cancelling' : 'active';
    }

    await prisma.subscription.update({
      where: { id: subscription.id },
      data: {
        status: nextStatus,
        ...(typeof cancelAtPeriodEnd === 'boolean'
          ? { cancelAtPeriodEnd }
          : {}),
        ...(productId ? { polarProductId: productId } : {}),
        ...(currentPeriodStart instanceof Date
          ? { periodStart: currentPeriodStart }
          : {}),
        ...(currentPeriodEnd instanceof Date
          ? { periodEnd: currentPeriodEnd }
          : {}),
      },
    });

    logger.info('Polar subscription metadata updated (credits preserved)', {
      subscriptionId: subscription.id,
      polarSubscriptionId: subscriptionId,
      status: nextStatus,
      cancelAtPeriodEnd,
    });
  } catch (error) {
    logger.error('Failed to handle Polar subscription update', error as Error, {
      polarSubscriptionId: subscriptionId,
    });
    throw error;
  }
}

/**
 * Handle Polar subscription cancellation
 */
export async function handlePolarSubscriptionCancelled(
  polarSubscriptionId: string
): Promise<void> {
  try {
    const subscription = await prisma.subscription.findFirst({
      where: { polarSubscriptionId },
    });

    if (!subscription) {
      logger.error('Polar subscription not found for cancellation', undefined, {
        polarSubscriptionId,
      });
      return;
    }

    await prisma.subscription.update({
      where: { id: subscription.id },
      data: {
        cancelAtPeriodEnd: true,
        status: 'cancelling',
      },
    });

    logger.info('Polar subscription marked for cancellation at period end', {
      subscriptionId: subscription.id,
      periodEnd: subscription.periodEnd,
    });

    // Notify user of cancellation (fire-and-forget)
    const router = getService('notificationRouter');
    router
      .routeToUser(subscription.userId, {
        type: 'subscription_cancelled',
        title: 'Subscription Cancelled',
        message: `Your subscription will end on ${subscription.periodEnd?.toLocaleDateString() || 'your current period end'}. You can continue using your remaining credits until then.`,
        priority: 'high',
        actionUrl: '/dashboard/credits',
      })
      .catch(() => {});
  } catch (error) {
    logger.error(
      'Failed to handle Polar subscription cancellation',
      error as Error
    );
    throw error;
  }
}

/**
 * Handle immediate Polar subscription revocation (e.g. refund/chargeback/admin revoke).
 * Sets `status: 'revoked'` immediately so paid entitlements terminate before `periodEnd`.
 */
export async function handlePolarSubscriptionRevoked(
  polarSubscriptionId: string
): Promise<void> {
  await handlePolarSubscriptionUpdated({
    subscriptionId: polarSubscriptionId,
    status: 'revoked',
    cancelAtPeriodEnd: true,
  });
}

/**
 * Handle Polar subscription renewal from `order.paid` with
 * `billing_reason === 'subscription_cycle'`.
 * Strictly idempotent via unique `CreditTransaction.polarOrderId` (never gated
 * on `periodEnd`, because `subscription.updated` can arrive before `order.paid`
 * and advance the stored period dates before payment settles).
 * Resets ONLY monthly `creditsBalance` — preserves `addonCreditsBalance`.
 */
export async function handlePolarSubscriptionRenewed(
  polarSubscriptionId: string,
  options?: PolarRenewalOptions
): Promise<boolean> {
  const orderId = options?.orderId?.trim();
  if (!orderId) {
    logger.warn('Polar renewal skipped — missing orderId idempotency key', {
      polarSubscriptionId,
    });
    return false;
  }

  try {
    const renewedSub = await prisma.$transaction(async tx => {
      const subscription = await tx.subscription.findFirst({
        where: { polarSubscriptionId },
      });

      if (!subscription) {
        logger.error('Polar subscription not found for renewal', undefined, {
          polarSubscriptionId,
        });
        return null;
      }

      const plan = getPlanById(subscription.planType);
      if (!plan) {
        logger.error('Invalid plan type for Polar renewal', undefined, {
          planType: subscription.planType,
        });
        return null;
      }

      const billingCycle =
        subscription.billingCycle === 'annual' ? 'annual' : 'monthly';
      const { periodStart, periodEnd } = computePeriodBounds(
        billingCycle,
        options?.periodStart,
        options?.periodEnd
      );

      // Record unique renewal transaction FIRST — exact-once idempotency gate
      const balanceBefore =
        Math.max(0, subscription.creditsBalance) +
        Math.max(0, subscription.addonCreditsBalance);
      const balanceAfter =
        plan.credits + Math.max(0, subscription.addonCreditsBalance);

      await tx.creditTransaction.create({
        data: {
          userId: subscription.userId,
          type: 'renewal',
          amount: plan.credits,
          balanceBefore,
          balanceAfter,
          description: `Subscription renewal (${plan.name})`,
          polarOrderId: orderId,
          metadata: {
            pool: 'plan',
            planId: plan.id,
            polarSubscriptionId,
          },
        },
      });

      await tx.subscription.update({
        where: { id: subscription.id },
        data: {
          creditsBalance: plan.credits,
          creditsUsed: 0,
          watermarkFreeUsed: 0,
          watermarkFreeResetDate: periodStart,
          periodStart,
          periodEnd,
          cancelAtPeriodEnd: false,
          status: 'active',
        },
      });

      return { subscription, plan };
    });

    if (!renewedSub) {
      return false;
    }

    logger.info('Polar subscription renewed', {
      subscriptionId: renewedSub.subscription.id,
      polarSubscriptionId,
      orderId: options?.orderId,
    });

    // Notify user of subscription renewal (fire-and-forget, post-commit)
    const renewRouter = getService('notificationRouter');
    renewRouter
      .routeToUser(renewedSub.subscription.userId, {
        type: 'subscription_renewed',
        title: 'Subscription Renewed',
        message: `Your subscription has been renewed. ${renewedSub.plan.credits} credits are now available.`,
        priority: 'normal',
        actionUrl: '/dashboard/credits',
        metadata: { credits: renewedSub.plan.credits },
      })
      .catch(() => {});

    return true;
  } catch (error) {
    if (isPrismaUniqueConstraintError(error)) {
      logger.info('Duplicate Polar renewal order ignored (idempotent)', {
        polarSubscriptionId,
        orderId: options?.orderId,
      });
      return false;
    }

    logger.error('Failed to handle Polar subscription renewal', error as Error);
    throw error;
  }
}

// =========================================================================
// Demo Mode Checkout Completion
// =========================================================================

/**
 * Ensure a user has a subscription row (creates a default free subscription if missing).
 */
export async function ensureFreeSubscription(userId: string): Promise<void> {
  const existing = await prisma.subscription.findFirst({
    where: { userId },
    select: { id: true },
  });
  if (existing) {
    return;
  }

  const { periodStart, periodEnd } = computePeriodBounds('monthly');
  const freeCredits = getPlanById('free')?.credits ?? 150;

  await prisma.subscription.create({
    data: {
      id: `sub_${crypto.randomUUID()}`,
      userId,
      planType: 'free',
      billingCycle: 'monthly',
      status: 'active',
      cancelAtPeriodEnd: false,
      creditsBalance: freeCredits,
      creditsUsed: 0,
      addonCreditsBalance: 0,
      addonCreditsUsed: 0,
      periodStart,
      periodEnd,
      billingProvider: 'none',
    },
  });
}

/**
 * Complete simulated subscription after demo checkout
 */
export async function completeDemoCheckout(
  userId: string,
  planId: string,
  billingCycle: 'monthly' | 'annual',
  sessionId: string
): Promise<void> {
  if (!isDemoBillingAllowed()) {
    throw new Error('Demo checkout is disabled in this environment');
  }

  const plan = getPlanById(planId);
  if (!plan) {
    throw new Error(`Invalid plan ID: ${planId}`);
  }

  const { periodStart, periodEnd } = computePeriodBounds(billingCycle);
  const demoSubscriptionId = `demo_sub_${crypto.randomUUID()}`;

  try {
    const existingSub = await findUpdatableSubscription(userId, 'demo');

    if (existingSub) {
      await prisma.subscription.update({
        where: { id: existingSub.id },
        data: {
          planType: planId,
          billingCycle,
          status: 'active',
          cancelAtPeriodEnd: false,
          creditsBalance: plan.credits,
          creditsUsed: 0,
          periodStart,
          periodEnd,
          stripeSubscriptionId: demoSubscriptionId,
          billingProvider: 'demo',
        },
      });
    } else {
      await prisma.subscription.create({
        data: {
          id: `sub_${crypto.randomUUID()}`,
          userId,
          planType: planId,
          billingCycle,
          status: 'active',
          cancelAtPeriodEnd: false,
          creditsBalance: plan.credits,
          creditsUsed: 0,
          periodStart,
          periodEnd,
          stripeSubscriptionId: demoSubscriptionId,
          billingProvider: 'demo',
        },
      });
    }

    await prisma.user.update({
      where: { id: userId },
      data: { stripeSubscriptionId: demoSubscriptionId },
    });

    logger.info('DEMO MODE: Subscription created successfully', {
      userId,
      planId,
      credits: plan.credits,
      sessionId,
    });
  } catch (error) {
    logger.error('Failed to complete demo checkout', error as Error, {
      userId,
      planId,
    });
    throw error;
  }
}
