import crypto from 'crypto';
import type { FacePolishJob, Prisma } from '@prisma/client';
import { logger } from '../../utils/logger';
import { getPrisma } from '../../utils/prisma-factory';
import {
  deductCreditsWithReceipt,
  refundPartialCredits,
  type CreditDeductionReceipt,
} from '../credit/credit.service';
import { getCloudinaryProvider } from '../storage/cloudinary.provider';
import {
  buildTierAPIResponse,
  getCreditCostForTier,
  resolveModelFromTier,
} from '../thumbnail/model-tiers.config';
import { sanitizeRasterImageBuffer } from '../../utils/sharp-semaphore.util';
import { FaceAvatarRepository } from './face-avatar.repository';
import { decodeBase64DataUri } from './face-avatar.service';
import type {
  NormalizedFaceBox,
  PostGenPassType,
} from './post-gen-polish.pure';
import type { ExpressionPackTier } from './schemas';
import {
  FaceAvatarConflictError,
  FaceAvatarError,
  FaceAvatarNotFoundError,
  FaceAvatarValidationError,
} from './types';

export type PostGenPolishJobStatus =
  | 'queued'
  | 'processing'
  | 'completed'
  | 'failed';

export interface PostGenPolishStoredPayload {
  receipt: CreditDeductionReceipt;
  modelLabel?: string | null;
  faceBox?: NormalizedFaceBox | null;
  expressionPhotoId?: string | null;
  requestHash?: string | null;
  preserveAlpha?: boolean;
  tempSourcePublicId?: string | null;
}

export interface PublicPostGenPolishJob {
  id: string;
  avatarId: string | null;
  passType: PostGenPassType;
  tier: ExpressionPackTier;
  status: PostGenPolishJobStatus;
  modelLabel: string | null;
  resultUrl: string | null;
  resultWidth: number | null;
  resultHeight: number | null;
  creditsReserved: number;
  creditsRefunded: number;
  errorMessage: string | null;
  createdAt: Date;
  updatedAt: Date;
}

export interface PostGenPolishQueuePayload {
  jobId: string;
  userId: string;
  avatarId: string | null;
  passType: PostGenPassType;
  tier: ExpressionPackTier;
  sourceImage: string;
  tempSourcePublicId?: string | null;
  preserveAlpha?: boolean;
  faceBox: NormalizedFaceBox | null;
  expressionPhotoId: string | null;
}

export interface PostGenPolishQueueLike {
  isReady(): boolean;
  getWaitingCount(): Promise<number>;
  enqueue(payload: PostGenPolishQueuePayload): Promise<void>;
}

export interface PostGenPolishServiceDeps {
  repository?: FaceAvatarRepository | undefined;
  deductCredits?: typeof deductCreditsWithReceipt | undefined;
  refundPartial?: typeof refundPartialCredits | undefined;
  getQueue?: (() => PostGenPolishQueueLike) | undefined;
  maxQueueSize?: number | undefined;
}

export interface StartPostGenPolishParams {
  userId: string;
  sourceImage: string;
  passType: PostGenPassType;
  tier: ExpressionPackTier;
  faceBox?: NormalizedFaceBox | null | undefined;
  avatarId?: string | null | undefined;
  expressionPhotoId?: string | null | undefined;
  preserveAlpha?: boolean | undefined;
  idempotencyKey?: string | null | undefined;
}

const DEFAULT_MAX_QUEUE_SIZE =
  Number(process.env.POSTGEN_POLISH_MAX_QUEUE_SIZE) || 100;
const HTTP_PAYMENT_REQUIRED = 402;
const HTTP_SERVICE_UNAVAILABLE = 503;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export function parseStoredPolishPayload(
  raw: unknown
): PostGenPolishStoredPayload | null {
  if (!isRecord(raw) || !isRecord(raw.receipt)) {
    return null;
  }
  const faceBox = isRecord(raw.faceBox)
    ? ({
        x: Number(raw.faceBox.x),
        y: Number(raw.faceBox.y),
        width: Number(raw.faceBox.width),
        height: Number(raw.faceBox.height),
      } as NormalizedFaceBox)
    : null;
  return {
    receipt: raw.receipt as unknown as CreditDeductionReceipt,
    modelLabel: typeof raw.modelLabel === 'string' ? raw.modelLabel : null,
    faceBox,
    expressionPhotoId:
      typeof raw.expressionPhotoId === 'string' ? raw.expressionPhotoId : null,
    requestHash: typeof raw.requestHash === 'string' ? raw.requestHash : null,
    preserveAlpha: Boolean(raw.preserveAlpha),
    tempSourcePublicId:
      typeof raw.tempSourcePublicId === 'string'
        ? raw.tempSourcePublicId
        : null,
  };
}

