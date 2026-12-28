/**
 * Unit tests for credit deduction, 402 insufficient-credit guards,
 * and error refund behavior across all 9 AI thumbnail endpoints.
 *
 * NOTE: ./model-tiers.config is intentionally NOT mocked so that real
 * aligned credit costs from the single source of truth are exercised.
 */

// ── Mocks (inline factories only — no TDZ references) ───────────────

jest.mock('../thumbnail.shared', () => ({
  openRouterService: {
    isConfigured: jest.fn(() => true),
    getModelForTool: jest.fn((tool: string) => `openrouter-default-${tool}`),
    generateImages: jest.fn(),
    inpaintImage: jest.fn(),
    faceSwapImage: jest.fn(),
    upscaleImage: jest.fn(),
    removeBackground: jest.fn(),
    enhanceImage: jest.fn(),
  },
  cometService: {
    isConfigured: jest.fn(() => true),
    generateImages: jest.fn(),
  },
  zenmuxService: {
    isConfigured: jest.fn(() => true),
    generateImages: jest.fn(),
  },
  replicateService: {
    isConfigured: jest.fn(() => true),
    getModelForTool: jest.fn((tool: string) => `replicate-default-${tool}`),
    upscale: jest.fn(),
    removeBackground: jest.fn(),
    segment: jest.fn(),
    segmentInteractive: jest.fn(),
    decompose: jest.fn(),
    expand: jest.fn(),
  },
  falService: {
    isConfigured: jest.fn(() => false),
  },
  ensureBase64: jest.fn(async (input: string) => input),
  ensureUrl: jest.fn(async (input: string) => input),
}));

jest.mock('../smart-decompose.service', () => ({
  ImageInputError: class ImageInputError extends Error {
    readonly statusCode: number;
    constructor(message: string, statusCode = 400) {
      super(message);
      this.name = 'ImageInputError';
      this.statusCode = statusCode;
    }
  },
  smartDecomposeService: {
    quickDecompose: jest.fn(),
    magicGrab: jest.fn(),
    grabText: jest.fn(),
  },
}));

jest.mock('../replicate-face-swap.service', () => {
  const mockService = {
    isConfigured: jest.fn(() => false),
    swapFace: jest.fn(),
  };
  return {
    getFaceSwapService: jest.fn(() => mockService),
  };
});

jest.mock('../../credit/credit.service', () => ({
  deductCredits: jest.fn(),
  deductCreditsWithReceipt: jest.fn(),
  refundCredits: jest.fn(),
  refundPartialCredits: jest.fn().mockResolvedValue(true),
}));

jest.mock('../ai-priority-queue.service', () => ({
  getAIPriorityQueue: jest.fn(() => ({
    isReady: jest.fn(() => false),
    executeViaQueue: jest.fn(),
  })),
}));

jest.mock('../../subscription/subscription.service', () => ({
  getCurrentSubscription: jest.fn(),
}));

jest.mock('../watermark.service', () => ({
  watermarkImageUrls: jest.fn(async (_userId: string, urls: string[]) => ({
    displayUrls: urls,
    originalUrls: urls,
    originalPublicIds: [],
    watermarked: false,
  })),
}));

jest.mock('../../../events/event-emitter', () => ({
  emitAnalyticsEvent: jest.fn(),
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
  requireUser: jest.fn((req: any) => req.user),
}));

// ── Imports (after mocks) ────────────────────────────────────────────

import { aiGenerate } from '../thumbnail-ai-generate.controller';
import {
  aiInpaint,
  aiFaceSwap,
  aiUpscale,
  aiRemoveBackground,
  aiEnhance,
  aiSegment,
  aiDecompose,
  aiMagicGrab,
  aiGrabText,
  aiExpand,
} from '../thumbnail-ai-edit.controller';
import {
  openRouterService,
  cometService,
  zenmuxService,
  replicateService,
  falService,
  ensureBase64,
  ensureUrl,
} from '../thumbnail.shared';
import { smartDecomposeService } from '../smart-decompose.service';
import { getFaceSwapService } from '../replicate-face-swap.service';
import {
  deductCreditsWithReceipt,
  refundCredits,
  refundPartialCredits,
} from '../../credit/credit.service';
import { watermarkImageUrls } from '../watermark.service';
import { getAIPriorityQueue } from '../ai-priority-queue.service';
import { SafeUrlError } from '../../../utils/safe-fetch.util';

// ── Helpers ──────────────────────────────────────────────────────────

const USER_ID = 'user-test-123';
const SAMPLE_IMAGE = 'data:image/png;base64,fakeimage';
const SAMPLE_OUT_URL = 'https://cdn.example.com/result.png';

function makeReq(body: Record<string, unknown> = {}) {
  return {
    user: { id: USER_ID },
    body,
  } as any;
}

function makeRes() {
  const res: any = {};
  res.status = jest.fn().mockReturnValue(res);
  res.json = jest.fn().mockReturnValue(res);
  return res;
}

function expectDeductedBeforeProvider(
  deductMock: { mock: { invocationCallOrder: number[] } },
  providerMock: { mock: { invocationCallOrder: number[] } }
) {
  expect(deductMock).toHaveBeenCalledTimes(1);
  expect(providerMock).toHaveBeenCalledTimes(1);
  const deductOrder = deductMock.mock.invocationCallOrder[0];
  const providerOrder = providerMock.mock.invocationCallOrder[0];
  expect(deductOrder).toBeDefined();
  expect(providerOrder).toBeDefined();
  expect(deductOrder as number).toBeLessThan(providerOrder as number);
}

// ── Test Suite ───────────────────────────────────────────────────────

