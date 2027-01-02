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
import type { PlanThumbnailBetsParams } from '../thumbnail-planner.service';
import {
  buildEnrichedPrompt,
  buildPayloadFingerprint,
  generateThumbnailVariants,
  InMemoryVariantIdempotencyStore,
  type GenerateVariantsInput,
} from '../thumbnail-variant-generation.service';
import {
  FaceAvatarError,
  FaceAvatarNotFoundError,
  FaceAvatarValidationError,
  type ExpressionTag,
  type ResolvedAvatarForGeneration,
} from '../../face-avatar';
import type { ResolvedSavedAssets, SavedAssetIdsInput } from '../../user-asset';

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

type ResolveAvatarFn = (
  userId: string,
  avatarId: string,
  expression?: ExpressionTag,
  maxPhotos?: number
) => Promise<ResolvedAvatarForGeneration>;

function createResolveAvatarMock(
  impl?: ResolveAvatarFn
): jest.Mock<
  Promise<ResolvedAvatarForGeneration>,
  Parameters<ResolveAvatarFn>
> {
  return jest.fn<
    Promise<ResolvedAvatarForGeneration>,
    Parameters<ResolveAvatarFn>
  >(impl);
}

describe('thumbnail-variant-generation.service (face avatar integration)', () => {
  const receipt = {
    transactionId: 'tx-avatar-1',
    subscriptionId: 'sub-1',
    amount: 2,
    planDeducted: 2,
    addonDeducted: 0,
    balanceBefore: 20,
    balanceAfter: 18,
  };

  const sampleDirectives = [
    'Frame subject with flattering 85mm portrait lens perspective, natural facial proportions, shallow studio depth.',
    'Preserve the subject wearing their exact glasses without removing or distorting frames.',
  ];

  let pngFaceA: { buffer: Buffer; dataUri: string };
  let pngFaceB: { buffer: Buffer; dataUri: string };
  let pngFaceC: { buffer: Buffer; dataUri: string };
  let pngAvatar1: { buffer: Buffer; dataUri: string };
  let pngAvatar2: { buffer: Buffer; dataUri: string };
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
    pngFaceC = await makePngDataUri(64, 64, {
      r: 120,
      g: 220,
      b: 120,
      alpha: 1,
    });
    pngAvatar1 = await makePngDataUri(64, 64, {
      r: 200,
      g: 180,
      b: 90,
      alpha: 1,
    });
    pngAvatar2 = await makePngDataUri(64, 64, {
      r: 180,
      g: 90,
      b: 200,
      alpha: 1,
    });
    pngPlate = await makePngDataUri(128, 72, { r: 15, g: 25, b: 45, alpha: 1 });
  });

  let nextMockId = 0;

  beforeEach(() => {
    jest.clearAllMocks();
    nextMockId = 0;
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
      (_buf: unknown, opts?: { publicId?: string }) => {
        nextMockId += 1;
        return Promise.resolve({
          publicId: opts?.publicId ?? `pub-${nextMockId}`,
          secureUrl:
            'https://res.cloudinary.com/demo/image/upload/v1/thumb.png',
          url: 'https://res.cloudinary.com/demo/image/upload/v1/thumb.png',
        });
      }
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
      }) => {
        nextMockId += 1;
        return Promise.resolve({
          id: data.id ?? `thumb-${nextMockId}`,
          title: data.title,
          imageUrl: data.imageUrl,
          displayImageUrl: data.displayImageUrl ?? data.imageUrl,
          projectId: data.projectId,
          createdAt: new Date('2026-01-01T00:00:00.000Z'),
        });
      }
    );
    mockGenerateSingle.mockResolvedValue(
      'https://res.cloudinary.com/demo/image/upload/v1/generated.png'
    );
  });

  describe('happy path resolution, pre-charge ordering, and prompt injection', () => {
    it('resolves owned avatar BEFORE credit deduction in layered mode, passes faceDataUris, and injects promptDirectives into planner and prompt without leaking avatar name', async () => {
      const callOrder: string[] = [];
      const resolveAvatar = createResolveAvatarMock(async () => {
        callOrder.push('resolveAvatar');
        return {
          avatarId: 'avatar-owned-1',
          faceDataUris: [pngAvatar1.dataUri, pngAvatar2.dataUri],
          promptDirectives: sampleDirectives,
        };
      });
      mockDeductCreditsWithReceipt.mockImplementation(async () => {
        callOrder.push('deductCredits');
        return receipt;
      });
      const planBets = jest.fn(async (_params: PlanThumbnailBetsParams) => ({
        plannerFallback: false,
        plannerModel: 'openai/gpt-4.1-mini',
        bets: [
          {
            textLane: 'left-third' as const,
            archetype: 'emotion-reaction' as const,
            headline: 'BIG NEWS',
            textPreset: 'beast' as const,
            palette: {
              primary: '#FACC15',
              accent: '#EF4444',
              scrimColor: '#090B10',
            },
            scenePrompt:
              'Dramatic portrait of creator on right side. No text, no watermark.',
          },
        ],
      }));
      const renderPreview = jest.fn(async () => pngPlate.buffer);
      mockGenerateSingle.mockResolvedValueOnce(pngPlate.dataUri);

      const result = await generateThumbnailVariants(
        'user-1',
        {
          prompt: 'Shocked reaction to new AI release',
          variants: 1,
          tier: 'standard',
          layered: true,
          assets: {
            avatarId: 'avatar-owned-1',
            expression: 'shocked',
          },
        },
        {
          generateVariant: mockGenerateSingle,
          resolveAvatar,
          planBets,
          renderPreview,
          detectFaces: jest.fn(async () => []),
          unitCost: 2,
        }
      );

      expect(result.statusCode).toBe(200);
      expect(callOrder).toEqual(['resolveAvatar', 'deductCredits']);
      expect(resolveAvatar).toHaveBeenCalledWith(
        'user-1',
        'avatar-owned-1',
        'shocked',
        3
      );

      // Planner receives face refs metadata and server-owned directives in prompt
      expect(planBets).toHaveBeenCalledTimes(1);
      const plannerCall = planBets.mock.calls[0]?.[0];
      expect(plannerCall).toBeDefined();
      expect(plannerCall?.hasFaceRefs).toBe(true);
      expect(plannerCall?.faceRefCount).toBe(2);
      expect(plannerCall?.prompt).toContain(sampleDirectives[0]);
      expect(plannerCall?.prompt).toContain(sampleDirectives[1]);
      expect(plannerCall?.prompt).not.toContain('avatar-owned-1');

      // Image renderer receives avatar faceDataUris and directives
      expect(mockGenerateSingle).toHaveBeenCalledWith(
        expect.objectContaining({
          referenceImages: [pngAvatar1.dataUri, pngAvatar2.dataUri],
          textFree: true,
        })
      );
      const renderCall = mockGenerateSingle.mock.calls[0]?.[0] as {
        prompt: string;
      };
      expect(renderCall.prompt).toContain(sampleDirectives[0]);
      expect(renderCall.prompt).toContain(sampleDirectives[1]);
    });

    it('injects avatar promptDirectives into enrichedPrompt cleanly while keeping legacy buildEnrichedPrompt unchanged when empty', () => {
      const base = 'High-contrast tech launch thumbnail';
      expect(buildEnrichedPrompt(base, null, undefined)).toBe(base);
      expect(buildEnrichedPrompt(base, null, [])).toBe(base);

      const withAvatar = buildEnrichedPrompt(base, null, sampleDirectives);
      expect(withAvatar.startsWith(base)).toBe(true);
      expect(withAvatar).toContain(sampleDirectives[0]);
      expect(withAvatar).toContain(sampleDirectives[1]);
    });

    it('deduplicates repeated directives in buildEnrichedPrompt preserving order and caps appended avatar block at <= 1024 chars', () => {
      const base = 'Creator spotlight thumbnail';
      const deduped = buildEnrichedPrompt(base, null, [
        sampleDirectives[0]!,
        `  ${sampleDirectives[0]!.replace(/\s+/g, '\n  ')}  `,
        sampleDirectives[1]!,
        sampleDirectives[1]!,
      ]);

      expect(deduped.split(sampleDirectives[0]!).length - 1).toBe(1);
      expect(deduped.split(sampleDirectives[1]!).length - 1).toBe(1);
      expect(deduped.indexOf(sampleDirectives[0]!)).toBeLessThan(
        deduped.indexOf(sampleDirectives[1]!)
      );

      const overlongDirectives = Array.from(
        { length: 12 },
        (_, idx) => `Directive ${idx + 1}: ${'x'.repeat(80)}.`
      );
      const capped = buildEnrichedPrompt(base, null, overlongDirectives);
      const appendedBlock = capped.slice(base.length);
      expect(appendedBlock.length).toBeLessThanOrEqual(1024);
      expect(
        appendedBlock.startsWith('\n\n[Subject framing & identity traits: ')
      ).toBe(true);
      expect(appendedBlock.endsWith(']')).toBe(true);
    });

    it('avoids duplicating already-present, newline-wrapped, or truncated avatar directive blocks in layered scene prompts without mutating bet.scenePrompt', async () => {
      const overlongDirectives = Array.from(
        { length: 12 },
        (_, idx) => `Directive ${idx + 1}: ${'y'.repeat(70)}.`
      );
      const truncatedBlock = buildEnrichedPrompt(
        '',
        null,
        overlongDirectives
      ).trim();

      const cases: Array<{
        label: string;
        directives: string[];
        scenePrompt: string;
        expectedHeaderCount: number;
      }> = [
        {
          label: 'verbatim already-present directives',
          directives: sampleDirectives,
          scenePrompt: `Portrait right side. ${sampleDirectives[0]} ${sampleDirectives[1]} No text.`,
          expectedHeaderCount: 0,
        },
        {
          label: 'newline-wrapped and extra-spaced directives',
          directives: sampleDirectives,
          scenePrompt: `Portrait right side.\n${sampleDirectives[0]!.replace(' ', '\n   ')}\n${sampleDirectives[1]!.replace(' ', '   \t ')}\nNo text.`,
          expectedHeaderCount: 0,
        },
        {
          label:
            'planner fallback embedding truncated >600-char directives block',
          directives: overlongDirectives,
          scenePrompt: `High-impact background: Launch video ${truncatedBlock}. No text.`,
          expectedHeaderCount: 1,
        },
      ];

      for (const testCase of cases) {
        mockGenerateSingle.mockClear();
        const originalScenePrompt = testCase.scenePrompt;
        const bet = {
          textLane: 'left-third' as const,
          archetype: 'emotion-reaction' as const,
          headline: 'DEDUP',
          textPreset: 'beast' as const,
          palette: {
            primary: '#FACC15',
            accent: '#EF4444',
            scrimColor: '#090B10',
          },
          scenePrompt: originalScenePrompt,
        };
        const resolveAvatar = createResolveAvatarMock(async () => ({
          avatarId: 'avatar-dedup-1',
          faceDataUris: [pngAvatar1.dataUri],
          promptDirectives: testCase.directives,
        }));
        const planBets = jest.fn(async (_params: PlanThumbnailBetsParams) => ({
          plannerFallback: false,
          plannerModel: 'openai/gpt-4.1-mini',
          bets: [bet],
        }));
        mockGenerateSingle.mockResolvedValueOnce(pngPlate.dataUri);

        const result = await generateThumbnailVariants(
          'user-1',
          {
            prompt: `Layered dedup test (${testCase.label})`,
            variants: 1,
            tier: 'standard',
            layered: true,
            assets: { avatarId: 'avatar-dedup-1' },
          },
          {
            generateVariant: mockGenerateSingle,
            resolveAvatar,
            planBets,
            renderPreview: jest.fn(async () => pngPlate.buffer),
            detectFaces: jest.fn(async () => []),
            unitCost: 2,
          }
        );

        expect(result.statusCode).toBe(200);
        const renderCall = mockGenerateSingle.mock.calls[0]?.[0] as {
          prompt: string;
        };
        expect(renderCall.prompt).toBe(originalScenePrompt);
        expect(bet.scenePrompt).toBe(originalScenePrompt);
        const headerCount =
          renderCall.prompt.split('[Subject framing & identity traits: ')
            .length - 1;
        expect(headerCount).toBe(testCase.expectedHeaderCount);
      }
    });
  });

  describe('domain error propagation & CWE-209 safety (0 credits charged)', () => {
    it('returns 404 FACE_AVATAR_NOT_FOUND for foreign/non-existent avatarId with 0 credits deducted and releases idempotency claim', async () => {
      const store = new InMemoryVariantIdempotencyStore();
      const resolveAvatar = createResolveAvatarMock()
        .mockRejectedValueOnce(new FaceAvatarNotFoundError())
        .mockResolvedValueOnce({
          avatarId: 'avatar-valid',
          faceDataUris: [pngAvatar1.dataUri],
          promptDirectives: [],
        });

      const failed = await generateThumbnailVariants(
        'user-1',
        {
          prompt: 'Foreign avatar attempt',
          variants: 1,
          tier: 'standard',
          assets: { avatarId: 'foreign-avatar-id' },
        },
        {
          generateVariant: mockGenerateSingle,
          resolveAvatar,
          idempotencyKey: 'idem-foreign-avatar-1',
          idempotencyStore: store,
          unitCost: 2,
        }
      );

      expect(failed.statusCode).toBe(404);
      expect(failed.body.code).toBe('FACE_AVATAR_NOT_FOUND');
      expect(mockDeductCreditsWithReceipt).not.toHaveBeenCalled();
      expect(mockGenerateSingle).not.toHaveBeenCalled();

      // Claim was released, so corrected retry with same Idempotency-Key succeeds
      const retried = await generateThumbnailVariants(
        'user-1',
        {
          prompt: 'Foreign avatar attempt',
          variants: 1,
          tier: 'standard',
          assets: { avatarId: 'avatar-valid' },
        },
        {
          generateVariant: mockGenerateSingle,
          resolveAvatar,
          idempotencyKey: 'idem-foreign-avatar-1',
          idempotencyStore: store,
          unitCost: 2,
        }
      );
      expect(retried.statusCode).toBe(200);
      expect(mockDeductCreditsWithReceipt).toHaveBeenCalledTimes(1);
    });

    it.each<[string, FaceAvatarError, number, string]>([
      [
        'empty avatar (400 AVATAR_EMPTY)',
        new FaceAvatarValidationError(
          'Selected face avatar has no photos. Add at least one photo first.',
          'AVATAR_EMPTY'
        ),
        400,
        'AVATAR_EMPTY',
      ],
      [
        'upstream timeout (504 UPSTREAM_TIMEOUT)',
        new FaceAvatarError(
          'Timed out loading face avatar photo. Please try again.',
          504,
          'UPSTREAM_TIMEOUT'
        ),
        504,
        'UPSTREAM_TIMEOUT',
      ],
      [
        'upstream storage error (502 UPSTREAM_STORAGE_ERROR)',
        new FaceAvatarError(
          'Avatar storage is temporarily unavailable. Please try again.',
          502,
          'UPSTREAM_STORAGE_ERROR'
        ),
        502,
        'UPSTREAM_STORAGE_ERROR',
      ],
    ])(
      'preserves %s with 0 credits deducted and releases idempotency claim',
      async (_label, domainError, expectedStatus, expectedCode) => {
        const store = new InMemoryVariantIdempotencyStore();
        const resolveAvatar = createResolveAvatarMock()
          .mockRejectedValueOnce(domainError)
          .mockResolvedValueOnce({
            avatarId: 'avatar-1',
            faceDataUris: [pngAvatar1.dataUri],
            promptDirectives: [],
          });

        const failed = await generateThumbnailVariants(
          'user-1',
          {
            prompt: 'Domain error test',
            variants: 1,
            tier: 'standard',
            assets: { avatarId: 'avatar-1' },
          },
          {
            generateVariant: mockGenerateSingle,
            resolveAvatar,
            idempotencyKey: `idem-avatar-err-${expectedStatus}`,
            idempotencyStore: store,
            unitCost: 2,
          }
        );

        expect(failed.statusCode).toBe(expectedStatus);
        expect(failed.body.code).toBe(expectedCode);
        expect(failed.body.error).toBe(domainError.message);
        expect(mockDeductCreditsWithReceipt).not.toHaveBeenCalled();
        expect(mockGenerateSingle).not.toHaveBeenCalled();

        const retried = await generateThumbnailVariants(
          'user-1',
          {
            prompt: 'Domain error test',
            variants: 1,
            tier: 'standard',
            assets: { avatarId: 'avatar-1' },
          },
          {
            generateVariant: mockGenerateSingle,
            resolveAvatar,
            idempotencyKey: `idem-avatar-err-${expectedStatus}`,
            idempotencyStore: store,
            unitCost: 2,
          }
        );
        expect(retried.statusCode).toBe(200);
      }
    );

    it.each<[string, string[]]>([
      ['empty faceDataUris array', []],
      ['blank-only faceDataUris strings', ['', '   ', '\t\n']],
    ])(
      'fails closed with 400 AVATAR_EMPTY, 0 credits charged, and released idempotency claim when resolveAvatar returns %s',
      async (_label, returnedUris) => {
        const store = new InMemoryVariantIdempotencyStore();
        const resolveAvatar = createResolveAvatarMock()
          .mockResolvedValueOnce({
            avatarId: 'avatar-empty-uris',
            faceDataUris: returnedUris,
            promptDirectives: sampleDirectives,
          })
          .mockResolvedValueOnce({
            avatarId: 'avatar-empty-uris',
            faceDataUris: [pngAvatar1.dataUri],
            promptDirectives: sampleDirectives,
          });

        const failed = await generateThumbnailVariants(
          'user-1',
          {
            prompt: 'Empty URI avatar response test',
            variants: 1,
            tier: 'standard',
            assets: { avatarId: 'avatar-empty-uris' },
          },
          {
            generateVariant: mockGenerateSingle,
            resolveAvatar,
            idempotencyKey: `idem-empty-uris-${returnedUris.length}`,
            idempotencyStore: store,
            unitCost: 2,
          }
        );

        expect(failed.statusCode).toBe(400);
        expect(failed.body.code).toBe('AVATAR_EMPTY');
        expect(mockDeductCreditsWithReceipt).not.toHaveBeenCalled();
        expect(mockGenerateSingle).not.toHaveBeenCalled();

        // Retry with same Idempotency-Key succeeds once avatar has valid photos
        const retried = await generateThumbnailVariants(
          'user-1',
          {
            prompt: 'Empty URI avatar response test',
            variants: 1,
            tier: 'standard',
            assets: { avatarId: 'avatar-empty-uris' },
          },
          {
            generateVariant: mockGenerateSingle,
            resolveAvatar,
            idempotencyKey: `idem-empty-uris-${returnedUris.length}`,
            idempotencyStore: store,
            unitCost: 2,
          }
        );
        expect(retried.statusCode).toBe(200);
        expect(mockDeductCreditsWithReceipt).toHaveBeenCalledTimes(1);
      }
    );

    it('rethrows unexpected non-domain errors cleanly (CWE-209), charges 0 credits, and releases idempotency claim', async () => {
      const store = new InMemoryVariantIdempotencyStore();
      const dbOutage = new Error('ECONNREFUSED internal-postgres:5432');
      const resolveAvatar = createResolveAvatarMock()
        .mockRejectedValueOnce(dbOutage)
        .mockResolvedValueOnce({
          avatarId: 'avatar-1',
          faceDataUris: [pngAvatar1.dataUri],
          promptDirectives: [],
        });

      await expect(
        generateThumbnailVariants(
          'user-1',
          {
            prompt: 'DB failure during avatar resolution',
            variants: 1,
            tier: 'standard',
            assets: { avatarId: 'avatar-1' },
          },
          {
            generateVariant: mockGenerateSingle,
            resolveAvatar,
            idempotencyKey: 'idem-avatar-cwe209',
            idempotencyStore: store,
            unitCost: 2,
          }
        )
      ).rejects.toThrow('ECONNREFUSED internal-postgres:5432');

      expect(mockDeductCreditsWithReceipt).not.toHaveBeenCalled();
      expect(mockGenerateSingle).not.toHaveBeenCalled();

      const retried = await generateThumbnailVariants(
        'user-1',
        {
          prompt: 'DB failure during avatar resolution',
          variants: 1,
          tier: 'standard',
          assets: { avatarId: 'avatar-1' },
        },
        {
          generateVariant: mockGenerateSingle,
          resolveAvatar,
          idempotencyKey: 'idem-avatar-cwe209',
          idempotencyStore: store,
          unitCost: 2,
        }
      );
      expect(retried.statusCode).toBe(200);
    });
  });

  describe('input validation for avatarId and expression', () => {
    it.each<{ label: string; input: GenerateVariantsInput }>([
      {
        label: 'invalid expression tag',
        input: {
          prompt: 'Valid prompt',
          assets: { avatarId: 'avatar-1', expression: 'happy' },
        },
      },
      {
        label: 'non-string expression',
        input: {
          prompt: 'Valid prompt',
          assets: { avatarId: 'avatar-1', expression: 123 },
        },
      },
      {
        label: 'expression without avatarId',
        input: {
          prompt: 'Valid prompt',
          assets: { expression: 'shocked' },
        },
      },
      {
        label: 'expression with null avatarId',
        input: {
          prompt: 'Valid prompt',
          assets: { avatarId: null, expression: 'shocked' },
        },
      },
      {
        label: 'empty string avatarId',
        input: {
          prompt: 'Valid prompt',
          assets: { avatarId: '' },
        },
      },
      {
        label: 'whitespace-only avatarId',
        input: {
          prompt: 'Valid prompt',
          assets: { avatarId: '   ' },
        },
      },
      {
        label: 'leading-whitespace avatarId',
        input: {
          prompt: 'Valid prompt',
          assets: { avatarId: ' avatar-1' },
        },
      },
      {
        label: 'trailing-whitespace avatarId',
        input: {
          prompt: 'Valid prompt',
          assets: { avatarId: 'avatar-1 ' },
        },
      },
      {
        label: 'C0 control-char avatarId',
        input: {
          prompt: 'Valid prompt',
          assets: { avatarId: 'avatar-\x001' },
        },
      },
      {
        label: 'newline control-char avatarId',
        input: {
          prompt: 'Valid prompt',
          assets: { avatarId: 'avatar-1\n' },
        },
      },
      {
        label: 'C1 control-char avatarId',
        input: {
          prompt: 'Valid prompt',
          assets: { avatarId: 'avatar-\u00851' },
        },
      },
      {
        label: 'DEL control-char avatarId',
        input: {
          prompt: 'Valid prompt',
          assets: { avatarId: 'avatar-\x7f1' },
        },
      },
      {
        label: 'avatarId exceeding 128 chars',
        input: {
          prompt: 'Valid prompt',
          assets: { avatarId: 'a'.repeat(129) },
        },
      },
      {
        label: 'non-string avatarId',
        input: {
          prompt: 'Valid prompt',
          assets: { avatarId: 999 },
        },
      },
    ])(
      'rejects $label with 400 INVALID_ASSETS and zero credits deducted',
      async ({ input }) => {
        const resolveAvatar = createResolveAvatarMock();

        const result = await generateThumbnailVariants('user-1', input, {
          generateVariant: mockGenerateSingle,
          resolveAvatar,
        });

        expect(result.statusCode).toBe(400);
        expect(result.body.code).toBe('INVALID_ASSETS');
        expect(resolveAvatar).not.toHaveBeenCalled();
        expect(mockDeductCreditsWithReceipt).not.toHaveBeenCalled();
        expect(mockGenerateSingle).not.toHaveBeenCalled();
      }
    );
  });

  describe('combined face cap (<= 3 total face references)', () => {
    it('passes remainingAvatarSlots = 1 when 2 explicit faces are attached and caps final faceDataUris at 3', async () => {
      const resolveSavedAssets = jest.fn<
        Promise<ResolvedSavedAssets>,
        [string, SavedAssetIdsInput]
      >(async () => ({
        faceDataUris: [pngFaceB.dataUri],
      }));
      const resolveAvatar = createResolveAvatarMock(async () => ({
        avatarId: 'avatar-cap-1',
        // Even if resolver returned 2 URIs, service enforces remainingAvatarSlots = 1
        faceDataUris: [pngAvatar1.dataUri, pngAvatar2.dataUri],
        promptDirectives: sampleDirectives,
      }));

      const result = await generateThumbnailVariants(
        'user-1',
        {
          prompt: 'Combined face cap test',
          variants: 1,
          tier: 'standard',
          layered: false,
          assets: {
            faces: [pngFaceA.dataUri],
            faceAssetIds: ['saved-face-1'],
            avatarId: 'avatar-cap-1',
            expression: 'confident',
          },
        },
        {
          generateVariant: mockGenerateSingle,
          resolveSavedAssets,
          resolveAvatar,
          unitCost: 2,
        }
      );

      expect(result.statusCode).toBe(200);
      expect(resolveAvatar).toHaveBeenCalledWith(
        'user-1',
        'avatar-cap-1',
        'confident',
        1,
        { startRefIndex: 3 }
      );
      const genCall = mockGenerateSingle.mock.calls[0]?.[0] as {
        referenceImages?: string[];
      };
      expect(genCall.referenceImages).toHaveLength(3);
      expect(genCall.referenceImages?.[1]).toBe(pngFaceB.dataUri);
      expect(genCall.referenceImages?.[2]).toBe(pngAvatar1.dataUri);
    });

    it('rejects 3 explicit faces + avatarId immediately with 400 INVALID_ASSETS before resolver or credit deduction', async () => {
      const resolveSavedAssets = jest.fn<
        Promise<ResolvedSavedAssets>,
        [string, SavedAssetIdsInput]
      >();
      const resolveAvatar = createResolveAvatarMock();

      const result = await generateThumbnailVariants(
        'user-1',
        {
          prompt: 'Too many faces with avatar',
          variants: 1,
          tier: 'standard',
          assets: {
            faces: [pngFaceA.dataUri],
            faceAssetIds: ['saved-face-1'],
            brandPhotoIds: ['brand-photo-1'],
            avatarId: 'avatar-1',
          },
        },
        {
          generateVariant: mockGenerateSingle,
          resolveSavedAssets,
          resolveAvatar,
        }
      );

      expect(result.statusCode).toBe(400);
      expect(result.body.code).toBe('INVALID_ASSETS');
      expect(result.body.error).toBe(
        'Cannot combine a face avatar when 3 face references are already attached.'
      );
      expect(resolveSavedAssets).not.toHaveBeenCalled();
      expect(resolveAvatar).not.toHaveBeenCalled();
      expect(mockDeductCreditsWithReceipt).not.toHaveBeenCalled();
      expect(mockGenerateSingle).not.toHaveBeenCalled();
    });

    it('rejects 3 inline faces + avatarId immediately with 400 INVALID_ASSETS', async () => {
      const resolveAvatar = createResolveAvatarMock();

      const result = await generateThumbnailVariants(
        'user-1',
        {
          prompt: 'Three inline faces plus avatar',
          variants: 1,
          tier: 'standard',
          assets: {
            faces: [pngFaceA.dataUri, pngFaceB.dataUri, pngFaceC.dataUri],
            avatarId: 'avatar-1',
          },
        },
        {
          generateVariant: mockGenerateSingle,
          resolveAvatar,
        }
      );

      expect(result.statusCode).toBe(400);
      expect(result.body.code).toBe('INVALID_ASSETS');
      expect(resolveAvatar).not.toHaveBeenCalled();
      expect(mockDeductCreditsWithReceipt).not.toHaveBeenCalled();
    });

    it('fails closed with 400 INVALID_ASSETS, 0 credits charged, and released idempotency claim when remainingAvatarSlots <= 0 after resolving saved assets', async () => {
      const store = new InMemoryVariantIdempotencyStore();
      const resolveSavedAssets = jest
        .fn<Promise<ResolvedSavedAssets>, [string, SavedAssetIdsInput]>()
        .mockResolvedValueOnce({
          faceDataUris: [pngFaceA.dataUri, pngFaceB.dataUri, pngFaceC.dataUri],
        })
        .mockResolvedValueOnce({
          faceDataUris: [pngFaceA.dataUri],
        });
      const resolveAvatar = createResolveAvatarMock(async () => ({
        avatarId: 'avatar-overflow-1',
        faceDataUris: [pngAvatar1.dataUri],
        promptDirectives: sampleDirectives,
      }));

      const failed = await generateThumbnailVariants(
        'user-1',
        {
          prompt: 'Overflow saved faces with avatar',
          variants: 1,
          tier: 'standard',
          assets: {
            faceAssetIds: ['saved-face-1'],
            avatarId: 'avatar-overflow-1',
          },
        },
        {
          generateVariant: mockGenerateSingle,
          resolveSavedAssets,
          resolveAvatar,
          idempotencyKey: 'idem-avatar-slots-zero',
          idempotencyStore: store,
          unitCost: 2,
        }
      );

      expect(failed.statusCode).toBe(400);
      expect(failed.body.code).toBe('INVALID_ASSETS');
      expect(failed.body.error).toBe(
        'Cannot combine a face avatar when 3 face references are already attached.'
      );
      expect(resolveAvatar).not.toHaveBeenCalled();
      expect(mockDeductCreditsWithReceipt).not.toHaveBeenCalled();
      expect(mockGenerateSingle).not.toHaveBeenCalled();

      // Claim was released so retry succeeds once saved faces fit within cap
      const retried = await generateThumbnailVariants(
        'user-1',
        {
          prompt: 'Overflow saved faces with avatar',
          variants: 1,
          tier: 'standard',
          assets: {
            faceAssetIds: ['saved-face-1'],
            avatarId: 'avatar-overflow-1',
          },
        },
        {
          generateVariant: mockGenerateSingle,
          resolveSavedAssets,
          resolveAvatar,
          idempotencyKey: 'idem-avatar-slots-zero',
          idempotencyStore: store,
          unitCost: 2,
        }
      );
      expect(retried.statusCode).toBe(200);
      expect(resolveAvatar).toHaveBeenCalledWith(
        'user-1',
        'avatar-overflow-1',
        undefined,
        2,
        { startRefIndex: 2 }
      );
    });
  });

  describe('Baked Flat (layered: false) and Quick Edit (persist: false)', () => {
    it('supports avatarId + expression in Baked Flat mode (layered: false)', async () => {
      const resolveAvatar = createResolveAvatarMock(async () => ({
        avatarId: 'avatar-flat-1',
        faceDataUris: [pngAvatar1.dataUri],
        promptDirectives: sampleDirectives,
      }));

      const result = await generateThumbnailVariants(
        'user-1',
        {
          prompt: 'Flat thumbnail with creator avatar',
          variants: 1,
          tier: 'standard',
          layered: false,
          assets: {
            avatarId: 'avatar-flat-1',
            expression: 'excited',
          },
        },
        {
          generateVariant: mockGenerateSingle,
          resolveAvatar,
          unitCost: 2,
        }
      );

      expect(result.statusCode).toBe(200);
      expect(resolveAvatar).toHaveBeenCalledWith(
        'user-1',
        'avatar-flat-1',
        'excited',
        3
      );
      const genCall = mockGenerateSingle.mock.calls[0]?.[0] as {
        prompt: string;
        referenceImages?: string[];
      };
      expect(genCall.referenceImages).toEqual([pngAvatar1.dataUri]);
      expect(genCall.prompt).toContain('Flat thumbnail with creator avatar');
      expect(genCall.prompt).toContain(sampleDirectives[0]);
      expect(genCall.prompt).toContain(sampleDirectives[1]);
    });

    it('supports avatarId + expression in Quick Edit mode (persist: false) with zero DB writes', async () => {
      const resolveAvatar = createResolveAvatarMock(async () => ({
        avatarId: 'avatar-ephemeral-1',
        faceDataUris: [pngAvatar1.dataUri],
        promptDirectives: sampleDirectives,
      }));

      const result = await generateThumbnailVariants(
        'user-1',
        {
          prompt: 'Quick Edit ephemeral avatar preview',
          variants: 1,
          tier: 'standard',
          layered: false,
          persist: false,
          assets: {
            avatarId: 'avatar-ephemeral-1',
            expression: 'skeptical',
          },
        },
        {
          generateVariant: mockGenerateSingle,
          resolveAvatar,
          unitCost: 2,
        }
      );

      expect(result.statusCode).toBe(200);
      expect(result.body.projectId).toBeNull();
      expect(result.body.variants).toHaveLength(1);
      expect(result.body.variants[0]?.id).toBe('');
      expect(resolveAvatar).toHaveBeenCalledWith(
        'user-1',
        'avatar-ephemeral-1',
        'skeptical',
        3
      );
      expect(mockGenerateSingle).toHaveBeenCalledWith(
        expect.objectContaining({
          referenceImages: [pngAvatar1.dataUri],
        })
      );
      expect(mockGetProject).not.toHaveBeenCalled();
      expect(mockCreateProject).not.toHaveBeenCalled();
      expect(mockCreateThumbnail).not.toHaveBeenCalled();
    });
  });

  describe('idempotency fingerprinting compatibility and differentiation', () => {
    it('preserves exact legacy SHA-256 digest when avatarId and expression are omitted', () => {
      const sha256Hex = (value: string) =>
        crypto.createHash('sha256').update(value).digest('hex');

      const expectedLegacyDigest = sha256Hex(
        JSON.stringify({
          prompt: 'Legacy fingerprint prompt',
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

      const computed = buildPayloadFingerprint({
        prompt: 'Legacy fingerprint prompt',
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

      expect(computed).toBe(expectedLegacyDigest);
    });

    it('produces distinct hashes for different avatarId or expression (422 IDEMPOTENCY_PAYLOAD_MISMATCH) and replays identical payloads', async () => {
      const store = new InMemoryVariantIdempotencyStore();
      const resolveAvatar = createResolveAvatarMock(async (_uid, aid) => ({
        avatarId: aid,
        faceDataUris: [pngAvatar1.dataUri],
        promptDirectives: sampleDirectives,
      }));

      const first = await generateThumbnailVariants(
        'user-1',
        {
          prompt: 'Idempotent avatar request',
          variants: 1,
          tier: 'standard',
          assets: { avatarId: 'avatar-a', expression: 'shocked' },
        },
        {
          generateVariant: mockGenerateSingle,
          resolveAvatar,
          idempotencyKey: 'idem-avatar-fp-key',
          idempotencyStore: store,
          unitCost: 2,
        }
      );
      expect(first.statusCode).toBe(200);

      // Identical payload replays without re-running avatar resolver
      const replayed = await generateThumbnailVariants(
        'user-1',
        {
          prompt: 'Idempotent avatar request',
          variants: 1,
          tier: 'standard',
          assets: { avatarId: 'avatar-a', expression: 'shocked' },
        },
        {
          generateVariant: mockGenerateSingle,
          resolveAvatar,
          idempotencyKey: 'idem-avatar-fp-key',
          idempotencyStore: store,
          unitCost: 2,
        }
      );
      expect(replayed.statusCode).toBe(200);
      expect(replayed.replayed).toBe(true);
      expect(resolveAvatar).toHaveBeenCalledTimes(1);

      // Different avatarId -> 422 IDEMPOTENCY_PAYLOAD_MISMATCH
      const diffAvatar = await generateThumbnailVariants(
        'user-1',
        {
          prompt: 'Idempotent avatar request',
          variants: 1,
          tier: 'standard',
          assets: { avatarId: 'avatar-b', expression: 'shocked' },
        },
        {
          generateVariant: mockGenerateSingle,
          resolveAvatar,
          idempotencyKey: 'idem-avatar-fp-key',
          idempotencyStore: store,
          unitCost: 2,
        }
      );
      expect(diffAvatar.statusCode).toBe(422);
      expect(diffAvatar.body.code).toBe('IDEMPOTENCY_PAYLOAD_MISMATCH');

      // Different expression -> 422 IDEMPOTENCY_PAYLOAD_MISMATCH
      const diffExpression = await generateThumbnailVariants(
        'user-1',
        {
          prompt: 'Idempotent avatar request',
          variants: 1,
          tier: 'standard',
          assets: { avatarId: 'avatar-a', expression: 'serious' },
        },
        {
          generateVariant: mockGenerateSingle,
          resolveAvatar,
          idempotencyKey: 'idem-avatar-fp-key',
          idempotencyStore: store,
          unitCost: 2,
        }
      );
      expect(diffExpression.statusCode).toBe(422);
      expect(diffExpression.body.code).toBe('IDEMPOTENCY_PAYLOAD_MISMATCH');

      // Omitting expression -> 422 IDEMPOTENCY_PAYLOAD_MISMATCH
      const noExpression = await generateThumbnailVariants(
        'user-1',
        {
          prompt: 'Idempotent avatar request',
          variants: 1,
          tier: 'standard',
          assets: { avatarId: 'avatar-a' },
        },
        {
          generateVariant: mockGenerateSingle,
          resolveAvatar,
          idempotencyKey: 'idem-avatar-fp-key',
          idempotencyStore: store,
          unitCost: 2,
        }
      );
      expect(noExpression.statusCode).toBe(422);
      expect(noExpression.body.code).toBe('IDEMPOTENCY_PAYLOAD_MISMATCH');
      expect(resolveAvatar).toHaveBeenCalledTimes(1);
    });
  });
});
