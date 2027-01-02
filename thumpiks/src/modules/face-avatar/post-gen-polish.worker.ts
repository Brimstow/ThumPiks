import { Job, Queue, Worker } from 'bullmq';
import sharp from 'sharp';
import { v4 as uuidv4 } from 'uuid';
import {
  getBullMQWorkerRedisOptions,
  getFailFastRedisOptions,
  getRedisConfig,
} from '../../config/redis.config';
import { createBreaker } from '../../utils/circuit-breaker';
import { logger } from '../../utils/logger';
import { safeFetchBuffer } from '../../utils/safe-fetch.util';
import {
  sanitizeRasterImageBuffer,
  sharedSharpSemaphore,
} from '../../utils/sharp-semaphore.util';
import { getCloudinaryProvider } from '../storage/cloudinary.provider';
import { getCurrentSubscription } from '../subscription/subscription.service';
import { resolveModelFromTier } from '../thumbnail/model-tiers.config';
import { openRouterService } from '../thumbnail/thumbnail.shared';
import {
  applyFreemiumWatermark,
  shouldApplyWatermarkForSubscription,
} from '../thumbnail/watermark.service';
import { FaceAvatarRepository } from './face-avatar.repository';
import {
  decodeBase64DataUri,
  getFaceAvatarService,
} from './face-avatar.service';
import {
  buildFeatheredOvalMaskSvg,
  buildPostGenPassPrompt,
  computePaddedFaceCropRect,
  getCropMarginFactor,
  isFaceCropPass,
  POSTGEN_MAX_IMAGE_BYTES,
  resolveCropAspectRatio,
} from './post-gen-polish.pure';
import {
  getPostGenPolishService,
  parseStoredPolishPayload,
  type PostGenPolishQueueLike,
  type PostGenPolishQueuePayload,
} from './post-gen-polish.service';

const QUEUE_NAME = 'face-postgen-polish';
const WORKER_CONCURRENCY = Math.max(
  1,
  Number(process.env.POSTGEN_POLISH_CONCURRENCY) || 2
);
const WORKER_LOCK_DURATION_MS = 180_000;
const EDIT_TIMEOUT_MS = 60_000;
const SWEEPER_INTERVAL_MS = 2 * 60 * 1000;
const STALE_JOB_AGE_MS = 10 * 60 * 1000;
const HARD_ACTIVE_JOB_AGE_MS = 20 * 60 * 1000;
const BULLMQ_QUEUED_STATES = new Set([
  'waiting',
  'prioritized',
  'delayed',
  'waiting-children',
]);

const sharpSemaphore = sharedSharpSemaphore;

let editBreaker: ReturnType<
  typeof createBreaker<
    [string | string[], string, string, string, '1K' | '2K'],
    string[]
  >
> | null = null;

function getPolishEditBreaker() {
  editBreaker ??= createBreaker(
    'openrouter-postgen-polish',
    async (
      imageOrImages: string | string[],
      prompt: string,
      modelId: string,
      aspectRatio: string,
      imageSize: '1K' | '2K'
    ): Promise<string[]> =>
      openRouterService.editImage(imageOrImages, prompt, {
        model: modelId,
        aspectRatio,
        imageSize,
      }),
    {
      timeout: EDIT_TIMEOUT_MS,
      errorThresholdPercentage: 50,
      resetTimeout: 30_000,
      volumeThreshold: 4,
    }
  );
  return editBreaker;
}

async function decodeImageInputToBuffer(
  imageUrlOrDataUri: string
): Promise<Buffer> {
  if (imageUrlOrDataUri.startsWith('data:')) {
    return decodeBase64DataUri(imageUrlOrDataUri);
  }
  return safeFetchBuffer(imageUrlOrDataUri, {
    allowHttp: false,
    maxBytes: POSTGEN_MAX_IMAGE_BYTES,
    timeoutMs: 15_000,
    maxRedirects: 2,
  });
}

function bufferToDataUri(buf: Buffer, mimeType = 'image/jpeg'): string {
  return `data:${mimeType};base64,${buf.toString('base64')}`;
}

