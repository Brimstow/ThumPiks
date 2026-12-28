jest.unmock('sharp');

import sharp from 'sharp';
import type { Response } from 'express';
import type { AuthRequest } from '../../../types/auth';

const mockThumbnailFindUnique = jest.fn();
const mockGetCurrentSubscription = jest.fn();
const mockSafeFetchBuffer = jest.fn();

jest.mock('../../../utils/prisma-factory', () => ({
  getPrisma: jest.fn(() => ({
    thumbnail: {
      findUnique: (...args: any[]) => mockThumbnailFindUnique(...args),
    },
  })),
}));

jest.mock('../../subscription/subscription.service', () => ({
  getCurrentSubscription: (...args: any[]) =>
    mockGetCurrentSubscription(...args),
}));

jest.mock('../../../utils/safe-fetch.util', () => {
  const actual = jest.requireActual('../../../utils/safe-fetch.util');
  return {
    ...actual,
    safeFetchBuffer: (...args: any[]) => mockSafeFetchBuffer(...args),
  };
});

jest.mock('../../../utils/logger', () => ({
  logger: {
    info: jest.fn(),
    warn: jest.fn(),
    error: jest.fn(),
    debug: jest.fn(),
  },
}));

import {
  renderThumbnailExportPng,
  validateExportParams,
  exportThumbnailForUser,
  withExportSemaphore,
} from '../thumbnail-export.service';
import { exportThumbnail } from '../thumbnail-export.controller';

const PNG_MAGIC = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

async function createSourceJpegWithExif(): Promise<Buffer> {
  return sharp({
    create: {
      width: 600,
      height: 600,
      channels: 3,
      background: { r: 220, g: 80, b: 40 },
    },
  })
    .withMetadata({ orientation: 6 })
    .jpeg()
    .toBuffer();
}

const FUTURE_PERIOD_END = new Date(Date.now() + 86_400_000);
const PAST_PERIOD_END = new Date(Date.now() - 86_400_000);

