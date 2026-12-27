jest.mock('../../../utils/prisma-factory', () => {
  const store: any = (global as any).__creditPartialMockPrisma || {};
  (global as any).__creditPartialMockPrisma = store;
  return { getPrisma: jest.fn(() => store) };
});

jest.mock('../../../utils/logger', () => ({
  logger: {
    info: jest.fn(),
    warn: jest.fn(),
    error: jest.fn(),
    debug: jest.fn(),
  },
}));

jest.mock('../../billing', () => ({
  getBillingProvider: jest.fn(() => ({
    providerName: 'demo',
    createCreditPackCheckout: jest.fn(),
  })),
}));

jest.mock('../../../utils/service-factory', () => ({
  getService: jest.fn(() => ({
    routeToUser: jest.fn().mockResolvedValue(undefined),
  })),
}));

jest.mock('../../user-notification/user-notification.service', () => ({
  getUserNotificationService: jest.fn(() => ({
    hasDuplicate: jest.fn().mockResolvedValue(true),
  })),
}));

import {
  deductCreditsWithReceipt,
  refundCredits,
  refundPartialCredits,
  type CreditDeductionReceipt,
} from '../credit.service';

function mp() {
  return (global as any).__creditPartialMockPrisma as any;
}

describe('refundPartialCredits', () => {
  const baseReceipt: CreditDeductionReceipt = {
    transactionId: 'tx-orig-1',
    subscriptionId: 'sub-1',
    amount: 8,
    planDeducted: 3,
    addonDeducted: 5,
    balanceBefore: 10,
    balanceAfter: 2,
  };

  beforeEach(() => {
    jest.clearAllMocks();

    const p = mp();
    p.creditTransaction = {
      create: jest.fn().mockResolvedValue({ id: 'tx-refund-1' }),
    };
    p.subscription = {
      update: jest.fn().mockResolvedValue({}),
    };
    p.$queryRaw = jest.fn().mockResolvedValue([
      {
        id: 'sub-1',
        creditsBalance: 0,
        addonCreditsBalance: 2,
        creditsUsed: 3,
        addonCreditsUsed: 5,
      },
    ]);
    p.$transaction = jest.fn(async (fn: (tx: any) => Promise<any>) => fn(p));
  });

  it('restores LIFO (addon-first): refund 2 from { plan: 3, addon: 5 } restores addon=2, plan=0', async () => {
    const ok = await refundPartialCredits(
      'user-1',
      2,
      '1 of 4 variants failed',
      baseReceipt
    );

    expect(ok).toBe(true);
    expect(mp().creditTransaction.create).toHaveBeenCalledTimes(1);
    expect(mp().creditTransaction.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          type: 'refund',
          amount: 2,
          refundOfTransactionId: 'tx-orig-1',
          metadata: expect.objectContaining({
            partial: true,
            planRestored: 0,
            addonRestored: 2,
          }),
        }),
      })
    );
    expect(mp().subscription.update).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          creditsBalance: { increment: 0 },
          addonCreditsBalance: { increment: 2 },
        }),
      })
    );
  });

  it('restores LIFO across pools: refund 6 from { plan: 3, addon: 5 } restores addon=5, plan=1', async () => {
    const ok = await refundPartialCredits(
      'user-1',
      6,
      '3 of 4 variants failed',
      baseReceipt
    );

    expect(ok).toBe(true);
    expect(mp().creditTransaction.create).toHaveBeenCalledTimes(1);
    expect(mp().creditTransaction.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          amount: 6,
          refundOfTransactionId: 'tx-orig-1',
          metadata: expect.objectContaining({
            partial: true,
            planRestored: 1,
            addonRestored: 5,
          }),
        }),
      })
    );
    expect(mp().subscription.update).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          creditsBalance: { increment: 1 },
          addonCreditsBalance: { increment: 5 },
        }),
      })
    );
  });

  it('prevents monthly-to-addon laundering (addonRestored <= receipt.addonDeducted)', async () => {
    const planOnlyReceipt: CreditDeductionReceipt = {
      transactionId: 'tx-plan-only',
      subscriptionId: 'sub-1',
      amount: 5,
      planDeducted: 5,
      addonDeducted: 0,
      balanceBefore: 10,
      balanceAfter: 5,
    };

    const ok = await refundPartialCredits(
      'user-1',
      3,
      'partial failure',
      planOnlyReceipt
    );

    expect(ok).toBe(true);
    const createdMeta =
      mp().creditTransaction.create.mock.calls[0][0].data.metadata;
    expect(createdMeta.addonRestored).toBeLessThanOrEqual(
      planOnlyReceipt.addonDeducted
    );
    expect(createdMeta.addonRestored).toBe(0);
    expect(createdMeta.planRestored).toBe(3);
  });

  it.each([0, -2, 1.5, Number.NaN, Number.POSITIVE_INFINITY, 9])(
    'rejects invalid refund amount %s returning false with zero DB calls',
    async badAmount => {
      const ok = await refundPartialCredits(
        'user-1',
        badAmount,
        'invalid',
        baseReceipt
      );

      expect(ok).toBe(false);
      expect(mp().$transaction).not.toHaveBeenCalled();
      expect(mp().creditTransaction.create).not.toHaveBeenCalled();
      expect(mp().subscription.update).not.toHaveBeenCalled();
    }
  );

  it('handles Prisma P2002 duplicate settlement error idempotently and returns true', async () => {
    mp().creditTransaction.create.mockRejectedValueOnce({ code: 'P2002' });

    const ok = await refundPartialCredits(
      'user-1',
      2,
      'duplicate retry',
      baseReceipt
    );

    expect(ok).toBe(true);
    expect(mp().subscription.update).not.toHaveBeenCalled();
  });

  it('invokes onBeforeCommit inside the same transaction for deductCreditsWithReceipt, refundCredits, and refundPartialCredits', async () => {
    const onBeforeCommit = jest.fn().mockResolvedValue(undefined);
    const receipt = await deductCreditsWithReceipt(
      'user-1',
      2,
      'atomic test',
      undefined,
      { onBeforeCommit }
    );
    expect(receipt).not.toBeNull();
    expect(onBeforeCommit).toHaveBeenCalledTimes(1);

    const onBeforeCommitFail = jest
      .fn()
      .mockRejectedValue(new Error('fence lost'));
    await expect(
      deductCreditsWithReceipt('user-1', 2, 'atomic fail', undefined, {
        onBeforeCommit: onBeforeCommitFail,
      })
    ).rejects.toThrow('fence lost');

    const refundHook = jest.fn().mockResolvedValue(undefined);
    expect(
      await refundCredits('user-1', 8, 'full', baseReceipt, {
        onBeforeCommit: refundHook,
      })
    ).toBe(true);
    expect(refundHook).toHaveBeenCalledTimes(1);

    const partialHook = jest.fn().mockResolvedValue(undefined);
    expect(
      await refundPartialCredits('user-1', 2, 'partial', baseReceipt, {
        onBeforeCommit: partialHook,
      })
    ).toBe(true);
    expect(partialHook).toHaveBeenCalledTimes(1);
  });
});