export async function processPostGenPolishJob(
  data: PostGenPolishQueuePayload,
  repo: FaceAvatarRepository = new FaceAvatarRepository()
): Promise<void> {
  const {
    jobId,
    userId,
    avatarId,
    passType,
    tier,
    sourceImage,
    tempSourcePublicId,
    preserveAlpha,
    faceBox,
    expressionPhotoId,
  } = data;
  const service = getPostGenPolishService();

  const cleanupTempSource = async () => {
    if (!tempSourcePublicId) return;
    await getCloudinaryProvider()
      .delete(tempSourcePublicId, { invalidate: true })
      .catch(() => undefined);
  };

  const jobRecord = await repo.findPolishJobById(jobId);
  if (!jobRecord) {
    await cleanupTempSource();
    return;
  }
  if (jobRecord.status !== 'queued' && jobRecord.status !== 'processing') {
    await cleanupTempSource();
    return;
  }

  const activated = await repo.updateActivePolishJobState(jobId, {
    status: 'processing',
  });
  if (!activated) {
    await cleanupTempSource();
    return;
  }

  let uploadedPublicId: string | null = null;
  let uploadedSecureUrl: string | null = null;
  let origWidth = 0;
  let origHeight = 0;

  try {
    const modelId = resolveModelFromTier(tier, 'generate');
    if (!modelId) {
      throw new Error(`Model tier "${tier}" is unavailable`);
    }

    const rawSourceBuf = await decodeImageInputToBuffer(sourceImage);
    const sanitizedSource = await sanitizeRasterImageBuffer(rawSourceBuf, {
      maxDimension: 2048,
      semaphore: sharpSemaphore,
    });
    origWidth = sanitizedSource.width;
    origHeight = sanitizedSource.height;
    const sourceMeta = await sharpSemaphore.run(() =>
      sharp(sanitizedSource.buffer).metadata()
    );
    const shouldKeepAlpha =
      Boolean(preserveAlpha) ||
      Boolean(
        sourceMeta.hasAlpha &&
          (sanitizedSource.format === 'png' ||
            sanitizedSource.format === 'webp')
      );
    const prompt = buildPostGenPassPrompt(passType);

    let compositeOutputBuf: Buffer;

    if (isFaceCropPass(passType)) {
      if (!faceBox) {
        throw new Error(`Face bounding box is required for ${passType}`);
      }

      const cropRect = computePaddedFaceCropRect(
        faceBox,
        origWidth,
        origHeight,
        getCropMarginFactor(passType)
      );

      const cropPngBuf = await sharpSemaphore.run(() =>
        sharp(sanitizedSource.buffer).extract(cropRect).png().toBuffer()
      );
      const cropDataUri = bufferToDataUri(cropPngBuf, 'image/png');
      const aspectRatio = resolveCropAspectRatio(
        cropRect.width,
        cropRect.height
      );

      let inputImages: string | string[] = cropDataUri;
      if (passType === 'expression_swap') {
        if (!avatarId || !expressionPhotoId) {
          throw new Error(
            'Avatar and expression photo are required for expression_swap'
          );
        }
        const exprDataUri =
          await getFaceAvatarService().resolveSinglePhotoDataUri(
            userId,
            avatarId,
            expressionPhotoId
          );
        inputImages = [cropDataUri, exprDataUri];
      }

      const urls = await getPolishEditBreaker().fire(
        inputImages,
        prompt,
        modelId,
        aspectRatio,
        '1K'
      );
      const firstUrl = urls[0];
      if (!firstUrl) {
        throw new Error('AI provider returned no edited image');
      }

      const aiRawBuf = await decodeImageInputToBuffer(firstUrl);
      const aiSanitized = await sanitizeRasterImageBuffer(aiRawBuf, {
        maxDimension: 2048,
        semaphore: sharpSemaphore,
      });

      const maskSvg = buildFeatheredOvalMaskSvg(
        cropRect.width,
        cropRect.height
      );
      const maskBuf = Buffer.from(maskSvg, 'utf8');

      const maskedPatchBuf = await sharpSemaphore.run(() =>
        sharp(aiSanitized.buffer)
          .resize(cropRect.width, cropRect.height, { fit: 'fill' })
          .ensureAlpha()
          .composite([{ input: maskBuf, blend: 'dest-in' }])
          .png()
          .toBuffer()
      );

      compositeOutputBuf = await sharpSemaphore.run(() => {
        const base = sharp(sanitizedSource.buffer)
          .ensureAlpha()
          .composite([
            {
              input: maskedPatchBuf,
              left: cropRect.left,
              top: cropRect.top,
              blend: 'over',
            },
          ]);
        return shouldKeepAlpha
          ? base.png({ compressionLevel: 9 }).toBuffer()
          : base.jpeg({ quality: 92, chromaSubsampling: '4:4:4' }).toBuffer();
      });
    } else {
      if (preserveAlpha) {
        throw new Error(
          'Match Scene Lighting cannot preserve transparent cutout alpha.'
        );
      }
      const fullDataUri = bufferToDataUri(
        sanitizedSource.buffer,
        sanitizedSource.mimeType
      );
      const aspectRatio = resolveCropAspectRatio(origWidth, origHeight);
      const urls = await getPolishEditBreaker().fire(
        fullDataUri,
        prompt,
        modelId,
        aspectRatio,
        '2K'
      );
      const firstUrl = urls[0];
      if (!firstUrl) {
        throw new Error('AI provider returned no relit image');
      }

      const aiRawBuf = await decodeImageInputToBuffer(firstUrl);
      const aiSanitized = await sanitizeRasterImageBuffer(aiRawBuf, {
        maxDimension: 2048,
        semaphore: sharpSemaphore,
      });

      compositeOutputBuf = await sharpSemaphore.run(() =>
        sharp(aiSanitized.buffer)
          .resize(origWidth, origHeight, { fit: 'fill' })
          .jpeg({ quality: 92, chromaSubsampling: '4:4:4' })
          .toBuffer()
      );
    }

    const subscription = await getCurrentSubscription(userId);
    const needsWatermark = shouldApplyWatermarkForSubscription(subscription);
    const finalBuf = needsWatermark
      ? await applyFreemiumWatermark(compositeOutputBuf)
      : compositeOutputBuf;

    const cloudinary = getCloudinaryProvider();
    const upload = await cloudinary.uploadFromBuffer(finalBuf, {
      folder: 'thumpiks/postgen-polish',
      publicId: `polish-${passType}-${uuidv4()}`,
      allowedFormats: ['jpg', 'png', 'webp'],
    });
    if (
      !upload?.secureUrl ||
      !upload.secureUrl.startsWith('https://') ||
      ('success' in upload &&
        (upload as { success?: boolean }).success === false)
    ) {
      throw new Error('Failed to upload polished image to storage');
    }
    uploadedPublicId = upload.publicId;
    uploadedSecureUrl = upload.secureUrl;
  } catch (err) {
    const msg =
      err instanceof Error ? err.message : 'AI Studio Pass processing failed';
    logger.warn('PostGenPolishQueue: Job failed; settling with refund', {
      jobId,
      userId,
      passType,
      error: msg,
    });
    await service.settleFailed(jobId, msg);
    await cleanupTempSource();
    return;
  }

  try {
    let outcome: {
      job: { status: string; resultUrl: string | null } | null;
      settled: boolean;
    };
    try {
      outcome = await service.settleCompleted(jobId, {
        resultUrl: uploadedSecureUrl,
        resultWidth: origWidth,
        resultHeight: origHeight,
      });
    } catch {
      outcome = await service.settleCompleted(jobId, {
        resultUrl: uploadedSecureUrl,
        resultWidth: origWidth,
        resultHeight: origHeight,
      });
    }

    // Only delete the uploaded asset if the DB row does NOT point to THIS uploadedSecureUrl
    // (protects against the case where attempt 1 committed before dropping its response and
    // attempt 2 saw status === 'completed' with settled: false).
    const rowUsesThisUrl =
      outcome.job?.status === 'completed' &&
      outcome.job.resultUrl === uploadedSecureUrl;
    if (!outcome.settled && !rowUsesThisUrl && uploadedPublicId) {
      await getCloudinaryProvider()
        .delete(uploadedPublicId, { invalidate: true })
        .catch(() => undefined);
    }
  } catch (settleErr) {
    // Both completion updates failed so no DB row points to uploadedPublicId — delete it now
    // to prevent permanent orphaned storage before the sweeper later refunds the job.
    if (uploadedPublicId) {
      await getCloudinaryProvider()
        .delete(uploadedPublicId, { invalidate: true })
        .catch(() => undefined);
    }
    logger.error(
      'PostGenPolishQueue: Uploaded output succeeded but settleCompleted failed after retry; cleaned up orphan upload',
      settleErr instanceof Error ? settleErr : new Error(String(settleErr)),
      { jobId, userId, uploadedPublicId }
    );
  } finally {
    await cleanupTempSource();
  }
}

