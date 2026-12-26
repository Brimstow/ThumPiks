/**
 * PR #27 Track B Red Tests: H-1, /api/admin/reviews, M-2, M-3, H-6, H-3, M-5
 */

import fs from 'fs';
import path from 'path';
import jwt from 'jsonwebtoken';

const REFRESH_SECRET = 'test-pr27-refresh-secret-32-chars-min!!';
process.env.REFRESH_TOKEN_SECRET = REFRESH_SECRET;

const mockPrisma: any = {
  thumbnail: {
    findFirst: jest.fn(),
  },
  brandLogo: {
    count: jest.fn().mockResolvedValue(0),
    create: jest.fn(),
    findMany: jest.fn().mockResolvedValue([]),
  },
  brandPhoto: {
    create: jest.fn(),
  },
  brandGraphic: {
    create: jest.fn(),
  },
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

const mockSafeFetchExternalUrl = jest.fn();
const mockAssertSafeExternalUrl = jest.fn();
class MockSafeUrlError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'SafeUrlError';
  }
}

jest.mock('../utils/safe-fetch.util', () => ({
  safeFetchExternalUrl: (...args: unknown[]) =>
    mockSafeFetchExternalUrl(...args),
  assertSafeExternalUrl: (...args: unknown[]) =>
    mockAssertSafeExternalUrl(...args),
  SafeUrlError: MockSafeUrlError,
}));

const mockUploadFromUrl = jest.fn();
const mockUploadFromBuffer = jest.fn().mockResolvedValue({
  secureUrl: 'https://res.cloudinary.com/demo/uploaded.png',
  publicId: 'pub-1',
});
jest.mock('../modules/storage/cloudinary.provider', () => ({
  getCloudinaryProvider: jest.fn(() => ({
    uploadFromUrl: (...args: unknown[]) => mockUploadFromUrl(...args),
    uploadFromBuffer: (...args: unknown[]) => mockUploadFromBuffer(...args),
  })),
}));

const mockGetThumbnailById = jest.fn();
jest.mock('../modules/thumbnail/thumbnail.service', () => ({
  ThumbnailService: jest.fn().mockImplementation(() => ({
    getThumbnailById: (...args: unknown[]) => mockGetThumbnailById(...args),
  })),
}));

const mockGetCurrentSubscription = jest.fn();
jest.mock('../modules/subscription/subscription.service', () => ({
  getCurrentSubscription: (...args: unknown[]) =>
    mockGetCurrentSubscription(...args),
}));

const mockGetWatermarkFreeStatus = jest.fn();
jest.mock('../modules/thumbnail/watermark.service', () => ({
  shouldApplyWatermark: (plan: string) => plan === 'free',
  getWatermarkFreeStatus: (...args: unknown[]) =>
    mockGetWatermarkFreeStatus(...args),
  isCleanOriginalExpired: jest.fn(() => false),
  consumeWatermarkFreeExport: jest.fn(),
  refundWatermarkFreeExport: jest.fn(),
}));

import { logout } from '../modules/auth/auth.controller';
import { BrandKitService } from '../modules/brand-kit/brand-kit.service';
import { ensureUrl } from '../modules/thumbnail/thumbnail.shared';
import { accessSharedThumbnail } from '../modules/thumbnail/thumbnail-sharing.controller';
import { getThumbnailById } from '../modules/thumbnail/thumbnail-crud.controller';
import { downloadThumbnail } from '../modules/thumbnail/thumbnail-generation.controller';

const SRC_ROOT = path.resolve(__dirname, '..');
const CLIENT_ROOT = path.resolve(SRC_ROOT, '..', 'client');

function makeRes() {
  return {
    status: jest.fn().mockReturnThis(),
    json: jest.fn().mockReturnThis(),
    set: jest.fn().mockReturnThis(),
    clearCookie: jest.fn().mockReturnThis(),
  } as any;
}

