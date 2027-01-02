import type { FacePolishJob } from '@prisma/client';
import { PostGenPolishService } from '../post-gen-polish.service';
import type { FaceAvatarRepository } from '../face-avatar.repository';

jest.mock('../../../utils/logger', () => ({
  logger: {
    info: jest.fn(),
    warn: jest.fn(),
    error: jest.fn(),
  },
}));

jest.mock('../../../utils/sharp-semaphore.util', () => ({
  sanitizeRasterImageBuffer: jest.fn().mockResolvedValue({
    buffer: Buffer.from('sanitized'),
    format: 'jpeg',
    mimeType: 'image/jpeg',
    width: 640,
    height: 360,
  }),
}));

jest.mock('../../storage/cloudinary.provider', () => ({
  getCloudinaryProvider: () => ({
    uploadFromBuffer: jest.fn().mockResolvedValue({
      url: 'http://res.cloudinary.com/demo/tmp.jpg',
      secureUrl: 'https://res.cloudinary.com/demo/tmp.jpg',
      publicId: 'tmp-1',
    }),
    delete: jest.fn().mockResolvedValue({ success: true }),
  }),
}));

const receipt = {
  deductedCredits: 20,
  transactions: [
    { transactionId: 'tx-1', amount: 20, bucket: 'purchased' as const },
  ],
};

function makeJobRow(overrides: Partial<FacePolishJob> = {}): FacePolishJob {
  return {
    id: 'job-1',
    userId: 'user-1',
    avatarId: null,
    idempotencyKey: null,
    passType: 'pore_restore',
    tier: 'pro',
    status: 'queued',
    payloadJson: { receipt, modelLabel: 'Nano Banana 3' },
    resultUrl: null,
    resultWidth: null,
    resultHeight: null,
    creditsReserved: 20,
    creditsRefunded: 0,
    errorMessage: null,
    createdAt: new Date('2027-01-01T00:00:00Z'),
    updatedAt: new Date('2027-01-01T00:00:00Z'),
    ...overrides,
  };
}