function computeRequestHash(params: StartPostGenPolishParams): string {
  const sourceHash = crypto
    .createHash('sha256')
    .update(params.sourceImage)
    .digest('hex');
  return crypto
    .createHash('sha256')
    .update(
      JSON.stringify({
        passType: params.passType,
        tier: params.tier,
        faceBox: params.faceBox ?? null,
        avatarId: params.avatarId ?? null,
        expressionPhotoId: params.expressionPhotoId ?? null,
        preserveAlpha: Boolean(params.preserveAlpha),
        sourceHash,
      })
    )
    .digest('hex');
}

function isPrismaUniqueConstraintError(err: unknown): boolean {
  return (
    typeof err === 'object' &&
    err !== null &&
    'code' in err &&
    (err as { code?: unknown }).code === 'P2002'
  );
}

export function serializePolishJob(job: FacePolishJob): PublicPostGenPolishJob {
  const stored = parseStoredPolishPayload(job.payloadJson);
  return {
    id: job.id,
    avatarId: job.avatarId,
    passType: job.passType as PostGenPassType,
    tier: job.tier === 'standard' ? 'standard' : 'pro',
    status: job.status as PostGenPolishJobStatus,
    modelLabel: stored?.modelLabel ?? null,
    resultUrl: job.resultUrl,
    resultWidth: job.resultWidth,
    resultHeight: job.resultHeight,
    creditsReserved: job.creditsReserved,
    creditsRefunded: job.creditsRefunded,
    errorMessage: job.errorMessage,
    createdAt: job.createdAt,
    updatedAt: job.updatedAt,
  };
}

function defaultGetQueue(): PostGenPolishQueueLike {
  // Lazy require to avoid circular import between service and worker
  // eslint-disable-next-line @typescript-eslint/no-var-requires
  const mod =
    require('./post-gen-polish.worker') as typeof import('./post-gen-polish.worker');
  return mod.getPostGenPolishQueue();
}

export class PostGenPolishService {
  private repository: FaceAvatarRepository | undefined;
  private readonly deductCredits: typeof deductCreditsWithReceipt;
  private readonly refundPartial: typeof refundPartialCredits;
  private readonly getQueue: () => PostGenPolishQueueLike;
  private readonly maxQueueSize: number;

  constructor(deps: PostGenPolishServiceDeps = {}) {
    this.repository = deps.repository;
    this.deductCredits = deps.deductCredits ?? deductCreditsWithReceipt;
    this.refundPartial = deps.refundPartial ?? refundPartialCredits;
    this.getQueue = deps.getQueue ?? defaultGetQueue;
    this.maxQueueSize = Math.max(
      1,
      deps.maxQueueSize ?? DEFAULT_MAX_QUEUE_SIZE
    );
  }

  private getRepository(): FaceAvatarRepository {
    this.repository ??= new FaceAvatarRepository();
    return this.repository;
  }

  private resolveTierModelLabel(tier: ExpressionPackTier): string {
    const fallback = tier === 'pro' ? 'Nano Banana 3' : 'Seedream 5.5';
    try {
      const api = buildTierAPIResponse(true);
      const found = api.tiers.generate.tiers.find(t => t.id === tier);
      return found?.modelLabel ?? fallback;
    } catch {
      return fallback;
    }
  }

  private async assertQueueReadyAndCapacity(): Promise<PostGenPolishQueueLike> {
    const queue = this.getQueue();
    if (!queue.isReady()) {
      throw new FaceAvatarError(
        'AI Studio Passes service is temporarily unavailable. Please try again shortly.',
        HTTP_SERVICE_UNAVAILABLE,
        'POSTGEN_POLISH_QUEUE_UNAVAILABLE'
      );
    }
    const waiting = await queue.getWaitingCount();
    if (waiting >= this.maxQueueSize) {
      throw new FaceAvatarError(
        'AI Studio Passes queue is full. Please retry shortly.',
        HTTP_SERVICE_UNAVAILABLE,
        'QUEUE_OVERLOADED'
      );
    }
    return queue;
  }

