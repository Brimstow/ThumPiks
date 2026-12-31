jest.mock('sharp', () => jest.requireActual('sharp'));

const mockRequireUser = jest.fn();
const mockFalIsConfigured = jest.fn();
const mockFalRemoveBackground = jest.fn();
const mockSafeFetchBuffer = jest.fn();

jest.mock('../../../middleware/auth.middleware', () => ({
  requireUser: (...args: unknown[]) => mockRequireUser(...args),
}));

jest.mock('../thumbnail.shared', () => ({
  falService: {
    isConfigured: (...args: unknown[]) => mockFalIsConfigured(...args),
    removeBackground: (...args: unknown[]) => mockFalRemoveBackground(...args),
  },
}));

jest.mock('../../../utils/safe-fetch.util', () => {
  const actual = jest.requireActual('../../../utils/safe-fetch.util');
  return {
    ...actual,
    safeFetchBuffer: (...args: unknown[]) => mockSafeFetchBuffer(...args),
  };
});

import type { Response } from 'express';
import sharp from 'sharp';
import type { AuthRequest } from '../../../types/auth';
import {
  clearForegroundMatteCache,
  extractForegroundSubjectMatte,
} from '../foreground-matte.service';
import { extractDepthMatteForImage } from '../thumbnail-depth-matte.controller';

function makeMockRes() {
  const res = {
    statusCode: 200,
    body: undefined as unknown,
    status(code: number) {
      this.statusCode = code;
      return this;
    },
    json(payload: unknown) {
      this.body = payload;
      return this;
    },
  };
  return res as unknown as Response & {
    statusCode: number;
    body: Record<string, unknown>;
  };
}

describe('foreground-matte.service & depth-matte controller security hardening', () => {
  let tinyPng: Buffer;

  beforeAll(async () => {
    tinyPng = await sharp({
      create: {
        width: 16,
        height: 16,
        channels: 4,
        background: { r: 24, g: 120, b: 220, alpha: 1 },
      },
    })
      .png()
      .toBuffer();
  });

  beforeEach(() => {
    jest.clearAllMocks();
    clearForegroundMatteCache();
    mockRequireUser.mockReturnValue({ id: 'user-a' });
    mockFalIsConfigured.mockReturnValue(true);
    mockFalRemoveBackground.mockResolvedValue({
      imageUrl: `data:image/png;base64,${tinyPng.toString('base64')}`,
      model: 'fal-ai/birefnet/v2',
    });
  });

  it('isolates cached mattes by cacheScope (no cross-tenant cache sharing) and hits cache on repeat same-user call', async () => {
    const falRemoveBg = jest.fn(async () => ({
      imageUrl: `data:image/png;base64,${tinyPng.toString('base64')}`,
      model: 'fal-ai/birefnet/v2',
    }));

    const a1 = await extractForegroundSubjectMatte({
      basePlateBuffer: tinyPng,
      cacheScope: 'user-a',
      falRemoveBg,
    });
    expect(a1.cached).toBe(false);
    expect(falRemoveBg).toHaveBeenCalledTimes(1);

    const a2 = await extractForegroundSubjectMatte({
      basePlateBuffer: tinyPng,
      cacheScope: 'user-a',
      falRemoveBg,
    });
    expect(a2.cached).toBe(true);
    expect(a2.plateHash).toBe(a1.plateHash);
    expect(falRemoveBg).toHaveBeenCalledTimes(1);

    // Different tenant with identical image bytes must NOT reuse user-a's cached entry
    const b1 = await extractForegroundSubjectMatte({
      basePlateBuffer: tinyPng,
      cacheScope: 'user-b',
      falRemoveBg,
    });
    expect(b1.cached).toBe(false);
    expect(falRemoveBg).toHaveBeenCalledTimes(2);
  });

  it('coalesces concurrent in-flight calls for the same tenant + image into one Fal call', async () => {
    let release!: () => void;
    const gate = new Promise<void>(resolve => {
      release = resolve;
    });
    const falRemoveBg = jest.fn(async () => {
      await gate;
      return {
        imageUrl: `data:image/png;base64,${tinyPng.toString('base64')}`,
        model: 'fal-ai/birefnet/v2',
      };
    });

    const p1 = extractForegroundSubjectMatte({
      basePlateBuffer: tinyPng,
      cacheScope: 'user-coalesce',
      falRemoveBg,
    });
    const p2 = extractForegroundSubjectMatte({
      basePlateBuffer: tinyPng,
      cacheScope: 'user-coalesce',
      falRemoveBg,
    });

    await new Promise(r => setTimeout(r, 25));
    release();

    const [r1, r2] = await Promise.all([p1, p2]);
    expect(falRemoveBg).toHaveBeenCalledTimes(1);
    expect(r1.plateHash).toBe(r2.plateHash);
    expect([r1.cached, r2.cached].sort()).toEqual([false, true]);
  });

  it('clears in-flight entry on provider failure so subsequent retries succeed', async () => {
    const falRemoveBg = jest
      .fn()
      .mockRejectedValueOnce(new Error('Fal transient 503'))
      .mockResolvedValueOnce({
        imageUrl: `data:image/png;base64,${tinyPng.toString('base64')}`,
        model: 'fal-ai/birefnet/v2',
      });

    await expect(
      extractForegroundSubjectMatte({
        basePlateBuffer: tinyPng,
        cacheScope: 'user-retry',
        falRemoveBg,
      })
    ).rejects.toThrow('Fal transient 503');

    const recovered = await extractForegroundSubjectMatte({
      basePlateBuffer: tinyPng,
      cacheScope: 'user-retry',
      falRemoveBg,
    });
    expect(recovered.cached).toBe(false);
    expect(falRemoveBg).toHaveBeenCalledTimes(2);
  });

  it('rejects raw local /uploads/ paths on stateless POST /api/thumbnails/depth-matte', async () => {
    const req = {
      body: { imageUrl: '/uploads/victim-photo.png' },
    } as unknown as AuthRequest;
    const res = makeMockRes();

    await extractDepthMatteForImage(req, res);

    expect(res.statusCode).toBe(400);
    expect(res.body.code).toBe('INVALID_IMAGE_URL');
    expect(mockFalRemoveBackground).not.toHaveBeenCalled();
    expect(mockSafeFetchBuffer).not.toHaveBeenCalled();
  });

  it('rejects arbitrary external HTTPS URLs on stateless POST /api/thumbnails/depth-matte', async () => {
    const req = {
      body: { imageUrl: 'https://evil.example.com/photo.jpg' },
    } as unknown as AuthRequest;
    const res = makeMockRes();

    await extractDepthMatteForImage(req, res);

    expect(res.statusCode).toBe(400);
    expect(res.body.code).toBe('INVALID_IMAGE_URL');
    expect(mockFalRemoveBackground).not.toHaveBeenCalled();
    expect(mockSafeFetchBuffer).not.toHaveBeenCalled();
  });

  it('accepts bounded inline data:image/png URI (client-serialized local plate) and returns matte', async () => {
    const dataUri = `data:image/png;base64,${tinyPng.toString('base64')}`;
    const req = {
      body: { imageUrl: dataUri },
    } as unknown as AuthRequest;
    const res = makeMockRes();

    await extractDepthMatteForImage(req, res);

    expect(res.statusCode).toBe(200);
    expect(String(res.body.foregroundSubjectUrl)).toMatch(
      /^data:image\/png;base64,/
    );
    expect(mockFalRemoveBackground).toHaveBeenCalledTimes(1);
    expect(res.body.cached).toBe(false);
  });
});
