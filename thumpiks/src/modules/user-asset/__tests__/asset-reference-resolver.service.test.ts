jest.unmock('sharp');

import sharp from 'sharp';
import { logger } from '../../../utils/logger';
import { SafeUrlError } from '../../../utils/safe-fetch.util';
import {
  AssetReferenceError,
  AssetReferenceResolver,
  MAX_COMBINED_FACE_REFS,
  assertAllowedCloudinaryUrl,
  buildCloudinaryPngNormalizeUrl,
  getAssetReferenceResolver,
  validateSavedAssetIds,
  type AssetReferencePrismaLike,
} from '../asset-reference-resolver.service';
import * as userAssetModule from '../index';

function createMockPrisma(): {
  prisma: AssetReferencePrismaLike;
  userAssetFindMany: jest.Mock;
  brandPhotoFindMany: jest.Mock;
} {
  const userAssetFindMany = jest.fn();
  const brandPhotoFindMany = jest.fn();

  const prisma: AssetReferencePrismaLike = {
    userAsset: {
      findMany: userAssetFindMany,
    },
    brandPhoto: {
      findMany: brandPhotoFindMany,
    },
  };

  return { prisma, userAssetFindMany, brandPhotoFindMany };
}

async function createJpegWithExif(
  rgb: { r: number; g: number; b: number },
  width = 64,
  height = 48
): Promise<Buffer> {
  return sharp({
    create: {
      width,
      height,
      channels: 3,
      background: rgb,
    },
  })
    .jpeg({ quality: 90 })
    .withExif({
      IFD0: {
        Make: 'SensitiveCamera',
        ImageDescription: 'GPS 37.7749 N, 122.4194 W',
      },
    })
    .toBuffer();
}

async function createPng(
  rgb: { r: number; g: number; b: number },
  width = 40,
  height = 40
): Promise<Buffer> {
  return sharp({
    create: {
      width,
      height,
      channels: 4,
      background: { ...rgb, alpha: 1 },
    },
  })
    .png()
    .toBuffer();
}

async function decodeDataUriMeta(dataUri: string) {
  const match =
    /^data:(image\/(?:jpeg|png|webp));base64,([A-Za-z0-9+/=]+)$/.exec(dataUri);
  if (!match?.[1] || !match[2]) {
    throw new Error(`Invalid raster data URI: ${dataUri.slice(0, 60)}`);
  }
  const buffer = Buffer.from(match[2], 'base64');
  const metadata = await sharp(buffer).metadata();
  return { mimeType: match[1], buffer, metadata };
}

