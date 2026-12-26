/**
 * PR #26 /processed-images Storage Fix & SSRF Hardening Tests
 */

import { promises as fs } from 'fs';
import axios from 'axios';
import { safeFetchExternalUrl } from '../../../utils/safe-fetch.util';
import { getStorageService } from '../../storage';
import { ImageProcessingService } from '../image-processing.service';
import { AIEnhancementService } from '../../ai/ai-enhancement.service';

jest.mock('fs', () => ({
  promises: {
    mkdir: jest.fn().mockResolvedValue(undefined),
    writeFile: jest.fn().mockResolvedValue(undefined),
  },
}));

jest.mock('axios', () => ({
  __esModule: true,
  default: {
    get: jest.fn(),
  },
  get: jest.fn(),
}));

jest.mock('../../../utils/safe-fetch.util', () => ({
  safeFetchExternalUrl: jest.fn(),
}));

jest.mock('../../storage', () => ({
  getStorageService: jest.fn(),
}));

jest.mock('../../../utils/logger', () => ({
  logger: {
    info: jest.fn(),
    warn: jest.fn(),
    error: jest.fn(),
    debug: jest.fn(),
  },
}));

describe('PR #26 processed-images URL & SSRF hardening contracts', () => {
  const originalNodeEnv = process.env.NODE_ENV;
  let imageProcessingService: ImageProcessingService;
  let aiEnhancementService: AIEnhancementService;

  beforeEach(() => {
    jest.clearAllMocks();
    process.env.NODE_ENV = 'test';
    imageProcessingService = new ImageProcessingService();
    aiEnhancementService = new AIEnhancementService();
    (getStorageService as jest.Mock).mockReturnValue({
      isAvailable: jest.fn().mockResolvedValue(true),
      uploadProcessedImage: jest.fn().mockResolvedValue({
        publicId: 'cloud-id',
        secureUrl: 'https://res.cloudinary.com/demo/image/upload/v1/edited.png',
      }),
    });
  });

  afterEach(() => {
    process.env.NODE_ENV = originalNodeEnv;
  });

  it('ImageProcessingService.getProcessedImageUrl preserves HTTPS Cloudinary URLs verbatim', () => {
    const cloudUrl = 'https://res.cloudinary.com/demo/image/upload/v1/abc.png';
    expect(imageProcessingService.getProcessedImageUrl(cloudUrl)).toBe(
      cloudUrl
    );
  });

  it('ImageProcessingService.getProcessedImageUrl maps local paths to /processed-images/<filename>', () => {
    expect(
      imageProcessingService.getProcessedImageUrl('/tmp/processed_123.png')
    ).toBe('/processed-images/processed_123.png');
  });

  it('AIEnhancementService.getProcessedImageUrl preserves HTTPS Cloudinary URLs verbatim', () => {
    const cloudUrl = 'https://res.cloudinary.com/demo/image/upload/v1/abc.png';
    expect(aiEnhancementService.getProcessedImageUrl(cloudUrl)).toBe(cloudUrl);
  });

  it('ImageProcessingService uses safeFetchExternalUrl (not raw axios.get) and rejects private/loopback URLs in production', async () => {
    process.env.NODE_ENV = 'production';
    (safeFetchExternalUrl as jest.Mock).mockRejectedValueOnce(
      new Error('Blocked private or loopback IP address')
    );

    await expect(
      imageProcessingService.applyEditsToImage(
        'http://127.0.0.1:8080/internal.png',
        { filter: 'grayscale' },
        'thumb-ssrf'
      )
    ).rejects.toThrow();

    expect(safeFetchExternalUrl).toHaveBeenCalledWith(
      'http://127.0.0.1:8080/internal.png',
      expect.any(Object)
    );
    expect(axios.get).not.toHaveBeenCalled();
  });

  it('ImageProcessingService.applyEditsToImage throws in production when Cloudinary is unavailable instead of writing to local disk', async () => {
    process.env.NODE_ENV = 'production';
    (safeFetchExternalUrl as jest.Mock).mockResolvedValueOnce({
      buffer: Buffer.from('remote-image-bytes'),
      contentType: 'image/png',
    });
    (getStorageService as jest.Mock).mockReturnValue({
      isAvailable: jest.fn().mockResolvedValue(false),
      uploadProcessedImage: jest.fn(),
    });

    await expect(
      imageProcessingService.applyEditsToImage(
        'https://res.cloudinary.com/demo/image/upload/v1/source.png',
        { filter: 'grayscale' },
        'thumb-no-disk'
      )
    ).rejects.toThrow();

    expect(safeFetchExternalUrl).toHaveBeenCalledWith(
      'https://res.cloudinary.com/demo/image/upload/v1/source.png',
      expect.any(Object)
    );
    expect(fs.writeFile).not.toHaveBeenCalled();
  });
});
