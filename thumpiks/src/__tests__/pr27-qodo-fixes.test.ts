/**
 * PR #27 Qodo Findings — Phase 1 (Red) Tests
 *
 * Covers all 6 Qodo review findings:
 * 1. 380868fb — Logout returns 503 without clearing cookies on DB revocation failure
 * 2. 52946564 — Public share-link image serving for legacy inline / backfilled rows
 * 3. a713011e — GET /api/thumbnails/:id not route-cached, private/no-store headers
 * 4. 3d139226 — Single-owner project cache invalidation without duplicate scans
 * 5. 5cbeeea1 — No secondary clean-original leaks for free-tier users
 * 6. 62641e9e — Untyped / application/octet-stream raster images in Brand Kit
 */

import fs from 'fs';
import path from 'path';
import jwt from 'jsonwebtoken';

const REFRESH_SECRET = 'test-pr27-qodo-refresh-secret-32chars!';
process.env.REFRESH_TOKEN_SECRET = REFRESH_SECRET;

const VALID_PNG_BYTES = Buffer.from([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d,
]);
const VALID_PNG_DATA_URI = `data:image/png;base64,${VALID_PNG_BYTES.toString('base64')}`;

const mockPrisma: any = {
  thumbnail: {
    findFirst: jest.fn(),
    findMany: jest.fn(),
    findUnique: jest.fn(),
    update: jest.fn(),
  },
  project: {
    create: jest.fn(),
    findUnique: jest.fn(),
    findFirst: jest.fn(),
    findMany: jest.fn().mockResolvedValue([]),
    update: jest.fn(),
    delete: jest.fn(),
  },
  subscription: {
    findMany: jest.fn(),
    findFirst: jest.fn(),
  },
  user: {
    findUnique: jest.fn(),
  },
  creditTransaction: { findMany: jest.fn().mockResolvedValue([]) },
  userAsset: { findMany: jest.fn().mockResolvedValue([]) },
  userUrlHistory: { findMany: jest.fn().mockResolvedValue([]) },
  visionAnalysis: { findMany: jest.fn().mockResolvedValue([]) },
  aBTest: { findMany: jest.fn().mockResolvedValue([]) },
  socialShare: { findMany: jest.fn().mockResolvedValue([]) },
  brandLogo: {
    findMany: jest.fn().mockResolvedValue([]),
    count: jest.fn().mockResolvedValue(0),
    create: jest.fn(),
    updateMany: jest.fn().mockResolvedValue({ count: 0 }),
  },
  brandColorPalette: { findMany: jest.fn().mockResolvedValue([]) },
  brandFont: { findMany: jest.fn().mockResolvedValue([]) },
  brandVoice: { findFirst: jest.fn().mockResolvedValue(null) },
  brandPhoto: {
    findMany: jest.fn().mockResolvedValue([]),
    create: jest.fn(),
  },
  brandGraphic: {
    findMany: jest.fn().mockResolvedValue([]),
    create: jest.fn(),
  },
  brandIcon: { findMany: jest.fn().mockResolvedValue([]) },
  brandStylePreset: { findMany: jest.fn().mockResolvedValue([]) },
  team: { findMany: jest.fn().mockResolvedValue([]) },
  teamMember: { findMany: jest.fn().mockResolvedValue([]) },
  template: { findMany: jest.fn().mockResolvedValue([]) },
  userNotification: { findMany: jest.fn().mockResolvedValue([]) },
};

jest.mock('../utils/prisma-factory', () => ({
  getPrisma: jest.fn(() => mockPrisma),
}));

jest.mock('../utils/logger', () => ({
  logger: {
    info: jest.fn(),
    warn: jest.fn(),
    error: jest.fn(),
    debug: jest.fn(),
    security: jest.fn(),
  },
}));

const mockAuthLogout = jest.fn();
const mockClearAuthCookies = jest.fn();

jest.mock('../modules/auth/auth.service', () => ({
  AuthService: jest.fn().mockImplementation(() => ({
    logout: (...args: unknown[]) => mockAuthLogout(...args),
  })),
}));

jest.mock('../modules/auth/auth-cookies.util', () => ({
  clearAuthCookies: (...args: unknown[]) => mockClearAuthCookies(...args),
  setAuthCookies: jest.fn(),
}));

const mockCache = {
  isEnabled: jest.fn(() => true),
  get: jest.fn(),
  set: jest.fn(),
  del: jest.fn().mockResolvedValue(undefined),
  delPattern: jest.fn().mockResolvedValue(undefined),
  getOrSet: jest.fn((_k: string, fn: () => Promise<unknown>) => fn()),
};

