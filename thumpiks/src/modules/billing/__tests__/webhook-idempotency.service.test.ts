import {
  executeIdempotentWebhook,
  WebhookIdempotencyPrisma,
} from '../webhook-idempotency.service';

interface MockWebhookRow {
  id: string;
  provider: string;
  webhookId: string;
  eventType: string;
  status: string;
  lockedAt: Date;
  processedAt: Date | null;
  lockToken: string | null;
}

interface MockIdempotencyDb {
  prisma: WebhookIdempotencyPrisma;
  rows: Map<string, MockWebhookRow>;
  findUnique: jest.Mock;
  createMany: jest.Mock;
  update: jest.Mock;
  updateMany: jest.Mock;
  deleteMany: jest.Mock;
}

function rowKey(provider: string, webhookId: string): string {
  return `${provider}::${webhookId}`;
}

function createMockDb(initialRows: MockWebhookRow[] = []): MockIdempotencyDb {
  const rows = new Map<string, MockWebhookRow>();
  for (const row of initialRows) {
    rows.set(rowKey(row.provider, row.webhookId), { ...row });
  }
  let seq = initialRows.length;

  const findUnique = jest.fn(
    async (args: {
      where: { provider_webhookId: { provider: string; webhookId: string } };
      select: { id: true; status: true; lockedAt: true };
    }) => {
      const { provider, webhookId } = args.where.provider_webhookId;
      const row = rows.get(rowKey(provider, webhookId));
      if (!row) return null;
      return {
        id: row.id,
        status: row.status,
        lockedAt: row.lockedAt,
      };
    }
  );

  const createMany = jest.fn(
    async (args: {
      data: Array<{
        provider: string;
        webhookId: string;
        eventType: string;
        status: string;
        lockedAt: Date;
        lockToken: string;
      }>;
      skipDuplicates: boolean;
    }) => {
      let count = 0;
      for (const item of args.data) {
        const key = rowKey(item.provider, item.webhookId);
        if (rows.has(key)) {
          if (args.skipDuplicates) continue;
          throw new Error(`Duplicate webhook row: ${key}`);
        }
        seq += 1;
        rows.set(key, {
          id: `ev-${seq}`,
          provider: item.provider,
          webhookId: item.webhookId,
          eventType: item.eventType,
          status: item.status,
          lockedAt: item.lockedAt,
          processedAt: null,
          lockToken: item.lockToken,
        });
        count += 1;
      }
      return { count };
    }
  );

  const update = jest.fn();

  const updateMany = jest.fn(
    async (args: {
      where: {
        provider: string;
        webhookId: string;
        status: string;
        lockedAt?: { lt: Date };
        lockToken?: string;
      };
      data: {
        lockedAt?: Date;
        status?: string;
        processedAt?: Date;
        lockToken?: string | null;
      };
    }) => {
      const key = rowKey(args.where.provider, args.where.webhookId);
      const row = rows.get(key);
      if (!row) return { count: 0 };
      if (row.status !== args.where.status) return { count: 0 };
      if (args.where.lockedAt?.lt && !(row.lockedAt < args.where.lockedAt.lt)) {
        return { count: 0 };
      }
      if (
        args.where.lockToken !== undefined &&
        row.lockToken !== args.where.lockToken
      ) {
        return { count: 0 };
      }

      if (args.data.lockedAt !== undefined) row.lockedAt = args.data.lockedAt;
      if (args.data.status !== undefined) row.status = args.data.status;
      if (args.data.processedAt !== undefined) {
        row.processedAt = args.data.processedAt;
      }
      if (args.data.lockToken !== undefined)
        row.lockToken = args.data.lockToken;
      return { count: 1 };
    }
  );

  const deleteMany = jest.fn(
    async (args: {
      where: {
        provider: string;
        webhookId: string;
        status: string;
        lockToken: string;
      };
    }) => {
      const key = rowKey(args.where.provider, args.where.webhookId);
      const row = rows.get(key);
      if (!row) return { count: 0 };
      if (row.status !== args.where.status) return { count: 0 };
      if (row.lockToken !== args.where.lockToken) return { count: 0 };
      rows.delete(key);
      return { count: 1 };
    }
  );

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
    rows,
    findUnique,
    createMany,
    update,
    updateMany,
    deleteMany,
  };
}

