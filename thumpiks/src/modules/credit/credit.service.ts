/**
 * Credit Service
 *
 * Handles credit transactions, balance tracking, and credit pack purchases.
 * Uses PostgreSQL row-level locking (`SELECT ... FOR UPDATE`) inside short
 * Prisma transactions to guarantee atomic dual-pool accounting across replicas.
 */

import { Prisma } from '@prisma/client';
import { getBillingProvider } from '../billing';
import { getPrisma } from '../../utils/prisma-factory';
import { logger } from '../../utils/logger';
import { getClientUrl } from '../../utils/env';
import {
  CREDIT_PACKS,
  type CreditPack,
} from '../subscription/subscription.config';
import { getService } from '../../utils/service-factory';

const prisma = getPrisma();

export const MAX_INT4 = 2_147_483_647;

export function isValidPositiveInt4(value: unknown): value is number {
  return (
    typeof value === 'number' &&
    Number.isInteger(value) &&
    value >= 1 &&
    value <= MAX_INT4
  );
}

function isValidNonNegativeInt4(value: number): boolean {
  return Number.isInteger(value) && value >= 0 && value <= MAX_INT4;
}

// Re-export for backward compatibility
export { CREDIT_PACKS, type CreditPack };

export interface CreditBalanceBreakdown {
  total: number;
  planCredits: number;
  addonCredits: number;
}

export interface CreditDeductionReceipt {
  transactionId: string;
  subscriptionId: string;
  amount: number;
  planDeducted: number;
  addonDeducted: number;
  balanceBefore: number;
  balanceAfter: number;
}

interface LockedSubscriptionRow {
  id: string;
  creditsBalance: number;
  addonCreditsBalance: number;
  creditsUsed: number;
  addonCreditsUsed: number;
}

/**
 * Returns true if the error is a Prisma unique-constraint violation (P2002).
 */
export function isPrismaUniqueConstraintError(error: unknown): boolean {
  return (
    typeof error === 'object' &&
    error !== null &&
    'code' in error &&
    (error as { code?: unknown }).code === 'P2002'
  );
}

async function lockLatestSubscription(
  tx: Prisma.TransactionClient,
  userId: string
): Promise<LockedSubscriptionRow | null> {
  const rows = await tx.$queryRaw<LockedSubscriptionRow[]>`
    SELECT "id", "creditsBalance", "addonCreditsBalance", "creditsUsed", "addonCreditsUsed"
    FROM "Subscription"
    WHERE "userId" = ${userId}
    ORDER BY "createdAt" DESC
    LIMIT 1
    FOR UPDATE
  `;
  return rows[0] ?? null;
}

async function lockSubscriptionById(
  tx: Prisma.TransactionClient,
  subscriptionId: string,
  userId: string
): Promise<LockedSubscriptionRow | null> {
  const rows = await tx.$queryRaw<LockedSubscriptionRow[]>`
    SELECT "id", "creditsBalance", "addonCreditsBalance", "creditsUsed", "addonCreditsUsed"
    FROM "Subscription"
    WHERE "id" = ${subscriptionId} AND "userId" = ${userId}
    LIMIT 1
    FOR UPDATE
  `;
  return rows[0] ?? null;
}

/**
 * Get credit transactions for a user
 */
export async function getTransactions(userId: string) {
  try {
    const transactions = await prisma.creditTransaction.findMany({
      where: { userId },
      orderBy: { createdAt: 'desc' },
      take: 100,
    });
    return transactions;
  } catch (error) {
    logger.error('Failed to fetch credit transactions', error as Error, {
      userId,
    });
    throw error;
  }
}

/**
 * Get detailed dual-pool credit balance breakdown.
 */
export async function getBalanceBreakdown(
  userId: string
): Promise<CreditBalanceBreakdown> {
  try {
    const subscription = await prisma.subscription.findFirst({
      where: { userId },
      orderBy: { createdAt: 'desc' },
      select: { creditsBalance: true, addonCreditsBalance: true },
    });

    const planCredits = Math.max(0, subscription?.creditsBalance ?? 0);
    const addonCredits = Math.max(0, subscription?.addonCreditsBalance ?? 0);
    return {
      total: planCredits + addonCredits,
      planCredits,
      addonCredits,
    };
  } catch (error) {
    logger.error('Failed to fetch credit balance', error as Error, { userId });
    throw error;
  }
}

