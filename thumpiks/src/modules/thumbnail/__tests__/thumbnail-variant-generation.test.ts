const mockDeductCreditsWithReceipt = jest.fn();
const mockRefundCredits = jest.fn();
const mockRefundPartialCredits = jest.fn();
const mockGetBalance = jest.fn();
const mockStorageUpload = jest.fn();
const mockStorageDelete = jest.fn();
const mockGenerateSingle = jest.fn();
const mockGetProject = jest.fn();
const mockGetBrandKit = jest.fn();
const mockCreateThumbnail = jest.fn();

const mockBumpUserProjectCacheVersion = jest.fn().mockResolvedValue(2);
const mockWatermarkImageUrls = jest.fn(
  async (_userId: string, urls: string[]) => ({
    displayUrls: urls,
    displayPublicIds: [] as string[],
    originalUrls: urls,
    originalPublicIds: [] as string[],
    watermarked: false,
  })
);

jest.mock('../../../utils/prisma-factory', () => ({
  getPrisma: jest.fn(() => ({
    project: { findFirst: mockGetProject },
    thumbnail: { create: mockCreateThumbnail },
  })),
}));

jest.mock('../../../services/cache.service', () => ({
  CacheService: {
    getInstance: jest.fn(() => ({})),
  },
}));

jest.mock('../../project/project-cache.util', () => ({
  bumpUserProjectCacheVersion: (...args: any[]) =>
    mockBumpUserProjectCacheVersion(...args),
}));

jest.mock('../watermark.service', () => ({
  watermarkImageUrls: (...args: any[]) => mockWatermarkImageUrls(...args),
}));

