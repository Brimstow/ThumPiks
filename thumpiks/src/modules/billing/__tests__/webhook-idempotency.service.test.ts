import {
  executeIdempotentWebhook,
  WebhookIdempotencyPrisma,
} from '../webhook-idempotency.service';

interface MockIdempotencyDb {
  prisma: WebhookIdempotencyPrisma;
  findUnique: jest.Mock;
  createMany: jest.Mock;
}

function createMockDb(): MockIdempotencyDb {
  const findUnique = jest.fn();
  const createMany = jest.fn();

  return {
    prisma: {
      processedWebhookEvent: {
        findUnique,
        createMany,
      },
    },
    findUnique,
    createMany,
  };
}

describe('webhook-idempotency.service', () => {
  it('returns { duplicate: true } and skips handler and createMany when event already exists', async () => {
    const db = createMockDb();
    db.findUnique.mockResolvedValueOnce({ id: 'ev-existing' });
    const handler = jest.fn();

    const result = await executeIdempotentWebhook({
      provider: 'polar',
      webhookId: 'wh_dup_1',
      eventType: 'order.paid',
      handler,
      prisma: db.prisma,
    });

    expect(result).toEqual({ duplicate: true });
    expect(db.findUnique).toHaveBeenCalledWith({
      where: {
        provider_webhookId: {
          provider: 'polar',
          webhookId: 'wh_dup_1',
        },
      },
      select: { id: true },
    });
    expect(handler).not.toHaveBeenCalled();
    expect(db.createMany).not.toHaveBeenCalled();
  });

  it('runs handler and records event via createMany strictly AFTER handler resolves', async () => {
    const db = createMockDb();
    db.findUnique.mockResolvedValueOnce(null);

    const callOrder: string[] = [];
    const handler = jest.fn(async () => {
      callOrder.push('handler');
      return 'ok';
    });
    db.createMany.mockImplementationOnce(async () => {
      callOrder.push('createMany');
      return { count: 1 };
    });

    const result = await executeIdempotentWebhook({
      provider: 'stripe',
      webhookId: 'evt_123',
      eventType: 'checkout.session.completed',
      handler,
      prisma: db.prisma,
    });

    expect(result).toEqual({ duplicate: false });
    expect(callOrder).toEqual(['handler', 'createMany']);
    expect(db.createMany).toHaveBeenCalledWith({
      data: [
        {
          provider: 'stripe',
          webhookId: 'evt_123',
          eventType: 'checkout.session.completed',
        },
      ],
      skipDuplicates: true,
    });
  });

  it('propagates handler errors and does NOT call createMany so retries are preserved', async () => {
    const db = createMockDb();
    db.findUnique.mockResolvedValueOnce(null);
    const handlerError = new Error('transient DB failure');
    const handler = jest.fn(async () => {
      throw handlerError;
    });

    await expect(
      executeIdempotentWebhook({
        provider: 'polar',
        webhookId: 'wh_fail_1',
        eventType: 'order.paid',
        handler,
        prisma: db.prisma,
      })
    ).rejects.toThrow(handlerError);

    expect(handler).toHaveBeenCalledTimes(1);
    expect(db.createMany).not.toHaveBeenCalled();
  });
});
