import { Job, Queue, Worker } from 'bullmq';
import { v4 as uuidv4 } from 'uuid';
import {
  getBullMQWorkerRedisOptions,
  getFailFastRedisOptions,
  getRedisConfig,
} from '../../config/redis.config';
import { createBreaker } from '../../utils/circuit-breaker';
import { logger } from '../../utils/logger';
import { safeFetchBuffer } from '../../utils/safe-fetch.util';
import { sanitizeRasterImageBuffer } from '../../utils/sharp-semaphore.util';
import { getCloudinaryProvider } from '../storage/cloudinary.provider';
import {
  getFaceAvatarEntitlements,
  isPaidSubscriptionActive,
} from '../subscription/subscription.config';
import { getCurrentSubscription } from '../subscription/subscription.service';
import { resolveModelFromTier } from '../thumbnail/model-tiers.config';
import { openRouterService } from '../thumbnail/thumbnail.shared';
import {
  applyFreemiumWatermark,
  shouldApplyWatermarkForSubscription,
} from '../thumbnail/watermark.service';
import {
  buildExpressionSlotPrompt,
  type ExpressionPackSlot,
} from './expression-pack.pure';
import {
  getExpressionPackService,
  parseStoredJobPayload,
  type ExpressionJobStoredPayload,
  type ExpressionPackQueueLike,
} from './expression-pack.service';
import { FaceAvatarRepository } from './face-avatar.repository';
import {
  decodeBase64DataUri,
  getFaceAvatarService,
} from './face-avatar.service';
import { PreserveTraitsSchema, type ExpressionPackTier } from './schemas';
import { assertPhotoCapNotReached } from './face-avatar.pure';
import {
  FaceAvatarLimitError,
  isValidFramingPreset,
  MAX_GALLERY_PHOTOS_PER_AVATAR,
  type FramingPreset,
  type PhotoPool,
  type PhotoSourceType,
  type PreserveTraits,
} from './types';
import type { Prisma } from '@prisma/client';

const QUEUE_NAME = 'face-expression-pack';
const WORKER_CONCURRENCY = Math.max(
  1,
  Number(process.env.EXPRESSION_PACK_CONCURRENCY) || 2
);
const SLOT_CONCURRENCY = Math.max(
  1,
  Number(process.env.EXPRESSION_PACK_SLOT_CONCURRENCY) || 2
);
const WORKER_LOCK_DURATION_MS = 180_000;
const SLOT_TIMEOUT_MS = 45_000;
const MAX_CONSECUTIVE_FAILURES = 2;
const SWEEPER_INTERVAL_MS = 2 * 60 * 1000;
const STALE_JOB_AGE_MS = 10 * 60 * 1000;
const HARD_ACTIVE_JOB_AGE_MS = 20 * 60 * 1000;
const BULLMQ_QUEUED_STATES = new Set([
  'waiting',
  'prioritized',
  'delayed',
  'waiting-children',
]);

class ExternalSettlementAbortError extends Error {
  constructor() {
    super('Expression pack job was already settled externally');
  }
}

export interface ExpressionPackJobPayload {
  jobId: string;
  avatarId: string;
  userId: string;
  tier: ExpressionPackTier;
}

let breakerInstance: ReturnType<
  typeof createBreaker<[string, string, string[]], string[]>
> | null = null;

let variantBreakerInstance: ReturnType<
  typeof createBreaker<[string, string, string], string[]>
> | null = null;

function getVariantEditBreaker() {
  variantBreakerInstance ??= createBreaker(
    'openrouter-avatar-variant-edit',
    async (
      sourceDataUri: string,
      prompt: string,
      modelId: string
    ): Promise<string[]> =>
      openRouterService.editImage(sourceDataUri, prompt, {
        model: modelId,
        aspectRatio: '1:1',
        imageSize: '1K',
      }),
    {
      timeout: SLOT_TIMEOUT_MS,
      errorThresholdPercentage: 50,
      resetTimeout: 30_000,
      volumeThreshold: 4,
    }
  );
  return variantBreakerInstance;
}