/**
 * Get current total credit balance (monthly plan credits + non-expiring add-on credits).
 */
export async function getBalance(userId: string): Promise<number> {
  const breakdown = await getBalanceBreakdown(userId);
  return breakdown.total;
}

/**
 * Create checkout session for credit pack purchase.
 * Uses the active billing provider (Stripe, Polar, or Demo).
 */
export async function createCreditPackCheckout(
  userId: string,
  userEmail: string,
  packId: string
): Promise<string> {
  const pack = CREDIT_PACKS.find(p => p.id === packId);

  if (!pack) {
    throw new Error('Invalid credit pack ID');
  }

  const provider = getBillingProvider();
  const clientUrl = getClientUrl();

  try {
    const url = await provider.createCreditPackCheckout({
      userId,
      email: userEmail,
      packId: pack.id,
      packName: pack.name,
      credits: pack.credits,
      price: pack.price,
      successUrl: `${clientUrl}/dashboard/credits?success=true`,
      cancelUrl: `${clientUrl}/dashboard/credits?cancel=true`,
    });

    logger.info('Credit pack checkout session created', {
      userId,
      packId,
      provider: provider.providerName,
    });

    return url;
  } catch (error) {
    logger.error('Failed to create credit pack checkout', error as Error, {
      userId,
      packId,
    });
    throw error;
  }
}

/**
 * Add purchased credits to user's non-expiring add-on pool (`addonCreditsBalance`).
 * Strictly idempotent via unique constraint on `polarOrderId` / `stripePaymentId`.
 * Returns `true` if credits were newly granted, `false` if duplicate payment.
 *
 * @param provider - Which billing provider completed the payment ('stripe' | 'polar' | 'demo')
 * @param paymentId - The provider-specific session/order ID
 */
export async function addPurchasedCredits(
  userId: string,
  packId: string,
  paymentId: string,
  provider: 'stripe' | 'polar' | 'demo' = 'stripe'
): Promise<boolean> {
  const pack = CREDIT_PACKS.find(p => p.id === packId);

  if (!pack) {
    throw new Error('Invalid credit pack ID');
  }

  try {
    await prisma.$transaction(async tx => {
      const subscription = await lockLatestSubscription(tx, userId);

      if (!subscription) {
        throw new Error('No subscription found');
      }

      const balanceBefore =
        Math.max(0, subscription.creditsBalance) +
        Math.max(0, subscription.addonCreditsBalance);
      const balanceAfter = balanceBefore + pack.credits;

      // Record unique transaction FIRST so concurrent retries fail fast on P2002
      await tx.creditTransaction.create({
        data: {
          userId,
          type: 'purchase',
          amount: pack.credits,
          balanceBefore,
          balanceAfter,
          description: `Purchased ${pack.name}`,
          metadata: {
            pool: 'addon',
            packId: pack.id,
            provider,
          },
          ...(provider === 'polar'
            ? { polarOrderId: paymentId }
            : { stripePaymentId: paymentId }),
        },
      });

      // Credit packs go to the non-expiring add-on pool so renewals never wipe them
      await tx.subscription.update({
        where: { id: subscription.id },
        data: {
          addonCreditsBalance: { increment: pack.credits },
        },
      });
    });

    logger.info('Credits added from pack purchase', {
      userId,
      packId,
      credits: pack.credits,
      pool: 'addon',
      provider,
      paymentId,
    });

    // Notify user of successful credit purchase (fire-and-forget, post-commit)
    const router = getService('notificationRouter');
    router
      .routeToUser(userId, {
        type: 'credits_purchased',
        title: 'Credits Added',
        message: `${pack.credits} credits from ${pack.name} have been added to your account.`,
        priority: 'normal',
        actionUrl: '/dashboard/credits',
        metadata: { packId, credits: pack.credits, pool: 'addon' },
      })
      .catch(() => {});

    return true;
  } catch (error) {
    if (isPrismaUniqueConstraintError(error)) {
      logger.info('Duplicate credit pack purchase ignored (idempotent)', {
        userId,
        packId,
        provider,
        paymentId,
      });
      return false;
    }

    logger.error('Failed to add purchased credits', error as Error, {
      userId,
      packId,
    });
    throw error;
  }
}

