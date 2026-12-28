jest.mock('sharp', () => jest.requireActual('sharp'));

const mockGetCurrentSubscription = jest.fn();
const mockStorageIsAvailable = jest.fn();
const mockUploadCleanOriginal = jest.fn();
const mockUploadThumbnail = jest.fn();
const mockSubFindFirst = jest.fn();
const mockSubFindUnique = jest.fn();
const mockSubUpdateMany = jest.fn();
const mockSubUpdate = jest.fn();
const mockCacheSet = jest.fn();
const mockCacheGet = jest.fn();

jest.mock('../../subscription/subscription.service', () => ({
  getCurrentSubscription: (...args: unknown[]) =>
    mockGetCurrentSubscription(...args),
}));

jest.mock('../../storage', () => ({
  getStorageService: jest.fn(() => ({
    isAvailable: (...args: unknown[]) => mockStorageIsAvailable(...args),
    uploadCleanOriginal: (...args: unknown[]) =>
      mockUploadCleanOriginal(...args),
    uploadThumbnail: (...args: unknown[]) => mockUploadThumbnail(...args),
  })),
}));

jest.mock('../../../utils/prisma-factory', () => ({
  getPrisma: jest.fn(() => ({
    subscription: {
      findFirst: (...args: unknown[]) => mockSubFindFirst(...args),
      findUnique: (...args: unknown[]) => mockSubFindUnique(...args),
      updateMany: (...args: unknown[]) => mockSubUpdateMany(...args),
      update: (...args: unknown[]) => mockSubUpdate(...args),
    },
  })),
}));

jest.mock('../../../services/cache.service', () => ({
  CacheService: {
    getInstance: jest.fn(() => ({
      set: (...args: unknown[]) => mockCacheSet(...args),
      get: (...args: unknown[]) => mockCacheGet(...args),
    })),
  },
}));

import sharp from 'sharp';
import {
  isPaidSubscriptionActive,
  ACTIVE_SUBSCRIPTION_STATUSES,
  type SubscriptionEntitlementLike,
} from '../../subscription/subscription.config';
import {
  shouldApplyWatermark,
  shouldApplyWatermarkForSubscription,
  watermarkImageUrls,
  getWatermarkFreeStatus,
} from '../watermark.service';