jest.mock('../services/cache.service', () => ({
  CacheService: {
    getInstance: jest.fn(() => mockCache),
  },
  CacheKeys: {
    userProjects: (id: string) => `projects:user:${id}`,
    userThumbnails: (id: string) => `thumbnails:user:${id}`,
    socialShares: (id: string) => `social:${id}`,
  },
  CacheTTL: {
    SHORT: 60,
    MEDIUM: 300,
    LONG: 600,
  },
}));

const mockSafeFetchExternalUrl = jest.fn();
class MockSafeUrlError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'SafeUrlError';
  }
}

jest.mock('../utils/safe-fetch.util', () => ({
  safeFetchExternalUrl: (...args: unknown[]) =>
    mockSafeFetchExternalUrl(...args),
  assertSafeExternalUrl: jest.fn(),
  SafeUrlError: MockSafeUrlError,
}));

const mockUploadFromBuffer = jest.fn().mockResolvedValue({
  secureUrl: 'https://res.cloudinary.com/demo/brand.png',
  publicId: 'brand-pub-1',
});

jest.mock('../modules/storage/cloudinary.provider', () => ({
  getCloudinaryProvider: jest.fn(() => ({
    uploadFromBuffer: (...args: unknown[]) => mockUploadFromBuffer(...args),
    uploadFromUrl: jest.fn(),
  })),
}));

const mockGetCurrentSubscription = jest.fn();
jest.mock('../modules/subscription/subscription.service', () => ({
  getCurrentSubscription: (...args: unknown[]) =>
    mockGetCurrentSubscription(...args),
}));

const mockApplyEditsToImage = jest.fn();
const mockGetProcessedImageUrl = jest.fn((...args: unknown[]) =>
  String(args[0])
);

const mockThumbnailServiceInstance = {
  getThumbnailById: jest.fn(),
  updateThumbnail: jest.fn(),
  restoreThumbnail: jest.fn(),
  hardDeleteThumbnail: jest.fn(),
  getDeletedThumbnails: jest.fn(),
};

jest.mock('../modules/thumbnail/thumbnail.shared', () => ({
  getThumbnailService: jest.fn(() => mockThumbnailServiceInstance),
  getPrisma: jest.fn(() => mockPrisma),
  getImageProcessingService: jest.fn(() => ({
    applyEditsToImage: (...args: unknown[]) => mockApplyEditsToImage(...args),
    getProcessedImageUrl: (...args: unknown[]) =>
      mockGetProcessedImageUrl(...args),
  })),
}));

jest.mock('../modules/thumbnail/watermark.service', () => ({
  shouldApplyWatermark: (plan: string) => plan === 'free',
  consumeWatermarkFreeExport: jest.fn().mockResolvedValue({
    success: true,
    remaining: 0,
  }),
  refundWatermarkFreeExport: jest.fn().mockResolvedValue(true),
  isCleanOriginalExpired: jest.fn(() => false),
  getWatermarkFreeStatus: jest.fn().mockResolvedValue({
    remaining: 1,
    total: 1,
  }),
  cleanupExpiredOriginals: jest.fn().mockResolvedValue(0),
}));

import { logout } from '../modules/auth/auth.controller';
import * as thumbnailSharingController from '../modules/thumbnail/thumbnail-sharing.controller';
import {
  getThumbnailById,
  updateThumbnail,
  restoreThumbnail,
  hardDeleteThumbnail,
} from '../modules/thumbnail/thumbnail-crud.controller';
import { ThumbnailService } from '../modules/thumbnail/thumbnail.service';
import { ProjectService } from '../modules/project/project.service';
import { exportUserData } from '../modules/user/data-export.service';
import { BrandKitService } from '../modules/brand-kit/brand-kit.service';

const SRC_ROOT = path.resolve(__dirname, '..');

function makeRes() {
  const headers: Record<string, string> = {};
  const res: any = {
    _headers: headers,
    status: jest.fn().mockReturnThis(),
    json: jest.fn().mockReturnThis(),
    send: jest.fn().mockReturnThis(),
    redirect: jest.fn().mockReturnThis(),
    end: jest.fn().mockReturnThis(),
    clearCookie: jest.fn().mockReturnThis(),
    set: jest.fn((keyOrObj: string | Record<string, string>, val?: string) => {
      if (typeof keyOrObj === 'string' && val !== undefined) {
        headers[keyOrObj] = val;
      } else if (typeof keyOrObj === 'object' && keyOrObj !== null) {
        Object.assign(headers, keyOrObj);
      }
      return res;
    }),
  };
  return res;
}

