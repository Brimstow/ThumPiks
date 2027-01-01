import crypto from 'crypto';
import type { FaceExpressionJob, Prisma } from '@prisma/client';
import { logger } from '../../utils/logger';
import { getPrisma } from '../../utils/prisma-factory';
import {
  deductCreditsWithReceipt,
  refundPartialCredits,
  type CreditDeductionReceipt,
} from '../credit/credit.service';
import {
  getFaceAvatarEntitlements,
  isPaidSubscriptionActive,
  type FaceAvatarEntitlements,
} from '../subscription/subscription.config';
import { getCurrentSubscription } from '../subscription/subscription.service';
import {
  buildTierAPIResponse,
  getCreditCostForTier,
  resolveModelFromTier,
} from '../thumbnail/model-tiers.config';
import {
  computeFailedSlotRefund,
  computeFinalJobStatus,
  createCustomSlot,
  createInitialSlots,
  EXPRESSION_PACK_REACTIONS,
  isExpressionPackReaction,
  type ExpressionPackJobStatus,
  type ExpressionPackReaction,
  type ExpressionPackSlot,
} from './expression-pack.pure';
import {
  assertPhotoCapNotReached,
  isPhotoActiveReference,
  sanitizeExpressionCue,
} from './face-avatar.pure';
import {
  buildPhotoVariantPrompt,
  resolvePhotoVariantLabel,
  screenCustomVariantCue,
  type HairColorSwatch,
  type PhotoVariantPreset,
} from './photo-variant.pure';
import { FaceAvatarRepository } from './face-avatar.repository';
import type { ExpressionPackTier } from './schemas';
import {
  FaceAvatarConflictError,
  FaceAvatarError,
  FaceAvatarLimitError,
  FaceAvatarNotFoundError,
  FaceAvatarValidationError,
  MAX_GALLERY_PHOTOS_PER_AVATAR,
  type PhotoPool,
} from './types';

export type ExpressionJobKind = 'expression_pack' | 'photo_variant';

export interface ExpressionJobStoredPayload {
  slots: ExpressionPackSlot[];
  receipt: CreditDeductionReceipt;
  tier: ExpressionPackTier;
  slotCreditCost: number;
  replacePhotoId?: string | null;
  modelLabel?: string | null;
  jobKind?: ExpressionJobKind;
  sourcePhotoId?: string | null;
  targetPool?: PhotoPool;
  variantPrompt?: string | null;
}

export interface PublicExpressionPackJob {
  id: string;
  avatarId: string;
  status: ExpressionPackJobStatus;
  slots: ExpressionPackSlot[];
  creditsReserved: number;
  creditsRefunded: number;
  createdAt: Date;
  updatedAt: Date;
}

export interface ExpressionPackQueueLike {
  isReady(): boolean;
  getWaitingCount(): Promise<number>;
  enqueue(payload: {
    jobId: string;
    avatarId: string;
    userId: string;
    tier: ExpressionPackTier;
  }): Promise<void>;
}

export interface ExpressionPackServiceDeps {
  repository?: FaceAvatarRepository | undefined;
  getEntitlements?:
    | ((userId: string) => Promise<FaceAvatarEntitlements>)
    | undefined;
  deductCredits?: typeof deductCreditsWithReceipt | undefined;
  refundPartial?: typeof refundPartialCredits | undefined;
  getQueue?: (() => ExpressionPackQueueLike) | undefined;
  maxQueueSize?: number | undefined;
}

const DEFAULT_MAX_QUEUE_SIZE =
  Number(process.env.EXPRESSION_PACK_MAX_QUEUE_SIZE) || 100;
