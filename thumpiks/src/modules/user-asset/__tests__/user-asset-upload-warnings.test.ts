jest.unmock('sharp');

import sharp from 'sharp';
import { v2 as cloudinary } from 'cloudinary';
import type { PrismaClient } from '@prisma/client';
import type { Response } from 'express';
import type { AuthRequest } from '../../../types/auth';
import { CloudinaryProvider } from '../../storage/cloudinary.provider';
import type {
  StorageDeleteOptions,
  StorageDeleteResult,
  StorageUploadOptions,
  StorageUploadResult,
} from '../../storage/storage.types';
import * as userAssetServiceModule from '../user-asset.service';
import {
  buildFaceUploadWarnings,
  UnsupportedImageFormatError,
  UserAssetService,
  type CloudinaryProviderLike,
} from '../user-asset.service';
import { uploadAsset as uploadAssetController } from '../user-asset.controller';
import * as safeFetchUtil from '../../../utils/safe-fetch.util';
import { validateBase64ImageUpload } from '../../../utils/image-validation.util';
import { logger } from '../../../utils/logger';

interface MockResponse {
  statusCode: number;
  body: unknown;
  status: jest.Mock<MockResponse, [number]>;
  json: jest.Mock<MockResponse, [unknown]>;
}

function createMockResponse(): MockResponse {
  const res: MockResponse = {
    statusCode: 200,
    body: undefined,
    status: jest.fn(),
    json: jest.fn(),
  };
  res.status.mockImplementation((code: number) => {
    res.statusCode = code;
    return res;
  });
  res.json.mockImplementation((payload: unknown) => {
    res.body = payload;
    return res;
  });
  return res;
}

function createMockUploadResult(
  overrides: Partial<StorageUploadResult> = {}
): StorageUploadResult {
  return {
    url: 'http://res.cloudinary.com/test/image/upload/v1/face.jpg',
    secureUrl: 'https://res.cloudinary.com/test/image/upload/v1/face.jpg',
    publicId: 'user-assets/user-1/faces/face-1',
    format: 'jpg',
    width: 200,
    height: 200,
    bytes: 4096,
    provider: 'cloudinary',
    createdAt: new Date('2026-01-01T00:00:00.000Z'),
    ...overrides,
  };
}

