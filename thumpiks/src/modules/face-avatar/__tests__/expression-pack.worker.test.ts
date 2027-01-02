import type { FaceExpressionJob } from '@prisma/client';
import {
  ExpressionPackQueueService,
  processExpressionPackJob,
} from '../expression-pack.worker';
import { FaceAvatarRepository } from '../face-avatar.repository';

const mockGenerateImages = jest.fn();
const mockEditImage = jest.fn();
const mockSettleJob = jest.fn<
  Promise<null>,
  [jobId: string, failureReason?: string]
>(async () => null);
const mockResolveAvatar = jest.fn<
  Promise<{
    avatarId: string;
    faceDataUris: string[];
    promptDirectives: string[];
  }>,
  [userId: string, avatarId: string, framingOverride?: string, maxRefs?: number]
>(async () => ({
  avatarId: 'avatar-1',
  faceDataUris: ['data:image/jpeg;base64,/9j/'],
  promptDirectives: [],
}));

jest.mock('../../../utils/safe-fetch.util', () => ({
  safeFetchBuffer: jest.fn(async () => Buffer.from('/9j/', 'base64')),
}));

jest.mock('../../../utils/circuit-breaker', () => ({
  createBreaker: (
    _name: string,
    fn: (...args: unknown[]) => Promise<unknown>
  ) => ({
    fire: (...args: unknown[]) => fn(...args),
    shutdown: jest.fn(),
  }),
}));

jest.mock('../../thumbnail/thumbnail.shared', () => ({
  openRouterService: {
    generateImages: (...args: unknown[]) => mockGenerateImages(...args),
    editImage: (...args: unknown[]) => mockEditImage(...args),
  },
}));

jest.mock('../../thumbnail/model-tiers.config', () => ({
  resolveModelFromTier: () => 'google/gemini-nano-banana-3',
}));

jest.mock('../../subscription/subscription.service', () => ({
  getCurrentSubscription: async () => ({
    planType: 'starter',
    status: 'active',
    periodEnd: new Date(Date.now() + 86_400_000),
  }),
}));

const mockCloudinaryDelete = jest.fn(async () => ({
  success: true,
  publicId: 'face-avatars/user-1/avatar-1/expr-1',
  provider: 'cloudinary' as const,
}));

jest.mock('../../storage/cloudinary.provider', () => ({
  getCloudinaryProvider: () => ({
    uploadFromBuffer: async () => ({
      secureUrl: 'https://res.cloudinary.com/demo/image/upload/v1/expr.jpg',
      publicId: 'face-avatars/user-1/avatar-1/expr-1',
    }),
    delete: mockCloudinaryDelete,
  }),
}));

jest.mock('../../../utils/sharp-semaphore.util', () => ({
  sanitizeRasterImageBuffer: async (buf: Buffer) => ({
    buffer: buf,
    mimeType: 'image/jpeg',
    width: 1024,
    height: 1024,
    format: 'jpeg',
  }),
}));

jest.mock('../expression-pack.service', () => {
  const actual = jest.requireActual('../expression-pack.service');
  return {
    ...actual,
    getExpressionPackService: () => ({
      settleJob: (jobId: string, failureReason?: string) =>
        mockSettleJob(jobId, failureReason),
    }),
  };
});

const mockResolveSinglePhoto = jest.fn<
  Promise<string>,
  [userId: string, avatarId: string, photoId: string]
>(async () => 'data:image/jpeg;base64,/9j/');

jest.mock('../face-avatar.service', () => {
  const actual = jest.requireActual('../face-avatar.service');
  return {
    ...actual,
    getFaceAvatarService: () => ({
      resolveAvatarForGeneration: (
        userId: string,
        avatarId: string,
        framingOverride?: string,
        maxRefs?: number
      ) => mockResolveAvatar(userId, avatarId, framingOverride, maxRefs),
      resolveSinglePhotoDataUri: (
        userId: string,
        avatarId: string,
        photoId: string
      ) => mockResolveSinglePhoto(userId, avatarId, photoId),
    }),
  };
});