describe('PostGenPolishService', () => {
  const makeMocks = () => {
    const repo = {
      findPolishJobByIdempotencyKey: jest.fn().mockResolvedValue(null),
      findByIdForUser: jest.fn(),
      findPhotoTripleBound: jest.fn(),
      createPolishJob: jest.fn(),
      findPolishJobByIdForUser: jest.fn(),
      findPolishJobById: jest.fn(),
      updatePolishJobState: jest.fn(),
      lockPolishJobForSettlement: jest.fn(),
      settlePolishJobAtomically: jest.fn(),
    } as unknown as jest.Mocked<FaceAvatarRepository>;

    const deductCredits = jest
      .fn()
      .mockImplementation(async (_u, _a, _d, _tx, opts) => {
        if (opts?.onBeforeCommit) {
          await opts.onBeforeCommit({}, receipt);
        }
        return receipt;
      });
    const refundPartial = jest
      .fn()
      .mockImplementation(async (_u, _a, _r, _rc, opts) => {
        if (opts?.onBeforeCommit) {
          await opts.onBeforeCommit({});
        }
        return true;
      });
    const queue = {
      isReady: jest.fn().mockReturnValue(true),
      getWaitingCount: jest.fn().mockResolvedValue(0),
      enqueue: jest.fn().mockResolvedValue(undefined),
    };

    const service = new PostGenPolishService({
      repository: repo,
      deductCredits,
      refundPartial,
      getQueue: () => queue,
      maxQueueSize: 10,
    });

    return { repo, deductCredits, refundPartial, queue, service };
  };

  it('replays existing job on idempotency key without deducting credits again', async () => {
    const { repo, deductCredits, queue, service } = makeMocks();
    repo.findPolishJobByIdempotencyKey.mockResolvedValueOnce(
      makeJobRow({ idempotencyKey: 'idem-1' })
    );

    const job = await service.startPass({
      userId: 'user-1',
      sourceImage: 'https://cdn.example.com/thumb.jpg',
      passType: 'pore_restore',
      tier: 'pro',
      faceBox: { x: 0.3, y: 0.2, width: 0.2, height: 0.3 },
      idempotencyKey: 'idem-1',
    });

    expect(job.id).toBe('job-1');
    expect(deductCredits).not.toHaveBeenCalled();
    expect(queue.enqueue).not.toHaveBeenCalled();
  });

  it('returns 503 when queue is unavailable or overloaded without deducting credits', async () => {
    const { deductCredits, queue, service } = makeMocks();
    queue.isReady.mockReturnValueOnce(false);

    await expect(
      service.startPass({
        userId: 'user-1',
        sourceImage: 'https://cdn.example.com/thumb.jpg',
        passType: 'relight',
        tier: 'pro',
      })
    ).rejects.toMatchObject({ statusCode: 503 });
    expect(deductCredits).not.toHaveBeenCalled();

    queue.isReady.mockReturnValue(true);
    queue.getWaitingCount.mockResolvedValueOnce(10);
    await expect(
      service.startPass({
        userId: 'user-1',
        sourceImage: 'https://cdn.example.com/thumb.jpg',
        passType: 'relight',
        tier: 'pro',
      })
    ).rejects.toMatchObject({ statusCode: 503, code: 'QUEUE_OVERLOADED' });
    expect(deductCredits).not.toHaveBeenCalled();
  });

  it('enforces avatar & expression photo ownership on expression_swap (IDOR check)', async () => {
    const { repo, deductCredits, service } = makeMocks();
    repo.findByIdForUser.mockResolvedValueOnce(null);

    await expect(
      service.startPass({
        userId: 'user-1',
        sourceImage: 'https://cdn.example.com/thumb.jpg',
        passType: 'expression_swap',
        tier: 'pro',
        faceBox: { x: 0.2, y: 0.2, width: 0.3, height: 0.3 },
        avatarId: '11111111-1111-1111-1111-111111111111',
        expressionPhotoId: '22222222-2222-2222-2222-222222222222',
      })
    ).rejects.toMatchObject({ statusCode: 404 });
    expect(deductCredits).not.toHaveBeenCalled();
  });

  it('reserves credits, creates job WITHOUT raw sourceImage in Postgres, and enqueues', async () => {
    const { repo, deductCredits, queue, service } = makeMocks();
    repo.createPolishJob.mockImplementationOnce(async data =>
      makeJobRow({
        id: data.id,
        passType: data.passType,
        tier: data.tier,
        creditsReserved: data.creditsReserved,
      })
    );

    const src = 'data:image/jpeg;base64,/9j/4AAQSkZJRg==';
    const job = await service.startPass({
      userId: 'user-1',
      sourceImage: src,
      passType: 'relight',
      tier: 'standard',
    });

    expect(deductCredits).toHaveBeenCalledWith(
      'user-1',
      10,
      expect.stringContaining('relight'),
      undefined,
      expect.objectContaining({ onBeforeCommit: expect.any(Function) })
    );
    const savedPayload = JSON.stringify(
      repo.createPolishJob.mock.calls[0]![0].payloadJson
    );
    expect(savedPayload).not.toContain('data:image/jpeg');
    expect(queue.enqueue).toHaveBeenCalledWith(
      expect.objectContaining({
        sourceImage: 'https://res.cloudinary.com/demo/tmp.jpg',
        tempSourcePublicId: 'tmp-1',
        tier: 'standard',
      })
    );
    expect(job.creditsReserved).toBe(10);
    expect(
      (job as unknown as Record<string, unknown>).payloadJson
    ).toBeUndefined();
  });

  it('atomically refunds credits when BullMQ enqueue fails', async () => {
    const { repo, refundPartial, queue, service } = makeMocks();
    const row = makeJobRow({ id: 'job-enq-fail', creditsReserved: 20 });
    repo.createPolishJob.mockResolvedValueOnce(row);
    repo.findPolishJobById.mockResolvedValueOnce(row);
    repo.lockPolishJobForSettlement.mockResolvedValueOnce(row);
    repo.updatePolishJobState.mockResolvedValueOnce(
      makeJobRow({ id: 'job-enq-fail', status: 'failed', creditsRefunded: 20 })
    );
    queue.enqueue.mockRejectedValueOnce(new Error('Redis down'));

    await expect(
      service.startPass({
        userId: 'user-1',
        sourceImage: 'https://cdn.example.com/thumb.jpg',
        passType: 'relight',
        tier: 'pro',
      })
    ).rejects.toMatchObject({
      statusCode: 503,
      code: 'POSTGEN_POLISH_ENQUEUE_FAILED',
    });

    expect(refundPartial).toHaveBeenCalledWith(
      'user-1',
      20,
      expect.any(String),
      receipt,
      expect.objectContaining({ onBeforeCommit: expect.any(Function) })
    );
  });

  it('rejects reusing an Idempotency-Key with a different payload (409 Conflict)', async () => {
    const { repo, deductCredits, service } = makeMocks();
    repo.findPolishJobByIdempotencyKey.mockResolvedValueOnce(
      makeJobRow({
        idempotencyKey: 'idem-mismatch',
        payloadJson: {
          receipt,
          modelLabel: 'Nano Banana 3',
          requestHash: 'different-hash',
        },
      })
    );

    await expect(
      service.startPass({
        userId: 'user-1',
        sourceImage: 'https://cdn.example.com/thumb.jpg',
        passType: 'relight',
        tier: 'pro',
        idempotencyKey: 'idem-mismatch',
      })
    ).rejects.toMatchObject({
      statusCode: 409,
      code: 'IDEMPOTENCY_KEY_REUSED_WITH_DIFFERENT_PAYLOAD',
    });
    expect(deductCredits).not.toHaveBeenCalled();
  });

  it('checks avatar ownership on non-expression_swap passes (prevents cross-tenant FK oracle)', async () => {
    const { repo, deductCredits, service } = makeMocks();
    repo.findByIdForUser.mockResolvedValueOnce(null);

    await expect(
      service.startPass({
        userId: 'user-1',
        sourceImage: 'https://cdn.example.com/thumb.jpg',
        passType: 'relight',
        tier: 'pro',
        avatarId: '99999999-9999-9999-9999-999999999999',
      })
    ).rejects.toMatchObject({ statusCode: 404 });
    expect(deductCredits).not.toHaveBeenCalled();
  });

  it('maps missing subscription error to 402 INSUFFICIENT_CREDITS instead of 500', async () => {
    const { deductCredits, service } = makeMocks();
    deductCredits.mockRejectedValueOnce(new Error('No subscription found'));

    await expect(
      service.startPass({
        userId: 'user-no-sub',
        sourceImage: 'https://cdn.example.com/thumb.jpg',
        passType: 'relight',
        tier: 'pro',
      })
    ).rejects.toMatchObject({
      statusCode: 402,
      code: 'INSUFFICIENT_CREDITS',
    });
  });

  it('does not double-refund when settleFailed is called on an already settled job', async () => {
    const { repo, refundPartial, service } = makeMocks();
    repo.findPolishJobById.mockResolvedValueOnce(
      makeJobRow({ status: 'failed', creditsRefunded: 20 })
    );

    const result = await service.settleFailed('job-1', 'Retry');
    expect(result?.status).toBe('failed');
    expect(refundPartial).not.toHaveBeenCalled();
  });
});