describe('asset-reference-resolver.service', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    jest.spyOn(logger, 'warn').mockImplementation(() => undefined);
  });

  afterEach(() => {
    jest.restoreAllMocks();
  });

  describe('validateSavedAssetIds', () => {
    it('exports MAX_COMBINED_FACE_REFS as 3', () => {
      expect(MAX_COMBINED_FACE_REFS).toBe(3);
    });

    it('trims, deduplicates preserving order, and allows up to 3 combined face refs', () => {
      const result = validateSavedAssetIds({
        inlineFaceCount: 1,
        faceAssetIds: ['  face-1 ', 'face-1', '   ', 'face-2'],
        brandPhotoIds: [' brand-1 ', 'brand-1'],
        logoAssetId: '  logo-1  ',
        screenshotAssetId: '  shot-1  ',
      });

      // 1 inline + 2 unique faceAssetIds + 1 unique brandPhotoId = 4 -> rejected
      expect(result.ok).toBe(false);
      if (!result.ok) {
        expect(result.code).toBe('INVALID_ASSETS');
        expect(result.error).toMatch(/3/);
      }

      const exactCap = validateSavedAssetIds({
        inlineFaceCount: 1,
        faceAssetIds: [' face-2 ', 'face-2'],
        brandPhotoIds: [' brand-1 ', 'brand-1'],
        logoAssetId: '  logo-1  ',
        screenshotAssetId: '  shot-1  ',
      });

      expect(exactCap).toEqual({
        ok: true,
        faceAssetIds: ['face-2'],
        brandPhotoIds: ['brand-1'],
        logoAssetId: 'logo-1',
        screenshotAssetId: 'shot-1',
      });
    });

    it('preserves insertion order on deduplication and omits undefined or blank optional IDs', () => {
      const result = validateSavedAssetIds({
        inlineFaceCount: 0,
        faceAssetIds: [' f-b ', 'f-a', 'f-b'],
        brandPhotoIds: [' b-1 '],
        logoAssetId: '   ',
        screenshotAssetId: undefined,
      });

      expect(result.ok).toBe(true);
      if (result.ok) {
        expect(result.faceAssetIds).toEqual(['f-b', 'f-a']);
        expect(result.brandPhotoIds).toEqual(['b-1']);
        expect('logoAssetId' in result).toBe(false);
        expect('screenshotAssetId' in result).toBe(false);
      }
    });

    it('rejects when inlineFaceCount alone exceeds MAX_COMBINED_FACE_REFS', () => {
      const result = validateSavedAssetIds({
        inlineFaceCount: 4,
      });

      expect(result.ok).toBe(false);
      if (!result.ok) {
        expect(result.code).toBe('INVALID_ASSETS');
      }
    });
  });

  describe('assertAllowedCloudinaryUrl', () => {
    it('accepts valid https Cloudinary URLs matching expected cloud name', () => {
      const url = 'https://res.cloudinary.com/demo/image/upload/v1/face.jpg';
      expect(assertAllowedCloudinaryUrl(url, 'demo')).toBe(url);
      expect(assertAllowedCloudinaryUrl(url, null)).toBe(url);
    });

    it.each([
      ['http scheme', 'http://res.cloudinary.com/demo/image/upload/face.jpg'],
      ['AWS metadata IP', 'http://169.254.169.254/latest/meta-data/'],
      ['https metadata IP', 'https://169.254.169.254/demo/image/upload/a.jpg'],
      ['arbitrary host', 'https://evil.example.com/demo/image/upload/a.jpg'],
      [
        'wrong cloud name',
        'https://res.cloudinary.com/other-cloud/image/upload/face.jpg',
      ],
      [
        'Cloudinary image/fetch proxy path (SSRF via Cloudinary)',
        'https://res.cloudinary.com/demo/image/fetch/https://169.254.169.254/latest/meta-data/',
      ],
      [
        'Cloudinary video/upload non-image path',
        'https://res.cloudinary.com/demo/video/upload/v1/clip.mp4',
      ],
      [
        'embedded credentials user:pass',
        'https://user:pass@res.cloudinary.com/demo/image/upload/face.jpg',
      ],
      [
        'embedded username only',
        'https://user@res.cloudinary.com/demo/image/upload/face.jpg',
      ],
      [
        'non-standard port',
        'https://res.cloudinary.com:8443/demo/image/upload/face.jpg',
      ],
      [
        'dot-dot path traversal',
        'https://res.cloudinary.com/demo/image/../other/face.jpg',
      ],
      [
        'percent-encoded dot-dot traversal (lowercase)',
        'https://res.cloudinary.com/demo/%2e%2e/other/face.jpg',
      ],
      [
        'percent-encoded dot-dot traversal (uppercase)',
        'https://res.cloudinary.com/demo/%2E%2E/other/face.jpg',
      ],
      [
        'double-encoded traversal',
        'https://res.cloudinary.com/demo/%252e%252e/other/face.jpg',
      ],
      [
        'backslash traversal',
        'https://res.cloudinary.com/demo/..%5cother/face.jpg',
      ],
      ['empty URL', '   '],
      ['malformed URL', 'not-a-valid-url'],
    ])('rejects %s with 400 INVALID_ASSETS', (_label, badUrl) => {
      let caught: unknown;
      try {
        assertAllowedCloudinaryUrl(badUrl, 'demo');
      } catch (err) {
        caught = err;
      }

      expect(caught).toBeInstanceOf(AssetReferenceError);
      const refErr = caught as AssetReferenceError;
      expect(refErr.statusCode).toBe(400);
      expect(refErr.code).toBe('INVALID_ASSETS');
    });

    it('still rejects path traversal and /image/fetch/ proxy paths when expectedCloudName is null', () => {
      expect(() =>
        assertAllowedCloudinaryUrl(
          'https://res.cloudinary.com/demo/%2e%2e/other/face.jpg',
          null
        )
      ).toThrow(AssetReferenceError);
      expect(() =>
        assertAllowedCloudinaryUrl(
          'https://res.cloudinary.com/demo/image/fetch/https://169.254.169.254/latest/meta-data/',
          null
        )
      ).toThrow(AssetReferenceError);
    });

    it.each([
      [
        'backslash-before-slash traversal',
        'https://res.cloudinary.com\\demo\\..\\other/face.jpg',
      ],
      [
        'nested backslash-before-slash traversal',
        'https://res.cloudinary.com\\demo\\a\\..\\b/face.jpg',
      ],
      [
        'WHATWG tab-smuggled dot-dot traversal',
        'https://res.cloudinary.com/demo/.\t./other/face.jpg',
      ],
      [
        'WHATWG LF-smuggled dot-dot traversal',
        'https://res.cloudinary.com/demo/.\n./other/face.jpg',
      ],
      [
        'WHATWG CR-smuggled dot-dot traversal',
        'https://res.cloudinary.com/demo/.\r./other/face.jpg',
      ],
      [
        'percent-encoded backslash anywhere in URL',
        'https://res.cloudinary.com/demo/image%5cupload/face.jpg',
      ],
      [
        'NUL/DEL control character in URL',
        'https://res.cloudinary.com/demo/image/upload/face\u0000.jpg',
      ],
    ])(
      'rejects %s for both explicit cloud name and null cloud name',
      (_label, badUrl) => {
        for (const cloudName of ['demo', null] as const) {
          let caught: unknown;
          try {
            assertAllowedCloudinaryUrl(badUrl, cloudName);
          } catch (err) {
            caught = err;
          }

          expect(caught).toBeInstanceOf(AssetReferenceError);
          const refErr = caught as AssetReferenceError;
          expect(refErr.statusCode).toBe(400);
          expect(refErr.code).toBe('INVALID_ASSETS');
        }
      }
    );
  });

  describe('AssetReferenceResolver.resolveSavedAssets', () => {
    it('rejects foreign or missing UserAsset ID with 404 ASSET_NOT_FOUND and zero fetch calls', async () => {
      const { prisma, userAssetFindMany, brandPhotoFindMany } =
        createMockPrisma();
      const fetchBuffer = jest.fn();

      userAssetFindMany.mockResolvedValue([
        {
          id: 'asset-owned',
          url: 'https://res.cloudinary.com/demo/image/upload/v1/owned.jpg',
        },
      ]);

      const resolver = new AssetReferenceResolver({
        prisma,
        fetchBuffer,
        cloudinaryCloudName: 'demo',
      });

      let caught: unknown;
      try {
        await resolver.resolveSavedAssets('user-1', {
          faceAssetIds: ['asset-owned', 'asset-foreign'],
        });
      } catch (err) {
        caught = err;
      }

      expect(caught).toBeInstanceOf(AssetReferenceError);
      const refErr = caught as AssetReferenceError;
      expect(refErr.statusCode).toBe(404);
      expect(refErr.code).toBe('ASSET_NOT_FOUND');
      expect(refErr.message).toBe(
        'One or more requested saved assets were not found'
      );
      expect(userAssetFindMany).toHaveBeenCalledWith({
        where: {
          id: { in: ['asset-owned', 'asset-foreign'] },
          userId: 'user-1',
        },
        select: { id: true, url: true },
      });
      expect(brandPhotoFindMany).not.toHaveBeenCalled();
      expect(fetchBuffer).not.toHaveBeenCalled();
    });

    it('rejects foreign or missing BrandPhoto ID with 404 ASSET_NOT_FOUND and zero fetch calls', async () => {
      const { prisma, userAssetFindMany, brandPhotoFindMany } =
        createMockPrisma();
      const fetchBuffer = jest.fn();

      brandPhotoFindMany.mockResolvedValue([]);

      const resolver = new AssetReferenceResolver({
        prisma,
        fetchBuffer,
        cloudinaryCloudName: 'demo',
      });

      let caught: unknown;
      try {
        await resolver.resolveSavedAssets('user-1', {
          brandPhotoIds: ['brand-foreign'],
        });
      } catch (err) {
        caught = err;
      }

      expect(caught).toBeInstanceOf(AssetReferenceError);
      const refErr = caught as AssetReferenceError;
      expect(refErr.statusCode).toBe(404);
      expect(refErr.code).toBe('ASSET_NOT_FOUND');
      expect(refErr.message).toBe(
        'One or more requested brand photos were not found'
      );
      expect(brandPhotoFindMany).toHaveBeenCalledWith({
        where: {
          id: { in: ['brand-foreign'] },
          userId: 'user-1',
        },
        select: { id: true, url: true },
      });
      expect(userAssetFindMany).not.toHaveBeenCalled();
      expect(fetchBuffer).not.toHaveBeenCalled();
    });

    it('blocks SSRF stored URL with 400 INVALID_ASSETS and zero fetch calls', async () => {
      const { prisma, userAssetFindMany } = createMockPrisma();
      const fetchBuffer = jest.fn();

      userAssetFindMany.mockResolvedValue([
        {
          id: 'asset-valid',
          url: 'https://res.cloudinary.com/demo/image/upload/v1/good.jpg',
        },
        {
          id: 'asset-ssrf',
          url: 'http://169.254.169.254/latest/meta-data/iam/security-credentials/',
        },
      ]);

      const resolver = new AssetReferenceResolver({
        prisma,
        fetchBuffer,
        cloudinaryCloudName: 'demo',
      });

      let caught: unknown;
      try {
        await resolver.resolveSavedAssets('user-1', {
          faceAssetIds: ['asset-valid', 'asset-ssrf'],
        });
      } catch (err) {
        caught = err;
      }

      expect(caught).toBeInstanceOf(AssetReferenceError);
      const refErr = caught as AssetReferenceError;
      expect(refErr.statusCode).toBe(400);
      expect(refErr.code).toBe('INVALID_ASSETS');
      expect(fetchBuffer).not.toHaveBeenCalled();
    });

    it('wraps corrupt JPEG buffer into 400 AssetReferenceError without leaking raw libvips details', async () => {
      const { prisma, userAssetFindMany } = createMockPrisma();
      const corruptJpeg = Buffer.from([
        0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0xde, 0xad, 0xbe, 0xef, 0x00, 0x00,
      ]);
      const fetchBuffer = jest.fn().mockResolvedValue(corruptJpeg);

      userAssetFindMany.mockResolvedValue([
        {
          id: 'asset-corrupt',
          url: 'https://res.cloudinary.com/demo/image/upload/v1/corrupt.jpg',
        },
      ]);

      const resolver = new AssetReferenceResolver({
        prisma,
        fetchBuffer,
        cloudinaryCloudName: 'demo',
      });

      let caught: unknown;
      try {
        await resolver.resolveSavedAssets('user-1', {
          faceAssetIds: ['asset-corrupt'],
        });
      } catch (err) {
        caught = err;
      }

      expect(caught).toBeInstanceOf(AssetReferenceError);
      const refErr = caught as AssetReferenceError;
      expect(refErr.statusCode).toBe(400);
      expect(refErr.code).toBe('INVALID_ASSETS');
      expect(refErr.message).not.toMatch(
        /vips|jpeg|premature|corrupt header|lib/i
      );
      expect(logger.warn).toHaveBeenCalled();
    });

    it('wraps HEIC fetched buffer into 400 AssetReferenceError', async () => {
      const { prisma, userAssetFindMany } = createMockPrisma();
      const heicBuffer = Buffer.concat([
        Buffer.from([0x00, 0x00, 0x00, 0x18]),
        Buffer.from('ftypheic', 'ascii'),
        Buffer.from([0x00, 0x00, 0x00, 0x00]),
      ]);
      const fetchBuffer = jest.fn().mockResolvedValue(heicBuffer);

      userAssetFindMany.mockResolvedValue([
        {
          id: 'asset-heic',
          url: 'https://res.cloudinary.com/demo/image/upload/v1/photo.heic',
        },
      ]);

      const resolver = new AssetReferenceResolver({
        prisma,
        fetchBuffer,
        cloudinaryCloudName: 'demo',
      });

      let caught: unknown;
      try {
        await resolver.resolveSavedAssets('user-1', {
          faceAssetIds: ['asset-heic'],
        });
      } catch (err) {
        caught = err;
      }

      expect(caught).toBeInstanceOf(AssetReferenceError);
      const refErr = caught as AssetReferenceError;
      expect(refErr.statusCode).toBe(400);
      expect(refErr.code).toBe('INVALID_ASSETS');
      expect(logger.warn).toHaveBeenCalled();
    });

    it('wraps fetch network errors into 502 UPSTREAM_STORAGE_ERROR without leaking raw socket details', async () => {
      const { prisma, userAssetFindMany } = createMockPrisma();
      const fetchBuffer = jest
        .fn()
        .mockRejectedValue(
          new Error('ECONNRESET 10.0.0.5:443 internal socket')
        );

      userAssetFindMany.mockResolvedValue([
        {
          id: 'asset-net',
          url: 'https://res.cloudinary.com/demo/image/upload/v1/net.jpg',
        },
      ]);

      const resolver = new AssetReferenceResolver({
        prisma,
        fetchBuffer,
        cloudinaryCloudName: 'demo',
      });

      let caught: unknown;
      try {
        await resolver.resolveSavedAssets('user-1', {
          faceAssetIds: ['asset-net'],
        });
      } catch (err) {
        caught = err;
      }

      expect(caught).toBeInstanceOf(AssetReferenceError);
      const refErr = caught as AssetReferenceError;
      expect(refErr.statusCode).toBe(502);
      expect(refErr.code).toBe('UPSTREAM_STORAGE_ERROR');
      expect(refErr.message).not.toMatch(/ECONNRESET|10\.0\.0\.5|socket/i);
      expect(logger.warn).toHaveBeenCalled();
    });

    it.each<[string, Error, number, string]>([
      [
        'AbortError timeout',
        Object.assign(new Error('The operation was aborted'), {
          name: 'AbortError',
        }),
        504,
        'UPSTREAM_TIMEOUT',
      ],
      [
        'TimeoutError timeout',
        Object.assign(new Error('The operation timed out'), {
          name: 'TimeoutError',
        }),
        504,
        'UPSTREAM_TIMEOUT',
      ],
      [
        'ETIMEDOUT socket error',
        Object.assign(new Error('connect ETIMEDOUT 1.2.3.4:443'), {
          code: 'ETIMEDOUT',
        }),
        504,
        'UPSTREAM_TIMEOUT',
      ],
      [
        'ECONNABORTED socket error',
        Object.assign(new Error('socket aborted'), { code: 'ECONNABORTED' }),
        504,
        'UPSTREAM_TIMEOUT',
      ],
      [
        'safeFetch timeout message',
        new Error('Request timed out after 10000ms'),
        504,
        'UPSTREAM_TIMEOUT',
      ],
      [
        'upstream HTTP 429 rate limit',
        new Error('Failed to fetch URL (429)'),
        503,
        'UPSTREAM_RATE_LIMITED',
      ],
      [
        'upstream HTTP 404 missing in storage',
        new Error('Failed to fetch URL (404)'),
        404,
        'ASSET_NOT_FOUND',
      ],
      [
        'upstream HTTP 503 storage error',
        new Error('Failed to fetch URL (503)'),
        502,
        'UPSTREAM_STORAGE_ERROR',
      ],
      [
        'upstream HTTP 500 storage error',
        new Error('Failed to fetch URL (500)'),
        502,
        'UPSTREAM_STORAGE_ERROR',
      ],
      [
        'ECONNREFUSED network error',
        Object.assign(new Error('connect ECONNREFUSED 127.0.0.1:443'), {
          code: 'ECONNREFUSED',
        }),
        502,
        'UPSTREAM_STORAGE_ERROR',
      ],
      [
        'ENOTFOUND DNS error',
        Object.assign(new Error('getaddrinfo ENOTFOUND res.cloudinary.com'), {
          code: 'ENOTFOUND',
        }),
        502,
        'UPSTREAM_STORAGE_ERROR',
      ],
      [
        'TypeError fetch failed',
        new TypeError('fetch failed'),
        502,
        'UPSTREAM_STORAGE_ERROR',
      ],
      [
        'oversize SafeUrlError (>10 MiB)',
        new SafeUrlError(
          'Response exceeds maximum allowed size (10485760 bytes)'
        ),
        400,
        'INVALID_ASSETS',
      ],
    ])(
      'maps %s to expected RFC 9110 status without leaking internals',
      async (_label, fetchError, expectedStatus, expectedCode) => {
        const { prisma, userAssetFindMany } = createMockPrisma();
        const fetchBuffer = jest.fn().mockRejectedValue(fetchError);

        userAssetFindMany.mockResolvedValue([
          {
            id: 'asset-err',
            url: 'https://res.cloudinary.com/demo/image/upload/v1/item.jpg',
          },
        ]);

        const resolver = new AssetReferenceResolver({
          prisma,
          fetchBuffer,
          cloudinaryCloudName: 'demo',
        });

        let caught: unknown;
        try {
          await resolver.resolveSavedAssets('user-1', {
            faceAssetIds: ['asset-err'],
          });
        } catch (err) {
          caught = err;
        }

        expect(caught).toBeInstanceOf(AssetReferenceError);
        const refErr = caught as AssetReferenceError;
        expect(refErr.statusCode).toBe(expectedStatus);
        expect(refErr.code).toBe(expectedCode);
        expect(refErr.message).not.toMatch(/127\.0\.0\.1|1\.2\.3\.4|ENOTFOUND/);
      }
    );

    it.each(['gif', 'avif', 'ico'])(
      'normalizes legacy unsigned Cloudinary .%s asset via pg_1,f_png/ and sanitizes the resulting PNG',
      async ext => {
        const { prisma, userAssetFindMany } = createMockPrisma();
        const normalizedPng = await createPng(
          { r: 45, g: 140, b: 220 },
          48,
          48
        );
        const originalUrl = `https://res.cloudinary.com/demo/image/upload/v1/legacy.${ext}`;
        const expectedNormalizedUrl = `https://res.cloudinary.com/demo/image/upload/pg_1,f_png/v1/legacy.${ext}`;

        userAssetFindMany.mockResolvedValue([
          { id: `asset-${ext}`, url: originalUrl },
        ]);
        const fetchBuffer = jest.fn(async (url: string) => {
          if (url === expectedNormalizedUrl) {
            return normalizedPng;
          }
          throw new Error(`Unexpected un-normalized fetch: ${url}`);
        });

        const resolver = new AssetReferenceResolver({
          prisma,
          fetchBuffer,
          cloudinaryCloudName: 'demo',
        });

        const resolved = await resolver.resolveSavedAssets('user-1', {
          faceAssetIds: [`asset-${ext}`],
        });

        expect(fetchBuffer).toHaveBeenCalledTimes(1);
        expect(fetchBuffer).toHaveBeenCalledWith(expectedNormalizedUrl);
        expect(resolved.faceDataUris).toHaveLength(1);
        const decoded = await decodeDataUriMeta(resolved.faceDataUris[0]!);
        expect(decoded.mimeType).toBe('image/png');
        expect(decoded.metadata.width).toBe(48);
        expect(decoded.metadata.height).toBe(48);
      }
    );

    it('retries once via pg_1,f_png/ when an unsigned Cloudinary URL without legacy extension serves GIF bytes', async () => {
      const { prisma, userAssetFindMany } = createMockPrisma();
      const gifBytes = Buffer.from(
        'GIF89a\x01\x00\x01\x00\x80\x00\x00\x00\x00\x00\xff\xff\xff!\xf9\x04\x01\x00\x00\x00\x00,\x00\x00\x00\x00\x01\x00\x01\x00\x00\x02\x02D\x01\x00;',
        'binary'
      );
      const normalizedPng = await createPng({ r: 10, g: 200, b: 100 }, 40, 40);
      const originalUrl =
        'https://res.cloudinary.com/demo/image/upload/v1/legacy-no-ext';
      const normalizedUrl =
        'https://res.cloudinary.com/demo/image/upload/pg_1,f_png/v1/legacy-no-ext';

      userAssetFindMany.mockResolvedValue([
        { id: 'asset-legacy', url: originalUrl },
      ]);
      const fetchBuffer = jest.fn(async (url: string) => {
        if (url === originalUrl) return gifBytes;
        if (url === normalizedUrl) return normalizedPng;
        throw new Error(`Unexpected URL: ${url}`);
      });

      const resolver = new AssetReferenceResolver({
        prisma,
        fetchBuffer,
        cloudinaryCloudName: 'demo',
      });

      const resolved = await resolver.resolveSavedAssets('user-1', {
        faceAssetIds: ['asset-legacy'],
      });

      expect(fetchBuffer).toHaveBeenCalledTimes(2);
      expect(fetchBuffer).toHaveBeenNthCalledWith(1, originalUrl);
      expect(fetchBuffer).toHaveBeenNthCalledWith(2, normalizedUrl);
      const decoded = await decodeDataUriMeta(resolved.faceDataUris[0]!);
      expect(decoded.mimeType).toBe('image/png');
    });

    it('never splices pg_1,f_png/ into a signed Cloudinary URL (s--...--/) and fails with 400 INVALID_ASSETS on unsupported bytes', async () => {
      const { prisma, userAssetFindMany } = createMockPrisma();
      const gifBytes = Buffer.from(
        'GIF89a\x01\x00\x01\x00\x80\x00\x00\x00\x00\x00\xff\xff\xff!\xf9\x04\x01\x00\x00\x00\x00,\x00\x00\x00\x00\x01\x00\x01\x00\x00\x02\x02D\x01\x00;',
        'binary'
      );
      const signedUrl =
        'https://res.cloudinary.com/demo/image/upload/s--AbC123_-/v1/anim.gif'.replace(
          '_-/',
          '_--/'
        );

      userAssetFindMany.mockResolvedValue([
        { id: 'asset-signed', url: signedUrl },
      ]);
      const fetchBuffer = jest.fn().mockResolvedValue(gifBytes);

      const resolver = new AssetReferenceResolver({
        prisma,
        fetchBuffer,
        cloudinaryCloudName: 'demo',
      });

      let caught: unknown;
      try {
        await resolver.resolveSavedAssets('user-1', {
          faceAssetIds: ['asset-signed'],
        });
      } catch (err) {
        caught = err;
      }

      expect(fetchBuffer).toHaveBeenCalledTimes(1);
      expect(fetchBuffer).toHaveBeenCalledWith(signedUrl);
      expect(caught).toBeInstanceOf(AssetReferenceError);
      expect((caught as AssetReferenceError).statusCode).toBe(400);
      expect((caught as AssetReferenceError).code).toBe('INVALID_ASSETS');
    });

    it('resolves owned faceAssetIds, brandPhotoIds, logoAssetId, and screenshotAssetId sequentially into EXIF-stripped data URIs in exact order', async () => {
      const { prisma, userAssetFindMany, brandPhotoFindMany } =
        createMockPrisma();

      const face1Buf = await createJpegWithExif(
        { r: 200, g: 20, b: 20 },
        60,
        40
      );
      const face2Buf = await createJpegWithExif(
        { r: 20, g: 200, b: 20 },
        70,
        50
      );
      const brand1Buf = await createJpegWithExif(
        { r: 20, g: 20, b: 200 },
        80,
        60
      );
      const logoBuf = await createPng({ r: 255, g: 255, b: 0 }, 32, 32);
      const shotBuf = await createPng({ r: 0, g: 255, b: 255 }, 96, 54);

      // Verify fixture actually contains EXIF before sanitization
      expect((await sharp(face1Buf).metadata()).exif).toBeDefined();

      const urlMap: Record<string, Buffer> = {
        'https://res.cloudinary.com/demo/image/upload/v1/face-1.jpg': face1Buf,
        'https://res.cloudinary.com/demo/image/upload/v1/face-2.jpg': face2Buf,
        'https://res.cloudinary.com/demo/image/upload/v1/brand-1.jpg':
          brand1Buf,
        'https://res.cloudinary.com/demo/image/upload/v1/logo-1.png': logoBuf,
        'https://res.cloudinary.com/demo/image/upload/v1/shot-1.png': shotBuf,
      };

      // Return DB rows in scrambled order to verify output preserves requested order
      userAssetFindMany.mockResolvedValue([
        {
          id: 'shot-1',
          url: 'https://res.cloudinary.com/demo/image/upload/v1/shot-1.png',
        },
        {
          id: 'face-2',
          url: 'https://res.cloudinary.com/demo/image/upload/v1/face-2.jpg',
        },
        {
          id: 'logo-1',
          url: 'https://res.cloudinary.com/demo/image/upload/v1/logo-1.png',
        },
        {
          id: 'face-1',
          url: 'https://res.cloudinary.com/demo/image/upload/v1/face-1.jpg',
        },
      ]);
      brandPhotoFindMany.mockResolvedValue([
        {
          id: 'brand-1',
          url: 'https://res.cloudinary.com/demo/image/upload/v1/brand-1.jpg',
        },
      ]);

      let inFlight = 0;
      let maxInFlight = 0;
      const fetchOrder: string[] = [];

      const fetchBuffer = jest.fn(async (url: string) => {
        inFlight += 1;
        maxInFlight = Math.max(maxInFlight, inFlight);
        fetchOrder.push(url);
        await new Promise(resolve => setTimeout(resolve, 10));
        inFlight -= 1;
        const buf = urlMap[url];
        if (!buf) throw new Error(`Unexpected URL: ${url}`);
        return buf;
      });

      const resolver = new AssetReferenceResolver({
        prisma,
        fetchBuffer,
        cloudinaryCloudName: 'demo',
      });

      const resolved = await resolver.resolveSavedAssets('user-1', {
        faceAssetIds: ['face-1', 'face-2', 'face-1'],
        brandPhotoIds: ['brand-1'],
        logoAssetId: 'logo-1',
        screenshotAssetId: 'shot-1',
      });

      expect(maxInFlight).toBe(1);
      expect(fetchOrder).toEqual([
        'https://res.cloudinary.com/demo/image/upload/v1/face-1.jpg',
        'https://res.cloudinary.com/demo/image/upload/v1/face-2.jpg',
        'https://res.cloudinary.com/demo/image/upload/v1/brand-1.jpg',
        'https://res.cloudinary.com/demo/image/upload/v1/logo-1.png',
        'https://res.cloudinary.com/demo/image/upload/v1/shot-1.png',
      ]);

      expect(resolved.faceDataUris).toHaveLength(3);
      expect(resolved.logoDataUri).toBeDefined();
      expect(resolved.screenshotDataUri).toBeDefined();

      const f1 = await decodeDataUriMeta(resolved.faceDataUris[0]!);
      const f2 = await decodeDataUriMeta(resolved.faceDataUris[1]!);
      const b1 = await decodeDataUriMeta(resolved.faceDataUris[2]!);
      const lg = await decodeDataUriMeta(resolved.logoDataUri!);
      const sh = await decodeDataUriMeta(resolved.screenshotDataUri!);

      expect(f1.mimeType).toBe('image/jpeg');
      expect(f1.metadata.width).toBe(60);
      expect(f1.metadata.height).toBe(40);
      expect(f1.metadata.exif).toBeUndefined();

      expect(f2.mimeType).toBe('image/jpeg');
      expect(f2.metadata.width).toBe(70);
      expect(f2.metadata.height).toBe(50);
      expect(f2.metadata.exif).toBeUndefined();

      expect(b1.mimeType).toBe('image/jpeg');
      expect(b1.metadata.width).toBe(80);
      expect(b1.metadata.height).toBe(60);
      expect(b1.metadata.exif).toBeUndefined();

      expect(lg.mimeType).toBe('image/png');
      expect(lg.metadata.width).toBe(32);
      expect(lg.metadata.height).toBe(32);

      expect(sh.mimeType).toBe('image/png');
      expect(sh.metadata.width).toBe(96);
      expect(sh.metadata.height).toBe(54);

      expect(resolved.logo).toEqual({
        buffer: expect.any(Buffer),
        dataUri: resolved.logoDataUri,
        mimeType: 'image/png',
        width: 32,
        height: 32,
      });
      expect(resolved.screenshot).toEqual({
        buffer: expect.any(Buffer),
        dataUri: resolved.screenshotDataUri,
        mimeType: 'image/png',
        width: 96,
        height: 54,
      });
    });

    it('rejects saved logo or screenshot smaller than 16x16 with 400 INVALID_ASSET_IMAGE', async () => {
      const { prisma, userAssetFindMany } = createMockPrisma();
      const tinyPng = await createPng({ r: 255, g: 0, b: 0 }, 12, 12);
      const fetchBuffer = jest.fn().mockResolvedValue(tinyPng);

      const resolver = new AssetReferenceResolver({
        prisma,
        fetchBuffer,
        cloudinaryCloudName: 'demo',
      });

      userAssetFindMany.mockResolvedValueOnce([
        {
          id: 'tiny-logo',
          url: 'https://res.cloudinary.com/demo/image/upload/v1/tiny-logo.png',
        },
      ]);

      let logoErr: unknown;
      try {
        await resolver.resolveSavedAssets('user-1', {
          logoAssetId: 'tiny-logo',
        });
      } catch (err) {
        logoErr = err;
      }
      expect(logoErr).toBeInstanceOf(AssetReferenceError);
      expect((logoErr as AssetReferenceError).statusCode).toBe(400);
      expect((logoErr as AssetReferenceError).code).toBe('INVALID_ASSET_IMAGE');

      userAssetFindMany.mockResolvedValueOnce([
        {
          id: 'tiny-shot',
          url: 'https://res.cloudinary.com/demo/image/upload/v1/tiny-shot.png',
        },
      ]);

      let shotErr: unknown;
      try {
        await resolver.resolveSavedAssets('user-1', {
          screenshotAssetId: 'tiny-shot',
        });
      } catch (err) {
        shotErr = err;
      }
      expect(shotErr).toBeInstanceOf(AssetReferenceError);
      expect((shotErr as AssetReferenceError).statusCode).toBe(400);
      expect((shotErr as AssetReferenceError).code).toBe('INVALID_ASSET_IMAGE');
    });

    it('skips DB queries when no saved asset IDs are provided', async () => {
      const { prisma, userAssetFindMany, brandPhotoFindMany } =
        createMockPrisma();
      const fetchBuffer = jest.fn();

      const resolver = new AssetReferenceResolver({
        prisma,
        fetchBuffer,
        cloudinaryCloudName: 'demo',
      });

      const resolved = await resolver.resolveSavedAssets('user-1', {
        faceAssetIds: [],
        brandPhotoIds: [],
      });

      expect(resolved).toEqual({ faceDataUris: [] });
      expect('logoDataUri' in resolved).toBe(false);
      expect('screenshotDataUri' in resolved).toBe(false);
      expect(userAssetFindMany).not.toHaveBeenCalled();
      expect(brandPhotoFindMany).not.toHaveBeenCalled();
      expect(fetchBuffer).not.toHaveBeenCalled();
    });

    it('rejects >3 combined saved face IDs with 400 INVALID_ASSETS and zero DB or fetch calls', async () => {
      const { prisma, userAssetFindMany, brandPhotoFindMany } =
        createMockPrisma();
      const fetchBuffer = jest.fn();

      const resolver = new AssetReferenceResolver({
        prisma,
        fetchBuffer,
        cloudinaryCloudName: 'demo',
      });

      let caught: unknown;
      try {
        await resolver.resolveSavedAssets('user-1', {
          faceAssetIds: ['face-1', 'face-2'],
          brandPhotoIds: ['brand-1', 'brand-2'],
        });
      } catch (err) {
        caught = err;
      }

      expect(caught).toBeInstanceOf(AssetReferenceError);
      const refErr = caught as AssetReferenceError;
      expect(refErr.statusCode).toBe(400);
      expect(refErr.code).toBe('INVALID_ASSETS');
      expect(userAssetFindMany).not.toHaveBeenCalled();
      expect(brandPhotoFindMany).not.toHaveBeenCalled();
      expect(fetchBuffer).not.toHaveBeenCalled();
    });

    it('reuses cached sanitized data URI when the same asset ID is referenced as both face and logo', async () => {
      const { prisma, userAssetFindMany, brandPhotoFindMany } =
        createMockPrisma();
      const sharedPng = await createPng({ r: 120, g: 60, b: 200 }, 48, 48);
      const sharedUrl =
        'https://res.cloudinary.com/demo/image/upload/v1/shared.png';

      userAssetFindMany.mockResolvedValue([{ id: 'asset-1', url: sharedUrl }]);
      const fetchBuffer = jest.fn().mockResolvedValue(sharedPng);

      const resolver = new AssetReferenceResolver({
        prisma,
        fetchBuffer,
        cloudinaryCloudName: 'demo',
      });

      const resolved = await resolver.resolveSavedAssets('user-1', {
        faceAssetIds: ['asset-1'],
        logoAssetId: 'asset-1',
      });

      expect(userAssetFindMany).toHaveBeenCalledWith({
        where: { id: { in: ['asset-1'] }, userId: 'user-1' },
        select: { id: true, url: true },
      });
      expect(brandPhotoFindMany).not.toHaveBeenCalled();
      expect(fetchBuffer).toHaveBeenCalledTimes(1);
      expect(resolved.faceDataUris).toHaveLength(1);
      expect(resolved.logoDataUri).toBe(resolved.faceDataUris[0]);
    });

    it('prefers CLOUDINARY_URL cloud name over CLOUDINARY_CLOUD_NAME when cloudinaryCloudName dep is omitted', async () => {
      const prevUrl = process.env.CLOUDINARY_URL;
      const prevName = process.env.CLOUDINARY_CLOUD_NAME;
      process.env.CLOUDINARY_URL = 'cloudinary://key:secret@url-cloud';
      process.env.CLOUDINARY_CLOUD_NAME = 'fallback-cloud';

      try {
        const { prisma, userAssetFindMany } = createMockPrisma();
        const pngBuf = await createPng({ r: 10, g: 20, b: 30 }, 32, 32);
        const fetchBuffer = jest.fn().mockResolvedValue(pngBuf);

        const resolver = new AssetReferenceResolver({ prisma, fetchBuffer });

        userAssetFindMany.mockResolvedValueOnce([
          {
            id: 'asset-url-cloud',
            url: 'https://res.cloudinary.com/url-cloud/image/upload/v1/a.png',
          },
        ]);
        const okRes = await resolver.resolveSavedAssets('user-1', {
          faceAssetIds: ['asset-url-cloud'],
        });
        expect(okRes.faceDataUris).toHaveLength(1);

        userAssetFindMany.mockResolvedValueOnce([
          {
            id: 'asset-fallback-cloud',
            url: 'https://res.cloudinary.com/fallback-cloud/image/upload/v1/a.png',
          },
        ]);
        await expect(
          resolver.resolveSavedAssets('user-1', {
            faceAssetIds: ['asset-fallback-cloud'],
          })
        ).rejects.toThrow(AssetReferenceError);
      } finally {
        if (prevUrl === undefined) {
          delete process.env.CLOUDINARY_URL;
        } else {
          process.env.CLOUDINARY_URL = prevUrl;
        }
        if (prevName === undefined) {
          delete process.env.CLOUDINARY_CLOUD_NAME;
        } else {
          process.env.CLOUDINARY_CLOUD_NAME = prevName;
        }
      }
    });
  });

  describe('buildCloudinaryPngNormalizeUrl', () => {
    it('inserts pg_1,f_png/ after /image/upload/ for unsigned Cloudinary URLs', () => {
      expect(
        buildCloudinaryPngNormalizeUrl(
          'https://res.cloudinary.com/demo/image/upload/v1/anim.gif'
        )
      ).toBe(
        'https://res.cloudinary.com/demo/image/upload/pg_1,f_png/v1/anim.gif'
      );
      expect(
        buildCloudinaryPngNormalizeUrl(
          'https://res.cloudinary.com/demo/image/upload/c_fill,w_200/v1/a.avif'
        )
      ).toBe(
        'https://res.cloudinary.com/demo/image/upload/pg_1,f_png/c_fill,w_200/v1/a.avif'
      );
    });

    it('does not duplicate pg_1,f_png/ if already present', () => {
      const alreadyNormalized =
        'https://res.cloudinary.com/demo/image/upload/pg_1,f_png/v1/anim.gif';
      expect(buildCloudinaryPngNormalizeUrl(alreadyNormalized)).toBe(
        alreadyNormalized
      );
    });

    it('returns null for signed Cloudinary delivery URLs (s--...--/)', () => {
      expect(
        buildCloudinaryPngNormalizeUrl(
          'https://res.cloudinary.com/demo/image/upload/s--aB12_cD3--/v1/anim.gif'
        )
      ).toBeNull();
    });

    it('returns null for non-Cloudinary or non-/image/upload/ URLs', () => {
      expect(
        buildCloudinaryPngNormalizeUrl(
          'https://example.com/demo/image/upload/a.gif'
        )
      ).toBeNull();
      expect(
        buildCloudinaryPngNormalizeUrl(
          'https://res.cloudinary.com/demo/image/fetch/https://example.com/a.gif'
        )
      ).toBeNull();
      expect(buildCloudinaryPngNormalizeUrl('not-a-url')).toBeNull();
    });

    it.each([
      [
        'percent-encoded dot-dot traversal',
        'https://res.cloudinary.com/demo/image/upload/v1/%2e%2e/secret.gif',
      ],
      [
        'raw dot-dot traversal',
        'https://res.cloudinary.com/demo/image/upload/v1/../secret.gif',
      ],
      [
        'percent-encoded backslash (%5c)',
        'https://res.cloudinary.com/demo/image/upload/v1/a%5cb.gif',
      ],
      [
        'raw backslash',
        'https://res.cloudinary.com/demo/image/upload/v1/a\\b.gif',
      ],
      [
        'ASCII tab control character',
        'https://res.cloudinary.com/demo/image/upload/v1/.\t./secret.gif',
      ],
      [
        'ASCII NUL control character',
        'https://res.cloudinary.com/demo/image/upload/v1/bad\u0000.gif',
      ],
    ])('returns null independently for %s', (_label, dangerousUrl) => {
      expect(buildCloudinaryPngNormalizeUrl(dangerousUrl)).toBeNull();
    });
  });

  describe('module exports and factory', () => {
    it('returns a lazy singleton from getAssetReferenceResolver', () => {
      const first = getAssetReferenceResolver();
      const second = getAssetReferenceResolver();
      expect(first).toBeInstanceOf(AssetReferenceResolver);
      expect(second).toBe(first);
    });

    it('re-exports the narrow public API from modules/user-asset/index.ts', () => {
      expect(userAssetModule.AssetReferenceResolver).toBe(
        AssetReferenceResolver
      );
      expect(userAssetModule.AssetReferenceError).toBe(AssetReferenceError);
      expect(userAssetModule.getAssetReferenceResolver).toBe(
        getAssetReferenceResolver
      );
      expect(userAssetModule.validateSavedAssetIds).toBe(validateSavedAssetIds);
      expect(userAssetModule.assertAllowedCloudinaryUrl).toBe(
        assertAllowedCloudinaryUrl
      );
      expect(userAssetModule.buildCloudinaryPngNormalizeUrl).toBe(
        buildCloudinaryPngNormalizeUrl
      );
      expect(userAssetModule.MAX_COMBINED_FACE_REFS).toBe(
        MAX_COMBINED_FACE_REFS
      );
      expect(typeof userAssetModule.UserAssetService).toBe('function');
      expect(typeof userAssetModule.getUserAssetService).toBe('function');
      expect(typeof userAssetModule.buildFaceUploadWarnings).toBe('function');
      expect(typeof userAssetModule.UnsupportedImageFormatError).toBe(
        'function'
      );
    });
  });
});
