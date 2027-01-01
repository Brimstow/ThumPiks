import type { FaceExpressionJob } from '@prisma/client';
import { processExpressionPackJob } from '../expression-pack.worker';
import type { FaceAvatarRepository } from '../face-avatar.repository';

const mockGenerateImages = jest.fn();
const mockSettleJob = jest.fn(async () => null);
const mockResolveAvatar = jest.fn(async () => ({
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

jest.mock('../../storage/cloudinary.provider', () => ({
  getCloudinaryProvider: () => ({
    uploadFromBuffer: async () => ({
      secureUrl: 'https://res.cloudinary.com/demo/image/upload/v1/expr.jpg',
      publicId: 'face-avatars/user-1/avatar-1/expr-1',
    }),
    delete: jest.fn(async () => ({ success: true })),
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
      settleJob: (...args: unknown[]) => mockSettleJob(...args),
    }),
  };
});

jest.mock('../face-avatar.service', () => {
  const actual = jest.requireActual('../face-avatar.service');
  return {
    ...actual,
    getFaceAvatarService: () => ({
      resolveAvatarForGeneration: (...args: unknown[]) =>
        mockResolveAvatar(...args),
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
});
