// ── Mocks (hoisted) ─────────────────────────────────────────────────

jest.mock('../../../utils/prisma-factory', () => {
  const store: any = (global as any).__creditMockPrisma || {};
  (global as any).__creditMockPrisma = store;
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

// Mock the billing provider
const mockBillingProvider = {
  providerName: 'demo',
  createCreditPackCheckout: jest.fn(),
};
jest.mock('../../billing', () => ({
  getBillingProvider: jest.fn(() => mockBillingProvider),
}));

// Mock the service factory (used for notifications)
jest.mock('../../../utils/service-factory', () => ({
  getService: jest.fn(() => ({
    routeToUser: jest.fn().mockResolvedValue(undefined),
  })),
}));

// Mock user-notification service (used in deductCredits low-credits check)
jest.mock('../../user-notification/user-notification.service', () => ({
  getUserNotificationService: jest.fn(() => ({
    hasDuplicate: jest.fn().mockResolvedValue(true),
  })),
}));

// ── Imports (after mocks) ────────────────────────────────────────────

import {
  getTransactions,
  getBalance,
  getBalanceBreakdown,
  createCreditPackCheckout,
  addPurchasedCredits,
  deductCredits,
  deductCreditsWithReceipt,
  refundCredits,
  refundPartialCredits,
  MAX_INT4,
  isValidPositiveInt4,
} from '../credit.service';
import { logger } from '../../../utils/logger';
import { getService } from '../../../utils/service-factory';
import { getUserNotificationService } from '../../user-notification/user-notification.service';

// ── Accessors ────────────────────────────────────────────────────────

function mp() {
  return (global as any).__creditMockPrisma as any;
}

function mbp() {
  return mockBillingProvider;
}

// ── Test Fixtures ────────────────────────────────────────────────────

const mockSubscription = {
  id: 'sub-1',
  userId: 'user-123',
  creditsBalance: 100,
  addonCreditsBalance: 0,
  creditsUsed: 50,
  addonCreditsUsed: 0,
  createdAt: new Date(),
};

const mockTransactions = [
  {
    id: 'tx-1',
    userId: 'user-123',
    type: 'usage',
    amount: -5,
    createdAt: new Date(),
  },
  {
    id: 'tx-2',
    userId: 'user-123',
    type: 'purchase',
    amount: 50,
    createdAt: new Date(),
  },
];

// ── Tests ────────────────────────────────────────────────────────────

describe('CreditService', () => {
  beforeEach(() => {
    jest.clearAllMocks();

    const p = mp();
    p.creditTransaction = {
      findMany: jest.fn(),
      create: jest.fn().mockResolvedValue({ id: 'tx-created-1' }),
    };
    p.subscription = {
      findFirst: jest.fn(),
      update: jest.fn().mockResolvedValue({}),
    };
    p.user = {
      findUnique: jest.fn(),
      update: jest.fn(),
    };
    p.$queryRaw = jest.fn().mockResolvedValue([mockSubscription]);
    p.$transaction = jest.fn(async (fn: (tx: any) => Promise<any>) => fn(p));
  });

  // ── getTransactions ──────────────────────────────────────────────

  describe('getTransactions', () => {
    it('returns transactions ordered by createdAt desc', async () => {
      mp().creditTransaction.findMany.mockResolvedValue(mockTransactions);

      const result = await getTransactions('user-123');

      expect(mp().creditTransaction.findMany).toHaveBeenCalledWith({
        where: { userId: 'user-123' },
        orderBy: { createdAt: 'desc' },
        take: 100,
      });
      expect(result).toEqual(mockTransactions);
    });

    it('throws on Prisma error', async () => {
      mp().creditTransaction.findMany.mockRejectedValue(new Error('DB error'));

      await expect(getTransactions('user-123')).rejects.toThrow('DB error');
      expect(logger.error).toHaveBeenCalled();
    });
  });

  // ── getBalance / getBalanceBreakdown ────────────────────────────

  describe('getBalance & getBalanceBreakdown', () => {
    it('returns sum of plan and addon credits from latest subscription', async () => {
      mp().subscription.findFirst.mockResolvedValue({
        creditsBalance: 150,
        addonCreditsBalance: 300,
      });

      const breakdown = await getBalanceBreakdown('user-123');
      const total = await getBalance('user-123');

      expect(mp().subscription.findFirst).toHaveBeenCalledWith({
        where: { userId: 'user-123' },
        orderBy: { createdAt: 'desc' },
        select: { creditsBalance: true, addonCreditsBalance: true },
      });
      expect(breakdown).toEqual({
        total: 450,
        planCredits: 150,
        addonCredits: 300,
      });
      expect(total).toBe(450);
    });

    it('returns 0 when no subscription exists', async () => {
      mp().subscription.findFirst.mockResolvedValue(null);

      const result = await getBalance('user-123');
      expect(result).toBe(0);
    });

    it('throws on Prisma error', async () => {
      mp().subscription.findFirst.mockRejectedValue(new Error('DB error'));

      await expect(getBalance('user-123')).rejects.toThrow('DB error');
      expect(logger.error).toHaveBeenCalled();
    });
  });

  // ── createCreditPackCheckout ────────────────────────────────────

  describe('createCreditPackCheckout', () => {
    it('throws for invalid pack ID', async () => {
      await expect(
        createCreditPackCheckout('user-123', 'test@test.com', 'pack_invalid')
      ).rejects.toThrow('Invalid credit pack ID');
    });

    it('calls billing provider with correct pack data', async () => {
      mbp().createCreditPackCheckout.mockResolvedValue(
        'https://checkout.example.com/sess_1'
      );

      await createCreditPackCheckout(
        'user-123',
        'test@test.com',
        'starter_pack'
      );

      expect(mbp().createCreditPackCheckout).toHaveBeenCalledWith(
        expect.objectContaining({
          userId: 'user-123',
          email: 'test@test.com',
          packId: 'starter_pack',
          packName: 'Starter Pack',
          credits: 300,
          price: 9,
        })
      );
    });

    it('returns checkout URL from billing provider', async () => {
      mbp().createCreditPackCheckout.mockResolvedValue(
        'https://checkout.example.com/sess_1'
      );

      const result = await createCreditPackCheckout(
        'user-123',
        'test@test.com',
        'starter_pack'
      );
      expect(result).toBe('https://checkout.example.com/sess_1');
    });

    it('throws on billing provider error', async () => {
      mbp().createCreditPackCheckout.mockRejectedValue(
        new Error('Provider down')
      );

      await expect(
        createCreditPackCheckout('user-123', 'test@test.com', 'starter_pack')
      ).rejects.toThrow('Provider down');
      expect(logger.error).toHaveBeenCalled();
    });
  });

  // ── addPurchasedCredits ──────────────────────────────────────────

  describe('addPurchasedCredits', () => {
    it('throws for invalid pack ID', async () => {
      await expect(
        addPurchasedCredits('user-123', 'pack_invalid', 'sess_1')
      ).rejects.toThrow('Invalid credit pack ID');
    });

    it('throws when no subscription found', async () => {
      mp().$queryRaw.mockResolvedValue([]);

      await expect(
        addPurchasedCredits('user-123', 'starter_pack', 'sess_1')
      ).rejects.toThrow('No subscription found');
    });

    it('increments addonCreditsBalance and creates purchase transaction first (stripe)', async () => {
      mp().$queryRaw.mockResolvedValue([mockSubscription]);

      const added = await addPurchasedCredits(
        'user-123',
        'starter_pack',
        'sess_1',
        'stripe'
      );

      expect(added).toBe(true);
      expect(mp().creditTransaction.create).toHaveBeenCalledWith({
        data: {
          userId: 'user-123',
          type: 'purchase',
          amount: 300,
          balanceBefore: 100,
          balanceAfter: 400,
          description: 'Purchased Starter Pack',
          metadata: {
            pool: 'addon',
            packId: 'starter_pack',
            provider: 'stripe',
          },
          stripePaymentId: 'sess_1',
        },
      });
      expect(mp().subscription.update).toHaveBeenCalledWith({
        where: { id: 'sub-1' },
        data: { addonCreditsBalance: { increment: 300 } },
      });
    });

    it('uses polarOrderId for polar provider', async () => {
      mp().$queryRaw.mockResolvedValue([mockSubscription]);

      const added = await addPurchasedCredits(
        'user-123',
        'starter_pack',
        'order_polar_1',
        'polar'
      );

      expect(added).toBe(true);
      expect(mp().creditTransaction.create).toHaveBeenCalledWith({
        data: expect.objectContaining({
          polarOrderId: 'order_polar_1',
        }),
      });
    });

    it('ignores duplicate purchase on Prisma P2002 without mutating balances', async () => {
      mp().$queryRaw.mockResolvedValue([mockSubscription]);
      mp().creditTransaction.create.mockRejectedValue({ code: 'P2002' });

      const added = await addPurchasedCredits(
        'user-123',
        'starter_pack',
        'order_dup_1',
        'polar'
      );

      expect(added).toBe(false);
      expect(mp().subscription.update).not.toHaveBeenCalled();
    });

    it('throws on non-duplicate Prisma error', async () => {
      mp().$queryRaw.mockResolvedValue([mockSubscription]);
      mp().subscription.update.mockRejectedValue(new Error('DB error'));

      await expect(
        addPurchasedCredits('user-123', 'starter_pack', 'sess_1')
      ).rejects.toThrow('DB error');
      expect(logger.error).toHaveBeenCalled();
    });
  });

  // ── deductCredits / deductCreditsWithReceipt ─────────────────────

  describe('deductCredits & deductCreditsWithReceipt', () => {
    it('returns false when insufficient credits', async () => {
      mp().$queryRaw.mockResolvedValue([
        { ...mockSubscription, creditsBalance: 5, addonCreditsBalance: 0 },
      ]);

      const result = await deductCredits('user-123', 10, 'AI generation');

      expect(result).toBe(false);
      expect(mp().subscription.update).not.toHaveBeenCalled();
      expect(mp().creditTransaction.create).not.toHaveBeenCalled();
    });

    it('returns false/null for non-positive amount', async () => {
      expect(await deductCreditsWithReceipt('user-123', 0, 'bad')).toBeNull();
      expect(await deductCredits('user-123', -5, 'bad')).toBe(false);
      expect(mp().$transaction).not.toHaveBeenCalled();
    });

    it('returns receipt with split-pool metadata and decrements plan pool first', async () => {
      mp().$queryRaw.mockResolvedValue([mockSubscription]);
      mp().creditTransaction.create.mockResolvedValue({ id: 'tx-usage-1' });

      const receipt = await deductCreditsWithReceipt(
        'user-123',
        10,
        'AI generation',
        'thumb-9'
      );

      expect(receipt).toEqual({
        transactionId: 'tx-usage-1',
        subscriptionId: 'sub-1',
        amount: 10,
        planDeducted: 10,
        addonDeducted: 0,
        balanceBefore: 100,
        balanceAfter: 90,
      });
      expect(mp().subscription.update).toHaveBeenCalledWith({
        where: { id: 'sub-1' },
        data: {
          creditsBalance: { decrement: 10 },
          creditsUsed: { increment: 10 },
          addonCreditsBalance: { decrement: 0 },
          addonCreditsUsed: { increment: 0 },
        },
      });
      expect(mp().creditTransaction.create).toHaveBeenCalledWith({
        data: {
          userId: 'user-123',
          type: 'usage',
          amount: -10,
          description: 'AI generation',
          balanceBefore: 100,
          balanceAfter: 90,
          metadata: {
            planDeducted: 10,
            addonDeducted: 0,
            subscriptionId: 'sub-1',
            thumbnailId: 'thumb-9',
          },
        },
      });
    });

    it('overflows from plan credits into addon credits when plan balance is partially sufficient', async () => {
      mp().$queryRaw.mockResolvedValue([
        {
          ...mockSubscription,
          creditsBalance: 5,
          addonCreditsBalance: 300,
        },
      ]);
      mp().creditTransaction.create.mockResolvedValue({ id: 'tx-split-1' });

      const receipt = await deductCreditsWithReceipt(
        'user-123',
        20,
        'AI generation - pro'
      );

      expect(receipt).toEqual({
        transactionId: 'tx-split-1',
        subscriptionId: 'sub-1',
        amount: 20,
        planDeducted: 5,
        addonDeducted: 15,
        balanceBefore: 305,
        balanceAfter: 285,
      });
      expect(mp().subscription.update).toHaveBeenCalledWith({
        where: { id: 'sub-1' },
        data: {
          creditsBalance: { decrement: 5 },
          creditsUsed: { increment: 5 },
          addonCreditsBalance: { decrement: 15 },
          addonCreditsUsed: { increment: 15 },
        },
      });
    });

    it('deducts entirely from addon credits when plan balance is 0', async () => {
      mp().$queryRaw.mockResolvedValue([
        {
          ...mockSubscription,
          creditsBalance: 0,
          addonCreditsBalance: 300,
        },
      ]);

      const result = await deductCredits('user-123', 20, 'AI generation - pro');

      expect(result).toBe(true);
      expect(mp().subscription.update).toHaveBeenCalledWith({
        where: { id: 'sub-1' },
        data: {
          creditsBalance: { decrement: 0 },
          creditsUsed: { increment: 0 },
          addonCreditsBalance: { decrement: 20 },
          addonCreditsUsed: { increment: 20 },
        },
      });
    });

    it('throws when no subscription found', async () => {
      mp().$queryRaw.mockResolvedValue([]);

      await expect(
        deductCredits('user-123', 10, 'AI generation')
      ).rejects.toThrow('No subscription found');
    });

    it('throws on Prisma error', async () => {
      mp().$queryRaw.mockRejectedValue(new Error('DB error'));

      await expect(
        deductCredits('user-123', 10, 'AI generation')
      ).rejects.toThrow('DB error');
      expect(logger.error).toHaveBeenCalled();
    });

    it('returns receipt cleanly when remaining === 0 and notificationRouter throws synchronously post-commit', async () => {
      mp().$queryRaw.mockResolvedValue([
        {
          ...mockSubscription,
          creditsBalance: 10,
          addonCreditsBalance: 0,
        },
      ]);
      mp().creditTransaction.create.mockResolvedValue({ id: 'tx-deplete-1' });
      (getService as jest.Mock).mockImplementationOnce(() => {
        throw new Error('notificationRouter unavailable');
      });

      const receipt = await deductCreditsWithReceipt(
        'user-123',
        10,
        'AI generation - deplete'
      );

      expect(receipt).toEqual({
        transactionId: 'tx-deplete-1',
        subscriptionId: 'sub-1',
        amount: 10,
        planDeducted: 10,
        addonDeducted: 0,
        balanceBefore: 10,
        balanceAfter: 0,
      });
      expect(logger.warn).toHaveBeenCalledWith(
        'Post-deduction credit notification failed (non-fatal)',
        expect.objectContaining({
          userId: 'user-123',
          transactionId: 'tx-deplete-1',
        })
      );
    });

    it('returns receipt cleanly when remaining <= 5 and hasDuplicate rejects post-commit', async () => {
      mp().$queryRaw.mockResolvedValue([
        {
          ...mockSubscription,
          creditsBalance: 10,
          addonCreditsBalance: 0,
        },
      ]);
      mp().creditTransaction.create.mockResolvedValue({ id: 'tx-low-1' });
      (getUserNotificationService as jest.Mock).mockImplementationOnce(() => ({
        hasDuplicate: jest
          .fn()
          .mockRejectedValue(new Error('notification DB down')),
      }));

      const receipt = await deductCreditsWithReceipt(
        'user-123',
        7,
        'AI generation - low'
      );

      expect(receipt).toEqual({
        transactionId: 'tx-low-1',
        subscriptionId: 'sub-1',
        amount: 7,
        planDeducted: 7,
        addonDeducted: 0,
        balanceBefore: 10,
        balanceAfter: 3,
      });
      expect(logger.warn).toHaveBeenCalledWith(
        'Post-deduction credit notification failed (non-fatal)',
        expect.objectContaining({
          userId: 'user-123',
          transactionId: 'tx-low-1',
        })
      );
    });
  });

  // ── refundCredits ────────────────────────────────────────────────

  describe('refundCredits', () => {
    it('returns false when no subscription found (does not throw)', async () => {
      mp().$queryRaw.mockResolvedValue([]);

      const result = await refundCredits('user-123', 10, 'AI failed');

      expect(result).toBe(false);
      expect(logger.error).toHaveBeenCalledWith(
        'Refund failed: no subscription found',
        expect.any(Error),
        expect.objectContaining({ userId: 'user-123', amount: 10 })
      );
    });

    it('restores exact split pools when receipt is provided and links refundOfTransactionId', async () => {
      mp().$queryRaw.mockResolvedValue([
        {
          ...mockSubscription,
          creditsBalance: 0,
          addonCreditsBalance: 285,
          creditsUsed: 5,
          addonCreditsUsed: 15,
        },
      ]);

      const result = await refundCredits('user-123', 20, 'AI failed', {
        transactionId: 'tx-split-1',
        subscriptionId: 'sub-1',
        amount: 20,
        planDeducted: 5,
        addonDeducted: 15,
        balanceBefore: 305,
        balanceAfter: 285,
      });

      expect(result).toBe(true);
      expect(mp().creditTransaction.create).toHaveBeenCalledWith({
        data: {
          userId: 'user-123',
          type: 'refund',
          amount: 20,
          balanceBefore: 285,
          balanceAfter: 305,
          description: 'Refund: AI failed',
          refundOfTransactionId: 'tx-split-1',
          metadata: {
            planRestored: 5,
            addonRestored: 15,
            originalTransactionId: 'tx-split-1',
          },
        },
      });
      expect(mp().subscription.update).toHaveBeenCalledWith({
        where: { id: 'sub-1' },
        data: {
          creditsBalance: { increment: 5 },
          creditsUsed: { decrement: 5 },
          addonCreditsBalance: { increment: 15 },
          addonCreditsUsed: { decrement: 15 },
        },
      });
    });

    it('restores legacy calls without receipt strictly to monthly plan pool', async () => {
      mp().$queryRaw.mockResolvedValue([mockSubscription]);

      const result = await refundCredits('user-123', 10, 'AI failed');

      expect(result).toBe(true);
      expect(mp().subscription.update).toHaveBeenCalledWith({
        where: { id: 'sub-1' },
        data: {
          creditsBalance: { increment: 10 },
          creditsUsed: { decrement: 10 },
        },
      });
    });

    it('treats duplicate refund (P2002 on refundOfTransactionId) as idempotent success', async () => {
      mp().$queryRaw.mockResolvedValue([mockSubscription]);
      mp().creditTransaction.create.mockRejectedValue({ code: 'P2002' });

      const result = await refundCredits('user-123', 10, 'AI failed', {
        transactionId: 'tx-dup-1',
        subscriptionId: 'sub-1',
        amount: 10,
        planDeducted: 10,
        addonDeducted: 0,
        balanceBefore: 100,
        balanceAfter: 90,
      });

      expect(result).toBe(true);
      expect(mp().subscription.update).not.toHaveBeenCalled();
    });

    it('exports MAX_INT4 and isValidPositiveInt4 as single source of truth', () => {
      expect(MAX_INT4).toBe(2_147_483_647);
      expect(isValidPositiveInt4(1)).toBe(true);
      expect(isValidPositiveInt4(MAX_INT4)).toBe(true);
      expect(isValidPositiveInt4(0)).toBe(false);
      expect(isValidPositiveInt4(-1)).toBe(false);
      expect(isValidPositiveInt4(1.5)).toBe(false);
      expect(isValidPositiveInt4('5')).toBe(false);
      expect(isValidPositiveInt4(Number.NaN)).toBe(false);
      expect(isValidPositiveInt4(Number.POSITIVE_INFINITY)).toBe(false);
      expect(isValidPositiveInt4(MAX_INT4 + 1)).toBe(false);
    });

    it('returns false on database error (catches, does not throw)', async () => {
      mp().$queryRaw.mockResolvedValue([mockSubscription]);
      mp().subscription.update.mockRejectedValue(new Error('DB error'));

      const result = await refundCredits('user-123', 10, 'AI failed');

      expect(result).toBe(false);
      expect(logger.error).toHaveBeenCalledWith(
        'Failed to refund credits',
        expect.any(Error),
        expect.objectContaining({ userId: 'user-123', amount: 10 })
      );
    });

    it.each([1.5, NaN, Infinity, -5, 0, 2_147_483_648])(
      'rejects invalid non-integer or out-of-INT4-range deductCreditsWithReceipt amount %p without opening transaction',
      async badAmount => {
        const result = await deductCreditsWithReceipt(
          'user-123',
          badAmount,
          'bad'
        );
        expect(result).toBeNull();
        expect(mp().$transaction).not.toHaveBeenCalled();
      }
    );

    it.each([1.5, NaN, Infinity, -5, 0, 2_147_483_648])(
      'rejects invalid legacy refundCredits amount %p without opening transaction',
      async badAmount => {
        const result = await refundCredits('user-123', badAmount, 'bad');
        expect(result).toBe(false);
        expect(mp().$transaction).not.toHaveBeenCalled();
      }
    );

    it('rejects refundCredits with invalid or overflow receipt pool amounts', async () => {
      expect(
        await refundCredits('user-123', 10, 'bad receipt', {
          transactionId: 'tx-1',
          subscriptionId: 'sub-1',
          amount: 10,
          planDeducted: 1.5,
          addonDeducted: 0,
          balanceBefore: 100,
          balanceAfter: 90,
        })
      ).toBe(false);
      expect(
        await refundCredits('user-123', 10, 'overflow receipt', {
          transactionId: 'tx-2',
          subscriptionId: 'sub-1',
          amount: 2_147_483_647,
          planDeducted: 2_147_483_647,
          addonDeducted: 1,
          balanceBefore: 100,
          balanceAfter: 0,
        })
      ).toBe(false);
      expect(mp().$transaction).not.toHaveBeenCalled();
    });

    it('rejects refundPartialCredits with invalid or overflow amounts', async () => {
      expect(
        await refundPartialCredits('user-123', 2_147_483_648, 'overflow', {
          transactionId: 'tx-p1',
          subscriptionId: 'sub-1',
          amount: 2_147_483_648,
          planDeducted: 2_147_483_648,
          addonDeducted: 0,
          balanceBefore: 100,
          balanceAfter: 0,
        })
      ).toBe(false);
      expect(
        await refundPartialCredits('user-123', 5, 'bad pool', {
          transactionId: 'tx-p2',
          subscriptionId: 'sub-1',
          amount: 10,
          planDeducted: 5.5,
          addonDeducted: 4.5,
          balanceBefore: 100,
          balanceAfter: 90,
        })
      ).toBe(false);
      expect(mp().$transaction).not.toHaveBeenCalled();
    });
  });
});
