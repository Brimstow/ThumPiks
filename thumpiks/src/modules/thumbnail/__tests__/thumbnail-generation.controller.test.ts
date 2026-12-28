jest.mock('../../credit/credit.service', () => ({
  deductCreditsWithReceipt: jest.fn(),
  refundCredits: jest.fn(),
  refundPartialCredits: jest.fn(),
}));

jest.mock('../../subscription/subscription.service', () => ({
  getCurrentSubscription: jest.fn(),
}));

const mockWatermarkImageUrls = jest.fn();
const mockStorageDelete = jest.fn().mockResolvedValue({ success: true });

jest.mock('../watermark.service', () => ({
  shouldApplyWatermark: jest.fn((p: string) => p === 'free'),
  getWatermarkFreeStatus: jest.fn(),
  watermarkImageUrls: (...args: unknown[]) => mockWatermarkImageUrls(...args),
}));

jest.mock('../../storage', () => ({
  getStorageService: jest.fn(() => ({
    delete: (...args: unknown[]) => mockStorageDelete(...args),
  })),
}));

jest.mock('../../admin/system-monitoring.service', () => ({
  systemMonitoringService: { logError: jest.fn().mockResolvedValue(undefined) },
}));

jest.mock('../../../events/event-emitter', () => ({
  emitAnalyticsEvent: jest.fn(),
}));

jest.mock('../../../utils/service-factory', () => ({
  getService: jest.fn(() => ({
    routeToUser: jest.fn().mockResolvedValue(undefined),
  })),
}));

jest.mock('../../../utils/logger', () => ({
  logger: {
    info: jest.fn(),
    warn: jest.fn(),
    error: jest.fn(),
    debug: jest.fn(),
  },
}));

jest.mock('../../../middleware/auth.middleware', () => ({
  requireUser: jest.fn((req: { user?: { id: string } }) => req.user),
}));

const mockCreateThumbnail = jest.fn();
const mockGetThumbnailById = jest.fn();
const mockProjectFindFirst = jest.fn();
const mockProjectCreate = jest.fn();
const mockAiIsConfigured = jest.fn();
const mockAiGenerateThumbnails = jest.fn();
const mockGetVideoInfo = jest.fn();

jest.mock('../thumbnail.shared', () => ({
  VALID_STYLES: ['bold', 'minimal', 'colorful', 'professional'],
  getThumbnailService: jest.fn(() => ({
    createThumbnail: (...args: unknown[]) => mockCreateThumbnail(...args),
    getThumbnailById: (...args: unknown[]) => mockGetThumbnailById(...args),
  })),
  getPrisma: jest.fn(() => ({
    project: {
      findFirst: (...args: unknown[]) => mockProjectFindFirst(...args),
      create: (...args: unknown[]) => mockProjectCreate(...args),
    },
  })),
  aiService: {
    isConfigured: (...args: unknown[]) => mockAiIsConfigured(...args),
    generateThumbnails: (...args: unknown[]) =>
      mockAiGenerateThumbnails(...args),
  },
}));

jest.mock('../../video-proxy/video-proxy.service', () => ({
  videoProxyService: {
    getVideoInfo: (...args: unknown[]) => mockGetVideoInfo(...args),
  },
}));

import type { Response } from 'express';
import type { AuthRequest } from '../../../types/auth';
import {
  generateThumbnail,
  downloadThumbnail,
} from '../thumbnail-generation.controller';
import {
  deductCreditsWithReceipt,
  refundCredits,
} from '../../credit/credit.service';
import { getCurrentSubscription } from '../../subscription/subscription.service';
import { getWatermarkFreeStatus } from '../watermark.service';

const mockDeduct = deductCreditsWithReceipt as jest.MockedFunction<
  typeof deductCreditsWithReceipt
>;
const mockRefund = refundCredits as jest.MockedFunction<typeof refundCredits>;
const mockGetSub = getCurrentSubscription as jest.MockedFunction<
  typeof getCurrentSubscription
>;
const mockWmStatus = getWatermarkFreeStatus as jest.MockedFunction<
  typeof getWatermarkFreeStatus
>;

function makeRes() {
  const res: Record<string, jest.Mock> = {};
  res.status = jest.fn().mockReturnValue(res);
  res.json = jest.fn().mockReturnValue(res);
  return res;
}