describe('buildFaceUploadWarnings', () => {
  it('warns when face detection ran and found 0 faces', () => {
    const warnings = buildFaceUploadWarnings({
      type: 'face',
      faces: [],
      qualityScore: 0.9,
    });

    expect(warnings).toEqual([
      'No face was detected in this photo. Choose a clear, front-facing headshot for best likeness.',
    ]);
  });

  it('warns when multiple faces are detected', () => {
    const warnings = buildFaceUploadWarnings({
      type: 'face',
      faces: [
        [10, 20, 80, 90],
        [120, 25, 75, 85],
      ],
      qualityScore: 0.85,
    });

    expect(warnings).toEqual([
      'Multiple faces were detected. Crop to a single clear face for best likeness.',
    ]);
  });

  it('warns when photo focus qualityScore is below 0.45', () => {
    const warnings = buildFaceUploadWarnings({
      type: 'face',
      faces: [[10, 20, 100, 120]],
      qualityScore: 0.25,
    });

    expect(warnings).toEqual([
      'Advisory: This photo looks slightly blurry. You can still use it, but soft or out-of-focus photos may cause likeness drift, overly smooth skin, or weaker expressions — click the photo to inspect at 1:1 and avoid setting it as Primary if you have a sharper shot.',
    ]);
  });

  it('returns both warnings when 0 faces and blurry', () => {
    const warnings = buildFaceUploadWarnings({
      type: 'face',
      faces: [],
      qualityScore: 0.25,
    });

    expect(warnings).toEqual([
      'No face was detected in this photo. Choose a clear, front-facing headshot for best likeness.',
      'Advisory: This photo looks slightly blurry. You can still use it, but soft or out-of-focus photos may cause likeness drift, overly smooth skin, or weaker expressions — click the photo to inspect at 1:1 and avoid setting it as Primary if you have a sharper shot.',
    ]);
  });

  it('returns empty array for a sharp single face (including exact 0.45 threshold)', () => {
    expect(
      buildFaceUploadWarnings({
        type: 'face',
        faces: [[15, 25, 110, 130]],
        qualityScore: 0.82,
      })
    ).toEqual([]);

    expect(
      buildFaceUploadWarnings({
        type: 'face',
        faces: [[15, 25, 110, 130]],
        qualityScore: 0.45,
      })
    ).toEqual([]);
  });

  it('returns empty array when faces and qualityScore are undefined (detection did not run)', () => {
    expect(
      buildFaceUploadWarnings({
        type: 'face',
        faces: undefined,
        qualityScore: undefined,
      })
    ).toEqual([]);
  });

  it('ignores non-finite qualityScore values', () => {
    expect(
      buildFaceUploadWarnings({
        type: 'face',
        faces: [[10, 20, 80, 90]],
        qualityScore: Number.NaN,
      })
    ).toEqual([]);
    expect(
      buildFaceUploadWarnings({
        type: 'face',
        faces: [[10, 20, 80, 90]],
        qualityScore: Number.NEGATIVE_INFINITY,
      })
    ).toEqual([]);
  });

  it('returns empty array for non-face asset types regardless of faces/qualityScore', () => {
    for (const type of ['logo', 'background', 'other']) {
      expect(
        buildFaceUploadWarnings({
          type,
          faces: [],
          qualityScore: 0.1,
        })
      ).toEqual([]);
    }
  });

  it('suppresses BLURRY warning when localSharpness.isBlurry is false even if Cloudinary qualityScore is 0.25', () => {
    const warnings = buildFaceUploadWarnings({
      type: 'face',
      faces: [[10, 20, 100, 120]],
      qualityScore: 0.25,
      localSharpness: { isBlurry: false },
    });

    expect(warnings).toEqual([]);
  });

  it('emits BLURRY warning when localSharpness.isBlurry is true even if Cloudinary qualityScore is 0.95', () => {
    const warnings = buildFaceUploadWarnings({
      type: 'face',
      faces: [[10, 20, 100, 120]],
      qualityScore: 0.95,
      localSharpness: { isBlurry: true },
    });

    expect(warnings).toEqual([
      'Advisory: This photo looks slightly blurry. You can still use it, but soft or out-of-focus photos may cause likeness drift, overly smooth skin, or weaker expressions — click the photo to inspect at 1:1 and avoid setting it as Primary if you have a sharper shot.',
    ]);
  });

  it('falls back to Cloudinary qualityScore < 0.45 when localSharpness is null or undefined', () => {
    expect(
      buildFaceUploadWarnings({
        type: 'face',
        faces: [[10, 20, 100, 120]],
        qualityScore: 0.25,
        localSharpness: null,
      })
    ).toEqual([
      'Advisory: This photo looks slightly blurry. You can still use it, but soft or out-of-focus photos may cause likeness drift, overly smooth skin, or weaker expressions — click the photo to inspect at 1:1 and avoid setting it as Primary if you have a sharper shot.',
    ]);

    expect(
      buildFaceUploadWarnings({
        type: 'face',
        faces: [[10, 20, 100, 120]],
        qualityScore: 0.25,
        localSharpness: undefined,
      })
    ).toEqual([
      'Advisory: This photo looks slightly blurry. You can still use it, but soft or out-of-focus photos may cause likeness drift, overly smooth skin, or weaker expressions — click the photo to inspect at 1:1 and avoid setting it as Primary if you have a sharper shot.',
    ]);

    expect(
      buildFaceUploadWarnings({
        type: 'face',
        faces: [[10, 20, 100, 120]],
        qualityScore: 0.8,
        localSharpness: null,
      })
    ).toEqual([]);
  });
});

