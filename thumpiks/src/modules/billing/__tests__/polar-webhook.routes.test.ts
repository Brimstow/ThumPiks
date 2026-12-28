// ── Mocks (hoisted) ─────────────────────────────────────────────────

const mockVerifyPolarWebhookEvent = jest.fn();

jest.mock('../polar-webhook-verifier.util', () => {
  const actual = jest.requireActual('../polar-webhook-verifier.util');
  return {
    ...actual,
    verifyPolarWebhookEvent: (...args: unknown[]) =>
      mockVerifyPolarWebhookEvent(...args),
  };
});

const mockPrisma: any = {
  processedWebhookEvent: {
    findUnique: jest.fn(),
    createMany: jest.fn(),
    update: jest.fn(),
    updateMany: jest.fn(),
    deleteMany: jest.fn(),
  },
  subscription: {
    findFirst: jest.fn(),
    create: jest.fn(),
    update: jest.fn(),
  },
  user: {
    update: jest.fn(),
  },
  creditTransaction: {
    create: jest.fn(),
  },
  $queryRaw: jest.fn(),
  $transaction: jest.fn(async (fn: (tx: any) => Promise<any>) =>
    fn(mockPrisma)
  ),
};

jest.mock('../../../utils/prisma-factory', () => ({
  getPrisma: jest.fn(() => mockPrisma),
}));

jest.mock('../../../utils/logger', () => ({
  logger: {
    info: jest.fn(),
    warn: jest.fn(),
    error: jest.fn(),
    debug: jest.fn(),
  },
}));

jest.mock('../../../utils/service-factory', () => ({
  getService: jest.fn(() => ({
    routeToUser: jest.fn().mockResolvedValue(undefined),
  })),
}));

jest.mock('../../billing', () => ({
  getBillingProvider: jest.fn(),
  getBillingProviderByName: jest.fn(),
}));

import express from 'express';
import request from 'supertest';
import Stripe from 'stripe';
import {
  PolarWebhookPayloadError,
  PolarWebhookVerificationError,
} from '../polar-webhook-verifier.util';
import polarWebhookRoutes, {
  extractPolarOrderPeriod,
  parseOptionalDate,
} from '../polar-webhook.routes';
import {
  handleCheckoutComplete,
  handlePolarSubscriptionActive,
  handlePolarSubscriptionRenewed,
  handlePolarSubscriptionUpdated,
  isPaidSubscriptionActive,
} from '../../subscription/subscription.service';

function createApp() {
  const app = express();
  app.use(
    express.json({
      verify: (req: any, _res, buf) => {
        req.rawBody = buf;
      },
    })
  );
  app.use('/api/polar', polarWebhookRoutes);
  return app;
}

