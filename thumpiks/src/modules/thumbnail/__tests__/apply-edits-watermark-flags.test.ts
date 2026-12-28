const mockGetThumbnailById = jest.fn();
const mockUpdateThumbnail = jest.fn();
const mockGetCurrentSubscription = jest.fn();
const mockConsumeWatermarkFreeExport = jest.fn();
const mockApplyEditsToImage = jest.fn();
const mockGetProcessedImageUrl = jest.fn();

jest.mock('../thumbnail.shared', () => ({
  getThumbnailService: jest.fn(() => ({
    getThumbnailById: (...args: unknown[]) => mockGetThumbnailById(...args),
    updateThumbnail: (...args: unknown[]) => mockUpdateThumbnail(...args),
  })),
  getPrisma: jest.fn(),
  getImageProcessingService: jest.fn(() => ({
    applyEditsToImage: (...args: unknown[]) => mockApplyEditsToImage(...args),
    getProcessedImageUrl: (...args: unknown[]) =>
      mockGetProcessedImageUrl(...args),
  })),
}));

jest.mock('../../subscription/subscription.service', () => ({
  getCurrentSubscription: (...args: unknown[]) =>
    mockGetCurrentSubscription(...args),
}));

jest.mock('../watermark.service', () => ({
  consumeWatermarkFreeExport: (...args: unknown[]) =>
    mockConsumeWatermarkFreeExport(...args),
  refundWatermarkFreeExport: jest.fn().mockResolvedValue(true),
  isCleanOriginalExpired: jest.fn(() => false),
}));

jest.mock('../../../middleware/auth.middleware', () => ({
  requireUser: jest.fn((req: { user?: { id: string } }) => req.user),
}));

jest.mock('../../../utils/logger', () => ({
  logger: {
    info: jest.fn(),
    warn: jest.fn(),
    error: jest.fn(),
    debug: jest.fn(),
  },
}));

import type { Response } from 'express';
import type { AuthRequest } from '../../../types/auth';
import { applyEdits } from '../thumbnail-sharing.controller';

function makeRes() {
  const res: Record<string, jest.Mock> = {};
  res.status = jest.fn().mockReturnValue(res);
  res.json = jest.fn().mockReturnValue(res);
  return res;
}

describe('applyEdits watermark flag hygiene', () => {
  const futureDate = new Date(Date.now() + 86_400_000);

  beforeEach(() => {
    jest.clearAllMocks();
    mockGetCurrentSubscription.mockResolvedValue({
      planType: 'free',
      status: 'active',
      periodEnd: futureDate,
    });
    mockConsumeWatermarkFreeExport.mockResolvedValue({
      success: true,
      remaining: 0,
    });
    mockApplyEditsToImage.mockResolvedValue('/tmp/processed.png');
    mockGetProcessedImageUrl.mockReturnValue(
      'https://res.cloudinary.com/demo/processed-clean.png'
    );
    mockUpdateThumbnail.mockImplementation(
      async (id: string, data: Record<string, unknown>) => ({
        id,
        userId: 'user-free',
        ...data,
      })
    );
  });

  it('clears surgicalEditWatermarked, surgicalEditWatermarkedEditCount, and plateWatermarked when watermarkFree writes a clean image', async () => {
    mockGetThumbnailById.mockResolvedValueOnce({
      id: 'thumb-wm-free',
      userId: 'user-free',
      imageUrl: 'https://res.cloudinary.com/demo/wm.png',
      originalImageUrl: 'https://res.cloudinary.com/demo/clean-orig.png',
      createdAt: new Date(),
      editCount: 1,
      parameters: {
        layered: true,
        plateWatermarked: true,
        surgicalEditWatermarked: true,
        surgicalEditWatermarkedEditCount: 1,
      },
    });

    const req = {
      user: { id: 'user-free' },
      params: { id: 'thumb-wm-free' },
      body: { edits: { brightness: 110 }, watermarkFree: true },
    } as unknown as AuthRequest;
    const res = makeRes();

    await applyEdits(req, res as unknown as Response);

    expect(res.status).toHaveBeenCalledWith(200);
    const updatedParams = mockUpdateThumbnail.mock.calls[0]?.[1]
      ?.parameters as Record<string, unknown>;
    expect(updatedParams.surgicalEditWatermarked).toBeUndefined();
    expect(updatedParams.surgicalEditWatermarkedEditCount).toBeUndefined();
    expect(updatedParams.plateWatermarked).toBeUndefined();
  });

  it('clears stale surgicalEditWatermarked and surgicalEditWatermarkedEditCount when applyEdits re-renders a watermarked image', async () => {
    mockGetThumbnailById.mockResolvedValueOnce({
      id: 'thumb-wm-edit',
      userId: 'user-free',
      imageUrl: 'https://res.cloudinary.com/demo/wm.png',
      originalImageUrl: null,
      createdAt: new Date(),
      editCount: 1,
      parameters: {
        layered: true,
        plateWatermarked: true,
        surgicalEditWatermarked: true,
        surgicalEditWatermarkedEditCount: 1,
      },
    });

    const req = {
      user: { id: 'user-free' },
      params: { id: 'thumb-wm-edit' },
      body: { edits: { brightness: 120 }, watermarkFree: false },
    } as unknown as AuthRequest;
    const res = makeRes();

    await applyEdits(req, res as unknown as Response);

    expect(res.status).toHaveBeenCalledWith(200);
    const updatedParams = mockUpdateThumbnail.mock.calls[0]?.[1]
      ?.parameters as Record<string, unknown>;
    expect(updatedParams.surgicalEditWatermarked).toBeUndefined();
    expect(updatedParams.surgicalEditWatermarkedEditCount).toBeUndefined();
    expect(updatedParams.plateWatermarked).toBe(true);
  });
});