describe('UserAssetService.uploadAssetWithWarnings', () => {
  let createMock: jest.Mock;
  let mockPrisma: PrismaClient;
  let uploadFromBufferMock: jest.Mock<
    Promise<StorageUploadResult>,
    [Buffer, StorageUploadOptions?]
  >;
  let uploadFromUrlMock: jest.Mock<
    Promise<StorageUploadResult>,
    [string, StorageUploadOptions?]
  >;
  let deleteMock: jest.Mock<
    Promise<StorageDeleteResult>,
    [string, StorageDeleteOptions?]
  >;
  let mockCloudinary: CloudinaryProviderLike;
  let service: UserAssetService;

  beforeEach(() => {
    createMock = jest.fn().mockImplementation(async ({ data }) => ({
      ...data,
      createdAt: new Date('2026-01-01T00:00:00.000Z'),
    }));
    mockPrisma = {
      userAsset: {
        create: createMock,
      },
    } as unknown as PrismaClient;

    uploadFromBufferMock = jest.fn();
    uploadFromUrlMock = jest.fn();
    deleteMock = jest.fn();
    mockCloudinary = {
      uploadFromBuffer: uploadFromBufferMock,
      uploadFromUrl: uploadFromUrlMock,
      delete: deleteMock,
    };

    service = new UserAssetService(mockPrisma, mockCloudinary);
  });

  it('strips EXIF metadata for face uploads, enables face/quality analysis with allowedFormats, and returns warnings', async () => {
    const jpegWithExif = await sharp({
      create: {
        width: 160,
        height: 160,
        channels: 3,
        background: { r: 210, g: 160, b: 130 },
      },
    })
      .jpeg({ quality: 90 })
      .withExif({
        IFD0: {
          Make: 'TestPhone',
          ImageDescription: 'GPS 40.7128 N, 74.0060 W',
        },
      })
      .toBuffer();

    const preMeta = await sharp(jpegWithExif).metadata();
    expect(preMeta.exif).toBeDefined();

    uploadFromBufferMock.mockResolvedValue(
      createMockUploadResult({
        faces: [],
        qualityScore: 0.3,
      })
    );

    const { asset, warnings } = await service.uploadAssetWithWarnings({
      userId: 'user-1',
      type: 'face',
      buffer: jpegWithExif,
      name: 'headshot.jpg',
      mimeType: 'image/jpeg',
    });

    expect(uploadFromBufferMock).toHaveBeenCalledTimes(1);
    const [uploadedBuffer, uploadOptions] = uploadFromBufferMock.mock.calls[0]!;
    expect(Buffer.isBuffer(uploadedBuffer)).toBe(true);

    const postMeta = await sharp(uploadedBuffer).metadata();
    expect(postMeta.exif).toBeUndefined();
    expect(postMeta.width).toBe(160);
    expect(postMeta.height).toBe(160);

    expect(uploadOptions).toEqual({
      folder: 'user-assets/user-1/faces',
      tags: ['face', 'user-1'],
      faces: true,
      qualityAnalysis: true,
      allowedFormats: ['jpg', 'png', 'webp'],
    });

    expect(asset.userId).toBe('user-1');
    expect(asset.type).toBe('face');
    expect(warnings).toEqual([
      'No face was detected in this photo. Choose a clear, front-facing headshot for best likeness.',
      'Advisory: This photo looks slightly blurry. You can still use it, but soft or out-of-focus photos may cause likeness drift, overly smooth skin, or weaker expressions — click the photo to inspect at 1:1 and avoid setting it as Primary if you have a sharper shot.',
    ]);
  });

  it('rejects HEIC buffer cleanly for face uploads without calling Cloudinary or Prisma', async () => {
    const heicBuffer = Buffer.concat([
      Buffer.from([0x00, 0x00, 0x00, 0x18]),
      Buffer.from('ftypheic', 'ascii'),
      Buffer.from([0x00, 0x00, 0x00, 0x00]),
    ]);

    await expect(
      service.uploadAssetWithWarnings({
        userId: 'user-1',
        type: 'face',
        buffer: heicBuffer,
        mimeType: 'image/heic',
      })
    ).rejects.toThrow(UnsupportedImageFormatError);

    expect(uploadFromBufferMock).not.toHaveBeenCalled();
    expect(createMock).not.toHaveBeenCalled();
  });

  it('does not enable face analysis or sanitize for logo uploads and returns empty warnings', async () => {
    const rawLogoBuffer = Buffer.from('raw-logo-bytes');
    uploadFromBufferMock.mockResolvedValue(
      createMockUploadResult({
        publicId: 'user-assets/user-1/logos/logo-1',
        faces: [],
        qualityScore: 0.1,
      })
    );

    const { asset, warnings } = await service.uploadAssetWithWarnings({
      userId: 'user-1',
      type: 'logo',
      buffer: rawLogoBuffer,
      name: 'brand.png',
      mimeType: 'image/png',
    });

    expect(uploadFromBufferMock).toHaveBeenCalledWith(rawLogoBuffer, {
      folder: 'user-assets/user-1/logos',
      tags: ['logo', 'user-1'],
    });
    expect(asset.type).toBe('logo');
    expect(warnings).toEqual([]);
  });

  it('rejects corrupt/truncated JPEG face buffer with UnsupportedImageFormatError without leaking libvips details', async () => {
    const corruptJpeg = Buffer.from([
      0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0xde, 0xad, 0xbe, 0xef, 0x00, 0x00,
      0x11, 0x22,
    ]);

    let caughtError: unknown;
    try {
      await service.uploadAssetWithWarnings({
        userId: 'user-1',
        type: 'face',
        buffer: corruptJpeg,
        mimeType: 'image/jpeg',
      });
    } catch (err) {
      caughtError = err;
    }

    expect(caughtError).toBeInstanceOf(UnsupportedImageFormatError);
    const message = (caughtError as Error).message;
    expect(message).toMatch(/JPG, PNG, or WebP/i);
    expect(message).not.toMatch(/vips|premature|corrupt jpeg data/i);
    expect(uploadFromBufferMock).not.toHaveBeenCalled();
    expect(createMock).not.toHaveBeenCalled();
  });

  it('cleans up orphaned Cloudinary asset and rethrows original error when prisma.userAsset.create fails', async () => {
    const pngBuffer = await sharp({
      create: {
        width: 32,
        height: 32,
        channels: 3,
        background: { r: 80, g: 120, b: 160 },
      },
    })
      .png()
      .toBuffer();

    const uploaded = createMockUploadResult({
      publicId: 'user-assets/user-1/faces/orphan-123',
    });
    uploadFromBufferMock.mockResolvedValue(uploaded);
    deleteMock.mockResolvedValue({
      success: true,
      publicId: uploaded.publicId,
      provider: 'cloudinary',
    });
    const dbFailure = new Error('Unique constraint failed');
    createMock.mockRejectedValueOnce(dbFailure);

    await expect(
      service.uploadAssetWithWarnings({
        userId: 'user-1',
        type: 'face',
        buffer: pngBuffer,
        mimeType: 'image/png',
      })
    ).rejects.toThrow('Unique constraint failed');

    expect(deleteMock).toHaveBeenCalledTimes(1);
    expect(deleteMock).toHaveBeenCalledWith(
      'user-assets/user-1/faces/orphan-123'
    );
  });

  it('logs a warning and rethrows original DB error when Cloudinary orphan cleanup returns { success: false } without throwing', async () => {
    const warnSpy = jest
      .spyOn(logger, 'warn')
      .mockImplementation(() => undefined);
    try {
      uploadFromBufferMock.mockResolvedValue(
        createMockUploadResult({
          publicId: 'user-assets/user-1/logos/orphan-789',
        })
      );
      deleteMock.mockResolvedValueOnce({
        success: false,
        publicId: 'user-assets/user-1/logos/orphan-789',
        provider: 'cloudinary',
      });
      createMock.mockRejectedValueOnce(new Error('DB write failed'));

      await expect(
        service.uploadAssetWithWarnings({
          userId: 'user-1',
          type: 'logo',
          buffer: Buffer.from('logo'),
          mimeType: 'image/png',
        })
      ).rejects.toThrow('DB write failed');

      expect(deleteMock).toHaveBeenCalledWith(
        'user-assets/user-1/logos/orphan-789'
      );
      expect(warnSpy).toHaveBeenCalledWith(
        'Failed to clean up orphaned Cloudinary asset after DB create failure',
        {
          publicId: 'user-assets/user-1/logos/orphan-789',
          reason: 'delete returned success=false',
        }
      );
    } finally {
      warnSpy.mockRestore();
    }
  });

  it('rethrows original DB error even if best-effort Cloudinary orphan cleanup fails', async () => {
    uploadFromBufferMock.mockResolvedValue(
      createMockUploadResult({
        publicId: 'user-assets/user-1/logos/orphan-456',
      })
    );
    deleteMock.mockRejectedValueOnce(new Error('Cloudinary timeout'));
    createMock.mockRejectedValueOnce(new Error('DB connection lost'));

    await expect(
      service.uploadAssetWithWarnings({
        userId: 'user-1',
        type: 'logo',
        buffer: Buffer.from('logo'),
        mimeType: 'image/png',
      })
    ).rejects.toThrow('DB connection lost');

    expect(deleteMock).toHaveBeenCalledWith(
      'user-assets/user-1/logos/orphan-456'
    );
  });

  it('uploadAsset delegates face uploads through the unified EXIF-stripping and face-analysis path', async () => {
    const jpegWithExif = await sharp({
      create: {
        width: 96,
        height: 96,
        channels: 3,
        background: { r: 200, g: 150, b: 120 },
      },
    })
      .jpeg({ quality: 90 })
      .withExif({
        IFD0: {
          Make: 'LeakCamera',
          ImageDescription: 'Private GPS',
        },
      })
      .toBuffer();

    const preMeta = await sharp(jpegWithExif).metadata();
    expect(preMeta.exif).toBeDefined();

    uploadFromBufferMock.mockResolvedValue(
      createMockUploadResult({
        faces: [[10, 10, 60, 60]],
        qualityScore: 0.9,
      })
    );

    const asset = await service.uploadAsset({
      userId: 'user-1',
      type: 'face',
      buffer: jpegWithExif,
      name: 'avatar.jpg',
      mimeType: 'image/jpeg',
    });

    expect(asset.type).toBe('face');
    expect(uploadFromBufferMock).toHaveBeenCalledTimes(1);
    const [uploadedBuffer, uploadOptions] = uploadFromBufferMock.mock.calls[0]!;
    const postMeta = await sharp(uploadedBuffer).metadata();
    expect(postMeta.exif).toBeUndefined();
    expect(uploadOptions).toEqual({
      folder: 'user-assets/user-1/faces',
      tags: ['face', 'user-1'],
      faces: true,
      qualityAnalysis: true,
      allowedFormats: ['jpg', 'png', 'webp'],
    });
  });

  it('uploadAssetFromUrlWithWarnings sanitizes EXIF and runs face/quality analysis for URL-sourced face assets and passes non-face URLs directly', async () => {
    const jpegWithExif = await sharp({
      create: {
        width: 120,
        height: 120,
        channels: 3,
        background: { r: 190, g: 140, b: 110 },
      },
    })
      .jpeg({ quality: 90 })
      .withExif({
        IFD0: {
          Make: 'UrlCamera',
          ImageDescription: 'GPS 34.0522 N, 118.2437 W',
        },
      })
      .toBuffer();

    expect((await sharp(jpegWithExif).metadata()).exif).toBeDefined();

    const fetchUrlBufferMock = jest.fn<Promise<Buffer>, [string]>(
      async () => jpegWithExif
    );
    const serviceWithFetcher = new UserAssetService(
      mockPrisma,
      mockCloudinary,
      fetchUrlBufferMock
    );

    uploadFromBufferMock.mockResolvedValue(
      createMockUploadResult({
        faces: [],
        qualityScore: 0.2,
      })
    );

    const faceUploaded =
      await serviceWithFetcher.uploadAssetFromUrlWithWarnings({
        userId: 'user-1',
        type: 'face',
        url: 'https://example.com/headshot.jpg',
        name: 'remote-headshot.jpg',
      });

    expect(fetchUrlBufferMock).toHaveBeenCalledWith(
      'https://example.com/headshot.jpg'
    );
    expect(uploadFromUrlMock).not.toHaveBeenCalled();
    expect(uploadFromBufferMock).toHaveBeenCalledTimes(1);
    const [uploadedBuffer, uploadOptions] = uploadFromBufferMock.mock.calls[0]!;
    const postMeta = await sharp(uploadedBuffer).metadata();
    expect(postMeta.exif).toBeUndefined();
    expect(uploadOptions).toEqual({
      folder: 'user-assets/user-1/faces',
      tags: ['face', 'user-1'],
      faces: true,
      qualityAnalysis: true,
      allowedFormats: ['jpg', 'png', 'webp'],
    });
    expect(faceUploaded.asset.type).toBe('face');
    expect(faceUploaded.warnings).toEqual([
      'No face was detected in this photo. Choose a clear, front-facing headshot for best likeness.',
      'Advisory: This photo looks slightly blurry. You can still use it, but soft or out-of-focus photos may cause likeness drift, overly smooth skin, or weaker expressions — click the photo to inspect at 1:1 and avoid setting it as Primary if you have a sharper shot.',
    ]);

    // Backwards-compatible uploadAssetFromUrl delegates and returns the asset
    uploadFromBufferMock.mockClear();
    const delegatedAsset = await serviceWithFetcher.uploadAssetFromUrl({
      userId: 'user-1',
      type: 'face',
      url: 'https://example.com/headshot.jpg',
    });
    expect(delegatedAsset.type).toBe('face');
    expect(uploadFromBufferMock).toHaveBeenCalledTimes(1);

    // Non-face URL assets bypass face fetcher and pass through to uploadFromUrl
    fetchUrlBufferMock.mockClear();
    uploadFromBufferMock.mockClear();
    uploadFromUrlMock.mockResolvedValue(
      createMockUploadResult({
        publicId: 'user-assets/user-1/backgrounds/bg-1',
      })
    );

    const bgUploaded = await serviceWithFetcher.uploadAssetFromUrlWithWarnings({
      userId: 'user-1',
      type: 'background',
      url: 'https://example.com/bg.jpg',
    });

    expect(fetchUrlBufferMock).not.toHaveBeenCalled();
    expect(uploadFromBufferMock).not.toHaveBeenCalled();
    expect(uploadFromUrlMock).toHaveBeenCalledWith(
      'https://example.com/bg.jpg',
      {
        folder: 'user-assets/user-1/backgrounds',
        tags: ['background', 'user-1'],
      }
    );
    expect(bgUploaded.warnings).toEqual([]);
  });

  it('uploadAssetFromUrlWithWarnings rejects oversized or unsupported URL-sourced face images with UnsupportedImageFormatError', async () => {
    const oversizeFetcher = jest
      .fn<Promise<Buffer>, [string]>()
      .mockRejectedValueOnce(
        new safeFetchUtil.SafeUrlError(
          'Response exceeds maximum allowed size (10485760 bytes)'
        )
      );
    const serviceOversize = new UserAssetService(
      mockPrisma,
      mockCloudinary,
      oversizeFetcher
    );

    await expect(
      serviceOversize.uploadAssetFromUrlWithWarnings({
        userId: 'user-1',
        type: 'face',
        url: 'https://example.com/huge.jpg',
      })
    ).rejects.toThrow(UnsupportedImageFormatError);

    const heicBytes = Buffer.concat([
      Buffer.from([0x00, 0x00, 0x00, 0x18]),
      Buffer.from('ftypheic', 'ascii'),
      Buffer.from([0x00, 0x00, 0x00, 0x00]),
    ]);
    const heicFetcher = jest
      .fn<Promise<Buffer>, [string]>()
      .mockResolvedValueOnce(heicBytes);
    const serviceHeic = new UserAssetService(
      mockPrisma,
      mockCloudinary,
      heicFetcher
    );

    await expect(
      serviceHeic.uploadAssetFromUrlWithWarnings({
        userId: 'user-1',
        type: 'face',
        url: 'https://example.com/photo.heic',
      })
    ).rejects.toThrow(UnsupportedImageFormatError);

    expect(uploadFromBufferMock).not.toHaveBeenCalled();
    expect(uploadFromUrlMock).not.toHaveBeenCalled();
    expect(createMock).not.toHaveBeenCalled();
  });

  it('uses local portrait-ROI sharpness to suppress false Cloudinary BLURRY warning on sharp portrait with plain studio background', async () => {
    const width = 320;
    const height = 320;
    const raw = Buffer.alloc(width * height, 215);
    for (let y = 80; y < 180; y += 1) {
      for (let x = 110; x < 210; x += 1) {
        const cx = Math.floor((x - 110) / 4);
        const cy = Math.floor((y - 80) / 4);
        raw[y * width + x] = (cx + cy) % 2 === 0 ? 225 : 40;
      }
    }
    const sharpStudioPortrait = await sharp(raw, {
      raw: { width, height, channels: 1 },
    })
      .jpeg({ quality: 92 })
      .toBuffer();

    uploadFromBufferMock.mockResolvedValue(
      createMockUploadResult({
        faces: [[110, 80, 100, 100]],
        qualityScore: 0.25,
      })
    );

    const { warnings } = await service.uploadAssetWithWarnings({
      userId: 'user-1',
      type: 'face',
      buffer: sharpStudioPortrait,
      name: 'studio-portrait.jpg',
      mimeType: 'image/jpeg',
    });

    expect(warnings).toEqual([]);
  });
});