export class PostGenPolishQueueService implements PostGenPolishQueueLike {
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

  async enqueue(payload: PostGenPolishQueuePayload): Promise<void> {
    if (!this.queue) {
      throw new Error('Post-gen polish queue not initialized');
    }
    await this.queue.add('postgen-polish-pass', payload, {
      jobId: payload.jobId,
      removeOnComplete: true,
      removeOnFail: true,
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
        removeOnComplete: true,
        removeOnFail: true,
      },
    });

    this.queue.on('error', err => {
      logger.error(
        'PostGenPolishQueue: Queue error',
        err instanceof Error ? err : new Error(String(err))
      );
    });

    this.worker = new Worker(
      QUEUE_NAME,
      async (job: Job<PostGenPolishQueuePayload>) => {
        await processPostGenPolishJob(job.data);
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
      logger.warn('PostGenPolishQueue: Worker job failed; settling', {
        jobId: job.data.jobId,
        error: err?.message ?? 'Worker failed',
      });
      if (job.data.tempSourcePublicId) {
        void getCloudinaryProvider()
          .delete(job.data.tempSourcePublicId, { invalidate: true })
          .catch(() => undefined);
      }
      void getPostGenPolishService()
        .settleFailed(job.data.jobId, err?.message ?? 'Worker failed')
        .catch(() => undefined);
    });