describe('PR #27 Track B - H-1: Logout after access-token expiry', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    mockAuthLogout.mockResolvedValue(undefined);
  });

  it('auth.routes.ts does NOT gate POST /logout behind strict authenticate', () => {
    const content = fs.readFileSync(
      path.join(SRC_ROOT, 'modules', 'auth', 'auth.routes.ts'),
      'utf8'
    );
    const logoutIdx = content.indexOf("'/logout'");
    expect(logoutIdx).toBeGreaterThan(-1);
    const snippet = content.slice(logoutIdx, logoutIdx + 120);
    expect(snippet).not.toMatch(/\bauthenticate\b/);
  });

  it('logout clears cookies and returns 200 even when req.user is undefined and token is expired/missing', async () => {
    const req = { user: undefined, cookies: {} } as any;
    const res = makeRes();

    await logout(req, res);

    expect(mockClearAuthCookies).toHaveBeenCalledWith(res);
    expect(res.status).toHaveBeenCalledWith(200);
    expect(res.json).toHaveBeenCalledWith(
      expect.objectContaining({ success: true })
    );
  });

  it('logout verifies refreshToken cookie (ignoreExpiration: true) and calls authService.logout(userId, sessionId)', async () => {
    const expiredRefresh = jwt.sign(
      { userId: 'u-refresh', sessionId: 'sess-refresh' },
      REFRESH_SECRET,
      { expiresIn: -60 }
    );
    const req = {
      user: undefined,
      cookies: { refreshToken: expiredRefresh },
    } as any;
    const res = makeRes();

    await logout(req, res);

    expect(mockAuthLogout).toHaveBeenCalledWith('u-refresh', 'sess-refresh');
    expect(mockClearAuthCookies).toHaveBeenCalledWith(res);
    expect(res.status).toHaveBeenCalledWith(200);
  });

  it('logout returns 503 with SESSION_REVOCATION_FAILED and does NOT clear cookies when authService.logout throws', async () => {
    mockAuthLogout.mockRejectedValueOnce(new Error('DB down'));
    const req = {
      user: { id: 'u-1', sessionId: 'sess-1' },
      cookies: {},
    } as any;
    const res = makeRes();

    await logout(req, res);

    expect(res.status).toHaveBeenCalledWith(503);
    expect(res.json).toHaveBeenCalledWith(
      expect.objectContaining({
        success: false,
        code: 'SESSION_REVOCATION_FAILED',
      })
    );
    expect(mockClearAuthCookies).not.toHaveBeenCalled();
  });
});

describe('PR #27 Track B - /api/admin/reviews & M-2 contact optionalAuth', () => {
  it('review.admin.routes.ts uses authenticateAdmin (not authenticateToken) and requirePermission', () => {
    const content = fs.readFileSync(
      path.join(SRC_ROOT, 'modules', 'review', 'review.admin.routes.ts'),
      'utf8'
    );
    expect(content).toContain('authenticateAdmin');
    expect(content).not.toContain('authenticateToken');
    expect(content).toContain('requirePermission');
  });

  it('contact.routes.ts imports shared optionalAuth from auth.middleware', () => {
    const content = fs.readFileSync(
      path.join(SRC_ROOT, 'modules', 'contact', 'contact.routes.ts'),
      'utf8'
    );
    expect(content).toMatch(
      /import\s*\{[^}]*\boptionalAuth\b[^}]*\}\s*from\s*['"]\.\.\/\.\.\/middleware\/auth\.middleware['"]/
    );
    expect(content).not.toMatch(/const\s+optionalAuth\s*=/);
  });
});

describe('PR #27 Track B - M-3: Brand Kit SSRF/LFI & ensureUrl', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    mockSafeFetchExternalUrl.mockResolvedValue({
      buffer: Buffer.from([
        0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d,
      ]),
      contentType: 'image/png',
    });
    mockPrisma.brandLogo.create.mockResolvedValue({ id: 'logo-1' });
    mockPrisma.brandPhoto.create.mockResolvedValue({ id: 'photo-1' });
    mockPrisma.brandGraphic.create.mockResolvedValue({ id: 'graphic-1' });
  });

  it('BrandKitService.addLogo fetches imageUrl via safeFetchExternalUrl and uploads buffer (never uploadFromUrl)', async () => {
    const service = new BrandKitService();
    await service.addLogo({
      userId: 'u-1',
      name: 'Logo',
      variant: 'full',
      isPrimary: false,
      fileType: 'png',
      imageUrl: 'https://example.com/logo.png',
    });

    expect(mockSafeFetchExternalUrl).toHaveBeenCalledWith(
      'https://example.com/logo.png',
      expect.any(Object)
    );
    expect(mockUploadFromBuffer).toHaveBeenCalled();
    expect(mockUploadFromUrl).not.toHaveBeenCalled();
  });

  it('ensureUrl rejects SSRF metadata URL via assertSafeExternalUrl', async () => {
    mockAssertSafeExternalUrl.mockRejectedValueOnce(
      new MockSafeUrlError('Blocked metadata endpoint')
    );

    await expect(
      ensureUrl('http://169.254.169.254/latest/meta-data/')
    ).rejects.toThrow(/Blocked metadata endpoint/i);
    expect(mockAssertSafeExternalUrl).toHaveBeenCalledWith(
      'http://169.254.169.254/latest/meta-data/'
    );
  });
});