describe('Qodo #1 (380868fb): Logout returns 503 without clearing cookies on DB failure', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    mockAuthLogout.mockResolvedValue(undefined);
  });

  it('returns 503 with SESSION_REVOCATION_FAILED and does NOT clear cookies when authService.logout throws', async () => {
    mockAuthLogout.mockRejectedValueOnce(new Error('DB connection lost'));
    const req = {
      user: { id: 'u-1', sessionId: 'sess-1' },
      cookies: {},
    } as any;
    const res = makeRes();

    await logout(req, res);

    expect(res.status).toHaveBeenCalledWith(503);
    expect(res.json).toHaveBeenCalledWith({
      success: false,
      code: 'SESSION_REVOCATION_FAILED',
      error: expect.any(String),
    });
    expect(mockClearAuthCookies).not.toHaveBeenCalled();
    expect(res.clearCookie).not.toHaveBeenCalled();
  });

  it('clears cookies and returns 200 when authService.logout succeeds', async () => {
    const refresh = jwt.sign(
      { userId: 'u-2', sessionId: 'sess-2' },
      REFRESH_SECRET,
      { expiresIn: 60 }
    );
    const req = { user: undefined, cookies: { refreshToken: refresh } } as any;
    const res = makeRes();

    await logout(req, res);

    expect(mockAuthLogout).toHaveBeenCalledWith('u-2', 'sess-2');
    expect(mockClearAuthCookies).toHaveBeenCalledWith(res);
    expect(res.status).toHaveBeenCalledWith(200);
    expect(res.json).toHaveBeenCalledWith(
      expect.objectContaining({ success: true, message: expect.any(String) })
    );
  });

  it('clears cookies and returns 200 idempotently when no valid/parsable token is present', async () => {
    const req = { user: undefined, cookies: {} } as any;
    const res = makeRes();

    await logout(req, res);

    expect(mockAuthLogout).not.toHaveBeenCalled();
    expect(mockClearAuthCookies).toHaveBeenCalledWith(res);
    expect(res.status).toHaveBeenCalledWith(200);
    expect(res.json).toHaveBeenCalledWith(
      expect.objectContaining({ success: true, message: expect.any(String) })
    );
  });
});

