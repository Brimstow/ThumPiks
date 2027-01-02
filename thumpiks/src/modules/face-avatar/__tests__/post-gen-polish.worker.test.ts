jest.unmock('sharp');
import sharp from 'sharp';
import type { FacePolishJob } from '@prisma/client';
import { processPostGenPolishJob } from '../post-gen-polish.worker';
import type { FaceAvatarRepository } from '../face-avatar.repository';

const mockEditImage = jest.fn();
const mockUploadFromBuffer = jest.fn();
const mockResolveSinglePhotoDataUri = jest.fn();
const mockSettleCompleted = jest.fn();
const mockSettleFailed = jest.fn();
const mockGetCurrentSubscription = jest.fn();
const mockShouldWatermark = jest.fn().mockReturnValue(false);
const mockApplyWatermark = jest.fn(async (buf: Buffer) => buf);

jest.mock('../../../utils/logger', () => ({
  logger: {
    info: jest.fn(),
    warn: jest.fn(),
    error: jest.fn(),
  },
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
    editImage: (...args: unknown[]) => mockEditImage(...args),
  },
}));

const mockDeleteCloudinary = jest.fn<Promise<{ success: boolean }>, unknown[]>(
  async () => ({ success: true })
);
jest.mock('../../storage/cloudinary.provider', () => ({
  getCloudinaryProvider: () => ({
    uploadFromBuffer: (...args: unknown[]) => mockUploadFromBuffer(...args),
    delete: (...args: unknown[]) => mockDeleteCloudinary(...args),
  }),
}));

jest.mock('../face-avatar.service', () => {
  const actual = jest.requireActual('../face-avatar.service');
  return {
    ...actual,
    getFaceAvatarService: () => ({
      resolveSinglePhotoDataUri: (...args: unknown[]) =>
        mockResolveSinglePhotoDataUri(...args),
    }),
  };
});

jest.mock('../post-gen-polish.service', () => ({
  getPostGenPolishService: () => ({
    settleCompleted: (...args: unknown[]) => mockSettleCompleted(...args),
    settleFailed: (...args: unknown[]) => mockSettleFailed(...args),
  }),
}));

jest.mock('../../subscription/subscription.service', () => ({
  getCurrentSubscription: (...args: unknown[]) =>
    mockGetCurrentSubscription(...args),
}));

jest.mock('../../thumbnail/watermark.service', () => ({
  shouldApplyWatermarkForSubscription: (...args: unknown[]) =>
    mockShouldWatermark(...args),
  applyFreemiumWatermark: (buf: Buffer) => mockApplyWatermark(buf),
}));

async function makeTestJpegDataUri(w: number, h: number): Promise<string> {
  const buf = await sharp({
    create: {
      width: w,
      height: h,
      channels: 3,
      background: { r: 60, g: 80, b: 120 },
    },
  })
    .jpeg()
    .toBuffer();
  return `data:image/jpeg;base64,${buf.toString('base64')}`;
}

function makeActiveJobRow(): FacePolishJob {
  return {
    id: 'job-w1',
    userId: 'user-1',
    avatarId: 'avatar-1',
    idempotencyKey: null,
    passType: 'expression_swap',
    tier: 'pro',
    status: 'queued',
    payloadJson: {},
    resultUrl: null,
    resultWidth: null,
    resultHeight: null,
    creditsReserved: 20,
    creditsRefunded: 0,
    errorMessage: null,
    createdAt: new Date(),
    updatedAt: new Date(),
  };
}