describe('processExpressionPackJob', () => {
  beforeEach(() => {
    jest.clearAllMocks();
  });

  it('skips already-completed checkpointed slots without calling OpenRouter', async () => {
    const job = {
      id: 'job-1',
      avatarId: 'avatar-1',
      userId: 'user-1',
      idempotencyKey: null,
      status: 'processing',
      creditsReserved: 20,
      creditsRefunded: 0,
      createdAt: new Date(),
      updatedAt: new Date(),
      slotsJson: {
        tier: 'pro',
        slotCreditCost: 10,
        receipt: {
          transactionId: 'tx-1',
          subscriptionId: 'sub-1',
          amount: 20,
          planDeducted: 20,
          addonDeducted: 0,
          balanceBefore: 100,
          balanceAfter: 80,
        },
        slots: [
          {
            expression: 'confident',
            status: 'completed',
            photoId: 'existing-p1',
            error: null,
          },
          {
            expression: 'excited',
            status: 'pending',
            photoId: null,
            error: null,
          },
        ],
      },
    } as unknown as FaceExpressionJob;

    mockGenerateImages.mockResolvedValueOnce([
      'data:image/jpeg;base64,/9j/4AAQ',
    ]);

    const repo = {
      findExpressionJobById: jest.fn(async () => job),
      findByIdForUser: jest.fn(async () => ({
        framingPreset: '85mm_portrait',
        preserveTraitsJson: {},
      })),
      updateExpressionJobState: jest.fn(async () => job),
      updateActiveExpressionJobState: jest.fn(async () => true),
      countPhotosByAvatar: jest.fn(async () => 0),
      withUserLock: jest.fn(
        async (_uid: string, fn: (tx: unknown) => Promise<unknown>) => fn({})
      ),
      listPhotosByAvatar: jest.fn(async () => []),
      createPhoto: jest.fn(async () => ({ id: 'new-p2' })),
      deletePhoto: jest.fn(async () => true),
      findPhotoTripleBound: jest.fn(async () => null),
    };

    await processExpressionPackJob(
      { jobId: 'job-1', avatarId: 'avatar-1', userId: 'user-1', tier: 'pro' },
      repo as unknown as FaceAvatarRepository
    );

    expect(mockGenerateImages).toHaveBeenCalledTimes(1);
    expect(mockGenerateImages).toHaveBeenCalledWith(
      expect.any(String),
      'google/gemini-nano-banana-3',
      'natural',
      expect.objectContaining({ aspectRatio: '1:1', textFree: true })
    );
    expect(repo.createPhoto).toHaveBeenCalledTimes(1);
    expect(mockSettleJob).toHaveBeenCalledWith('job-1', undefined);
  });

  it('aborts early after 2 consecutive upstream failures and settles with abort message', async () => {
    const job = {
      id: 'job-2',
      avatarId: 'avatar-1',
      userId: 'user-1',
      idempotencyKey: null,
      status: 'queued',
      creditsReserved: 60,
      creditsRefunded: 0,
      createdAt: new Date(),
      updatedAt: new Date(),
      slotsJson: {
        tier: 'pro',
        slotCreditCost: 10,
        receipt: {
          transactionId: 'tx-2',
          subscriptionId: 'sub-1',
          amount: 60,
          planDeducted: 60,
          addonDeducted: 0,
          balanceBefore: 100,
          balanceAfter: 40,
        },
        slots: [
          {
            expression: 'confident',
            status: 'pending',
            photoId: null,
            error: null,
          },
          {
            expression: 'excited',
            status: 'pending',
            photoId: null,
            error: null,
          },
          {
            expression: 'shocked',
            status: 'pending',
            photoId: null,
            error: null,
          },
          {
            expression: 'skeptical',
            status: 'pending',
            photoId: null,
            error: null,
          },
          {
            expression: 'serious',
            status: 'pending',
            photoId: null,
            error: null,
          },
          {
            expression: 'frustrated',
            status: 'pending',
            photoId: null,
            error: null,
          },
        ],
      },
    } as unknown as FaceExpressionJob;

    mockGenerateImages.mockRejectedValue(new Error('OpenRouter 503'));

    const repo = {
      findExpressionJobById: jest.fn(async () => job),
      findByIdForUser: jest.fn(async () => ({
        framingPreset: '85mm_portrait',
        preserveTraitsJson: {},
      })),
      updateExpressionJobState: jest.fn(async () => job),
      updateActiveExpressionJobState: jest.fn(async () => true),
      countPhotosByAvatar: jest.fn(async () => 0),
      withUserLock: jest.fn(
        async (_uid: string, fn: (tx: unknown) => Promise<unknown>) => fn({})
      ),
      listPhotosByAvatar: jest.fn(async () => []),
      createPhoto: jest.fn(async () => ({ id: 'never' })),
    };

    await processExpressionPackJob(
      { jobId: 'job-2', avatarId: 'avatar-1', userId: 'user-1', tier: 'pro' },
      repo as unknown as FaceAvatarRepository
    );

    expect(mockGenerateImages.mock.calls.length).toBeLessThan(6);
    expect(mockSettleJob).toHaveBeenCalledWith(
      'job-2',
      expect.stringContaining('repeated provider errors')
    );
  });

  it('aborts and cleans up Cloudinary when job was settled externally during processing', async () => {
    const job = {
      id: 'job-ext',
      avatarId: 'avatar-1',
      userId: 'user-1',
      idempotencyKey: null,
      status: 'processing',
      creditsReserved: 10,
      creditsRefunded: 0,
      createdAt: new Date(),
      updatedAt: new Date(),
      slotsJson: {
        tier: 'pro',
        slotCreditCost: 10,
        receipt: {
          transactionId: 'tx-ext',
          subscriptionId: 'sub-1',
          amount: 10,
          planDeducted: 10,
          addonDeducted: 0,
          balanceBefore: 100,
          balanceAfter: 90,
        },
        slots: [
          {
            expression: 'confident',
            status: 'pending',
            photoId: null,
            error: null,
          },
        ],
      },
    } as unknown as FaceExpressionJob;

    mockGenerateImages.mockResolvedValueOnce([
      'data:image/jpeg;base64,/9j/4AAQ',
    ]);

    const repo = {
      findExpressionJobById: jest
        .fn()
        .mockResolvedValueOnce(job)
        .mockResolvedValueOnce({ ...job, status: 'failed' }),
      findByIdForUser: jest.fn(async () => ({
        framingPreset: '85mm_portrait',
        preserveTraitsJson: {},
      })),
      updateExpressionJobState: jest.fn(async () => job),
      updateActiveExpressionJobState: jest.fn(async () => true),
      countPhotosByAvatar: jest.fn(async () => 0),
      withUserLock: jest.fn(
        async (_uid: string, fn: (tx: unknown) => Promise<unknown>) => fn({})
      ),
      createPhoto: jest.fn(async () => ({ id: 'should-not-create' })),
      deletePhoto: jest.fn(async () => true),
      findPhotoTripleBound: jest.fn(async () => null),
    };

    await processExpressionPackJob(
      { jobId: 'job-ext', avatarId: 'avatar-1', userId: 'user-1', tier: 'pro' },
      repo as unknown as FaceAvatarRepository
    );

    expect(repo.createPhoto).not.toHaveBeenCalled();
    expect(mockCloudinaryDelete).toHaveBeenCalledTimes(1);
    expect(mockSettleJob).not.toHaveBeenCalled();
  });

  it('rejects gallery photo insert and rolls back Cloudinary when 50-photo gallery cap is reached under lock', async () => {
    const job = {
      id: 'job-cap',
      avatarId: 'avatar-1',
      userId: 'user-1',
      idempotencyKey: null,
      status: 'processing',
      creditsReserved: 10,
      creditsRefunded: 0,
      createdAt: new Date(),
      updatedAt: new Date(),
      slotsJson: {
        tier: 'pro',
        slotCreditCost: 10,
        receipt: {
          transactionId: 'tx-cap',
          subscriptionId: 'sub-1',
          amount: 10,
          planDeducted: 10,
          addonDeducted: 0,
          balanceBefore: 100,
          balanceAfter: 90,
        },
        slots: [
          {
            expression: 'excited',
            status: 'pending',
            photoId: null,
            error: null,
          },
        ],
      },
    } as unknown as FaceExpressionJob;

    mockGenerateImages.mockResolvedValueOnce([
      'data:image/jpeg;base64,/9j/4AAQ',
    ]);

    const repo = {
      findExpressionJobById: jest.fn(async () => job),
      findByIdForUser: jest.fn(async () => ({
        framingPreset: '85mm_portrait',
        preserveTraitsJson: {},
      })),
      updateExpressionJobState: jest.fn(async () => job),
      updateActiveExpressionJobState: jest.fn(async () => true),
      countPhotosByAvatar: jest.fn(async () => 50),
      withUserLock: jest.fn(
        async (_uid: string, fn: (tx: unknown) => Promise<unknown>) => fn({})
      ),
      createPhoto: jest.fn(async () => ({ id: 'should-not-create' })),
      deletePhoto: jest.fn(async () => true),
      findPhotoTripleBound: jest.fn(async () => null),
    };

    await processExpressionPackJob(
      { jobId: 'job-cap', avatarId: 'avatar-1', userId: 'user-1', tier: 'pro' },
      repo as unknown as FaceAvatarRepository
    );

    expect(repo.createPhoto).not.toHaveBeenCalled();
    expect(mockCloudinaryDelete).toHaveBeenCalledTimes(1);
    expect(mockSettleJob).toHaveBeenCalledWith('job-cap', undefined);
  });

  it('processes photo_variant jobs with single-ref editImage and records sourceAssetRefId', async () => {
    const job = {
      id: 'job-var',
      avatarId: 'avatar-1',
      userId: 'user-1',
      idempotencyKey: null,
      status: 'processing',
      creditsReserved: 20,
      creditsRefunded: 0,
      createdAt: new Date(),
      updatedAt: new Date(),
      slotsJson: {
        tier: 'pro',
        slotCreditCost: 20,
        jobKind: 'photo_variant',
        sourcePhotoId: 'src-photo-1',
        targetPool: 'reference',
        variantPrompt: 'Edit the attached portrait photograph...',
        receipt: {
          transactionId: 'tx-var',
          subscriptionId: 'sub-1',
          amount: 20,
          planDeducted: 20,
          addonDeducted: 0,
          balanceBefore: 100,
          balanceAfter: 80,
        },
        slots: [
          {
            expression: 'custom',
            status: 'pending',
            photoId: null,
            error: null,
            customLabel: 'Clean-Shaven',
            customPrompt: null,
          },
        ],
      },
    } as unknown as FaceExpressionJob;

    mockEditImage.mockResolvedValueOnce(['data:image/jpeg;base64,/9j/4AAQ']);

    const repo = {
      findExpressionJobById: jest.fn(async () => job),
      findByIdForUser: jest.fn(async () => ({
        framingPreset: '85mm_portrait',
        preserveTraitsJson: {},
      })),
      updateExpressionJobState: jest.fn(async () => job),
      updateActiveExpressionJobState: jest.fn(async () => true),
      countPhotosByAvatar: jest.fn(async () => 2),
      withUserLock: jest.fn(
        async (_uid: string, fn: (tx: unknown) => Promise<unknown>) => fn({})
      ),
      createPhoto: jest.fn(async () => ({ id: 'var-photo-1' })),
      deletePhoto: jest.fn(async () => true),
      findPhotoTripleBound: jest.fn(async () => null),
    };

    await processExpressionPackJob(
      { jobId: 'job-var', avatarId: 'avatar-1', userId: 'user-1', tier: 'pro' },
      repo as unknown as FaceAvatarRepository
    );

    expect(mockResolveSinglePhoto).toHaveBeenCalledWith(
      'user-1',
      'avatar-1',
      'src-photo-1'
    );
    expect(mockEditImage).toHaveBeenCalledWith(
      'data:image/jpeg;base64,/9j/',
      'Edit the attached portrait photograph...',
      expect.objectContaining({
        model: 'google/gemini-nano-banana-3',
        aspectRatio: '1:1',
        imageSize: '1K',
      })
    );
    expect(repo.createPhoto).toHaveBeenCalledWith(
      expect.objectContaining({
        sourceType: 'photo_variant',
        sourceAssetRefId: 'src-photo-1',
        pool: 'reference',
        isActiveReference: true,
        isPrimary: false,
        customLabel: 'Clean-Shaven',
      }),
      expect.anything()
    );
    expect(mockSettleJob).toHaveBeenCalledWith('job-var', undefined);
  });
});

