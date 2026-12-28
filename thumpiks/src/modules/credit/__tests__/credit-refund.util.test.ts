jest.mock('../credit.service', () => ({
  refundCredits: jest.fn(),
  refundPartialCredits: jest.fn(),
}));

jest.mock('../../../utils/logger', () => ({
  logger: {
    info: jest.fn(),
    warn: jest.fn(),
    error: jest.fn(),
    debug: jest.fn(),
  },
}));

import {
  refundCredits,
  refundPartialCredits,
  type CreditDeductionReceipt,
} from '../credit.service';
import {
  safeRefundCredits,
  safeRefundPartialCredits,
} from '../credit-refund.util';
import { logger } from '../../../utils/logger';

const mockRefundCredits = refundCredits as jest.MockedFunction<
  typeof refundCredits
>;
const mockRefundPartialCredits = refundPartialCredits as jest.MockedFunction<
  typeof refundPartialCredits
>;

const receipt: CreditDeductionReceipt = {
  transactionId: 'tx-rec-1',
  subscriptionId: 'sub-1',
  amount: 10,
  planDeducted: 6,
  addonDeducted: 4,
  balanceBefore: 50,
  balanceAfter: 40,
};

describe('credit-refund.util', () => {
  beforeEach(() => {
    jest.clearAllMocks();
  });

  it('safeRefundCredits returns refunded outcome on true', async () => {
    mockRefundCredits.mockResolvedValueOnce(true);

    const outcome = await safeRefundCredits('user-1', 10, 'AI failed', receipt);

    expect(outcome).toEqual({
      refunded: true,
      creditsRefunded: 10,
      refundPending: false,
    });
    expect(mockRefundCredits).toHaveBeenCalledWith(
      'user-1',
      10,
      'AI failed',
      receipt
    );
    expect(logger.error).not.toHaveBeenCalled();
  });

  it('safeRefundCredits logs CRITICAL billing-reconciliation and returns refundPending on false', async () => {
    mockRefundCredits.mockResolvedValueOnce(false);

    const outcome = await safeRefundCredits(
      'user-1',
      10,
      'AI failed',
      receipt,
      { route: 'test' }
    );

    expect(outcome).toEqual({
      refunded: false,
      creditsRefunded: 0,
      refundPending: true,
    });
    expect(logger.error).toHaveBeenCalledWith(
      'CRITICAL: Credit refund failed; manual reconciliation required',
      expect.any(Error),
      expect.objectContaining({
        category: 'billing-reconciliation',
        userId: 'user-1',
        amount: 10,
        reason: 'AI failed',
        transactionId: 'tx-rec-1',
        route: 'test',
      })
    );
  });

  it('safeRefundCredits catches thrown errors and returns refundPending', async () => {
    mockRefundCredits.mockRejectedValueOnce(new Error('DB connection lost'));

    const outcome = await safeRefundCredits('user-1', 10, 'AI failed', receipt);

    expect(outcome).toEqual({
      refunded: false,
      creditsRefunded: 0,
      refundPending: true,
    });
    expect(logger.error).toHaveBeenCalledWith(
      'CRITICAL: Credit refund failed; manual reconciliation required',
      expect.objectContaining({ message: 'DB connection lost' }),
      expect.objectContaining({
        category: 'billing-reconciliation',
        userId: 'user-1',
        amount: 10,
        reason: 'AI failed',
        transactionId: 'tx-rec-1',
      })
    );
  });

  it('safeRefundPartialCredits handles success, false, and throw', async () => {
    mockRefundPartialCredits.mockResolvedValueOnce(true);
    expect(
      await safeRefundPartialCredits('user-1', 4, 'partial', receipt)
    ).toEqual({
      refunded: true,
      creditsRefunded: 4,
      refundPending: false,
    });

    mockRefundPartialCredits.mockResolvedValueOnce(false);
    expect(
      await safeRefundPartialCredits('user-1', 4, 'partial', receipt)
    ).toEqual({
      refunded: false,
      creditsRefunded: 0,
      refundPending: true,
    });
    expect(logger.error).toHaveBeenCalledWith(
      'CRITICAL: Credit refund failed; manual reconciliation required',
      expect.any(Error),
      expect.objectContaining({
        category: 'billing-reconciliation',
        transactionId: 'tx-rec-1',
        amount: 4,
      })
    );

    mockRefundPartialCredits.mockRejectedValueOnce(new Error('boom'));
    expect(
      await safeRefundPartialCredits('user-1', 4, 'partial', receipt)
    ).toEqual({
      refunded: false,
      creditsRefunded: 0,
      refundPending: true,
    });
  });
});