describe('webhook-idempotency.service', () => {
  afterEach(() => {
    jest.useRealTimers();
    jest.clearAllMocks();
  });

  it('winner claims via createMany with lockToken, executes handler, finalizes via fenced updateMany, and returns processed', async () => {
    const db = createMockDb();
    const callOrder: string[] = [];

    db.createMany.mockImplementationOnce(async args => {
      callOrder.push('createMany');
      const item = args.data[0];
      db.rows.set(rowKey(item.provider, item.webhookId), {
        id: 'ev-1',
        provider: item.provider,
        webhookId: item.webhookId,
        eventType: item.eventType,
        status: item.status,
        lockedAt: item.lockedAt,
        processedAt: null,
        lockToken: item.lockToken,
      });
      return { count: 1 };
    });
    const handler = jest.fn(async () => {
      callOrder.push('handler');
      return 'ok';
    });
    const baseUpdateMany = db.updateMany.getMockImplementation()!;
    db.updateMany.mockImplementationOnce(async args => {
      callOrder.push('updateMany');
      return baseUpdateMany(args);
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
    expect(callOrder).toEqual(['createMany', 'handler', 'updateMany']);
    expect(db.findUnique).not.toHaveBeenCalled();
    expect(db.createMany).toHaveBeenCalledWith({
      data: [
        {
          provider: 'stripe',
          webhookId: 'evt_123',
          eventType: 'checkout.session.completed',
          status: 'processing',
          lockedAt: expect.any(Date),
          lockToken: expect.any(String),
        },
      ],
      skipDuplicates: true,
    });
    const lockToken = db.createMany.mock.calls[0][0].data[0]
      .lockToken as string;
    expect(db.updateMany).toHaveBeenCalledWith({
      where: {
        provider: 'stripe',
        webhookId: 'evt_123',
        status: 'processing',
        lockToken,
      },
      data: {
        status: 'completed',
        processedAt: expect.any(Date),
        lockToken: null,
      },
    });
    expect(db.rows.get(rowKey('stripe', 'evt_123'))).toMatchObject({
      status: 'completed',
      lockToken: null,
    });
    expect(db.update).not.toHaveBeenCalled();
    expect(db.deleteMany).not.toHaveBeenCalled();
  });

  it('returns duplicate and skips handler when existing row is completed', async () => {
    const db = createMockDb([
      {
        id: 'ev-existing',
        provider: 'polar',
        webhookId: 'wh_dup_1',
        eventType: 'order.paid',
        status: 'completed',
        lockedAt: new Date(),
        processedAt: new Date(),
        lockToken: null,
      },
    ]);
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
    const db = createMockDb([
      {
        id: 'ev-inflight',
        provider: 'polar',
        webhookId: 'wh_inflight_1',
        eventType: 'order.paid',
        status: 'processing',
        lockedAt: new Date(),
        processedAt: null,
        lockToken: 'active-token',
      },
    ]);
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

  it('steals stale processing lease via updateMany with new lockToken, executes handler, and marks completed', async () => {
    const staleLockedAt = new Date(Date.now() - 120_000);
    const db = createMockDb([
      {
        id: 'ev-stale',
        provider: 'polar',
        webhookId: 'wh_stale_win',
        eventType: 'order.paid',
        status: 'processing',
        lockedAt: staleLockedAt,
        processedAt: null,
        lockToken: 'old-token',
      },
    ]);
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
    expect(db.updateMany).toHaveBeenNthCalledWith(1, {
      where: {
        provider: 'polar',
        webhookId: 'wh_stale_win',
        status: 'processing',
        lockedAt: { lt: expect.any(Date) },
      },
      data: {
        lockedAt: expect.any(Date),
        lockToken: expect.any(String),
      },
    });
    const stolenToken = db.updateMany.mock.calls[0][0].data.lockToken as string;
    expect(stolenToken).not.toBe('old-token');
    expect(handler).toHaveBeenCalledTimes(1);
    expect(db.updateMany).toHaveBeenNthCalledWith(2, {
      where: {
        provider: 'polar',
        webhookId: 'wh_stale_win',
        status: 'processing',
        lockToken: stolenToken,
      },
      data: {
        status: 'completed',
        processedAt: expect.any(Date),
        lockToken: null,
      },
    });
    expect(db.rows.get(rowKey('polar', 'wh_stale_win'))).toMatchObject({
      status: 'completed',
      lockToken: null,
    });
  });

  it('returns in_progress when stale lease steal loses race (updateMany count 0)', async () => {
    const staleLockedAt = new Date(Date.now() - 120_000);
    const db = createMockDb([
      {
        id: 'ev-stale-race',
        provider: 'polar',
        webhookId: 'wh_stale_lose',
        eventType: 'order.paid',
        status: 'processing',
        lockedAt: staleLockedAt,
        processedAt: null,
        lockToken: 'old-token',
      },
    ]);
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

  it('deletes processing claim row with matching lockToken and rethrows original error when handler throws', async () => {
    const db = createMockDb();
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

    const lockToken = db.createMany.mock.calls[0][0].data[0]
      .lockToken as string;
    expect(handler).toHaveBeenCalledTimes(1);
    expect(db.deleteMany).toHaveBeenCalledWith({
      where: {
        provider: 'polar',
        webhookId: 'wh_fail_1',
        status: 'processing',
        lockToken,
      },
    });
    expect(db.rows.get(rowKey('polar', 'wh_fail_1'))).toBeUndefined();
    expect(db.update).not.toHaveBeenCalled();
  });

  it('old worker failure after stale-lease takeover does NOT delete the new worker active claim', async () => {
    const db = createMockDb();
    const webhookId = 'wh_takeover_fail';
    const key = rowKey('polar', webhookId);

    let rejectOldHandler!: (err: Error) => void;
    let oldHandlerStarted!: () => void;
    const oldStartedPromise = new Promise<void>(resolve => {
      oldHandlerStarted = resolve;
    });

    const oldWorkerPromise = executeIdempotentWebhook({
      provider: 'polar',
      webhookId,
      eventType: 'order.paid',
      prisma: db.prisma,
      leaseTtlMs: 60_000,
      heartbeatIntervalMs: 60_000,
      handler: () =>
        new Promise<void>((_resolve, reject) => {
          rejectOldHandler = reject;
          oldHandlerStarted();
        }),
    });

    await oldStartedPromise;
    const oldRow = db.rows.get(key)!;
    const oldToken = oldRow.lockToken!;
    expect(oldToken).toBeTruthy();

    // Simulate lease expiry so a new worker can take over
    oldRow.lockedAt = new Date(Date.now() - 120_000);

    let resolveNewHandler!: () => void;
    let newHandlerStarted!: () => void;
    const newStartedPromise = new Promise<void>(resolve => {
      newHandlerStarted = resolve;
    });

    const newWorkerPromise = executeIdempotentWebhook({
      provider: 'polar',
      webhookId,
      eventType: 'order.paid',
      prisma: db.prisma,
      leaseTtlMs: 60_000,
      heartbeatIntervalMs: 60_000,
      handler: () =>
        new Promise<void>(resolve => {
          resolveNewHandler = resolve;
          newHandlerStarted();
        }),
    });

    await newStartedPromise;
    const newToken = db.rows.get(key)!.lockToken!;
    expect(newToken).toBeTruthy();
    expect(newToken).not.toBe(oldToken);

    // Old worker fails after takeover
    const oldError = new Error('old worker timed out');
    rejectOldHandler(oldError);
    await expect(oldWorkerPromise).rejects.toThrow(oldError);

    expect(db.deleteMany).toHaveBeenCalledWith({
      where: {
        provider: 'polar',
        webhookId,
        status: 'processing',
        lockToken: oldToken,
      },
    });
    const deleteResult = await db.deleteMany.mock.results[0]?.value;
    expect(deleteResult).toEqual({ count: 0 });
    expect(db.rows.get(key)).toMatchObject({
      status: 'processing',
      lockToken: newToken,
    });

    // Finish new worker cleanly
    resolveNewHandler();
    await expect(newWorkerPromise).resolves.toEqual({
      duplicate: false,
      inProgress: false,
      outcome: 'processed',
    });
    expect(db.rows.get(key)).toMatchObject({
      status: 'completed',
      lockToken: null,
    });
  });

  it('old worker late completion after stale-lease takeover does NOT mark the new worker active claim completed', async () => {
    const db = createMockDb();
    const webhookId = 'wh_takeover_complete';
    const key = rowKey('stripe', webhookId);

    let resolveOldHandler!: () => void;
    let oldHandlerStarted!: () => void;
    const oldStartedPromise = new Promise<void>(resolve => {
      oldHandlerStarted = resolve;
    });

    const oldWorkerPromise = executeIdempotentWebhook({
      provider: 'stripe',
      webhookId,
      eventType: 'invoice.paid',
      prisma: db.prisma,
      leaseTtlMs: 60_000,
      heartbeatIntervalMs: 60_000,
      handler: () =>
        new Promise<void>(resolve => {
          resolveOldHandler = resolve;
          oldHandlerStarted();
        }),
    });

    await oldStartedPromise;
    const oldRow = db.rows.get(key)!;
    const oldToken = oldRow.lockToken!;

    // Simulate lease expiry so a new worker takes over
    oldRow.lockedAt = new Date(Date.now() - 120_000);

    let resolveNewHandler!: () => void;
    let newHandlerStarted!: () => void;
    const newStartedPromise = new Promise<void>(resolve => {
      newHandlerStarted = resolve;
    });

    const newWorkerPromise = executeIdempotentWebhook({
      provider: 'stripe',
      webhookId,
      eventType: 'invoice.paid',
      prisma: db.prisma,
      leaseTtlMs: 60_000,
      heartbeatIntervalMs: 60_000,
      handler: () =>
        new Promise<void>(resolve => {
          resolveNewHandler = resolve;
          newHandlerStarted();
        }),
    });

    await newStartedPromise;
    const newToken = db.rows.get(key)!.lockToken!;
    expect(newToken).not.toBe(oldToken);

    // Old worker finishes late
    resolveOldHandler();
    await oldWorkerPromise;

    const oldFinalizeCallIdx = db.updateMany.mock.calls.findIndex(
      ([args]) =>
        args.where.lockToken === oldToken && args.data.status === 'completed'
    );
    expect(oldFinalizeCallIdx).toBeGreaterThanOrEqual(0);
    await expect(
      db.updateMany.mock.results[oldFinalizeCallIdx]?.value
    ).resolves.toEqual({ count: 0 });
    expect(db.rows.get(key)).toMatchObject({
      status: 'processing',
      lockToken: newToken,
    });

    // Finish new worker cleanly
    resolveNewHandler();
    await expect(newWorkerPromise).resolves.toEqual({
      duplicate: false,
      inProgress: false,
      outcome: 'processed',
    });
    expect(db.rows.get(key)).toMatchObject({
      status: 'completed',
      lockToken: null,
    });
  });

  it('renews lockedAt via lease heartbeat during a slow handler and clears the interval on completion', async () => {
    jest.useFakeTimers();
    const startTime = new Date('2026-12-25T12:00:00.000Z');
    jest.setSystemTime(startTime);

    const db = createMockDb();
    const webhookId = 'wh_heartbeat';
    const key = rowKey('polar', webhookId);

    let resolveHandler!: () => void;
    let handlerStarted!: () => void;
    const startedPromise = new Promise<void>(resolve => {
      handlerStarted = resolve;
    });

    const workerPromise = executeIdempotentWebhook({
      provider: 'polar',
      webhookId,
      eventType: 'subscription.updated',
      prisma: db.prisma,
      leaseTtlMs: 300,
      heartbeatIntervalMs: 100,
      maxLeaseDurationMs: 2_000,
      handler: () =>
        new Promise<void>(resolve => {
          resolveHandler = resolve;
          handlerStarted();
        }),
    });

    await startedPromise;
    const initialLockedAt = db.rows.get(key)!.lockedAt.getTime();
    const lockToken = db.rows.get(key)!.lockToken!;
    expect(initialLockedAt).toBe(startTime.getTime());

    // Advance past two heartbeat ticks
    await jest.advanceTimersByTimeAsync(250);

    const renewedLockedAt = db.rows.get(key)!.lockedAt.getTime();
    expect(renewedLockedAt).toBeGreaterThan(initialLockedAt);
    expect(db.updateMany).toHaveBeenCalledWith({
      where: {
        provider: 'polar',
        webhookId,
        status: 'processing',
        lockToken,
      },
      data: { lockedAt: expect.any(Date) },
    });

    const updateCallsBeforeDone = db.updateMany.mock.calls.length;

    // Complete handler — interval must be cleared
    resolveHandler();
    await expect(workerPromise).resolves.toEqual({
      duplicate: false,
      inProgress: false,
      outcome: 'processed',
    });

    // Only the finalization updateMany should have run
    const updateCallsAfterDone = db.updateMany.mock.calls.length;
    expect(updateCallsAfterDone).toBe(updateCallsBeforeDone + 1);

    // Advance well past more heartbeat intervals — no extra renewals should fire
    await jest.advanceTimersByTimeAsync(500);
    expect(db.updateMany.mock.calls.length).toBe(updateCallsAfterDone);
    expect(jest.getTimerCount()).toBe(0);
  });
});