function getExpressionBreaker() {
  breakerInstance ??= createBreaker(
    'openrouter-expression-pack',
    async (
      prompt: string,
      modelId: string,
      referenceImages: string[]
    ): Promise<string[]> =>
      openRouterService.generateImages(prompt, modelId, 'natural', {
        referenceImages,
        textFree: true,
        aspectRatio: '1:1',
        imageSize: '1K',
      }),
    {
      timeout: SLOT_TIMEOUT_MS,
      errorThresholdPercentage: 50,
      resetTimeout: 30_000,
      volumeThreshold: 4,
    }
  );
  return breakerInstance;
}

function parseTraits(raw: unknown): PreserveTraits {
  const parsed = PreserveTraitsSchema.safeParse(raw);
  return parsed.success ? parsed.data : {};
}

async function decodeGeneratedImageToBuffer(
  imageUrlOrDataUri: string
): Promise<Buffer> {
  if (imageUrlOrDataUri.startsWith('data:')) {
    return decodeBase64DataUri(imageUrlOrDataUri);
  }
  return safeFetchBuffer(imageUrlOrDataUri, {
    allowHttp: false,
    maxBytes: 15 * 1024 * 1024,
    timeoutMs: 15_000,
    maxRedirects: 2,
  });
}

async function runWithConcurrency<T>(
  items: readonly T[],
  limit: number,
  fn: (item: T, index: number) => Promise<void>
): Promise<void> {
  let cursor = 0;
  const runners = Array.from(
    { length: Math.min(limit, items.length) },
    async () => {
      while (cursor < items.length) {
        const idx = cursor;
        cursor += 1;
        const item = items[idx];
        if (item !== undefined) {
          await fn(item, idx);
        }
      }
    }
  );
  await Promise.all(runners);
}

/**
 * Processes a single Expression Pack job with:
 * - Per-slot Postgres checkpointing (retries skip completed slots)
 * - Bounded in-job concurrency (`SLOT_CONCURRENCY`)
 * - opossum circuit breaker + consecutive-failure fail-fast abort
 * - Plan-aware watermark check + Cloudinary upload + single-shot LIFO settlement
 */