function makeReq(body: Record<string, unknown> = {}, params = {}) {
  return {
    user: { id: 'user-1' },
    body,
    params,
  } as unknown as AuthRequest;
}

describe('thumbnail-generation.controller', () => {
  const futureDate = new Date(Date.now() + 86_400_000);
  const pastDate = new Date(Date.now() - 86_400_000);

  beforeEach(() => {
    jest.clearAllMocks();
    mockProjectFindFirst.mockResolvedValue({ id: 'proj-1' });
    mockCreateThumbnail.mockImplementation(
      async (data: Record<string, unknown>) => ({
        id: 'thumb-1',
        ...data,
      })
    );
    mockAiIsConfigured.mockReturnValue(true);
    mockAiGenerateThumbnails.mockResolvedValue([
      'https://res.cloudinary.com/demo/1.png',
    ]);
    mockWatermarkImageUrls.mockImplementation(
      async (_uid: string, urls: string[]) => ({
        displayUrls: urls,
        displayPublicIds: [],
        originalUrls: urls,
        originalPublicIds: [],
        watermarked: false,
      })
    );
    mockDeduct.mockImplementation(async (_uid, amount) => ({
      transactionId: 'tx-1',
      subscriptionId: 'sub-1',
      amount,
      planDeducted: amount,
      addonDeducted: 0,
      balanceBefore: 100,
      balanceAfter: 100 - amount,
    }));
    mockRefund.mockResolvedValue(true);
  });

  it('keeps creditCost = 1 for videoUrl generation', async () => {
    mockGetVideoInfo.mockResolvedValueOnce({
      title: 'My Video',
      thumbnail: 'https://i.ytimg.com/vi/abc/hqdefault.jpg',
      videoId: 'abc',
      platform: 'youtube',
    });
    const res = makeRes();
    await generateThumbnail(
      makeReq({ videoUrl: 'https://www.youtube.com/watch?v=abc12345678' }),
      res as unknown as Response
    );
    expect(mockDeduct).toHaveBeenCalledWith('user-1', 1, expect.any(String));
    expect(res.status).toHaveBeenCalledWith(201);
  });

  it('rejects missing prompt and invalid style with 400 before deducting credits', async () => {
    const resPrompt = makeRes();
    await generateThumbnail(
      makeReq({ tier: 'pro' }),
      resPrompt as unknown as Response
    );
    expect(resPrompt.status).toHaveBeenCalledWith(400);
    expect(resPrompt.json).toHaveBeenCalledWith({
      error: 'Prompt is required',
    });

    const resStyle = makeRes();
    await generateThumbnail(
      makeReq({ prompt: 'Epic', style: 'invalid-style', tier: 'pro' }),
      resStyle as unknown as Response
    );
    expect(resStyle.status).toHaveBeenCalledWith(400);
    expect(resStyle.json).toHaveBeenCalledWith(
      expect.objectContaining({
        error: expect.stringContaining('Invalid style'),
      })
    );
    expect(mockDeduct).not.toHaveBeenCalled();
  });

  it('rejects invalid tier on prompt generation with 400 INVALID_TIER before deducting credits', async () => {
    const res = makeRes();
    await generateThumbnail(
      makeReq({ prompt: 'Epic thumbnail', tier: 'mega-tier' }),
      res as unknown as Response
    );
    expect(res.status).toHaveBeenCalledWith(400);
    expect(res.json).toHaveBeenCalledWith(
      expect.objectContaining({ code: 'INVALID_TIER' })
    );
    expect(mockDeduct).not.toHaveBeenCalled();
  });

  it('charges exact tier credit cost for prompt-based AI generation (flash=4, standard=10, pro=20)', async () => {
    for (const [tier, expected] of [
      ['flash', 4],
      ['standard', 10],
      ['pro', 20],
    ] as const) {
      mockDeduct.mockClear();
      const res = makeRes();
      await generateThumbnail(
        makeReq({ prompt: 'Epic thumbnail', tier }),
        res as unknown as Response
      );
      expect(mockDeduct).toHaveBeenCalledWith(
        'user-1',
        expected,
        expect.stringContaining(tier)
      );
      expect(res.status).toHaveBeenCalledWith(201);
    }
  });

  it('never falsely claims creditRefunded: true when refund fails on videoUrl, aiError, or unconfigured paths', async () => {
    // 1. videoUrl error
    mockGetVideoInfo.mockRejectedValueOnce(new Error('yt down'));
    mockRefund.mockResolvedValueOnce(false);
    const res1 = makeRes();
    await generateThumbnail(
      makeReq({ videoUrl: 'https://www.youtube.com/watch?v=abc12345678' }),
      res1 as unknown as Response
    );
    expect(res1.status).toHaveBeenCalledWith(400);
    expect(res1.json).toHaveBeenCalledWith(
      expect.objectContaining({ creditRefunded: false, refundPending: true })
    );

    // 2. AI generation error
    mockAiGenerateThumbnails.mockRejectedValueOnce(new Error('ai down'));
    mockRefund.mockResolvedValueOnce(false);
    const res2 = makeRes();
    await generateThumbnail(
      makeReq({ prompt: 'Epic', tier: 'pro' }),
      res2 as unknown as Response
    );
    expect(res2.status).toHaveBeenCalledWith(201);
    expect(res2.json).toHaveBeenCalledWith(
      expect.objectContaining({ creditRefunded: false, refundPending: true })
    );

    // 3. AI not configured
    mockAiIsConfigured.mockReturnValueOnce(false);
    mockRefund.mockResolvedValueOnce(false);
    const res3 = makeRes();
    await generateThumbnail(
      makeReq({ prompt: 'Epic', tier: 'flash' }),
      res3 as unknown as Response
    );
    expect(res3.status).toHaveBeenCalledWith(201);
    expect(res3.json).toHaveBeenCalledWith(
      expect.objectContaining({ creditRefunded: false, refundPending: true })
    );
  });

  it('downloadThumbnail applies watermark for expired/cancelled paid subscriptions and skips for active paid', async () => {
    mockGetThumbnailById.mockResolvedValue({
      id: 'thumb-1',
      userId: 'user-1',
    });
    mockWmStatus.mockResolvedValue({ remaining: 1, total: 1 });

    mockGetSub.mockResolvedValueOnce({
      id: 'sub-1',
      planType: 'pro',
      creditsBalance: 100,
      creditsUsed: 0,
      addonCreditsBalance: 0,
      addonCreditsUsed: 0,
      periodStart: pastDate,
      periodEnd: pastDate,
      status: 'expired',
      billingProvider: 'polar',
    });
    const resExp = makeRes();
    await downloadThumbnail(
      makeReq({}, { id: 'thumb-1' }),
      resExp as unknown as Response
    );
    expect(resExp.json).toHaveBeenCalledWith(
      expect.objectContaining({
        watermarked: true,
        watermarkFreeRemaining: 1,
      })
    );

    mockGetSub.mockResolvedValueOnce({
      id: 'sub-1',
      planType: 'pro',
      creditsBalance: 100,
      creditsUsed: 0,
      addonCreditsBalance: 0,
      addonCreditsUsed: 0,
      periodStart: pastDate,
      periodEnd: futureDate,
      status: 'active',
      billingProvider: 'polar',
    });
    const resActive = makeRes();
    await downloadThumbnail(
      makeReq({}, { id: 'thumb-1' }),
      resActive as unknown as Response
    );
    expect(resActive.json).toHaveBeenCalledWith(
      expect.objectContaining({
        watermarked: false,
      })
    );
  });

  it('refunds credits and returns 502 when aiService.generateThumbnails returns an empty array', async () => {
    mockAiGenerateThumbnails.mockResolvedValueOnce([]);
    const res = makeRes();

    await generateThumbnail(
      makeReq({ prompt: 'Empty upstream', tier: 'standard' }),
      res as unknown as Response
    );

    expect(mockRefund).toHaveBeenCalledWith(
      'user-1',
      10,
      'AI generation returned no images',
      expect.objectContaining({ transactionId: 'tx-1' })
    );
    expect(mockWatermarkImageUrls).not.toHaveBeenCalled();
    expect(mockCreateThumbnail).not.toHaveBeenCalled();
    expect(res.status).toHaveBeenCalledWith(502);
    expect(res.json).toHaveBeenCalledWith(
      expect.objectContaining({
        creditRefunded: true,
        aiErrorCode: 'AI_GENERATION_EMPTY',
      })
    );
  });

  it('watermarks free-tier outputs before createThumbnail, strips originals from response, and cleans up orphaned assets on DB error', async () => {
    mockAiGenerateThumbnails.mockResolvedValueOnce([
      'https://provider.example.com/raw-1.png',
    ]);
    mockWatermarkImageUrls.mockResolvedValueOnce({
      displayUrls: ['https://res.cloudinary.com/demo/wm-1.png'],
      displayPublicIds: ['wm-pub-1'],
      originalUrls: ['https://res.cloudinary.com/demo/orig-1.png'],
      originalPublicIds: ['orig-pub-1'],
      watermarked: true,
    });

    const resFree = makeRes();
    await generateThumbnail(
      makeReq({ prompt: 'Free AI thumb', tier: 'flash' }),
      resFree as unknown as Response
    );

    expect(mockWatermarkImageUrls).toHaveBeenCalledWith('user-1', [
      'https://provider.example.com/raw-1.png',
    ]);
    expect(mockCreateThumbnail).toHaveBeenCalledWith(
      expect.objectContaining({
        imageUrl: 'https://res.cloudinary.com/demo/wm-1.png',
        storagePublicId: 'wm-pub-1',
        originalImageUrl: 'https://res.cloudinary.com/demo/orig-1.png',
        originalPublicId: 'orig-pub-1',
      })
    );
    expect(resFree.status).toHaveBeenCalledWith(201);
    const savedThumb = resFree.json?.mock.calls[0]?.[0]?.thumbnails?.[0];
    expect(savedThumb).not.toHaveProperty('originalImageUrl');
    expect(savedThumb).not.toHaveProperty('originalPublicId');

    // DB failure cleans up uploaded watermarked + clean original assets and refunds credits
    mockStorageDelete.mockClear();
    mockAiGenerateThumbnails.mockResolvedValueOnce([
      'https://provider.example.com/raw-2.png',
    ]);
    mockWatermarkImageUrls.mockResolvedValueOnce({
      displayUrls: ['https://res.cloudinary.com/demo/wm-2.png'],
      displayPublicIds: ['wm-pub-2'],
      originalUrls: ['https://res.cloudinary.com/demo/orig-2.png'],
      originalPublicIds: ['orig-pub-2'],
      watermarked: true,
    });
    mockCreateThumbnail.mockRejectedValueOnce(new Error('DB write failed'));

    const resErr = makeRes();
    await generateThumbnail(
      makeReq({ prompt: 'Orphan cleanup', tier: 'flash' }),
      resErr as unknown as Response
    );
    expect(mockStorageDelete).toHaveBeenCalledWith('wm-pub-2');
    expect(mockStorageDelete).toHaveBeenCalledWith('orig-pub-2');
    expect(mockRefund).toHaveBeenCalled();
  });

  it('keeps paid-tier outputs unwatermarked without clean original public IDs', async () => {
    mockAiGenerateThumbnails.mockResolvedValueOnce([
      'https://res.cloudinary.com/demo/clean-paid.png',
    ]);
    mockWatermarkImageUrls.mockResolvedValueOnce({
      displayUrls: ['https://res.cloudinary.com/demo/clean-paid.png'],
      originalUrls: ['https://res.cloudinary.com/demo/clean-paid.png'],
      originalPublicIds: [],
      watermarked: false,
    });

    const resPaid = makeRes();
    await generateThumbnail(
      makeReq({ prompt: 'Paid AI thumb', tier: 'pro' }),
      resPaid as unknown as Response
    );

    expect(mockCreateThumbnail).toHaveBeenCalledWith(
      expect.objectContaining({
        imageUrl: 'https://res.cloudinary.com/demo/clean-paid.png',
      })
    );
    const createArg = mockCreateThumbnail.mock.calls[0]?.[0] as Record<
      string,
      unknown
    >;
    expect(createArg.originalImageUrl).toBeUndefined();
    expect(createArg.originalPublicId).toBeUndefined();
    expect(resPaid.status).toHaveBeenCalledWith(201);
  });
});