describe('Polar Webhook Idempotency & Subscription Lifecycle', () => {
  const savedSecret = process.env.POLAR_WEBHOOK_SECRET;

  beforeEach(() => {
    jest.clearAllMocks();
    mockPrisma.subscription.findFirst.mockReset();
    mockPrisma.subscription.create.mockReset();
    mockPrisma.subscription.update.mockReset();
    mockPrisma.creditTransaction.create.mockReset();
    process.env.POLAR_WEBHOOK_SECRET = 'whsec_test_polar_secret';
    mockPrisma.processedWebhookEvent.findUnique.mockReset();
    mockPrisma.processedWebhookEvent.createMany.mockReset();
    mockPrisma.processedWebhookEvent.update.mockReset();
    mockPrisma.processedWebhookEvent.updateMany.mockReset();
    mockPrisma.processedWebhookEvent.deleteMany.mockReset();
    mockPrisma.processedWebhookEvent.findUnique.mockResolvedValue(null);
    mockPrisma.processedWebhookEvent.createMany.mockResolvedValue({ count: 1 });
    mockPrisma.processedWebhookEvent.update.mockResolvedValue({});
    mockPrisma.processedWebhookEvent.updateMany.mockResolvedValue({ count: 1 });
    mockPrisma.processedWebhookEvent.deleteMany.mockResolvedValue({ count: 1 });
    mockPrisma.$transaction.mockImplementation(
      async (fn: (tx: any) => Promise<any>) => fn(mockPrisma)
    );
  });

  afterAll(() => {
    process.env.POLAR_WEBHOOK_SECRET = savedSecret;
  });

  it('returns 400 when webhook-id header is missing', async () => {
    const res = await request(createApp())
      .post('/api/polar/webhook')
      .send({ type: 'subscription.updated', data: { id: 'sub_1' } });

    expect(res.status).toBe(400);
    expect(mockVerifyPolarWebhookEvent).not.toHaveBeenCalled();
  });

  it('returns 403 when verifyPolarWebhookEvent throws PolarWebhookVerificationError', async () => {
    mockVerifyPolarWebhookEvent.mockImplementationOnce(() => {
      throw new PolarWebhookVerificationError('Invalid signature');
    });

    const res = await request(createApp())
      .post('/api/polar/webhook')
      .set('webhook-id', 'wh_bad_sig_1')
      .set('webhook-timestamp', '123')
      .set('webhook-signature', 'v1,bad')
      .send({ type: 'order.paid', data: { id: 'order_1' } });

    expect(res.status).toBe(403);
    expect(res.body).toEqual({ error: 'Invalid webhook signature' });
    expect(mockPrisma.processedWebhookEvent.findUnique).not.toHaveBeenCalled();
  });

  it('returns 400 when verifyPolarWebhookEvent throws PolarWebhookPayloadError', async () => {
    mockVerifyPolarWebhookEvent.mockImplementationOnce(() => {
      throw new PolarWebhookPayloadError('Webhook payload missing data object');
    });

    const res = await request(createApp())
      .post('/api/polar/webhook')
      .set('webhook-id', 'wh_bad_payload_1')
      .set('webhook-timestamp', '123')
      .set('webhook-signature', 'v1,good')
      .send({ invalid: true });

    expect(res.status).toBe(400);
    expect(res.body).toEqual({ error: 'Invalid webhook payload' });
    expect(mockPrisma.processedWebhookEvent.findUnique).not.toHaveBeenCalled();
  });

  it('returns 200 duplicate:true and skips handler on duplicate webhook-id', async () => {
    mockVerifyPolarWebhookEvent.mockReturnValue({
      event: {
        type: 'order.paid',
        data: {
          id: 'order_1',
          metadata: {
            type: 'credit_pack_purchase',
            userId: 'user-1',
            packId: 'starter_pack',
          },
        },
      },
      scheme: 'standard',
    });
    mockPrisma.processedWebhookEvent.createMany.mockResolvedValueOnce({
      count: 0,
    });
    mockPrisma.processedWebhookEvent.findUnique.mockResolvedValueOnce({
      id: 'ev-1',
      status: 'completed',
      lockedAt: new Date(),
    });

    const res = await request(createApp())
      .post('/api/polar/webhook')
      .set('webhook-id', 'wh_dup_1')
      .set('webhook-timestamp', '123')
      .set('webhook-signature', 'sig')
      .send({ ok: true });

    expect(res.status).toBe(200);
    expect(res.body).toEqual({ received: true, duplicate: true });
    expect(mockPrisma.$queryRaw).not.toHaveBeenCalled();
    expect(mockPrisma.subscription.update).not.toHaveBeenCalled();
    expect(mockPrisma.processedWebhookEvent.updateMany).not.toHaveBeenCalled();
  });

  it('returns 503 with Retry-After: 5 and skips handler when webhook is already processing (inProgress)', async () => {
    mockVerifyPolarWebhookEvent.mockReturnValue({
      event: {
        type: 'order.paid',
        data: {
          id: 'order_inflight',
          metadata: {
            type: 'credit_pack_purchase',
            userId: 'user-1',
            packId: 'starter_pack',
          },
        },
      },
      scheme: 'standard',
    });
    mockPrisma.processedWebhookEvent.createMany.mockResolvedValueOnce({
      count: 0,
    });
    mockPrisma.processedWebhookEvent.findUnique.mockResolvedValueOnce({
      id: 'ev-inflight',
      status: 'processing',
      lockedAt: new Date(),
    });

    const res = await request(createApp())
      .post('/api/polar/webhook')
      .set('webhook-id', 'wh_inflight_1')
      .set('webhook-timestamp', '123')
      .set('webhook-signature', 'sig')
      .send({ ok: true });

    expect(res.status).toBe(503);
    expect(res.headers['retry-after']).toBe('5');
    expect(res.body).toEqual({
      received: false,
      retryable: true,
      error: 'Webhook event is currently being processed',
    });
    expect(mockPrisma.$queryRaw).not.toHaveBeenCalled();
    expect(mockPrisma.subscription.update).not.toHaveBeenCalled();
    expect(mockPrisma.processedWebhookEvent.updateMany).not.toHaveBeenCalled();
  });

  it('does not record ProcessedWebhookEvent when handler fails so Polar can retry', async () => {
    mockVerifyPolarWebhookEvent.mockReturnValue({
      event: {
        type: 'order.paid',
        data: {
          id: 'order_fail',
          metadata: {
            type: 'credit_pack_purchase',
            userId: 'user-1',
            packId: 'starter_pack',
          },
        },
      },
      scheme: 'standard',
    });
    mockPrisma.$queryRaw.mockRejectedValueOnce(
      new Error('transient DB outage')
    );

    const res = await request(createApp())
      .post('/api/polar/webhook')
      .set('webhook-id', 'wh_retry_1')
      .set('webhook-timestamp', '123')
      .set('webhook-signature', 'sig')
      .send({ ok: true });

    expect(res.status).toBe(500);
    expect(mockPrisma.processedWebhookEvent.deleteMany).toHaveBeenCalledWith({
      where: {
        provider: 'polar',
        webhookId: 'wh_retry_1',
        status: 'processing',
        lockToken: expect.any(String),
      },
    });
    expect(mockPrisma.processedWebhookEvent.updateMany).not.toHaveBeenCalled();
  });

  it('credits addonCreditsBalance (not creditsBalance) on order.paid credit pack and records event after handler', async () => {
    mockVerifyPolarWebhookEvent.mockReturnValue({
      event: {
        type: 'order.paid',
        data: {
          id: 'order_pack_1',
          metadata: {
            type: 'credit_pack_purchase',
            userId: 'user-1',
            packId: 'starter_pack',
          },
        },
      },
      scheme: 'standard',
    });
    mockPrisma.$queryRaw.mockResolvedValueOnce([
      {
        id: 'sub-1',
        creditsBalance: 100,
        addonCreditsBalance: 0,
        creditsUsed: 0,
        addonCreditsUsed: 0,
      },
    ]);
    mockPrisma.creditTransaction.create.mockResolvedValueOnce({ id: 'tx-1' });
    mockPrisma.subscription.update.mockResolvedValueOnce({});

    const res = await request(createApp())
      .post('/api/polar/webhook')
      .set('webhook-id', 'wh_pack_1')
      .set('webhook-timestamp', '123')
      .set('webhook-signature', 'sig')
      .send({ ok: true });

    expect(res.status).toBe(200);
    expect(res.body).toEqual({ received: true });
    expect(mockPrisma.processedWebhookEvent.findUnique).not.toHaveBeenCalled();
    expect(mockPrisma.subscription.update).toHaveBeenCalledWith({
      where: { id: 'sub-1' },
      data: { addonCreditsBalance: { increment: 300 } },
    });
    expect(mockPrisma.processedWebhookEvent.createMany).toHaveBeenCalledWith({
      data: [
        {
          provider: 'polar',
          webhookId: 'wh_pack_1',
          eventType: 'order.paid',
          status: 'processing',
          lockedAt: expect.any(Date),
          lockToken: expect.any(String),
        },
      ],
      skipDuplicates: true,
    });
    expect(mockPrisma.processedWebhookEvent.updateMany).toHaveBeenCalledWith({
      where: {
        provider: 'polar',
        webhookId: 'wh_pack_1',
        status: 'processing',
        lockToken: expect.any(String),
      },
      data: {
        status: 'completed',
        processedAt: expect.any(Date),
        lockToken: null,
      },
    });
    expect(
      mockPrisma.processedWebhookEvent.createMany.mock.invocationCallOrder[0]
    ).toBeLessThan(mockPrisma.subscription.update.mock.invocationCallOrder[0]);
    expect(
      mockPrisma.subscription.update.mock.invocationCallOrder[0]
    ).toBeLessThan(
      mockPrisma.processedWebhookEvent.updateMany.mock.invocationCallOrder[0]
    );
  });

  it('does NOT reset credits on subscription.updated cancel toggle', async () => {
    const futureEnd = new Date(Date.now() + 20 * 24 * 60 * 60 * 1000);
    mockPrisma.subscription.findFirst.mockResolvedValueOnce({
      id: 'sub-1',
      userId: 'user-1',
      planType: 'pro',
      status: 'active',
      cancelAtPeriodEnd: false,
      creditsBalance: 42,
      addonCreditsBalance: 300,
      periodEnd: futureEnd,
    });
    mockPrisma.subscription.update.mockResolvedValueOnce({});

    await handlePolarSubscriptionUpdated({
      subscriptionId: 'polar_sub_1',
      status: 'active',
      cancelAtPeriodEnd: true,
      currentPeriodEnd: futureEnd,
    });

    expect(mockPrisma.subscription.update).toHaveBeenCalledWith({
      where: { id: 'sub-1' },
      data: {
        status: 'cancelling',
        cancelAtPeriodEnd: true,
        periodEnd: futureEnd,
      },
    });
    expect(mockPrisma.creditTransaction.create).not.toHaveBeenCalled();
  });

  describe('parseOptionalDate & extractPolarOrderPeriod', () => {
    it('parses Date objects and ISO strings and rejects missing/invalid values', () => {
      const sourceDate = new Date('2026-03-01T12:00:00.000Z');
      const parsedFromDate = parseOptionalDate(sourceDate);
      expect(parsedFromDate).toEqual(sourceDate);
      expect(parsedFromDate).not.toBe(sourceDate);

      expect(parseOptionalDate('2026-04-01T00:00:00.000Z')).toEqual(
        new Date('2026-04-01T00:00:00.000Z')
      );
      expect(parseOptionalDate(undefined)).toBeUndefined();
      expect(parseOptionalDate(null)).toBeUndefined();
      expect(parseOptionalDate('')).toBeUndefined();
      expect(parseOptionalDate('not-a-date')).toBeUndefined();
    });

    it('prefers nested order.subscription dates (Date or ISO string) over top-level fields', () => {
      const nestedStartDate = new Date('2026-05-01T00:00:00.000Z');
      const nestedEndDate = new Date('2026-06-01T00:00:00.000Z');

      expect(
        extractPolarOrderPeriod({
          id: 'order_dates',
          currentPeriodStart: new Date('2026-01-01T00:00:00.000Z'),
          currentPeriodEnd: new Date('2026-02-01T00:00:00.000Z'),
          subscription: {
            currentPeriodStart: nestedStartDate,
            currentPeriodEnd: nestedEndDate,
          },
        })
      ).toEqual({
        periodStart: nestedStartDate,
        periodEnd: nestedEndDate,
      });

      expect(
        extractPolarOrderPeriod({
          id: 'order_iso',
          current_period_start: '2026-01-01T00:00:00.000Z',
          current_period_end: '2026-02-01T00:00:00.000Z',
          subscription: {
            current_period_start: '2026-07-01T00:00:00.000Z',
            current_period_end: '2026-08-01T00:00:00.000Z',
          },
        })
      ).toEqual({
        periodStart: new Date('2026-07-01T00:00:00.000Z'),
        periodEnd: new Date('2026-08-01T00:00:00.000Z'),
      });
    });

    it('falls back to top-level order dates when nested order.subscription is absent', () => {
      expect(
        extractPolarOrderPeriod({
          id: 'order_top',
          current_period_start: '2026-09-01T00:00:00.000Z',
          currentPeriodEnd: '2026-10-01T00:00:00.000Z',
        })
      ).toEqual({
        periodStart: new Date('2026-09-01T00:00:00.000Z'),
        periodEnd: new Date('2026-10-01T00:00:00.000Z'),
      });
    });
  });

  it('syncs period dates on subscription.updated advancing currentPeriodEnd without resetting credits', async () => {
    const oldEnd = new Date('2026-02-01T00:00:00.000Z');
    const advancedStart = new Date('2026-02-01T00:00:00.000Z');
    const advancedEnd = new Date('2026-03-01T00:00:00.000Z');

    mockPrisma.subscription.findFirst.mockResolvedValueOnce({
      id: 'sub-1',
      userId: 'user-1',
      planType: 'starter',
      status: 'active',
      cancelAtPeriodEnd: false,
      creditsBalance: 15,
      addonCreditsBalance: 200,
      periodEnd: oldEnd,
    });
    mockPrisma.subscription.update.mockResolvedValueOnce({});

    mockVerifyPolarWebhookEvent.mockReturnValueOnce({
      event: {
        type: 'subscription.updated',
        data: {
          id: 'polar_sub_1',
          status: 'active',
          cancel_at_period_end: false,
          current_period_start: advancedStart,
          current_period_end: advancedEnd,
        },
      },
      scheme: 'standard',
    });

    const res = await request(createApp())
      .post('/api/polar/webhook')
      .set('webhook-id', 'wh_sub_updated_advance')
      .set('webhook-timestamp', '123')
      .set('webhook-signature', 'sig')
      .send({ ok: true });

    expect(res.status).toBe(200);
    expect(mockPrisma.subscription.update).toHaveBeenCalledWith({
      where: { id: 'sub-1' },
      data: {
        status: 'active',
        cancelAtPeriodEnd: false,
        periodStart: advancedStart,
        periodEnd: advancedEnd,
      },
    });
    const updateData = mockPrisma.subscription.update.mock.calls[0][0].data;
    expect(updateData).not.toHaveProperty('creditsBalance');
    expect(updateData).not.toHaveProperty('creditsUsed');
    expect(mockPrisma.creditTransaction.create).not.toHaveBeenCalled();
  });

  it.each([
    {
      label: 'Date objects',
      start: new Date('2026-03-01T00:00:00.000Z'),
      end: new Date('2026-04-01T00:00:00.000Z'),
      expectedStart: new Date('2026-03-01T00:00:00.000Z'),
      expectedEnd: new Date('2026-04-01T00:00:00.000Z'),
    },
    {
      label: 'ISO strings',
      start: '2026-03-01T00:00:00.000Z',
      end: '2026-04-01T00:00:00.000Z',
      expectedStart: new Date('2026-03-01T00:00:00.000Z'),
      expectedEnd: new Date('2026-04-01T00:00:00.000Z'),
    },
  ])(
    'resets credits exactly once when subscription.updated arrives before order.paid subscription_cycle ($label)',
    async ({ label, start, end, expectedStart, expectedEnd }) => {
      const dbSub = {
        id: 'sub-seq-1',
        userId: 'user-1',
        planType: 'starter',
        billingCycle: 'monthly',
        status: 'active',
        cancelAtPeriodEnd: false,
        creditsBalance: 10,
        addonCreditsBalance: 300,
        periodStart: new Date('2026-02-01T00:00:00.000Z'),
        periodEnd: new Date('2026-03-01T00:00:00.000Z'),
      };

      mockPrisma.subscription.findFirst.mockImplementation(async () => ({
        ...dbSub,
      }));
      mockPrisma.subscription.update.mockImplementation(async (args: any) => {
        Object.assign(dbSub, args.data);
        return { ...dbSub };
      });
      mockPrisma.creditTransaction.create.mockResolvedValueOnce({ id: 'tx-1' });

      const app = createApp();

      // Step 1: subscription.updated advances periodEnd BEFORE payment settles
      mockVerifyPolarWebhookEvent.mockReturnValueOnce({
        event: {
          type: 'subscription.updated',
          data: {
            id: 'polar_sub_seq',
            status: 'active',
            cancelAtPeriodEnd: false,
            currentPeriodStart: start,
            currentPeriodEnd: end,
          },
        },
        scheme: 'standard',
      });
      const res1 = await request(app)
        .post('/api/polar/webhook')
        .set('webhook-id', `wh_seq_upd_${label.replace(/\s+/g, '_')}`)
        .set('webhook-timestamp', '123')
        .set('webhook-signature', 'sig')
        .send({ ok: true });

      expect(res1.status).toBe(200);
      expect(dbSub.periodEnd).toEqual(expectedEnd);
      expect(dbSub.creditsBalance).toBe(10);
      expect(mockPrisma.creditTransaction.create).not.toHaveBeenCalled();

      // Step 2: order.paid arrives with nested order.subscription dates
      mockVerifyPolarWebhookEvent.mockReturnValueOnce({
        event: {
          type: 'order.paid',
          data: {
            id: `order_seq_${label.replace(/\s+/g, '_')}`,
            billing_reason: 'subscription_cycle',
            subscription_id: 'polar_sub_seq',
            subscription: {
              currentPeriodStart: start,
              currentPeriodEnd: end,
            },
          },
        },
        scheme: 'standard',
      });
      const res2 = await request(app)
        .post('/api/polar/webhook')
        .set('webhook-id', `wh_seq_ord_${label.replace(/\s+/g, '_')}`)
        .set('webhook-timestamp', '124')
        .set('webhook-signature', 'sig')
        .send({ ok: true });

      expect(res2.status).toBe(200);
      expect(mockPrisma.creditTransaction.create).toHaveBeenCalledTimes(1);
      expect(dbSub.creditsBalance).toBe(750);
      expect(dbSub.addonCreditsBalance).toBe(300);
      expect(dbSub.periodStart).toEqual(expectedStart);
      expect(dbSub.periodEnd).toEqual(expectedEnd);
    }
  );

  it('handles raw snake_case order.paid subscription_cycle with nested ISO dates end-to-end under scheme standard', async () => {
    const startIso = '2026-08-01T00:00:00.000Z';
    const endIso = '2026-09-01T00:00:00.000Z';

    mockPrisma.subscription.findFirst.mockResolvedValueOnce({
      id: 'sub-snake-1',
      userId: 'user-1',
      planType: 'starter',
      billingCycle: 'monthly',
      creditsBalance: 25,
      addonCreditsBalance: 150,
      periodEnd: new Date('2026-08-01T00:00:00.000Z'),
    });
    mockPrisma.creditTransaction.create.mockResolvedValueOnce({
      id: 'tx-snake-1',
    });
    mockPrisma.subscription.update.mockResolvedValueOnce({});

    mockVerifyPolarWebhookEvent.mockReturnValueOnce({
      event: {
        type: 'order.paid',
        data: {
          id: 'order_snake_cycle_1',
          billing_reason: 'subscription_cycle',
          subscription_id: 'polar_sub_snake_1',
          subscription: {
            current_period_start: startIso,
            current_period_end: endIso,
          },
        },
      },
      scheme: 'standard',
    });

    const res = await request(createApp())
      .post('/api/polar/webhook')
      .set('webhook-id', 'wh_snake_cycle_1')
      .set('webhook-timestamp', '125')
      .set('webhook-signature', 'v1,sig')
      .send({ ok: true });

    expect(res.status).toBe(200);
    expect(res.body).toEqual({ received: true });
    expect(mockPrisma.creditTransaction.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          type: 'renewal',
          polarOrderId: 'order_snake_cycle_1',
          balanceAfter: 750 + 150,
        }),
      })
    );
    expect(mockPrisma.subscription.update).toHaveBeenCalledWith({
      where: { id: 'sub-snake-1' },
      data: expect.objectContaining({
        creditsBalance: 750,
        periodStart: new Date(startIso),
        periodEnd: new Date(endIso),
      }),
    });
    expect(mockPrisma.processedWebhookEvent.createMany).toHaveBeenCalledWith({
      data: [
        {
          provider: 'polar',
          webhookId: 'wh_snake_cycle_1',
          eventType: 'order.paid',
          status: 'processing',
          lockedAt: expect.any(Date),
          lockToken: expect.any(String),
        },
      ],
      skipDuplicates: true,
    });
    expect(mockPrisma.processedWebhookEvent.updateMany).toHaveBeenCalledWith({
      where: {
        provider: 'polar',
        webhookId: 'wh_snake_cycle_1',
        status: 'processing',
        lockToken: expect.any(String),
      },
      data: {
        status: 'completed',
        processedAt: expect.any(Date),
        lockToken: null,
      },
    });
  });

  it('returns false and skips $transaction when handlePolarSubscriptionRenewed is called without orderId', async () => {
    expect(await handlePolarSubscriptionRenewed('polar_sub_1')).toBe(false);
    expect(
      await handlePolarSubscriptionRenewed('polar_sub_1', { orderId: '   ' })
    ).toBe(false);
    expect(mockPrisma.$transaction).not.toHaveBeenCalled();
    expect(mockPrisma.creditTransaction.create).not.toHaveBeenCalled();
    expect(mockPrisma.subscription.update).not.toHaveBeenCalled();
  });

  it('idempotently ignores duplicate order.paid renewal with same polarOrderId (P2002)', async () => {
    mockPrisma.subscription.findFirst.mockResolvedValueOnce({
      id: 'sub-1',
      userId: 'user-1',
      planType: 'starter',
      billingCycle: 'monthly',
      creditsBalance: 750,
      addonCreditsBalance: 300,
      periodEnd: new Date('2026-04-01T00:00:00.000Z'),
    });
    mockPrisma.creditTransaction.create.mockRejectedValueOnce({
      code: 'P2002',
    });

    const renewed = await handlePolarSubscriptionRenewed('polar_sub_1', {
      orderId: 'order_dup_cycle_1',
      periodStart: new Date('2026-03-01T00:00:00.000Z'),
      periodEnd: new Date('2026-04-01T00:00:00.000Z'),
    });

    expect(renewed).toBe(false);
    expect(mockPrisma.subscription.update).not.toHaveBeenCalled();
  });

  it('does NOT overwrite an active paid stripe subscription on handlePolarSubscriptionActive', async () => {
    mockPrisma.user.update.mockResolvedValueOnce({});
    // First lookup by polarSubscriptionId returns null; fallback filtered lookup returns null
    mockPrisma.subscription.findFirst
      .mockResolvedValueOnce(null)
      .mockResolvedValueOnce(null);
    mockPrisma.subscription.create.mockResolvedValueOnce({});

    await handlePolarSubscriptionActive({
      subscriptionId: 'polar_sub_new',
      customerId: 'cus_polar_new',
      userId: 'user-1',
      planId: 'pro',
      billingCycle: 'monthly',
    });

    expect(mockPrisma.subscription.findFirst).toHaveBeenNthCalledWith(1, {
      where: { polarSubscriptionId: 'polar_sub_new' },
    });
    expect(mockPrisma.subscription.findFirst).toHaveBeenNthCalledWith(2, {
      where: {
        userId: 'user-1',
        OR: [
          { billingProvider: { in: ['polar', 'none', 'demo'] } },
          { planType: 'free' },
        ],
      },
      orderBy: { createdAt: 'desc' },
    });
    expect(mockPrisma.subscription.update).not.toHaveBeenCalled();
    expect(mockPrisma.subscription.create).toHaveBeenCalledWith({
      data: expect.objectContaining({
        userId: 'user-1',
        planType: 'pro',
        billingProvider: 'polar',
        polarSubscriptionId: 'polar_sub_new',
        status: 'active',
        creditsBalance: 3000,
      }),
    });
  });

  it('does NOT overwrite an active paid polar subscription on Stripe handleCheckoutComplete', async () => {
    mockPrisma.subscription.findFirst
      .mockResolvedValueOnce(null)
      .mockResolvedValueOnce(null);
    mockPrisma.subscription.create.mockResolvedValueOnce({});
    mockPrisma.user.update.mockResolvedValueOnce({});

    const stripeSession = {
      id: 'cs_test_1',
      subscription: 'sub_stripe_new',
      metadata: {
        userId: 'user-1',
        planId: 'starter',
        billingCycle: 'monthly',
      },
    } as unknown as Stripe.Checkout.Session;

    await handleCheckoutComplete(stripeSession);

    expect(mockPrisma.subscription.findFirst).toHaveBeenNthCalledWith(1, {
      where: { stripeSubscriptionId: 'sub_stripe_new' },
    });
    expect(mockPrisma.subscription.findFirst).toHaveBeenNthCalledWith(2, {
      where: {
        userId: 'user-1',
        OR: [
          { billingProvider: { in: ['stripe', 'none', 'demo'] } },
          { planType: 'free' },
        ],
      },
      orderBy: { createdAt: 'desc' },
    });
    expect(mockPrisma.subscription.update).not.toHaveBeenCalled();
    expect(mockPrisma.subscription.create).toHaveBeenCalledWith({
      data: expect.objectContaining({
        userId: 'user-1',
        planType: 'starter',
        billingProvider: 'stripe',
        stripeSubscriptionId: 'sub_stripe_new',
        status: 'active',
        creditsBalance: 750,
      }),
    });
  });

  it('renews monthly credits idempotently without wiping addonCreditsBalance on order.paid subscription_cycle', async () => {
    const oldEnd = new Date('2026-01-01T00:00:00.000Z');
    const newStart = new Date('2026-01-01T00:00:00.000Z');
    const newEnd = new Date('2026-02-01T00:00:00.000Z');

    mockPrisma.subscription.findFirst.mockResolvedValueOnce({
      id: 'sub-1',
      userId: 'user-1',
      planType: 'starter',
      billingCycle: 'monthly',
      creditsBalance: 10,
      addonCreditsBalance: 600,
      periodEnd: oldEnd,
    });
    mockPrisma.creditTransaction.create.mockResolvedValueOnce({ id: 'tx-r1' });
    mockPrisma.subscription.update.mockResolvedValueOnce({});

    const renewed = await handlePolarSubscriptionRenewed('polar_sub_1', {
      orderId: 'order_cycle_1',
      periodStart: newStart,
      periodEnd: newEnd,
    });

    expect(renewed).toBe(true);
    expect(mockPrisma.creditTransaction.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          type: 'renewal',
          polarOrderId: 'order_cycle_1',
          balanceAfter: 750 + 600,
        }),
      })
    );
    const updateData = mockPrisma.subscription.update.mock.calls[0][0].data;
    expect(updateData.creditsBalance).toBe(750);
    expect(updateData).not.toHaveProperty('addonCreditsBalance');
  });

  it('updates existing user subscription in place on plan upgrade and omits empty polarSubscriptionId', async () => {
    mockPrisma.subscription.findFirst.mockResolvedValueOnce({
      id: 'sub-existing',
      userId: 'user-1',
      planType: 'starter',
      addonCreditsBalance: 600,
    });
    mockPrisma.user.update.mockResolvedValueOnce({});
    mockPrisma.subscription.update.mockResolvedValueOnce({});

    await handlePolarSubscriptionActive({
      subscriptionId: '',
      customerId: 'cus_polar_1',
      userId: 'user-1',
      planId: 'pro',
      billingCycle: 'annual',
    });

    expect(mockPrisma.subscription.create).not.toHaveBeenCalled();
    const updateArgs = mockPrisma.subscription.update.mock.calls[0][0];
    expect(updateArgs.where).toEqual({ id: 'sub-existing' });
    expect(updateArgs.data).toMatchObject({
      planType: 'pro',
      billingCycle: 'annual',
      status: 'active',
      cancelAtPeriodEnd: false,
      creditsBalance: 3000,
      billingProvider: 'polar',
    });
    expect(updateArgs.data).not.toHaveProperty('polarSubscriptionId');
    expect(updateArgs.data).not.toHaveProperty('addonCreditsBalance');
  });

  it('immediately revokes subscription on subscription.revoked so paid/unwatermarked access is denied before periodEnd', async () => {
    const futurePeriodEnd = new Date(Date.now() + 30 * 86_400_000);
    mockVerifyPolarWebhookEvent.mockReturnValueOnce({
      event: {
        type: 'subscription.revoked',
        data: { id: 'polar_sub_revoked_1' },
      },
      scheme: 'standard',
    });
    mockPrisma.processedWebhookEvent.createMany.mockResolvedValueOnce({
      count: 1,
    });
    mockPrisma.processedWebhookEvent.updateMany.mockResolvedValueOnce({
      count: 1,
    });
    mockPrisma.subscription.findFirst.mockResolvedValueOnce({
      id: 'sub-revoked-1',
      userId: 'user-revoked',
      planType: 'pro',
      status: 'active',
      cancelAtPeriodEnd: false,
      periodEnd: futurePeriodEnd,
    });
    mockPrisma.subscription.update.mockResolvedValueOnce({
      id: 'sub-revoked-1',
      status: 'revoked',
    });

    const app = createApp();
    const res = await request(app)
      .post('/api/polar/webhook')
      .set('webhook-id', 'wh_revoked_1')
      .set('webhook-timestamp', '123')
      .set('webhook-signature', 'sig')
      .send({
        type: 'subscription.revoked',
        data: { id: 'polar_sub_revoked_1' },
      });

    expect(res.status).toBe(200);
    expect(mockPrisma.subscription.update).toHaveBeenCalledWith({
      where: { id: 'sub-revoked-1' },
      data: expect.objectContaining({
        status: 'revoked',
        cancelAtPeriodEnd: true,
      }),
    });
    expect(
      isPaidSubscriptionActive({
        planType: 'pro',
        status: 'revoked',
        periodEnd: futurePeriodEnd,
      })
    ).toBe(false);
  });
});
