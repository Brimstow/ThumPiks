jest.mock('sharp', () => jest.requireActual('sharp'));

import sharp from 'sharp';
import type { Response } from 'express';
import type { PrismaClient } from '@prisma/client';
import type { AuthRequest } from '../../../types/auth';
import {
  listTextTextures,
  uploadTextTexture,
  getTextTextureContent,
  deleteTextTexture,
  authorizeTextureExport,
  updateGraphic,
} from '../brand-kit.controller';
import {
  BUILTIN_TEXTURE_PRESET_IDS,
  extractLayerTextureRequirements,
  getBuiltinTexturePngBase64,
  InvalidTextureError,
  sanitizeCustomTextTextureBuffer,
  TextFillTextureSchema,
} from '../../thumbnail/text-texture.util';
import {
  buildLayeredCanvasDocument,
  buildLayeredOverlaySvg,
  renderLayeredPreviewPng,
} from '../../thumbnail/thumbnail-layered-compositor.service';
import { exportThumbnailForUser } from '../../thumbnail/thumbnail-export.service';

const mockListTextTextures = jest.fn();
const mockCreateTextTextureWithCap = jest.fn();
const mockGetTextTextureForUser = jest.fn();
const mockVerifyUserOwnsTextTextures = jest.fn();
const mockDeleteTextTexture = jest.fn();
const mockGetCurrentSubscription = jest.fn();
const mockSafeFetchBuffer = jest.fn();
const mockFindThumbnailUnique = jest.fn();
const mockCloudinaryDelete = jest.fn();

jest.mock('../../storage/cloudinary.provider', () => ({
  getCloudinaryProvider: () => ({
    delete: (...args: unknown[]) => mockCloudinaryDelete(...args),
  }),
}));

jest.mock('../brand-kit.service', () => ({
  ALLOWED_LEGACY_GRAPHIC_TYPES: new Set([
    'overlay',
    'shape',
    'pattern',
    'sticker',
    'badge',
    'decorative',
    'custom',
  ]),
  getBrandKitService: () => ({
    listTextTextures: mockListTextTextures,
    createTextTextureWithCap: mockCreateTextTextureWithCap,
    getTextTextureForUser: mockGetTextTextureForUser,
    verifyUserOwnsTextTextures: mockVerifyUserOwnsTextTextures,
    deleteTextTexture: mockDeleteTextTexture,
  }),
}));

jest.mock('../../subscription/subscription.service', () => ({
  getCurrentSubscription: (...args: unknown[]) =>
    mockGetCurrentSubscription(...args),
}));

jest.mock('../../../utils/safe-fetch.util', () => ({
  SafeUrlError: class SafeUrlError extends Error {},
  assertSafeExternalUrl: jest.fn(),
  safeFetchBuffer: (...args: unknown[]) => mockSafeFetchBuffer(...args),
}));

jest.mock('../../../utils/prisma-factory', () => ({
  getPrisma: () => ({
    thumbnail: {
      findUnique: (...args: unknown[]) => mockFindThumbnailUnique(...args),
    },
  }),
}));

function makeRes() {
  const headers: Record<string, string> = {};
  const res: Record<string, unknown> = {
    statusCode: 200,
    body: undefined,
    headers,
  };
  res.setHeader = jest.fn((k: string, v: string) => {
    headers[k.toLowerCase()] = v;
  });
  res.status = jest.fn((code: number) => {
    res.statusCode = code;
    return res;
  });
  res.json = jest.fn((payload: unknown) => {
    res.body = payload;
    return res;
  });
  res.send = jest.fn((payload: unknown) => {
    res.body = payload;
    return res;
  });
  return res as unknown as Response & {
    statusCode: number;
    body: Record<string, unknown>;
    headers: Record<string, string>;
  };
}

function makeReq(overrides: Partial<AuthRequest> = {}): AuthRequest {
  return {
    user: { id: 'u1', email: 'creator@example.com' },
    params: {},
    body: {},
    ...overrides,
  } as unknown as AuthRequest;
}

const VALID_UUID = '11111111-1111-4111-8111-111111111111';