describe('Qodo #2 (52946564): Public share-link image serving for legacy/backfilled rows', () => {
  beforeEach(() => {
    jest.clearAllMocks();
  });

  it('mounts GET /share/:token/image on thumbnail.public.routes.ts', () => {
    const content = fs.readFileSync(
      path.join(SRC_ROOT, 'modules', 'thumbnail', 'thumbnail.public.routes.ts'),
      'utf8'
    );
    expect(content).toMatch(/router\.get\(\s*['"]\/share\/:token\/image['"]/);
  });

  it('rewrites inline data URI to /api/thumbnails/share/:token/image (with ?v=editCount)', async () => {
    mockPrisma.thumbnail.findFirst.mockResolvedValue({
      id: 't-inline',
      title: 'Inline Share',
      imageUrl: VALID_PNG_DATA_URI,
      displayImageUrl: null,
      editCount: 3,
      prompt: 'Prompt',
      createdAt: new Date('2026-12-01T00:00:00Z'),
      parameters: { shareToken: 'tok/abc' },
      User: { name: 'Creator' },
    });

    const req = { params: { token: 'tok/abc' } } as any;
    const res = makeRes();

    await thumbnailSharingController.accessSharedThumbnail(req, res);

    const body = res.json.mock.calls[0]?.[0];
    expect(body.thumbnail.imageUrl).toBe(
      `/api/thumbnails/share/${encodeURIComponent('tok/abc')}/image?v=3`
    );
  });

  it('rewrites backfilled /api/thumbnails/:id/image displayImageUrl to /api/thumbnails/share/:token/image', async () => {
    mockPrisma.thumbnail.findFirst.mockResolvedValue({
      id: 't-backfilled',
      title: 'Backfilled Share',
      imageUrl: VALID_PNG_DATA_URI,
      displayImageUrl: '/api/thumbnails/t-backfilled/image',
      editCount: 0,
      prompt: 'Prompt',
      createdAt: new Date('2026-12-01T00:00:00Z'),
      parameters: { shareToken: 'tok-backfill' },
      User: { name: 'Creator' },
    });

    const req = { params: { token: 'tok-backfill' } } as any;
    const res = makeRes();

    await thumbnailSharingController.accessSharedThumbnail(req, res);

    const body = res.json.mock.calls[0]?.[0];
    expect(body.thumbnail.imageUrl).toBe(
      '/api/thumbnails/share/tok-backfill/image'
    );
  });

  it('preserves allowlisted Cloudinary HTTPS URL verbatim in accessSharedThumbnail', async () => {
    const cloudUrl = 'https://res.cloudinary.com/demo/image/upload/v1/wm.png';
    mockPrisma.thumbnail.findFirst.mockResolvedValue({
      id: 't-cloud',
      title: 'Cloud Share',
      imageUrl: cloudUrl,
      displayImageUrl: cloudUrl,
      editCount: 2,
      prompt: 'Prompt',
      createdAt: new Date('2026-12-01T00:00:00Z'),
      parameters: { shareToken: 'tok-cloud' },
      User: { name: 'Creator' },
    });

    const req = { params: { token: 'tok-cloud' } } as any;
    const res = makeRes();

    await thumbnailSharingController.accessSharedThumbnail(req, res);

    const body = res.json.mock.calls[0]?.[0];
    expect(body.thumbnail.imageUrl).toBe(cloudUrl);
  });

  it('accessSharedThumbnailImage serves valid PNG inline data URI with strict security headers', async () => {
    const handler = (thumbnailSharingController as any)
      .accessSharedThumbnailImage;
    expect(typeof handler).toBe('function');

    mockPrisma.thumbnail.findFirst.mockResolvedValue({
      id: 't-inline',
      imageUrl: VALID_PNG_DATA_URI,
      displayImageUrl: null,
      editCount: 0,
      parameters: { shareToken: 'tok-png' },
    });

    const req = { params: { token: 'tok-png' } } as any;
    const res = makeRes();

    await handler(req, res);

    expect(res.status).toHaveBeenCalledWith(200);
    expect(res._headers['Content-Type']).toBe('image/png');
    expect(res._headers['Cache-Control']).toBe('private, no-store');
    expect(res._headers['Referrer-Policy']).toBe('no-referrer');
    expect(res._headers['X-Content-Type-Options']).toBe('nosniff');
    expect(res._headers['Content-Security-Policy']).toBe(
      "default-src 'none'; sandbox"
    );
    expect(res._headers['Cross-Origin-Resource-Policy']).toBe('cross-origin');
    expect(res._headers['Content-Disposition']).toBe('inline');
    expect(res.send).toHaveBeenCalledWith(VALID_PNG_BYTES);
  });

  it('accessSharedThumbnailImage redirects 302 for allowlisted Cloudinary URL and returns 404 for non-allowlisted external URL', async () => {
    const handler = (thumbnailSharingController as any)
      .accessSharedThumbnailImage;
    expect(typeof handler).toBe('function');

    const cloudUrl = 'https://res.cloudinary.com/demo/image/upload/v1/ok.png';
    mockPrisma.thumbnail.findFirst.mockResolvedValueOnce({
      id: 't-cloud',
      imageUrl: cloudUrl,
      displayImageUrl: cloudUrl,
      parameters: { shareToken: 'tok-c' },
    });

    const resOk = makeRes();
    await handler({ params: { token: 'tok-c' } } as any, resOk);
    expect(resOk.redirect).toHaveBeenCalledWith(302, cloudUrl);
    expect(resOk._headers['Cache-Control']).toBe('private, no-store');
    expect(resOk._headers['Referrer-Policy']).toBe('no-referrer');

    mockPrisma.thumbnail.findFirst.mockResolvedValueOnce({
      id: 't-evil',
      imageUrl: 'https://evil.example.com/pixel.png',
      displayImageUrl: 'https://evil.example.com/pixel.png',
      parameters: { shareToken: 'tok-evil' },
    });

    const resEvil = makeRes();
    await handler({ params: { token: 'tok-evil' } } as any, resEvil);
    expect(resEvil.status).toHaveBeenCalledWith(404);
    expect(resEvil.redirect).not.toHaveBeenCalled();
  });

  it('accessSharedThumbnailImage returns 404 for unknown token, 410 for expired token, and 415 for SVG/malformed data URI', async () => {
    const handler = (thumbnailSharingController as any)
      .accessSharedThumbnailImage;
    expect(typeof handler).toBe('function');

    // 404 unknown
    mockPrisma.thumbnail.findFirst.mockResolvedValueOnce(null);
    const res404 = makeRes();
    await handler({ params: { token: 'missing' } } as any, res404);
    expect(res404.status).toHaveBeenCalledWith(404);

    // 410 expired
    mockPrisma.thumbnail.findFirst.mockResolvedValueOnce({
      id: 't-exp',
      imageUrl: VALID_PNG_DATA_URI,
      parameters: {
        shareToken: 'exp',
        shareExpiresAt: '2020-01-01T00:00:00Z',
      },
    });
    const res410 = makeRes();
    await handler({ params: { token: 'exp' } } as any, res410);
    expect(res410.status).toHaveBeenCalledWith(410);

    // 415 SVG data URI
    mockPrisma.thumbnail.findFirst.mockResolvedValueOnce({
      id: 't-svg',
      imageUrl: `data:image/svg+xml;base64,${Buffer.from('<svg onload="alert(1)"/>').toString('base64')}`,
      parameters: { shareToken: 'svg' },
    });
    const res415 = makeRes();
    await handler({ params: { token: 'svg' } } as any, res415);
    expect(res415.status).toHaveBeenCalledWith(415);
  });
});

describe('Qodo #3 (a713011e): GET /api/thumbnails/:id not route-cached', () => {
  beforeEach(() => {
    jest.clearAllMocks();
  });

  it('thumbnail.routes.ts does NOT mount cacheMiddleware on GET /:id', () => {
    const content = fs.readFileSync(
      path.join(SRC_ROOT, 'modules', 'thumbnail', 'thumbnail.routes.ts'),
      'utf8'
    );
    const idx = content.indexOf("router.get('/:id'");
    expect(idx).toBeGreaterThan(-1);
    const snippet = content.slice(idx, idx + 120);
    expect(snippet).not.toContain('cacheMiddleware');
  });

  it('getThumbnailById sets Cache-Control: private, no-store and reflects immediate plan downgrade and upgrade', async () => {
    const fullRow = {
      id: 't-plan',
      userId: 'u-plan',
      imageUrl: 'https://res.cloudinary.com/demo/wm.png',
      originalImageUrl: 'https://res.cloudinary.com/demo/clean.png',
      originalPublicId: 'originals/clean',
    };
    mockThumbnailServiceInstance.getThumbnailById.mockResolvedValue(fullRow);

    // Paid -> Free downgrade
    mockGetCurrentSubscription.mockResolvedValueOnce({ planType: 'free' });
    const resFree = makeRes();
    await getThumbnailById(
      { user: { id: 'u-plan' }, params: { id: 't-plan' } } as any,
      resFree
    );
    expect(resFree._headers['Cache-Control']).toBe('private, no-store');
    expect(resFree.json.mock.calls[0]?.[0].thumbnail).not.toHaveProperty(
      'originalImageUrl'
    );
    expect(resFree.json.mock.calls[0]?.[0].thumbnail).not.toHaveProperty(
      'originalPublicId'
    );

    // Free -> Paid upgrade
    mockGetCurrentSubscription.mockResolvedValueOnce({ planType: 'pro' });
    const resPaid = makeRes();
    await getThumbnailById(
      { user: { id: 'u-plan' }, params: { id: 't-plan' } } as any,
      resPaid
    );
    expect(resPaid._headers['Cache-Control']).toBe('private, no-store');
    expect(resPaid.json.mock.calls[0]?.[0].thumbnail.originalImageUrl).toBe(
      fullRow.originalImageUrl
    );
  });
});

describe('Qodo #4 (3d139226): Single-owner project cache invalidation without duplicate scans', () => {
  beforeEach(() => {
    jest.clearAllMocks();
  });

  it('project.routes.ts mutation routes do NOT mount invalidateCacheMiddleware', () => {
    const content = fs.readFileSync(
      path.join(SRC_ROOT, 'modules', 'project', 'project.routes.ts'),
      'utf8'
    );
    expect(content).not.toContain('invalidateCacheMiddleware');
  });

  it('ProjectService mutations invalidate projects:user:<id>* once and do NOT call delPattern for api:v1:u:...:/api/projects*', async () => {
    const service = new ProjectService();

    // createProject
    mockPrisma.project.create.mockResolvedValue({
      id: 'p-1',
      userId: 'u-1',
      name: 'New',
    });
    await service.createProject({ name: 'New', userId: 'u-1' });
    const createPatterns = mockCache.delPattern.mock.calls.map(
      (c: any[]) => c[0]
    );
    expect(
      createPatterns.filter((p: string) => p === 'projects:user:u-1*')
    ).toHaveLength(1);
    expect(createPatterns.some((p: string) => p.includes('api:v1:u:'))).toBe(
      false
    );

    // updateProject
    jest.clearAllMocks();
    mockPrisma.project.findUnique.mockResolvedValue({
      id: 'p-1',
      userId: 'u-1',
      name: 'Old',
    });
    mockPrisma.project.update.mockResolvedValue({
      id: 'p-1',
      userId: 'u-1',
      name: 'Updated',
    });
    await service.updateProject('p-1', { name: 'Updated' });
    const updatePatterns = mockCache.delPattern.mock.calls.map(
      (c: any[]) => c[0]
    );
    expect(
      updatePatterns.filter((p: string) => p === 'projects:user:u-1*')
    ).toHaveLength(1);
    expect(updatePatterns.some((p: string) => p.includes('api:v1:u:'))).toBe(
      false
    );

    // duplicateProject
    jest.clearAllMocks();
    mockPrisma.project.findUnique.mockResolvedValue({
      id: 'p-1',
      userId: 'u-1',
      name: 'Orig',
      description: null,
      parentProjectId: null,
      folderType: 'general',
    });
    mockPrisma.project.create.mockResolvedValue({
      id: 'p-2',
      userId: 'u-1',
      name: 'Orig (Copy)',
    });
    await service.duplicateProject('p-1', 'u-1');
    const dupPatterns = mockCache.delPattern.mock.calls.map((c: any[]) => c[0]);
    expect(
      dupPatterns.filter((p: string) => p === 'projects:user:u-1*')
    ).toHaveLength(1);
    expect(dupPatterns.some((p: string) => p.includes('api:v1:u:'))).toBe(
      false
    );

    // archiveProject
    jest.clearAllMocks();
    mockPrisma.project.findUnique.mockResolvedValue({ userId: 'u-1' });
    mockPrisma.project.update.mockResolvedValue({
      id: 'p-1',
      isArchived: true,
    });
    await service.archiveProject('p-1', 'u-1');
    const archPatterns = mockCache.delPattern.mock.calls.map(
      (c: any[]) => c[0]
    );
    expect(
      archPatterns.filter((p: string) => p === 'projects:user:u-1*')
    ).toHaveLength(1);
    expect(archPatterns.some((p: string) => p.includes('api:v1:u:'))).toBe(
      false
    );

    // unarchiveProject
    jest.clearAllMocks();
    mockPrisma.project.findUnique.mockResolvedValue({ userId: 'u-1' });
    mockPrisma.project.update.mockResolvedValue({
      id: 'p-1',
      isArchived: false,
    });
    await service.unarchiveProject('p-1', 'u-1');
    const unarchPatterns = mockCache.delPattern.mock.calls.map(
      (c: any[]) => c[0]
    );
    expect(
      unarchPatterns.filter((p: string) => p === 'projects:user:u-1*')
    ).toHaveLength(1);
    expect(unarchPatterns.some((p: string) => p.includes('api:v1:u:'))).toBe(
      false
    );

    // setFeaturedThumbnail
    jest.clearAllMocks();
    mockPrisma.thumbnail.findUnique.mockResolvedValue({
      id: 't-1',
      projectId: 'p-1',
    });
    mockPrisma.project.update.mockResolvedValue({
      id: 'p-1',
      featuredThumbnailId: 't-1',
    });
    mockPrisma.project.findUnique.mockResolvedValue({ userId: 'u-1' });
    await service.setFeaturedThumbnail('p-1', 't-1');
    const featPatterns = mockCache.delPattern.mock.calls.map(
      (c: any[]) => c[0]
    );
    expect(
      featPatterns.filter((p: string) => p === 'projects:user:u-1*')
    ).toHaveLength(1);
    expect(featPatterns.some((p: string) => p.includes('api:v1:u:'))).toBe(
      false
    );
  });
});

describe('Qodo #5 (5cbeeea1): No secondary clean-original leaks for free-tier users', () => {
  beforeEach(() => {
    jest.clearAllMocks();
  });

  it('ThumbnailService.getThumbnailsByUser omits imageUrl, originalImageUrl, and originalPublicId', async () => {
    const service = new ThumbnailService();
    mockPrisma.thumbnail.findMany.mockResolvedValue([
      {
        id: 't-1',
        userId: 'u-free',
        displayImageUrl: 'https://res.cloudinary.com/demo/wm.png',
        originalPublicId: 'originals/should-be-stripped',
        editCount: 0,
      },
    ]);

    const rows = await service.getThumbnailsByUser('u-free');

    expect(mockPrisma.thumbnail.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        omit: expect.objectContaining({
          imageUrl: true,
          originalImageUrl: true,
          originalPublicId: true,
        }),
      })
    );
    expect(rows[0]).not.toHaveProperty('originalPublicId');
  });

  it('ThumbnailService.getDeletedThumbnails omits imageUrl, originalImageUrl, originalPublicId and normalizes imageUrl', async () => {
    const service = new ThumbnailService();
    mockPrisma.thumbnail.findMany.mockResolvedValue([
      {
        id: 't-del',
        userId: 'u-free',
        displayImageUrl: null,
        editCount: 2,
        deletedAt: new Date(),
      },
    ]);

    const rows = await service.getDeletedThumbnails('u-free');

    expect(mockPrisma.thumbnail.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        omit: expect.objectContaining({
          imageUrl: true,
          originalImageUrl: true,
          originalPublicId: true,
        }),
      })
    );
    expect(rows[0]?.imageUrl).toBe('/api/thumbnails/t-del/image?v=2');
  });

  it('ProjectService.getProjectById omits originalImageUrl and originalPublicId on nested thumbnails', async () => {
    const service = new ProjectService();
    mockPrisma.project.findUnique.mockResolvedValue({
      id: 'p-1',
      userId: 'u-free',
    });

    await service.getProjectById('p-1');

    expect(mockPrisma.project.findUnique).toHaveBeenCalledWith(
      expect.objectContaining({
        include: expect.objectContaining({
          Thumbnail_Project_featuredThumbnailIdToThumbnail: {
            omit: { originalImageUrl: true, originalPublicId: true },
          },
          Thumbnail_Thumbnail_projectIdToProject: expect.objectContaining({
            omit: { originalImageUrl: true, originalPublicId: true },
          }),
        }),
      })
    );
  });

  it('exportUserData strips originalImageUrl for free/cancelled users and keeps it for active paid users', async () => {
    const baseUser = {
      id: 'u-exp',
      email: 'exp@example.com',
      username: 'expuser',
      name: 'Exp',
      avatarUrl: null,
      isVerified: true,
      displayPreference: 'name',
      settings: null,
      createdAt: new Date(),
      updatedAt: new Date(),
      lastLoginAt: new Date(),
      isActive: true,
      youtubeChannelId: null,
      youtubeConnectedAt: null,
      marketingEmails: true,
      productUpdates: true,
      securityAlerts: true,
      weeklyDigest: false,
      emailUnsubscribedAt: null,
    };
    const thumbRow = {
      id: 't-exp',
      title: 'T',
      imageUrl: 'https://res.cloudinary.com/demo/wm.png',
      originalImageUrl: 'https://res.cloudinary.com/demo/clean.png',
      prompt: 'p',
      parameters: {},
      projectId: 'p-1',
      createdAt: new Date(),
    };

    // Free user (no paid sub)
    mockPrisma.user.findUnique.mockResolvedValueOnce(baseUser);
    mockPrisma.subscription.findMany.mockResolvedValueOnce([
      { planType: 'free', status: 'active' },
    ]);
    mockPrisma.thumbnail.findMany.mockResolvedValueOnce([thumbRow]);
    const freeExport = await exportUserData('u-exp');
    expect(freeExport.thumbnails[0]).not.toHaveProperty('originalImageUrl');

    // Cancelled paid user
    mockPrisma.user.findUnique.mockResolvedValueOnce(baseUser);
    mockPrisma.subscription.findMany.mockResolvedValueOnce([
      { planType: 'pro', status: 'cancelled' },
    ]);
    mockPrisma.thumbnail.findMany.mockResolvedValueOnce([thumbRow]);
    const cancelledExport = await exportUserData('u-exp');
    expect(cancelledExport.thumbnails[0]).not.toHaveProperty(
      'originalImageUrl'
    );

    // Active paid user
    mockPrisma.user.findUnique.mockResolvedValueOnce(baseUser);
    mockPrisma.subscription.findMany.mockResolvedValueOnce([
      { planType: 'pro', status: 'active' },
    ]);
    mockPrisma.thumbnail.findMany.mockResolvedValueOnce([thumbRow]);
    const paidExport = await exportUserData('u-exp');
    expect(paidExport.thumbnails[0]?.originalImageUrl).toBe(
      thumbRow.originalImageUrl
    );
  });

  it('updateThumbnail, restoreThumbnail, hardDeleteThumbnail, and applyEdits strip originalImageUrl/originalPublicId for free users', async () => {
    const leakyRow = {
      id: 't-leak',
      userId: 'u-free',
      projectId: 'p-1',
      imageUrl: 'https://res.cloudinary.com/demo/wm.png',
      originalImageUrl: 'https://res.cloudinary.com/demo/clean.png',
      originalPublicId: 'originals/secret',
      parameters: {},
      deletedAt: new Date(),
      createdAt: new Date(),
    };

    mockGetCurrentSubscription.mockResolvedValue({ planType: 'free' });
    mockThumbnailServiceInstance.getThumbnailById.mockResolvedValue(leakyRow);
    mockThumbnailServiceInstance.updateThumbnail.mockResolvedValue(leakyRow);
    mockThumbnailServiceInstance.restoreThumbnail.mockResolvedValue(leakyRow);
    mockThumbnailServiceInstance.hardDeleteThumbnail.mockResolvedValue(
      leakyRow
    );
    mockApplyEditsToImage.mockResolvedValue(
      'https://res.cloudinary.com/demo/edited.png'
    );

    // updateThumbnail
    const resUpd = makeRes();
    await updateThumbnail(
      {
        user: { id: 'u-free' },
        params: { id: 't-leak' },
        body: { title: 'New' },
      } as any,
      resUpd
    );
    expect(resUpd.json.mock.calls[0]?.[0].thumbnail).not.toHaveProperty(
      'originalImageUrl'
    );
    expect(resUpd.json.mock.calls[0]?.[0].thumbnail).not.toHaveProperty(
      'originalPublicId'
    );

    // restoreThumbnail
    const resRest = makeRes();
    await restoreThumbnail(
      { user: { id: 'u-free' }, params: { id: 't-leak' } } as any,
      resRest
    );
    expect(resRest.json.mock.calls[0]?.[0].thumbnail).not.toHaveProperty(
      'originalImageUrl'
    );
    expect(resRest.json.mock.calls[0]?.[0].thumbnail).not.toHaveProperty(
      'originalPublicId'
    );

    // hardDeleteThumbnail
    const resHard = makeRes();
    await hardDeleteThumbnail(
      { user: { id: 'u-free' }, params: { id: 't-leak' } } as any,
      resHard
    );
    expect(resHard.json.mock.calls[0]?.[0].thumbnail).not.toHaveProperty(
      'originalImageUrl'
    );
    expect(resHard.json.mock.calls[0]?.[0].thumbnail).not.toHaveProperty(
      'originalPublicId'
    );

    // applyEdits
    const resEdit = makeRes();
    await thumbnailSharingController.applyEdits(
      {
        user: { id: 'u-free' },
        params: { id: 't-leak' },
        body: { edits: { filter: 'grayscale' } },
      } as any,
      resEdit
    );
    expect(resEdit.json.mock.calls[0]?.[0].thumbnail).not.toHaveProperty(
      'originalImageUrl'
    );
    expect(resEdit.json.mock.calls[0]?.[0].thumbnail).not.toHaveProperty(
      'originalPublicId'
    );
  });
});