describe('ExpressionPackQueueService.sweepStaleJobs', () => {
  beforeEach(() => {
    jest.clearAllMocks();
  });

  it('skips legitimately queued BullMQ backlog jobs and settles orphaned/failed jobs', async () => {
    const oldDate = new Date(Date.now() - 15 * 60 * 1000);
    const spy = jest
      .spyOn(FaceAvatarRepository.prototype, 'findStaleActiveExpressionJobs')
      .mockResolvedValueOnce([
        { id: 'job-waiting', status: 'queued', updatedAt: oldDate },
        { id: 'job-delayed', status: 'queued', updatedAt: oldDate },
        { id: 'job-active-fresh', status: 'processing', updatedAt: oldDate },
        { id: 'job-orphan', status: 'queued', updatedAt: oldDate },
        { id: 'job-failed', status: 'processing', updatedAt: oldDate },
      ]);

    const queueSvc = new ExpressionPackQueueService();
    const stateMap: Record<string, string> = {
      'job-waiting': 'waiting',
      'job-delayed': 'delayed',
      'job-active-fresh': 'active',
      'job-orphan': 'unknown',
      'job-failed': 'failed',
    };
    (
      queueSvc as unknown as {
        queue: { getJobState: (id: string) => Promise<string> };
      }
    ).queue = {
      getJobState: jest.fn(async (id: string) => stateMap[id] ?? 'unknown'),
    };

    try {
      await queueSvc.sweepStaleJobs();
    } finally {
      spy.mockRestore();
    }

    expect(mockSettleJob).toHaveBeenCalledTimes(2);
    expect(mockSettleJob).toHaveBeenCalledWith(
      'job-orphan',
      'Job timed out — credits refunded'
    );
    expect(mockSettleJob).toHaveBeenCalledWith(
      'job-failed',
      'Job timed out — credits refunded'
    );
  });
});
