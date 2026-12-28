jest.mock('../../credit/credit.service', () => ({
  deductCreditsWithReceipt: jest.fn(),
  refundCredits: jest.fn(),
  refundPartialCredits: jest.fn(),
}));

jest.mock('../../subscription/subscription.service', () => ({
  getCurrentSubscription: jest.fn(),
}));

jest.mock('../watermark.service', () => ({
  shouldApplyWatermark: jest.fn((p: string) => p === 'free'),
  getWatermarkFreeStatus: jest.fn(),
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
});