export async function processExpressionPackJob(
  data: ExpressionPackJobPayload,
  repo: FaceAvatarRepository = new FaceAvatarRepository()
): Promise<void> {
  const { jobId, avatarId, userId, tier } = data;
  const service = getExpressionPackService();
  const jobRecord = await repo.findExpressionJobById(jobId);
  if (!jobRecord) return;
  if (jobRecord.status !== 'queued' && jobRecord.status !== 'processing') {
    return;
  }

  const stored = parseStoredJobPayload(jobRecord.slotsJson);
  if (!stored) {
    await service.settleJob(jobId, 'Invalid job payload');
    return;
  }

  const activated = await repo.updateActiveExpressionJobState(jobId, {
    status: 'processing',
  });
  if (!activated) return;

  const isVariantJob =
    stored.jobKind === 'photo_variant' &&
    Boolean(stored.sourcePhotoId) &&
    Boolean(stored.variantPrompt);
  const targetPool: PhotoPool =
    isVariantJob && stored.targetPool === 'reference' ? 'reference' : 'gallery';

  let refDataUris: string[] = [];
  let framingPreset: FramingPreset = '85mm_portrait';
  let preserveTraits: PreserveTraits = {};
  try {
    if (isVariantJob && stored.sourcePhotoId) {
      const singleUri = await getFaceAvatarService().resolveSinglePhotoDataUri(
        userId,
        avatarId,
        stored.sourcePhotoId
      );
      refDataUris = [singleUri];
    } else {
      const resolved = await getFaceAvatarService().resolveAvatarForGeneration(
        userId,
        avatarId,
        undefined,
        3
      );
      refDataUris = resolved.faceDataUris;
      const avatar = await repo.findByIdForUser(avatarId, userId);
      if (avatar) {
        framingPreset = isValidFramingPreset(avatar.framingPreset)
          ? avatar.framingPreset
          : '85mm_portrait';
        preserveTraits = parseTraits(avatar.preserveTraitsJson);
      }
    }
  } catch (err) {
    const msg =
      err instanceof Error ? err.message : 'Failed to load avatar references';
    await service.settleJob(jobId, msg);
    return;
  }

  const modelId = resolveModelFromTier(tier, 'generate');
  if (!modelId) {
    await service.settleJob(jobId, `Model tier "${tier}" unavailable`);
    return;
  }

  const subscription = await getCurrentSubscription(userId);
  const needsWatermark = shouldApplyWatermarkForSubscription(subscription);
  const refEntitlements =
    targetPool === 'reference'
      ? getFaceAvatarEntitlements(
          subscription?.planType,
          subscription ? isPaidSubscriptionActive(subscription) : false
        )
      : null;
  const cloudinary = getCloudinaryProvider();

  const slots: ExpressionPackSlot[] = stored.slots.map(s => ({ ...s }));
  let consecutiveFailures = 0;
  let aborted = false;
  let settledExternally = false;
  let checkpointChain: Promise<void> = Promise.resolve();

  const checkpoint = async (): Promise<boolean> => {
    if (settledExternally) return false;
    const snapshotSlots = slots.map(s => ({ ...s }));
    const nextPayload: ExpressionJobStoredPayload = {
      ...stored,
      slots: snapshotSlots,
    };
    let stillActive = true;
    const nextWrite = checkpointChain
      .catch(() => undefined)
      .then(async () => {
        if (settledExternally) {
          stillActive = false;
          return;
        }
        stillActive = await repo.updateActiveExpressionJobState(jobId, {
          status: 'processing',
          slotsJson: nextPayload as unknown as Prisma.InputJsonValue,
        });
        if (!stillActive) {
          settledExternally = true;
          aborted = true;
        }
      });
    checkpointChain = nextWrite;
    await nextWrite;
    return stillActive;
  };

  await runWithConcurrency(slots, SLOT_CONCURRENCY, async (slot, idx) => {
    // Checkpoint skip: never re-run already-completed slots on retry/stall recovery
    if (slot.status === 'completed' && slot.photoId) {
      return;
    }
    if (aborted || settledExternally) {
      if (!settledExternally) {
        slots[idx] = {
          ...slot,
          status: 'failed',
          error: 'Aborted early due to upstream provider errors',
        };
      }
      return;
    }

    slots[idx] = { ...slot, status: 'processing', error: null };
    const canContinue = await checkpoint();
    if (!canContinue) {
      return;
    }

    try {
      let urls: string[];
      if (isVariantJob && stored.variantPrompt && refDataUris[0]) {
        urls = await getVariantEditBreaker().fire(
          refDataUris[0],
          stored.variantPrompt,
          modelId
        );
      } else {
        const prompt = buildExpressionSlotPrompt(
          slot,
          framingPreset,
          preserveTraits,
          refDataUris.length
        );
        urls = await getExpressionBreaker().fire(prompt, modelId, refDataUris);
      }
      const firstUrl = urls[0];
      if (!firstUrl) {
        throw new Error('Provider returned no image');
      }

      if (settledExternally) {
        return;
      }

      const rawBuf = await decodeGeneratedImageToBuffer(firstUrl);
      const sanitized = await sanitizeRasterImageBuffer(rawBuf);
      const finalBuf = needsWatermark
        ? await applyFreemiumWatermark(sanitized.buffer)
        : sanitized.buffer;

      const upload = await cloudinary.uploadFromBuffer(finalBuf, {
        folder: `face-avatars/${userId}/${avatarId}`,
        publicId: `expr-${slot.expression}-${uuidv4()}`,
        allowedFormats: ['jpg', 'png', 'webp'],
      });

      const oldPublicIdsToDelete: string[] = [];
      const resolvedModelLabel =
        stored.modelLabel ??
        (tier === 'pro' ? 'Nano Banana 3' : 'Seedream 5.5');

      let savedPhotoId: string;
      let committedSlotsSnapshot: ExpressionPackSlot[] = [];
      try {
        savedPhotoId = await repo.withUserLock(userId, async tx => {
          const activeJob = await repo.findExpressionJobById(jobId, tx);
          if (
            !activeJob ||
            (activeJob.status !== 'queued' && activeJob.status !== 'processing')
          ) {
            settledExternally = true;
            aborted = true;
            throw new ExternalSettlementAbortError();
          }

          let replacingExisting = false;
          if (stored.replacePhotoId && slots.length === 1) {
            const existing = await repo.findPhotoTripleBound(
              stored.replacePhotoId,
              avatarId,
              userId,
              tx
            );
            if (existing?.pool === 'gallery') {
              replacingExisting = true;
              oldPublicIdsToDelete.push(existing.rawPublicId);
              if (existing.bakedPublicId) {
                oldPublicIdsToDelete.push(existing.bakedPublicId);
              }
              await repo.deletePhoto(existing.id, avatarId, tx);
            }
          }

          if (!replacingExisting) {
            if (targetPool === 'reference' && refEntitlements) {
              const currentRefCount = await repo.countPhotosByAvatar(
                avatarId,
                tx,
                'reference'
              );
              assertPhotoCapNotReached(currentRefCount, refEntitlements);
            } else {
              const currentGalleryCount = await repo.countPhotosByAvatar(
                avatarId,
                tx,
                'gallery'
              );
              if (currentGalleryCount >= MAX_GALLERY_PHOTOS_PER_AVATAR) {
                throw new FaceAvatarLimitError(
                  `Expression gallery limit reached (${MAX_GALLERY_PHOTOS_PER_AVATAR} photos per avatar).`,
                  'AVATAR_GALLERY_LIMIT_REACHED'
                );
              }
            }
          }

          const photoSourceType: PhotoSourceType = isVariantJob
            ? 'photo_variant'
            : 'expression_pack';
          const created = await repo.createPhoto(
            {
              avatarId,
              sourceType: photoSourceType,
              sourceAssetRefId: isVariantJob
                ? (stored.sourcePhotoId ?? null)
                : null,
              pool: targetPool,
              isActiveReference: targetPool === 'reference',
              customLabel: slot.customLabel ?? null,
              customPrompt: slot.customPrompt ?? null,
              modelLabel: resolvedModelLabel,
              rawUrl: upload.secureUrl,
              rawPublicId: upload.publicId,
              angle: 'front',
              expression: slot.expression,
              isPrimary: false,
              sortOrder: 100 + idx,
            },
            tx
          );

          // Atomically checkpoint completed slot inside the same transaction as createPhoto,
          // merging against DB state so concurrent slots cannot overwrite each other's photoId.
          const dbPayload = parseStoredJobPayload(activeJob.slotsJson);
          const baseSlots = dbPayload?.slots ?? slots;
          const nextSlots = baseSlots.map((entry, slotIndex) => {
            if (slotIndex === idx) {
              return {
                ...entry,
                status: 'completed' as const,
                photoId: created.id,
                error: null,
              };
            }
            return entry.status === 'completed'
              ? entry
              : (slots[slotIndex] ?? entry);
          });
          committedSlotsSnapshot = nextSlots;

          const stillActive = await repo.updateActiveExpressionJobState(
            jobId,
            {
              status: 'processing',
              slotsJson: {
                ...(dbPayload ?? stored),
                slots: nextSlots,
              } as unknown as Prisma.InputJsonValue,
            },
            tx
          );
          if (!stillActive) {
            settledExternally = true;
            aborted = true;
            throw new ExternalSettlementAbortError();
          }

          return created.id;
        });
      } catch (dbErr) {
        await cloudinary
          .delete(upload.publicId, { invalidate: true })
          .catch(() => undefined);
        throw dbErr;
      }

      for (const oldId of oldPublicIdsToDelete) {
        void cloudinary
          .delete(oldId, { invalidate: true })
          .catch(() => undefined);
      }

      consecutiveFailures = 0;
      slots[idx] = committedSlotsSnapshot[idx] ?? {
        ...slot,
        status: 'completed',
        photoId: savedPhotoId,
        error: null,
      };
    } catch (err) {
      if (err instanceof ExternalSettlementAbortError || settledExternally) {
        return;
      }
      consecutiveFailures += 1;
      const errMsg =
        err instanceof Error ? err.message : 'Expression generation failed';
      logger.warn('Expression pack slot failed', {
        jobId,
        avatarId,
        expression: slot.expression,
        error: errMsg,
      });
      slots[idx] = {
        ...slot,
        status: 'failed',
        error: errMsg.slice(0, 200),
      };
      if (consecutiveFailures >= MAX_CONSECUTIVE_FAILURES) {
        aborted = true;
      }
      await checkpoint().catch(() => undefined);
    }
  });

  if (settledExternally) {
    return;
  }

  await service.settleJob(
    jobId,
    aborted ? 'Stopped early due to repeated provider errors' : undefined
  );
}