describe('CloudinaryProvider face/quality analysis and destroy invalidation', () => {
  const originalUploadStream = cloudinary.uploader.upload_stream;
  const originalUpload = cloudinary.uploader.upload;
  const originalDestroy = cloudinary.uploader.destroy;

  afterEach(() => {
    cloudinary.uploader.upload_stream = originalUploadStream;
    cloudinary.uploader.upload = originalUpload;
    cloudinary.uploader.destroy = originalDestroy;
  });

  it('passes faces: true, quality_analysis: true, and parses faces + quality_analysis.focus', async () => {
    let capturedOptions: Record<string, unknown> | undefined;

    cloudinary.uploader.upload_stream = jest.fn(
      (
        options: Record<string, unknown>,
        callback: (err: unknown, result?: Record<string, unknown>) => void
      ) => {
        capturedOptions = options;
        return {
          end: () => {
            callback(null, {
              url: 'http://res.cloudinary.com/test/image/upload/v1/p.jpg',
              secure_url:
                'https://res.cloudinary.com/test/image/upload/v1/p.jpg',
              public_id: 'user-assets/u1/faces/p',
              format: 'jpg',
              width: 500,
              height: 500,
              bytes: 12345,
              created_at: '2026-01-01T00:00:00Z',
              faces: [
                [10, 20, 120, 140],
                [1, 2], // malformed tuple must be ignored
                ['bad', 2, 3, 4],
                [5, 6, 7, Number.NaN],
              ],
              quality_analysis: { focus: 0.78 },
            });
          },
        };
      }
    ) as unknown as typeof cloudinary.uploader.upload_stream;

    const provider = new CloudinaryProvider();
    const res = await provider.uploadFromBuffer(Buffer.from('img'), {
      folder: 'user-assets/u1/faces',
      tags: ['face', 'u1'],
      faces: true,
      qualityAnalysis: true,
      allowedFormats: ['jpg', 'png', 'webp'],
    });

    expect(capturedOptions).toEqual(
      expect.objectContaining({
        folder: 'user-assets/u1/faces',
        tags: ['face', 'u1'],
        faces: true,
        quality_analysis: true,
        allowed_formats: ['jpg', 'png', 'webp'],
      })
    );
    expect(res.faces).toEqual([[10, 20, 120, 140]]);
    expect(res.qualityScore).toBe(0.78);
  });

  it('distinguishes empty faces [] (detection ran) from undefined faces (detection did not run)', async () => {
    const provider = new CloudinaryProvider();

    (cloudinary.uploader.upload as jest.Mock).mockResolvedValueOnce({
      url: 'http://res.cloudinary.com/test/a.jpg',
      secure_url: 'https://res.cloudinary.com/test/a.jpg',
      public_id: 'a',
      format: 'jpg',
      width: 100,
      height: 100,
      bytes: 1000,
      created_at: '2026-01-01T00:00:00Z',
      faces: [],
      quality_analysis: { focus: Number.NaN },
    });

    const detectedZero = await provider.uploadFromUrl(
      'https://example.com/a.jpg',
      {
        faces: true,
        qualityAnalysis: true,
      }
    );
    expect(detectedZero.faces).toEqual([]);
    expect(detectedZero.qualityScore).toBeUndefined();

    (cloudinary.uploader.upload as jest.Mock).mockResolvedValueOnce({
      url: 'http://res.cloudinary.com/test/b.jpg',
      secure_url: 'https://res.cloudinary.com/test/b.jpg',
      public_id: 'b',
      format: 'jpg',
      width: 100,
      height: 100,
      bytes: 1000,
      created_at: '2026-01-01T00:00:00Z',
    });

    const notRun = await provider.uploadFromUrl('https://example.com/b.jpg');
    expect(notRun.faces).toBeUndefined();
    expect(notRun.qualityScore).toBeUndefined();

    (cloudinary.uploader.upload as jest.Mock).mockResolvedValueOnce({
      url: 'http://res.cloudinary.com/test/c.jpg',
      secure_url: 'https://res.cloudinary.com/test/c.jpg',
      public_id: 'c',
      format: 'jpg',
      width: 100,
      height: 100,
      bytes: 1000,
      created_at: '2026-01-01T00:00:00Z',
      faces: [
        [1, 2],
        ['bad', 2, 3, 4],
      ],
    });

    const allMalformed = await provider.uploadFromUrl(
      'https://example.com/c.jpg'
    );
    expect(allMalformed.faces).toBeUndefined();
  });

  it('passes invalidate: true, resource_type: image, type: upload to destroy by default and respects overrides', async () => {
    const destroyMock = jest.fn().mockResolvedValue({ result: 'ok' });
    cloudinary.uploader.destroy =
      destroyMock as unknown as typeof cloudinary.uploader.destroy;

    const provider = new CloudinaryProvider();

    await provider.delete('user-assets/u1/faces/f1');
    expect(destroyMock).toHaveBeenCalledWith('user-assets/u1/faces/f1', {
      resource_type: 'image',
      type: 'upload',
      invalidate: true,
    });

    await provider.delete('user-assets/u1/raw/r1', {
      resourceType: 'raw',
      deliveryType: 'authenticated',
      invalidate: false,
    });
    expect(destroyMock).toHaveBeenCalledWith('user-assets/u1/raw/r1', {
      resource_type: 'raw',
      type: 'authenticated',
      invalidate: false,
    });
  });
});

