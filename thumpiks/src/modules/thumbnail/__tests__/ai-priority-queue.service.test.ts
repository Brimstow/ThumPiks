/**
 * Tests for AIPriorityQueueService
 *
 * Covers:
 * - Priority resolution (ultra_pro=1, all others=10)
 * - executeViaQueue dispatches to BullMQ with correct priority
 * - Graceful fallback to direct execution when queue is not ready
 * - Queue full (503) behavior
 */

// Mock bullmq before any imports
const mockWorkerProcessors: Array<(job: any) => Promise<any>> = [];
const mockQueueInstances: any[] = [];
const mockWorkerInstances: any[] = [];
const mockQueueEventInstances: any[] = [];

jest.mock('bullmq', () => {
  return {
    Queue: jest.fn().mockImplementation(() => {
      const instance = {
        add: jest.fn(),
        close: jest.fn().mockResolvedValue(undefined),
        getWaitingCount: jest.fn().mockResolvedValue(0),
        getActiveCount: jest.fn().mockResolvedValue(0),
      };
      mockQueueInstances.push(instance);
      return instance;
    }),
    Worker: jest.fn().mockImplementation((_name: string, processor: any) => {
      mockWorkerProcessors.push(processor);
      const instance = {
        close: jest.fn().mockResolvedValue(undefined),
        on: jest.fn(),
      };
      mockWorkerInstances.push(instance);
      return instance;
    }),
    QueueEvents: jest.fn().mockImplementation(() => {
      const instance = {
        close: jest.fn().mockResolvedValue(undefined),
        on: jest.fn(),
      };
      mockQueueEventInstances.push(instance);
      return instance;
    }),
  };
});

// Mock redis-config
jest.mock('../../../config/redis.config', () => ({
  getRedisConfig: jest.fn(() => ({
    host: 'localhost',
    port: 8520,
    maxRetriesPerRequest: null,
  })),
}));

import { AIPriorityQueueService } from '../ai-priority-queue.service';
import { Queue, Worker } from 'bullmq';