export class ExpressionPackQueueService implements ExpressionPackQueueLike {
  private queue: Queue | null = null;
  private worker: Worker | null = null;
  private sweeperTimer: ReturnType<typeof setInterval> | null = null;
  private initialized = false;

  isReady(): boolean {
    return this.initialized && this.queue !== null;
  }

  async getWaitingCount(): Promise<number> {
    if (!this.queue) return 0;
    return this.queue.getWaitingCount();
  }

  async enqueue(payload: ExpressionPackJobPayload): Promise<void> {
    if (!this.queue) {
      throw new Error('Expression pack queue not initialized');
    }
    await this.queue.add('generate-expression-pack', payload, {
      jobId: payload.jobId,
      removeOnComplete: { age: 3600, count: 500 },
      removeOnFail: { age: 86400, count: 500 },
      attempts: 1,
    });
  }

  async initialize(): Promise<void> {
    if (this.initialized) return;

    const producerRedis =
      typeof getFailFastRedisOptions === 'function'
        ? getFailFastRedisOptions({ maxRetriesPerRequest: 1 })
        : getRedisConfig();
    const workerRedis =
      typeof getBullMQWorkerRedisOptions === 'function'
        ? getBullMQWorkerRedisOptions()
        : getRedisConfig();

    this.queue = new Queue(QUEUE_NAME, {
      connection: producerRedis,
      defaultJobOptions: {
        removeOnComplete: { age: 3600, count: 500 },
        removeOnFail: { age: 86400, count: 500 },
      },
    });

    this.queue.on('error', err => {
      logger.error(
        'ExpressionPackQueue: Queue error',
        err instanceof Error ? err : new Error(String(err))
      );
    });

    this.worker = new Worker(
      QUEUE_NAME,
      async (job: Job<ExpressionPackJobPayload>) => {
        await processExpressionPackJob(job.data);
      },
      {
        connection: workerRedis,
        concurrency: WORKER_CONCURRENCY,
        lockDuration: WORKER_LOCK_DURATION_MS,
        maxStalledCount: 2,
      }
    );

    this.worker.on('failed', (job, err) => {
      if (!job?.data?.jobId) return;
      logger.warn('ExpressionPackQueue: Worker job failed; settling', {
        jobId: job.data.jobId,
        error: err?.message ?? 'Worker failed',
      });
      void getExpressionPackService()
        .settleJob(job.data.jobId, err?.message ?? 'Worker failed')
        .catch(() => undefined);
    });

    this.worker.on('error', err => {
      logger.error(
        'ExpressionPackQueue: Worker error',
        err instanceof Error ? err : new Error(String(err))
      );
    });

    // Periodic stale-job sweeper: recovers jobs stranded by pod crashes/SIGTERM
    this.sweeperTimer = setInterval(() => {
      void this.sweepStaleJobs();
    }, SWEEPER_INTERVAL_MS);
    this.sweeperTimer.unref?.();

    this.initialized = true;
  }