describe('processPostGenPolishJob', () => {
  let repo: jest.Mocked<FaceAvatarRepository>;

  beforeEach(() => {
    jest.clearAllMocks();
    mockGetCurrentSubscription.mockResolvedValue({ planType: 'PRO' });
    mockShouldWatermark.mockReturnValue(false);
    repo = {
      findPolishJobById: jest.fn().mockResolvedValue(makeActiveJobRow()),
      updateActivePolishJobState: jest.fn().mockResolvedValue(true),
    } as unknown as jest.Mocked<FaceAvatarRepository>;
  });

  it('crops face, sends [crop, exprRef] for expression_swap, pastes back at exact original dims', async () => {
    const src = await makeTestJpegDataUri(640, 360);
    const expr = await makeTestJpegDataUri(300, 300);
    const edited = await makeTestJpegDataUri(300, 300);

    mockResolveSinglePhotoDataUri.mockResolvedValueOnce(expr);
    mockEditImage.mockResolvedValueOnce([edited]);
    mockUploadFromBuffer.mockResolvedValueOnce({
      url: 'http://res.cloudinary.com/demo/polish-1.jpg',
      secureUrl: 'https://res.cloudinary.com/demo/polish-1.jpg',
      publicId: 'polish-1',
    });
    mockSettleCompleted.mockResolvedValueOnce({
      job: makeActiveJobRow(),
      settled: true,
    });

    await processPostGenPolishJob(
      {
        jobId: 'job-w1',
        userId: 'user-1',
        avatarId: 'avatar-1',
        passType: 'expression_swap',
        tier: 'pro',
        sourceImage: src,
        faceBox: { x: 0.35, y: 0.2, width: 0.25, height: 0.45 },
        expressionPhotoId: 'expr-1',
      },
      repo
    );

    expect(mockSettleFailed).not.toHaveBeenCalled();
    expect(mockEditImage).toHaveBeenCalledTimes(1);
    const [imagesArg, promptArg] = mockEditImage.mock.calls[0]!;
    expect(Array.isArray(imagesArg)).toBe(true);
    expect(imagesArg).toHaveLength(2);
    expect(imagesArg[1]).toBe(expr);
    expect(promptArg).toContain('Image 1');
    expect(promptArg).toContain('Image 2');
    expect(mockSettleCompleted).toHaveBeenCalledWith('job-w1', {
      resultUrl: 'https://res.cloudinary.com/demo/polish-1.jpg',
      resultWidth: 640,
      resultHeight: 360,
    });
    expect(mockSettleFailed).not.toHaveBeenCalled();

    const uploadedBuf = mockUploadFromBuffer.mock.calls[0]![0] as Buffer;
    const meta = await sharp(uploadedBuf).metadata();
    expect(meta.width).toBe(640);
    expect(meta.height).toBe(360);
  });

  it('runs full-frame relight pass and applies watermark for free plan', async () => {
    const src = await makeTestJpegDataUri(512, 288);
    const relit = await makeTestJpegDataUri(512, 288);
    mockShouldWatermark.mockReturnValueOnce(true);
    mockEditImage.mockResolvedValueOnce([relit]);
    mockUploadFromBuffer.mockResolvedValueOnce({
      url: 'http://res.cloudinary.com/demo/relight-1.jpg',
      secureUrl: 'https://res.cloudinary.com/demo/relight-1.jpg',
      publicId: 'relight-1',
    });
    mockSettleCompleted.mockResolvedValueOnce({
      job: makeActiveJobRow(),
      settled: true,
    });

    await processPostGenPolishJob(
      {
        jobId: 'job-w1',
        userId: 'user-1',
        avatarId: null,
        passType: 'relight',
        tier: 'standard',
        sourceImage: src,
        faceBox: null,
        expressionPhotoId: null,
      },
      repo
    );

    expect(mockEditImage).toHaveBeenCalledWith(
      expect.stringMatching(/^data:image\/jpeg;base64,/),
      expect.stringMatching(/lighting/i),
      expect.objectContaining({ aspectRatio: '16:9', imageSize: '2K' })
    );
    expect(mockApplyWatermark).toHaveBeenCalledTimes(1);
    expect(mockSettleCompleted).toHaveBeenCalledTimes(1);
  });

  it('treats silent Cloudinary { success: false } as failure and refunds credits', async () => {
    const src = await makeTestJpegDataUri(400, 300);
    const relit = await makeTestJpegDataUri(400, 300);
    mockEditImage.mockResolvedValueOnce([relit]);
    mockUploadFromBuffer.mockResolvedValueOnce({
      success: false,
      url: 'https://invalid.example.com/nope.jpg',
    });

    await processPostGenPolishJob(
      {
        jobId: 'job-w1',
        userId: 'user-1',
        avatarId: null,
        passType: 'relight',
        tier: 'pro',
        sourceImage: src,
        faceBox: null,
        expressionPhotoId: null,
      },
      repo
    );

    expect(mockSettleCompleted).not.toHaveBeenCalled();
    expect(mockSettleFailed).toHaveBeenCalledWith(
      'job-w1',
      expect.stringMatching(/upload/i)
    );
  });

  it('deletes orphan Cloudinary upload when sweeper already settled job (settled: false)', async () => {
    const src = await makeTestJpegDataUri(400, 300);
    const relit = await makeTestJpegDataUri(400, 300);
    mockEditImage.mockResolvedValueOnce([relit]);
    mockUploadFromBuffer.mockResolvedValueOnce({
      url: 'http://res.cloudinary.com/demo/orphan.jpg',
      secureUrl: 'https://res.cloudinary.com/demo/orphan.jpg',
      publicId: 'orphan-pub-id',
    });
    mockSettleCompleted.mockResolvedValueOnce({
      job: makeActiveJobRow(),
      settled: false,
    });

    await processPostGenPolishJob(
      {
        jobId: 'job-w1',
        userId: 'user-1',
        avatarId: null,
        passType: 'relight',
        tier: 'pro',
        sourceImage: src,
        faceBox: null,
        expressionPhotoId: null,
      },
      repo
    );

    expect(mockSettleFailed).not.toHaveBeenCalled();
    expect(mockDeleteCloudinary).toHaveBeenCalledWith('orphan-pub-id', {
      invalidate: true,
    });
  });

  it('keeps uploaded asset when retry sees already-completed row pointing to the same URL', async () => {
    const src = await makeTestJpegDataUri(400, 300);
    const relit = await makeTestJpegDataUri(400, 300);
    const url = 'https://res.cloudinary.com/demo/already-committed.jpg';
    mockEditImage.mockResolvedValueOnce([relit]);
    mockUploadFromBuffer.mockResolvedValueOnce({
      url: 'http://res.cloudinary.com/demo/already-committed.jpg',
      secureUrl: url,
      publicId: 'committed-pub-id',
    });
    mockSettleCompleted
      .mockRejectedValueOnce(new Error('Connection reset after commit'))
      .mockResolvedValueOnce({
        job: { ...makeActiveJobRow(), status: 'completed', resultUrl: url },
        settled: false,
      });

    await processPostGenPolishJob(
      {
        jobId: 'job-w1',
        userId: 'user-1',
        avatarId: null,
        passType: 'relight',
        tier: 'pro',
        sourceImage: src,
        faceBox: null,
        expressionPhotoId: null,
      },
      repo
    );

    expect(mockDeleteCloudinary).not.toHaveBeenCalled();
    expect(mockSettleFailed).not.toHaveBeenCalled();
  });
});
