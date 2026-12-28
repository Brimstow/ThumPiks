/**
 * Safe credit refund wrappers that never silently drop failed refunds.
 * Logs structured `billing-reconciliation` alerts when a refund returns false
 * or throws, and returns a normalized `RefundOutcome` so callers can surface
 * `refundPending: true` accurately to clients.
 */

import { logger } from '../../utils/logger';
import {
  refundCredits,
  refundPartialCredits,
  type CreditDeductionReceipt,
} from './credit.service';

export interface RefundOutcome {
  refunded: boolean;
  creditsRefunded: number;
  refundPending: boolean;
}

function logFailedRefund(
  error: unknown,
  userId: string,
  amount: number,
  reason: string,
  transactionId: string | null,
  context?: Record<string, unknown>
): RefundOutcome {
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
  return {
    refunded: false,
    creditsRefunded: 0,
    refundPending: true,
  };
}

export async function safeRefundCredits(
  userId: string,
  amount: number,
  reason: string,
  receipt?: CreditDeductionReceipt | null,
  context?: Record<string, unknown>
): Promise<RefundOutcome> {
  try {
    const ok = await refundCredits(userId, amount, reason, receipt);
    if (ok === true) {
      return {
        refunded: true,
        creditsRefunded: amount,
        refundPending: false,
      };
    }
    return logFailedRefund(
      null,
      userId,
      amount,
      reason,
      receipt?.transactionId ?? null,
      context
    );
  } catch (error) {
    return logFailedRefund(
      error,
      userId,
      amount,
      reason,
      receipt?.transactionId ?? null,
      context
    );
  }
}

export async function safeRefundPartialCredits(
  userId: string,
  amount: number,
  reason: string,
  receipt: CreditDeductionReceipt,
  context?: Record<string, unknown>
): Promise<RefundOutcome> {
  try {
    const ok = await refundPartialCredits(userId, amount, reason, receipt);
    if (ok === true) {
      return {
        refunded: true,
        creditsRefunded: amount,
        refundPending: false,
      };
    }
    return logFailedRefund(
      null,
      userId,
      amount,
      reason,
      receipt.transactionId,
      context
    );
  } catch (error) {
    return logFailedRefund(
      error,
      userId,
      amount,
      reason,
      receipt.transactionId,
      context
    );
  }
}