    this.worker.on('error', err => {
      logger.error(
        'PostGenPolishQueue: Worker error',
        err instanceof Error ? err : new Error(String(err))
      );
    });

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
      const stale = await repo.findStaleActivePolishJobs(staleBefore);
      const service = getPostGenPolishService();
      for (const entry of stale) {
        if (this.queue) {
          let bullState: string;
          try {
            bullState = await this.queue.getJobState(entry.id);
          } catch {
            // Transient Redis/BullMQ lookup failure — skip instead of falsely refunding live work
            continue;
          }
          if (BULLMQ_QUEUED_STATES.has(bullState)) {
            continue;
          }
          if (
            bullState === 'active' &&
            now - entry.updatedAt.getTime() < HARD_ACTIVE_JOB_AGE_MS
          ) {
            continue;
          }
        }
        const row = await repo.findPolishJobById(entry.id).catch(() => null);
        const stored = row ? parseStoredPolishPayload(row.payloadJson) : null;
        if (stored?.tempSourcePublicId) {
          await getCloudinaryProvider()
            .delete(stored.tempSourcePublicId, { invalidate: true })
            .catch(() => undefined);
        }
        await service.settleFailed(
          entry.id,
          'Job timed out — credits refunded'
        );
      }
    } catch (err) {
      logger.warn('PostGenPolishQueue: Stale sweep failed', {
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
    if (editBreaker) {
      editBreaker.shutdown();
      editBreaker = null;
    }
  }
}

let queueInstance: PostGenPolishQueueService | null = null;

export function getPostGenPolishQueue(): PostGenPolishQueueService {
  queueInstance ??= new PostGenPolishQueueService();
  return queueInstance;
}