/**
 * Atomically deduct credits from plan pool first (expiring), then add-on pool.
 * Returns a receipt containing exact per-pool deductions for lossless refunds,
 * or `null` if the user has insufficient combined credits.
 *
 * Runs strictly inside a short DB transaction (never call external AI APIs inside).
 */
export async function deductCreditsWithReceipt(
  userId: string,
  amount: number,
  description: string,
  thumbnailId?: string,
  options?: {
    onBeforeCommit?: (
      tx: Prisma.TransactionClient,
      receipt: CreditDeductionReceipt
    ) => Promise<void>;
  }
): Promise<CreditDeductionReceipt | null> {
  if (!isValidPositiveInt4(amount)) {
    return null;
  }

  try {
    const receipt = await prisma.$transaction(async tx => {
      const subscription = await lockLatestSubscription(tx, userId);

      if (!subscription) {
        throw new Error('No subscription found');
      }

      const planCreditsAvailable = Math.max(0, subscription.creditsBalance);
      const addonCreditsAvailable = Math.max(
        0,
        subscription.addonCreditsBalance
      );
      const totalAvailable = planCreditsAvailable + addonCreditsAvailable;

      if (totalAvailable < amount) {
        return null;
      }

      // Priority: Plan credits first (they expire), then add-on credits
      const planDeducted = Math.min(planCreditsAvailable, amount);
      const addonDeducted = amount - planDeducted;
      const balanceAfter = totalAvailable - amount;

      await tx.subscription.update({
        where: { id: subscription.id },
        data: {
          creditsBalance: { decrement: planDeducted },
          creditsUsed: { increment: planDeducted },
          addonCreditsBalance: { decrement: addonDeducted },
          addonCreditsUsed: { increment: addonDeducted },
        },
      });

      const txRecord = await tx.creditTransaction.create({
        data: {
          userId,
          type: 'usage',
          amount: -amount,
          description,
          balanceBefore: totalAvailable,
          balanceAfter,
          metadata: {
            planDeducted,
            addonDeducted,
            subscriptionId: subscription.id,
            ...(thumbnailId ? { thumbnailId } : {}),
          },
        },
      });

      const builtReceipt: CreditDeductionReceipt = {
        transactionId: txRecord.id,
        subscriptionId: subscription.id,
        amount,
        planDeducted,
        addonDeducted,
        balanceBefore: totalAvailable,
        balanceAfter,
      };

      if (options?.onBeforeCommit) {
        await options.onBeforeCommit(tx, builtReceipt);
      }

      return builtReceipt;
    });

    if (!receipt) {
      return null;
    }

    logger.info('Credits deducted', {
      userId,
      amount,
      planCreditsDeducted: receipt.planDeducted,
      addonCreditsDeducted: receipt.addonDeducted,
      description,
      transactionId: receipt.transactionId,
    });

    // Check for low/depleted credits and notify (non-fatal, post-commit)
    try {
      const remaining = receipt.balanceAfter;
      if (remaining === 0) {
        const router = getService('notificationRouter');
        router
          .routeToUser(userId, {
            type: 'credits_depleted',
            title: 'Credits Depleted',
            message:
              'You have no credits remaining. Purchase more to continue generating thumbnails.',
            priority: 'high',
            actionUrl: '/dashboard/credits',
          })
          .catch(() => {});
      } else if (remaining <= 5) {
        const { getUserNotificationService } = await import(
          '../user-notification/user-notification.service'
        );
        const hasDupe = await getUserNotificationService().hasDuplicate(
          userId,
          'credits_low',
          24 * 60 * 60 * 1000
        );
        if (!hasDupe) {
          const router = getService('notificationRouter');
          router
            .routeToUser(userId, {
              type: 'credits_low',
              title: 'Credits Running Low',
              message: `You have only ${remaining} credit${remaining === 1 ? '' : 's'} remaining.`,
              priority: 'normal',
              actionUrl: '/dashboard/credits',
              metadata: { remaining },
            })
            .catch(() => {});
        }
      }
    } catch (notifyErr) {
      logger.warn('Post-deduction credit notification failed (non-fatal)', {
        userId,
        transactionId: receipt.transactionId,
        error:
          notifyErr instanceof Error ? notifyErr.message : String(notifyErr),
      });
    }

    return receipt;
  } catch (error) {
    logger.error('Failed to deduct credits', error as Error, {
      userId,
      amount,
    });
    throw error;
  }
}