describe('thumbnail-export', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    mockGetCurrentSubscription.mockResolvedValue({
      planType: 'pro',
      status: 'active',
      periodEnd: FUTURE_PERIOD_END,
    });
  });

  describe('renderThumbnailExportPng', () => {
    it('renders a real 1280x720 sRGB PNG without EXIF metadata from a non-16:9 EXIF input image', async () => {
      const sourceBuffer = await createSourceJpegWithExif();

      const pngBuffer = await renderThumbnailExportPng(sourceBuffer, {
        width: 1280,
        height: 720,
        format: 'png',
      });

      expect(pngBuffer.subarray(0, 8).equals(PNG_MAGIC)).toBe(true);

      const meta = await sharp(pngBuffer).metadata();
      expect(meta.format).toBe('png');
      expect(meta.width).toBe(1280);
      expect(meta.height).toBe(720);
      expect(meta.space).toBe('srgb');
      expect(meta.exif).toBeUndefined();
    });
  });

  describe('validateExportParams', () => {
    it('accepts valid bounds (256..3840) and format=png', () => {
      expect(
        validateExportParams({ width: 1280, height: 720, format: 'png' })
      ).toEqual({ width: 1280, height: 720, format: 'png' });
    });

    it.each([
      { width: 255, height: 720, format: 'png' },
      { width: 3841, height: 720, format: 'png' },
      { width: 1280, height: 255, format: 'png' },
      { width: 1280, height: 3841, format: 'png' },
      { width: 1280, height: 720, format: 'jpeg' },
      { width: 1280, height: 720, format: 'svg' },
    ])('rejects out-of-bounds or unsupported params %j', params => {
      expect(() => validateExportParams(params as any)).toThrow();
    });
  });

  describe('exportThumbnailForUser security & watermark enforcement', () => {
    it('returns 404 for missing or soft-deleted thumbnails', async () => {
      mockThumbnailFindUnique.mockResolvedValueOnce(null);
      await expect(
        exportThumbnailForUser('user-1', 'thumb-missing', {
          width: 1280,
          height: 720,
          format: 'png',
        })
      ).rejects.toMatchObject({ statusCode: 404 });

      mockThumbnailFindUnique.mockResolvedValueOnce({
        id: 'thumb-del',
        userId: 'user-1',
        deletedAt: new Date('2026-01-01T00:00:00.000Z'),
        imageUrl: 'https://res.cloudinary.com/demo/image/upload/v1/wm.png',
      });
      await expect(
        exportThumbnailForUser('user-1', 'thumb-del', {
          width: 1280,
          height: 720,
          format: 'png',
        })
      ).rejects.toMatchObject({ statusCode: 404 });
    });

    it('returns 403 when another user attempts to export the thumbnail', async () => {
      mockThumbnailFindUnique.mockResolvedValueOnce({
        id: 'thumb-1',
        userId: 'owner-user',
        deletedAt: null,
        imageUrl: 'https://res.cloudinary.com/demo/image/upload/v1/wm.png',
      });

      await expect(
        exportThumbnailForUser('attacker-user', 'thumb-1', {
          width: 1280,
          height: 720,
          format: 'png',
        })
      ).rejects.toMatchObject({ statusCode: 403 });
    });

    it('never reads originalImageUrl for free-tier users (uses watermarked display/imageUrl)', async () => {
      const sourceBuffer = await createSourceJpegWithExif();
      const watermarkedUrl =
        'https://res.cloudinary.com/demo/image/upload/v1/watermarked.png';
      const cleanOriginalUrl =
        'https://res.cloudinary.com/demo/image/upload/v1/clean-original.png';

      mockGetCurrentSubscription.mockResolvedValueOnce({
        planType: 'free',
        status: 'active',
        periodEnd: FUTURE_PERIOD_END,
      });
      mockThumbnailFindUnique.mockResolvedValueOnce({
        id: 'thumb-free',
        userId: 'user-free',
        deletedAt: null,
        displayImageUrl: watermarkedUrl,
        imageUrl: watermarkedUrl,
        originalImageUrl: cleanOriginalUrl,
      });
      mockSafeFetchBuffer.mockResolvedValueOnce(sourceBuffer);

      await exportThumbnailForUser('user-free', 'thumb-free', {
        width: 1280,
        height: 720,
        format: 'png',
      });

      expect(mockSafeFetchBuffer).toHaveBeenCalledTimes(1);
      expect(mockSafeFetchBuffer).toHaveBeenCalledWith(
        watermarkedUrl,
        expect.anything()
      );
      expect(mockSafeFetchBuffer).not.toHaveBeenCalledWith(
        cleanOriginalUrl,
        expect.anything()
      );
    });

    it('applies watermark when a free-tier user exports an inline data URI fallback thumbnail', async () => {
      const sourceBuffer = await createSourceJpegWithExif();
      const cleanInlineDataUri = `data:image/jpeg;base64,${sourceBuffer.toString('base64')}`;

      mockGetCurrentSubscription.mockResolvedValueOnce({
        planType: 'free',
        status: 'active',
      });
      mockThumbnailFindUnique.mockResolvedValueOnce({
        id: 'thumb-inline-free',
        userId: 'user-free',
        deletedAt: null,
        displayImageUrl: '/api/thumbnails/thumb-inline-free/image',
        imageUrl: cleanInlineDataUri,
        originalImageUrl: null,
      });

      const exported = await exportThumbnailForUser(
        'user-free',
        'thumb-inline-free',
        { width: 1280, height: 720, format: 'png' }
      );
      const cleanResized = await renderThumbnailExportPng(sourceBuffer, {
        width: 1280,
        height: 720,
        format: 'png',
        applyWatermark: false,
      });

      expect(exported.buffer.equals(cleanResized)).toBe(false);
      expect(mockSafeFetchBuffer).not.toHaveBeenCalled();
    });

    it('exports clean originalImageUrl for upgraded paid users when unexpired and unedited', async () => {
      const sourceBuffer = await createSourceJpegWithExif();
      const watermarkedUrl =
        'https://res.cloudinary.com/demo/image/upload/v1/watermarked.png';
      const cleanOriginalUrl =
        'https://res.cloudinary.com/demo/image/upload/v1/clean-original.png';

      mockGetCurrentSubscription.mockResolvedValueOnce({
        planType: 'pro',
        status: 'active',
        periodEnd: FUTURE_PERIOD_END,
      });
      mockThumbnailFindUnique.mockResolvedValueOnce({
        id: 'thumb-upgraded',
        userId: 'user-pro',
        deletedAt: null,
        createdAt: new Date(),
        editCount: 0,
        displayImageUrl: watermarkedUrl,
        imageUrl: watermarkedUrl,
        originalImageUrl: cleanOriginalUrl,
      });
      mockSafeFetchBuffer.mockResolvedValueOnce(sourceBuffer);

      await exportThumbnailForUser('user-pro', 'thumb-upgraded', {
        width: 1280,
        height: 720,
        format: 'png',
      });

      expect(mockSafeFetchBuffer).toHaveBeenCalledWith(
        cleanOriginalUrl,
        expect.anything()
      );
    });

    it('watermarks edited free-tier thumbnails even when legacy originalImageUrl is non-null', async () => {
      const sourceBuffer = await createSourceJpegWithExif();
      mockGetCurrentSubscription.mockResolvedValueOnce({
        planType: 'free',
        status: 'active',
      });
      mockThumbnailFindUnique.mockResolvedValueOnce({
        id: 'thumb-edited-free',
        userId: 'user-free',
        deletedAt: null,
        createdAt: new Date(),
        editCount: 2,
        displayImageUrl:
          'https://res.cloudinary.com/demo/image/upload/v2/edited.png',
        imageUrl: 'https://res.cloudinary.com/demo/image/upload/v2/edited.png',
        originalImageUrl:
          'https://res.cloudinary.com/demo/image/upload/v1/stale-orig.png',
      });
      mockSafeFetchBuffer.mockResolvedValueOnce(sourceBuffer);

      const exported = await exportThumbnailForUser(
        'user-free',
        'thumb-edited-free',
        { width: 1280, height: 720, format: 'png' }
      );
      const cleanResized = await renderThumbnailExportPng(sourceBuffer, {
        width: 1280,
        height: 720,
        format: 'png',
        applyWatermark: false,
      });

      expect(exported.buffer.equals(cleanResized)).toBe(false);
    });

    it('avoids double-watermarking free-tier surgical edits and allows upgraded paid users to export clean original when editCount matches', async () => {
      const sourceBuffer = await createSourceJpegWithExif();
      const wmUrl =
        'https://res.cloudinary.com/demo/image/upload/v2/wm-edit.png';
      const cleanUrl =
        'https://res.cloudinary.com/demo/image/upload/v2/clean-edit.png';

      mockGetCurrentSubscription.mockResolvedValueOnce({
        planType: 'free',
        status: 'active',
      });
      mockThumbnailFindUnique.mockResolvedValueOnce({
        id: 'thumb-surg-free',
        userId: 'user-free',
        deletedAt: null,
        createdAt: new Date(),
        editCount: 1,
        displayImageUrl: wmUrl,
        imageUrl: wmUrl,
        originalImageUrl: cleanUrl,
        parameters: {
          surgicalEditWatermarked: true,
          surgicalEditWatermarkedEditCount: 1,
        },
      });
      mockSafeFetchBuffer.mockResolvedValueOnce(sourceBuffer);

      const freeExport = await exportThumbnailForUser(
        'user-free',
        'thumb-surg-free',
        { width: 1280, height: 720, format: 'png' }
      );
      const unwatermarkedExport = await renderThumbnailExportPng(sourceBuffer, {
        width: 1280,
        height: 720,
        format: 'png',
        applyWatermark: false,
      });
      expect(freeExport.buffer.equals(unwatermarkedExport)).toBe(true);
      expect(mockSafeFetchBuffer).toHaveBeenCalledWith(
        wmUrl,
        expect.anything()
      );

      // Upgraded paid user with matching editCount gets clean original
      mockSafeFetchBuffer.mockClear();
      mockGetCurrentSubscription.mockResolvedValueOnce({
        planType: 'pro',
        status: 'active',
        periodEnd: FUTURE_PERIOD_END,
      });
      mockThumbnailFindUnique.mockResolvedValueOnce({
        id: 'thumb-surg-pro',
        userId: 'user-pro',
        deletedAt: null,
        createdAt: new Date(),
        editCount: 1,
        displayImageUrl: wmUrl,
        imageUrl: wmUrl,
        originalImageUrl: cleanUrl,
        parameters: {
          surgicalEditWatermarked: true,
          surgicalEditWatermarkedEditCount: 1,
        },
      });
      mockSafeFetchBuffer.mockResolvedValueOnce(sourceBuffer);

      await exportThumbnailForUser('user-pro', 'thumb-surg-pro', {
        width: 1280,
        height: 720,
        format: 'png',
      });
      expect(mockSafeFetchBuffer).toHaveBeenCalledWith(
        cleanUrl,
        expect.anything()
      );

      // Drifted editCount (later Studio edit) re-applies watermark for free user
      mockGetCurrentSubscription.mockResolvedValueOnce({
        planType: 'free',
        status: 'active',
      });
      mockThumbnailFindUnique.mockResolvedValueOnce({
        id: 'thumb-surg-drifted',
        userId: 'user-free',
        deletedAt: null,
        createdAt: new Date(),
        editCount: 2,
        displayImageUrl: wmUrl,
        imageUrl: wmUrl,
        originalImageUrl: cleanUrl,
        parameters: {
          surgicalEditWatermarked: true,
          surgicalEditWatermarkedEditCount: 1,
        },
      });
      mockSafeFetchBuffer.mockResolvedValueOnce(sourceBuffer);

      const driftedExport = await exportThumbnailForUser(
        'user-free',
        'thumb-surg-drifted',
        { width: 1280, height: 720, format: 'png' }
      );
      expect(driftedExport.buffer.equals(unwatermarkedExport)).toBe(false);
    });

    it('does NOT double-watermark inline already-watermarked free-tier fallback thumbnails', async () => {
      const sourceBuffer = await createSourceJpegWithExif();
      const watermarkedInline = `data:image/jpeg;base64,${sourceBuffer.toString('base64')}`;
      const cleanInlineOriginal = `data:image/jpeg;base64,${Buffer.concat([
        sourceBuffer,
        Buffer.from('diff'),
      ]).toString('base64')}`;

      mockGetCurrentSubscription.mockResolvedValueOnce({
        planType: 'free',
        status: 'active',
      });
      mockThumbnailFindUnique.mockResolvedValueOnce({
        id: 'thumb-inline-wm-free',
        userId: 'user-free',
        deletedAt: null,
        createdAt: new Date(),
        editCount: 0,
        displayImageUrl: '/api/thumbnails/thumb-inline-wm-free/image',
        imageUrl: watermarkedInline,
        originalImageUrl: cleanInlineOriginal,
      });

      const exported = await exportThumbnailForUser(
        'user-free',
        'thumb-inline-wm-free',
        { width: 1280, height: 720, format: 'png' }
      );
      const unwatermarkedExport = await renderThumbnailExportPng(sourceBuffer, {
        width: 1280,
        height: 720,
        format: 'png',
        applyWatermark: false,
      });

      // Must NOT apply a second watermark when originalImageUrl proves separation
      expect(exported.buffer.equals(unwatermarkedExport)).toBe(true);
    });

    it('rejects excess concurrent exports with 503 EXPORT_BUSY when wait queue is full', async () => {
      const blockers: Array<() => void> = [];
      const hold = () =>
        new Promise<void>(resolve => {
          blockers.push(resolve);
        });

      // Fill 3 active slots + 10 queued slots = 13 total
      const activeAndQueued = Array.from({ length: 13 }, () =>
        withExportSemaphore(hold)
      );

      // 14th request must fail fast with 503 EXPORT_BUSY
      await expect(
        withExportSemaphore(async () => 'overflow')
      ).rejects.toMatchObject({
        statusCode: 503,
        code: 'EXPORT_BUSY',
      });

      while (blockers.length > 0) {
        for (const release of blockers.splice(0)) {
          release();
        }
        await new Promise(resolve => setImmediate(resolve));
      }
      await Promise.all(activeAndQueued);
    });

    it('rejects non-allowlisted external image URLs (fails closed)', async () => {
      mockThumbnailFindUnique.mockResolvedValueOnce({
        id: 'thumb-evil',
        userId: 'user-1',
        deletedAt: null,
        displayImageUrl: 'https://evil.example.com/ssrf.png',
        imageUrl: 'https://evil.example.com/ssrf.png',
        originalImageUrl: null,
      });

      await expect(
        exportThumbnailForUser('user-1', 'thumb-evil', {
          width: 1280,
          height: 720,
          format: 'png',
        })
      ).rejects.toThrow();

      expect(mockSafeFetchBuffer).not.toHaveBeenCalled();
    });

    it.each([
      {
        label: 'expired periodEnd',
        sub: {
          planType: 'pro',
          status: 'active',
          periodEnd: PAST_PERIOD_END,
        },
      },
      {
        label: 'cancelled status',
        sub: {
          planType: 'pro',
          status: 'cancelled',
          periodEnd: FUTURE_PERIOD_END,
        },
      },
      {
        label: 'past_due status',
        sub: {
          planType: 'pro',
          status: 'past_due',
          periodEnd: FUTURE_PERIOD_END,
        },
      },
      {
        label: 'null subscription',
        sub: null,
      },
    ])(
      'watermarks export and never serves clean originalImageUrl for inactive paid subscription ($label)',
      async ({ sub }) => {
        const sourceBuffer = await createSourceJpegWithExif();
        const wmUrl =
          'https://res.cloudinary.com/demo/image/upload/v1/wm-fallback.png';
        const cleanUrl =
          'https://res.cloudinary.com/demo/image/upload/v1/clean-secret.png';
        mockGetCurrentSubscription.mockResolvedValueOnce(sub);
        mockThumbnailFindUnique.mockResolvedValueOnce({
          id: 'thumb-inactive',
          userId: 'user-1',
          deletedAt: null,
          createdAt: new Date(),
          editCount: 0,
          displayImageUrl: wmUrl,
          imageUrl: wmUrl,
          originalImageUrl: cleanUrl,
        });
        mockSafeFetchBuffer.mockResolvedValueOnce(sourceBuffer);

        await exportThumbnailForUser('user-1', 'thumb-inactive', {
          width: 1280,
          height: 720,
          format: 'png',
        });

        expect(mockSafeFetchBuffer).toHaveBeenCalledWith(
          wmUrl,
          expect.anything()
        );
        expect(mockSafeFetchBuffer).not.toHaveBeenCalledWith(
          cleanUrl,
          expect.anything()
        );
      }
    );
  });

  describe('exportThumbnail controller headers', () => {
    it('sets required download and security headers for exported PNG', async () => {
      const sourceBuffer = await createSourceJpegWithExif();
      mockThumbnailFindUnique.mockResolvedValueOnce({
        id: 'thumb-abc',
        userId: 'user-1',
        deletedAt: null,
        title: 'Launch Day',
        displayImageUrl:
          'https://res.cloudinary.com/demo/image/upload/v1/launch.png',
        imageUrl: 'https://res.cloudinary.com/demo/image/upload/v1/launch.png',
      });
      mockSafeFetchBuffer.mockResolvedValueOnce(sourceBuffer);

      const headers: Record<string, string> = {};
      interface MockExportRes {
        set: jest.Mock;
        status: jest.Mock;
        send: jest.Mock;
        json: jest.Mock;
      }
      const res: MockExportRes = {
        set: jest.fn(
          (
            keyOrMap: string | Record<string, string>,
            val?: string
          ): MockExportRes => {
            if (typeof keyOrMap === 'string' && val !== undefined) {
              headers[keyOrMap.toLowerCase()] = val;
            } else if (typeof keyOrMap === 'object') {
              for (const [k, v] of Object.entries(keyOrMap)) {
                headers[k.toLowerCase()] = v;
              }
            }
            return res;
          }
        ),
        status: jest.fn().mockReturnThis(),
        send: jest.fn().mockReturnThis(),
        json: jest.fn().mockReturnThis(),
      };

      const req = {
        params: { id: 'thumb-abc' },
        query: { width: '1280', height: '720', format: 'png' },
        user: { id: 'user-1' },
      } as unknown as AuthRequest;

      await exportThumbnail(req, res as unknown as Response);

      expect(headers['content-type']).toBe('image/png');
      expect(headers['content-disposition']).toMatch(
        /^attachment; filename="thumbnail-.*"/
      );
      expect(headers['cache-control']).toBe('private, no-store');
      expect(headers['vary']).toBe('Authorization, Cookie');
      expect(headers['x-content-type-options']).toBe('nosniff');
      expect(headers['content-security-policy']).toBe(
        "default-src 'none'; sandbox"
      );
      expect(res.send).toHaveBeenCalledTimes(1);
    });
  });
});
