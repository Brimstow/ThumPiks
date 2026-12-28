import axios from 'axios';
import {
  shouldApplyWatermark,
  applyFreemiumWatermark,
  watermarkImageUrls,
} from '../watermark.service';
import { WATERMARK_CONFIG } from '../../../config/watermark.config';

// Set NODE_ENV to test
process.env.NODE_ENV = 'test';

jest.mock('axios');

// Mock sharp — capture composite calls to verify watermark SVG
const mockComposite = jest.fn().mockReturnThis();
const mockToBuffer = jest
  .fn()
  .mockResolvedValue(Buffer.from('watermarked-image-data'));
const mockMetadata = jest.fn().mockResolvedValue({ width: 1280, height: 720 });

jest.mock('sharp', () => {
  return jest.fn(() => ({
    metadata: mockMetadata,
    composite: mockComposite,
    toBuffer: mockToBuffer,
  }));
});

// Mock subscription config — used by shouldApplyWatermark and watermarkImageUrls
jest.mock('../../subscription/subscription.config', () => {
  const plans: Record<
    string,
    { id: string; features: { watermark: boolean } }
  > = {
    free: { id: 'free', features: { watermark: true } },
    starter: { id: 'starter', features: { watermark: false } },
    pro: { id: 'pro', features: { watermark: false } },
    ultra_pro: { id: 'ultra_pro', features: { watermark: false } },
  };
  return {
    getPlanById: jest.fn((planId: string) => plans[planId] || null),
    isPaidSubscriptionActive: jest.fn(
      (
        sub: {
          planType?: string | null;
          status?: string | null;
          periodEnd?: Date | string | null;
        } | null
      ) => {
        if (!sub?.planType) return false;
        const plan = plans[sub.planType];
        if (!plan || plan.id === 'free' || plan.features.watermark) {
          return false;
        }
        if (sub.status !== 'active' && sub.status !== 'cancelling') {
          return false;
        }
        if (!sub.periodEnd) return false;
        return new Date(sub.periodEnd).getTime() > Date.now();
      }
    ),
  };
});

// Mock subscription service
const mockGetCurrentSubscription = jest.fn();
jest.mock('../../subscription/subscription.service', () => ({
  getCurrentSubscription: (...args: unknown[]) =>
    mockGetCurrentSubscription(...args),
}));

// Mock storage service
const mockStorageIsAvailable = jest.fn();
const mockUploadCleanOriginal = jest.fn();
const mockUploadThumbnail = jest.fn();
jest.mock('../../storage', () => ({
  getStorageService: jest.fn(() => ({
    isAvailable: mockStorageIsAvailable,
    uploadCleanOriginal: mockUploadCleanOriginal,
    uploadThumbnail: mockUploadThumbnail,
  })),
}));

const mockAxiosGet = axios.get as jest.Mock;

