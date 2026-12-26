/**
 * PR #26 Part 1 Audit-Fix:
 * - CloudinaryProvider.isAvailable() synchronous/no-ping & healthCheck() 5-min TTL cache
 * - watermark.service atomic conditional consume & refundWatermarkFreeExport
 * - thumbnail-sharing.controller applyEdits refunds quota & returns 503 on failure
 */

const mockPing = jest.fn();
jest.mock('cloudinary', () => ({
  v2: {
    config: jest.fn(),
    api: {
      ping: (...args: unknown[]) => mockPing(...args),
    },
    uploader: {
      upload: jest.fn(),
      upload_stream: jest.fn(),
      destroy: jest.fn(),
    },
    url: jest.fn(),
  },
}));

const mockPrisma: any = {
  subscription: {
    findFirst: jest.fn(),
    update: jest.fn(),
    updateMany: jest.fn(),
  },
  thumbnail: {
    findMany: jest.fn(),
    update: jest.fn(),
  },
};

jest.mock('../../../utils/prisma-factory', () => ({
  getPrisma: jest.fn(() => mockPrisma),
}));

jest.mock('../../../utils/logger', () => ({
  logger: {
    info: jest.fn(),
    warn: jest.fn(),
    error: jest.fn(),
    debug: jest.fn(),
  },
}));

const mockGetCurrentSubscription = jest.fn();
jest.mock('../../subscription/subscription.service', () => ({
  getCurrentSubscription: (...args: unknown[]) =>
    mockGetCurrentSubscription(...args),
}));

const mockGetThumbnailById = jest.fn();
const mockUpdateThumbnail = jest.fn();
const mockApplyEditsToImage = jest.fn();
const mockGetProcessedImageUrl = jest.fn((p: string) => p);

jest.mock('../thumbnail.shared', () => ({
  getThumbnailService: jest.fn(() => ({
    getThumbnailById: mockGetThumbnailById,
    updateThumbnail: mockUpdateThumbnail,
  })),
  getImageProcessingService: jest.fn(() => ({
    applyEditsToImage: mockApplyEditsToImage,
    getProcessedImageUrl: mockGetProcessedImageUrl,
  })),
  getPrisma: jest.fn(() => mockPrisma),
}));

import { CloudinaryProvider } from '../../storage/cloudinary.provider';
import * as watermarkService from '../watermark.service';
import { applyEdits } from '../thumbnail-sharing.controller';

describe('PR #26 Part 1 CloudinaryProvider hot-path contracts', () => {
  const originalCloudinaryUrl = process.env.CLOUDINARY_URL;

  beforeEach(() => {
    jest.clearAllMocks();
    jest.useFakeTimers();
    jest.setSystemTime(new Date('2026-12-26T00:00:00Z'));
    process.env.CLOUDINARY_URL = 'cloudinary://key:secret@demo';
    mockPing.mockResolvedValue({ status: 'ok' });
  });

  afterEach(() => {
    jest.useRealTimers();
    if (originalCloudinaryUrl === undefined) {
      delete process.env.CLOUDINARY_URL;
    } else {
      process.env.CLOUDINARY_URL = originalCloudinaryUrl;
    }
  });

  it('isAvailable() returns true when configured WITHOUT calling cloudinary.api.ping()', async () => {
    const provider = new CloudinaryProvider();

    const available = await provider.isAvailable();

    expect(available).toBe(true);
    expect(mockPing).not.toHaveBeenCalled();
  });

  it('healthCheck() caches cloudinary.api.ping() for 5 minutes', async () => {
    const provider = new CloudinaryProvider();

    const first = await provider.healthCheck();
    const second = await provider.healthCheck();

    expect(first.healthy).toBe(true);
    expect(second.healthy).toBe(true);
    expect(mockPing).toHaveBeenCalledTimes(1);

    // Advance just past 5 minutes — cache expires and ping is called again
    jest.advanceTimersByTime(5 * 60 * 1000 + 1);
    await provider.healthCheck();
    expect(mockPing).toHaveBeenCalledTimes(2);
  });
});