describe('watermark.service & subscription entitlements', () => {
  const futureDate = new Date(Date.now() + 86_400_000);
  const pastDate = new Date(Date.now() - 86_400_000);
  let samplePngUri: string;

  beforeAll(async () => {
    const buf = await sharp({
      create: {
        width: 32,
        height: 32,
        channels: 4,
        background: { r: 20, g: 120, b: 220, alpha: 1 },
      },
    })
      .png()
      .toBuffer();
    samplePngUri = `data:image/png;base64,${buf.toString('base64')}`;
  });

  beforeEach(() => {
    jest.clearAllMocks();
    mockStorageIsAvailable.mockResolvedValue(true);
    mockUploadCleanOriginal.mockResolvedValue({
      secureUrl: 'https://res.cloudinary.com/demo/orig.png',
      publicId: 'orig-1',
    });
    mockUploadThumbnail.mockResolvedValue({
      secureUrl: 'https://res.cloudinary.com/demo/wm.png',
      publicId: 'wm-1',
    });
    mockCacheSet.mockResolvedValue(undefined);
  });

  describe('isPaidSubscriptionActive & shouldApplyWatermarkForSubscription', () => {
    it('exports ACTIVE_SUBSCRIPTION_STATUSES containing active and cancelling', () => {
      expect(ACTIVE_SUBSCRIPTION_STATUSES.has('active')).toBe(true);
      expect(ACTIVE_SUBSCRIPTION_STATUSES.has('cancelling')).toBe(true);
      expect(ACTIVE_SUBSCRIPTION_STATUSES.has('cancelled')).toBe(false);
      expect(ACTIVE_SUBSCRIPTION_STATUSES.has('past_due')).toBe(false);
    });

    it('returns true only for active/cancelling paid subscriptions with future periodEnd', () => {
      expect(
        isPaidSubscriptionActive({
          planType: 'pro',
          status: 'active',
          periodEnd: futureDate,
        })
      ).toBe(true);
      expect(
        isPaidSubscriptionActive({
          planType: 'starter',
          status: 'cancelling',
          periodEnd: futureDate,
        })
      ).toBe(true);
      expect(
        shouldApplyWatermarkForSubscription({
          planType: 'pro',
          status: 'active',
          periodEnd: futureDate,
        })
      ).toBe(false);
    });

    it.each<SubscriptionEntitlementLike | null | undefined>([
      null,
      undefined,
      { planType: 'free', status: 'active', periodEnd: futureDate },
      { planType: 'unknown_plan', status: 'active', periodEnd: futureDate },
      { planType: 'pro', status: 'cancelled', periodEnd: futureDate },
      { planType: 'pro', status: 'past_due', periodEnd: futureDate },
      { planType: 'pro', status: 'expired', periodEnd: futureDate },
      { planType: 'pro', status: 'active', periodEnd: pastDate },
      { planType: 'pro', status: 'active', periodEnd: null },
      { planType: 'pro' },
    ])('fails closed for %j', sub => {
      expect(isPaidSubscriptionActive(sub)).toBe(false);
      expect(shouldApplyWatermarkForSubscription(sub)).toBe(true);
    });

    it('shouldApplyWatermark fails closed on unknown plans', () => {
      expect(shouldApplyWatermark('nonexistent_plan')).toBe(true);
      expect(shouldApplyWatermark('')).toBe(true);
      expect(shouldApplyWatermark('free')).toBe(true);
      expect(shouldApplyWatermark('pro')).toBe(false);
    });
  });

  describe('watermarkImageUrls', () => {
    it('watermarks expired or cancelled paid subscription outputs', async () => {
      mockGetCurrentSubscription.mockResolvedValueOnce({
        planType: 'pro',
        status: 'expired',
        periodEnd: pastDate,
      });

      const res = await watermarkImageUrls('user-expired', [samplePngUri]);
      expect(res.watermarked).toBe(true);
      expect(mockUploadThumbnail).toHaveBeenCalledTimes(1);
    });

    it('skips uploadCleanOriginal and recordServerCleanOriginal when skipCleanOriginalUpload is true', async () => {
      mockGetCurrentSubscription.mockResolvedValueOnce({
        planType: 'free',
        status: 'active',
        periodEnd: futureDate,
      });

      const res = await watermarkImageUrls('user-free', [samplePngUri], {
        skipCleanOriginalUpload: true,
      });

      expect(res.watermarked).toBe(true);
      expect(res.displayUrls).toEqual([
        'https://res.cloudinary.com/demo/wm.png',
      ]);
      expect(mockUploadCleanOriginal).not.toHaveBeenCalled();
      expect(mockCacheSet).not.toHaveBeenCalled();
      expect(mockUploadThumbnail).toHaveBeenCalledTimes(1);
    });
  });

  describe('getWatermarkFreeStatus', () => {
    it('returns unlimited (-1, -1) only for active paid subscriptions', async () => {
      mockSubFindFirst.mockResolvedValueOnce({
        id: 'sub-pro',
        planType: 'pro',
        status: 'active',
        periodEnd: futureDate,
        watermarkFreeUsed: 0,
        watermarkFreeResetDate: futureDate,
      });

      expect(await getWatermarkFreeStatus('user-pro')).toEqual({
        remaining: -1,
        total: -1,
      });
    });

    it('degrades inactive paid subscription to free allowance', async () => {
      mockSubFindFirst.mockResolvedValueOnce({
        id: 'sub-exp',
        planType: 'pro',
        status: 'expired',
        periodEnd: pastDate,
        watermarkFreeUsed: 0,
        watermarkFreeResetDate: futureDate,
      });

      expect(await getWatermarkFreeStatus('user-exp')).toEqual({
        remaining: 1,
        total: 1,
      });
    });

    it('uses atomic CAS updateMany for lazy reset and re-reads usage when losing race', async () => {
      mockSubFindFirst.mockResolvedValueOnce({
        id: 'sub-race',
        planType: 'free',
        status: 'active',
        periodEnd: futureDate,
        watermarkFreeUsed: 1,
        watermarkFreeResetDate: pastDate,
      });
      mockSubUpdateMany.mockResolvedValueOnce({ count: 0 });
      mockSubFindUnique.mockResolvedValueOnce({ watermarkFreeUsed: 1 });

      const result = await getWatermarkFreeStatus('user-free');

      expect(mockSubUpdate).not.toHaveBeenCalled();
      expect(mockSubUpdateMany).toHaveBeenCalledWith(
        expect.objectContaining({
          where: expect.objectContaining({
            id: 'sub-race',
            watermarkFreeResetDate: { lte: expect.any(Date) },
          }),
          data: expect.objectContaining({
            watermarkFreeUsed: 0,
            watermarkFreeResetDate: expect.any(Date),
          }),
        })
      );
      expect(mockSubFindUnique).toHaveBeenCalledWith({
        where: { id: 'sub-race' },
        select: { watermarkFreeUsed: true },
      });
      expect(result).toEqual({ remaining: 0, total: 1 });
    });
  });
});