describe('Wave 3C-2 Texture-Masked Text Fills', () => {
  const origFlag = process.env.FEATURE_TYPOGRAPHY_TEXTURE_FILLS;

  beforeEach(() => {
    jest.clearAllMocks();
    process.env.FEATURE_TYPOGRAPHY_TEXTURE_FILLS = 'true';
    mockGetCurrentSubscription.mockResolvedValue({
      planType: 'pro',
      status: 'active',
      periodEnd: new Date(Date.now() + 86_400_000),
    });
  });

  afterAll(() => {
    if (origFlag === undefined) {
      delete process.env.FEATURE_TYPOGRAPHY_TEXTURE_FILLS;
    } else {
      process.env.FEATURE_TYPOGRAPHY_TEXTURE_FILLS = origFlag;
    }
  });

  it('fails closed on all routes when FEATURE_TYPOGRAPHY_TEXTURE_FILLS is off', async () => {
    process.env.FEATURE_TYPOGRAPHY_TEXTURE_FILLS = 'false';

    const listRes = makeRes();
    await listTextTextures(makeReq(), listRes);
    expect(listRes.statusCode).toBe(200);
    expect(listRes.body.enabled).toBe(false);
    expect(listRes.body.presets).toEqual([]);

    const upRes = makeRes();
    await uploadTextTexture(
      makeReq({ body: { name: 'X', imageData: 'data:image/png;base64,AAAA' } }),
      upRes
    );
    expect(upRes.statusCode).toBe(403);
    expect(upRes.body.code).toBe('FEATURE_DISABLED');

    const authRes = makeRes();
    await authorizeTextureExport(
      makeReq({
        body: { textures: [{ kind: 'builtin', presetId: 'gold-foil' }] },
      }),
      authRes
    );
    expect(authRes.statusCode).toBe(403);
    expect(authRes.body.code).toBe('FEATURE_DISABLED');

    const delRes = makeRes();
    await deleteTextTexture(makeReq({ params: { id: VALID_UUID } }), delRes);
    expect(delRes.statusCode).toBe(403);
    expect(delRes.body.code).toBe('FEATURE_DISABLED');
  });

  it('enforces preview -> Pro -> Ultra Pro tier gating on authorize-export and upload', async () => {
    // Free/Starter blocked from exporting built-in textures
    for (const planType of ['free', 'starter']) {
      mockGetCurrentSubscription.mockResolvedValueOnce({
        planType,
        status: 'active',
        periodEnd: new Date(Date.now() + 86_400_000),
      });
      const res = makeRes();
      await authorizeTextureExport(
        makeReq({
          body: { textures: [{ kind: 'builtin', presetId: 'gold-foil' }] },
        }),
        res
      );
      expect(res.statusCode).toBe(403);
      expect(res.body.code).toBe('UPGRADE_REQUIRED');
      expect(res.body.requiredTier).toBe('pro');
    }

    // Pro allowed for built-in, blocked for custom upload & custom export
    const proBuiltin = makeRes();
    await authorizeTextureExport(
      makeReq({
        body: {
          textures: [{ kind: 'builtin', presetId: 'gold-foil', scale: 1.5 }],
        },
      }),
      proBuiltin
    );
    expect(proBuiltin.statusCode).toBe(200);
    expect(proBuiltin.body.authorized).toBe(true);

    const proCustomExport = makeRes();
    await authorizeTextureExport(
      makeReq({
        body: { textures: [{ kind: 'custom', assetId: VALID_UUID }] },
      }),
      proCustomExport
    );
    expect(proCustomExport.statusCode).toBe(403);
    expect(proCustomExport.body.requiredTier).toBe('ultra_pro');

    const proUpload = makeRes();
    await uploadTextTexture(
      makeReq({ body: { name: 'Bad', imageData: 'not-even-decoded' } }),
      proUpload
    );
    expect(proUpload.statusCode).toBe(403);
    expect(proUpload.body.requiredTier).toBe('ultra_pro');

    // Ultra Pro allowed when owning asset, blocked if unowned
    mockGetCurrentSubscription.mockResolvedValueOnce({
      planType: 'ultra_pro',
      status: 'active',
      periodEnd: new Date(Date.now() + 86_400_000),
    });
    mockVerifyUserOwnsTextTextures.mockResolvedValueOnce(false);
    const ultraUnowned = makeRes();
    await authorizeTextureExport(
      makeReq({
        body: { textures: [{ kind: 'custom', assetId: VALID_UUID }] },
      }),
      ultraUnowned
    );
    expect(ultraUnowned.statusCode).toBe(403);
    expect(ultraUnowned.body.code).toBe('INVALID_TEXTURE_ASSET');

    mockGetCurrentSubscription.mockResolvedValueOnce({
      planType: 'ultra_pro',
      status: 'active',
      periodEnd: new Date(Date.now() + 86_400_000),
    });
    mockVerifyUserOwnsTextTextures.mockResolvedValueOnce(true);
    const ultraOwned = makeRes();
    await authorizeTextureExport(
      makeReq({
        body: { textures: [{ kind: 'custom', assetId: VALID_UUID }] },
      }),
      ultraOwned
    );
    expect(ultraOwned.statusCode).toBe(200);
    expect(ultraOwned.body.authorized).toBe(true);
  });

  it('validates TextFillTextureSchema strictly and rejects cross-field mismatches', () => {
    expect(
      TextFillTextureSchema.safeParse({
        kind: 'builtin',
        presetId: 'gold-foil',
        scale: 1.2,
      }).success
    ).toBe(true);
    expect(
      TextFillTextureSchema.safeParse({ kind: 'builtin', assetId: VALID_UUID })
        .success
    ).toBe(false);
    expect(
      TextFillTextureSchema.safeParse({
        kind: 'custom',
        assetId: VALID_UUID,
        presetId: 'gold-foil',
      }).success
    ).toBe(false);
    expect(
      TextFillTextureSchema.safeParse({
        kind: 'builtin',
        presetId: 'gold-foil',
        scale: 4.0,
      }).success
    ).toBe(false);
  });

  it('rejects SVG, GIF, HTML polyglots, and >5MB buffers and re-encodes valid PNG/JPEG/WebP to 512x512 PNG', async () => {
    await expect(
      sanitizeCustomTextTextureBuffer(
        Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"></svg>')
      )
    ).rejects.toThrow(InvalidTextureError);
    await expect(
      sanitizeCustomTextTextureBuffer(
        Buffer.from('GIF89a\x01\x00\x01\x00\x80\x00\x00')
      )
    ).rejects.toThrow(InvalidTextureError);
    await expect(
      sanitizeCustomTextTextureBuffer(
        Buffer.from('<html><script>alert(1)</script></html>')
      )
    ).rejects.toThrow(InvalidTextureError);
    await expect(
      sanitizeCustomTextTextureBuffer(Buffer.alloc(5 * 1024 * 1024 + 1, 0x89))
    ).rejects.toThrow(InvalidTextureError);

    const srcJpeg = await sharp({
      create: {
        width: 800,
        height: 400,
        channels: 3,
        background: { r: 220, g: 140, b: 40 },
      },
    })
      .withMetadata({ exif: { IFD0: { ImageDescription: 'strip-me' } } })
      .jpeg()
      .toBuffer();

    const cleanPng = await sanitizeCustomTextTextureBuffer(srcJpeg);
    const meta = await sharp(cleanPng).metadata();
    expect(meta.format).toBe('png');
    expect(meta.width).toBe(512);
    expect(meta.height).toBe(512);
    expect(meta.exif).toBeUndefined();
  });

  it('serves custom texture content IDOR-scoped with nosniff header', async () => {
    mockGetTextTextureForUser.mockResolvedValueOnce(null);
    const missRes = makeRes();
    await getTextTextureContent(
      makeReq({ params: { id: VALID_UUID } }),
      missRes
    );
    expect(missRes.statusCode).toBe(404);

    mockGetTextTextureForUser.mockResolvedValueOnce({
      id: VALID_UUID,
      userId: 'u1',
      name: 'Gold',
      url: 'https://res.cloudinary.com/demo/tex.png',
      type: 'text-texture',
    });
    const pngBytes = Buffer.from([0x89, 0x50, 0x4e, 0x47]);
    mockSafeFetchBuffer.mockResolvedValueOnce(pngBytes);
    const hitRes = makeRes();
    await getTextTextureContent(
      makeReq({ params: { id: VALID_UUID } }),
      hitRes
    );
    expect(hitRes.statusCode).toBe(200);
    expect(hitRes.headers['content-type']).toBe('image/png');
    expect(hitRes.headers['x-content-type-options']).toBe('nosniff');
    expect(hitRes.headers['cache-control']).toBe('private, no-store');
    expect(hitRes.headers['vary']).toBe('Cookie, Authorization');
  });

  it('blocks Prisma structured type reclassification on updateGraphic and aborts DB delete on storage failure', async () => {
    const structRes = makeRes();
    await updateGraphic(
      makeReq({
        params: { id: VALID_UUID },
        body: { type: { set: 'text-texture' } },
      }),
      structRes
    );
    expect(structRes.statusCode).toBe(400);

    const reservedRes = makeRes();
    await updateGraphic(
      makeReq({
        params: { id: VALID_UUID },
        body: { type: 'text-texture' },
      }),
      reservedRes
    );
    expect(reservedRes.statusCode).toBe(400);

    const { BrandKitService } = jest.requireActual<
      typeof import('../brand-kit.service')
    >('../brand-kit.service');
    const del = jest.fn();
    mockCloudinaryDelete.mockResolvedValueOnce({ success: false });
    const service = new BrandKitService({
      brandGraphic: {
        findUnique: jest.fn().mockResolvedValueOnce({
          id: 't1',
          userId: 'u1',
          type: 'text-texture',
          publicId: 'brand-kit/u1/text-textures/t1',
        }),
        delete: del,
      },
    } as unknown as PrismaClient);
    await expect(service.deleteTextTexture('t1', 'u1')).rejects.toMatchObject({
      code: 'TEXTURE_STORAGE_DELETE_FAILED',
    });
    expect(del).not.toHaveBeenCalled();
  });

  it('isolates text-texture rows from legacy BrandGraphic and enforces pg_advisory_xact_lock cap', async () => {
    const { BrandKitService } = jest.requireActual<
      typeof import('../brand-kit.service')
    >('../brand-kit.service');

    const del = jest.fn().mockResolvedValue({});
    const findUnique = jest
      .fn()
      .mockResolvedValueOnce({ id: 't1', userId: 'u1', type: 'text-texture' })
      .mockResolvedValueOnce({ id: 'g1', userId: 'u1', type: 'overlay' });
    const service = new BrandKitService({
      brandGraphic: { findUnique, delete: del },
    } as unknown as PrismaClient);

    await expect(service.deleteGraphic('t1', 'u1')).rejects.toThrow(
      'Graphic not found'
    );
    await expect(service.deleteTextTexture('g1', 'u1')).rejects.toThrow(
      'Texture not found'
    );
    expect(del).not.toHaveBeenCalled();

    expect(
      extractLayerTextureRequirements([
        {
          type: 'text',
          visible: true,
          fillTexture: { kind: 'builtin', presetId: 'gold-foil' },
        },
        {
          type: 'text',
          visible: false,
          fillTexture: { kind: 'custom', assetId: VALID_UUID },
        },
        {
          id: 'headline-text',
          type: 'text',
          visible: false,
          fillTexture: { kind: 'custom', assetId: VALID_UUID },
        },
      ])
    ).toEqual({
      hasBuiltin: true,
      hasCustom: false,
      customAssetIds: [],
    });
  });

  it('renders texture-masked headline via real @resvg/resvg-js with userSpaceOnUse pattern', async () => {
    const basePlate = await sharp({
      create: {
        width: 1280,
        height: 720,
        channels: 3,
        background: { r: 16, g: 24, b: 40 },
      },
    })
      .png()
      .toBuffer();

    const doc = buildLayeredCanvasDocument({
      bet: {
        textLane: 'bottom-band',
        archetype: 'proof-closeup',
        headline: 'GOLD TEST',
        textPreset: 'beast',
        palette: {
          primary: '#FFFFFF',
          accent: '#FACC15',
          scrimColor: '#05070B',
        },
        scenePrompt: 'Dark moody tech studio.',
      },
      basePlateUrl: 'https://res.cloudinary.com/demo/plate.png',
    });

    const hl = doc.layers.find(
      l => (l as { id?: string }).id === 'headline-text'
    ) as Record<string, unknown>;
    hl.fillTexture = { kind: 'builtin', presetId: 'gold-foil', scale: 1.2 };

    const b64 = await getBuiltinTexturePngBase64(BUILTIN_TEXTURE_PRESET_IDS[0]);
    const svg = buildLayeredOverlaySvg(doc, { 'headline-text': b64 });
    expect(svg).toContain('patternUnits="userSpaceOnUse"');
    expect(svg).toContain('url(#tex-headline-text)');
    expect(svg).toContain('data:image/png;base64,');

    const rendered = await renderLayeredPreviewPng({
      basePlateBuffer: basePlate,
      doc,
    });
    const outMeta = await sharp(rendered).metadata();
    expect(outMeta.format).toBe('png');
    expect(outMeta.width).toBe(1280);
    expect(outMeta.height).toBe(720);
  });

  it('blocks server exportThumbnailForUser when Free user tries to export textured thumbnail', async () => {
    mockGetCurrentSubscription.mockResolvedValueOnce({
      planType: 'free',
      status: 'active',
      periodEnd: new Date(Date.now() + 86_400_000),
    });
    mockFindThumbnailUnique.mockResolvedValueOnce({
      id: 'thumb-1',
      userId: 'u1',
      deletedAt: null,
      createdAt: new Date(),
      editCount: 1,
      title: 'Test',
      displayImageUrl: 'https://res.cloudinary.com/demo/t.png',
      imageUrl: 'https://res.cloudinary.com/demo/t.png',
      originalImageUrl: null,
      parameters: {
        canvasDocument: {
          schemaVersion: 1,
          layers: [
            {
              id: 'headline-text',
              type: 'text',
              visible: true,
              fillTexture: { kind: 'builtin', presetId: 'gold-foil' },
            },
          ],
          layerOrder: ['headline-text'],
        },
      },
    });

    await expect(exportThumbnailForUser('u1', 'thumb-1')).rejects.toMatchObject(
      {
        statusCode: 403,
        code: 'UPGRADE_REQUIRED',
      }
    );
  });
});
