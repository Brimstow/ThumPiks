import {
  executeIdempotentWebhook,
  WebhookIdempotencyPrisma,
} from '../webhook-idempotency.service';

interface MockIdempotencyDb {
  prisma: WebhookIdempotencyPrisma;
  findUnique: jest.Mock;
  createMany: jest.Mock;
  update: jest.Mock;
  updateMany: jest.Mock;
  deleteMany: jest.Mock;
}

function createMockDb(): MockIdempotencyDb {
  const findUnique = jest.fn();
  const createMany = jest.fn();
  const update = jest.fn();
  const updateMany = jest.fn();
  const deleteMany = jest.fn();

  return {
    prisma: {
      processedWebhookEvent: {
        findUnique,
        createMany,
        update,
        updateMany,
        deleteMany,
      },
    },
    findUnique,
    createMany,
    update,
    updateMany,
    deleteMany,
  };
}

describe('webhook-idempotency.service', () => {
  it('winner claims via createMany, executes handler, marks completed, and returns processed', async () => {
    const db = createMockDb();
    const callOrder: string[] = [];

    db.createMany.mockImplementationOnce(async () => {
      callOrder.push('createMany');
      return { count: 1 };
    });
    const handler = jest.fn(async () => {
      callOrder.push('handler');
      return 'ok';
    });
    db.update.mockImplementationOnce(async () => {
      callOrder.push('update');
      return {};
    });

    const result = await executeIdempotentWebhook({
      provider: 'stripe',
      webhookId: 'evt_123',
      eventType: 'checkout.session.completed',
      handler,
      prisma: db.prisma,
    });

    expect(result).toEqual({
      duplicate: false,
      inProgress: false,
      outcome: 'processed',
    });
    expect(callOrder).toEqual(['createMany', 'handler', 'update']);
    expect(db.findUnique).not.toHaveBeenCalled();
    expect(db.createMany).toHaveBeenCalledWith({
      data: [
        {
          provider: 'stripe',
          webhookId: 'evt_123',
          eventType: 'checkout.session.completed',
          status: 'processing',
          lockedAt: expect.any(Date),
        },
      ],
      skipDuplicates: true,
    });
    expect(db.update).toHaveBeenCalledWith({
      where: {
        provider_webhookId: {
          provider: 'stripe',
          webhookId: 'evt_123',
        },
      },
      data: {
        status: 'completed',
        processedAt: expect.any(Date),
      },
    });
    expect(db.deleteMany).not.toHaveBeenCalled();
  });

  it('returns duplicate and skips handler when existing row is completed', async () => {
    const db = createMockDb();
    db.createMany.mockResolvedValueOnce({ count: 0 });
    db.findUnique.mockResolvedValueOnce({
      id: 'ev-existing',
      status: 'completed',
      lockedAt: new Date(),
    });
    const handler = jest.fn();

    const result = await executeIdempotentWebhook({
      provider: 'polar',
      webhookId: 'wh_dup_1',
      eventType: 'order.paid',
      handler,
      prisma: db.prisma,
    });

    expect(result).toEqual({
      duplicate: true,
      inProgress: false,
      outcome: 'duplicate',
    });
    expect(db.findUnique).toHaveBeenCalledWith({
      where: {
        provider_webhookId: {
          provider: 'polar',
          webhookId: 'wh_dup_1',
        },
      },
      select: { id: true, status: true, lockedAt: true },
    });
    expect(handler).not.toHaveBeenCalled();
    expect(db.update).not.toHaveBeenCalled();
    expect(db.updateMany).not.toHaveBeenCalled();
    expect(db.deleteMany).not.toHaveBeenCalled();
  });

  it('returns in_progress and skips handler when existing processing lock is fresh', async () => {
    const db = createMockDb();
    db.createMany.mockResolvedValueOnce({ count: 0 });
    db.findUnique.mockResolvedValueOnce({
      id: 'ev-inflight',
      status: 'processing',
      lockedAt: new Date(),
    });
    const handler = jest.fn();

    const result = await executeIdempotentWebhook({
      provider: 'polar',
      webhookId: 'wh_inflight_1',
      eventType: 'order.paid',
      handler,
      prisma: db.prisma,
      leaseTtlMs: 60_000,
    });

    expect(result).toEqual({
      duplicate: false,
      inProgress: true,
      outcome: 'in_progress',
    });
    expect(handler).not.toHaveBeenCalled();
    expect(db.updateMany).not.toHaveBeenCalled();
    expect(db.update).not.toHaveBeenCalled();
    expect(db.deleteMany).not.toHaveBeenCalled();
  });

  it('steals stale processing lease via updateMany, executes handler, and marks completed', async () => {
    const db = createMockDb();
    const staleLockedAt = new Date(Date.now() - 120_000);
    db.createMany.mockResolvedValueOnce({ count: 0 });
    db.findUnique.mockResolvedValueOnce({
      id: 'ev-stale',
      status: 'processing',
      lockedAt: staleLockedAt,
    });
    db.updateMany.mockResolvedValueOnce({ count: 1 });
    db.update.mockResolvedValueOnce({});
    const handler = jest.fn(async () => 'recovered');

    const result = await executeIdempotentWebhook({
      provider: 'polar',
      webhookId: 'wh_stale_win',
      eventType: 'order.paid',
      handler,
      prisma: db.prisma,
      leaseTtlMs: 60_000,
    });

    expect(result).toEqual({
      duplicate: false,
      inProgress: false,
      outcome: 'processed',
    });
    expect(db.updateMany).toHaveBeenCalledWith({
      where: {
        provider: 'polar',
        webhookId: 'wh_stale_win',
        status: 'processing',
        lockedAt: { lt: expect.any(Date) },
      },
      data: { lockedAt: expect.any(Date) },
    });
    expect(handler).toHaveBeenCalledTimes(1);
    expect(db.update).toHaveBeenCalledWith({
      where: {
        provider_webhookId: {
          provider: 'polar',
          webhookId: 'wh_stale_win',
        },
      },
      data: {
        status: 'completed',
        processedAt: expect.any(Date),
      },
    });
  });

  it('returns in_progress when stale lease steal loses race (updateMany count 0)', async () => {
    const db = createMockDb();
    const staleLockedAt = new Date(Date.now() - 120_000);
    db.createMany.mockResolvedValueOnce({ count: 0 });
    db.findUnique.mockResolvedValueOnce({
      id: 'ev-stale-race',
      status: 'processing',
      lockedAt: staleLockedAt,
    });
    db.updateMany.mockResolvedValueOnce({ count: 0 });
    const handler = jest.fn();

    const result = await executeIdempotentWebhook({
      provider: 'polar',
      webhookId: 'wh_stale_lose',
      eventType: 'order.paid',
      handler,
      prisma: db.prisma,
      leaseTtlMs: 60_000,
    });

    expect(result).toEqual({
      duplicate: false,
      inProgress: true,
      outcome: 'in_progress',
    });
    expect(handler).not.toHaveBeenCalled();
    expect(db.update).not.toHaveBeenCalled();
  });

  it('deletes processing claim row and rethrows original error when handler throws', async () => {
    const db = createMockDb();
    db.createMany.mockResolvedValueOnce({ count: 1 });
    db.deleteMany.mockResolvedValueOnce({ count: 1 });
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
    expect(db.deleteMany).toHaveBeenCalledWith({
      where: {
        provider: 'polar',
        webhookId: 'wh_fail_1',
        status: 'processing',
      },
    });
    expect(db.update).not.toHaveBeenCalled();
  });
});
