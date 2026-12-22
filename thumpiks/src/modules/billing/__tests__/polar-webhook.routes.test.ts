// ── Mocks (hoisted) ─────────────────────────────────────────────────

const mockValidateEvent = jest.fn();
class MockWebhookVerificationError extends Error {}

jest.mock('@polar-sh/sdk/webhooks', () => ({
  validateEvent: (...args: unknown[]) => mockValidateEvent(...args),
  WebhookVerificationError: MockWebhookVerificationError,
}));

const mockPrisma: any = {
  processedWebhookEvent: {
    create: jest.fn(),
    delete: jest.fn(),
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
import polarWebhookRoutes from '../polar-webhook.routes';
import {
  handlePolarSubscriptionActive,
  handlePolarSubscriptionRenewed,
  handlePolarSubscriptionUpdated,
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
    process.env.POLAR_WEBHOOK_SECRET = 'whsec_test_polar_secret';
    mockPrisma.processedWebhookEvent.create.mockResolvedValue({ id: 'ev-1' });
    mockPrisma.processedWebhookEvent.delete.mockResolvedValue({});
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
    expect(mockValidateEvent).not.toHaveBeenCalled();
  });

  it('returns 200 duplicate:true and skips handler on duplicate webhook-id', async () => {
    mockValidateEvent.mockReturnValue({
      type: 'order.paid',
      data: {
        id: 'order_1',
        metadata: {
          type: 'credit_pack_purchase',
          userId: 'user-1',
          packId: 'starter_pack',
        },
      },
    });
    mockPrisma.processedWebhookEvent.create.mockRejectedValueOnce({
      code: 'P2002',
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
  });

  it('releases ProcessedWebhookEvent claim on processing failure so Polar can retry', async () => {
    mockValidateEvent.mockReturnValue({
      type: 'order.paid',
      data: {
        id: 'order_fail',
        metadata: {
          type: 'credit_pack_purchase',
          userId: 'user-1',
          packId: 'starter_pack',
        },
      },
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
    expect(mockPrisma.processedWebhookEvent.delete).toHaveBeenCalledWith({
      where: {
        provider_webhookId: {
          provider: 'polar',
          webhookId: 'wh_retry_1',
        },
      },
    });
  });

  it('credits addonCreditsBalance (not creditsBalance) on order.paid credit pack', async () => {
    mockValidateEvent.mockReturnValue({
      type: 'order.paid',
      data: {
        id: 'order_pack_1',
        metadata: {
          type: 'credit_pack_purchase',
          userId: 'user-1',
          packId: 'starter_pack',
        },
      },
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
    expect(mockPrisma.subscription.update).toHaveBeenCalledWith({
      where: { id: 'sub-1' },
      data: { addonCreditsBalance: { increment: 300 } },
    });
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
      },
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
});
