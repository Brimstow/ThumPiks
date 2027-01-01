import crypto from 'crypto';
import express from 'express';
import request from 'supertest';

const mockVerifyApiKey = jest.fn();
const mockFindUserUnique = jest.fn();
const mockGetAssetsByUser = jest.fn();
const mockGetStorageUsage = jest.fn();
const mockUploadAssetWithWarnings = jest.fn();
const mockRecategorizeAsset = jest.fn();
const mockReorderAssets = jest.fn();
const mockDeleteAsset = jest.fn();

jest.mock('../../../utils/prisma-factory', () => ({
  getPrisma: jest.fn(() => ({
    user: { findUnique: (...args: unknown[]) => mockFindUserUnique(...args) },
    userSession: { findUnique: jest.fn() },
  })),
}));

jest.mock('../../../services/jwt.enhanced.service', () => ({
  EnhancedJWTService: {
    verifyAccessToken: jest.fn(),
  },
}));

jest.mock('../../auth/user-session.service', () => ({
  isUserSessionActive: jest.fn().mockResolvedValue(true),
}));

jest.mock('../../api-keys/api-keys.service', () => ({
  getApiKeyService: jest.fn(() => ({
    verifyApiKey: (...args: unknown[]) => mockVerifyApiKey(...args),
  })),
}));

jest.mock('../user-asset.service', () => {
  const actual = jest.requireActual('../user-asset.service');
  return {
    ...actual,
    getUserAssetService: jest.fn(() => ({
      getAssetsByUser: (...args: unknown[]) => mockGetAssetsByUser(...args),
      getStorageUsage: (...args: unknown[]) => mockGetStorageUsage(...args),
      uploadAssetWithWarnings: (...args: unknown[]) =>
        mockUploadAssetWithWarnings(...args),
      recategorizeAsset: (...args: unknown[]) => mockRecategorizeAsset(...args),
      reorderAssets: (...args: unknown[]) => mockReorderAssets(...args),
      deleteAsset: (...args: unknown[]) => mockDeleteAsset(...args),
    })),
  };
});

jest.mock('../../../utils/logger', () => {
  const actual = jest.requireActual('../../../utils/logger');
  return {
    ...actual,
    logger: {
      info: jest.fn(),
      warn: jest.fn(),
      error: jest.fn(),
      debug: jest.fn(),
      security: jest.fn(),
    },
  };
});

import userAssetRoutes from '../user-asset.routes';
import { UserAssetConflictError } from '../user-asset.service';
import { EnhancedJWTService } from '../../../services/jwt.enhanced.service';
import { resetApiKeyBreakerCachesForTest } from '../../../middleware/security.middleware';

function computeCrc32Hex(input: string): string {
  let crc = 0xffffffff;
  const buf = Buffer.from(input, 'utf8');
  for (let i = 0; i < buf.length; i += 1) {
    crc ^= buf[i]!;
    for (let b = 0; b < 8; b += 1) {
      crc = (crc >>> 1) ^ (0xedb88320 & -(crc & 1));
    }
  }
  return ((crc ^ 0xffffffff) >>> 0).toString(16).padStart(8, '0');
}

function makeDynamicApiKey(env: 'live' | 'test' = 'live'): string {
  const secretPart = crypto.randomBytes(32).toString('base64url').slice(0, 43);
  const body = `tpk_${env}_${secretPart}`;
  return [body, computeCrc32Hex(body)].join('_');
}

function buildTestApp(): express.Express {
  const app = express();
  app.use(express.json());
  app.use('/api/user-assets', userAssetRoutes);
  return app;
}

