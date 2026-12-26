import crypto from 'crypto';
import { Queue, Worker, Job, QueueEvents, UnrecoverableError } from 'bullmq';
import {
  getBullMQWorkerRedisOptions,
  getFailFastRedisOptions,
  getRedisConfig,
} from '../../config/redis.config';
import { SUBSCRIPTION_PLANS } from '../subscription/subscription.config';
import { logger } from '../../utils/logger';

// Queue configuration
const QUEUE_NAME = 'ai-operations';
const DEFAULT_CONCURRENCY = parseInt(
  process.env.AI_QUEUE_CONCURRENCY || '10',
  10
);
const MAX_QUEUE_SIZE = parseInt(process.env.AI_QUEUE_MAX_SIZE || '500', 10);
const WORKER_LOCK_DURATION_MS = 90_000;
const MIN_SAFE_EXECUTION_MS = 3_000;
const DEFAULT_SHUTDOWN_TIMEOUT_MS = 8_000;

// Priority defaults
const DEFAULT_PRIORITY = 10;

export interface AIJobParams {
  operationType: string;
  userId: string;
  planType: string;
  provider: string;
  model: string;
  tier: string;
  payload: Record<string, unknown>;
  toolTimeout: number;
  expiresAt?: number;
}

export interface AIJobResult {
  [key: string]: unknown;
}

export type DirectExecutor = (
  payload: Record<string, unknown>
) => Promise<AIJobResult>;

export type AIOperationHandler = (params: AIJobParams) => Promise<AIJobResult>;

function isRedisFallbackError(err: unknown): boolean {
  const e = err as { name?: string; message?: string; code?: string };
  const msg = typeof e?.message === 'string' ? e.message : '';
  return (
    e?.code === 'ECONNREFUSED' ||
    e?.code === 'ECONNRESET' ||
    e?.code === 'ETIMEDOUT' ||
    e?.name === 'MaxRetriesPerRequestError' ||
    msg.includes('ECONNREFUSED') ||
    msg.includes('ECONNRESET') ||
    msg.includes('ETIMEDOUT') ||
    msg.includes("Stream isn't writeable") ||
    msg.includes('enableOfflineQueue') ||
    msg.includes('Connection is closed') ||
    msg.includes('Redis connection lost') ||
    msg.includes('MaxRetriesPerRequestError')
  );
}

/**
 * AIPriorityQueueService - Routes AI operations through a BullMQ priority queue.
 *
 * Stateless, multi-replica safe: workers dispatch via named operationHandlers
 * instead of per-instance closures. Ultra Pro users get priority 1 (dequeue
 * first), all others get priority 10. Falls back to direct execution when
 * Redis/queue is unavailable.
 */
export class AIPriorityQueueService {
  private queue: Queue | null = null;
  private worker: Worker | null = null;
  private queueEvents: QueueEvents | null = null;
  private initialized = false;
  private operationHandlers = new Map<string, AIOperationHandler>();

  constructor() {
    this.registerDefaultHandlers();
  }

  /**
   * Register a stateless handler for a named AI operation type.
   */
  registerHandler(operationType: string, handler: AIOperationHandler): void {
    this.operationHandlers.set(operationType, handler);
  }

  /**
   * Register default stateless handlers using lazy requires to avoid circular imports.
   */
  private registerDefaultHandlers(): void {
    this.registerHandler('generate', async (params: AIJobParams) => {
      // eslint-disable-next-line @typescript-eslint/no-var-requires
      const shared =
        require('./thumbnail.shared') as typeof import('./thumbnail.shared');
      const prompt = String(params.payload.prompt ?? '');
      const style =
        typeof params.payload.style === 'string' && params.payload.style
          ? params.payload.style
          : 'thumbnail';
      const model =
        typeof params.payload.model === 'string' && params.payload.model
          ? params.payload.model
          : undefined;

      let urls: string[];
      if (params.provider === 'comet') {
        urls = await shared.cometService.generateImages(prompt, style);
      } else if (params.provider === 'zenmux') {
        urls = await shared.zenmuxService.generateImages(prompt, style);
      } else {
        urls = await shared.openRouterService.generateImages(
          prompt,
          model || undefined,
          style
        );
      }
      return { images: urls };
    });

    this.registerHandler('inpaint', async (params: AIJobParams) => {
      // eslint-disable-next-line @typescript-eslint/no-var-requires
      const shared =
        require('./thumbnail.shared') as typeof import('./thumbnail.shared');
      const image = String(params.payload.image ?? '');
      const mask =
        typeof params.payload.mask === 'string' ? params.payload.mask : '';
      const prompt = String(params.payload.prompt ?? '');
      const model =
        typeof params.payload.model === 'string' && params.payload.model
          ? params.payload.model
          : undefined;

      const urls = await shared.openRouterService.inpaintImage(
        image,
        mask || '',
        prompt,
        model || undefined
      );
      return { images: urls };
    });
  }