/**
 * Deduct credits with transaction logging (boolean wrapper around `deductCreditsWithReceipt`).
 * Uses plan credits first, then add-on credits.
 */
export async function deductCredits(
  userId: string,
  amount: number,
  description: string,
  thumbnailId?: string
): Promise<boolean> {
  const receipt = await deductCreditsWithReceipt(
    userId,
    amount,
    description,
    thumbnailId
  );
  return receipt !== null;
}

/**
 * Refund credits when an AI operation fails after deduction.
 *
 * When a `CreditDeductionReceipt` is provided:
 * - Restores exact split-pool amounts (plan → plan, addon → addon) to prevent
 *   monthly→addon credit laundering while preserving purchased packs.
 * - Enforces at-most-once refund idempotency via unique `refundOfTransactionId`.
 *
 * Legacy calls without a receipt restore strictly to the monthly plan pool.
 */
export async function refundCredits(
  userId: string,
  amount: number,
  reason: string,
  receipt?: CreditDeductionReceipt | null,
  options?: {
    onBeforeCommit?: (tx: Prisma.TransactionClient) => Promise<void>;
  }
): Promise<boolean> {
  if (receipt) {
    if (
      !isValidNonNegativeInt4(receipt.planDeducted) ||
      !isValidNonNegativeInt4(receipt.addonDeducted)
    ) {
      return false;
    }
  }
  const planToRestore = receipt ? receipt.planDeducted : amount;
  const addonToRestore = receipt ? receipt.addonDeducted : 0;
  const totalRestored = planToRestore + addonToRestore;

  if (
    !isValidNonNegativeInt4(planToRestore) ||
    !isValidNonNegativeInt4(addonToRestore) ||
    !isValidPositiveInt4(totalRestored)
  ) {
    return false;
  }

  try {
    const result = await prisma.$transaction(async tx => {
      const subscription = receipt?.subscriptionId
        ? ((await lockSubscriptionById(tx, receipt.subscriptionId, userId)) ??
          (await lockLatestSubscription(tx, userId)))
        : await lockLatestSubscription(tx, userId);

      if (!subscription) {
        logger.error(
          'Refund failed: no subscription found',
          new Error('No subscription'),
          { userId, amount: totalRestored }
        );
        return false;
      }

      const balanceBefore =
        Math.max(0, subscription.creditsBalance) +
        Math.max(0, subscription.addonCreditsBalance);
      const balanceAfter = balanceBefore + totalRestored;

      // Record unique refund transaction FIRST for strict idempotency
      await tx.creditTransaction.create({
        data: {
          userId,
          type: 'refund',
          amount: totalRestored,
          balanceBefore,
          balanceAfter,
          description: `Refund: ${reason}`,
          ...(receipt?.transactionId
            ? { refundOfTransactionId: receipt.transactionId }
            : {}),
          metadata: {
            planRestored: planToRestore,
            addonRestored: addonToRestore,
            originalTransactionId: receipt?.transactionId ?? null,
          },
        },
      });

      const planUsedDecrement = Math.min(
        Math.max(0, subscription.creditsUsed),
        planToRestore
      );
      const addonUsedDecrement = Math.min(
        Math.max(0, subscription.addonCreditsUsed),
        addonToRestore
      );

      await tx.subscription.update({
        where: { id: subscription.id },
        data: {
          creditsBalance: { increment: planToRestore },
          creditsUsed: { decrement: planUsedDecrement },
          ...(addonToRestore > 0
            ? {
                addonCreditsBalance: { increment: addonToRestore },
                addonCreditsUsed: { decrement: addonUsedDecrement },
              }
            : {}),
        },
      });

      if (options?.onBeforeCommit) {
        await options.onBeforeCommit(tx);
      }

      return true;
    });

    if (result) {
      logger.info('Credits refunded', {
        userId,
        amount: totalRestored,
        planRestored: planToRestore,
        addonRestored: addonToRestore,
        reason,
        originalTransactionId: receipt?.transactionId,
      });
    }

    return result;
  } catch (error) {
    if (isPrismaUniqueConstraintError(error)) {
      logger.info('Duplicate credit refund ignored (idempotent)', {
        userId,
        amount: totalRestored,
        originalTransactionId: receipt?.transactionId,
      });
      return true;
    }

    logger.error('Failed to refund credits', error as Error, {
      userId,
      amount: totalRestored,
    });
    return false;
  }
}

