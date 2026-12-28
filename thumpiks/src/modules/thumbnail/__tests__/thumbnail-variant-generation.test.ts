jest.mock('sharp', () => jest.requireActual('sharp'));

const mockDeductCreditsWithReceipt = jest.fn();
const mockRefundCredits = jest.fn();
const mockRefundPartialCredits = jest.fn();
const mockGetBalance = jest.fn();
const mockStorageUpload = jest.fn();
const mockStorageDelete = jest.fn();
const mockStorageIsAvailable = jest.fn();
const mockSafeFetchBuffer = jest.fn();
const mockGenerateSingle = jest.fn();
const mockGetProject = jest.fn();
const mockCreateProject = jest.fn();
const mockGetBrandKit = jest.fn();
const mockCreateThumbnail = jest.fn();

const mockBumpUserProjectCacheVersion = jest.fn().mockResolvedValue(2);
const mockWatermarkImageUrls = jest.fn(
  async (
    _userId: string,
    urls: string[],
    _options?: { skipCleanOriginalUpload?: boolean }
  ) => ({
    displayUrls: urls,
    displayPublicIds: [] as string[],
    originalUrls: urls,
    originalPublicIds: [] as string[],
    watermarked: false,
  })
);

jest.mock('../../../utils/prisma-factory', () => ({
  getPrisma: jest.fn(() => ({
    project: {
      findFirst: (...args: unknown[]) => mockGetProject(...args),
      create: (...args: unknown[]) => mockCreateProject(...args),
    },
    thumbnail: { create: (...args: unknown[]) => mockCreateThumbnail(...args) },
  })),
}));

jest.mock('../../../utils/safe-fetch.util', () => ({
  safeFetchBuffer: (...args: unknown[]) => mockSafeFetchBuffer(...args),
}));

jest.mock('../../../services/cache.service', () => ({
  CacheService: {
    getInstance: jest.fn(() => ({})),
  },
}));

jest.mock('../../project/project-cache.util', () => ({
  bumpUserProjectCacheVersion: (...args: unknown[]) =>
    mockBumpUserProjectCacheVersion(...args),
}));

jest.mock('../watermark.service', () => ({
  watermarkImageUrls: (
    userId: string,
    urls: string[],
    options?: { skipCleanOriginalUpload?: boolean }
  ) => mockWatermarkImageUrls(userId, urls, options),
}));