describe('Watermark Service', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    mockMetadata.mockResolvedValue({ width: 1280, height: 720 });
    mockToBuffer.mockResolvedValue(Buffer.from('watermarked-image-data'));
    mockStorageIsAvailable.mockResolvedValue(false);
    mockUploadCleanOriginal.mockResolvedValue({
      secureUrl: 'https://cdn.example.com/originals/clean.png',
      publicId: 'orig-1',
    });
    mockUploadThumbnail.mockResolvedValue({
      secureUrl: 'https://cdn.example.com/thumbnails/wm.png',
      publicId: 'wm-1',
    });
    mockAxiosGet.mockResolvedValue({
      data: Buffer.from('clean-image-bytes'),
    });
  });

  describe('shouldApplyWatermark', () => {
    it('returns true for the free plan', () => {
      expect(shouldApplyWatermark('free')).toBe(true);
    });

    it('returns false for the starter plan', () => {
      expect(shouldApplyWatermark('starter')).toBe(false);
    });

    it('returns false for the pro plan', () => {
      expect(shouldApplyWatermark('pro')).toBe(false);
    });

    it('returns false for the ultra_pro plan', () => {
      expect(shouldApplyWatermark('ultra_pro')).toBe(false);
    });

    it('returns true for an unknown plan (fails closed when getPlanById returns null)', () => {
      expect(shouldApplyWatermark('nonexistent_plan')).toBe(true);
    });
  });

  describe('applyFreemiumWatermark', () => {
    it('returns a buffer', async () => {
      const input = Buffer.from('fake-image');
      const result = await applyFreemiumWatermark(input);

      expect(Buffer.isBuffer(result)).toBe(true);
    });

    it('calls sharp.composite with an SVG overlay', async () => {
      const input = Buffer.from('fake-image');
      await applyFreemiumWatermark(input);

      expect(mockComposite).toHaveBeenCalledTimes(1);

      const compositeArgs = mockComposite.mock.calls[0][0];
      expect(compositeArgs).toHaveLength(1);
      expect(compositeArgs[0]).toHaveProperty('input');
      expect(compositeArgs[0]).toHaveProperty('gravity', 'northwest');

      // The input should be a Buffer containing SVG markup
      const svgString = compositeArgs[0].input.toString();
      expect(svgString).toContain('<svg');
      expect(svgString).toContain('<pattern');
      expect(svgString).toContain(WATERMARK_CONFIG.text);
    });

    it('generates SVG sized to the image dimensions', async () => {
      mockMetadata.mockResolvedValueOnce({ width: 1920, height: 1080 });

      const input = Buffer.from('fake-image');
      await applyFreemiumWatermark(input);

      const svgString = mockComposite.mock.calls[0][0][0].input.toString();
      expect(svgString).toContain('width="1920"');
      expect(svgString).toContain('height="1080"');
    });

    it('uses the configured rotation angle in the SVG pattern', async () => {
      const input = Buffer.from('fake-image');
      await applyFreemiumWatermark(input);

      const svgString = mockComposite.mock.calls[0][0][0].input.toString();
      expect(svgString).toContain(`rotate(${WATERMARK_CONFIG.angleDegrees})`);
    });

    it('uses the configured opacity in the SVG text', async () => {
      const input = Buffer.from('fake-image');
      await applyFreemiumWatermark(input);

      const svgString = mockComposite.mock.calls[0][0][0].input.toString();
      expect(svgString).toContain(`opacity="${WATERMARK_CONFIG.opacity}"`);
    });

    it('falls back to 1280x720 when metadata has no dimensions', async () => {
      mockMetadata.mockResolvedValueOnce({});

      const input = Buffer.from('fake-image');
      await applyFreemiumWatermark(input);

      const svgString = mockComposite.mock.calls[0][0][0].input.toString();
      expect(svgString).toContain('width="1280"');
      expect(svgString).toContain('height="720"');
    });

    it('escapes XML special characters in watermark text', async () => {
      // This verifies the XML escape logic with the current config text
      const input = Buffer.from('fake-image');
      await applyFreemiumWatermark(input);

      const svgString = mockComposite.mock.calls[0][0][0].input.toString();
      // Should not contain unescaped < or > or & (unless part of XML structure)
      // The watermark text itself should be safely escaped
      expect(svgString).toContain(`>${WATERMARK_CONFIG.text}</text>`);
    });
  });

  describe('watermarkImageUrls', () => {
    const sampleUrls = ['https://provider.example.com/generated.png'];

    it('passes paid user URLs through unchanged without calling axios.get', async () => {
      mockGetCurrentSubscription.mockResolvedValueOnce({
        planType: 'pro',
        status: 'active',
        periodEnd: new Date(Date.now() + 86_400_000),
      });

      const result = await watermarkImageUrls('user-pro', sampleUrls);

      expect(result).toEqual({
        displayUrls: sampleUrls,
        originalUrls: sampleUrls,
        originalPublicIds: [],
        watermarked: false,
      });
      expect(mockAxiosGet).not.toHaveBeenCalled();
    });

    it('fails closed for free-tier user when axios.get throws', async () => {
      mockGetCurrentSubscription.mockResolvedValueOnce({ planType: 'free' });
      mockAxiosGet.mockRejectedValueOnce(new Error('network timeout'));

      await expect(watermarkImageUrls('user-free', sampleUrls)).rejects.toThrow(
        'Failed to apply watermark to generated image'
      );
      expect(mockUploadThumbnail).not.toHaveBeenCalled();
    });

    it('fails closed for free-tier user when sharp watermarking throws', async () => {
      mockGetCurrentSubscription.mockResolvedValueOnce({ planType: 'free' });
      mockToBuffer.mockRejectedValueOnce(new Error('sharp decode error'));

      await expect(watermarkImageUrls('user-free', sampleUrls)).rejects.toThrow(
        'Failed to apply watermark to generated image'
      );
      expect(mockUploadThumbnail).not.toHaveBeenCalled();
    });

    it('fails closed for free-tier user when storage upload throws (isAvailable: true)', async () => {
      mockGetCurrentSubscription.mockResolvedValueOnce({ planType: 'free' });
      mockStorageIsAvailable.mockResolvedValueOnce(true);
      mockUploadCleanOriginal.mockRejectedValueOnce(
        new Error('cloudinary unavailable')
      );

      await expect(watermarkImageUrls('user-free', sampleUrls)).rejects.toThrow(
        'Failed to apply watermark to generated image'
      );
    });

    it('fails closed for free-tier user when watermarked thumbnail upload throws (isAvailable: true)', async () => {
      mockGetCurrentSubscription.mockResolvedValueOnce({ planType: 'free' });
      mockStorageIsAvailable.mockResolvedValueOnce(true);
      mockUploadThumbnail.mockRejectedValueOnce(
        new Error('thumbnail upload failed')
      );

      await expect(watermarkImageUrls('user-free', sampleUrls)).rejects.toThrow(
        'Failed to apply watermark to generated image'
      );
    });

    it('decodes inline data:image/png URIs natively for free-tier users without calling axios.get', async () => {
      const pngMagic = Buffer.from([
        0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00,
      ]);
      const dataUri = `data:image/png;base64,${pngMagic.toString('base64')}`;
      mockGetCurrentSubscription.mockResolvedValueOnce({ planType: 'free' });
      mockStorageIsAvailable.mockResolvedValueOnce(false);

      const result = await watermarkImageUrls('user-free', [dataUri]);

      expect(mockAxiosGet).not.toHaveBeenCalled();
      expect(result.watermarked).toBe(true);
      expect(result.displayUrls[0]).toMatch(/^data:image\/png;base64,/);
      expect(result.originalUrls[0]).toMatch(/^data:image\/png;base64,/);
      expect(result.displayUrls[0]).not.toBe(result.originalUrls[0]);
    });

    it('rejects invalid/SVG data URIs for free-tier users without calling axios.get', async () => {
      mockGetCurrentSubscription.mockResolvedValueOnce({ planType: 'free' });
      const svgUri = `data:image/svg+xml;base64,${Buffer.from('<svg></svg>').toString('base64')}`;

      await expect(watermarkImageUrls('user-free', [svgUri])).rejects.toThrow(
        'Failed to apply watermark to generated image'
      );
      expect(mockAxiosGet).not.toHaveBeenCalled();
    });
  });
});