describe('AIPriorityQueueService', () => {
  let service: AIPriorityQueueService;

  beforeEach(() => {
    jest.clearAllMocks();
    mockWorkerProcessors.length = 0;
    mockQueueInstances.length = 0;
    mockWorkerInstances.length = 0;
    mockQueueEventInstances.length = 0;
    service = new AIPriorityQueueService();
  });

  afterEach(async () => {
    await service.shutdown();
  });

  describe('resolvePriority', () => {
    it('returns 1 for ultra_pro plan', () => {
      expect(service.resolvePriority('ultra_pro')).toBe(1);
    });

    it('returns 10 for pro plan', () => {
      expect(service.resolvePriority('pro')).toBe(10);
    });

    it('returns 10 for starter plan', () => {
      expect(service.resolvePriority('starter')).toBe(10);
    });

    it('returns 10 for free plan', () => {
      expect(service.resolvePriority('free')).toBe(10);
    });

    it('returns 10 for unknown plan types', () => {
      expect(service.resolvePriority('nonexistent')).toBe(10);
    });
  });

  describe('executeViaQueue', () => {
    const baseJobParams = {
      operationType: 'generate' as const,
      userId: 'user-123',
      planType: 'ultra_pro',
      provider: 'comet',
      model: 'model-v1',
      tier: 'pro',
      payload: { prompt: 'a cool thumbnail' },
      toolTimeout: 60000,
    };

    it('falls back to directExecutor when queue is not initialized', async () => {
      const directResult = { images: ['http://example.com/img.png'] };
      const directExecutor = jest.fn().mockResolvedValue(directResult);

      const result = await service.executeViaQueue(
        baseJobParams,
        directExecutor
      );

      expect(result).toEqual(directResult);
      expect(directExecutor).toHaveBeenCalledWith(baseJobParams.payload);
    });

    it('dispatches to queue with priority 1 for ultra_pro after initialization', async () => {
      await service.initialize();

      const mockJob = {
        id: 'test-job-1',
        waitUntilFinished: jest.fn().mockResolvedValue({ images: ['url'] }),
      };
      const mockQueue = (Queue as unknown as jest.Mock).mock.results[0]!.value;
      mockQueue.add.mockResolvedValue(mockJob);

      const directExecutor = jest.fn();
      await service.executeViaQueue(baseJobParams, directExecutor);

      expect(mockQueue.add).toHaveBeenCalledWith(
        'generate',
        expect.objectContaining({
          operationType: 'generate',
          userId: 'user-123',
        }),
        expect.objectContaining({
          priority: 1,
        })
      );
      expect(directExecutor).not.toHaveBeenCalled();
    });

    it('dispatches with priority 10 for free plan', async () => {
      await service.initialize();

      const mockJob = {
        id: 'test-job-2',
        waitUntilFinished: jest.fn().mockResolvedValue({ images: ['url'] }),
      };
      const mockQueue = (Queue as unknown as jest.Mock).mock.results[0]!.value;
      mockQueue.add.mockResolvedValue(mockJob);

      const freeParams = { ...baseJobParams, planType: 'free' };
      const directExecutor = jest.fn();
      await service.executeViaQueue(freeParams, directExecutor);

      expect(mockQueue.add).toHaveBeenCalledWith(
        'generate',
        expect.anything(),
        expect.objectContaining({
          priority: 10,
        })
      );
    });

    it('returns 503-like error when queue is full', async () => {
      await service.initialize();

      const mockQueue = (Queue as unknown as jest.Mock).mock.results[0]!.value;
      mockQueue.getWaitingCount.mockResolvedValue(500);

      const directExecutor = jest.fn();
      await expect(
        service.executeViaQueue(baseJobParams, directExecutor)
      ).rejects.toThrow(/queue is full/i);
    });

    it('falls back to directExecutor when queue.add throws', async () => {
      await service.initialize();

      const mockQueue = (Queue as unknown as jest.Mock).mock.results[0]!.value;
      mockQueue.getWaitingCount.mockResolvedValue(0);
      mockQueue.add.mockRejectedValue(new Error('Redis connection lost'));

      const directResult = { images: ['fallback.png'] };
      const directExecutor = jest.fn().mockResolvedValue(directResult);

      const result = await service.executeViaQueue(
        baseJobParams,
        directExecutor
      );

      expect(result).toEqual(directResult);
      expect(directExecutor).toHaveBeenCalled();
    });
  });

  describe('isReady', () => {
    it('returns false before initialization', () => {
      expect(service.isReady()).toBe(false);
    });

    it('returns true after initialization', async () => {
      await service.initialize();
      expect(service.isReady()).toBe(true);
    });

    it('returns false after shutdown', async () => {
      await service.initialize();
      await service.shutdown();
      expect(service.isReady()).toBe(false);
    });
  });

  describe('PR #26 stateless multi-replica contracts', () => {
    const baseJobParams = {
      operationType: 'generate' as const,
      userId: 'user-123',
      planType: 'ultra_pro',
      provider: 'comet',
      model: 'model-v1',
      tier: 'pro',
      payload: { prompt: 'stateless replica test' },
      toolTimeout: 60000,
    };

    it('does not keep an in-memory executorRegistry on the service instance', () => {
      expect('executorRegistry' in service).toBe(false);
    });

    it('configures Worker with lockDuration >= 90000 and Queue with bounded removeOnComplete/removeOnFail objects', async () => {
      await service.initialize();

      const queueOpts = (Queue as unknown as jest.Mock).mock.calls[0]?.[1];
      const workerOpts = (Worker as unknown as jest.Mock).mock.calls[0]?.[2];

      expect(workerOpts?.lockDuration).toBeGreaterThanOrEqual(90000);
      expect(queueOpts?.defaultJobOptions?.removeOnComplete).toEqual(
        expect.objectContaining({
          age: expect.any(Number),
          count: expect.any(Number),
        })
      );
      expect(queueOpts?.defaultJobOptions?.removeOnFail).toEqual(
        expect.objectContaining({
          age: expect.any(Number),
          count: expect.any(Number),
        })
      );
    });

    it('generates jobId without colons, not all-numeric, prefixed by operationType-', async () => {
      await service.initialize();

      const mockQueue = mockQueueInstances[0]!;
      mockQueue.add.mockResolvedValue({
        id: 'ok',
        waitUntilFinished: jest.fn().mockResolvedValue({ ok: true }),
      });

      await service.executeViaQueue(baseJobParams, jest.fn());

      const addOpts = mockQueue.add.mock.calls[0]?.[2];
      expect(typeof addOpts?.jobId).toBe('string');
      expect(addOpts.jobId.startsWith('generate-')).toBe(true);
      expect(addOpts.jobId).not.toContain(':');
      expect(addOpts.jobId).not.toMatch(/^\d+$/);
    });

    it('clamps priority to >= 1 even if resolvePriority returns 0', async () => {
      await service.initialize();
      jest.spyOn(service, 'resolvePriority').mockReturnValue(0);

      const mockQueue = mockQueueInstances[0]!;
      mockQueue.add.mockResolvedValue({
        id: 'ok',
        waitUntilFinished: jest.fn().mockResolvedValue({ ok: true }),
      });

      await service.executeViaQueue(baseJobParams, jest.fn());

      const addOpts = mockQueue.add.mock.calls[0]?.[2];
      expect(addOpts?.priority).toBeGreaterThanOrEqual(1);
    });

    it('executes a registered handler on a brand new replica instance that did not enqueue the job', async () => {
      const replicaB = new AIPriorityQueueService();
      const handler = jest
        .fn()
        .mockResolvedValue({ images: ['replica-b.png'] });

      expect(typeof (replicaB as any).registerHandler).toBe('function');
      (replicaB as any).registerHandler('generate', handler);
      await replicaB.initialize();

      const processor = mockWorkerProcessors[mockWorkerProcessors.length - 1]!;
      const result = await processor({
        id: 'generate-from-replica-a',
        data: baseJobParams,
      });

      expect(handler).toHaveBeenCalledWith(baseJobParams);
      expect(result).toEqual({ images: ['replica-b.png'] });

      await replicaB.shutdown();
    });

    it('throws "No handler registered for AI operation" when no handler matches', async () => {
      await service.initialize();

      const processor = mockWorkerProcessors[0]!;
      await expect(
        processor({
          id: 'unknown-job',
          data: { ...baseJobParams, operationType: 'nonexistent-op' },
        })
      ).rejects.toThrow(/No handler registered for AI operation/i);
    });

    it('shutdown(timeoutMs) closes worker BEFORE queueEvents BEFORE queue and forces worker.close(true) when close hangs', async () => {
      await service.initialize();

      const closeOrder: string[] = [];
      const mockWorker = mockWorkerInstances[0]!;
      const mockEvents = mockQueueEventInstances[0]!;
      const mockQueue = mockQueueInstances[0]!;

      mockWorker.close.mockImplementation((force?: boolean) => {
        if (force === true) {
          closeOrder.push('worker:close(true)');
          return Promise.resolve();
        }
        closeOrder.push('worker:close()');
        return new Promise<void>(() => undefined); // Hang until forced
      });
      mockEvents.close.mockImplementation(async () => {
        closeOrder.push('queueEvents:close()');
      });
      mockQueue.close.mockImplementation(async () => {
        closeOrder.push('queue:close()');
      });

      try {
        const outcome = await Promise.race([
          (service as any).shutdown(50).then(() => 'RESOLVED'),
          new Promise<string>(resolve =>
            setTimeout(() => resolve('HUNG'), 250)
          ),
        ]);

        expect(outcome).toBe('RESOLVED');
        expect(mockWorker.close).toHaveBeenCalledWith(true);
        expect(closeOrder.indexOf('worker:close(true)')).toBeLessThan(
          closeOrder.indexOf('queueEvents:close()')
        );
        expect(closeOrder.indexOf('queueEvents:close()')).toBeLessThan(
          closeOrder.indexOf('queue:close()')
        );
      } finally {
        // Restore resolving close so afterEach shutdown does not hang in Red phase
        mockWorker.close.mockResolvedValue(undefined);
      }
    });
  });
});