describe('PR #26 Part 1 watermark.service atomic quota contracts', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    jest.useFakeTimers();
    jest.setSystemTime(new Date('2026-12-26T00:00:00Z'));
  });

  afterEach(() => {
    jest.useRealTimers();
  });

  it('consumeWatermarkFreeExport uses atomic conditional updateMany and returns { success: false, remaining: 0 } when count === 0', async () => {
    mockPrisma.subscription.findFirst.mockResolvedValue({
      id: 'sub-free-1',
      planType: 'free',
      watermarkFreeUsed: 0,
      watermarkFreeResetDate: new Date('2027-01-15T00:00:00Z'),
    });
    mockPrisma.subscription.updateMany.mockResolvedValue({ count: 0 });

    const result = await watermarkService.consumeWatermarkFreeExport('user-1');

    expect(mockPrisma.subscription.updateMany).toHaveBeenCalledWith({
      where: {
        id: 'sub-free-1',
        watermarkFreeUsed: { lt: 1 },
      },
      data: {
        watermarkFreeUsed: { increment: 1 },
      },
    });
    expect(result).toEqual({ success: false, remaining: 0 });
  });

  it('refundWatermarkFreeExport uses atomic conditional updateMany and returns true when refunded / false when count === 0', async () => {
    expect(typeof (watermarkService as any).refundWatermarkFreeExport).toBe(
      'function'
    );

    mockPrisma.subscription.findFirst.mockResolvedValue({
      id: 'sub-free-1',
      planType: 'free',
      watermarkFreeUsed: 1,
    });
    mockPrisma.subscription.updateMany
      .mockResolvedValueOnce({ count: 1 })
      .mockResolvedValueOnce({ count: 0 });

    const refunded = await (watermarkService as any).refundWatermarkFreeExport(
      'user-1'
    );
    expect(mockPrisma.subscription.updateMany).toHaveBeenCalledWith({
      where: {
        id: 'sub-free-1',
        watermarkFreeUsed: { gt: 0 },
      },
      data: {
        watermarkFreeUsed: { decrement: 1 },
      },
    });
    expect(refunded).toBe(true);

    const notRefunded = await (
      watermarkService as any
    ).refundWatermarkFreeExport('user-1');
    expect(notRefunded).toBe(false);
  });
});

describe('PR #26 Part 1 applyEdits failure handling & quota refund contract', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    jest.useFakeTimers();
    jest.setSystemTime(new Date('2026-12-26T00:00:00Z'));
  });

  afterEach(() => {
    jest.useRealTimers();
  });

  it('calls refundWatermarkFreeExport and returns HTTP 503 (not 200) when applyEditsToImage throws after consuming quota', async () => {
    mockGetThumbnailById.mockResolvedValue({
      id: 'thumb-1',
      userId: 'user-1',
      imageUrl: 'https://res.cloudinary.com/demo/wm.png',
      originalImageUrl: 'https://res.cloudinary.com/demo/clean.png',
      parameters: {},
      createdAt: new Date('2026-12-20T00:00:00Z'),
    });
    mockGetCurrentSubscription.mockResolvedValue({ planType: 'free' });
    mockPrisma.subscription.findFirst.mockResolvedValue({
      id: 'sub-free-1',
      planType: 'free',
      watermarkFreeUsed: 0,
      watermarkFreeResetDate: new Date('2027-01-15T00:00:00Z'),
    });
    mockPrisma.subscription.updateMany.mockResolvedValue({ count: 1 });
    mockPrisma.subscription.update.mockResolvedValue({});
    mockApplyEditsToImage.mockRejectedValue(
      new Error('Cloudinary unavailable')
    );

    const req = {
      user: { id: 'user-1', email: 'u1@example.com' },
      params: { id: 'thumb-1' },
      body: { edits: { filter: 'grayscale' }, watermarkFree: true },
    } as any;

    const res = {
      status: jest.fn().mockReturnThis(),
      json: jest.fn().mockReturnThis(),
    } as any;

    await applyEdits(req, res);

    expect(res.status).toHaveBeenCalledWith(503);
    expect(res.status).not.toHaveBeenCalledWith(200);
    expect(mockUpdateThumbnail).not.toHaveBeenCalled();
    // Atomic refund must decrement watermarkFreeUsed when gt: 0
    expect(mockPrisma.subscription.updateMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({
          id: 'sub-free-1',
          watermarkFreeUsed: { gt: 0 },
        }),
        data: expect.objectContaining({
          watermarkFreeUsed: { decrement: 1 },
        }),
      })
    );
  });
});