  async sweepStaleJobs(): Promise<void> {
    try {
      const repo = new FaceAvatarRepository();
      const now = Date.now();
      const staleBefore = new Date(now - STALE_JOB_AGE_MS);
      const stale = await repo.findStaleActiveExpressionJobs(staleBefore);
      const service = getExpressionPackService();
      for (const entry of stale) {
        if (this.queue) {
          const bullState = await this.queue
            .getJobState(entry.id)
            .catch(() => 'unknown');
          if (BULLMQ_QUEUED_STATES.has(bullState)) {
            // Legitimately waiting in BullMQ backlog — never falsely time out
            continue;
          }
          if (
            bullState === 'active' &&
            now - entry.updatedAt.getTime() < HARD_ACTIVE_JOB_AGE_MS
          ) {
            continue;
          }
        }
        await service.settleJob(entry.id, 'Job timed out — credits refunded');
      }
    } catch (err) {
      logger.warn('ExpressionPackQueue: Stale sweep failed', {
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }

  async shutdown(): Promise<void> {
    if (this.sweeperTimer) {
      clearInterval(this.sweeperTimer);
      this.sweeperTimer = null;
    }
    this.initialized = false;
    await Promise.allSettled([this.worker?.close(), this.queue?.close()]);
    this.worker = null;
    this.queue = null;
    if (breakerInstance) {
      breakerInstance.shutdown();
      breakerInstance = null;
    }
    if (variantBreakerInstance) {
      variantBreakerInstance.shutdown();
      variantBreakerInstance = null;
    }
  }
}

let queueInstance: ExpressionPackQueueService | null = null;

export function getExpressionPackQueue(): ExpressionPackQueueService {
  queueInstance ??= new ExpressionPackQueueService();
  return queueInstance;
}