describe('PR #27 Track B - H-6: CSP media-src blob:', () => {
  it("csp-nonce.ts includes media-src 'self' data: blob:", () => {
    const content = fs.readFileSync(
      path.join(CLIENT_ROOT, 'netlify', 'edge-functions', 'csp-nonce.ts'),
      'utf8'
    );
    expect(content).toContain("media-src 'self' data: blob:");
  });
});

describe('PR #27 Track B - H-3: Watermark isolation & SharedThumbnailPage allowlist DTO', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    mockGetCurrentSubscription.mockResolvedValue({ planType: 'free' });
    mockGetWatermarkFreeStatus.mockResolvedValue({ remaining: 1, total: 1 });
  });

  it('accessSharedThumbnail selects User.name and returns strict allowlist DTO without sensitive fields', async () => {
    mockPrisma.thumbnail.findFirst.mockResolvedValue({
      id: 't-1',
      title: 'Shared Title',
      imageUrl: 'https://res.cloudinary.com/demo/wm.png',
      originalImageUrl: 'https://res.cloudinary.com/demo/clean.png',
      originalPublicId: 'originals/secret',
      userId: 'owner-secret-id',
      prompt: 'Epic thumb',
      createdAt: new Date('2026-12-01T00:00:00Z'),
      parameters: { shareToken: 'tok-123' },
      User: { name: 'Creator Name' },
    });

    const req = { params: { token: 'tok-123' } } as any;
    const res = makeRes();

    await accessSharedThumbnail(req, res);

    expect(mockPrisma.thumbnail.findFirst).toHaveBeenCalledWith(
      expect.objectContaining({
        select: expect.objectContaining({
          User: { select: { name: true } },
        }),
      })
    );
    const body = res.json.mock.calls[0]?.[0];
    expect(body.thumbnail).toMatchObject({
      id: 't-1',
      title: 'Shared Title',
      imageUrl: 'https://res.cloudinary.com/demo/wm.png',
      prompt: 'Epic thumb',
      user: { name: 'Creator Name' },
    });
    expect(body.thumbnail).not.toHaveProperty('originalImageUrl');
    expect(body.thumbnail).not.toHaveProperty('originalPublicId');
    expect(body.thumbnail).not.toHaveProperty('userId');
    expect(body.thumbnail).not.toHaveProperty('parameters');
  });

  it('getThumbnailById strips originalImageUrl and originalPublicId for free-tier users', async () => {
    mockGetThumbnailById.mockResolvedValue({
      id: 't-1',
      userId: 'user-free',
      imageUrl: 'https://res.cloudinary.com/demo/wm.png',
      originalImageUrl: 'https://res.cloudinary.com/demo/clean.png',
      originalPublicId: 'originals/secret',
    });

    const req = { user: { id: 'user-free' }, params: { id: 't-1' } } as any;
    const res = makeRes();

    await getThumbnailById(req, res);

    const body = res.json.mock.calls[0]?.[0];
    expect(body.thumbnail).not.toHaveProperty('originalImageUrl');
    expect(body.thumbnail).not.toHaveProperty('originalPublicId');
  });

  it('downloadThumbnail returns cleanOriginalUrl: null for free-tier users while keeping watermarked: true and watermarkFreeRemaining', async () => {
    mockGetThumbnailById.mockResolvedValue({
      id: 't-1',
      userId: 'user-free',
      imageUrl: 'https://res.cloudinary.com/demo/wm.png',
      originalImageUrl: 'https://res.cloudinary.com/demo/clean.png',
      createdAt: new Date('2026-12-20T00:00:00Z'),
    });

    const req = { user: { id: 'user-free' }, params: { id: 't-1' } } as any;
    const res = makeRes();

    await downloadThumbnail(req, res);

    expect(res.json).toHaveBeenCalledWith(
      expect.objectContaining({
        watermarked: true,
        watermarkFreeRemaining: 1,
        cleanOriginalUrl: null,
      })
    );
  });
});

describe('PR #27 Track B - M-5: Unmounted recategorize routes', () => {
  it('user-asset.routes.ts mounts PATCH /:id/recategorize', () => {
    const content = fs.readFileSync(
      path.join(SRC_ROOT, 'modules', 'user-asset', 'user-asset.routes.ts'),
      'utf8'
    );
    expect(content).toMatch(/router\.patch\(\s*['"]\/:id\/recategorize['"]/);
  });

  it('thumbnail.routes.ts mounts PATCH /:id/recategorize', () => {
    const content = fs.readFileSync(
      path.join(SRC_ROOT, 'modules', 'thumbnail', 'thumbnail.routes.ts'),
      'utf8'
    );
    expect(content).toMatch(/router\.patch\(\s*['"]\/:id\/recategorize['"]/);
  });
});