const HTTP_PAYMENT_REQUIRED = 402;
const HTTP_SERVICE_UNAVAILABLE = 503;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export function parseStoredJobPayload(
  raw: unknown
): ExpressionJobStoredPayload | null {
  if (!isRecord(raw) || !Array.isArray(raw.slots) || !isRecord(raw.receipt)) {
    return null;
  }
  const tier: ExpressionPackTier =
    raw.tier === 'standard' || raw.tier === 'pro' ? raw.tier : 'pro';
  const slotCreditCost =
    typeof raw.slotCreditCost === 'number' &&
    Number.isFinite(raw.slotCreditCost)
      ? raw.slotCreditCost
      : 0;
  return {
    slots: raw.slots as ExpressionPackSlot[],
    receipt: raw.receipt as unknown as CreditDeductionReceipt,
    tier,
    slotCreditCost,
    replacePhotoId:
      typeof raw.replacePhotoId === 'string' ? raw.replacePhotoId : null,
    modelLabel: typeof raw.modelLabel === 'string' ? raw.modelLabel : null,
    jobKind:
      raw.jobKind === 'photo_variant' ? 'photo_variant' : 'expression_pack',
    sourcePhotoId:
      typeof raw.sourcePhotoId === 'string' ? raw.sourcePhotoId : null,
    targetPool: raw.targetPool === 'reference' ? 'reference' : 'gallery',
    variantPrompt:
      typeof raw.variantPrompt === 'string' ? raw.variantPrompt : null,
  };
}

export function serializeExpressionJob(
  job: FaceExpressionJob
): PublicExpressionPackJob {
  const stored = parseStoredJobPayload(job.slotsJson);
  return {
    id: job.id,
    avatarId: job.avatarId,
    status: job.status as ExpressionPackJobStatus,
    slots: stored ? stored.slots : [],
    creditsReserved: job.creditsReserved,
    creditsRefunded: job.creditsRefunded,
    createdAt: job.createdAt,
    updatedAt: job.updatedAt,
  };
}

async function defaultGetEntitlements(
  userId: string
): Promise<FaceAvatarEntitlements> {
  const sub = await getCurrentSubscription(userId);
  const isPaidActive = sub ? isPaidSubscriptionActive(sub) : false;
  return getFaceAvatarEntitlements(sub?.planType, isPaidActive);
}

function defaultGetQueue(): ExpressionPackQueueLike {
  // Lazy require to avoid circular import between service and worker
  // eslint-disable-next-line @typescript-eslint/no-var-requires
  const mod =
    require('./expression-pack.worker') as typeof import('./expression-pack.worker');
  return mod.getExpressionPackQueue();
}

export class ExpressionPackService {
  private repository: FaceAvatarRepository | undefined;
  private readonly getEntitlements: (
    userId: string
  ) => Promise<FaceAvatarEntitlements>;
  private readonly deductCredits: typeof deductCreditsWithReceipt;
  private readonly refundPartial: typeof refundPartialCredits;
  private readonly getQueue: () => ExpressionPackQueueLike;
  private readonly maxQueueSize: number;

