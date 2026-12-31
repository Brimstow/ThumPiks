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
    thumbnail: {
      create: (...args: unknown[]) => mockCreateThumbnail(...args),
    },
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

import crypto from 'crypto';
import sharp from 'sharp';
import * as youtubeInspireUtil from '../youtube-inspire.util';
import {
  buildPayloadFingerprint,
  generateThumbnailVariants,
  InMemoryVariantIdempotencyStore,
  type GenerateVariantsInput,
} from '../thumbnail-variant-generation.service';
import {
  AssetReferenceError,
  type ResolvedSavedAssets,
  type SavedAssetIdsInput,
} from '../../user-asset';

async function makePngDataUri(
  width: number,
  height: number,
  rgba: { r: number; g: number; b: number; alpha: number }
): Promise<{ buffer: Buffer; dataUri: string }> {
  const buffer = await sharp({
    create: { width, height, channels: 4, background: rgba },
  })
    .png()
    .toBuffer();
  return {
    buffer,
    dataUri: `data:image/png;base64,${buffer.toString('base64')}`,
  };
}

describe('thumbnail-variant-generation.service (saved asset IDs)', () => {
  const receipt = {
    transactionId: 'tx-saved-1',
    subscriptionId: 'sub-1',
    amount: 2,
    planDeducted: 2,
    addonDeducted: 0,
    balanceBefore: 20,
    balanceAfter: 18,
  };

  let pngFaceA: { buffer: Buffer; dataUri: string };
  let pngFaceB: { buffer: Buffer; dataUri: string };
  let pngBrandPhoto: { buffer: Buffer; dataUri: string };
  let pngLogo: { buffer: Buffer; dataUri: string };
  let pngScreenshot: { buffer: Buffer; dataUri: string };
  let pngPlate: { buffer: Buffer; dataUri: string };

  beforeAll(async () => {
    pngFaceA = await makePngDataUri(64, 64, {
      r: 220,
      g: 120,
      b: 80,
      alpha: 1,
    });
    pngFaceB = await makePngDataUri(64, 64, {
      r: 80,
      g: 160,
      b: 220,
      alpha: 1,
    });
    pngBrandPhoto = await makePngDataUri(64, 64, {
      r: 120,
      g: 220,
      b: 120,
      alpha: 1,
    });
    pngLogo = await makePngDataUri(96, 48, { r: 255, g: 200, b: 20, alpha: 1 });
    pngScreenshot = await makePngDataUri(160, 100, {
      r: 30,
      g: 40,
      b: 60,
      alpha: 1,
    });
    pngPlate = await makePngDataUri(128, 72, { r: 15, g: 25, b: 45, alpha: 1 });
  });

  beforeEach(() => {
    jest.clearAllMocks();
    mockGetBalance.mockResolvedValue(20);
    mockDeductCreditsWithReceipt.mockResolvedValue(receipt);
    mockRefundCredits.mockResolvedValue(true);
    mockRefundPartialCredits.mockResolvedValue(true);
    mockGetProject.mockResolvedValue({ id: 'proj-1', userId: 'user-1' });
    mockCreateProject.mockResolvedValue({ id: 'proj-created-1' });
    mockStorageIsAvailable.mockResolvedValue(true);
    mockSafeFetchBuffer.mockResolvedValue(pngPlate.buffer);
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
    mockStorageUpload.mockImplementation(
      (_buf: unknown, opts?: { publicId?: string }) =>
        Promise.resolve({
          publicId: opts?.publicId ?? `pub-${Math.random()}`,
          secureUrl:
            'https://res.cloudinary.com/demo/image/upload/v1/thumb.png',
          url: 'https://res.cloudinary.com/demo/image/upload/v1/thumb.png',
        })
    );
    mockStorageDelete.mockResolvedValue({ success: true });
    mockCreateThumbnail.mockImplementation(
      ({
        data,
      }: {
        data: {
          id?: string;
          title: string;
          imageUrl: string;
          displayImageUrl?: string;
          projectId: string;
        };
      }) =>
        Promise.resolve({
          id: data.id ?? `thumb-${Math.random().toString(36).slice(2, 8)}`,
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

  describe('validation of saved asset IDs', () => {
    it('rejects > 3 combined faces across faces + faceAssetIds + brandPhotoIds with 400 INVALID_ASSETS', async () => {
      const resolveSavedAssets = jest.fn<
        Promise<ResolvedSavedAssets>,
        [string, SavedAssetIdsInput]
      >();

      const result = await generateThumbnailVariants(
        'user-1',
        {
          prompt: 'Creator reaction thumbnail',
          variants: 1,
          tier: 'standard',
          assets: {
            faces: [pngFaceA.dataUri],
            faceAssetIds: ['face-1', 'face-2'],
            brandPhotoIds: ['brand-1'],
          },
        },
        {
          generateVariant: mockGenerateSingle,
          resolveSavedAssets,
        }
      );

      expect(result.statusCode).toBe(400);
      expect(result.body.code).toBe('INVALID_ASSETS');
      expect(resolveSavedAssets).not.toHaveBeenCalled();
      expect(mockDeductCreditsWithReceipt).not.toHaveBeenCalled();
      expect(mockGenerateSingle).not.toHaveBeenCalled();
    });

    it.each<{ label: string; input: GenerateVariantsInput }>([
      {
        label: 'non-array faceAssetIds',
        input: {
          prompt: 'Valid prompt',
          assets: { faceAssetIds: 'face-1' },
        },
      },
      {
        label: 'non-array brandPhotoIds',
        input: {
          prompt: 'Valid prompt',
          assets: { brandPhotoIds: { id: 'brand-1' } },
        },
      },
      {
        label: 'empty string entry in faceAssetIds',
        input: {
          prompt: 'Valid prompt',
          assets: { faceAssetIds: ['face-1', '   '] },
        },
      },
      {
        label: 'non-string entry in brandPhotoIds',
        input: {
          prompt: 'Valid prompt',
          assets: { brandPhotoIds: [123] },
        },
      },
      {
        label: 'empty string logoAssetId',
        input: {
          prompt: 'Valid prompt',
          layered: true,
          assets: { logoAssetId: '   ' },
        },
      },
      {
        label: 'non-string screenshotAssetId',
        input: {
          prompt: 'Valid prompt',
          layered: true,
          assets: { screenshotAssetId: 42 },
        },
      },
      {
        label: 'logoAssetId when layered is false',
        input: {
          prompt: 'Valid prompt',
          layered: false,
          assets: { logoAssetId: 'logo-1' },
        },
      },
      {
        label: 'screenshotAssetId when layered is false',
        input: {
          prompt: 'Valid prompt',
          layered: false,
          assets: { screenshotAssetId: 'shot-1' },
        },
      },
      {
        label:
          'raw faceAssetIds array exceeding 20 entries even with duplicates',
        input: {
          prompt: 'Valid prompt',
          assets: { faceAssetIds: Array.from({ length: 21 }, () => 'face-1') },
        },
      },
      {
        label: 'faceAssetIds entry exceeding 128 characters',
        input: {
          prompt: 'Valid prompt',
          assets: { faceAssetIds: ['a'.repeat(129)] },
        },
      },
      {
        label: 'logoAssetId exceeding 128 characters',
        input: {
          prompt: 'Valid prompt',
          layered: true,
          assets: { logoAssetId: 'l'.repeat(129) },
        },
      },
      {
        label: 'screenshotAssetId exceeding 128 characters',
        input: {
          prompt: 'Valid prompt',
          layered: true,
          assets: { screenshotAssetId: 's'.repeat(129) },
        },
      },
    ])(
      'rejects $label with 400 INVALID_ASSETS and zero credits deducted',
      async ({ input }) => {
        const resolveSavedAssets = jest.fn<
          Promise<ResolvedSavedAssets>,
          [string, SavedAssetIdsInput]
        >();

        const result = await generateThumbnailVariants('user-1', input, {
          generateVariant: mockGenerateSingle,
          resolveSavedAssets,
        });

        expect(result.statusCode).toBe(400);
        expect(result.body.code).toBe('INVALID_ASSETS');
        expect(mockGetProject).not.toHaveBeenCalled();
        expect(resolveSavedAssets).not.toHaveBeenCalled();
        expect(mockDeductCreditsWithReceipt).not.toHaveBeenCalled();
        expect(mockGenerateSingle).not.toHaveBeenCalled();
      }
    );

    it('rejects conflicting inline logo + logoAssetId and screenshot + screenshotAssetId upfront before DB lookup', async () => {
      const resolveSavedAssets = jest.fn<
        Promise<ResolvedSavedAssets>,
        [string, SavedAssetIdsInput]
      >();

      const logoConflict = await generateThumbnailVariants(
        'user-1',
        {
          prompt: 'Valid prompt',
          layered: true,
          assets: {
            logo: pngLogo.dataUri,
            logoAssetId: 'logo-1',
          },
        },
        {
          generateVariant: mockGenerateSingle,
          resolveSavedAssets,
        }
      );

      expect(logoConflict.statusCode).toBe(400);
      expect(logoConflict.body.code).toBe('INVALID_ASSETS');
      expect(mockGetProject).not.toHaveBeenCalled();
      expect(resolveSavedAssets).not.toHaveBeenCalled();
      expect(mockDeductCreditsWithReceipt).not.toHaveBeenCalled();

      const shotConflict = await generateThumbnailVariants(
        'user-1',
        {
          prompt: 'Valid prompt',
          layered: true,
          assets: {
            screenshot: pngScreenshot.dataUri,
            screenshotAssetId: 'shot-1',
          },
        },
        {
          generateVariant: mockGenerateSingle,
          resolveSavedAssets,
        }
      );

      expect(shotConflict.statusCode).toBe(400);
      expect(shotConflict.body.code).toBe('INVALID_ASSETS');
      expect(mockGetProject).not.toHaveBeenCalled();
      expect(resolveSavedAssets).not.toHaveBeenCalled();
      expect(mockDeductCreditsWithReceipt).not.toHaveBeenCalled();
    });

    it('allows faceAssetIds and brandPhotoIds in flat mode (layered: false) up to 3 total deduplicated faces', async () => {
      const resolveSavedAssets = jest.fn<
        Promise<ResolvedSavedAssets>,
        [string, SavedAssetIdsInput]
      >(async () => ({
        faceDataUris: [pngFaceB.dataUri, pngBrandPhoto.dataUri],
      }));

      const result = await generateThumbnailVariants(
        'user-1',
        {
          prompt: 'Flat mode creator shot',
          variants: 1,
          tier: 'standard',
          layered: false,
          assets: {
            faces: [pngFaceA.dataUri],
            faceAssetIds: ['face-1', 'face-1'],
            brandPhotoIds: ['brand-1'],
          },
        },
        {
          generateVariant: mockGenerateSingle,
          resolveSavedAssets,
          unitCost: 2,
        }
      );

      expect(result.statusCode).toBe(200);
      expect(resolveSavedAssets).toHaveBeenCalledWith('user-1', {
        faceAssetIds: ['face-1'],
        brandPhotoIds: ['brand-1'],
      });
      expect(mockGenerateSingle).toHaveBeenCalledTimes(1);
      const genCall = mockGenerateSingle.mock.calls[0][0] as {
        referenceImages?: string[];
      };
      expect(genCall.referenceImages).toHaveLength(3);
      // Inline face comes first, followed by resolved saved faces
      expect(genCall.referenceImages?.[1]).toBe(pngFaceB.dataUri);
      expect(genCall.referenceImages?.[2]).toBe(pngBrandPhoto.dataUri);
    });
  });

  describe('resolver error propagation & pre-charge execution', () => {
    it('propagates 404 ASSET_NOT_FOUND before charging credits, skips generateVariant, and releases idempotency claim for retry', async () => {
      const store = new InMemoryVariantIdempotencyStore();
      const resolveSavedAssets = jest
        .fn<Promise<ResolvedSavedAssets>, [string, SavedAssetIdsInput]>()
        .mockRejectedValueOnce(
          new AssetReferenceError(
            'One or more requested saved assets were not found',
            404,
            'ASSET_NOT_FOUND'
          )
        )
        .mockResolvedValueOnce({
          faceDataUris: [pngFaceB.dataUri],
        });

      const failed = await generateThumbnailVariants(
        'user-1',
        {
          prompt: 'Missing saved face test',
          variants: 1,
          tier: 'standard',
          assets: { faceAssetIds: ['missing-face'] },
        },
        {
          generateVariant: mockGenerateSingle,
          resolveSavedAssets,
          idempotencyKey: 'idem-asset-retry-1',
          idempotencyStore: store,
          unitCost: 2,
        }
      );

      expect(failed.statusCode).toBe(404);
      expect(failed.body.code).toBe('ASSET_NOT_FOUND');
      expect(mockDeductCreditsWithReceipt).not.toHaveBeenCalled();
      expect(mockGenerateSingle).not.toHaveBeenCalled();

      // Corrected retry with the SAME Idempotency-Key must succeed because claim was released
      const retried = await generateThumbnailVariants(
        'user-1',
        {
          prompt: 'Missing saved face test',
          variants: 1,
          tier: 'standard',
          assets: { faceAssetIds: ['valid-face'] },
        },
        {
          generateVariant: mockGenerateSingle,
          resolveSavedAssets,
          idempotencyKey: 'idem-asset-retry-1',
          idempotencyStore: store,
          unitCost: 2,
        }
      );

      expect(retried.statusCode).toBe(200);
      expect(mockDeductCreditsWithReceipt).toHaveBeenCalledTimes(1);
      expect(mockGenerateSingle).toHaveBeenCalledTimes(1);
    });

    it('propagates 400 INVALID_ASSETS from resolveSavedAssets before charging credits', async () => {
      const resolveSavedAssets = jest
        .fn<Promise<ResolvedSavedAssets>, [string, SavedAssetIdsInput]>()
        .mockRejectedValueOnce(
          new AssetReferenceError(
            'Invalid saved asset URL',
            400,
            'INVALID_ASSETS'
          )
        );

      const result = await generateThumbnailVariants(
        'user-1',
        {
          prompt: 'Bad saved asset URL test',
          variants: 1,
          tier: 'standard',
          assets: { faceAssetIds: ['bad-url-face'] },
        },
        {
          generateVariant: mockGenerateSingle,
          resolveSavedAssets,
          unitCost: 2,
        }
      );

      expect(result.statusCode).toBe(400);
      expect(result.body.code).toBe('INVALID_ASSETS');
      expect(result.body.error).toBe('Invalid saved asset URL');
      expect(mockDeductCreditsWithReceipt).not.toHaveBeenCalled();
      expect(mockGenerateSingle).not.toHaveBeenCalled();
    });

    it('rethrows unexpected non-domain errors without leaking as 400, charges 0 credits, and releases idempotency claim for retry', async () => {
      const store = new InMemoryVariantIdempotencyStore();
      const dbError = new Error(
        "Can't reach database server at internal-db:5432"
      );
      const resolveSavedAssets = jest
        .fn<Promise<ResolvedSavedAssets>, [string, SavedAssetIdsInput]>()
        .mockRejectedValueOnce(dbError)
        .mockResolvedValueOnce({
          faceDataUris: [pngFaceB.dataUri],
        });

      await expect(
        generateThumbnailVariants(
          'user-1',
          {
            prompt: 'Unexpected DB failure test',
            variants: 1,
            tier: 'standard',
            assets: { faceAssetIds: ['face-1'] },
          },
          {
            generateVariant: mockGenerateSingle,
            resolveSavedAssets,
            idempotencyKey: 'idem-db-outage-retry',
            idempotencyStore: store,
            unitCost: 2,
          }
        )
      ).rejects.toThrow("Can't reach database server at internal-db:5432");

      expect(mockDeductCreditsWithReceipt).not.toHaveBeenCalled();
      expect(mockGenerateSingle).not.toHaveBeenCalled();

      // Retry with the same Idempotency-Key succeeds because outer catch released the claim
      const retried = await generateThumbnailVariants(
        'user-1',
        {
          prompt: 'Unexpected DB failure test',
          variants: 1,
          tier: 'standard',
          assets: { faceAssetIds: ['face-1'] },
        },
        {
          generateVariant: mockGenerateSingle,
          resolveSavedAssets,
          idempotencyKey: 'idem-db-outage-retry',
          idempotencyStore: store,
          unitCost: 2,
        }
      );

      expect(retried.statusCode).toBe(200);
      expect(mockDeductCreditsWithReceipt).toHaveBeenCalledTimes(1);
      expect(mockGenerateSingle).toHaveBeenCalledTimes(1);
    });
  });

  describe('happy path & idempotency fingerprinting', () => {
    it('resolves saved faces, logoAssetId, and screenshotAssetId in layered mode before charging credits and passes them downstream', async () => {
      const callOrder: string[] = [];
      const resolveSavedAssets = jest.fn<
        Promise<ResolvedSavedAssets>,
        [string, SavedAssetIdsInput]
      >(async () => {
        callOrder.push('resolveSavedAssets');
        return {
          faceDataUris: [pngFaceB.dataUri],
          logoDataUri: pngLogo.dataUri,
          screenshotDataUri: pngScreenshot.dataUri,
        };
      });
      mockDeductCreditsWithReceipt.mockImplementation(async () => {
        callOrder.push('deductCredits');
        return receipt;
      });
      const planBets = jest.fn(async () => ({
        plannerFallback: false,
        plannerModel: 'openai/gpt-4.1-mini',
        bets: [
          {
            textLane: 'left-third' as const,
            archetype: 'emotion-reaction' as const,
            headline: 'SAVED ASSETS',
            textPreset: 'beast' as const,
            palette: {
              primary: '#FACC15',
              accent: '#EF4444',
              scrimColor: '#090B10',
            },
            scenePrompt: 'Portrait right side. No text, no watermark.',
          },
        ],
      }));
      const renderPreview = jest.fn(async () => pngPlate.buffer);
      mockGenerateSingle.mockResolvedValueOnce(pngPlate.dataUri);

      const result = await generateThumbnailVariants(
        'user-1',
        {
          prompt: 'Layered generation with saved assets',
          variants: 1,
          tier: 'standard',
          layered: true,
          assets: {
            faceAssetIds: ['face-saved-1'],
            logoAssetId: 'logo-saved-1',
            screenshotAssetId: 'shot-saved-1',
          },
        },
        {
          generateVariant: mockGenerateSingle,
          resolveSavedAssets,
          planBets,
          renderPreview,
          detectFaces: jest.fn(async () => []),
          unitCost: 2,
        }
      );

      expect(result.statusCode).toBe(200);
      expect(callOrder).toEqual(['resolveSavedAssets', 'deductCredits']);
      expect(resolveSavedAssets).toHaveBeenCalledWith('user-1', {
        faceAssetIds: ['face-saved-1'],
        logoAssetId: 'logo-saved-1',
        screenshotAssetId: 'shot-saved-1',
      });
      expect(planBets).toHaveBeenCalledWith(
        expect.objectContaining({
          hasFaceRefs: true,
          faceRefCount: 1,
          hasLogo: true,
          hasScreenshot: true,
        })
      );
      expect(mockGenerateSingle).toHaveBeenCalledWith(
        expect.objectContaining({
          referenceImages: [pngFaceB.dataUri],
          textFree: true,
        })
      );
      expect(renderPreview).toHaveBeenCalledWith(
        expect.objectContaining({
          logoBuffer: expect.any(Buffer),
          screenshotBuffer: expect.any(Buffer),
        })
      );
    });

    it('produces distinct idempotency fingerprints for different saved asset IDs and replays identical ones', async () => {
      const store = new InMemoryVariantIdempotencyStore();
      const resolveSavedAssets = jest.fn<
        Promise<ResolvedSavedAssets>,
        [string, SavedAssetIdsInput]
      >(async () => ({
        faceDataUris: [pngFaceB.dataUri],
      }));

      const first = await generateThumbnailVariants(
        'user-1',
        {
          prompt: 'Idempotent saved face request',
          variants: 1,
          tier: 'standard',
          assets: { faceAssetIds: ['face-a'] },
        },
        {
          generateVariant: mockGenerateSingle,
          resolveSavedAssets,
          idempotencyKey: 'idem-saved-face-key',
          idempotencyStore: store,
          unitCost: 2,
        }
      );
      expect(first.statusCode).toBe(200);

      // Identical payload replays without re-running resolver or generation
      const replay = await generateThumbnailVariants(
        'user-1',
        {
          prompt: 'Idempotent saved face request',
          variants: 1,
          tier: 'standard',
          assets: { faceAssetIds: ['face-a'] },
        },
        {
          generateVariant: mockGenerateSingle,
          resolveSavedAssets,
          idempotencyKey: 'idem-saved-face-key',
          idempotencyStore: store,
          unitCost: 2,
        }
      );
      expect(replay.statusCode).toBe(200);
      expect(replay.replayed).toBe(true);
      expect(resolveSavedAssets).toHaveBeenCalledTimes(1);
      expect(mockGenerateSingle).toHaveBeenCalledTimes(1);

      // Different faceAssetIds with same Idempotency-Key -> payload mismatch (422)
      const mismatch = await generateThumbnailVariants(
        'user-1',
        {
          prompt: 'Idempotent saved face request',
          variants: 1,
          tier: 'standard',
          assets: { faceAssetIds: ['face-b'] },
        },
        {
          generateVariant: mockGenerateSingle,
          resolveSavedAssets,
          idempotencyKey: 'idem-saved-face-key',
          idempotencyStore: store,
          unitCost: 2,
        }
      );
      expect(mismatch.statusCode).toBe(422);
      expect(mismatch.body.code).toBe('IDEMPOTENCY_PAYLOAD_MISMATCH');
      expect(resolveSavedAssets).toHaveBeenCalledTimes(1);
      expect(mockDeductCreditsWithReceipt).toHaveBeenCalledTimes(1);

      // Distinct fingerprints for brandPhotoIds, logoAssetId, and screenshotAssetId
      const layeredStore = new InMemoryVariantIdempotencyStore();
      const layeredResolver = jest.fn<
        Promise<ResolvedSavedAssets>,
        [string, SavedAssetIdsInput]
      >(async () => ({
        faceDataUris: [pngBrandPhoto.dataUri],
        logoDataUri: pngLogo.dataUri,
        screenshotDataUri: pngScreenshot.dataUri,
      }));
      const planBets = jest.fn(async () => ({
        plannerFallback: false,
        plannerModel: 'openai/gpt-4.1-mini',
        bets: [
          {
            textLane: 'left-third' as const,
            archetype: 'emotion-reaction' as const,
            headline: 'FP TEST',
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
      const baseLayeredInput: GenerateVariantsInput = {
        prompt: 'Layered fingerprint test',
        variants: 1,
        tier: 'standard',
        layered: true,
        assets: {
          brandPhotoIds: ['brand-a'],
          logoAssetId: 'logo-a',
          screenshotAssetId: 'shot-a',
        },
      };
      const baseLayeredDeps = {
        generateVariant: mockGenerateSingle,
        resolveSavedAssets: layeredResolver,
        planBets,
        renderPreview: jest.fn(async () => pngPlate.buffer),
        detectFaces: jest.fn(async () => []),
        idempotencyKey: 'idem-layered-saved-fp',
        idempotencyStore: layeredStore,
        unitCost: 2,
      };
      mockGenerateSingle.mockResolvedValueOnce(pngPlate.dataUri);

      const seeded = await generateThumbnailVariants(
        'user-1',
        baseLayeredInput,
        baseLayeredDeps
      );
      expect(seeded.statusCode).toBe(200);

      for (const alteredAssets of [
        {
          brandPhotoIds: ['brand-b'],
          logoAssetId: 'logo-a',
          screenshotAssetId: 'shot-a',
        },
        {
          brandPhotoIds: ['brand-a'],
          logoAssetId: 'logo-b',
          screenshotAssetId: 'shot-a',
        },
        {
          brandPhotoIds: ['brand-a'],
          logoAssetId: 'logo-a',
          screenshotAssetId: 'shot-b',
        },
      ]) {
        const alteredMismatch = await generateThumbnailVariants(
          'user-1',
          { ...baseLayeredInput, assets: alteredAssets },
          baseLayeredDeps
        );
        expect(alteredMismatch.statusCode).toBe(422);
        expect(alteredMismatch.body.code).toBe('IDEMPOTENCY_PAYLOAD_MISMATCH');
      }
      expect(layeredResolver).toHaveBeenCalledTimes(1);
    });

    it('uses structured ResolvedSavedRasterAsset directly without calling sanitizeAndRasterizeUploadedAsset even when buffer > 5 MiB', async () => {
      const sanitizeSpy = jest.spyOn(
        youtubeInspireUtil,
        'sanitizeAndRasterizeUploadedAsset'
      );
      const largeLogoBuffer = Buffer.alloc(6 * 1024 * 1024, 0xaa);
      const largeShotBuffer = Buffer.alloc(6 * 1024 * 1024, 0xbb);

      const resolveSavedAssets = jest.fn<
        Promise<ResolvedSavedAssets>,
        [string, SavedAssetIdsInput]
      >(async () => ({
        faceDataUris: [pngFaceB.dataUri],
        logoDataUri: pngLogo.dataUri,
        screenshotDataUri: pngScreenshot.dataUri,
        logo: {
          buffer: largeLogoBuffer,
          dataUri: pngLogo.dataUri,
          mimeType: 'image/png',
          width: 96,
          height: 48,
        },
        screenshot: {
          buffer: largeShotBuffer,
          dataUri: pngScreenshot.dataUri,
          mimeType: 'image/png',
          width: 160,
          height: 100,
        },
      }));

      const planBets = jest.fn(async () => ({
        plannerFallback: false,
        plannerModel: 'openai/gpt-4.1-mini',
        bets: [
          {
            textLane: 'left-third' as const,
            archetype: 'emotion-reaction' as const,
            headline: 'NO REDECODE',
            textPreset: 'beast' as const,
            palette: {
              primary: '#FACC15',
              accent: '#EF4444',
              scrimColor: '#090B10',
            },
            scenePrompt: 'Portrait right side. No text, no watermark.',
          },
        ],
      }));
      const renderPreview = jest.fn(async () => pngPlate.buffer);
      mockGenerateSingle.mockResolvedValueOnce(pngPlate.dataUri);

      try {
        const result = await generateThumbnailVariants(
          'user-1',
          {
            prompt: 'Large saved logo and screenshot',
            variants: 1,
            tier: 'standard',
            layered: true,
            assets: {
              faceAssetIds: ['face-saved-1'],
              logoAssetId: 'logo-large-1',
              screenshotAssetId: 'shot-large-1',
            },
          },
          {
            generateVariant: mockGenerateSingle,
            resolveSavedAssets,
            planBets,
            renderPreview,
            detectFaces: jest.fn(async () => []),
            unitCost: 2,
          }
        );

        expect(result.statusCode).toBe(200);
        expect(sanitizeSpy).not.toHaveBeenCalled();
        expect(renderPreview).toHaveBeenCalledWith(
          expect.objectContaining({
            logoBuffer: largeLogoBuffer,
            screenshotBuffer: largeShotBuffer,
          })
        );
      } finally {
        sanitizeSpy.mockRestore();
      }
    });
  });

  describe('opt-in persist flag (Finding #3-backend)', () => {
    it.each<[string, unknown]>([
      ['string "false"', 'false'],
      ['number 0', 0],
      ['null', null],
    ])(
      'rejects non-boolean persist (%s) with 400 INVALID_INPUT and zero credits deducted',
      async (_label, badPersist) => {
        const result = await generateThumbnailVariants(
          'user-1',
          {
            prompt: 'Non-boolean persist test',
            persist: badPersist,
          },
          {
            generateVariant: mockGenerateSingle,
            unitCost: 2,
          }
        );

        expect(result.statusCode).toBe(400);
        expect(result.body.code).toBe('INVALID_INPUT');
        expect(mockGetProject).not.toHaveBeenCalled();
        expect(mockCreateProject).not.toHaveBeenCalled();
        expect(mockDeductCreditsWithReceipt).not.toHaveBeenCalled();
        expect(mockCreateThumbnail).not.toHaveBeenCalled();
      }
    );

    it('skips project lookup/creation, prisma.thumbnail.create, and cache bump when persist is false in flat mode', async () => {
      const result = await generateThumbnailVariants(
        'user-1',
        {
          prompt: 'Ephemeral avatar preview',
          variants: 1,
          tier: 'standard',
          layered: false,
          persist: false,
        },
        {
          generateVariant: mockGenerateSingle,
          unitCost: 2,
        }
      );

      expect(result.statusCode).toBe(200);
      expect(result.body.projectId).toBeNull();
      expect(result.body.projectUrl).toBeUndefined();
      expect(result.body.variants).toHaveLength(1);
      expect(result.body.variants[0]).toEqual(
        expect.objectContaining({
          id: '',
          projectId: null,
          imageUrl:
            'https://res.cloudinary.com/demo/image/upload/v1/generated.png',
          variationNumber: 1,
        })
      );
      expect(mockGetProject).not.toHaveBeenCalled();
      expect(mockCreateProject).not.toHaveBeenCalled();
      expect(mockCreateThumbnail).not.toHaveBeenCalled();
      expect(mockBumpUserProjectCacheVersion).not.toHaveBeenCalled();
      expect(mockWatermarkImageUrls).toHaveBeenCalledWith(
        'user-1',
        ['https://res.cloudinary.com/demo/image/upload/v1/generated.png'],
        { skipCleanOriginalUpload: true }
      );
    });

    it('runs layered compositing and returns usable imageUrl without DB writes when persist is false in layered mode', async () => {
      const planBets = jest.fn(async () => ({
        plannerFallback: false,
        plannerModel: 'openai/gpt-4.1-mini',
        bets: [
          {
            textLane: 'left-third' as const,
            archetype: 'emotion-reaction' as const,
            headline: 'EPHEMERAL',
            textPreset: 'beast' as const,
            palette: {
              primary: '#FACC15',
              accent: '#EF4444',
              scrimColor: '#090B10',
            },
            scenePrompt: 'Portrait right side. No text, no watermark.',
          },
        ],
      }));
      const renderPreview = jest.fn(async () => pngPlate.buffer);
      mockGenerateSingle.mockResolvedValueOnce(pngPlate.dataUri);

      const result = await generateThumbnailVariants(
        'user-1',
        {
          prompt: 'Ephemeral layered preview',
          variants: 1,
          tier: 'standard',
          layered: true,
          persist: false,
          assets: {
            logo: pngLogo.dataUri,
          },
        },
        {
          generateVariant: mockGenerateSingle,
          planBets,
          renderPreview,
          detectFaces: jest.fn(async () => []),
          unitCost: 2,
        }
      );

      expect(result.statusCode).toBe(200);
      expect(result.body.projectId).toBeNull();
      expect(result.body.projectUrl).toBeUndefined();
      expect(result.body.variants).toHaveLength(1);
      expect(result.body.variants[0]).toEqual(
        expect.objectContaining({
          id: '',
          projectId: null,
          imageUrl: 'https://res.cloudinary.com/demo/image/upload/v1/thumb.png',
          layered: true,
          archetype: 'emotion-reaction',
          headline: 'EPHEMERAL',
          variationNumber: 1,
        })
      );
      expect(renderPreview).toHaveBeenCalledWith(
        expect.objectContaining({
          logoBuffer: expect.any(Buffer),
        })
      );
      expect(mockGetProject).not.toHaveBeenCalled();
      expect(mockCreateProject).not.toHaveBeenCalled();
      expect(mockCreateThumbnail).not.toHaveBeenCalled();
      expect(mockBumpUserProjectCacheVersion).not.toHaveBeenCalled();
    });

    it('performs zero intermediate plate/logo/shot/fg-matte Cloudinary uploads when persist is false in layered mode with saved logo, screenshot, and foreground matte', async () => {
      // Create a 1280x720 RGBA PNG with a small opaque subject strip on the right edge (not occluding left-third headline)
      const subjectCutoutPng = await sharp({
        create: {
          width: 128,
          height: 72,
          channels: 4,
          background: { r: 0, g: 0, b: 0, alpha: 0 },
        },
      })
        .composite([
          {
            input: await sharp({
              create: {
                width: 24,
                height: 48,
                channels: 4,
                background: { r: 220, g: 180, b: 140, alpha: 1 },
              },
            })
              .png()
              .toBuffer(),
            left: 100,
            top: 20,
          },
        ])
        .png()
        .toBuffer();

      const resolveSavedAssets = jest.fn<
        Promise<ResolvedSavedAssets>,
        [string, SavedAssetIdsInput]
      >(async () => ({
        faceDataUris: [pngFaceB.dataUri],
        logoDataUri: pngLogo.dataUri,
        screenshotDataUri: pngScreenshot.dataUri,
        logo: {
          buffer: pngLogo.buffer,
          dataUri: pngLogo.dataUri,
          mimeType: 'image/png',
          width: 96,
          height: 48,
        },
        screenshot: {
          buffer: pngScreenshot.buffer,
          dataUri: pngScreenshot.dataUri,
          mimeType: 'image/png',
          width: 160,
          height: 100,
        },
      }));

      const planBets = jest.fn(async () => ({
        plannerFallback: false,
        plannerModel: 'openai/gpt-4.1-mini',
        bets: [
          {
            textLane: 'left-third' as const,
            archetype: 'emotion-reaction' as const,
            headline: 'NO ORPHANS',
            textPreset: 'beast' as const,
            palette: {
              primary: '#FACC15',
              accent: '#EF4444',
              scrimColor: '#090B10',
            },
            typographyDna: {
              emphasisStrategy: 'accent-word-color' as const,
              emphasisWord: 'ORPHANS',
              scaleBoost: 'uniform' as const,
              tilt: 'none' as const,
              shadowStyle: 'hard-sticker' as const,
              strokeWeight: 'bold' as const,
              italic: false,
              textDepth: 'behind-subject' as const,
            },
            scenePrompt: 'Portrait right side. No text, no watermark.',
          },
        ],
      }));
      const extractForegroundMatte = jest.fn(async () => ({
        cutoutBuffer: subjectCutoutPng,
        plateHash: 'plate-hash-ephemeral',
        model: 'fal-ai/birefnet/v2',
        cached: false,
      }));
      const renderPreview = jest.fn(async () => pngPlate.buffer);
      mockGenerateSingle.mockResolvedValueOnce(pngPlate.dataUri);

      const result = await generateThumbnailVariants(
        'user-1',
        {
          prompt: 'Ephemeral layered preview with saved overlays and matte',
          variants: 1,
          tier: 'standard',
          layered: true,
          persist: false,
          assets: {
            faceAssetIds: ['face-saved-1'],
            logoAssetId: 'logo-saved-1',
            screenshotAssetId: 'shot-saved-1',
          },
        },
        {
          generateVariant: mockGenerateSingle,
          resolveSavedAssets,
          planBets,
          renderPreview,
          detectFaces: jest.fn(async () => []),
          extractForegroundMatte,
          unitCost: 2,
        }
      );

      expect(result.statusCode).toBe(200);
      expect(result.body.projectId).toBeNull();
      expect(result.body.variants).toHaveLength(1);
      expect(result.body.variants[0]?.imageUrl).toBe(
        'https://res.cloudinary.com/demo/image/upload/v1/thumb.png'
      );

      // Only the single final preview variant-* upload should hit Cloudinary — zero plate/logo/shot/fg-matte uploads!
      const uploadedPublicIds = mockStorageUpload.mock.calls.map(
        call => (call[1] as { publicId?: string } | undefined)?.publicId ?? ''
      );
      expect(uploadedPublicIds).toHaveLength(1);
      expect(uploadedPublicIds[0]).toMatch(/^variant-/);
      expect(
        uploadedPublicIds.some(pid =>
          /^(?:plate|logo|shot|fg-matte)-/.test(pid)
        )
      ).toBe(false);

      // Preview renderer still receives logo, screenshot, and foreground matte buffers cleanly
      expect(renderPreview).toHaveBeenCalledWith(
        expect.objectContaining({
          logoBuffer: pngLogo.buffer,
          screenshotBuffer: pngScreenshot.buffer,
          foregroundSubjectBuffer: subjectCutoutPng,
        })
      );
      expect(mockCreateThumbnail).not.toHaveBeenCalled();
    });
  });

  describe('pre-PR1A idempotency fingerprint compatibility (Finding #4)', () => {
    it('matches the exact pre-PR1A SHA-256 digest for inline-only payloads and replays pre-deploy idempotency records', async () => {
      const sha256Hex = (value: string) =>
        crypto.createHash('sha256').update(value).digest('hex');

      const expectedPrePr1aDigest = sha256Hex(
        JSON.stringify({
          prompt: 'Pre-deploy inline face thumbnail',
          variants: 1,
          tier: 'standard',
          style: 'bold',
          projectId: 'proj-1',
          brandKit: null,
          layered: false,
          headline: null,
          assets: {
            faces: [sha256Hex(pngFaceA.dataUri)],
            logo: null,
            screenshot: null,
            inspire: null,
          },
        })
      );

      // Direct unit check on buildPayloadFingerprint
      const computed = buildPayloadFingerprint({
        prompt: 'Pre-deploy inline face thumbnail',
        variants: 1,
        tier: 'standard',
        style: 'bold',
        projectId: 'proj-1',
        layered: false,
        persist: true,
        assets: {
          faces: [pngFaceA.dataUri],
        },
      });
      expect(computed).toBe(expectedPrePr1aDigest);

      // End-to-end idempotency store lookup seeded with pre-deploy digest
      const store = new InMemoryVariantIdempotencyStore();
      const scope = {
        userId: 'user-1',
        route: 'POST:/api/thumbnails/generate-variants',
        idempotencyKey: 'idem-pre-pr1a-compat',
      };
      const claim = await store.claim(scope, expectedPrePr1aDigest);
      expect(claim.status).toBe('claimed');
      if (claim.status === 'claimed') {
        await store.complete(scope, claim.lockToken, {
          statusCode: 200,
          body: {
            status: 'completed',
            projectId: 'proj-1',
            variants: [],
          },
        });
      }

      const replayed = await generateThumbnailVariants(
        'user-1',
        {
          prompt: 'Pre-deploy inline face thumbnail',
          variants: 1,
          tier: 'standard',
          style: 'bold',
          projectId: 'proj-1',
          layered: false,
          assets: {
            faces: [pngFaceA.dataUri],
          },
        },
        {
          generateVariant: mockGenerateSingle,
          idempotencyKey: 'idem-pre-pr1a-compat',
          idempotencyStore: store,
          unitCost: 2,
        }
      );

      expect(replayed.statusCode).toBe(200);
      expect(replayed.replayed).toBe(true);
      expect(mockGenerateSingle).not.toHaveBeenCalled();

      // persist: false produces a distinct fingerprint so it must NOT replay a persist: true record
      const persistMismatch = await generateThumbnailVariants(
        'user-1',
        {
          prompt: 'Pre-deploy inline face thumbnail',
          variants: 1,
          tier: 'standard',
          style: 'bold',
          projectId: 'proj-1',
          layered: false,
          persist: false,
          assets: {
            faces: [pngFaceA.dataUri],
          },
        },
        {
          generateVariant: mockGenerateSingle,
          idempotencyKey: 'idem-pre-pr1a-compat',
          idempotencyStore: store,
          unitCost: 2,
        }
      );

      expect(persistMismatch.statusCode).toBe(422);
      expect(persistMismatch.body.code).toBe('IDEMPOTENCY_PAYLOAD_MISMATCH');
    });
  });

  describe('RFC 9110 upstream asset error propagation (Finding #8)', () => {
    it.each<[number, string, string]>([
      [
        504,
        'UPSTREAM_TIMEOUT',
        'Timed out loading a saved reference asset. Please try again.',
      ],
      [
        503,
        'UPSTREAM_RATE_LIMITED',
        'Asset storage is temporarily rate limited. Please try again shortly.',
      ],
      [
        502,
        'UPSTREAM_STORAGE_ERROR',
        'Asset storage is temporarily unavailable. Please try again.',
      ],
    ])(
      'preserves %d %s from AssetReferenceResolver with 0 credits charged and releases idempotency claim',
      async (statusCode, code, message) => {
        const store = new InMemoryVariantIdempotencyStore();
        const resolveSavedAssets = jest
          .fn<Promise<ResolvedSavedAssets>, [string, SavedAssetIdsInput]>()
          .mockRejectedValueOnce(
            new AssetReferenceError(message, statusCode, code)
          )
          .mockResolvedValueOnce({ faceDataUris: [pngFaceB.dataUri] });

        const failed = await generateThumbnailVariants(
          'user-1',
          {
            prompt: 'Upstream error propagation test',
            variants: 1,
            tier: 'standard',
            assets: { faceAssetIds: ['face-1'] },
          },
          {
            generateVariant: mockGenerateSingle,
            resolveSavedAssets,
            idempotencyKey: `idem-upstream-${statusCode}`,
            idempotencyStore: store,
            unitCost: 2,
          }
        );

        expect(failed.statusCode).toBe(statusCode);
        expect(failed.body.code).toBe(code);
        expect(failed.body.error).toBe(message);
        expect(mockDeductCreditsWithReceipt).not.toHaveBeenCalled();

        const retried = await generateThumbnailVariants(
          'user-1',
          {
            prompt: 'Upstream error propagation test',
            variants: 1,
            tier: 'standard',
            assets: { faceAssetIds: ['face-1'] },
          },
          {
            generateVariant: mockGenerateSingle,
            resolveSavedAssets,
            idempotencyKey: `idem-upstream-${statusCode}`,
            idempotencyStore: store,
            unitCost: 2,
          }
        );
        expect(retried.statusCode).toBe(200);
      }
    );
  });
});