describe('user-asset routes auth isolation', () => {
  const app = buildTestApp();
  const originalRequireEmailVerification =
    process.env.REQUIRE_EMAIL_VERIFICATION;

  beforeEach(() => {
    jest.clearAllMocks();
    resetApiKeyBreakerCachesForTest();
    delete process.env.REQUIRE_EMAIL_VERIFICATION;

    mockGetAssetsByUser.mockResolvedValue([
      {
        id: 'asset-face-1',
        type: 'face',
        name: 'Studio Portrait',
        url: 'https://res.cloudinary.com/demo/face-1.png',
        width: 512,
        height: 512,
        sizeBytes: 12345,
      },
    ]);
  });

  afterAll(() => {
    if (originalRequireEmailVerification === undefined) {
      delete process.env.REQUIRE_EMAIL_VERIFICATION;
    } else {
      process.env.REQUIRE_EMAIL_VERIFICATION = originalRequireEmailVerification;
    }
  });

  describe('GET /api/user-assets (scoped API key + session)', () => {
    it('accepts a valid API key with thumbnails:read scope and forwards ?type filter', async () => {
      const apiKey = makeDynamicApiKey('live');
      mockVerifyApiKey.mockResolvedValueOnce({
        id: 'key-1',
        userId: 'user-1',
        name: 'CLI Key',
        keyPrefix: apiKey.slice(0, 12),
        scopes: ['thumbnails:read'],
        expiresAt: null,
        user: {
          id: 'user-1',
          email: 'creator@example.com',
          name: 'Creator',
          isVerified: true,
          isActive: true,
        },
      });

      const res = await request(app)
        .get('/api/user-assets?type=face')
        .set('Authorization', `Bearer ${apiKey}`);

      expect(res.status).toBe(200);
      expect(res.body.assets).toHaveLength(1);
      expect(res.body.assets[0].id).toBe('asset-face-1');
      expect(mockGetAssetsByUser).toHaveBeenCalledWith('user-1', 'face');
    });

    it('rejects an API key lacking thumbnails:read with 403 INSUFFICIENT_SCOPE', async () => {
      const apiKey = makeDynamicApiKey('live');
      mockVerifyApiKey.mockResolvedValueOnce({
        id: 'key-2',
        userId: 'user-1',
        name: 'Brand Kit Only Key',
        keyPrefix: apiKey.slice(0, 12),
        scopes: ['brand-kit:read'],
        expiresAt: null,
        user: {
          id: 'user-1',
          email: 'creator@example.com',
          name: 'Creator',
          isVerified: true,
          isActive: true,
        },
      });

      const res = await request(app)
        .get('/api/user-assets')
        .set('Authorization', `Bearer ${apiKey}`);

      expect(res.status).toBe(403);
      expect(res.body).toEqual(
        expect.objectContaining({
          code: 'INSUFFICIENT_SCOPE',
          requiredScope: 'thumbnails:read',
        })
      );
      expect(mockGetAssetsByUser).not.toHaveBeenCalled();
    });

    it('still accepts a normal JWT session', async () => {
      (EnhancedJWTService.verifyAccessToken as jest.Mock).mockReturnValueOnce({
        userId: 'user-jwt',
        sessionId: 'sess-1',
      });
      mockFindUserUnique.mockResolvedValueOnce({
        id: 'user-jwt',
        email: 'jwt@example.com',
        name: 'JWT User',
        isVerified: true,
        isActive: true,
      });

      const res = await request(app)
        .get('/api/user-assets')
        .set('Authorization', 'Bearer valid-jwt-token');

      expect(res.status).toBe(200);
      expect(res.body.assets).toHaveLength(1);
      expect(mockGetAssetsByUser).toHaveBeenCalledWith('user-jwt', undefined);
    });

    it('rejects invalid ?type= and HPP ?type=face&type=logo with 400 without calling getAssetsByUser', async () => {
      const apiKey = makeDynamicApiKey('live');
      const authPayload = {
        id: 'key-1',
        userId: 'user-1',
        name: 'CLI Key',
        keyPrefix: apiKey.slice(0, 12),
        scopes: ['thumbnails:read'],
        expiresAt: null,
        user: {
          id: 'user-1',
          email: 'creator@example.com',
          name: 'Creator',
          isVerified: true,
          isActive: true,
        },
      };

      for (const queryString of [
        '?type=invalid',
        '?type=face&type=logo',
        '?type=',
        '?type=%20',
      ]) {
        mockVerifyApiKey.mockResolvedValueOnce(authPayload);
        const res = await request(app)
          .get(`/api/user-assets${queryString}`)
          .set('Authorization', `Bearer ${apiKey}`);

        expect(res.status).toBe(400);
        expect(res.body).toEqual({
          error: 'Invalid type. Must be one of: face, background, logo, other',
        });
        expect(mockGetAssetsByUser).not.toHaveBeenCalled();
      }

      // Also verify object-shaped req.query.type (e.g. qs/extended query parser) is rejected
      const extendedApp = buildTestApp();
      extendedApp.set('query parser', 'extended');
      mockVerifyApiKey.mockResolvedValueOnce(authPayload);
      const objRes = await request(extendedApp)
        .get('/api/user-assets?type[foo]=bar')
        .set('Authorization', `Bearer ${apiKey}`);

      expect(objRes.status).toBe(400);
      expect(objRes.body).toEqual({
        error: 'Invalid type. Must be one of: face, background, logo, other',
      });
      expect(mockGetAssetsByUser).not.toHaveBeenCalled();
    });

    it('rejects unauthenticated GET /api/user-assets with 401', async () => {
      const res = await request(app).get('/api/user-assets');

      expect(res.status).toBe(401);
      expect(mockGetAssetsByUser).not.toHaveBeenCalled();
    });

    it('rejects an invalid or revoked API key on GET /api/user-assets with 401 API_KEY_INVALID', async () => {
      const revokedKey = makeDynamicApiKey('live');
      mockVerifyApiKey.mockResolvedValueOnce(null);

      const res = await request(app)
        .get('/api/user-assets')
        .set('Authorization', `Bearer ${revokedKey}`);

      expect(res.status).toBe(401);
      expect(res.body).toEqual(
        expect.objectContaining({ code: 'API_KEY_INVALID' })
      );
      expect(mockGetAssetsByUser).not.toHaveBeenCalled();
    });
  });

  describe('session-only routes reject API keys with 403 API_KEY_NOT_ALLOWED', () => {
    it.each([
      { method: 'post' as const, path: '/api/user-assets' },
      { method: 'patch' as const, path: '/api/user-assets/reorder' },
      {
        method: 'patch' as const,
        path: '/api/user-assets/asset-1/recategorize',
      },
      { method: 'delete' as const, path: '/api/user-assets/asset-1' },
      { method: 'get' as const, path: '/api/user-assets/usage' },
    ])(
      'rejects API key on $method $path with 403 API_KEY_NOT_ALLOWED',
      async ({ method, path }) => {
        const apiKey = makeDynamicApiKey('live');

        const req = request(app)
          [method](path)
          .set('Authorization', `Bearer ${apiKey}`);
        const res =
          method === 'post' || method === 'patch'
            ? await req.send({})
            : await req;

        expect(res.status).toBe(403);
        expect(res.body).toEqual(
          expect.objectContaining({ code: 'API_KEY_NOT_ALLOWED' })
        );
        expect(mockVerifyApiKey).not.toHaveBeenCalled();
        expect(mockUploadAssetWithWarnings).not.toHaveBeenCalled();
        expect(mockReorderAssets).not.toHaveBeenCalled();
        expect(mockRecategorizeAsset).not.toHaveBeenCalled();
        expect(mockDeleteAsset).not.toHaveBeenCalled();
        expect(mockGetStorageUsage).not.toHaveBeenCalled();
      }
    );
  });

  describe('PATCH /api/user-assets/reorder', () => {
    function mockJwtSession(userId = 'user-jwt'): void {
      (EnhancedJWTService.verifyAccessToken as jest.Mock).mockReturnValueOnce({
        userId,
        sessionId: 'sess-1',
      });
      mockFindUserUnique.mockResolvedValueOnce({
        id: userId,
        email: `${userId}@example.com`,
        name: 'JWT User',
        isVerified: true,
        isActive: true,
      });
    }

    it('reorders assets for an authenticated session and returns 200 { success: true, assets }', async () => {
      mockJwtSession('user-jwt');
      const reordered = [
        { id: 'asset-2', sortOrder: 0, type: 'face' },
        { id: 'asset-1', sortOrder: 1, type: 'face' },
      ];
      mockReorderAssets.mockResolvedValueOnce(reordered);

      const res = await request(app)
        .patch('/api/user-assets/reorder')
        .set('Authorization', 'Bearer valid-jwt-token')
        .send({ assetIds: ['asset-2', 'asset-1'] });

      expect(res.status).toBe(200);
      expect(res.body).toEqual({ success: true, assets: reordered });
      expect(mockReorderAssets).toHaveBeenCalledWith('user-jwt', [
        'asset-2',
        'asset-1',
      ]);
      expect(mockRecategorizeAsset).not.toHaveBeenCalled();
    });

    it('rejects empty, duplicate, whitespace-only, oversized, or extra-field payloads with 400', async () => {
      for (const payload of [
        { assetIds: [] },
        { assetIds: ['asset-1', 'asset-1'] },
        { assetIds: ['asset-1', ' asset-1 '] },
        { assetIds: ['   '] },
        { assetIds: Array.from({ length: 201 }, (_, i) => `asset-${i}`) },
        { assetIds: ['asset-1'], extra: 'nope' },
        {},
      ]) {
        mockJwtSession('user-jwt');
        const res = await request(app)
          .patch('/api/user-assets/reorder')
          .set('Authorization', 'Bearer valid-jwt-token')
          .send(payload);

        expect(res.status).toBe(400);
        expect(res.body).toEqual(
          expect.objectContaining({
            success: false,
            error: expect.any(String),
          })
        );
      }
      expect(mockReorderAssets).not.toHaveBeenCalled();
    });

    it('returns 409 { success: false, error, code: ASSET_LIST_STALE } on stale or foreign assetIds', async () => {
      mockJwtSession('user-jwt');
      mockReorderAssets.mockRejectedValueOnce(
        new UserAssetConflictError(
          'One or more assets no longer exist or do not belong to your account.',
          'ASSET_LIST_STALE'
        )
      );

      const res = await request(app)
        .patch('/api/user-assets/reorder')
        .set('Authorization', 'Bearer valid-jwt-token')
        .send({ assetIds: ['asset-1', 'foreign-asset'] });

      expect(res.status).toBe(409);
      expect(res.body).toEqual({
        success: false,
        error:
          'One or more assets no longer exist or do not belong to your account.',
        code: 'ASSET_LIST_STALE',
      });
    });

    it('rejects unauthenticated PATCH /api/user-assets/reorder with 401', async () => {
      const res = await request(app)
        .patch('/api/user-assets/reorder')
        .send({ assetIds: ['asset-1'] });

      expect(res.status).toBe(401);
      expect(mockReorderAssets).not.toHaveBeenCalled();
    });
  });
});