describe('uploadAsset controller (POST /api/user-assets)', () => {
  afterEach(() => {
    jest.restoreAllMocks();
  });

  it('returns 201 with { asset, warnings } for base64 face uploads', async () => {
    const pngBuffer = await sharp({
      create: {
        width: 32,
        height: 32,
        channels: 3,
        background: { r: 100, g: 120, b: 140 },
      },
    })
      .png()
      .toBuffer();

    const fakeAsset = {
      id: 'asset-1',
      userId: 'user-1',
      type: 'face',
      url: 'https://res.cloudinary.com/test/face.png',
    };
    const fakeWarnings = [
      'No face was detected in this photo. Choose a clear, front-facing headshot for best likeness.',
    ];

    const uploadWithWarningsSpy = jest.fn().mockResolvedValue({
      asset: fakeAsset,
      warnings: fakeWarnings,
    });
    jest.spyOn(userAssetServiceModule, 'getUserAssetService').mockReturnValue({
      uploadAssetWithWarnings: uploadWithWarningsSpy,
    } as unknown as UserAssetService);

    const req = {
      user: { id: 'user-1' },
      body: {
        type: 'face',
        name: 'me.png',
        imageData: `data:image/png;base64,${pngBuffer.toString('base64')}`,
      },
    } as unknown as AuthRequest;
    const res = createMockResponse();

    await uploadAssetController(req, res as unknown as Response);

    expect(res.statusCode).toBe(201);
    expect(res.body).toEqual({ asset: fakeAsset, warnings: fakeWarnings });
    expect(uploadWithWarningsSpy).toHaveBeenCalledTimes(1);
  });

  it('returns 201 with { asset, warnings: [] } for non-face imageUrl uploads', async () => {
    const fakeAsset = {
      id: 'asset-2',
      userId: 'user-1',
      type: 'background',
      url: 'https://res.cloudinary.com/test/bg.jpg',
    };

    jest
      .spyOn(safeFetchUtil, 'assertSafeExternalUrl')
      .mockResolvedValue(new URL('https://example.com/bg.jpg'));
    const uploadFromUrlWithWarningsSpy = jest.fn().mockResolvedValue({
      asset: fakeAsset,
      warnings: [],
    });
    jest.spyOn(userAssetServiceModule, 'getUserAssetService').mockReturnValue({
      uploadAssetFromUrlWithWarnings: uploadFromUrlWithWarningsSpy,
    } as unknown as UserAssetService);

    const req = {
      user: { id: 'user-1' },
      body: {
        type: 'background',
        imageUrl: 'https://example.com/bg.jpg',
      },
    } as unknown as AuthRequest;
    const res = createMockResponse();

    await uploadAssetController(req, res as unknown as Response);

    expect(res.statusCode).toBe(201);
    expect(res.body).toEqual({ asset: fakeAsset, warnings: [] });
    expect(uploadFromUrlWithWarningsSpy).toHaveBeenCalledWith({
      userId: 'user-1',
      type: 'background',
      url: 'https://example.com/bg.jpg',
      name: undefined,
    });
  });

  it('returns 201 with { asset, warnings } for URL-sourced face uploads', async () => {
    const fakeAsset = {
      id: 'asset-3',
      userId: 'user-1',
      type: 'face',
      url: 'https://res.cloudinary.com/test/remote-face.jpg',
    };
    const fakeWarnings = [
      'No face was detected in this photo. Choose a clear, front-facing headshot for best likeness.',
    ];

    jest
      .spyOn(safeFetchUtil, 'assertSafeExternalUrl')
      .mockResolvedValue(new URL('https://example.com/remote-face.jpg'));
    const uploadFromUrlWithWarningsSpy = jest.fn().mockResolvedValue({
      asset: fakeAsset,
      warnings: fakeWarnings,
    });
    jest.spyOn(userAssetServiceModule, 'getUserAssetService').mockReturnValue({
      uploadAssetFromUrlWithWarnings: uploadFromUrlWithWarningsSpy,
    } as unknown as UserAssetService);

    const req = {
      user: { id: 'user-1' },
      body: {
        type: 'face',
        name: 'remote-face.jpg',
        imageUrl: 'https://example.com/remote-face.jpg',
      },
    } as unknown as AuthRequest;
    const res = createMockResponse();

    await uploadAssetController(req, res as unknown as Response);

    expect(res.statusCode).toBe(201);
    expect(res.body).toEqual({ asset: fakeAsset, warnings: fakeWarnings });
    expect(uploadFromUrlWithWarningsSpy).toHaveBeenCalledWith({
      userId: 'user-1',
      type: 'face',
      url: 'https://example.com/remote-face.jpg',
      name: 'remote-face.jpg',
    });
  });

  it('returns 400 (not 500) when sanitizeRasterImageBuffer rejects unsupported format (e.g. GIF as face)', async () => {
    const gifBuffer = Buffer.from(
      'GIF89a\x01\x00\x01\x00\x80\x00\x00\x00\x00\x00\xff\xff\xff!\xf9\x04\x01\x00\x00\x00\x00,\x00\x00\x00\x00\x01\x00\x01\x00\x00\x02\x02D\x01\x00;',
      'binary'
    );

    const uploadWithWarningsSpy = jest
      .fn()
      .mockRejectedValue(
        new UnsupportedImageFormatError(
          'Unsupported image format. Please upload a JPG, PNG, or WebP image.'
        )
      );
    jest.spyOn(userAssetServiceModule, 'getUserAssetService').mockReturnValue({
      uploadAssetWithWarnings: uploadWithWarningsSpy,
    } as unknown as UserAssetService);

    const req = {
      user: { id: 'user-1' },
      body: {
        type: 'face',
        imageData: `data:image/gif;base64,${gifBuffer.toString('base64')}`,
      },
    } as unknown as AuthRequest;
    const res = createMockResponse();

    await uploadAssetController(req, res as unknown as Response);

    expect(res.statusCode).toBe(400);
    expect(res.body).toEqual({
      error:
        'Unsupported image format. Please upload a JPG, PNG, or WebP image.',
    });
  });

  it('returns 400 without leaking libvips internals when a corrupt/truncated JPEG is uploaded as face via real UserAssetService', async () => {
    const corruptJpeg = Buffer.from([
      0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0xde, 0xad, 0xbe, 0xef, 0x00, 0x00,
      0x11, 0x22,
    ]);

    const uploadFromBufferMock = jest.fn();
    const createMock = jest.fn();
    const realService = new UserAssetService(
      { userAsset: { create: createMock } } as unknown as PrismaClient,
      {
        uploadFromBuffer: uploadFromBufferMock,
        uploadFromUrl: jest.fn(),
        delete: jest.fn(),
      }
    );

    jest
      .spyOn(userAssetServiceModule, 'getUserAssetService')
      .mockReturnValue(realService);

    const req = {
      user: { id: 'user-1' },
      body: {
        type: 'face',
        imageData: `data:image/jpeg;base64,${corruptJpeg.toString('base64')}`,
      },
    } as unknown as AuthRequest;
    const res = createMockResponse();

    await uploadAssetController(req, res as unknown as Response);

    expect(res.statusCode).toBe(400);
    const body = res.body as { error: string };
    expect(body.error).toMatch(/JPG, PNG, or WebP/i);
    expect(body.error).not.toMatch(/vips|premature|corrupt jpeg data/i);
    expect(uploadFromBufferMock).not.toHaveBeenCalled();
    expect(createMock).not.toHaveBeenCalled();
  });

  it('validateBase64ImageUpload accepts JPEG/PNG/WebP and rejects HEIC and SVG cleanly', () => {
    const jpegHeader = Buffer.from([
      0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00, 0x01,
    ]);
    const pngHeader = Buffer.from([
      0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d,
    ]);
    const webpHeader = Buffer.concat([
      Buffer.from('RIFF', 'ascii'),
      Buffer.from([0x24, 0x00, 0x00, 0x00]),
      Buffer.from('WEBP', 'ascii'),
    ]);
    const heicHeader = Buffer.concat([
      Buffer.from([0x00, 0x00, 0x00, 0x18]),
      Buffer.from('ftypheic', 'ascii'),
      Buffer.from([0x00, 0x00, 0x00, 0x00]),
    ]);
    const svgBuffer = Buffer.from(
      '<svg xmlns="http://www.w3.org/2000/svg"></svg>'
    );

    expect(validateBase64ImageUpload('image/jpeg', jpegHeader)).toEqual({
      valid: true,
      mimeType: 'image/jpeg',
    });
    expect(validateBase64ImageUpload('image/png', pngHeader)).toEqual({
      valid: true,
      mimeType: 'image/png',
    });
    expect(validateBase64ImageUpload('image/webp', webpHeader)).toEqual({
      valid: true,
      mimeType: 'image/webp',
    });
    expect(validateBase64ImageUpload('image/heic', heicHeader).valid).toBe(
      false
    );
    expect(validateBase64ImageUpload('image/svg+xml', svgBuffer).valid).toBe(
      false
    );
  });
});