  constructor(deps: ExpressionPackServiceDeps = {}) {
    this.repository = deps.repository;
    this.getEntitlements = deps.getEntitlements ?? defaultGetEntitlements;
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

  private async assertStarterEntitlement(userId: string): Promise<void> {
    const ent = await this.getEntitlements(userId);
    if (!ent.expressionPackEnabled) {
      throw new FaceAvatarLimitError(
        'The 6-Reaction Expression Pack requires a Starter, Creator Pro, or Ultra Pro plan.',
        'EXPRESSION_PACK_UPGRADE_REQUIRED'
      );
    }
  }

  private async assertQueueReadyAndCapacity(): Promise<ExpressionPackQueueLike> {
    const queue = this.getQueue();
    if (!queue.isReady()) {
      throw new FaceAvatarError(
        'Expression pack service is temporarily unavailable. Please try again shortly.',
        HTTP_SERVICE_UNAVAILABLE,
        'EXPRESSION_PACK_QUEUE_UNAVAILABLE'
      );
    }
    const waiting = await queue.getWaitingCount();
    if (waiting >= this.maxQueueSize) {
      throw new FaceAvatarError(
        'Expression pack queue is full. Please retry shortly.',
        HTTP_SERVICE_UNAVAILABLE,
        'QUEUE_OVERLOADED'
      );
    }
    return queue;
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

  private async createAndEnqueueJob(params: {
    userId: string;
    avatarId: string;
    tier: ExpressionPackTier;
    slots: ExpressionPackSlot[];
    idempotencyKey?: string | null;
    replacePhotoId?: string | null;
    description: string;
    jobKind?: ExpressionJobKind;
    sourcePhotoId?: string | null;
    targetPool?: PhotoPool;
    variantPrompt?: string | null;
  }): Promise<PublicExpressionPackJob> {
    const repo = this.getRepository();
    const targetPool: PhotoPool = params.targetPool ?? 'gallery';

    if (params.idempotencyKey) {
      const existingByKey = await repo.findExpressionJobByIdempotencyKey(
        params.userId,
        params.idempotencyKey
      );
      if (existingByKey) {
        return serializeExpressionJob(existingByKey);
      }
    }

    const entitlements =
      targetPool === 'reference'
        ? await this.getEntitlements(params.userId)
        : null;

    if (!params.replacePhotoId) {
      const currentPoolCount = await repo.countPhotosByAvatar(
        params.avatarId,
        undefined,
        targetPool
      );
      if (targetPool === 'reference' && entitlements) {
        assertPhotoCapNotReached(
          currentPoolCount + params.slots.length - 1,
          entitlements
        );
      } else if (
        currentPoolCount + params.slots.length >
        MAX_GALLERY_PHOTOS_PER_AVATAR
      ) {
        throw new FaceAvatarLimitError(
          `Expression gallery limit reached (${MAX_GALLERY_PHOTOS_PER_AVATAR} photos per avatar). Delete old takes to generate more.`,
          'AVATAR_GALLERY_LIMIT_REACHED'
        );
      }
    }

    const queue = await this.assertQueueReadyAndCapacity();

    const modelId = resolveModelFromTier(params.tier, 'generate');
    if (!modelId) {
      throw new FaceAvatarValidationError(
        `Model tier "${params.tier}" is not configured.`,
        'INVALID_TIER'
      );
    }
    const modelLabel = this.resolveTierModelLabel(params.tier);
    const slotCreditCost = getCreditCostForTier(params.tier, 'generate');
    const totalCredits = slotCreditCost * params.slots.length;
    const jobId = crypto.randomUUID();
    const initialSlots = params.slots;

    let createdJob: FaceExpressionJob | null = null;
    const receipt = await this.deductCredits(
      params.userId,
      totalCredits,
      params.description,
      undefined,
      {
        onBeforeCommit: async (tx, builtReceipt) => {
          await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext('face_avatar'), hashtext(${params.userId}))`;
          const active = await repo.findActiveExpressionJobForUser(
            params.userId,
            tx
          );
          if (active) {
            throw new FaceAvatarConflictError(
              'You already have an expression or variant job running. Wait for it to finish before starting another.',
              'EXPRESSION_PACK_IN_PROGRESS'
            );
          }

          if (!params.replacePhotoId) {
            const lockedPoolCount = await repo.countPhotosByAvatar(
              params.avatarId,
              tx,
              targetPool
            );
            if (targetPool === 'reference' && entitlements) {
              assertPhotoCapNotReached(
                lockedPoolCount + initialSlots.length - 1,
                entitlements
              );
            } else if (
              lockedPoolCount + initialSlots.length >
              MAX_GALLERY_PHOTOS_PER_AVATAR
            ) {
              throw new FaceAvatarLimitError(
                `Expression gallery limit reached (${MAX_GALLERY_PHOTOS_PER_AVATAR} photos per avatar). Delete old takes to generate more.`,
                'AVATAR_GALLERY_LIMIT_REACHED'
              );
            }
          }

          const payload: ExpressionJobStoredPayload = {
            slots: initialSlots,
            receipt: builtReceipt,
            tier: params.tier,
            slotCreditCost,
            modelLabel,
            ...(params.replacePhotoId
              ? { replacePhotoId: params.replacePhotoId }
              : {}),
            ...(params.jobKind ? { jobKind: params.jobKind } : {}),
            ...(params.sourcePhotoId
              ? { sourcePhotoId: params.sourcePhotoId }
              : {}),
            ...(targetPool === 'reference' ? { targetPool } : {}),
            ...(params.variantPrompt
              ? { variantPrompt: params.variantPrompt }
              : {}),
          };

          createdJob = await repo.createExpressionJob(
            {
              id: jobId,
              avatarId: params.avatarId,
              userId: params.userId,
              idempotencyKey: params.idempotencyKey ?? null,
              status: 'queued',
              slotsJson: payload as unknown as Prisma.InputJsonValue,
              creditsReserved: totalCredits,
            },
            tx
          );
        },
      }
    );

    if (!receipt || !createdJob) {
      throw new FaceAvatarError(
        `Insufficient credits. This action requires ${totalCredits} credits.`,
        HTTP_PAYMENT_REQUIRED,
        'INSUFFICIENT_CREDITS'
      );
    }

    // Enqueue ID-only payload (< 1 KB). On failure, immediately refund 100% LIFO.
    try {
      await queue.enqueue({
        jobId,
        avatarId: params.avatarId,
        userId: params.userId,
        tier: params.tier,
      });
    } catch (err) {
      logger.error(
        'Failed to enqueue expression pack job; refunding reserved credits',
        err instanceof Error ? err : new Error(String(err)),
        { jobId, avatarId: params.avatarId, userId: params.userId }
      );
      await this.settleJob(
        jobId,
        'Expression pack queue unavailable — credits refunded'
      );
      throw new FaceAvatarError(
        'Expression pack queue is temporarily unavailable. Your credits have been refunded.',
        HTTP_SERVICE_UNAVAILABLE,
        'EXPRESSION_PACK_QUEUE_UNAVAILABLE'
      );
    }

    return serializeExpressionJob(createdJob);
  }

  async startExpressionPack(
    userId: string,
    avatarId: string,
    options: {
      tier?: ExpressionPackTier;
      reactions?: ReadonlyArray<ExpressionPackReaction>;
      customPrompt?: string;
      customLabel?: string;
      idempotencyKey?: string | null;
    } = {}
  ): Promise<PublicExpressionPackJob> {
    await this.assertStarterEntitlement(userId);
    const repo = this.getRepository();
    const avatar = await repo.findByIdForUser(avatarId, userId);
    if (!avatar) {
      throw new FaceAvatarNotFoundError();
    }
    const hasActiveRef = avatar.photos.some(p => isPhotoActiveReference(p));
    if (!hasActiveRef) {
      throw new FaceAvatarValidationError(
        'Enable at least one active photo in your Avatar Reference Pool before generating expressions.',
        'NO_ACTIVE_REFERENCE_PHOTOS'
      );
    }

    const tier: ExpressionPackTier = options.tier ?? 'pro';
    if (options.customPrompt !== undefined) {
      const sanitized = sanitizeExpressionCue(options.customPrompt);
      if (sanitized.length === 0) {
        throw new FaceAvatarValidationError(
          'Custom expression prompt cannot be empty.',
          'INVALID_CUSTOM_EXPRESSION'
        );
      }
      const customSlot = createCustomSlot(sanitized, options.customLabel);
      return this.createAndEnqueueJob({
        userId,
        avatarId,
        tier,
        slots: [customSlot],
        idempotencyKey: options.idempotencyKey ?? null,
        description: `Face Avatar Custom Expression (${tier})`,
      });
    }

    const reactions = options.reactions ?? EXPRESSION_PACK_REACTIONS;
    const countLabel =
      reactions.length === EXPRESSION_PACK_REACTIONS.length
        ? '6-Reaction Expression Pack'
        : `${reactions.length}-Reaction Expression Set`;
    return this.createAndEnqueueJob({
      userId,
      avatarId,
      tier,
      slots: createInitialSlots(reactions),
      idempotencyKey: options.idempotencyKey ?? null,
      description: `Face Avatar ${countLabel} (${tier})`,
    });
  }

  async getExpressionPackJob(
    userId: string,
    avatarId: string,
    jobId: string
  ): Promise<PublicExpressionPackJob> {
    const job = await this.getRepository().findExpressionJobTripleBound(
      jobId,
      avatarId,
      userId
    );
    if (!job) {
      throw new FaceAvatarNotFoundError('Expression pack job not found');
    }
    return serializeExpressionJob(job);
  }

  async regenerateExpressionSlot(
    userId: string,
    avatarId: string,
    photoId: string,
    options: { tier?: ExpressionPackTier; idempotencyKey?: string | null } = {}
  ): Promise<PublicExpressionPackJob> {
    await this.assertStarterEntitlement(userId);
    const repo = this.getRepository();
    const photo = await repo.findPhotoTripleBound(photoId, avatarId, userId);
    if (!photo) {
      throw new FaceAvatarNotFoundError('Face avatar photo not found');
    }
    if (photo.pool !== 'gallery') {
      throw new FaceAvatarValidationError(
        'Only gallery expression photos can be regenerated here.',
        'INVALID_EXPRESSION_SLOT'
      );
    }
    if (photo.sourceType === 'photo_variant') {
      throw new FaceAvatarValidationError(
        'Photo variants cannot be retried as expressions. Use Create Variant on the source photo instead.',
        'INVALID_EXPRESSION_SLOT'
      );
    }
    const avatar = await repo.findByIdForUser(avatarId, userId);
    if (!avatar || !avatar.photos.some(p => isPhotoActiveReference(p))) {
      throw new FaceAvatarValidationError(
        'Enable at least one active photo in your Avatar Reference Pool before generating expressions.',
        'NO_ACTIVE_REFERENCE_PHOTOS'
      );
    }

    const tier: ExpressionPackTier = options.tier ?? 'pro';
    let slots: ExpressionPackSlot[];
    if (isExpressionPackReaction(photo.expression)) {
      slots = createInitialSlots([photo.expression]);
    } else if (photo.expression === 'custom') {
      const cue = sanitizeExpressionCue(
        photo.customPrompt ?? photo.customLabel ?? ''
      );
      if (cue.length === 0) {
        throw new FaceAvatarValidationError(
          'This custom expression has no saved prompt cue to regenerate.',
          'INVALID_CUSTOM_EXPRESSION'
        );
      }
      slots = [createCustomSlot(cue, photo.customLabel)];
    } else {
      throw new FaceAvatarValidationError(
        'Only expression pack reaction photos can be regenerated here.',
        'INVALID_EXPRESSION_SLOT'
      );
    }

    return this.createAndEnqueueJob({
      userId,
      avatarId,
      tier,
      slots,
      idempotencyKey: options.idempotencyKey ?? null,
      replacePhotoId: photo.id,
      description: `Face Avatar Expression Retry (${photo.expression}, ${tier})`,
    });
  }

  async startPhotoVariant(
    userId: string,
    avatarId: string,
    photoId: string,
    input: {
      preset: PhotoVariantPreset;
      hairColor?: HairColorSwatch | undefined;
      customPrompt?: string | undefined;
      customLabel?: string | undefined;
      tier?: ExpressionPackTier | undefined;
      targetPool?: PhotoPool | undefined;
    },
    idempotencyKey?: string | null
  ): Promise<PublicExpressionPackJob> {
    await this.assertStarterEntitlement(userId);
    const repo = this.getRepository();
    const photo = await repo.findPhotoTripleBound(photoId, avatarId, userId);
    if (!photo) {
      throw new FaceAvatarNotFoundError('Face avatar photo not found');
    }

    const variantPrompt = buildPhotoVariantPrompt({
      preset: input.preset,
      hairColor: input.hairColor,
      customPrompt: input.customPrompt,
      customLabel: input.customLabel,
    });
    const label = resolvePhotoVariantLabel({
      preset: input.preset,
      hairColor: input.hairColor,
      customPrompt: input.customPrompt,
      customLabel: input.customLabel,
    });
    const sanitizedCue =
      input.preset === 'custom'
        ? screenCustomVariantCue(input.customPrompt ?? '')
        : null;

    const slot: ExpressionPackSlot = {
      expression: 'custom',
      status: 'pending',
      photoId: null,
      error: null,
      customLabel: label,
      customPrompt: sanitizedCue,
    };

    const tier: ExpressionPackTier = input.tier ?? 'pro';
    const targetPool: PhotoPool = input.targetPool ?? 'gallery';

    return this.createAndEnqueueJob({
      userId,
      avatarId,
      tier,
      slots: [slot],
      idempotencyKey: idempotencyKey ?? null,
      description: `Avatar photo variant (${label}, ${tier})`,
      jobKind: 'photo_variant',
      sourcePhotoId: photoId,
      targetPool,
      variantPrompt,
    });
  }

  /**
   * Single-shot idempotent terminal settlement guarded by SELECT ... FOR UPDATE.
   * Calling settleJob multiple times (e.g., worker completion + stale sweeper race)
   * is guaranteed to refund failed slots at most once.
   */
  private computeSettlementPlan(
    locked: FaceExpressionJob,
    failureReason?: string
  ): {
    finalStatus: ExpressionPackJobStatus;
    nextPayload: ExpressionJobStoredPayload | null;
    refundAmount: number;
    receipt: CreditDeductionReceipt | null;
  } {
    const stored = parseStoredJobPayload(locked.slotsJson);
    if (!stored) {
      return {
        finalStatus: 'failed',
        nextPayload: null,
        refundAmount: 0,
        receipt: null,
      };
    }

    const finalSlots: ExpressionPackSlot[] = stored.slots.map(slot =>
      slot.status === 'completed'
        ? slot
        : {
            ...slot,
            status: 'failed' as const,
            error: slot.error || failureReason || 'Generation did not complete',
          }
    );

    const finalStatus = computeFinalJobStatus(finalSlots);
    const refundAmount = computeFailedSlotRefund(
      finalSlots,
      locked.creditsReserved,
      stored.slotCreditCost
    );

    return {
      finalStatus,
      nextPayload: {
        ...stored,
        slots: finalSlots,
      },
      refundAmount,
      receipt: stored.receipt,
    };
  }

  async settleJob(
    jobId: string,
    failureReason?: string
  ): Promise<PublicExpressionPackJob | null> {
    const repo = this.getRepository();
    const prisma = getPrisma();

    const snapshot = await repo.findExpressionJobById(jobId);
    if (!snapshot) return null;
    if (snapshot.status !== 'queued' && snapshot.status !== 'processing') {
      return serializeExpressionJob(snapshot);
    }

    const initialPlan = this.computeSettlementPlan(snapshot, failureReason);
    let targetRefundAmount = initialPlan.refundAmount;
    let receipt: CreditDeductionReceipt | null = initialPlan.receipt;

    class AlreadySettledRollbackError extends Error {
      constructor() {
        super('Expression pack job already settled');
      }
    }

    class RefundDriftRollbackError extends Error {
      constructor(public readonly expectedAmount: number) {
        super(`Refund amount drifted to ${expectedAmount}`);
      }
    }

    for (let attempt = 0; attempt < 2; attempt += 1) {
      if (!receipt || targetRefundAmount <= 0) {
        const txOutcome = await prisma.$transaction(async tx => {
          const locked = await repo.lockExpressionJobForSettlement(jobId, tx);
          if (!locked) return { kind: 'missing' as const };
          if (locked.status !== 'queued' && locked.status !== 'processing') {
            return { kind: 'done' as const, job: locked };
          }
          const plan = this.computeSettlementPlan(locked, failureReason);
          if (plan.receipt && plan.refundAmount > 0) {
            return {
              kind: 'drift' as const,
              refundAmount: plan.refundAmount,
              receipt: plan.receipt,
            };
          }
          const updated = await repo.updateExpressionJobState(
            jobId,
            {
              status: plan.finalStatus,
              ...(plan.nextPayload
                ? {
                    slotsJson:
                      plan.nextPayload as unknown as Prisma.InputJsonValue,
                  }
                : {}),
              creditsRefunded: 0,
            },
            tx
          );
          return { kind: 'done' as const, job: updated };
        });

        if (txOutcome.kind === 'missing') return null;
        if (txOutcome.kind === 'done') {
          return serializeExpressionJob(txOutcome.job);
        }
        targetRefundAmount = txOutcome.refundAmount;
        receipt = txOutcome.receipt;
        continue;
      }

      // Canonical lock ordering: Subscription (inside refundPartial) -> FaceExpressionJob (inside onBeforeCommit)
      let settledJob: FaceExpressionJob | null = null;
      let alreadySettledJob: FaceExpressionJob | null = null;
      let sawAlreadySettled = false;
      let driftPlan: {
        refundAmount: number;
        receipt: CreditDeductionReceipt | null;
      } | null = null;
      const attemptRefundAmount = targetRefundAmount;

      let refunded = false;
      try {
        refunded = await this.refundPartial(
          snapshot.userId,
          attemptRefundAmount,
          failureReason ?? `Expression pack partial refund (${jobId})`,
          receipt,
          {
            onBeforeCommit: async tx => {
              const locked = await repo.lockExpressionJobForSettlement(
                jobId,
                tx
              );
              if (
                !locked ||
                (locked.status !== 'queued' && locked.status !== 'processing')
              ) {
                sawAlreadySettled = true;
                alreadySettledJob = locked;
                throw new AlreadySettledRollbackError();
              }

              const plan = this.computeSettlementPlan(locked, failureReason);
              if (!plan.receipt || plan.refundAmount !== attemptRefundAmount) {
                driftPlan = {
                  refundAmount: plan.refundAmount,
                  receipt: plan.receipt,
                };
                throw new RefundDriftRollbackError(plan.refundAmount);
              }

              settledJob = await repo.updateExpressionJobState(
                jobId,
                {
                  status: plan.finalStatus,
                  ...(plan.nextPayload
                    ? {
                        slotsJson:
                          plan.nextPayload as unknown as Prisma.InputJsonValue,
                      }
                    : {}),
                  creditsRefunded: plan.refundAmount,
                },
                tx
              );
            },
          }
        );
      } catch (err) {
        if (
          !(err instanceof AlreadySettledRollbackError) &&
          !(err instanceof RefundDriftRollbackError)
        ) {
          logger.error(
            'Failed to settle expression pack job with atomic refund; leaving job active for retry',
            err instanceof Error ? err : new Error(String(err)),
            {
              jobId,
              userId: snapshot.userId,
              refundAmount: attemptRefundAmount,
            }
          );
          return null;
        }
      }

      if (settledJob) {
        return serializeExpressionJob(settledJob);
      }
      if (sawAlreadySettled) {
        return alreadySettledJob
          ? serializeExpressionJob(alreadySettledJob)
          : null;
      }
      if (driftPlan) {
        const nextDrift = driftPlan as {
          refundAmount: number;
          receipt: CreditDeductionReceipt | null;
        };
        targetRefundAmount = nextDrift.refundAmount;
        receipt = nextDrift.receipt;
        continue;
      }
      if (refunded) {
        // Idempotent duplicate refundOfTransactionId returned true without running onBeforeCommit.
        // Reconcile job status atomically while recording the already-restored refund amount.
        const reconciled = await prisma.$transaction(async tx => {
          const locked = await repo.lockExpressionJobForSettlement(jobId, tx);
          if (!locked) return null;
          if (locked.status !== 'queued' && locked.status !== 'processing') {
            return locked;
          }
          const plan = this.computeSettlementPlan(locked, failureReason);
          return repo.updateExpressionJobState(
            jobId,
            {
              status: plan.finalStatus,
              ...(plan.nextPayload
                ? {
                    slotsJson:
                      plan.nextPayload as unknown as Prisma.InputJsonValue,
                  }
                : {}),
              creditsRefunded: Math.min(
                attemptRefundAmount,
                locked.creditsReserved
              ),
            },
            tx
          );
        });
        return reconciled ? serializeExpressionJob(reconciled) : null;
      }

      logger.error(
        'Expression pack credit refund returned false; leaving job active for retry',
        undefined,
        {
          jobId,
          userId: snapshot.userId,
          refundAmount: attemptRefundAmount,
        }
      );
      return null;
    }

    logger.error(
      'Expression pack settlement exhausted drift retries; leaving job active for retry',
      undefined,
      { jobId, userId: snapshot.userId }
    );
    return null;
  }
}

let instance: ExpressionPackService | null = null;

export function getExpressionPackService(): ExpressionPackService {
  instance ??= new ExpressionPackService();
  return instance;
}

export function setExpressionPackServiceForTest(
  service: ExpressionPackService | null
): void {
  instance = service;
}