describe('Qodo #6 (62641e9e): Brand Kit untyped / octet-stream raster image validation', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    mockPrisma.brandLogo.create.mockResolvedValue({ id: 'l-1' });
    mockPrisma.brandPhoto.create.mockResolvedValue({ id: 'ph-1' });
    mockPrisma.brandGraphic.create.mockResolvedValue({ id: 'g-1' });
  });

  it('addLogo, addPhoto, addGraphic accept valid PNG bytes with application/octet-stream or empty Content-Type', async () => {
    const service = new BrandKitService();

    mockSafeFetchExternalUrl.mockResolvedValueOnce({
      buffer: VALID_PNG_BYTES,
      contentType: 'application/octet-stream',
    });
    await service.addLogo({
      userId: 'u-1',
      name: 'Logo',
      variant: 'full',
      isPrimary: false,
      fileType: 'png',
      imageUrl: 'https://example.com/logo.png',
    });
    expect(mockUploadFromBuffer).toHaveBeenCalledTimes(1);

    mockSafeFetchExternalUrl.mockResolvedValueOnce({
      buffer: VALID_PNG_BYTES,
      contentType: '',
    });
    await service.addPhoto({
      userId: 'u-1',
      name: 'Photo',
      category: 'headshot',
      tags: [],
      imageUrl: 'https://example.com/photo.png',
    });
    expect(mockUploadFromBuffer).toHaveBeenCalledTimes(2);

    mockSafeFetchExternalUrl.mockResolvedValueOnce({
      buffer: VALID_PNG_BYTES,
      contentType: 'application/octet-stream',
    });
    await service.addGraphic({
      userId: 'u-1',
      name: 'Graphic',
      type: 'badge',
      imageUrl: 'https://example.com/graphic.png',
    });
    expect(mockUploadFromBuffer).toHaveBeenCalledTimes(3);
  });

  it('rejects explicit image/svg+xml and text/html even when PNG magic bytes are prepended', async () => {
    const service = new BrandKitService();

    mockSafeFetchExternalUrl.mockResolvedValueOnce({
      buffer: VALID_PNG_BYTES,
      contentType: 'image/svg+xml',
    });
    await expect(
      service.addLogo({
        userId: 'u-1',
        name: 'SvgLogo',
        variant: 'full',
        isPrimary: false,
        fileType: 'png',
        imageUrl: 'https://example.com/evil.svg',
      })
    ).rejects.toThrow(MockSafeUrlError);

    mockSafeFetchExternalUrl.mockResolvedValueOnce({
      buffer: VALID_PNG_BYTES,
      contentType: 'text/html',
    });
    await expect(
      service.addPhoto({
        userId: 'u-1',
        name: 'HtmlPhoto',
        category: 'other',
        tags: [],
        imageUrl: 'https://example.com/page.html',
      })
    ).rejects.toThrow(MockSafeUrlError);
  });

  it('rejects declared image/png whose bytes fail magic-byte detection', async () => {
    const service = new BrandKitService();

    mockSafeFetchExternalUrl.mockResolvedValueOnce({
      buffer: Buffer.from('<svg></svg>'),
      contentType: 'image/png',
    });
    await expect(
      service.addGraphic({
        userId: 'u-1',
        name: 'FakePng',
        type: 'icon',
        imageUrl: 'https://example.com/fake.png',
      })
    ).rejects.toThrow(MockSafeUrlError);
  });
});