  async startPass(
    params: StartPostGenPolishParams
  ): Promise<PublicPostGenPolishJob> {
    const repo = this.getRepository();
    const requestHash = computeRequestHash(params);
    const idempotencyKey =
      typeof params.idempotencyKey === 'string' &&
      params.idempotencyKey.trim().length > 0
        ? params.idempotencyKey.trim().slice(0, 128)
        : null;

    // 1. Idempotency replay BEFORE credit reservation (bound to request fingerprint)
    if (idempotencyKey) {
      const existing = await repo.findPolishJobByIdempotencyKey(
        params.userId,
        idempotencyKey
      );
      if (existing) {
        const storedExisting = parseStoredPolishPayload(existing.payloadJson);
        if (
          storedExisting?.requestHash &&
          storedExisting.requestHash !== requestHash
        ) {
          throw new FaceAvatarConflictError(
            'Idempotency-Key was already used with a different AI Studio Pass request.',
            'IDEMPOTENCY_KEY_REUSED_WITH_DIFFERENT_PAYLOAD'
          );
        }
        return serializePolishJob(existing);
      }
    }

    // 2. Ownership check upfront (zero cross-tenant IDOR / FK oracle across ALL pass types)
    if (params.passType !== 'expression_swap' && params.expressionPhotoId) {
      throw new FaceAvatarValidationError(
        'expressionPhotoId is only valid for Swap Expression.'
      );
    }
    if (params.avatarId) {
      const avatar = await repo.findByIdForUser(params.avatarId, params.userId);
      if (!avatar) {
        throw new FaceAvatarNotFoundError('Face avatar not found');
      }
    }
    if (params.passType === 'expression_swap') {
      if (!params.avatarId || !params.expressionPhotoId) {
        throw new FaceAvatarValidationError(
          'Select an avatar and expression photo for Swap Expression.'
        );
      }
      const photo = await repo.findPhotoTripleBound(
        params.expressionPhotoId,
        params.avatarId,
        params.userId
      );
      if (!photo) {
        throw new FaceAvatarNotFoundError(
          'Expression reference photo not found'
        );
      }
    }

    if (params.passType === 'relight' && params.preserveAlpha) {
      throw new FaceAvatarValidationError(
        'Match Scene Lighting requires an opaque image and cannot preserve transparent cutout alpha.'
      );
    }

    // 3. Queue availability & backpressure check
    const queue = await this.assertQueueReadyAndCapacity();

    // 4. Resolve model & credit cost from single source of truth
    const modelId = resolveModelFromTier(params.tier, 'generate');
    if (!modelId) {
      throw new FaceAvatarError(
        `Model tier "${params.tier}" is temporarily unavailable.`,
        HTTP_SERVICE_UNAVAILABLE,
        'MODEL_TIER_UNAVAILABLE'
      );
    }
    const creditCost = getCreditCostForTier(params.tier, 'generate');
    if (!Number.isFinite(creditCost) || creditCost <= 0) {
      throw new FaceAvatarError(
        'Unable to determine credit cost for AI Studio Pass.',
        HTTP_SERVICE_UNAVAILABLE,
        'CREDIT_COST_UNAVAILABLE'
      );
    }
    const modelLabel = this.resolveTierModelLabel(params.tier);

    // 5. Offload data: URI sources to ephemeral Cloudinary so multi-MB base64 NEVER sits in Redis
    const jobId = crypto.randomUUID();
    let queueSourceUrl = params.sourceImage;
    let tempSourcePublicId: string | null = null;
    if (params.sourceImage.startsWith('data:')) {
      const decoded = decodeBase64DataUri(params.sourceImage);
      const sanitized = await sanitizeRasterImageBuffer(decoded, {
        maxDimension: 2048,
      });
      const tmpUpload = await getCloudinaryProvider().uploadFromBuffer(
        sanitized.buffer,
        {
          folder: 'thumpiks/postgen-polish-tmp',
          publicId: `tmp-${jobId}`,
          allowedFormats: ['jpg', 'png', 'webp'],
        }
      );
      if (!tmpUpload?.secureUrl?.startsWith('https://')) {
        throw new FaceAvatarError(
          'Failed to stage source image for AI Studio Pass.',
          HTTP_SERVICE_UNAVAILABLE,
          'POSTGEN_SOURCE_STAGE_FAILED'
        );
      }
      queueSourceUrl = tmpUpload.secureUrl;
      tempSourcePublicId = tmpUpload.publicId;
    }

    const cleanupTempSource = async () => {
      if (!tempSourcePublicId) return;
      await getCloudinaryProvider()
        .delete(tempSourcePublicId, { invalidate: true })
        .catch(() => undefined);
    };

    // 6. Atomic credit reservation + FacePolishJob insert inside one DB transaction
    let created: FacePolishJob | null = null;
    let receipt: CreditDeductionReceipt | null;
    try {
      receipt = await this.deductCredits(
        params.userId,
        creditCost,
        `AI Studio Pass: ${params.passType} (${params.tier})`,
        undefined,
        {
          onBeforeCommit: async (tx, builtReceipt) => {
            const payloadJson: PostGenPolishStoredPayload = {
              receipt: builtReceipt,
              modelLabel,
              faceBox: params.faceBox ?? null,
              expressionPhotoId: params.expressionPhotoId ?? null,
              requestHash,
              preserveAlpha: Boolean(params.preserveAlpha),
              tempSourcePublicId,
            };
            created = await repo.createPolishJob(
              {
                id: jobId,
                userId: params.userId,
                avatarId: params.avatarId ?? null,
                idempotencyKey,
                passType: params.passType,
                tier: params.tier,
                status: 'queued',
                payloadJson: payloadJson as unknown as Prisma.InputJsonValue,
                creditsReserved: creditCost,
              },
              tx
            );
          },
        }
      );
    } catch (dbErr) {
      await cleanupTempSource();
      if (idempotencyKey && isPrismaUniqueConstraintError(dbErr)) {
        const winner = await repo.findPolishJobByIdempotencyKey(
          params.userId,
          idempotencyKey
        );
        if (winner) {
          const winnerStored = parseStoredPolishPayload(winner.payloadJson);
          if (
            winnerStored?.requestHash &&
            winnerStored.requestHash !== requestHash
          ) {
            throw new FaceAvatarConflictError(
              'Idempotency-Key was already used with a different AI Studio Pass request.',
              'IDEMPOTENCY_KEY_REUSED_WITH_DIFFERENT_PAYLOAD'
            );
          }
          return serializePolishJob(winner);
        }
      }
      if (
        dbErr instanceof Error &&
        dbErr.message.includes('No subscription found')
      ) {
        throw new FaceAvatarError(
          'Insufficient credits for this AI Studio Pass.',
          HTTP_PAYMENT_REQUIRED,
          'INSUFFICIENT_CREDITS'
        );
      }
      throw dbErr;
    }

    if (!receipt || !created) {
      await cleanupTempSource();
      throw new FaceAvatarError(
        'Insufficient credits for this AI Studio Pass.',
        HTTP_PAYMENT_REQUIRED,
        'INSUFFICIENT_CREDITS'
      );
    }

    const createdJob: FacePolishJob = created;

    // 7. Enqueue BullMQ job (HTTPS reference only, NEVER raw multi-MB base64!)
    try {
      await queue.enqueue({
        jobId: createdJob.id,
        userId: params.userId,
        avatarId: params.avatarId ?? null,
        passType: params.passType,
        tier: params.tier,
        sourceImage: queueSourceUrl,
        tempSourcePublicId,
        preserveAlpha: Boolean(params.preserveAlpha),
        faceBox: params.faceBox ?? null,
        expressionPhotoId: params.expressionPhotoId ?? null,
      });
    } catch (enqueueErr) {
      await cleanupTempSource();
      const errMsg =
        enqueueErr instanceof Error
          ? enqueueErr.message
          : 'Failed to enqueue AI Studio Pass';
      const settled = await this.settleFailed(createdJob.id, errMsg);
      const refundConfirmed =
        settled?.status === 'failed' &&
        settled.creditsRefunded === createdJob.creditsReserved;
      if (!refundConfirmed) {
        logger.error(
          'PostGenPolish: Enqueue failed and immediate refund did not confirm; awaiting sweeper',
          undefined,
          { jobId: createdJob.id, userId: params.userId }
        );
      }
      throw new FaceAvatarError(
        refundConfirmed
          ? 'Unable to queue AI Studio Pass. Credits have been refunded.'
          : 'Unable to queue AI Studio Pass. Refund settlement is pending automatically.',
        HTTP_SERVICE_UNAVAILABLE,
        'POSTGEN_POLISH_ENQUEUE_FAILED'
      );
    }

    return serializePolishJob(createdJob);
  }