/**
 * Partially (or fully) refund credits from a single batch deduction receipt
 * using LIFO (addon-first, then plan) restoration.
 *
 * Enforces:
 * - `refundAmount` is a positive integer <= `receipt.amount`.
 * - `addonToRestore <= receipt.addonDeducted` (prevents monthly->addon laundering).
 * - Single aggregated `CreditTransaction` row compatible with unique
 *   `refundOfTransactionId` (duplicate settlements return `true` idempotently).
 */
export async function refundPartialCredits(
  userId: string,
  refundAmount: number,
  reason: string,
  receipt: CreditDeductionReceipt,
  options?: {
    onBeforeCommit?: (tx: Prisma.TransactionClient) => Promise<void>;
  }
): Promise<boolean> {
  if (
    !isValidPositiveInt4(refundAmount) ||
    !isValidPositiveInt4(receipt.amount) ||
    refundAmount > receipt.amount ||
    !isValidNonNegativeInt4(receipt.addonDeducted) ||
    !isValidNonNegativeInt4(receipt.planDeducted)
  ) {
    return false;
  }

  const maxAddon = receipt.addonDeducted;
  const maxPlan = receipt.planDeducted;
  const addonToRestore = Math.min(maxAddon, refundAmount);
  const planToRestore = Math.min(maxPlan, refundAmount - addonToRestore);
  const totalRestored = planToRestore + addonToRestore;

  if (totalRestored !== refundAmount || !isValidPositiveInt4(totalRestored)) {
    return false;
  }

  try {
    const result = await prisma.$transaction(async tx => {
      const subscription = receipt.subscriptionId
        ? ((await lockSubscriptionById(tx, receipt.subscriptionId, userId)) ??
          (await lockLatestSubscription(tx, userId)))
        : await lockLatestSubscription(tx, userId);

      if (!subscription) {
        logger.error(
          'Partial refund failed: no subscription found',
          new Error('No subscription'),
          { userId, amount: totalRestored }
        );
        return false;
      }

      const balanceBefore =
        Math.max(0, subscription.creditsBalance) +
        Math.max(0, subscription.addonCreditsBalance);
      const balanceAfter = balanceBefore + totalRestored;

      await tx.creditTransaction.create({
        data: {
          userId,
          type: 'refund',
          amount: totalRestored,
          balanceBefore,
          balanceAfter,
          description: `Refund: ${reason}`,
          refundOfTransactionId: receipt.transactionId,
          metadata: {
            planRestored: planToRestore,
            addonRestored: addonToRestore,
            originalTransactionId: receipt.transactionId,
            partial: refundAmount < receipt.amount,
            originalAmount: receipt.amount,
          },
        },
      });

      const planUsedDecrement = Math.min(
        Math.max(0, subscription.creditsUsed),
        planToRestore
      );
      const addonUsedDecrement = Math.min(
        Math.max(0, subscription.addonCreditsUsed),
        addonToRestore
      );

      await tx.subscription.update({
        where: { id: subscription.id },
        data: {
          creditsBalance: { increment: planToRestore },
          creditsUsed: { decrement: planUsedDecrement },
          ...(addonToRestore > 0
            ? {
                addonCreditsBalance: { increment: addonToRestore },
                addonCreditsUsed: { decrement: addonUsedDecrement },
              }
            : {}),
        },
      });

      if (options?.onBeforeCommit) {
        await options.onBeforeCommit(tx);
      }

      return true;
    });

    if (result) {
      logger.info('Partial credits refunded', {
        userId,
        amount: totalRestored,
        planRestored: planToRestore,
        addonRestored: addonToRestore,
        reason,
        originalTransactionId: receipt.transactionId,
      });
    }

    return result;
  } catch (error) {
    if (isPrismaUniqueConstraintError(error)) {
      logger.info('Duplicate partial credit refund ignored (idempotent)', {
        userId,
        amount: totalRestored,
        originalTransactionId: receipt.transactionId,
      });
      return true;
    }

    logger.error('Failed to partially refund credits', error as Error, {
      userId,
      amount: totalRestored,
      reason,
      originalTransactionId: receipt.transactionId,
    });
    return false;
  }
}