jest.mock('../../brand-kit/brand-kit.service', () => ({
  getBrandKitService: jest.fn(() => ({
    getBrandKit: (...args: any[]) => mockGetBrandKit(...args),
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

jest.mock('../../credit/credit.service', () => ({
  deductCreditsWithReceipt: (...args: any[]) =>
    mockDeductCreditsWithReceipt(...args),
  refundCredits: (...args: any[]) => mockRefundCredits(...args),
  refundPartialCredits: (...args: any[]) => mockRefundPartialCredits(...args),
  getBalance: (...args: any[]) => mockGetBalance(...args),
}));

jest.mock('../../storage', () => ({
  getStorageService: jest.fn(() => ({
    uploadThumbnail: (...args: any[]) => mockStorageUpload(...args),
    delete: (...args: any[]) => mockStorageDelete(...args),
  })),
}));

import {
  buildEnrichedPrompt,
  generateThumbnailVariants,
  InMemoryVariantIdempotencyStore,
  PostgresVariantIdempotencyStore,
} from '../thumbnail-variant-generation.service';

describe('thumbnail-variant-generation.service', () => {
  const receipt = {
    transactionId: 'tx-gen-1',
    subscriptionId: 'sub-1',
    amount: 8,
    planDeducted: 8,
    addonDeducted: 0,
    balanceBefore: 20,
    balanceAfter: 12,
  };

  beforeEach(() => {
    jest.clearAllMocks();
    mockGetBalance.mockResolvedValue(20);
    mockDeductCreditsWithReceipt.mockResolvedValue(receipt);
    mockRefundCredits.mockResolvedValue(true);
    mockRefundPartialCredits.mockResolvedValue(true);
    mockGetProject.mockResolvedValue({ id: 'proj-1', userId: 'user-1' });
    mockGetBrandKit.mockResolvedValue({
      logos: [],
      colorPalettes: [],
      fonts: [],
      brandVoice: null,
      photos: [],
      graphics: [],
      icons: [],
      styles: [],
      customCategories: [],
    });
    mockStorageUpload.mockImplementation((_buf: unknown, opts: any) =>
      Promise.resolve({
        publicId: `pub-${opts?.fileName ?? Math.random()}`,
        secureUrl: 'https://res.cloudinary.com/demo/image/upload/v1/thumb.png',
        url: 'https://res.cloudinary.com/demo/image/upload/v1/thumb.png',
      })
    );
    mockStorageDelete.mockResolvedValue({ success: true });
    mockCreateThumbnail.mockImplementation(({ data }: any) =>
      Promise.resolve({
        id: data.id || `thumb-${Math.random().toString(36).slice(2, 8)}`,
        title: data.title,
        imageUrl: data.imageUrl,
        displayImageUrl: data.displayImageUrl ?? data.imageUrl,
        projectId: data.projectId,
        createdAt: new Date('2026-01-01T00:00:00.000Z'),
      })
    );
    mockGenerateSingle.mockResolvedValue(
      'https://res.cloudinary.com/demo/image/upload/v1/generated.png'
    );
  });

  describe('buildEnrichedPrompt', () => {
    it('returns userPrompt unchanged when brandContext is null or empty', () => {
      const prompt = 'Dramatic tech review thumbnail with glowing laptop';
      expect(buildEnrichedPrompt(prompt, null)).toBe(prompt);
      expect(buildEnrichedPrompt(prompt, undefined)).toBe(prompt);
      expect(buildEnrichedPrompt(prompt, {})).toBe(prompt);
    });

    it('puts userPrompt first, caps appended brand block to <= 350 chars, and includes non-override instruction', () => {
      const userPrompt = 'High-contrast gaming showdown thumbnail';
      const brandContext = {
        channelName: 'A'.repeat(200),
        primaryColor: '#FF4500',
        secondaryColor: '#001122',
        styleNotes: 'B'.repeat(400),
        fontFamily: 'Montserrat ExtraBold',
      };

      const enriched = buildEnrichedPrompt(userPrompt, brandContext);

      expect(enriched.startsWith(userPrompt)).toBe(true);
      const appended = enriched.slice(userPrompt.length);
      expect(appended.length).toBeGreaterThan(0);
      expect(appended.length).toBeLessThanOrEqual(350);
      expect(appended.toLowerCase()).toMatch(/do not override|never override/);
    });
  });

  describe('input validation', () => {
    it.each([
      {
        label: 'empty prompt',
        input: { prompt: '   ', variants: 1, tier: 'standard', style: 'bold' },
      },
      {
        label: 'prompt > 1000 chars',
        input: {
          prompt: 'x'.repeat(1001),
          variants: 1,
          tier: 'standard',
          style: 'bold',
        },
      },
      {
        label: 'variants < 1',
        input: {
          prompt: 'Valid prompt',
          variants: 0,
          tier: 'standard',
          style: 'bold',
        },
      },
      {
        label: 'variants > 4',
        input: {
          prompt: 'Valid prompt',
          variants: 5,
          tier: 'standard',
          style: 'bold',
        },
      },
      {
        label: 'invalid tier',
        input: {
          prompt: 'Valid prompt',
          variants: 1,
          tier: 'ultra-mega',
          style: 'bold',
        },
      },
      {
        label: 'invalid style',
        input: {
          prompt: 'Valid prompt',
          variants: 1,
          tier: 'standard',
          style: 'nonexistent-style',
        },
      },
    ])(
      'rejects $label with 400 and zero credits deducted',
      async ({ input }) => {
        const result = await generateThumbnailVariants('user-1', input as any, {
          generateVariant: mockGenerateSingle,
        });

        expect(result.statusCode).toBe(400);
        expect(mockDeductCreditsWithReceipt).not.toHaveBeenCalled();
      }
    );
  });

  describe('ownership and brandKit resolution', () => {
    it('returns 404 PROJECT_NOT_FOUND with zero credits deducted when explicit projectId is missing or not owned', async () => {
      mockGetProject.mockResolvedValueOnce(null);

      const result = await generateThumbnailVariants(
        'user-1',
        {
          prompt: 'Creator desk setup',
          variants: 1,
          tier: 'standard',
          projectId: 'proj-other-user',
        },
        { generateVariant: mockGenerateSingle }
      );

      expect(result.statusCode).toBe(404);
      expect(result.body).toEqual(
        expect.objectContaining({ code: 'PROJECT_NOT_FOUND' })
      );
      expect(mockDeductCreditsWithReceipt).not.toHaveBeenCalled();
    });

    it('returns 400 BRAND_KIT_NOT_FOUND with zero credits deducted when explicit brandKit is missing or empty', async () => {
      mockGetBrandKit.mockResolvedValueOnce({
        logos: [],
        colorPalettes: [],
        fonts: [],
        brandVoice: null,
        photos: [],
        graphics: [],
        icons: [],
        styles: [],
        customCategories: [],
      });

      const result = await generateThumbnailVariants(
        'user-1',
        {
          prompt: 'Creator desk setup',
          variants: 1,
          tier: 'standard',
          brandKit: 'kit-missing',
        },
        { generateVariant: mockGenerateSingle }
      );

      expect(result.statusCode).toBe(400);
      expect(result.body).toEqual(
        expect.objectContaining({ code: 'BRAND_KIT_NOT_FOUND' })
      );
      expect(mockDeductCreditsWithReceipt).not.toHaveBeenCalled();
    });

    it('succeeds with brandKitApplied: false when brandKit is omitted or auto on empty kit', async () => {
      const omitted = await generateThumbnailVariants(
        'user-1',
        { prompt: 'Minimal tech desk', variants: 1, tier: 'standard' },
        { generateVariant: mockGenerateSingle }
      );
      expect(omitted.statusCode).toBe(200);
      expect(omitted.body).toEqual(
        expect.objectContaining({ brandKitApplied: false })
      );

      mockGetBrandKit.mockResolvedValueOnce({
        logos: [],
        colorPalettes: [],
        fonts: [],
        brandVoice: null,
        photos: [],
        graphics: [],
        icons: [],
        styles: [],
        customCategories: [],
      });
      const autoEmpty = await generateThumbnailVariants(
        'user-1',
        {
          prompt: 'Minimal tech desk',
          variants: 1,
          tier: 'standard',
          brandKit: 'auto',
        },
        { generateVariant: mockGenerateSingle }
      );
      expect(autoEmpty.statusCode).toBe(200);
      expect(autoEmpty.body).toEqual(
        expect.objectContaining({ brandKitApplied: false })
      );
    });
  });

  describe('partial failures, storage cleanup, full failures, and credits', () => {
    it('calls refundPartialCredits once with 2 * unitCost on 2/4 AI failure, returns status partial, exact studioUrl, and no data:image/', async () => {
      let call = 0;
      mockGenerateSingle.mockImplementation(async () => {
        call += 1;
        if (call <= 2) {
          return `https://res.cloudinary.com/demo/image/upload/v1/ok-${call}.png`;
        }
        throw new Error('Upstream provider timeout');
      });

      const result = await generateThumbnailVariants(
        'user-1',
        { prompt: 'Four dramatic options', variants: 4, tier: 'standard' },
        { generateVariant: mockGenerateSingle, unitCost: 2 }
      );

      expect(result.statusCode).toBe(200);
      expect(result.body.status).toBe('partial');
      expect(result.body.variants).toHaveLength(2);
      expect(mockRefundPartialCredits).toHaveBeenCalledTimes(1);
      expect(mockRefundPartialCredits).toHaveBeenCalledWith(
        'user-1',
        4,
        expect.any(String),
        receipt
      );
      for (const variant of result.body.variants) {
        expect(variant.studioPath).toMatch(/^\/studio\/[^/]+$/);
        expect(variant.studioUrl).toMatch(/^https?:\/\/.+\/studio\/[^/]+$/);
      }
      expect(JSON.stringify(result.body)).not.toContain('data:image/');
    });

    it('deletes orphan uploaded asset when DB persistence fails and refunds proportionally', async () => {
      mockGenerateSingle.mockResolvedValue(
        `data:image/png;base64,${Buffer.from('fake-png-bytes').toString('base64')}`
      );
      let dbCalls = 0;
      mockCreateThumbnail.mockImplementation(({ data }: any) => {
        dbCalls += 1;
        if (dbCalls === 2) {
          return Promise.reject(new Error('DB write failed'));
        }
        return Promise.resolve({
          id: `thumb-${dbCalls}`,
          title: data.title,
          imageUrl: data.imageUrl,
          projectId: data.projectId,
          createdAt: new Date(),
        });
      });

      const result = await generateThumbnailVariants(
        'user-1',
        { prompt: 'Two variant upload test', variants: 2, tier: 'standard' },
        { generateVariant: mockGenerateSingle, unitCost: 2 }
      );

      expect(result.body.status).toBe('partial');
      expect(mockStorageDelete).toHaveBeenCalledTimes(1);
      expect(mockRefundPartialCredits).toHaveBeenCalledTimes(1);
      expect(mockRefundPartialCredits).toHaveBeenCalledWith(
        'user-1',
        2,
        expect.any(String),
        receipt
      );
    });

    it('cleans up BOTH watermarked display and clean original public IDs on free-tier DB failure and bumps project cache on success', async () => {
      mockWatermarkImageUrls.mockResolvedValueOnce({
        displayUrls: ['https://res.cloudinary.com/demo/image/upload/v1/wm.png'],
        displayPublicIds: ['wm-pub-1'],
        originalUrls: [
          'https://res.cloudinary.com/demo/image/upload/v1/orig.png',
        ],
        originalPublicIds: ['orig-pub-1'],
        watermarked: true,
      });
      mockCreateThumbnail.mockRejectedValueOnce(new Error('DB write failed'));

      const failed = await generateThumbnailVariants(
        'user-1',
        { prompt: 'Free tier cleanup', variants: 1, tier: 'standard' },
        { generateVariant: mockGenerateSingle, unitCost: 2 }
      );

      expect(failed.statusCode).toBe(502);
      expect(mockStorageDelete).toHaveBeenCalledWith('wm-pub-1');
      expect(mockStorageDelete).toHaveBeenCalledWith('orig-pub-1');

      const ok = await generateThumbnailVariants(
        'user-1',
        { prompt: 'Cache bump test', variants: 1, tier: 'standard' },
        { generateVariant: mockGenerateSingle, unitCost: 2 }
      );
      expect(ok.statusCode).toBe(200);
      expect(mockBumpUserProjectCacheVersion).toHaveBeenCalled();
    });

    it('reports refundPending and KEEPS completed idempotency record when refundPartialCredits returns false (preventing double-charge)', async () => {
      let call = 0;
      mockGenerateSingle.mockImplementation(async () => {
        call += 1;
        if (call === 1) {
          return 'https://res.cloudinary.com/demo/image/upload/v1/ok.png';
        }
        throw new Error('Upstream error');
      });
      mockRefundPartialCredits.mockResolvedValueOnce(false);
      const store = new InMemoryVariantIdempotencyStore();

      const result = await generateThumbnailVariants(
        'user-1',
        { prompt: 'Refund fails test', variants: 2, tier: 'standard' },
        {
          generateVariant: mockGenerateSingle,
          unitCost: 2,
          idempotencyKey: 'idem-refund-fail',
          idempotencyStore: store,
        }
      );

      expect(result.statusCode).toBe(200);
      expect(result.body.creditsRefunded).toBe(0);
      expect(result.body.creditsCharged).toBe(4);
      expect(result.body.refundPending).toBe(true);

      // Completed record must prevent retry from double-charging while refund is pending
      const replay = await generateThumbnailVariants(
        'user-1',
        { prompt: 'Refund fails test', variants: 2, tier: 'standard' },
        {
          generateVariant: mockGenerateSingle,
          unitCost: 2,
          idempotencyKey: 'idem-refund-fail',
          idempotencyStore: store,
        }
      );
      expect(replay.replayed).toBe(true);
      expect(replay.body.refundPending).toBe(true);
    });

    it('calls full refundCredits and returns 502 when all variants fail', async () => {
      mockGenerateSingle.mockRejectedValue(new Error('All upstream failed'));

      const result = await generateThumbnailVariants(
        'user-1',
        { prompt: 'Doomed request', variants: 2, tier: 'standard' },
        { generateVariant: mockGenerateSingle, unitCost: 2 }
      );

      expect(result.statusCode).toBe(502);
      expect(mockRefundCredits).toHaveBeenCalledTimes(1);
    });

    it('returns 402 with INSUFFICIENT_CREDITS, required, and available when credits are short', async () => {
      mockGetBalance.mockResolvedValueOnce(1);
      mockDeductCreditsWithReceipt.mockResolvedValueOnce(null);

      const result = await generateThumbnailVariants(
        'user-1',
        { prompt: 'Expensive request', variants: 4, tier: 'pro' },
        { generateVariant: mockGenerateSingle, unitCost: 4 }
      );

      expect(result.statusCode).toBe(402);
      expect(result.body).toEqual(
        expect.objectContaining({
          code: 'INSUFFICIENT_CREDITS',
          required: 16,
          available: 1,
        })
      );
    });
  });

  describe('Idempotency-Key handling', () => {
    it('returns 409 while in-flight, 422 on payload mismatch, replays completed result with replayed: true, and does not cache 400/402', async () => {
      let releaseFirst!: () => void;
      mockGenerateSingle.mockImplementationOnce(
        () =>
          new Promise<string>(resolve => {
            releaseFirst = () =>
              resolve(
                'https://res.cloudinary.com/demo/image/upload/v1/idem.png'
              );
          })
      );

      const store = new InMemoryVariantIdempotencyStore();
      const idemKey = 'idem-key-001';
      const payload = {
        prompt: 'Idempotent thumbnail',
        variants: 1,
        tier: 'standard',
      };

      const firstPromise = generateThumbnailVariants('user-1', payload, {
        generateVariant: mockGenerateSingle,
        idempotencyKey: idemKey,
        idempotencyStore: store,
      });

      // In-flight collision
      const inFlight = await generateThumbnailVariants('user-1', payload, {
        generateVariant: mockGenerateSingle,
        idempotencyKey: idemKey,
        idempotencyStore: store,
      });
      expect(inFlight.statusCode).toBe(409);

      // Yield to microtasks so firstPromise enters generateVariant and sets releaseFirst
      await new Promise(resolve => setImmediate(resolve));
      releaseFirst();
      const firstResult = await firstPromise;
      expect(firstResult.statusCode).toBe(200);

      // Payload mismatch
      const mismatch = await generateThumbnailVariants(
        'user-1',
        { ...payload, prompt: 'Different prompt' },
        {
          generateVariant: mockGenerateSingle,
          idempotencyKey: idemKey,
          idempotencyStore: store,
        }
      );
      expect(mismatch.statusCode).toBe(422);

      // Completed replay
      const replayed = await generateThumbnailVariants('user-1', payload, {
        generateVariant: mockGenerateSingle,
        idempotencyKey: idemKey,
        idempotencyStore: store,
      });
      expect(replayed.statusCode).toBe(200);
      expect(replayed.replayed).toBe(true);
      expect(replayed.headers?.['Idempotent-Replayed']).toBe('true');

      // 400 must not be cached
      const badKey = 'idem-key-400';
      const badResult = await generateThumbnailVariants(
        'user-1',
        { prompt: '', variants: 1, tier: 'standard' },
        {
          generateVariant: mockGenerateSingle,
          idempotencyKey: badKey,
          idempotencyStore: store,
        }
      );
      expect(badResult.statusCode).toBe(400);

      const validAfterBad = await generateThumbnailVariants('user-1', payload, {
        generateVariant: mockGenerateSingle,
        idempotencyKey: badKey,
        idempotencyStore: store,
      });
      expect(validAfterBad.statusCode).toBe(200);
      expect(validAfterBad.replayed).toBeFalsy();

      // 402 must not be cached
      const unpaidKey = 'idem-key-402';
      mockGetBalance.mockResolvedValueOnce(0);
      mockDeductCreditsWithReceipt.mockResolvedValueOnce(null);
      const unpaidResult = await generateThumbnailVariants('user-1', payload, {
        generateVariant: mockGenerateSingle,
        idempotencyKey: unpaidKey,
        idempotencyStore: store,
      });
      expect(unpaidResult.statusCode).toBe(402);

      mockGetBalance.mockResolvedValueOnce(20);
      mockDeductCreditsWithReceipt.mockResolvedValueOnce(receipt);
      const paidAfter402 = await generateThumbnailVariants('user-1', payload, {
        generateVariant: mockGenerateSingle,
        idempotencyKey: unpaidKey,
        idempotencyStore: store,
      });
      expect(paidAfter402.statusCode).toBe(200);
      expect(paidAfter402.replayed).toBeFalsy();
    });

    it('PostgresVariantIdempotencyStore handles atomic claim, replay, mismatch, stale takeover, renew, fenced complete/release', async () => {
      const mockPrisma: any = {
        apiIdempotencyRecord: {
          createMany: jest.fn(),
          findUnique: jest.fn(),
          updateMany: jest.fn(),
          deleteMany: jest.fn().mockResolvedValue({ count: 0 }),
        },
      };
      const store = new PostgresVariantIdempotencyStore(mockPrisma);
      const scope = {
        userId: 'user-1',
        route: 'POST:/api/thumbnails/generate-variants',
        idempotencyKey: 'pg-key-1',
      };

      // Fresh claim succeeds
      mockPrisma.apiIdempotencyRecord.createMany.mockResolvedValueOnce({
        count: 1,
      });
      const claimed = await store.claim(scope, 'hash-a');
      expect(claimed.status).toBe('claimed');

      // Completed replay across restart
      mockPrisma.apiIdempotencyRecord.createMany.mockResolvedValueOnce({
        count: 0,
      });
      mockPrisma.apiIdempotencyRecord.findUnique.mockResolvedValueOnce({
        id: 'rec-1',
        requestHash: 'hash-a',
        status: 'completed',
        responseStatus: 200,
        responseBody: { status: 'completed', variants: [] },
        lockedAt: new Date(),
        expiresAt: new Date(Date.now() + 60_000),
      });
      const replay = await store.claim(scope, 'hash-a');
      expect(replay.status).toBe('completed');

      // Payload mismatch
      mockPrisma.apiIdempotencyRecord.createMany.mockResolvedValueOnce({
        count: 0,
      });
      mockPrisma.apiIdempotencyRecord.findUnique.mockResolvedValueOnce({
        id: 'rec-1',
        requestHash: 'hash-a',
        status: 'completed',
        responseStatus: 200,
        responseBody: { status: 'completed', variants: [] },
        lockedAt: new Date(),
        expiresAt: new Date(Date.now() + 60_000),
      });
      const mismatch = await store.claim(scope, 'hash-b');
      expect(mismatch.status).toBe('mismatch');

      // Stale lease takeover
      mockPrisma.apiIdempotencyRecord.createMany.mockResolvedValueOnce({
        count: 0,
      });
      mockPrisma.apiIdempotencyRecord.findUnique.mockResolvedValueOnce({
        id: 'rec-1',
        requestHash: 'hash-a',
        status: 'processing',
        responseStatus: null,
        responseBody: null,
        lockedAt: new Date(Date.now() - 10 * 60_000),
        expiresAt: new Date(Date.now() + 60_000),
      });
      mockPrisma.apiIdempotencyRecord.updateMany.mockResolvedValueOnce({
        count: 1,
      });
      const takeover = await store.claim(scope, 'hash-a');
      expect(takeover.status).toBe('claimed');

      // Fenced renew & complete throwing on 0 affected rows
      if (claimed.status === 'claimed') {
        mockPrisma.apiIdempotencyRecord.updateMany.mockResolvedValueOnce({
          count: 1,
        });
        await store.markCharged(scope, claimed.lockToken);
        expect(
          mockPrisma.apiIdempotencyRecord.updateMany
        ).toHaveBeenLastCalledWith(
          expect.objectContaining({
            where: expect.objectContaining({
              status: 'processing',
              lockToken: claimed.lockToken,
            }),
            data: expect.objectContaining({ status: 'charged' }),
          })
        );

        // Stale 'charged' row (>10 min old) must NEVER allow lease takeover
        mockPrisma.apiIdempotencyRecord.createMany.mockResolvedValueOnce({
          count: 0,
        });
        mockPrisma.apiIdempotencyRecord.findUnique.mockResolvedValueOnce({
          id: 'rec-charged',
          requestHash: 'hash-a',
          status: 'charged',
          responseStatus: null,
          responseBody: null,
          lockedAt: new Date(Date.now() - 15 * 60_000),
          expiresAt: new Date(Date.now() + 60_000),
        });
        const chargedRetry = await store.claim(scope, 'hash-a');
        expect(chargedRetry.status).toBe('in_flight');

        mockPrisma.apiIdempotencyRecord.updateMany.mockResolvedValueOnce({
          count: 1,
        });
        await store.renew(scope, claimed.lockToken);

        mockPrisma.apiIdempotencyRecord.updateMany.mockResolvedValueOnce({
          count: 0,
        });
        await expect(
          store.complete(scope, claimed.lockToken, {
            statusCode: 200,
            body: { status: 'completed', variants: [] },
          })
        ).rejects.toThrow('fence lost');

        // Default release() must NOT delete 'charged' rows
        mockPrisma.apiIdempotencyRecord.deleteMany.mockResolvedValueOnce({
          count: 0,
        });
        await store.release(scope, claimed.lockToken);
        expect(
          mockPrisma.apiIdempotencyRecord.deleteMany
        ).toHaveBeenLastCalledWith(
          expect.objectContaining({
            where: expect.objectContaining({
              status: 'processing',
              lockToken: claimed.lockToken,
            }),
          })
        );

        // Release after verified full refund permits deleting 'charged'
        mockPrisma.apiIdempotencyRecord.deleteMany.mockResolvedValueOnce({
          count: 1,
        });
        await store.release(scope, claimed.lockToken, {
          allowChargedAfterFullRefund: true,
        });
        expect(
          mockPrisma.apiIdempotencyRecord.deleteMany
        ).toHaveBeenLastCalledWith(
          expect.objectContaining({
            where: expect.objectContaining({
              status: { in: ['processing', 'charged'] },
              lockToken: claimed.lockToken,
            }),
          })
        );
      }
    });

    it('returns idempotencyStatus=saved on completion and idempotencyStatus=unknown while keeping charged lock when complete() fails', async () => {
      const okStore = new InMemoryVariantIdempotencyStore();
      const savedRes = await generateThumbnailVariants(
        'user-1',
        { prompt: 'Saved status check', variants: 1, tier: 'standard' },
        {
          generateVariant: mockGenerateSingle,
          idempotencyKey: 'idem-saved-check',
          idempotencyStore: okStore,
        }
      );
      expect(savedRes.statusCode).toBe(200);
      expect(savedRes.body.idempotencyStatus).toBe('saved');

      const failingCompleteStore = new InMemoryVariantIdempotencyStore();
      jest
        .spyOn(failingCompleteStore, 'complete')
        .mockRejectedValue(new Error('ack lost'));

      const unknownRes = await generateThumbnailVariants(
        'user-1',
        { prompt: 'Unknown status check', variants: 1, tier: 'standard' },
        {
          generateVariant: mockGenerateSingle,
          idempotencyKey: 'idem-unknown-check',
          idempotencyStore: failingCompleteStore,
        }
      );
      expect(unknownRes.statusCode).toBe(200);
      expect(unknownRes.body.idempotencyStatus).toBe('unknown');

      // Retry must return 409 because the 'charged' lock was NOT released
      const retryRes = await generateThumbnailVariants(
        'user-1',
        { prompt: 'Unknown status check', variants: 1, tier: 'standard' },
        {
          generateVariant: mockGenerateSingle,
          idempotencyKey: 'idem-unknown-check',
          idempotencyStore: failingCompleteStore,
        }
      );
      expect(retryRes.statusCode).toBe(409);
    });
  });
});