jest.mock('../../brand-kit/brand-kit.service', () => ({
  getBrandKitService: jest.fn(() => ({
    getBrandKit: (...args: unknown[]) => mockGetBrandKit(...args),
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
  deductCreditsWithReceipt: (...args: unknown[]) =>
    mockDeductCreditsWithReceipt(...args),
  refundCredits: (...args: unknown[]) => mockRefundCredits(...args),
  refundPartialCredits: (...args: unknown[]) =>
    mockRefundPartialCredits(...args),
  getBalance: (...args: unknown[]) => mockGetBalance(...args),
}));

jest.mock('../../storage', () => ({
  getStorageService: jest.fn(() => ({
    isAvailable: (...args: unknown[]) => mockStorageIsAvailable(...args),
    uploadThumbnail: (...args: unknown[]) => mockStorageUpload(...args),
    delete: (...args: unknown[]) => mockStorageDelete(...args),
  })),
}));

import sharp from 'sharp';
import {
  buildEnrichedPrompt,
  buildVariantTitle,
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
    mockCreateProject.mockResolvedValue({ id: 'proj-created-1' });
    mockStorageIsAvailable.mockResolvedValue(true);
    mockSafeFetchBuffer.mockResolvedValue(
      Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00])
    );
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
        `data:image/png;base64,${Buffer.concat([
          Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
          Buffer.from('fake-png-bytes'),
        ]).toString('base64')}`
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

    it('persists recoverable refund_pending when refundPartialCredits returns false and settles refund on retry without re-charging', async () => {
      let call = 0;
      mockGenerateSingle.mockImplementation(async () => {
        call += 1;
        if (call === 1) {
          return 'https://res.cloudinary.com/demo/image/upload/v1/ok.png';
        }
        throw new Error('Upstream error');
      });
      mockDeductCreditsWithReceipt.mockResolvedValueOnce({
        ...receipt,
        amount: 4,
        planDeducted: 4,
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

      // Same-key retry must settle the refund without re-charging or re-running AI
      mockRefundPartialCredits.mockResolvedValueOnce(true);
      const settled = await generateThumbnailVariants(
        'user-1',
        { prompt: 'Refund fails test', variants: 2, tier: 'standard' },
        {
          generateVariant: mockGenerateSingle,
          unitCost: 2,
          idempotencyKey: 'idem-refund-fail',
          idempotencyStore: store,
        }
      );
      expect(settled.replayed).toBe(true);
      expect(settled.body.creditsRefunded).toBe(2);
      expect(settled.body.creditsCharged).toBe(2);
      expect(settled.body.refundPending).toBeUndefined();
      expect(mockDeductCreditsWithReceipt).toHaveBeenCalledTimes(1);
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

        // Stale OR expired 'charged' row must NEVER allow lease takeover or expiry reclaim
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
          expiresAt: new Date(Date.now() - 60_000),
        });
        const chargedRetry = await store.claim(scope, 'hash-a');
        expect(chargedRetry.status).toBe('in_flight');

        mockPrisma.apiIdempotencyRecord.updateMany.mockResolvedValueOnce({
          count: 1,
        });
        await store.renew(scope, claimed.lockToken);
        expect(
          mockPrisma.apiIdempotencyRecord.updateMany
        ).toHaveBeenLastCalledWith(
          expect.objectContaining({
            data: expect.objectContaining({
              lockedAt: expect.any(Date),
              expiresAt: expect.any(Date),
            }),
          })
        );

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

    it('rejects malformed Idempotency-Key headers with 400 INVALID_IDEMPOTENCY_KEY and 0 credit deduction', async () => {
      for (const bad of ['', '   ', 'a'.repeat(256), 'bad\u00e9key']) {
        const res = await generateThumbnailVariants(
          'user-1',
          { prompt: 'Bad key test', variants: 1, tier: 'standard' },
          {
            generateVariant: mockGenerateSingle,
            idempotencyKey: bad,
            idempotencyKeyPresent: true,
          }
        );
        expect(res.statusCode).toBe(400);
        expect(res.body.code).toBe('INVALID_IDEMPOTENCY_KEY');
      }
      expect(mockDeductCreditsWithReceipt).not.toHaveBeenCalled();
    });

    it('does not create an empty default project when generation fails, and lazily creates it on first success', async () => {
      mockGetProject.mockResolvedValue(null);
      mockGenerateSingle.mockRejectedValue(new Error('All failed'));

      const failed = await generateThumbnailVariants(
        'user-1',
        { prompt: 'No orphan project', variants: 1, tier: 'standard' },
        { generateVariant: mockGenerateSingle, unitCost: 2 }
      );
      expect(failed.statusCode).toBe(502);
      expect(mockCreateProject).not.toHaveBeenCalled();

      mockGenerateSingle.mockResolvedValueOnce(
        'https://res.cloudinary.com/demo/image/upload/v1/ok.png'
      );
      const ok = await generateThumbnailVariants(
        'user-1',
        { prompt: 'Create lazily', variants: 1, tier: 'standard' },
        { generateVariant: mockGenerateSingle, unitCost: 2 }
      );
      expect(ok.statusCode).toBe(200);
      expect(mockCreateProject).toHaveBeenCalledTimes(1);
      expect(ok.body.projectId).toBe('proj-created-1');
    });

    it('normalizes external provider URLs to Cloudinary at generation time and preserves inline fallback during storage outage', async () => {
      mockGenerateSingle.mockResolvedValueOnce(
        'https://replicate.delivery/pbxt/temp.png'
      );
      const uploaded = await generateThumbnailVariants(
        'user-1',
        { prompt: 'Normalize remote URL', variants: 1, tier: 'standard' },
        { generateVariant: mockGenerateSingle, unitCost: 2 }
      );
      expect(uploaded.statusCode).toBe(200);
      expect(mockSafeFetchBuffer).toHaveBeenCalledWith(
        'https://replicate.delivery/pbxt/temp.png',
        expect.anything()
      );
      expect(mockStorageUpload).toHaveBeenCalledTimes(1);

      // Storage outage with free-tier inline watermarked fallback must NOT re-upload
      mockStorageUpload.mockClear();
      mockStorageIsAvailable.mockResolvedValueOnce(false);
      const wmInline = `data:image/png;base64,${Buffer.from([
        0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x01, 0x02,
      ]).toString('base64')}`;
      mockWatermarkImageUrls.mockResolvedValueOnce({
        displayUrls: [wmInline],
        displayPublicIds: [''],
        originalUrls: [wmInline],
        originalPublicIds: [''],
        watermarked: true,
      });
      mockGenerateSingle.mockResolvedValueOnce(
        'https://res.cloudinary.com/demo/image/upload/v1/raw.png'
      );
      const fallback = await generateThumbnailVariants(
        'user-1',
        { prompt: 'Preserve fallback', variants: 1, tier: 'standard' },
        { generateVariant: mockGenerateSingle, unitCost: 2 }
      );
      expect(fallback.statusCode).toBe(200);
      expect(mockStorageUpload).not.toHaveBeenCalled();
    });

    it('settles failed full 502 refund via refund_pending on retry and transitions to refunded', async () => {
      mockGenerateSingle.mockRejectedValue(new Error('All upstream failed'));
      mockRefundCredits.mockResolvedValueOnce(false);
      const store = new InMemoryVariantIdempotencyStore();

      const first = await generateThumbnailVariants(
        'user-1',
        { prompt: 'Full refund pending', variants: 1, tier: 'standard' },
        {
          generateVariant: mockGenerateSingle,
          unitCost: 2,
          idempotencyKey: 'idem-full-refund-pending',
          idempotencyStore: store,
        }
      );
      expect(first.statusCode).toBe(502);
      expect(first.body.refundPending).toBe(true);
      expect(first.body.creditsRefunded).toBe(0);

      mockRefundCredits.mockResolvedValueOnce(true);
      const retry = await generateThumbnailVariants(
        'user-1',
        { prompt: 'Full refund pending', variants: 1, tier: 'standard' },
        {
          generateVariant: mockGenerateSingle,
          unitCost: 2,
          idempotencyKey: 'idem-full-refund-pending',
          idempotencyStore: store,
        }
      );
      expect(retry.statusCode).toBe(502);
      expect(retry.body.refundPending).toBeUndefined();
      expect(retry.body.creditsCharged).toBe(0);
      expect(retry.body.creditsRefunded).toBe(2);
      expect(mockDeductCreditsWithReceipt).toHaveBeenCalledTimes(1);
    });
  });

  describe('Editor PR 3 layered generation & typed assets', () => {
    it('truncates long variant titles on word boundaries instead of mid-word', () => {
      const longPrompt =
        'High-contrast cinematic 16:9 YouTube thumbnail featuring a developer reacting';
      const title = buildVariantTitle(longPrompt, 0, 3);
      expect(title).toMatch(/ \(1\)$/);
      const base = title.replace(/ \(1\)$/, '');
      expect(longPrompt.startsWith(base)).toBe(true);
      expect(longPrompt[base.length]).toBe(' ');
    });

    it('persists editable canvasDocument + generationManifest in layered mode and passes only face refs to renderer', async () => {
      const pngBuf = await sharp({
        create: {
          width: 64,
          height: 64,
          channels: 4,
          background: { r: 20, g: 80, b: 180, alpha: 1 },
        },
      })
        .png()
        .toBuffer();
      const pngDataUri = `data:image/png;base64,${pngBuf.toString('base64')}`;

      const capturedGenerateCalls: Array<{
        prompt: string;
        referenceImages?: string[];
        textFree?: boolean;
      }> = [];
      const mockPlanBets = jest.fn(async () => ({
        plannerFallback: false,
        plannerModel: 'openai/gpt-5-nano',
        bets: [
          {
            textLane: 'left-third' as const,
            archetype: 'emotion-reaction' as const,
            headline: 'BIG SHIFT',
            textPreset: 'beast' as const,
            palette: {
              primary: '#FACC15',
              accent: '#EF4444',
              scrimColor: '#090B10',
            },
            scenePrompt:
              'Expressive studio portrait right side. No text, no watermark.',
          },
        ],
      }));
      const mockRenderPreview = jest.fn(async () => pngBuf);

      mockGenerateSingle.mockImplementationOnce(
        async (params: {
          prompt: string;
          referenceImages?: string[];
          textFree?: boolean;
        }) => {
          capturedGenerateCalls.push(params);
          return pngDataUri;
        }
      );

      mockStorageUpload.mockReset();
      mockStorageUpload.mockImplementation(
        async (_buf: Buffer, opts?: { publicId?: string }) => {
          const pid = opts?.publicId ?? 'asset';
          const tag = pid.startsWith('plate-')
            ? 'plate'
            : pid.startsWith('logo-')
              ? 'logo'
              : pid.startsWith('shot-')
                ? 'shot'
                : 'preview';
          return {
            secureUrl: `https://res.cloudinary.com/demo/${tag}.png`,
            publicId: pid,
          };
        }
      );

      const res = await generateThumbnailVariants(
        'user-1',
        {
          prompt: 'Why layered thumbnails win',
          variants: 1,
          tier: 'standard',
          layered: true,
          headline: 'BIG SHIFT',
          assets: {
            faces: [pngDataUri],
            logo: pngDataUri,
            screenshot: pngDataUri,
            inspire: pngDataUri,
          },
        },
        {
          generateVariant: mockGenerateSingle,
          planBets: mockPlanBets,
          renderPreview: mockRenderPreview,
          unitCost: 2,
        }
      );

      expect(res.statusCode).toBe(200);
      expect(res.body.plannerFallback).toBe(false);
      expect(res.body.variants[0]).toMatchObject({
        layered: true,
        archetype: 'emotion-reaction',
        textLane: 'left-third',
        headline: 'BIG SHIFT',
      });
      // Only face refs go to image renderer (never logo/screenshot/inspire)
      expect(capturedGenerateCalls[0]?.textFree).toBe(true);
      expect(capturedGenerateCalls[0]?.referenceImages).toHaveLength(1);
      expect(mockPlanBets).toHaveBeenCalledWith(
        expect.objectContaining({
          hasFaceRefs: true,
          hasLogo: true,
          hasScreenshot: true,
          inspireImageDataUri: expect.stringMatching(
            /^data:image\/png;base64,/
          ),
        })
      );
      expect(mockRenderPreview).toHaveBeenCalledTimes(1);

      const savedCall = mockCreateThumbnail.mock.calls[0][0];
      expect(savedCall.data.parameters.layered).toBe(true);
      expect(savedCall.data.parameters.canvasDocument.schemaVersion).toBe(1);
      expect(savedCall.data.parameters.canvasDocument.layers[0].src).toBe(
        'https://res.cloudinary.com/demo/plate.png'
      );
      expect(savedCall.data.parameters.generationManifest.archetype).toBe(
        'emotion-reaction'
      );
    });

    it('rejects invalid assets with 400 INVALID_ASSETS before deducting credits', async () => {
      mockDeductCreditsWithReceipt.mockClear();
      const res = await generateThumbnailVariants(
        'user-1',
        {
          prompt: 'Test invalid inspire',
          variants: 1,
          tier: 'standard',
          layered: true,
          assets: {
            inspire: 'http://127.0.0.1:8080/internal',
          },
        },
        { generateVariant: mockGenerateSingle, unitCost: 2 }
      );
      expect(res.statusCode).toBe(400);
      expect(res.body.code).toBe('INVALID_ASSETS');
      expect(mockDeductCreditsWithReceipt).not.toHaveBeenCalled();
    });

    it('canonicalizes layered flag in Idempotency-Key fingerprint', async () => {
      const store = new InMemoryVariantIdempotencyStore();
      mockGenerateSingle.mockResolvedValueOnce(
        'https://res.cloudinary.com/demo/flat.png'
      );
      const first = await generateThumbnailVariants(
        'user-1',
        { prompt: 'Same prompt', variants: 1, tier: 'standard' },
        {
          generateVariant: mockGenerateSingle,
          unitCost: 2,
          idempotencyKey: 'idem-layered-mismatch',
          idempotencyStore: store,
        }
      );
      expect(first.statusCode).toBe(200);

      // Omitted layered === layered:false -> replay
      const sameDefault = await generateThumbnailVariants(
        'user-1',
        {
          prompt: 'Same prompt',
          variants: 1,
          tier: 'standard',
          layered: false,
        },
        {
          generateVariant: mockGenerateSingle,
          unitCost: 2,
          idempotencyKey: 'idem-layered-mismatch',
          idempotencyStore: store,
        }
      );
      expect(sameDefault.replayed).toBe(true);

      // layered:true -> mismatch 422
      const mismatch = await generateThumbnailVariants(
        'user-1',
        { prompt: 'Same prompt', variants: 1, tier: 'standard', layered: true },
        {
          generateVariant: mockGenerateSingle,
          unitCost: 2,
          idempotencyKey: 'idem-layered-mismatch',
          idempotencyStore: store,
        }
      );
      expect(mismatch.statusCode).toBe(422);
      expect(mismatch.body.code).toBe('IDEMPOTENCY_PAYLOAD_MISMATCH');
    });

    it('rejects layered-only assets (logo, screenshot, inspire) in flat mode with 400 before charging', async () => {
      mockDeductCreditsWithReceipt.mockClear();
      const pngBuf = await sharp({
        create: {
          width: 32,
          height: 32,
          channels: 4,
          background: { r: 0, g: 0, b: 0, alpha: 1 },
        },
      })
        .png()
        .toBuffer();
      const uri = `data:image/png;base64,${pngBuf.toString('base64')}`;

      const res = await generateThumbnailVariants(
        'user-1',
        {
          prompt: 'Flat with logo',
          variants: 1,
          tier: 'standard',
          layered: false,
          assets: { logo: uri },
        },
        { generateVariant: mockGenerateSingle, unitCost: 2 }
      );
      expect(res.statusCode).toBe(400);
      expect(res.body.code).toBe('INVALID_ASSETS');
      expect(mockDeductCreditsWithReceipt).not.toHaveBeenCalled();
    });

    it('watermarks base plate in canvasDocument for free-tier users so no clean plate URL leaks', async () => {
      const pngBuf = await sharp({
        create: {
          width: 64,
          height: 64,
          channels: 4,
          background: { r: 40, g: 60, b: 120, alpha: 1 },
        },
      })
        .png()
        .toBuffer();
      const cleanUri = `data:image/png;base64,${pngBuf.toString('base64')}`;
      const wmUri = 'https://res.cloudinary.com/demo/wm-plate.png';

      mockWatermarkImageUrls
        .mockResolvedValueOnce({
          displayUrls: [wmUri],
          displayPublicIds: ['wm-plate-1'],
          originalUrls: [cleanUri],
          originalPublicIds: ['clean-plate-1'],
          watermarked: true,
        })
        .mockResolvedValueOnce({
          displayUrls: ['https://res.cloudinary.com/demo/wm-preview.png'],
          displayPublicIds: ['wm-prev-1'],
          originalUrls: [cleanUri],
          originalPublicIds: ['clean-prev-1'],
          watermarked: true,
        });

      mockGenerateSingle.mockResolvedValueOnce(cleanUri);
      const mockPlanBets = jest.fn(async () => ({
        plannerFallback: false,
        plannerModel: 'openai/gpt-5-nano',
        bets: [
          {
            textLane: 'left-third' as const,
            archetype: 'emotion-reaction' as const,
            headline: 'FREE TIER',
            textPreset: 'beast' as const,
            palette: {
              primary: '#FACC15',
              accent: '#EF4444',
              scrimColor: '#090B10',
            },
            scenePrompt: 'Portrait. No text, no watermark.',
          },
        ],
      }));
      const res = await generateThumbnailVariants(
        'user-free',
        {
          prompt: 'Free layered test',
          variants: 1,
          tier: 'standard',
          layered: true,
        },
        {
          generateVariant: mockGenerateSingle,
          planBets: mockPlanBets,
          renderPreview: jest.fn(async () => pngBuf),
          unitCost: 2,
        }
      );
      expect(res.statusCode).toBe(200);
      const saved =
        mockCreateThumbnail.mock.calls[
          mockCreateThumbnail.mock.calls.length - 1
        ][0];
      expect(saved.data.parameters.canvasDocument.layers[0].src).toBe(wmUri);
    });

    it('refunds full credits and releases idempotency if planner throws post-charge', async () => {
      mockRefundCredits.mockClear();
      mockRefundCredits.mockResolvedValueOnce(true);
      const store = new InMemoryVariantIdempotencyStore();
      const res = await generateThumbnailVariants(
        'user-1',
        {
          prompt: 'Planner crash test',
          variants: 2,
          tier: 'standard',
          layered: true,
        },
        {
          generateVariant: mockGenerateSingle,
          planBets: jest.fn(async () => {
            throw new Error('planner boom');
          }),
          unitCost: 2,
          idempotencyKey: 'idem-planner-boom',
          idempotencyStore: store,
        }
      );
      expect(res.statusCode).toBe(502);
      expect(res.body.creditsCharged).toBe(0);
      expect(res.body.creditsRefunded).toBe(4);
      expect(mockRefundCredits).toHaveBeenCalledTimes(1);
    });

    it('deletes orphaned base plate if final upload fails after plate upload', async () => {
      const pngBuf = await sharp({
        create: {
          width: 64,
          height: 64,
          channels: 4,
          background: { r: 20, g: 30, b: 40, alpha: 1 },
        },
      })
        .png()
        .toBuffer();
      const dataUri = `data:image/png;base64,${pngBuf.toString('base64')}`;
      mockStorageDelete.mockClear();
      mockStorageUpload.mockReset();
      mockStorageUpload.mockResolvedValueOnce({
        secureUrl: 'https://res.cloudinary.com/demo/orphan-plate.png',
        publicId: 'orphan-plate-1',
      });
      // First watermark call (base plate) succeeds; second (preview watermark) throws
      mockWatermarkImageUrls
        .mockResolvedValueOnce({
          displayUrls: [dataUri],
          displayPublicIds: [],
          originalUrls: [dataUri],
          originalPublicIds: [],
          watermarked: false,
        })
        .mockRejectedValueOnce(new Error('preview watermark boom'));
      mockGenerateSingle.mockResolvedValueOnce(dataUri);

      const res = await generateThumbnailVariants(
        'user-1',
        {
          prompt: 'Plate cleanup test',
          variants: 1,
          tier: 'standard',
          layered: true,
        },
        {
          generateVariant: mockGenerateSingle,
          planBets: jest.fn(async () => ({
            plannerFallback: false,
            plannerModel: 'openai/gpt-5-nano',
            bets: [
              {
                textLane: 'left-third' as const,
                archetype: 'emotion-reaction' as const,
                headline: 'CLEANUP',
                textPreset: 'beast' as const,
                palette: {
                  primary: '#FACC15',
                  accent: '#EF4444',
                  scrimColor: '#090B10',
                },
                scenePrompt: 'Portrait. No text, no watermark.',
              },
            ],
          })),
          renderPreview: jest.fn(async () => pngBuf),
          unitCost: 2,
        }
      );
      expect(res.statusCode).toBe(502);
      expect(mockStorageDelete).toHaveBeenCalledWith('orphan-plate-1');
    });

    it('composites free-tier layered preview from CLEAN base plate, passes skipCleanOriginalUpload for plate, and falls back to single watermark on renderErr', async () => {
      const cleanBuf = await sharp({
        create: {
          width: 64,
          height: 64,
          channels: 4,
          background: { r: 10, g: 20, b: 30, alpha: 1 },
        },
      })
        .png()
        .toBuffer();
      const wmPlateBuf = await sharp({
        create: {
          width: 64,
          height: 64,
          channels: 4,
          background: { r: 200, g: 20, b: 20, alpha: 1 },
        },
      })
        .png()
        .toBuffer();
      const cleanUri = `data:image/png;base64,${cleanBuf.toString('base64')}`;
      const wmPlateUri = `data:image/png;base64,${wmPlateBuf.toString('base64')}`;

      mockWatermarkImageUrls.mockClear();
      mockWatermarkImageUrls
        .mockResolvedValueOnce({
          displayUrls: [wmPlateUri],
          displayPublicIds: ['wm-plate-skip'],
          originalUrls: [''],
          originalPublicIds: [''],
          watermarked: true,
        })
        .mockResolvedValueOnce({
          displayUrls: ['https://res.cloudinary.com/demo/wm-prev-clean.png'],
          displayPublicIds: ['wm-prev-clean'],
          originalUrls: ['https://res.cloudinary.com/demo/clean-prev.png'],
          originalPublicIds: ['clean-prev'],
          watermarked: true,
        });
      mockGenerateSingle.mockResolvedValueOnce(cleanUri);

      const renderPreview = jest.fn(async (p: { basePlateBuffer: Buffer }) => {
        expect(p.basePlateBuffer.equals(cleanBuf)).toBe(true);
        return cleanBuf;
      });
      const planBets = jest.fn(async () => ({
        plannerFallback: false,
        plannerModel: 'openai/gpt-5-nano',
        bets: [
          {
            textLane: 'left-third' as const,
            archetype: 'emotion-reaction' as const,
            headline: 'CLEAN PLATE',
            textPreset: 'beast' as const,
            palette: {
              primary: '#FACC15',
              accent: '#EF4444',
              scrimColor: '#090B10',
            },
            scenePrompt: 'Portrait.',
          },
        ],
      }));

      const okRes = await generateThumbnailVariants(
        'user-free',
        {
          prompt: 'Clean plate test',
          variants: 1,
          tier: 'standard',
          layered: true,
        },
        {
          generateVariant: mockGenerateSingle,
          planBets,
          renderPreview,
          unitCost: 2,
        }
      );

      expect(okRes.statusCode).toBe(200);
      expect(mockWatermarkImageUrls).toHaveBeenNthCalledWith(
        1,
        'user-free',
        [cleanUri],
        { skipCleanOriginalUpload: true }
      );
      expect(renderPreview).toHaveBeenCalledTimes(1);
      expect(mockWatermarkImageUrls).toHaveBeenNthCalledWith(
        2,
        'user-free',
        [cleanUri],
        undefined
      );

      // Now verify renderErr fallback still uses clean plate (no double watermark)
      mockWatermarkImageUrls.mockClear();
      mockWatermarkImageUrls
        .mockResolvedValueOnce({
          displayUrls: [wmPlateUri],
          displayPublicIds: ['wm-plate-fb'],
          originalUrls: [''],
          originalPublicIds: [''],
          watermarked: true,
        })
        .mockResolvedValueOnce({
          displayUrls: ['https://res.cloudinary.com/demo/wm-fallback.png'],
          displayPublicIds: ['wm-fb'],
          originalUrls: ['https://res.cloudinary.com/demo/clean-fallback.png'],
          originalPublicIds: ['clean-fb'],
          watermarked: true,
        });
      mockGenerateSingle.mockResolvedValueOnce(cleanUri);

      const fbRes = await generateThumbnailVariants(
        'user-free',
        {
          prompt: 'Render err fallback',
          variants: 1,
          tier: 'standard',
          layered: true,
        },
        {
          generateVariant: mockGenerateSingle,
          planBets,
          renderPreview: jest.fn(async () => {
            throw new Error('resvg crashed');
          }),
          unitCost: 2,
        }
      );

      expect(fbRes.statusCode).toBe(200);
      expect(mockWatermarkImageUrls).toHaveBeenNthCalledWith(
        2,
        'user-free',
        [cleanUri],
        undefined
      );
    });

    it('InMemoryVariantIdempotencyStore.markCharged throws when fence is lost', async () => {
      const store = new InMemoryVariantIdempotencyStore();
      const scope = {
        userId: 'u1',
        route: 'POST:/test',
        idempotencyKey: 'k-fence',
      };
      const claim = await store.claim(scope, 'h1');
      expect(claim.status).toBe('claimed');
      await expect(store.markCharged(scope, 'wrong-token')).rejects.toThrow(
        'fence lost'
      );
    });

    it('sets parameters.plateWatermarked=true for free layered thumbnails and omits it for paid layered thumbnails', async () => {
      const pngBuf = await sharp({
        create: {
          width: 64,
          height: 64,
          channels: 4,
          background: { r: 25, g: 50, b: 90, alpha: 1 },
        },
      })
        .png()
        .toBuffer();
      const cleanUri = `data:image/png;base64,${pngBuf.toString('base64')}`;
      const planBets = jest.fn(async () => ({
        plannerFallback: false,
        plannerModel: 'openai/gpt-5-nano',
        bets: [
          {
            textLane: 'left-third' as const,
            archetype: 'emotion-reaction' as const,
            headline: 'PLATE FLAG',
            textPreset: 'beast' as const,
            palette: {
              primary: '#FACC15',
              accent: '#EF4444',
              scrimColor: '#090B10',
            },
            scenePrompt: 'Portrait.',
          },
        ],
      }));

      // 1. Paid user — plateWm.watermarked = false
      mockCreateThumbnail.mockClear();
      mockWatermarkImageUrls
        .mockResolvedValueOnce({
          displayUrls: [cleanUri],
          displayPublicIds: [],
          originalUrls: [''],
          originalPublicIds: [''],
          watermarked: false,
        })
        .mockResolvedValueOnce({
          displayUrls: ['https://res.cloudinary.com/demo/paid-prev.png'],
          displayPublicIds: [],
          originalUrls: ['https://res.cloudinary.com/demo/paid-prev.png'],
          originalPublicIds: [],
          watermarked: false,
        });
      mockGenerateSingle.mockResolvedValueOnce(cleanUri);

      const paidRes = await generateThumbnailVariants(
        'user-paid',
        {
          prompt: 'Paid layered',
          variants: 1,
          tier: 'standard',
          layered: true,
        },
        {
          generateVariant: mockGenerateSingle,
          planBets,
          renderPreview: jest.fn(async () => pngBuf),
          unitCost: 2,
        }
      );
      expect(paidRes.statusCode).toBe(200);
      expect(
        mockCreateThumbnail.mock.calls[0][0].data.parameters.plateWatermarked
      ).toBeUndefined();

      // 2. Free user — plateWm.watermarked = true
      mockCreateThumbnail.mockClear();
      mockWatermarkImageUrls
        .mockResolvedValueOnce({
          displayUrls: ['https://res.cloudinary.com/demo/wm-plate-flag.png'],
          displayPublicIds: ['wm-plate-flag'],
          originalUrls: [''],
          originalPublicIds: [''],
          watermarked: true,
        })
        .mockResolvedValueOnce({
          displayUrls: ['https://res.cloudinary.com/demo/wm-prev-flag.png'],
          displayPublicIds: ['wm-prev-flag'],
          originalUrls: ['https://res.cloudinary.com/demo/clean-prev-flag.png'],
          originalPublicIds: ['clean-prev-flag'],
          watermarked: true,
        });
      mockGenerateSingle.mockResolvedValueOnce(cleanUri);

      const freeRes = await generateThumbnailVariants(
        'user-free',
        {
          prompt: 'Free layered',
          variants: 1,
          tier: 'standard',
          layered: true,
        },
        {
          generateVariant: mockGenerateSingle,
          planBets,
          renderPreview: jest.fn(async () => pngBuf),
          unitCost: 2,
        }
      );
      expect(freeRes.statusCode).toBe(200);
      expect(
        mockCreateThumbnail.mock.calls[0][0].data.parameters.plateWatermarked
      ).toBe(true);
    });

    it('uses clean headline (archetype) titles, surfaces sanitized plannerFallbackReason, persists faceBoxes, and warns on ultra-wide screenshot', async () => {
      const squareBuf = await sharp({
        create: {
          width: 64,
          height: 64,
          channels: 4,
          background: { r: 20, g: 50, b: 90, alpha: 1 },
        },
      })
        .png()
        .toBuffer();
      const wideBuf = await sharp({
        create: {
          width: 600,
          height: 150,
          channels: 4,
          background: { r: 10, g: 10, b: 20, alpha: 1 },
        },
      })
        .png()
        .toBuffer();
      const squareUri = `data:image/png;base64,${squareBuf.toString('base64')}`;
      const wideUri = `data:image/png;base64,${wideBuf.toString('base64')}`;

      mockCreateThumbnail.mockClear();
      mockGenerateSingle.mockResolvedValueOnce(squareUri);
      const res = await generateThumbnailVariants(
        'user-1',
        {
          prompt:
            'Very long descriptive YouTube creator prompt that should not echo into title',
          variants: 1,
          tier: 'standard',
          layered: true,
          assets: { screenshot: wideUri },
        },
        {
          generateVariant: mockGenerateSingle,
          planBets: jest.fn(async () => ({
            plannerFallback: true,
            fallbackReason: 'http_400',
            plannerModel: 'openai/gpt-4.1-mini',
            bets: [
              {
                textLane: 'top-band' as const,
                archetype: 'versus-contrast' as const,
                headline: 'REPLACED?',
                textPreset: 'beast' as const,
                palette: {
                  primary: '#FACC15',
                  accent: '#EF4444',
                  scrimColor: '#090B10',
                },
                scenePrompt: 'Split studio portrait. No text, no watermark.',
              },
            ],
          })),
          detectFaces: jest.fn(async () => [
            { x: 420, y: 70, width: 320, height: 340 },
          ]),
          renderPreview: jest.fn(async () => squareBuf),
          unitCost: 2,
        }
      );

      expect(res.statusCode).toBe(200);
      expect(res.body.plannerFallback).toBe(true);
      expect(res.body.plannerFallbackReason).toBe('http_400');
      expect(res.body.warnings?.[0]).toMatch(/2\.5:1/);
      expect(res.body.variants[0]?.title).toBe('REPLACED? (versus-contrast)');
      // Close-up face in top-band forces downgrade to a non-overlapping lane persisted in manifest & summary
      expect(['left-third', 'right-third', 'bottom-band']).toContain(
        res.body.variants[0]?.textLane
      );
      const savedDoc =
        mockCreateThumbnail.mock.calls[0][0].data.parameters.canvasDocument;
      const headRect = savedDoc.layers.find(
        (l: { id: string }) => l.id === 'headline-text'
      ).transform;
      const shotRect = savedDoc.layers.find(
        (l: { id: string }) => l.id === 'screenshot-card'
      ).transform;
      const faceBox = { x: 420, y: 70, width: 320, height: 340 };
      const overlaps = (
        a: { x: number; y: number; width: number; height: number },
        b: { x: number; y: number; width: number; height: number },
        gap = 0
      ) =>
        a.x - gap < b.x + b.width &&
        a.x + a.width + gap > b.x &&
        a.y - gap < b.y + b.height &&
        a.y + a.height + gap > b.y;
      expect(overlaps(headRect, faceBox)).toBe(false);
      expect(overlaps(shotRect, faceBox)).toBe(false);
      expect(overlaps(headRect, shotRect, 16)).toBe(false);
      const savedManifest =
        mockCreateThumbnail.mock.calls[0][0].data.parameters.generationManifest;
      expect(savedManifest.plannerFallbackReason).toBe('http_400');
      expect(savedManifest.faceBoxes).toEqual([
        { x: 420, y: 70, width: 320, height: 340 },
      ]);
      expect(savedManifest.textLane).toBe(res.body.variants[0]?.textLane);
    });

    it('preserves (archetype) suffix on long layered headlines and isolates detectFaces errors/bad boxes', async () => {
      const squareBuf = await sharp({
        create: {
          width: 64,
          height: 64,
          channels: 4,
          background: { r: 20, g: 50, b: 90, alpha: 1 },
        },
      })
        .png()
        .toBuffer();
      const squareUri = `data:image/png;base64,${squareBuf.toString('base64')}`;

      mockCreateThumbnail.mockClear();
      mockGenerateSingle.mockResolvedValueOnce(squareUri);
      const res = await generateThumbnailVariants(
        'user-1',
        {
          prompt: 'Long layered headline test',
          variants: 1,
          tier: 'standard',
          layered: true,
        },
        {
          generateVariant: mockGenerateSingle,
          planBets: jest.fn(async () => ({
            plannerFallback: false,
            plannerModel: 'openai/gpt-4.1-mini',
            bets: [
              {
                textLane: 'left-third' as const,
                archetype: 'emotion-reaction' as const,
                headline:
                  'THIS IS A VERY LONG HEADLINE THAT SHOULD KEEP SUFFIX',
                textPreset: 'beast' as const,
                palette: {
                  primary: '#FACC15',
                  accent: '#EF4444',
                  scrimColor: '#090B10',
                },
                scenePrompt: 'Portrait right side. No text, no watermark.',
              },
            ],
          })),
          detectFaces: jest.fn(async () => {
            throw new Error('detectFaces boom');
          }),
          renderPreview: jest.fn(async () => squareBuf),
          unitCost: 2,
        }
      );

      expect(res.statusCode).toBe(200);
      expect(res.body.variants[0]?.title.endsWith(' (emotion-reaction)')).toBe(
        true
      );
      expect(res.body.variants[0]?.title.length).toBeLessThanOrEqual(64);
      const savedManifest =
        mockCreateThumbnail.mock.calls[0][0].data.parameters.generationManifest;
      expect(savedManifest.faceBoxes).toBeUndefined();

      // Verify malformed/negative/zero/NaN face boxes are dropped before persistence
      mockCreateThumbnail.mockClear();
      mockGenerateSingle.mockResolvedValueOnce(squareUri);
      const resBad = await generateThumbnailVariants(
        'user-1',
        {
          prompt: 'Bad face boxes test',
          variants: 1,
          tier: 'standard',
          layered: true,
        },
        {
          generateVariant: mockGenerateSingle,
          planBets: jest.fn(async () => ({
            plannerFallback: false,
            plannerModel: 'openai/gpt-4.1-mini',
            bets: [
              {
                textLane: 'left-third' as const,
                archetype: 'proof-closeup' as const,
                headline: 'CLEAN',
                textPreset: 'beast' as const,
                palette: {
                  primary: '#FACC15',
                  accent: '#EF4444',
                  scrimColor: '#090B10',
                },
                scenePrompt: 'Portrait right side. No text, no watermark.',
              },
            ],
          })),
          detectFaces: jest.fn(async () => [
            { x: Number.NaN, y: 10, width: 100, height: 100 },
            { x: 10, y: 10, width: -50, height: 100 },
            { x: 10, y: 10, width: 0, height: 0 },
          ]),
          renderPreview: jest.fn(async () => squareBuf),
          unitCost: 2,
        }
      );
      expect(resBad.statusCode).toBe(200);
      expect(
        mockCreateThumbnail.mock.calls[0][0].data.parameters.generationManifest
          .faceBoxes
      ).toBeUndefined();
    });

    it('persists bet.assetSlot in generationManifest and surfaces warnings/planner metadata on all-failed batches', async () => {
      const slot = { x: 0.04, y: 0.56, width: 0.34, height: 0.36 };
      const wideBuf = await sharp({
        create: {
          width: 600,
          height: 150,
          channels: 4,
          background: { r: 10, g: 10, b: 20, alpha: 1 },
        },
      })
        .png()
        .toBuffer();
      const wideUri = `data:image/png;base64,${wideBuf.toString('base64')}`;

      mockCreateThumbnail.mockClear();
      mockGenerateSingle.mockResolvedValueOnce(wideUri);
      const okRes = await generateThumbnailVariants(
        'user-1',
        {
          prompt: 'Persist assetSlot test',
          variants: 1,
          tier: 'standard',
          layered: true,
        },
        {
          generateVariant: mockGenerateSingle,
          planBets: jest.fn(async () => ({
            plannerFallback: false,
            plannerModel: 'openai/gpt-4.1-mini',
            bets: [
              {
                textLane: 'top-band' as const,
                archetype: 'versus-contrast' as const,
                headline: 'SLOT',
                textPreset: 'beast' as const,
                palette: {
                  primary: '#FACC15',
                  accent: '#EF4444',
                  scrimColor: '#090B10',
                },
                assetSlot: slot,
                scenePrompt: 'Split studio. No text, no watermark.',
              },
            ],
          })),
          detectFaces: jest.fn(async () => []),
          renderPreview: jest.fn(async () => wideBuf),
          unitCost: 2,
        }
      );
      expect(okRes.statusCode).toBe(200);
      expect(
        mockCreateThumbnail.mock.calls[0][0].data.parameters.generationManifest
          .assetSlot
      ).toEqual(slot);

      mockGenerateSingle.mockRejectedValueOnce(new Error('provider down'));
      const failRes = await generateThumbnailVariants(
        'user-1',
        {
          prompt: 'All-failed metadata test',
          variants: 1,
          tier: 'standard',
          layered: true,
          assets: { screenshot: wideUri },
        },
        {
          generateVariant: mockGenerateSingle,
          planBets: jest.fn(async () => ({
            plannerFallback: true,
            fallbackReason: 'http_400',
            plannerModel: 'openai/gpt-4.1-mini',
            bets: [
              {
                textLane: 'top-band' as const,
                archetype: 'versus-contrast' as const,
                headline: 'FAIL',
                textPreset: 'beast' as const,
                palette: {
                  primary: '#FACC15',
                  accent: '#EF4444',
                  scrimColor: '#090B10',
                },
                scenePrompt: 'Split studio. No text, no watermark.',
              },
            ],
          })),
          unitCost: 2,
        }
      );
      expect(failRes.statusCode).toBe(502);
      expect(failRes.body.plannerFallback).toBe(true);
      expect(failRes.body.plannerFallbackReason).toBe('http_400');
      expect(failRes.body.plannerModel).toBe('openai/gpt-4.1-mini');
      expect(failRes.body.warnings?.[0]).toMatch(/2\.5:1/);
    });
  });
});