  /**
   * Resolve BullMQ priority from plan type.
   * Lower number = higher priority.
   */
  resolvePriority(planType: string): number {
    const plan = SUBSCRIPTION_PLANS[planType];
    if (plan?.features?.queuePriority !== undefined) {
      return plan.features.queuePriority;
    }
    return DEFAULT_PRIORITY;
  }

  /**
   * Initialize the queue, worker, and events.
   * Call on server startup.
   */
  async initialize(): Promise<void> {
    if (this.initialized) return;

    const producerRedisConfig =
      typeof getFailFastRedisOptions === 'function'
        ? getFailFastRedisOptions({ maxRetriesPerRequest: 1 })
        : getRedisConfig();
    const workerRedisConfig =
      typeof getBullMQWorkerRedisOptions === 'function'
        ? getBullMQWorkerRedisOptions()
        : getRedisConfig();

    this.queue = new Queue(QUEUE_NAME, {
      connection: producerRedisConfig,
      defaultJobOptions: {
        removeOnComplete: { age: 300, count: 500 },
        removeOnFail: { age: 3600, count: 500 },
      },
    });

    this.queue.on?.('error', err => {
      logger.error(
        'AIPriorityQueue: Queue error',
        err instanceof Error ? err : new Error(String(err))
      );
    });

    this.worker = new Worker(
      QUEUE_NAME,
      async (job: Job) => {
        const expiresAt = job.data?.expiresAt;
        if (
          typeof expiresAt === 'number' &&
          expiresAt - Date.now() < MIN_SAFE_EXECUTION_MS
        ) {
          throw new UnrecoverableError('AI job expired before processing');
        }

        const op = job.data?.operationType ?? job.name;
        const handler = this.operationHandlers.get(op);
        if (!handler) {
          throw new Error(`No handler registered for AI operation: ${op}`);
        }
        return handler(job.data);
      },
      {
        connection: workerRedisConfig,
        concurrency: DEFAULT_CONCURRENCY,
        lockDuration: WORKER_LOCK_DURATION_MS,
        maxStalledCount: 0,
        maxStartedAttempts: 1,
      }
    );

    this.worker.on?.('stalled', (jobId: string) => {
      logger.warn('AIPriorityQueue: Job stalled and failed without retry', {
        jobId,
      });
    });

    this.worker.on('lockRenewalFailed', (jobIds: string[]) => {
      logger.warn('AIPriorityQueue: Worker lock renewal failed', { jobIds });
    });

    this.worker.on('error', err => {
      logger.error(
        'AIPriorityQueue: Worker error',
        err instanceof Error ? err : new Error(String(err))
      );
    });

    this.queueEvents = new QueueEvents(QUEUE_NAME, {
      connection: workerRedisConfig,
    });

    this.queueEvents.on('error', err => {
      logger.error(
        'AIPriorityQueue: QueueEvents error',
        err instanceof Error ? err : new Error(String(err))
      );
    });

    this.initialized = true;
  }