  async getJob(userId: string, jobId: string): Promise<PublicPostGenPolishJob> {
    const job = await this.getRepository().findPolishJobByIdForUser(
      jobId,
      userId
    );
    if (!job) {
      throw new FaceAvatarNotFoundError('AI Studio Pass job not found');
    }
    return serializePolishJob(job);
  }

  async settleCompleted(
    jobId: string,
    result: { resultUrl: string; resultWidth: number; resultHeight: number }
  ): Promise<{ job: PublicPostGenPolishJob | null; settled: boolean }> {
    const { job, settled } =
      await this.getRepository().settlePolishJobAtomically(jobId, {
        status: 'completed',
        resultUrl: result.resultUrl,
        resultWidth: result.resultWidth,
        resultHeight: result.resultHeight,
        creditsRefunded: 0,
        errorMessage: null,
      });
    return { job: job ? serializePolishJob(job) : null, settled };
  }

  /**
   * Single-shot failure settlement with atomic LIFO credit refund.
   * Uses a Postgres row lock (`FOR UPDATE`) inside the refund's `onBeforeCommit`
   * hook so concurrent retries/sweepers can NEVER double-refund.
   */
  async settleFailed(
    jobId: string,
    errorMessage: string
  ): Promise<PublicPostGenPolishJob | null> {
    const repo = this.getRepository();
    const snapshot = await repo.findPolishJobById(jobId);
    if (!snapshot) return null;
    if (snapshot.status !== 'queued' && snapshot.status !== 'processing') {
      return serializePolishJob(snapshot);
    }

    const stored = parseStoredPolishPayload(snapshot.payloadJson);
    const refundAmount = snapshot.creditsReserved;
    const cleanMsg = errorMessage.slice(0, 300);

    if (refundAmount <= 0 || !stored?.receipt) {
      const { job: settled } = await repo.settlePolishJobAtomically(jobId, {
        status: 'failed',
        creditsRefunded: 0,
        errorMessage: cleanMsg,
      });
      return settled ? serializePolishJob(settled) : null;
    }

    class AlreadySettledError extends Error {
      constructor() {
        super('PostGenPolish job already settled');
      }
    }

    let settledRow: FacePolishJob | null = null;
    let alreadySettledRow: FacePolishJob | null = null;
    let sawAlreadySettled = false;

    try {
      const refunded = await this.refundPartial(
        snapshot.userId,
        refundAmount,
        `AI Studio Pass failed refund (${snapshot.passType})`,
        stored.receipt,
        {
          onBeforeCommit: async tx => {
            const locked = await repo.lockPolishJobForSettlement(jobId, tx);
            if (!locked) {
              sawAlreadySettled = true;
              throw new AlreadySettledError();
            }
            if (locked.status !== 'queued' && locked.status !== 'processing') {
              alreadySettledRow = locked;
              sawAlreadySettled = true;
              throw new AlreadySettledError();
            }
            settledRow = await repo.updatePolishJobState(
              jobId,
              {
                status: 'failed',
                creditsRefunded: refundAmount,
                errorMessage: cleanMsg,
              },
              tx
            );
          },
        }
      );

      if (settledRow) {
        return serializePolishJob(settledRow);
      }
      if (sawAlreadySettled) {
        return alreadySettledRow ? serializePolishJob(alreadySettledRow) : null;
      }
      if (refunded) {
        // Idempotent duplicate refund returned true without invoking onBeforeCommit
        const reconciled = await getPrisma().$transaction(async tx => {
          const locked = await repo.lockPolishJobForSettlement(jobId, tx);
          if (!locked) return null;
          if (locked.status !== 'queued' && locked.status !== 'processing') {
            return locked;
          }
          return repo.updatePolishJobState(
            jobId,
            {
              status: 'failed',
              creditsRefunded: locked.creditsReserved,
              errorMessage: cleanMsg,
            },
            tx
          );
        });
        return reconciled ? serializePolishJob(reconciled) : null;
      }

      logger.error(
        'PostGenPolish credit refund returned false; leaving job active for sweeper retry',
        undefined,
        { jobId, userId: snapshot.userId, refundAmount }
      );
      return null;
    } catch (err) {
      if (err instanceof AlreadySettledError) {
        return alreadySettledRow ? serializePolishJob(alreadySettledRow) : null;
      }
      logger.error(
        'PostGenPolish failed to settle job with atomic refund',
        err instanceof Error ? err : new Error(String(err)),
        { jobId, userId: snapshot.userId, refundAmount }
      );
      return null;
    }
  }
}

let instance: PostGenPolishService | null = null;

export function getPostGenPolishService(): PostGenPolishService {
  instance ??= new PostGenPolishService();
  return instance;
}

export function setPostGenPolishServiceForTest(
  service: PostGenPolishService | null
): void {
  instance = service;
}