describe('AI Thumbnail Credit Deduction, 402 Guard & Refund', () => {
  const mockOpenRouter = openRouterService as jest.Mocked<
    typeof openRouterService
  >;
  const mockComet = cometService as jest.Mocked<typeof cometService>;
  const mockZenmux = zenmuxService as jest.Mocked<typeof zenmuxService>;
  const mockReplicate = replicateService as jest.Mocked<
    typeof replicateService
  >;
  const mockEnsureBase64 = ensureBase64 as jest.MockedFunction<
    typeof ensureBase64
  >;
  const mockEnsureUrl = ensureUrl as jest.MockedFunction<typeof ensureUrl>;
  const mockDeductCredits = deductCreditsWithReceipt as jest.MockedFunction<
    typeof deductCreditsWithReceipt
  >;
  const mockRefundCredits = refundCredits as jest.MockedFunction<
    typeof refundCredits
  >;
  const mockWatermark = watermarkImageUrls as jest.MockedFunction<
    typeof watermarkImageUrls
  >;
  const mockQueueFactory = getAIPriorityQueue as jest.MockedFunction<
    typeof getAIPriorityQueue
  >;

  let mockFaceSwapService: {
    isConfigured: jest.Mock;
    swapFace: jest.Mock;
  };

  beforeEach(() => {
    jest.clearAllMocks();

    mockFaceSwapService = getFaceSwapService() as unknown as {
      isConfigured: jest.Mock;
      swapFace: jest.Mock;
    };

    mockOpenRouter.isConfigured.mockReturnValue(true);
    mockOpenRouter.getModelForTool.mockImplementation(
      (tool: string) => `openrouter-default-${tool}`
    );
    mockComet.isConfigured.mockReturnValue(true);
    mockZenmux.isConfigured.mockReturnValue(true);
    mockReplicate.isConfigured.mockReturnValue(true);
    mockReplicate.getModelForTool.mockImplementation(
      (tool: string) => `replicate-default-${tool}`
    );
    mockFaceSwapService.isConfigured.mockReturnValue(false);

    mockEnsureBase64.mockImplementation(async (input: string) => input);
    mockEnsureUrl.mockImplementation(async (input: string) => input);
    mockDeductCredits.mockImplementation(
      async (_uid: string, amount: number) => ({
        transactionId: 'tx-receipt-1',
        subscriptionId: 'sub-1',
        amount,
        planDeducted: amount,
        addonDeducted: 0,
        balanceBefore: 100,
        balanceAfter: 100 - amount,
      })
    );
    mockRefundCredits.mockResolvedValue(true);
    mockWatermark.mockImplementation(async (_uid: string, urls: string[]) => ({
      displayUrls: urls,
      originalUrls: urls,
      originalPublicIds: [],
      watermarked: false,
    }));
    mockQueueFactory.mockReturnValue({
      isReady: () => false,
      executeViaQueue: jest.fn(),
    } as any);
  });

  // ── 1. aiGenerate ────────────────────────────────────────────────

  describe('aiGenerate', () => {
    it.each([
      { label: 'flash', tier: 'flash', expectedCost: 4 },
      { label: 'standard', tier: 'standard', expectedCost: 10 },
      { label: 'pro', tier: 'pro', expectedCost: 20 },
      { label: 'omitted (default)', tier: undefined, expectedCost: 10 },
    ])(
      'deducts $expectedCost credits before calling provider for $label tier',
      async ({ tier, expectedCost }) => {
        mockOpenRouter.generateImages.mockResolvedValue([SAMPLE_OUT_URL]);

        const body: Record<string, unknown> = { prompt: 'Epic thumbnail' };
        if (tier !== undefined) body.tier = tier;
        const res = makeRes();

        await aiGenerate(makeReq(body), res);

        expect(mockDeductCredits).toHaveBeenCalledWith(
          USER_ID,
          expectedCost,
          expect.any(String)
        );
        expectDeductedBeforeProvider(
          mockDeductCredits,
          mockOpenRouter.generateImages
        );
        expect(res.status).toHaveBeenCalledWith(200);
        expect(res.json).toHaveBeenCalledWith(
          expect.objectContaining({
            success: true,
            images: [SAMPLE_OUT_URL],
            originals: [SAMPLE_OUT_URL],
          })
        );
        expect(mockRefundCredits).not.toHaveBeenCalled();
      }
    );

    it.each([
      { tier: 'flash', expectedCost: 4 },
      { tier: 'standard', expectedCost: 10 },
      { tier: 'pro', expectedCost: 20 },
      { tier: undefined, expectedCost: 10 },
    ])(
      'returns 402 and does not call AI provider when credits are insufficient ($tier)',
      async ({ tier, expectedCost }) => {
        mockDeductCredits.mockResolvedValue(null);

        const body: Record<string, unknown> = { prompt: 'Epic thumbnail' };
        if (tier !== undefined) body.tier = tier;
        const res = makeRes();

        await aiGenerate(makeReq(body), res);

        expect(res.status).toHaveBeenCalledWith(402);
        expect(res.json).toHaveBeenCalledWith({
          error: 'Insufficient credits',
          required: expectedCost,
        });
        expect(mockOpenRouter.generateImages).not.toHaveBeenCalled();
        expect(mockComet.generateImages).not.toHaveBeenCalled();
        expect(mockZenmux.generateImages).not.toHaveBeenCalled();
        expect(mockRefundCredits).not.toHaveBeenCalled();
      }
    );

    it.each([
      { tier: 'flash', expectedCost: 4 },
      { tier: 'standard', expectedCost: 10 },
      { tier: 'pro', expectedCost: 20 },
      { tier: undefined, expectedCost: 10 },
    ])(
      'refunds exact $expectedCost credits when AI provider fails ($tier)',
      async ({ tier, expectedCost }) => {
        mockOpenRouter.generateImages.mockRejectedValue(
          new Error('OpenRouter error')
        );

        const body: Record<string, unknown> = { prompt: 'Epic thumbnail' };
        if (tier !== undefined) body.tier = tier;
        const res = makeRes();

        await aiGenerate(makeReq(body), res);

        expect(mockRefundCredits).toHaveBeenCalledWith(
          USER_ID,
          expectedCost,
          'AI generate failed',
          expect.objectContaining({ transactionId: 'tx-receipt-1' })
        );
        expect(res.status).toHaveBeenCalledWith(500);
      }
    );
    it('omits unwatermarked originals from JSON response for free-tier users', async () => {
      mockOpenRouter.generateImages.mockResolvedValue([SAMPLE_OUT_URL]);
      mockWatermark.mockResolvedValueOnce({
        displayUrls: ['https://cdn.example.com/watermarked.png'],
        originalUrls: ['https://cdn.example.com/clean-secret.png'],
        originalPublicIds: ['orig-1'],
        watermarked: true,
      });

      const res = makeRes();
      await aiGenerate(makeReq({ prompt: 'Epic', tier: 'flash' }), res);

      expect(res.status).toHaveBeenCalledWith(200);
      const payload = res.json.mock.calls[0][0];
      expect(payload.images).toEqual([
        'https://cdn.example.com/watermarked.png',
      ]);
      expect(payload).not.toHaveProperty('originals');
    });

    it('ignores client modelOverride so flash tier cannot invoke pro model', async () => {
      mockOpenRouter.generateImages.mockResolvedValue([SAMPLE_OUT_URL]);
      const res = makeRes();

      await aiGenerate(
        makeReq({
          prompt: 'Epic',
          tier: 'flash',
          model: 'google/gemini-nano-banana-3',
        }),
        res
      );

      expect(mockDeductCredits).toHaveBeenCalledWith(
        USER_ID,
        4,
        expect.any(String)
      );
      expect(mockOpenRouter.generateImages).toHaveBeenCalledWith(
        'Epic',
        'black-forest-labs/flux-3-1-image',
        'thumbnail'
      );
    });
  });

  // ── 2. aiInpaint ─────────────────────────────────────────────────

  describe('aiInpaint', () => {
    it.each([
      { tier: 'flash', expectedCost: 4 },
      { tier: 'standard', expectedCost: 10 },
      { tier: 'pro', expectedCost: 20 },
    ])(
      'deducts $expectedCost credits before calling OpenRouter for $tier tier',
      async ({ tier, expectedCost }) => {
        mockOpenRouter.inpaintImage.mockResolvedValue([SAMPLE_OUT_URL]);
        const res = makeRes();

        await aiInpaint(
          makeReq({
            image: SAMPLE_IMAGE,
            mask: 'mask-data',
            prompt: 'Add hat',
            tier,
          }),
          res
        );

        expect(mockDeductCredits).toHaveBeenCalledWith(
          USER_ID,
          expectedCost,
          expect.any(String)
        );
        expectDeductedBeforeProvider(
          mockDeductCredits,
          mockOpenRouter.inpaintImage
        );
        expect(res.status).toHaveBeenCalledWith(200);
        expect(res.json).toHaveBeenCalledWith(
          expect.objectContaining({
            success: true,
            images: [SAMPLE_OUT_URL],
            originals: [SAMPLE_OUT_URL],
          })
        );
        expect(mockRefundCredits).not.toHaveBeenCalled();
      }
    );

    it.each([
      { tier: 'flash', expectedCost: 4 },
      { tier: 'standard', expectedCost: 10 },
      { tier: 'pro', expectedCost: 20 },
    ])(
      'returns 402 and does not call OpenRouter when credits are insufficient ($tier)',
      async ({ tier, expectedCost }) => {
        mockDeductCredits.mockResolvedValue(null);
        const res = makeRes();

        await aiInpaint(
          makeReq({ image: SAMPLE_IMAGE, prompt: 'Add hat', tier }),
          res
        );

        expect(res.status).toHaveBeenCalledWith(402);
        expect(res.json).toHaveBeenCalledWith({
          error: 'Insufficient credits',
          required: expectedCost,
        });
        expect(mockOpenRouter.inpaintImage).not.toHaveBeenCalled();
        expect(mockRefundCredits).not.toHaveBeenCalled();
      }
    );

    it.each([
      { tier: 'flash', expectedCost: 4 },
      { tier: 'standard', expectedCost: 10 },
      { tier: 'pro', expectedCost: 20 },
    ])(
      'refunds $expectedCost credits when OpenRouter inpaint fails ($tier)',
      async ({ tier, expectedCost }) => {
        mockOpenRouter.inpaintImage.mockRejectedValue(
          new Error('Inpaint API failed')
        );
        const res = makeRes();

        await aiInpaint(
          makeReq({ image: SAMPLE_IMAGE, prompt: 'Add hat', tier }),
          res
        );

        expect(mockRefundCredits).toHaveBeenCalledWith(
          USER_ID,
          expectedCost,
          'AI inpaint failed',
          expect.objectContaining({ transactionId: 'tx-receipt-1' })
        );
        expect(res.status).toHaveBeenCalledWith(500);
      }
    );

    it('returns HTTP 400 and refunds credits when ensureBase64 throws SafeUrlError', async () => {
      mockEnsureBase64.mockRejectedValueOnce(
        new SafeUrlError('URL resolves to a restricted IP address')
      );
      const res = makeRes();

      await aiInpaint(
        makeReq({
          image: 'https://rebind.example.com/pic.png',
          prompt: 'Add hat',
          tier: 'standard',
        }),
        res
      );

      expect(mockRefundCredits).toHaveBeenCalledWith(
        USER_ID,
        10,
        'AI inpaint failed',
        expect.objectContaining({ transactionId: 'tx-receipt-1' })
      );
      expect(res.status).toHaveBeenCalledWith(400);
      expect(res.json).toHaveBeenCalledWith({
        error: 'URL resolves to a restricted IP address',
      });
    });
  });

  // ── 3. aiFaceSwap ────────────────────────────────────────────────

  describe('aiFaceSwap', () => {
    it('deducts 4 credits before calling Replicate InsightFace for flash tier when configured', async () => {
      mockFaceSwapService.isConfigured.mockReturnValue(true);
      mockFaceSwapService.swapFace.mockResolvedValue({
        url: SAMPLE_OUT_URL,
        pipeline: 'replicate:insightface',
      });
      const res = makeRes();

      await aiFaceSwap(
        makeReq({
          sourceImage: SAMPLE_IMAGE,
          targetImage: SAMPLE_IMAGE,
          tier: 'flash',
        }),
        res
      );

      expect(mockDeductCredits).toHaveBeenCalledWith(
        USER_ID,
        4,
        'AI face-swap - flash tier'
      );
      expectDeductedBeforeProvider(
        mockDeductCredits,
        mockFaceSwapService.swapFace
      );
      expect(mockOpenRouter.faceSwapImage).not.toHaveBeenCalled();
      expect(res.status).toHaveBeenCalledWith(200);
      expect(res.json).toHaveBeenCalledWith(
        expect.objectContaining({
          success: true,
          images: [SAMPLE_OUT_URL],
          pipeline: 'replicate:insightface',
        })
      );
    });

    it('returns 503 without deducting credits for flash tier when Replicate face swap is not configured', async () => {
      mockFaceSwapService.isConfigured.mockReturnValue(false);
      const res = makeRes();

      await aiFaceSwap(
        makeReq({
          sourceImage: SAMPLE_IMAGE,
          targetImage: SAMPLE_IMAGE,
          tier: 'flash',
        }),
        res
      );

      expect(res.status).toHaveBeenCalledWith(503);
      expect(res.json).toHaveBeenCalledWith({
        error: expect.stringContaining('REPLICATE_API_KEY'),
      });
      expect(mockDeductCredits).not.toHaveBeenCalled();
      expect(mockOpenRouter.faceSwapImage).not.toHaveBeenCalled();
      expect(mockFaceSwapService.swapFace).not.toHaveBeenCalled();
    });

    it('forwards targetFaceIndex prompt instruction to OpenRouter on standard and pro tiers', async () => {
      mockOpenRouter.faceSwapImage.mockResolvedValue([SAMPLE_OUT_URL]);
      const res = makeRes();

      await aiFaceSwap(
        makeReq({
          sourceImage: SAMPLE_IMAGE,
          targetImage: SAMPLE_IMAGE,
          targetFaceIndex: 1,
          tier: 'standard',
        }),
        res
      );

      expect(res.status).toHaveBeenCalledWith(200);
      expect(mockOpenRouter.faceSwapImage).toHaveBeenCalledWith(
        SAMPLE_IMAGE,
        SAMPLE_IMAGE,
        expect.stringContaining('Target face #2'),
        expect.any(String)
      );
    });

    it('passes empty face selection prompt when targetFaceIndex is omitted on standard tier', async () => {
      mockOpenRouter.faceSwapImage.mockResolvedValue([SAMPLE_OUT_URL]);
      const res = makeRes();

      await aiFaceSwap(
        makeReq({
          sourceImage: SAMPLE_IMAGE,
          targetImage: SAMPLE_IMAGE,
          tier: 'standard',
        }),
        res
      );

      expect(res.status).toHaveBeenCalledWith(200);
      expect(mockOpenRouter.faceSwapImage).toHaveBeenCalledWith(
        SAMPLE_IMAGE,
        SAMPLE_IMAGE,
        '',
        expect.any(String)
      );
    });

    it('passes empty face selection prompt when targetFaceIndex is non-numeric on standard tier', async () => {
      mockOpenRouter.faceSwapImage.mockResolvedValue([SAMPLE_OUT_URL]);
      const res = makeRes();

      await aiFaceSwap(
        makeReq({
          sourceImage: SAMPLE_IMAGE,
          targetImage: SAMPLE_IMAGE,
          targetFaceIndex: 'abc',
          tier: 'standard',
        }),
        res
      );

      expect(res.status).toHaveBeenCalledWith(200);
      expect(mockOpenRouter.faceSwapImage).toHaveBeenCalledWith(
        SAMPLE_IMAGE,
        SAMPLE_IMAGE,
        '',
        expect.any(String)
      );
    });

    it.each([
      { label: 'whitespace string', value: '   ' },
      { label: 'boolean false', value: false },
      { label: 'hex string', value: '0x1' },
      { label: 'negative number', value: -1 },
      { label: 'float', value: 1.5 },
    ])(
      'passes empty face selection prompt when targetFaceIndex is $label on standard tier',
      async ({ value }) => {
        mockOpenRouter.faceSwapImage.mockResolvedValue([SAMPLE_OUT_URL]);
        const res = makeRes();

        await aiFaceSwap(
          makeReq({
            sourceImage: SAMPLE_IMAGE,
            targetImage: SAMPLE_IMAGE,
            targetFaceIndex: value,
            tier: 'standard',
          }),
          res
        );

        expect(res.status).toHaveBeenCalledWith(200);
        expect(mockOpenRouter.faceSwapImage).toHaveBeenCalledWith(
          SAMPLE_IMAGE,
          SAMPLE_IMAGE,
          '',
          expect.any(String)
        );
      }
    );

    it('forwards Target face #1 prompt when targetFaceIndex is string "0" on standard tier', async () => {
      mockOpenRouter.faceSwapImage.mockResolvedValue([SAMPLE_OUT_URL]);
      const res = makeRes();

      await aiFaceSwap(
        makeReq({
          sourceImage: SAMPLE_IMAGE,
          targetImage: SAMPLE_IMAGE,
          targetFaceIndex: '0',
          tier: 'standard',
        }),
        res
      );

      expect(res.status).toHaveBeenCalledWith(200);
      expect(mockOpenRouter.faceSwapImage).toHaveBeenCalledWith(
        SAMPLE_IMAGE,
        SAMPLE_IMAGE,
        expect.stringContaining('Target face #1'),
        expect.any(String)
      );
    });

    it('forwards Target face #1 prompt when targetFaceIndex is explicitly 0 on standard tier', async () => {
      mockOpenRouter.faceSwapImage.mockResolvedValue([SAMPLE_OUT_URL]);
      const res = makeRes();

      await aiFaceSwap(
        makeReq({
          sourceImage: SAMPLE_IMAGE,
          targetImage: SAMPLE_IMAGE,
          targetFaceIndex: 0,
          tier: 'standard',
        }),
        res
      );

      expect(res.status).toHaveBeenCalledWith(200);
      expect(mockOpenRouter.faceSwapImage).toHaveBeenCalledWith(
        SAMPLE_IMAGE,
        SAMPLE_IMAGE,
        expect.stringContaining('Target face #1'),
        expect.any(String)
      );
    });

    it.each([
      { tier: 'standard', expectedCost: 10 },
      { tier: 'pro', expectedCost: 20 },
    ])(
      'deducts $expectedCost credits before calling OpenRouter for $tier tier',
      async ({ tier, expectedCost }) => {
        mockOpenRouter.faceSwapImage.mockResolvedValue([SAMPLE_OUT_URL]);
        const res = makeRes();

        await aiFaceSwap(
          makeReq({
            sourceImage: SAMPLE_IMAGE,
            targetImage: SAMPLE_IMAGE,
            tier,
          }),
          res
        );

        expect(mockDeductCredits).toHaveBeenCalledWith(
          USER_ID,
          expectedCost,
          `AI face-swap - ${tier} tier`
        );
        expectDeductedBeforeProvider(
          mockDeductCredits,
          mockOpenRouter.faceSwapImage
        );
        expect(mockFaceSwapService.swapFace).not.toHaveBeenCalled();
        expect(res.status).toHaveBeenCalledWith(200);
      }
    );

    it.each([
      { tier: 'flash', replicateConfigured: true, expectedCost: 4 },
      { tier: 'standard', replicateConfigured: false, expectedCost: 10 },
      { tier: 'pro', replicateConfigured: false, expectedCost: 20 },
    ])(
      'returns 402 and does not call provider when credits are insufficient ($tier, replicate=$replicateConfigured)',
      async ({ tier, replicateConfigured, expectedCost }) => {
        mockFaceSwapService.isConfigured.mockReturnValue(replicateConfigured);
        mockDeductCredits.mockResolvedValue(null);
        const res = makeRes();

        await aiFaceSwap(
          makeReq({
            sourceImage: SAMPLE_IMAGE,
            targetImage: SAMPLE_IMAGE,
            tier,
          }),
          res
        );

        expect(res.status).toHaveBeenCalledWith(402);
        expect(res.json).toHaveBeenCalledWith({
          error: 'Insufficient credits',
          required: expectedCost,
        });
        expect(mockFaceSwapService.swapFace).not.toHaveBeenCalled();
        expect(mockOpenRouter.faceSwapImage).not.toHaveBeenCalled();
        expect(mockRefundCredits).not.toHaveBeenCalled();
      }
    );

    it('refunds 4 credits when Replicate InsightFace fails (flash)', async () => {
      mockFaceSwapService.isConfigured.mockReturnValue(true);
      mockFaceSwapService.swapFace.mockRejectedValue(
        new Error('InsightFace failed')
      );
      const res = makeRes();

      await aiFaceSwap(
        makeReq({
          sourceImage: SAMPLE_IMAGE,
          targetImage: SAMPLE_IMAGE,
          tier: 'flash',
        }),
        res
      );

      expect(mockRefundCredits).toHaveBeenCalledWith(
        USER_ID,
        4,
        'AI face-swap failed',
        expect.objectContaining({ transactionId: 'tx-receipt-1' })
      );
      expect(res.status).toHaveBeenCalledWith(500);
    });

    it.each([
      { tier: 'standard', expectedCost: 10 },
      { tier: 'pro', expectedCost: 20 },
    ])(
      'refunds $expectedCost credits when OpenRouter face swap fails ($tier)',
      async ({ tier, expectedCost }) => {
        mockFaceSwapService.isConfigured.mockReturnValue(false);
        mockOpenRouter.faceSwapImage.mockRejectedValue(
          new Error('FaceSwap API failed')
        );
        const res = makeRes();

        await aiFaceSwap(
          makeReq({
            sourceImage: SAMPLE_IMAGE,
            targetImage: SAMPLE_IMAGE,
            tier,
          }),
          res
        );

        expect(mockRefundCredits).toHaveBeenCalledWith(
          USER_ID,
          expectedCost,
          'AI face-swap failed',
          expect.objectContaining({ transactionId: 'tx-receipt-1' })
        );
        expect(res.status).toHaveBeenCalledWith(500);
      }
    );
  });

  // ── 4. aiUpscale ─────────────────────────────────────────────────

  describe('aiUpscale', () => {
    it('deducts 8 credits (standard upscale cost) on Replicate path when no tier or modelOverride is passed', async () => {
      mockReplicate.upscale.mockResolvedValue(SAMPLE_OUT_URL);
      const res = makeRes();

      await aiUpscale(makeReq({ image: SAMPLE_IMAGE, scale: '2x' }), res);

      expect(mockDeductCredits).toHaveBeenCalledWith(
        USER_ID,
        8,
        'AI upscale - replicate'
      );
      expectDeductedBeforeProvider(mockDeductCredits, mockReplicate.upscale);
      expect(mockOpenRouter.upscaleImage).not.toHaveBeenCalled();
      expect(res.status).toHaveBeenCalledWith(200);
      expect(res.json).toHaveBeenCalledWith(
        expect.objectContaining({
          success: true,
          images: [SAMPLE_OUT_URL],
          provider: 'replicate',
          scale: '2x',
        })
      );
    });

    it('deducts 8 credits on OpenRouter standard tier (2x)', async () => {
      mockOpenRouter.upscaleImage.mockResolvedValue([SAMPLE_OUT_URL]);
      const res = makeRes();

      await aiUpscale(
        makeReq({ image: SAMPLE_IMAGE, tier: 'standard', scale: '2x' }),
        res
      );

      expect(mockDeductCredits).toHaveBeenCalledWith(
        USER_ID,
        8,
        'AI upscale - openrouter'
      );
      expectDeductedBeforeProvider(
        mockDeductCredits,
        mockOpenRouter.upscaleImage
      );
      expect(mockReplicate.upscale).not.toHaveBeenCalled();
      expect(mockOpenRouter.upscaleImage).toHaveBeenCalledWith(
        SAMPLE_IMAGE,
        '2x',
        'bytedance-seed/seedream-5-5'
      );
      expect(res.status).toHaveBeenCalledWith(200);
    });

    it('deducts 25 credits on OpenRouter pro tier (4x)', async () => {
      mockOpenRouter.upscaleImage.mockResolvedValue([SAMPLE_OUT_URL]);
      const res = makeRes();

      await aiUpscale(
        makeReq({ image: SAMPLE_IMAGE, tier: 'pro', scale: '4x' }),
        res
      );

      expect(mockDeductCredits).toHaveBeenCalledWith(
        USER_ID,
        25,
        'AI upscale - openrouter'
      );
      expectDeductedBeforeProvider(
        mockDeductCredits,
        mockOpenRouter.upscaleImage
      );
      expect(mockReplicate.upscale).not.toHaveBeenCalled();
      expect(mockOpenRouter.upscaleImage).toHaveBeenCalledWith(
        SAMPLE_IMAGE,
        '4x',
        'google/gemini-nano-banana-3'
      );
      expect(res.status).toHaveBeenCalledWith(200);
    });

    it('returns 400 SCALE_TIER_MISMATCH for standard tier + 4x without calling deductCredits or provider', async () => {
      const res = makeRes();

      await aiUpscale(
        makeReq({ image: SAMPLE_IMAGE, tier: 'standard', scale: '4x' }),
        res
      );

      expect(res.status).toHaveBeenCalledWith(400);
      expect(res.json).toHaveBeenCalledWith(
        expect.objectContaining({
          code: 'SCALE_TIER_MISMATCH',
        })
      );
      expect(mockDeductCredits).not.toHaveBeenCalled();
      expect(mockReplicate.upscale).not.toHaveBeenCalled();
      expect(mockOpenRouter.upscaleImage).not.toHaveBeenCalled();
    });

    it.each([
      {
        label: 'replicate default',
        body: { image: SAMPLE_IMAGE, scale: '2x' },
        expectedCost: 8,
      },
      {
        label: 'openrouter standard 2x',
        body: { image: SAMPLE_IMAGE, tier: 'standard', scale: '2x' },
        expectedCost: 8,
      },
      {
        label: 'openrouter pro 4x',
        body: { image: SAMPLE_IMAGE, tier: 'pro', scale: '4x' },
        expectedCost: 25,
      },
    ])(
      'returns 402 and does not call provider when credits are insufficient ($label)',
      async ({ body, expectedCost }) => {
        mockDeductCredits.mockResolvedValue(null);
        const res = makeRes();

        await aiUpscale(makeReq(body), res);

        expect(res.status).toHaveBeenCalledWith(402);
        expect(res.json).toHaveBeenCalledWith({
          error: 'Insufficient credits',
          required: expectedCost,
        });
        expect(mockReplicate.upscale).not.toHaveBeenCalled();
        expect(mockOpenRouter.upscaleImage).not.toHaveBeenCalled();
        expect(mockRefundCredits).not.toHaveBeenCalled();
      }
    );

    it('refunds 8 credits when Replicate upscale fails', async () => {
      mockReplicate.upscale.mockRejectedValue(new Error('Replicate failed'));
      const res = makeRes();

      await aiUpscale(makeReq({ image: SAMPLE_IMAGE, scale: '2x' }), res);

      expect(mockRefundCredits).toHaveBeenCalledWith(
        USER_ID,
        8,
        'AI upscale failed',
        expect.objectContaining({ transactionId: 'tx-receipt-1' })
      );
      expect(res.status).toHaveBeenCalledWith(500);
    });

    it('refunds 25 credits when OpenRouter pro 4x upscale fails', async () => {
      mockOpenRouter.upscaleImage.mockRejectedValue(
        new Error('OpenRouter failed')
      );
      const res = makeRes();

      await aiUpscale(
        makeReq({ image: SAMPLE_IMAGE, tier: 'pro', scale: '4x' }),
        res
      );

      expect(mockRefundCredits).toHaveBeenCalledWith(
        USER_ID,
        25,
        'AI upscale failed',
        expect.objectContaining({ transactionId: 'tx-receipt-1' })
      );
      expect(res.status).toHaveBeenCalledWith(500);
    });
  });

  // ── 5. aiRemoveBackground ────────────────────────────────────────

  describe('aiRemoveBackground', () => {
    it('deducts 4 credits before calling Replicate when configured', async () => {
      mockReplicate.removeBackground.mockResolvedValue(SAMPLE_OUT_URL);
      const res = makeRes();

      await aiRemoveBackground(makeReq({ image: SAMPLE_IMAGE }), res);

      expect(mockDeductCredits).toHaveBeenCalledWith(
        USER_ID,
        4,
        'AI remove-background'
      );
      expectDeductedBeforeProvider(
        mockDeductCredits,
        mockReplicate.removeBackground
      );
      expect(mockOpenRouter.removeBackground).not.toHaveBeenCalled();
      expect(res.status).toHaveBeenCalledWith(200);
    });

    it('deducts 4 credits and falls back to OpenRouter when Replicate is not configured', async () => {
      mockReplicate.isConfigured.mockReturnValue(false);
      mockOpenRouter.removeBackground.mockResolvedValue([SAMPLE_OUT_URL]);
      const res = makeRes();

      await aiRemoveBackground(makeReq({ image: SAMPLE_IMAGE }), res);

      expect(mockDeductCredits).toHaveBeenCalledWith(
        USER_ID,
        4,
        'AI remove-background'
      );
      expectDeductedBeforeProvider(
        mockDeductCredits,
        mockOpenRouter.removeBackground
      );
      expect(res.status).toHaveBeenCalledWith(200);
    });

    it('returns 402 and does not call either provider when credits are insufficient', async () => {
      mockDeductCredits.mockResolvedValue(null);
      const res = makeRes();

      await aiRemoveBackground(makeReq({ image: SAMPLE_IMAGE }), res);

      expect(res.status).toHaveBeenCalledWith(402);
      expect(res.json).toHaveBeenCalledWith({
        error: 'Insufficient credits',
        required: 4,
      });
      expect(mockReplicate.removeBackground).not.toHaveBeenCalled();
      expect(mockOpenRouter.removeBackground).not.toHaveBeenCalled();
      expect(mockRefundCredits).not.toHaveBeenCalled();
    });

    it('refunds 4 credits when Replicate removeBackground fails', async () => {
      mockReplicate.removeBackground.mockRejectedValue(
        new Error('Remove BG failed')
      );
      const res = makeRes();

      await aiRemoveBackground(makeReq({ image: SAMPLE_IMAGE }), res);

      expect(mockRefundCredits).toHaveBeenCalledWith(
        USER_ID,
        4,
        'AI remove-background failed',
        expect.objectContaining({ transactionId: 'tx-receipt-1' })
      );
      expect(res.status).toHaveBeenCalledWith(500);
    });

    it('refunds 4 credits when OpenRouter fallback removeBackground fails', async () => {
      mockReplicate.isConfigured.mockReturnValue(false);
      mockOpenRouter.removeBackground.mockRejectedValue(
        new Error('OpenRouter remove BG failed')
      );
      const res = makeRes();

      await aiRemoveBackground(makeReq({ image: SAMPLE_IMAGE }), res);

      expect(mockRefundCredits).toHaveBeenCalledWith(
        USER_ID,
        4,
        'AI remove-background failed',
        expect.objectContaining({ transactionId: 'tx-receipt-1' })
      );
      expect(res.status).toHaveBeenCalledWith(500);
    });
  });

  // ── 6. aiEnhance ─────────────────────────────────────────────────

  describe('aiEnhance', () => {
    it('deducts 4 credits, calls getModelForTool("enhance"), and invokes enhanceImage', async () => {
      mockOpenRouter.enhanceImage.mockResolvedValue([SAMPLE_OUT_URL]);
      const res = makeRes();

      await aiEnhance(makeReq({ image: SAMPLE_IMAGE }), res);

      expect(mockOpenRouter.getModelForTool).toHaveBeenCalledWith('enhance');
      expect(mockDeductCredits).toHaveBeenCalledWith(USER_ID, 4, 'AI enhance');
      expectDeductedBeforeProvider(
        mockDeductCredits,
        mockOpenRouter.enhanceImage
      );
      expect(res.status).toHaveBeenCalledWith(200);
    });

    it('returns 402 and does not call enhanceImage when credits are insufficient', async () => {
      mockDeductCredits.mockResolvedValue(null);
      const res = makeRes();

      await aiEnhance(makeReq({ image: SAMPLE_IMAGE }), res);

      expect(res.status).toHaveBeenCalledWith(402);
      expect(res.json).toHaveBeenCalledWith({
        error: 'Insufficient credits',
        required: 4,
      });
      expect(mockOpenRouter.enhanceImage).not.toHaveBeenCalled();
      expect(mockRefundCredits).not.toHaveBeenCalled();
    });

    it('refunds 4 credits when enhanceImage fails', async () => {
      mockOpenRouter.enhanceImage.mockRejectedValue(
        new Error('Enhance API failed')
      );
      const res = makeRes();

      await aiEnhance(makeReq({ image: SAMPLE_IMAGE }), res);

      expect(mockRefundCredits).toHaveBeenCalledWith(
        USER_ID,
        4,
        'AI enhance failed',
        expect.objectContaining({ transactionId: 'tx-receipt-1' })
      );
      expect(res.status).toHaveBeenCalledWith(500);
    });
  });

  // ── 7. aiSegment ─────────────────────────────────────────────────

  describe('aiSegment', () => {
    it('deducts 3 credits before calling Replicate segment (auto)', async () => {
      mockReplicate.segment.mockResolvedValue({
        masks: [{ url: 'mask-1', score: 0.99 }],
        combinedMask: 'combined',
        predictionId: 'pred-1',
      });
      const res = makeRes();

      await aiSegment(makeReq({ image: SAMPLE_IMAGE }), res);

      expect(mockDeductCredits).toHaveBeenCalledWith(
        USER_ID,
        3,
        'AI segment (SAM auto)'
      );
      expectDeductedBeforeProvider(mockDeductCredits, mockReplicate.segment);
      expect(res.status).toHaveBeenCalledWith(200);
    });

    it('returns 402 and does not call Replicate segment when credits are insufficient', async () => {
      mockDeductCredits.mockResolvedValue(null);
      const res = makeRes();

      await aiSegment(makeReq({ image: SAMPLE_IMAGE }), res);

      expect(res.status).toHaveBeenCalledWith(402);
      expect(res.json).toHaveBeenCalledWith({
        error: 'Insufficient credits',
        required: 3,
      });
      expect(mockReplicate.segment).not.toHaveBeenCalled();
      expect(mockReplicate.segmentInteractive).not.toHaveBeenCalled();
      expect(mockRefundCredits).not.toHaveBeenCalled();
    });

    it('refunds 3 credits when Replicate segment fails', async () => {
      mockReplicate.segment.mockRejectedValue(new Error('SAM failed'));
      const res = makeRes();

      await aiSegment(makeReq({ image: SAMPLE_IMAGE }), res);

      expect(mockRefundCredits).toHaveBeenCalledWith(
        USER_ID,
        3,
        'AI segment failed',
        expect.objectContaining({ transactionId: 'tx-receipt-1' })
      );
      expect(res.status).toHaveBeenCalledWith(500);
    });
  });

  // ── 8. aiDecompose ───────────────────────────────────────────────

  describe('aiDecompose', () => {
    const mockSmart = smartDecomposeService as jest.Mocked<
      typeof smartDecomposeService
    >;
    const mockFal = falService as jest.Mocked<typeof falService>;

    beforeEach(() => {
      mockFal.isConfigured.mockReturnValue(false);
    });

    it('deducts 14 credits for quick decompose (default)', async () => {
      mockSmart.quickDecompose.mockResolvedValue({
        mode: 'quick',
        provider: 'replicate',
        sourceSize: { width: 100, height: 100 },
        background: {
          name: 'Clean Plate Background',
          imageUrl: SAMPLE_OUT_URL,
          bounds: { x: 0, y: 0, width: 100, height: 100 },
          cleanPlateStatus: 'clean',
        },
        layers: [
          {
            name: 'Foreground Subject',
            imageUrl: SAMPLE_OUT_URL,
            bounds: { x: 10, y: 10, width: 40, height: 40 },
            score: 0.16,
            zOrder: 1,
          },
        ],
        pipeline: 'replicate:test',
      });
      const res = makeRes();

      await aiDecompose(makeReq({ image: SAMPLE_IMAGE }), res);

      expect(ensureBase64).toHaveBeenCalledWith(SAMPLE_IMAGE);
      expect(mockDeductCredits).toHaveBeenCalledWith(
        USER_ID,
        14,
        'AI decompose (auto-layer extraction)'
      );
      expectDeductedBeforeProvider(mockDeductCredits, mockSmart.quickDecompose);
      expect(res.status).toHaveBeenCalledWith(200);
    });

    it('deducts 16 credits for multi-object decompose and 18 credits with includeText', async () => {
      mockSmart.quickDecompose.mockResolvedValue({
        mode: 'multi-object',
        provider: 'replicate',
        sourceSize: { width: 100, height: 100 },
        background: {
          name: 'Clean Plate Background',
          imageUrl: SAMPLE_OUT_URL,
          bounds: { x: 0, y: 0, width: 100, height: 100 },
          cleanPlateStatus: 'clean',
        },
        layers: [],
        pipeline: 'replicate:multi',
      });

      const res1 = makeRes();
      await aiDecompose(
        makeReq({ image: SAMPLE_IMAGE, mode: 'multi-object' }),
        res1
      );
      expect(mockDeductCredits).toHaveBeenCalledWith(
        USER_ID,
        16,
        'AI decompose (auto-layer extraction)'
      );

      const res2 = makeRes();
      await aiDecompose(
        makeReq({
          image: SAMPLE_IMAGE,
          mode: 'multi-object',
          includeText: true,
        }),
        res2
      );
      expect(mockDeductCredits).toHaveBeenCalledWith(
        USER_ID,
        18,
        'AI decompose (auto-layer extraction)'
      );
    });

    it('supports legacy mode routing to replicateService.decompose', async () => {
      mockReplicate.decompose.mockResolvedValue({
        layers: [
          {
            name: 'layer-1',
            imageBase64: SAMPLE_OUT_URL,
            bounds: { x: 0, y: 0, width: 100, height: 100 },
            score: 0.99,
          },
        ],
        predictionId: 'pred-2',
        pipeline: 'hybrid',
      });
      const res = makeRes();

      await aiDecompose(makeReq({ image: SAMPLE_IMAGE, mode: 'legacy' }), res);

      expect(mockDeductCredits).toHaveBeenCalledWith(
        USER_ID,
        14,
        'AI decompose (auto-layer extraction)'
      );
      expectDeductedBeforeProvider(mockDeductCredits, mockReplicate.decompose);
      expect(res.status).toHaveBeenCalledWith(200);
    });

    it('returns 402 and does not call decompose when credits are insufficient', async () => {
      mockDeductCredits.mockResolvedValue(null);
      const res = makeRes();

      await aiDecompose(makeReq({ image: SAMPLE_IMAGE }), res);

      expect(res.status).toHaveBeenCalledWith(402);
      expect(res.json).toHaveBeenCalledWith({
        error: 'Insufficient credits',
        required: 14,
      });
      expect(mockSmart.quickDecompose).not.toHaveBeenCalled();
      expect(mockRefundCredits).not.toHaveBeenCalled();
    });

    it('refunds 14 credits when quick decompose fails', async () => {
      mockSmart.quickDecompose.mockRejectedValue(new Error('Decompose failed'));
      const res = makeRes();

      await aiDecompose(makeReq({ image: SAMPLE_IMAGE }), res);

      expect(mockRefundCredits).toHaveBeenCalledWith(
        USER_ID,
        14,
        'AI decompose failed',
        expect.objectContaining({ transactionId: 'tx-receipt-1' })
      );
      expect(res.status).toHaveBeenCalledWith(500);
    });

    it('returns 503 before deducting credits when multi-object or includeText lacks OPENROUTER_API_KEY', async () => {
      mockOpenRouter.isConfigured.mockReturnValue(false);
      const res1 = makeRes();
      await aiDecompose(
        makeReq({ image: SAMPLE_IMAGE, mode: 'multi-object' }),
        res1
      );
      expect(res1.status).toHaveBeenCalledWith(503);
      expect(mockDeductCredits).not.toHaveBeenCalled();

      const res2 = makeRes();
      await aiDecompose(
        makeReq({ image: SAMPLE_IMAGE, mode: 'quick', includeText: true }),
        res2
      );
      expect(res2.status).toHaveBeenCalledWith(503);
      expect(mockDeductCredits).not.toHaveBeenCalled();
    });

    it('partially refunds delta when multi-object falls back to quick, OCR fails, or eraser falls back', async () => {
      const mockPartial = refundPartialCredits as jest.Mock;
      mockPartial.mockClear();
      mockSmart.quickDecompose.mockResolvedValue({
        mode: 'quick', // fell back from multi-object (-2)
        provider: 'replicate',
        sourceSize: { width: 100, height: 100 },
        background: {
          name: 'Original Background',
          imageUrl: SAMPLE_OUT_URL,
          bounds: { x: 0, y: 0, width: 100, height: 100 },
          cleanPlateStatus: 'fallback', // eraser failed (-10)
        },
        layers: [],
        textStatus: 'failed', // OCR failed (-2)
        textBlocks: [],
        pipeline: 'replicate:fallback',
      });
      const res = makeRes();

      await aiDecompose(
        makeReq({
          image: SAMPLE_IMAGE,
          mode: 'multi-object',
          includeText: true,
        }),
        res
      );

      // Quoted 18, actual delivered = 4 (remove-bg matting only) -> refund 14
      expect(mockPartial).toHaveBeenCalledWith(
        USER_ID,
        14,
        'AI decompose partial degradation refund',
        expect.objectContaining({ transactionId: 'tx-receipt-1' })
      );
      expect(res.json).toHaveBeenCalledWith(
        expect.objectContaining({
          creditsCharged: 4,
          creditsRefunded: 14,
        })
      );
    });
  });

  // ── 8b. aiMagicGrab ──────────────────────────────────────────────

  describe('aiMagicGrab', () => {
    const mockSmart = smartDecomposeService as jest.Mocked<
      typeof smartDecomposeService
    >;

    it('rejects requests without clicks, box, or prompt (400)', async () => {
      const res = makeRes();
      await aiMagicGrab(makeReq({ image: SAMPLE_IMAGE }), res);
      expect(res.status).toHaveBeenCalledWith(400);
      expect(mockDeductCredits).not.toHaveBeenCalled();
    });

    it('deducts 12 credits with erase and 3 credits for cutout-only', async () => {
      mockSmart.magicGrab.mockResolvedValue({
        provider: 'replicate',
        sourceSize: { width: 100, height: 100 },
        grabbedLayer: {
          name: 'Grabbed Object',
          imageUrl: SAMPLE_OUT_URL,
          bounds: { x: 10, y: 10, width: 20, height: 20 },
          score: 0.04,
          zOrder: 1,
        },
        cleanPlateStatus: 'clean',
      });

      const res1 = makeRes();
      await aiMagicGrab(
        makeReq({ image: SAMPLE_IMAGE, prompt: 'jersey emblem' }),
        res1
      );
      expect(mockDeductCredits).toHaveBeenCalledWith(
        USER_ID,
        12,
        'AI magic-grab (with erase)'
      );
      expect(res1.status).toHaveBeenCalledWith(200);

      const res2 = makeRes();
      await aiMagicGrab(
        makeReq({
          image: SAMPLE_IMAGE,
          clicks: [{ x: 20, y: 20, label: 1 }],
          eraseFromSource: false,
        }),
        res2
      );
      expect(mockDeductCredits).toHaveBeenCalledWith(
        USER_ID,
        3,
        'AI magic-grab (cutout only)'
      );
      expect(res2.status).toHaveBeenCalledWith(200);
    });

    it('refunds 12 credits when magicGrab fails', async () => {
      mockSmart.magicGrab.mockRejectedValue(new Error('Grab failed'));
      const res = makeRes();
      await aiMagicGrab(
        makeReq({ image: SAMPLE_IMAGE, prompt: 'planet' }),
        res
      );
      expect(mockRefundCredits).toHaveBeenCalledWith(
        USER_ID,
        12,
        'AI magic-grab failed',
        expect.objectContaining({ transactionId: 'tx-receipt-1' })
      );
      expect(res.status).toHaveBeenCalledWith(500);
    });

    it('partially refunds 9 credits when magicGrab erase falls back', async () => {
      const mockPartial = refundPartialCredits as jest.Mock;
      mockPartial.mockClear();
      mockSmart.magicGrab.mockResolvedValue({
        provider: 'replicate',
        sourceSize: { width: 100, height: 100 },
        grabbedLayer: {
          name: 'Grabbed Object',
          imageUrl: SAMPLE_OUT_URL,
          bounds: { x: 10, y: 10, width: 20, height: 20 },
          score: 0.04,
          zOrder: 1,
        },
        cleanPlateStatus: 'fallback',
      });

      const res = makeRes();
      await aiMagicGrab(
        makeReq({ image: SAMPLE_IMAGE, prompt: 'emblem' }),
        res
      );

      expect(mockPartial).toHaveBeenCalledWith(
        USER_ID,
        9,
        'AI magic-grab erase fallback refund',
        expect.objectContaining({ transactionId: 'tx-receipt-1' })
      );
      expect(res.json).toHaveBeenCalledWith(
        expect.objectContaining({ creditsCharged: 3, creditsRefunded: 9 })
      );
    });
  });

  // ── 8c. aiGrabText ───────────────────────────────────────────────

  describe('aiGrabText', () => {
    const mockSmart = smartDecomposeService as jest.Mocked<
      typeof smartDecomposeService
    >;

    it('deducts 10 credits with erase and 2 credits for OCR-only', async () => {
      mockSmart.grabText.mockResolvedValue({
        provider: 'openrouter',
        sourceSize: { width: 100, height: 100 },
        textBlocks: [],
        cleanPlateStatus: 'skipped',
      });

      const res1 = makeRes();
      await aiGrabText(makeReq({ image: SAMPLE_IMAGE }), res1);
      expect(mockDeductCredits).toHaveBeenCalledWith(
        USER_ID,
        10,
        'AI grab-text (with erase)'
      );
      // 0 text blocks -> erase skipped -> partial refund of 8 credits (10 - 2)
      expect(refundPartialCredits).toHaveBeenCalledWith(
        USER_ID,
        8,
        'AI grab-text erase skipped/fallback refund',
        expect.objectContaining({ transactionId: 'tx-receipt-1' })
      );
      expect(res1.json).toHaveBeenCalledWith(
        expect.objectContaining({ creditsCharged: 2, creditsRefunded: 8 })
      );

      const res2 = makeRes();
      await aiGrabText(
        makeReq({ image: SAMPLE_IMAGE, eraseFromSource: false }),
        res2
      );
      expect(mockDeductCredits).toHaveBeenCalledWith(
        USER_ID,
        2,
        'AI grab-text (OCR only)'
      );
    });

    it('refunds 10 credits when grabText fails', async () => {
      mockSmart.grabText.mockRejectedValue(new Error('OCR failed'));
      const res = makeRes();
      await aiGrabText(makeReq({ image: SAMPLE_IMAGE }), res);
      expect(mockRefundCredits).toHaveBeenCalledWith(
        USER_ID,
        10,
        'AI grab-text failed',
        expect.objectContaining({ transactionId: 'tx-receipt-1' })
      );
      expect(res.status).toHaveBeenCalledWith(500);
    });
  });

  // ── 9. aiExpand ──────────────────────────────────────────────────

  describe('aiExpand', () => {
    it('deducts 10 credits before calling Replicate expand', async () => {
      mockReplicate.expand.mockResolvedValue(SAMPLE_OUT_URL);
      const res = makeRes();

      await aiExpand(
        makeReq({
          image: SAMPLE_IMAGE,
          direction: 'all',
          prompt: 'extend sky',
        }),
        res
      );

      expect(mockDeductCredits).toHaveBeenCalledWith(
        USER_ID,
        10,
        'AI expand - all'
      );
      expectDeductedBeforeProvider(mockDeductCredits, mockReplicate.expand);
      expect(res.status).toHaveBeenCalledWith(200);
    });

    it('returns 402 and does not call Replicate expand when credits are insufficient', async () => {
      mockDeductCredits.mockResolvedValue(null);
      const res = makeRes();

      await aiExpand(makeReq({ image: SAMPLE_IMAGE, direction: 'all' }), res);

      expect(res.status).toHaveBeenCalledWith(402);
      expect(res.json).toHaveBeenCalledWith({
        error: 'Insufficient credits',
        required: 10,
      });
      expect(mockReplicate.expand).not.toHaveBeenCalled();
      expect(mockRefundCredits).not.toHaveBeenCalled();
    });

    it('refunds 10 credits when Replicate expand fails', async () => {
      mockReplicate.expand.mockRejectedValue(new Error('Expand failed'));
      const res = makeRes();

      await aiExpand(makeReq({ image: SAMPLE_IMAGE, direction: 'all' }), res);

      expect(mockRefundCredits).toHaveBeenCalledWith(
        USER_ID,
        10,
        'AI expand failed',
        expect.objectContaining({ transactionId: 'tx-receipt-1' })
      );
      expect(res.status).toHaveBeenCalledWith(500);
    });
  });

  // ── 10. Tier validation & refundPending surfacing ───────────────

  describe('tier validation & refundPending surfacing', () => {
    it('rejects invalid tiers with 400 INVALID_TIER before deducting credits', async () => {
      const r1 = makeRes();
      await aiGenerate(makeReq({ prompt: 'Hi', tier: 'ultra' }), r1);
      expect(r1.status).toHaveBeenCalledWith(400);
      expect(r1.json).toHaveBeenCalledWith(
        expect.objectContaining({ code: 'INVALID_TIER' })
      );

      const r2 = makeRes();
      await aiInpaint(
        makeReq({ image: SAMPLE_IMAGE, prompt: 'Fix', tier: 123 }),
        r2
      );
      expect(r2.status).toHaveBeenCalledWith(400);
      expect(r2.json).toHaveBeenCalledWith(
        expect.objectContaining({ code: 'INVALID_TIER' })
      );

      const r3 = makeRes();
      await aiFaceSwap(
        makeReq({
          sourceImage: SAMPLE_IMAGE,
          targetImage: SAMPLE_IMAGE,
          tier: 'godmode',
        }),
        r3
      );
      expect(r3.status).toHaveBeenCalledWith(400);
      expect(r3.json).toHaveBeenCalledWith(
        expect.objectContaining({ code: 'INVALID_TIER' })
      );

      const r4 = makeRes();
      await aiUpscale(
        makeReq({ image: SAMPLE_IMAGE, scale: '2x', tier: 'flash' }),
        r4
      );
      expect(r4.status).toHaveBeenCalledWith(400);
      expect(r4.json).toHaveBeenCalledWith(
        expect.objectContaining({ code: 'INVALID_TIER' })
      );

      expect(mockDeductCredits).not.toHaveBeenCalled();
    });

    it('surfaces refundPending: true when refundCredits returns false on aiGenerate failure', async () => {
      mockOpenRouter.generateImages.mockRejectedValueOnce(
        new Error('provider down')
      );
      mockRefundCredits.mockResolvedValueOnce(false);

      const res = makeRes();
      await aiGenerate(makeReq({ prompt: 'Epic', tier: 'pro' }), res);

      expect(res.status).toHaveBeenCalledWith(500);
      expect(res.json).toHaveBeenCalledWith(
        expect.objectContaining({ refundPending: true })
      );
    });

    it('surfaces refundPending: true and preserves creditsCharged when partial refund fails on aiDecompose', async () => {
      const mockSmart = smartDecomposeService as jest.Mocked<
        typeof smartDecomposeService
      >;
      const mockPartial = refundPartialCredits as jest.Mock;
      mockPartial.mockResolvedValueOnce(false);
      mockSmart.quickDecompose.mockResolvedValueOnce({
        mode: 'quick',
        provider: 'replicate',
        sourceSize: { width: 100, height: 100 },
        background: {
          name: 'Orig',
          imageUrl: SAMPLE_OUT_URL,
          bounds: { x: 0, y: 0, width: 100, height: 100 },
          cleanPlateStatus: 'fallback',
        },
        layers: [],
        pipeline: 'replicate:fallback',
      });

      const res = makeRes();
      await aiDecompose(makeReq({ image: SAMPLE_IMAGE }), res);

      expect(res.status).toHaveBeenCalledWith(200);
      expect(res.json).toHaveBeenCalledWith(
        expect.objectContaining({
          creditsCharged: 14,
          creditsRefunded: 0,
          refundPending: true,
        })
      );
    });
  });
});