  /**
   * Execute an AI operation via the priority queue.
   *
   * If the queue is not ready or Redis fails, gracefully falls back
   * to direct execution via the provided directExecutor.
   *
   * @param params - Job parameters including plan type for priority resolution
   * @param directExecutor - Fallback function that performs the AI operation directly
   */
  async executeViaQueue(
    params: AIJobParams,
    directExecutor: DirectExecutor
  ): Promise<AIJobResult> {
    // Fallback: queue not initialized
    if (!this.initialized || !this.queue || !this.queueEvents) {
      return directExecutor(params.payload);
    }

    // Check queue capacity
    try {
      const waitingCount = await this.queue.getWaitingCount();
      if (waitingCount >= MAX_QUEUE_SIZE) {
        const err = new Error('Queue is full. Please retry later.') as Error & {
          statusCode: number;
        };
        err.statusCode = 503;
        throw err;
      }
    } catch (err: unknown) {
      if ((err as Error & { statusCode?: number }).statusCode === 503)
        throw err;
      // Redis error checking capacity — fall back
      return directExecutor(params.payload);
    }

    // Resolve and clamp priority (BullMQ requires priority >= 1)
    const priority = Math.max(1, this.resolvePriority(params.planType));

    // Phase A: enqueue job. Only fall back to directExecutor if enqueue itself fails
    // due to a Redis connectivity/offline-queue error (job was never persisted).
    const waitTimeoutMs = params.toolTimeout + 15_000;
    const jobData: AIJobParams = {
      ...params,
      expiresAt: params.expiresAt ?? Date.now() + waitTimeoutMs,
    };

    let job: Job;
    try {
      const jobId = `${params.operationType}-${crypto.randomUUID()}`;
      job = await this.queue.add(params.operationType, jobData, {
        jobId,
        priority,
      });
    } catch (err: unknown) {
      if (isRedisFallbackError(err)) {
        return directExecutor(params.payload);
      }
      throw err;
    }

    // Phase B: wait for worker result. Once enqueued, NEVER invoke directExecutor
    // to prevent double-billing / duplicate AI generation.
    try {
      const result = await job.waitUntilFinished(
        this.queueEvents,
        waitTimeoutMs
      );
      return result;
    } catch (waitErr: unknown) {
      let fresh: Job | undefined;
      let completed = false;
      let failed = false;
      let failedReason: string | undefined;

      if (typeof Job?.fromId === 'function' && job.id) {
        try {
          fresh = await Job.fromId(this.queue, job.id);
          if (fresh) {
            completed = await fresh.isCompleted();
            if (!completed) {
              failed = await fresh.isFailed();
              if (failed) {
                failedReason = fresh.failedReason;
              }
            }
          }
        } catch {
          // Redis probe failed — fall through and rethrow original waitErr
        }
      }

      if (completed && fresh) {
        return fresh.returnvalue as AIJobResult;
      }
      if (failed) {
        throw new Error(failedReason || 'AI job failed');
      }
      throw waitErr;
    }
  }

  /**
   * Check if the service is initialized and ready.
   */
  isReady(): boolean {
    return this.initialized;
  }

  /**
   * Gracefully shutdown worker, queueEvents, and queue in order.
   * Races worker.close() against timeoutMs and forces close(true) if it hangs.
   */
  async shutdown(timeoutMs = DEFAULT_SHUTDOWN_TIMEOUT_MS): Promise<void> {
    const worker = this.worker;
    const queueEvents = this.queueEvents;
    const queue = this.queue;

    if (worker) {
      let timer: NodeJS.Timeout | undefined;
      try {
        await Promise.race([
          worker.close(),
          new Promise<void>(resolve => {
            timer = setTimeout(() => {
              Promise.resolve(worker.close(true)).catch(() => {});
              resolve();
            }, timeoutMs);
            timer.unref?.();
          }),
        ]);
      } catch (err) {
        logger.warn('AIPriorityQueue: Error closing worker', {
          error: err instanceof Error ? err.message : String(err),
        });
      } finally {
        if (timer) {
          clearTimeout(timer);
        }
      }
    }

    if (queueEvents) {
      try {
        await queueEvents.close();
      } catch (err) {
        logger.warn('AIPriorityQueue: Error closing queueEvents', {
          error: err instanceof Error ? err.message : String(err),
        });
      }
    }

    if (queue) {
      try {
        await queue.close();
      } catch (err) {
        logger.warn('AIPriorityQueue: Error closing queue', {
          error: err instanceof Error ? err.message : String(err),
        });
      }
    }

    this.worker = null;
    this.queueEvents = null;
    this.queue = null;
    this.initialized = false;
  }
}

// Singleton instance
let instance: AIPriorityQueueService | null = null;

export function getAIPriorityQueue(): AIPriorityQueueService {
  if (!instance) {
    instance = new AIPriorityQueueService();
  }
  return instance;
}
