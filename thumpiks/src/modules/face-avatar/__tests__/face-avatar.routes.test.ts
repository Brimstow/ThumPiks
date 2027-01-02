import crypto from 'crypto';
import express from 'express';
import request from 'supertest';

const mockVerifyApiKey = jest.fn();
const mockFindUserUnique = jest.fn();

const mockListAvatars = jest.fn();
const mockGetAvatarById = jest.fn();
const mockCreateAvatar = jest.fn();
const mockUpdateAvatar = jest.fn();
const mockDeleteAvatar = jest.fn();
const mockAttachPhoto = jest.fn();
const mockUpdatePhoto = jest.fn();
const mockReorderAvatarPhotos = jest.fn();
const mockDeletePhoto = jest.fn();

const mockPreviewChannelThumbnails = jest.fn();
const mockCommitYouTubeVideoCrop = jest.fn();
const mockStartPostGenPass = jest.fn();
const mockGetPostGenJob = jest.fn();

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

jest.mock('../face-avatar.service', () => {
  const actual = jest.requireActual('../face-avatar.service');
  return {
    ...actual,
    getFaceAvatarService: jest.fn(() => ({
      listAvatars: (...args: unknown[]) => mockListAvatars(...args),
      getAvatarById: (...args: unknown[]) => mockGetAvatarById(...args),
      createAvatar: (...args: unknown[]) => mockCreateAvatar(...args),
      updateAvatar: (...args: unknown[]) => mockUpdateAvatar(...args),
      deleteAvatar: (...args: unknown[]) => mockDeleteAvatar(...args),
      attachPhoto: (...args: unknown[]) => mockAttachPhoto(...args),
      updatePhoto: (...args: unknown[]) => mockUpdatePhoto(...args),
      reorderAvatarPhotos: (...args: unknown[]) =>
        mockReorderAvatarPhotos(...args),
      deletePhoto: (...args: unknown[]) => mockDeletePhoto(...args),
    })),
  };
});

jest.mock('../youtube-import.service', () => {
  const actual = jest.requireActual('../youtube-import.service');
  return {
    ...actual,
    getYouTubeImportService: jest.fn(() => ({
      previewChannelThumbnails: (...args: unknown[]) =>
        mockPreviewChannelThumbnails(...args),
      commitYouTubeVideoCrop: (...args: unknown[]) =>
        mockCommitYouTubeVideoCrop(...args),
    })),
  };
});

jest.mock('../post-gen-polish.service', () => {
  const actual = jest.requireActual('../post-gen-polish.service');
  return {
    ...actual,
    getPostGenPolishService: jest.fn(() => ({
      startPass: (...args: unknown[]) => mockStartPostGenPass(...args),
      getJob: (...args: unknown[]) => mockGetPostGenJob(...args),
    })),
  };
});

const mockLoggerError = jest.fn();

jest.mock('../../../utils/logger', () => {
  const actual = jest.requireActual('../../../utils/logger');
  return {
    ...actual,
    logger: {
      info: jest.fn(),
      warn: jest.fn(),
      error: (...args: unknown[]) => mockLoggerError(...args),
      debug: jest.fn(),
      security: jest.fn(),
    },
  };
});

import * as faceAvatarModule from '../index';
import faceAvatarRoutes from '../face-avatar.routes';
import {
  FaceAvatarConflictError,
  FaceAvatarError,
  FaceAvatarLimitError,
  FaceAvatarNotFoundError,
} from '../types';
import { EnhancedJWTService } from '../../../services/jwt.enhanced.service';
import {
  requestSizeLimit,
  resetApiKeyBreakerCachesForTest,
} from '../../../middleware/security.middleware';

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

function mockJwtSession(userId = 'user-jwt'): void {
  (EnhancedJWTService.verifyAccessToken as jest.Mock).mockReturnValueOnce({
    userId,
    sessionId: 'sess-1',
  });
  mockFindUserUnique.mockResolvedValueOnce({
    id: userId,
    email: `${userId}@example.com`,
    name: 'Creator User',
    isVerified: true,
    isActive: true,
  });
}

function mockApiKeyUser(
  apiKey: string,
  scopes: string[],
  userId = 'user-api'
): void {
  mockVerifyApiKey.mockResolvedValueOnce({
    id: 'key-1',
    userId,
    name: 'CLI Key',
    keyPrefix: apiKey.slice(0, 12),
    scopes,
    expiresAt: null,
    user: {
      id: userId,
      email: `${userId}@example.com`,
      name: 'CLI Creator',
      isVerified: true,
      isActive: true,
    },
  });
}

function buildTestApp(): express.Express {
  const app = express();
  app.use(express.json());
  app.use('/api/face-avatars', faceAvatarRoutes);
  return app;
}

const SAMPLE_PHOTO = {
  id: 'photo-1',
  avatarId: 'avatar-1',
  sourceType: 'upload',
  rawUrl: 'https://res.cloudinary.com/demo/image/upload/v1/raw.png',
  rawPublicId: 'face-avatars/user-jwt/avatar-1/raw-1',
  bakedUrl: 'https://res.cloudinary.com/demo/image/upload/v1/baked.png',
  bakedPublicId: 'face-avatars/user-jwt/avatar-1/baked-1',
  angle: 'front',
  expression: 'neutral',
  isPrimary: true,
  sortOrder: 0,
};

const PUBLIC_SAMPLE_PHOTO = {
  id: 'photo-1',
  avatarId: 'avatar-1',
  sourceType: 'upload',
  rawUrl: 'https://res.cloudinary.com/demo/image/upload/v1/raw.png',
  bakedUrl: 'https://res.cloudinary.com/demo/image/upload/v1/baked.png',
  angle: 'front',
  expression: 'neutral',
  isPrimary: true,
  sortOrder: 0,
};

const SAMPLE_AVATAR = {
  id: 'avatar-1',
  userId: 'user-jwt',
  name: 'Studio Host',
  isDefault: true,
  framingPreset: '85mm_portrait',
  preserveTraitsJson: { keepGlasses: true },
  photos: [SAMPLE_PHOTO],
};

const PUBLIC_SAMPLE_AVATAR = {
  id: 'avatar-1',
  userId: 'user-jwt',
  name: 'Studio Host',
  isDefault: true,
  framingPreset: '85mm_portrait',
  preserveTraitsJson: { keepGlasses: true },
  photos: [PUBLIC_SAMPLE_PHOTO],
};

describe('face-avatar routes, controller & auth isolation', () => {
  const app = buildTestApp();
  const originalRequireEmailVerification =
    process.env.REQUIRE_EMAIL_VERIFICATION;

  beforeEach(() => {
    jest.clearAllMocks();
    resetApiKeyBreakerCachesForTest();
    delete process.env.REQUIRE_EMAIL_VERIFICATION;

    mockListAvatars.mockResolvedValue([SAMPLE_AVATAR]);
    mockGetAvatarById.mockResolvedValue(SAMPLE_AVATAR);
    mockCreateAvatar.mockResolvedValue(SAMPLE_AVATAR);
    mockUpdateAvatar.mockResolvedValue(SAMPLE_AVATAR);
    mockDeleteAvatar.mockResolvedValue(undefined);
    mockAttachPhoto.mockResolvedValue({
      photo: SAMPLE_PHOTO,
      warnings: [],
    });
    mockUpdatePhoto.mockResolvedValue(SAMPLE_PHOTO);
    mockReorderAvatarPhotos.mockResolvedValue([SAMPLE_PHOTO]);
    mockDeletePhoto.mockResolvedValue({
      deleted: true,
      promotedPrimaryPhotoId: null,
    });
    mockPreviewChannelThumbnails.mockResolvedValue({
      channelId: 'UC1234567890123456789012',
      channelTitle: 'Creator Channel',
      channelThumbnailUrl: 'https://yt3.ggpht.com/avatar.jpg',
      videos: [
        {
          videoId: 'dQw4w9WgXcQ',
          title: 'Episode 1',
          previewUrl: 'https://i.ytimg.com/vi/dQw4w9WgXcQ/hqdefault.jpg',
          publishedAt: '2026-01-01T00:00:00Z',
        },
      ],
      previewToken: 'mockPayload.mockSignature',
    });
    mockCommitYouTubeVideoCrop.mockResolvedValue({
      photo: SAMPLE_PHOTO,
      warnings: ['low_resolution'],
    });
  });

  afterAll(() => {
    if (originalRequireEmailVerification === undefined) {
      delete process.env.REQUIRE_EMAIL_VERIFICATION;
    } else {
      process.env.REQUIRE_EMAIL_VERIFICATION = originalRequireEmailVerification;
    }
  });

  describe('narrow public module API (index.ts)', () => {
    it('exports the public routes, services, errors, and constants without leaking FaceAvatarRepository', () => {
      expect(faceAvatarModule.faceAvatarRoutes).toBe(faceAvatarRoutes);
      expect(faceAvatarModule.FaceAvatarService).toBeDefined();
      expect(faceAvatarModule.getFaceAvatarService).toBeDefined();
      expect(faceAvatarModule.setFaceAvatarServiceForTest).toBeDefined();
      expect(faceAvatarModule.YouTubeImportService).toBeDefined();
      expect(faceAvatarModule.getYouTubeImportService).toBeDefined();
      expect(faceAvatarModule.setYouTubeImportServiceForTest).toBeDefined();
      expect(faceAvatarModule.FaceAvatarError).toBe(FaceAvatarError);
      expect(faceAvatarModule.FaceAvatarConflictError).toBe(
        FaceAvatarConflictError
      );
      expect(faceAvatarModule.FaceAvatarNotFoundError).toBe(
        FaceAvatarNotFoundError
      );
      expect(faceAvatarModule.FaceAvatarValidationError).toBeDefined();
      expect(faceAvatarModule.FaceAvatarLimitError).toBe(FaceAvatarLimitError);
      expect(faceAvatarModule.FRAMING_PRESETS).toBeDefined();
      expect(faceAvatarModule.AVATAR_ANGLES).toBeDefined();
      expect(faceAvatarModule.EXPRESSION_TAGS).toBeDefined();
      expect(faceAvatarModule.isValidExpressionTag).toBeDefined();
      expect(faceAvatarModule.isValidFramingPreset).toBeDefined();

      expect('FaceAvatarRepository' in faceAvatarModule).toBe(false);
    });
  });

  describe('GET /api/face-avatars & GET /api/face-avatars/:id (scoped API key + session)', () => {
    it('GET /api/face-avatars accepts a valid API key with thumbnails:read scope', async () => {
      const apiKey = makeDynamicApiKey('live');
      mockApiKeyUser(apiKey, ['thumbnails:read'], 'user-cli');

      const res = await request(app)
        .get('/api/face-avatars')
        .set('Authorization', `Bearer ${apiKey}`);

      expect(res.status).toBe(200);
      expect(res.body).toEqual({ avatars: [PUBLIC_SAMPLE_AVATAR] });
      expect(res.body.avatars[0].photos[0]).not.toHaveProperty('rawPublicId');
      expect(res.body.avatars[0].photos[0]).not.toHaveProperty('bakedPublicId');
      expect(mockListAvatars).toHaveBeenCalledWith('user-cli');
    });

    it('GET /api/face-avatars/:id accepts a valid API key with thumbnails:read scope', async () => {
      const apiKey = makeDynamicApiKey('live');
      mockApiKeyUser(apiKey, ['thumbnails:read'], 'user-cli');

      const res = await request(app)
        .get('/api/face-avatars/avatar-1')
        .set('Authorization', `Bearer ${apiKey}`);

      expect(res.status).toBe(200);
      expect(res.body).toEqual({ avatar: PUBLIC_SAMPLE_AVATAR });
      expect(res.body.avatar.photos[0]).not.toHaveProperty('rawPublicId');
      expect(res.body.avatar.photos[0]).not.toHaveProperty('bakedPublicId');
      expect(mockGetAvatarById).toHaveBeenCalledWith('user-cli', 'avatar-1');
    });

    it('GET /api/face-avatars accepts a browser JWT session', async () => {
      mockJwtSession('user-jwt');

      const res = await request(app)
        .get('/api/face-avatars')
        .set('Authorization', 'Bearer valid-jwt-token');

      expect(res.status).toBe(200);
      expect(res.body).toEqual({ avatars: [PUBLIC_SAMPLE_AVATAR] });
      expect(mockListAvatars).toHaveBeenCalledWith('user-jwt');
    });

    it('GET /api/face-avatars/:id accepts a browser JWT session', async () => {
      mockJwtSession('user-jwt');

      const res = await request(app)
        .get('/api/face-avatars/avatar-1')
        .set('Authorization', 'Bearer valid-jwt-token');

      expect(res.status).toBe(200);
      expect(res.body).toEqual({ avatar: PUBLIC_SAMPLE_AVATAR });
      expect(mockGetAvatarById).toHaveBeenCalledWith('user-jwt', 'avatar-1');
    });

    it.each(['/api/face-avatars', '/api/face-avatars/avatar-1'])(
      'rejects API key lacking thumbnails:read on GET %s with 403 INSUFFICIENT_SCOPE',
      async path => {
        const apiKey = makeDynamicApiKey('live');
        mockApiKeyUser(apiKey, ['brand-kit:read']);

        const res = await request(app)
          .get(path)
          .set('Authorization', `Bearer ${apiKey}`);

        expect(res.status).toBe(403);
        expect(res.body).toEqual(
          expect.objectContaining({
            code: 'INSUFFICIENT_SCOPE',
            requiredScope: 'thumbnails:read',
          })
        );
        expect(mockListAvatars).not.toHaveBeenCalled();
        expect(mockGetAvatarById).not.toHaveBeenCalled();
      }
    );

    it.each(['/api/face-avatars', '/api/face-avatars/avatar-1'])(
      'rejects unauthenticated GET %s with 401',
      async path => {
        const res = await request(app).get(path);

        expect(res.status).toBe(401);
        expect(mockListAvatars).not.toHaveBeenCalled();
        expect(mockGetAvatarById).not.toHaveBeenCalled();
      }
    );

    it('rejects revoked or invalid API key on GET /api/face-avatars with 401 API_KEY_INVALID', async () => {
      const apiKey = makeDynamicApiKey('live');
      mockVerifyApiKey.mockResolvedValueOnce(null);

      const res = await request(app)
        .get('/api/face-avatars')
        .set('Authorization', `Bearer ${apiKey}`);

      expect(res.status).toBe(401);
      expect(res.body).toEqual(
        expect.objectContaining({ code: 'API_KEY_INVALID' })
      );
      expect(mockListAvatars).not.toHaveBeenCalled();
    });
  });

  describe('all 8 mutating & YouTube import routes reject API keys with 403 API_KEY_NOT_ALLOWED', () => {
    it.each([
      { method: 'post' as const, path: '/api/face-avatars' },
      { method: 'patch' as const, path: '/api/face-avatars/avatar-1' },
      { method: 'delete' as const, path: '/api/face-avatars/avatar-1' },
      { method: 'post' as const, path: '/api/face-avatars/avatar-1/photos' },
      {
        method: 'patch' as const,
        path: '/api/face-avatars/avatar-1/photos/reorder',
      },
      {
        method: 'patch' as const,
        path: '/api/face-avatars/avatar-1/photos/photo-1',
      },
      {
        method: 'delete' as const,
        path: '/api/face-avatars/avatar-1/photos/photo-1',
      },
      {
        method: 'post' as const,
        path: '/api/face-avatars/youtube-import/preview',
      },
      {
        method: 'post' as const,
        path: '/api/face-avatars/avatar-1/youtube-import/commit',
      },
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
        expect(mockCreateAvatar).not.toHaveBeenCalled();
        expect(mockUpdateAvatar).not.toHaveBeenCalled();
        expect(mockDeleteAvatar).not.toHaveBeenCalled();
        expect(mockAttachPhoto).not.toHaveBeenCalled();
        expect(mockReorderAvatarPhotos).not.toHaveBeenCalled();
        expect(mockUpdatePhoto).not.toHaveBeenCalled();
        expect(mockDeletePhoto).not.toHaveBeenCalled();
        expect(mockPreviewChannelThumbnails).not.toHaveBeenCalled();
        expect(mockCommitYouTubeVideoCrop).not.toHaveBeenCalled();
      }
    );
  });

  describe('mutating & YouTube import routes with valid JWT session', () => {
    it('POST /api/face-avatars creates an avatar and returns 201 { avatar }', async () => {
      mockJwtSession('user-jwt');

      const res = await request(app)
        .post('/api/face-avatars')
        .set('Authorization', 'Bearer valid-jwt-token')
        .send({
          name: '  Studio Host  ',
          framingPreset: '85mm_portrait',
          preserveTraitsJson: { keepGlasses: true },
        });

      expect(res.status).toBe(201);
      expect(res.body).toEqual({ avatar: PUBLIC_SAMPLE_AVATAR });
      expect(mockCreateAvatar).toHaveBeenCalledWith('user-jwt', {
        name: 'Studio Host',
        framingPreset: '85mm_portrait',
        preserveTraitsJson: { keepGlasses: true },
      });
    });

    it('PATCH /api/face-avatars/:id updates an avatar and returns 200 { avatar }', async () => {
      mockJwtSession('user-jwt');

      const res = await request(app)
        .patch('/api/face-avatars/avatar-1')
        .set('Authorization', 'Bearer valid-jwt-token')
        .send({ name: 'Updated Host', isDefault: true });

      expect(res.status).toBe(200);
      expect(res.body).toEqual({ avatar: PUBLIC_SAMPLE_AVATAR });
      expect(mockUpdateAvatar).toHaveBeenCalledWith('user-jwt', 'avatar-1', {
        name: 'Updated Host',
        isDefault: true,
      });
    });

    it('DELETE /api/face-avatars/:id deletes an avatar and returns 200 { deleted: true }', async () => {
      mockJwtSession('user-jwt');

      const res = await request(app)
        .delete('/api/face-avatars/avatar-1')
        .set('Authorization', 'Bearer valid-jwt-token');

      expect(res.status).toBe(200);
      expect(res.body).toEqual({ deleted: true });
      expect(mockDeleteAvatar).toHaveBeenCalledWith('user-jwt', 'avatar-1');
    });

    it('POST /api/face-avatars/:id/photos attaches a photo and returns 201 { photo, warnings } without internal public IDs', async () => {
      mockJwtSession('user-jwt');

      const res = await request(app)
        .post('/api/face-avatars/avatar-1/photos')
        .set('Authorization', 'Bearer valid-jwt-token')
        .send({
          sourceType: 'user_asset',
          sourceAssetId: 'asset-42',
          angle: 'front',
          expression: 'confident',
        });

      expect(res.status).toBe(201);
      expect(res.body).toEqual({ photo: PUBLIC_SAMPLE_PHOTO, warnings: [] });
      expect(res.body.photo).not.toHaveProperty('rawPublicId');
      expect(res.body.photo).not.toHaveProperty('bakedPublicId');
      expect(mockAttachPhoto).toHaveBeenCalledWith('user-jwt', 'avatar-1', {
        sourceType: 'user_asset',
        sourceAssetId: 'asset-42',
        angle: 'front',
        expression: 'confident',
      });
    });

    it('PATCH /api/face-avatars/:id/photos/:photoId updates photo metadata and returns 200 { photo } without internal public IDs', async () => {
      mockJwtSession('user-jwt');

      const res = await request(app)
        .patch('/api/face-avatars/avatar-1/photos/photo-1')
        .set('Authorization', 'Bearer valid-jwt-token')
        .send({ expression: 'excited', isPrimary: true, sortOrder: 2 });

      expect(res.status).toBe(200);
      expect(res.body).toEqual({ photo: PUBLIC_SAMPLE_PHOTO });
      expect(res.body.photo).not.toHaveProperty('rawPublicId');
      expect(res.body.photo).not.toHaveProperty('bakedPublicId');
      expect(mockUpdatePhoto).toHaveBeenCalledWith(
        'user-jwt',
        'avatar-1',
        'photo-1',
        { expression: 'excited', isPrimary: true, sortOrder: 2 }
      );
    });

    it('PATCH /api/face-avatars/:id/photos/reorder routes before :photoId and returns 200 { success: true, photos } without internal public IDs', async () => {
      mockJwtSession('user-jwt');
      const secondPhoto = {
        ...SAMPLE_PHOTO,
        id: 'photo-2',
        isPrimary: false,
        sortOrder: 1,
      };
      mockReorderAvatarPhotos.mockResolvedValueOnce([
        { ...secondPhoto, isPrimary: true, sortOrder: 0 },
        { ...SAMPLE_PHOTO, isPrimary: false, sortOrder: 1 },
      ]);

      const res = await request(app)
        .patch('/api/face-avatars/avatar-1/photos/reorder')
        .set('Authorization', 'Bearer valid-jwt-token')
        .send({ photoIds: ['photo-2', 'photo-1'] });

      expect(res.status).toBe(200);
      expect(res.body).toEqual({
        success: true,
        photos: [
          {
            ...PUBLIC_SAMPLE_PHOTO,
            id: 'photo-2',
            isPrimary: true,
            sortOrder: 0,
          },
          {
            ...PUBLIC_SAMPLE_PHOTO,
            id: 'photo-1',
            isPrimary: false,
            sortOrder: 1,
          },
        ],
      });
      expect(res.body.photos[0]).not.toHaveProperty('rawPublicId');
      expect(res.body.photos[0]).not.toHaveProperty('bakedPublicId');
      expect(mockReorderAvatarPhotos).toHaveBeenCalledWith(
        'user-jwt',
        'avatar-1',
        ['photo-2', 'photo-1']
      );
      expect(mockUpdatePhoto).not.toHaveBeenCalled();
    });

    it('PATCH /api/face-avatars/:id/photos/reorder returns 409 { success: false, error, code: PHOTO_LIST_STALE, photos } with serialized canonical photos', async () => {
      mockJwtSession('user-jwt');
      mockReorderAvatarPhotos.mockRejectedValueOnce(
        new FaceAvatarConflictError(
          'Avatar photo list has changed. Please refresh and try again.',
          'PHOTO_LIST_STALE',
          [SAMPLE_PHOTO as never]
        )
      );

      const res = await request(app)
        .patch('/api/face-avatars/avatar-1/photos/reorder')
        .set('Authorization', 'Bearer valid-jwt-token')
        .send({ photoIds: ['photo-1', 'stale-photo'] });

      expect(res.status).toBe(409);
      expect(res.body).toEqual({
        success: false,
        error: 'Avatar photo list has changed. Please refresh and try again.',
        code: 'PHOTO_LIST_STALE',
        photos: [PUBLIC_SAMPLE_PHOTO],
      });
      expect(res.body.photos[0]).not.toHaveProperty('rawPublicId');
      expect(res.body.photos[0]).not.toHaveProperty('bakedPublicId');
    });

    it('PATCH /api/face-avatars/:id/photos/reorder rejects duplicate, empty, or oversized photoIds with 400', async () => {
      for (const payload of [
        { photoIds: ['photo-1', 'photo-1'] },
        { photoIds: ['photo-1', ' photo-1 '] },
        { photoIds: [] },
        { photoIds: ['   '] },
        { photoIds: Array.from({ length: 21 }, (_, i) => `photo-${i}`) },
        { photoIds: ['photo-1'], extra: true },
      ]) {
        mockJwtSession('user-jwt');
        const res = await request(app)
          .patch('/api/face-avatars/avatar-1/photos/reorder')
          .set('Authorization', 'Bearer valid-jwt-token')
          .send(payload);

        expect(res.status).toBe(400);
        expect(res.body).toEqual({
          error: expect.any(String),
          code: 'INVALID_FACE_AVATAR_INPUT',
        });
      }
      expect(mockReorderAvatarPhotos).not.toHaveBeenCalled();
    });

    it('PATCH /api/face-avatars/:id/photos/reorder returns 404 when avatar is not owned', async () => {
      mockJwtSession('user-jwt');
      mockReorderAvatarPhotos.mockRejectedValueOnce(
        new FaceAvatarNotFoundError()
      );

      const res = await request(app)
        .patch('/api/face-avatars/other-avatar/photos/reorder')
        .set('Authorization', 'Bearer valid-jwt-token')
        .send({ photoIds: ['photo-1'] });

      expect(res.status).toBe(404);
      expect(res.body).toEqual({
        error: 'Face avatar not found',
        code: 'FACE_AVATAR_NOT_FOUND',
      });
    });

    it('DELETE /api/face-avatars/:id/photos/:photoId deletes photo and returns 200 { deleted: true, promotedPrimaryPhotoId }', async () => {
      mockJwtSession('user-jwt');
      mockDeletePhoto.mockResolvedValueOnce({
        deleted: true,
        promotedPrimaryPhotoId: 'photo-2',
      });

      const res = await request(app)
        .delete('/api/face-avatars/avatar-1/photos/photo-1')
        .set('Authorization', 'Bearer valid-jwt-token');

      expect(res.status).toBe(200);
      expect(res.body).toEqual({
        deleted: true,
        promotedPrimaryPhotoId: 'photo-2',
      });
      expect(mockDeletePhoto).toHaveBeenCalledWith(
        'user-jwt',
        'avatar-1',
        'photo-1'
      );
    });

    it('POST /api/face-avatars/youtube-import/preview returns 200 { channelId, channelTitle, channelThumbnailUrl, videos, previewToken }', async () => {
      mockJwtSession('user-jwt');

      const res = await request(app)
        .post('/api/face-avatars/youtube-import/preview')
        .set('Authorization', 'Bearer valid-jwt-token')
        .send({ channelInput: '@creator' });

      expect(res.status).toBe(200);
      expect(res.body).toEqual({
        channelId: 'UC1234567890123456789012',
        channelTitle: 'Creator Channel',
        channelThumbnailUrl: 'https://yt3.ggpht.com/avatar.jpg',
        videos: [
          {
            videoId: 'dQw4w9WgXcQ',
            title: 'Episode 1',
            previewUrl: 'https://i.ytimg.com/vi/dQw4w9WgXcQ/hqdefault.jpg',
            publishedAt: '2026-01-01T00:00:00Z',
          },
        ],
        previewToken: 'mockPayload.mockSignature',
      });
      expect(mockPreviewChannelThumbnails).toHaveBeenCalledWith(
        'user-jwt',
        '@creator'
      );
    });

    it('POST /api/face-avatars/:id/youtube-import/commit returns 201 { photo, warnings }', async () => {
      mockJwtSession('user-jwt');

      const res = await request(app)
        .post('/api/face-avatars/avatar-1/youtube-import/commit')
        .set('Authorization', 'Bearer valid-jwt-token')
        .send({
          videoId: 'dQw4w9WgXcQ',
          previewToken: 'mockPayload.mockSignature',
          crop: { x: 0.1, y: 0.1, width: 0.5, height: 0.5 },
        });

      expect(res.status).toBe(201);
      expect(res.body).toEqual({
        photo: PUBLIC_SAMPLE_PHOTO,
        warnings: ['low_resolution'],
      });
      expect(res.body.photo).not.toHaveProperty('rawPublicId');
      expect(res.body.photo).not.toHaveProperty('bakedPublicId');
      expect(mockCommitYouTubeVideoCrop).toHaveBeenCalledWith(
        'user-jwt',
        'avatar-1',
        {
          videoId: 'dQw4w9WgXcQ',
          previewToken: 'mockPayload.mockSignature',
          crop: { x: 0.1, y: 0.1, width: 0.5, height: 0.5 },
        }
      );
    });
  });

  describe('strict input & path parameter validation', () => {
    it.each([
      {
        field: 'rawUrl',
        payload: {
          expression: 'neutral',
          rawUrl: 'https://evil.example/a.png',
        },
      },
      {
        field: 'bakedUrl',
        payload: {
          expression: 'neutral',
          bakedUrl: 'https://evil.example/b.png',
        },
      },
      {
        field: 'rawPublicId',
        payload: { expression: 'neutral', rawPublicId: 'other-user/secret' },
      },
      {
        field: 'avatarId',
        payload: { expression: 'neutral', avatarId: 'other-avatar' },
      },
    ])(
      'PATCH /:id/photos/:photoId rejects immutable field "$field" with 400 INVALID_FACE_AVATAR_INPUT',
      async ({ payload }) => {
        mockJwtSession('user-jwt');

        const res = await request(app)
          .patch('/api/face-avatars/avatar-1/photos/photo-1')
          .set('Authorization', 'Bearer valid-jwt-token')
          .send(payload);

        expect(res.status).toBe(400);
        expect(res.body).toEqual({
          error: expect.any(String),
          code: 'INVALID_FACE_AVATAR_INPUT',
        });
        expect(mockUpdatePhoto).not.toHaveBeenCalled();
      }
    );

    it.each([
      {
        desc: 'missing previewToken',
        payload: {
          videoId: 'dQw4w9WgXcQ',
        },
      },
      {
        desc: 'raw URL as videoId',
        payload: {
          videoId: 'https://i.ytimg.com/vi/dQw4w9WgXcQ/maxresdefault.jpg',
          previewToken: 'mockPayload.mockSignature',
        },
      },
      {
        desc: 'extra imageUrl field',
        payload: {
          videoId: 'dQw4w9WgXcQ',
          previewToken: 'mockPayload.mockSignature',
          imageUrl: 'http://169.254.169.254/latest/meta-data',
        },
      },
      {
        desc: 'extra url field',
        payload: {
          videoId: 'dQw4w9WgXcQ',
          previewToken: 'mockPayload.mockSignature',
          url: 'https://i.ytimg.com/vi/dQw4w9WgXcQ/maxresdefault.jpg',
        },
      },
    ])(
      'POST /:id/youtube-import/commit rejects $desc with 400 INVALID_FACE_AVATAR_INPUT',
      async ({ payload }) => {
        mockJwtSession('user-jwt');

        const res = await request(app)
          .post('/api/face-avatars/avatar-1/youtube-import/commit')
          .set('Authorization', 'Bearer valid-jwt-token')
          .send(payload);

        expect(res.status).toBe(400);
        expect(res.body).toEqual({
          error: expect.any(String),
          code: 'INVALID_FACE_AVATAR_INPUT',
        });
        expect(mockCommitYouTubeVideoCrop).not.toHaveBeenCalled();
      }
    );

    it('rejects overly long, whitespace-only, whitespace-padded, or control-char path params with 400 INVALID_FACE_AVATAR_INPUT', async () => {
      const longId = 'a'.repeat(129);
      const invalidPaths = [
        `/api/face-avatars/${longId}`,
        '/api/face-avatars/%20%20',
        '/api/face-avatars/%20avatar-1',
        '/api/face-avatars/avatar-1%20',
        '/api/face-avatars/avatar%00id',
        '/api/face-avatars/avatar%0aid',
      ];

      for (const path of invalidPaths) {
        mockJwtSession('user-jwt');
        const res = await request(app)
          .get(path)
          .set('Authorization', 'Bearer valid-jwt-token');

        expect(res.status).toBe(400);
        expect(res.body).toEqual({
          error: expect.any(String),
          code: 'INVALID_FACE_AVATAR_INPUT',
        });
      }

      for (const badPhotoId of [longId, '%20photo-1', 'photo-1%20']) {
        mockJwtSession('user-jwt');
        const invalidPhotoRes = await request(app)
          .delete(`/api/face-avatars/avatar-1/photos/${badPhotoId}`)
          .set('Authorization', 'Bearer valid-jwt-token');

        expect(invalidPhotoRes.status).toBe(400);
        expect(invalidPhotoRes.body).toEqual({
          error: expect.any(String),
          code: 'INVALID_FACE_AVATAR_INPUT',
        });
      }
      expect(mockGetAvatarById).not.toHaveBeenCalled();
      expect(mockDeletePhoto).not.toHaveBeenCalled();
    });

    it.each([
      {
        label: 'PATCH /:id',
        path: '/api/face-avatars/avatar-1',
        serviceMock: mockUpdateAvatar,
      },
      {
        label: 'PATCH /:id/photos/:photoId',
        path: '/api/face-avatars/avatar-1/photos/photo-1',
        serviceMock: mockUpdatePhoto,
      },
    ])(
      '$label rejects missing body (no Content-Type), JSON array body ([]), and empty object ({}) with 400 INVALID_FACE_AVATAR_INPUT',
      async ({ path, serviceMock }) => {
        // Missing body & no Content-Type
        mockJwtSession('user-jwt');
        const noBodyRes = await request(app)
          .patch(path)
          .set('Authorization', 'Bearer valid-jwt-token');
        expect(noBodyRes.status).toBe(400);
        expect(noBodyRes.body).toEqual({
          error: expect.any(String),
          code: 'INVALID_FACE_AVATAR_INPUT',
        });

        // JSON array body
        mockJwtSession('user-jwt');
        const arrayRes = await request(app)
          .patch(path)
          .set('Authorization', 'Bearer valid-jwt-token')
          .set('Content-Type', 'application/json')
          .send('[]');
        expect(arrayRes.status).toBe(400);
        expect(arrayRes.body).toEqual({
          error: expect.any(String),
          code: 'INVALID_FACE_AVATAR_INPUT',
        });

        // Empty object body
        mockJwtSession('user-jwt');
        const emptyObjRes = await request(app)
          .patch(path)
          .set('Authorization', 'Bearer valid-jwt-token')
          .send({});
        expect(emptyObjRes.status).toBe(400);
        expect(emptyObjRes.body).toEqual({
          error: expect.any(String),
          code: 'INVALID_FACE_AVATAR_INPUT',
        });

        expect(serviceMock).not.toHaveBeenCalled();
      }
    );
  });

  describe('security headers & upload rate-limit middleware', () => {
    it.each(['/api/face-avatars', '/api/face-avatars/avatar-1'])(
      'emits private anti-cache headers on session-authenticated GET %s',
      async path => {
        mockJwtSession('user-jwt');

        const res = await request(app)
          .get(path)
          .set('Authorization', 'Bearer valid-jwt-token');

        expect(res.status).toBe(200);
        expect(res.headers['cache-control']).toBe('private, no-store');
        expect(res.headers['vary']).toContain('Authorization');
        expect(res.headers['vary']).toContain('Cookie');
      }
    );

    it.each(['/api/face-avatars', '/api/face-avatars/avatar-1'])(
      'emits private anti-cache headers on API-key-authenticated GET %s',
      async path => {
        const apiKey = makeDynamicApiKey('live');
        mockApiKeyUser(apiKey, ['thumbnails:read'], 'user-cli');

        const res = await request(app)
          .get(path)
          .set('Authorization', `Bearer ${apiKey}`);

        expect(res.status).toBe(200);
        expect(res.headers['cache-control']).toBe('private, no-store');
        expect(res.headers['vary']).toContain('Authorization');
        expect(res.headers['vary']).toContain('Cookie');
      }
    );

    it.each([
      {
        label: 'POST /youtube-import/preview',
        path: '/api/face-avatars/youtube-import/preview',
        payload: { channelInput: '@creator' },
        expectedStatus: 200,
      },
      {
        label: 'POST /:id/photos',
        path: '/api/face-avatars/avatar-1/photos',
        payload: { sourceType: 'user_asset', sourceAssetId: 'asset-42' },
        expectedStatus: 201,
      },
      {
        label: 'POST /:id/youtube-import/commit',
        path: '/api/face-avatars/avatar-1/youtube-import/commit',
        payload: {
          videoId: 'dQw4w9WgXcQ',
          previewToken: 'mockPayload.mockSignature',
        },
        expectedStatus: 201,
      },
    ])(
      'emits X-RateLimit-Limit and RateLimit-Limit on $label',
      async ({ path, payload, expectedStatus }) => {
        mockJwtSession('user-ratelimit-check');

        const res = await request(app)
          .post(path)
          .set('Authorization', 'Bearer valid-jwt-token')
          .send(payload);

        expect(res.status).toBe(expectedStatus);
        expect(res.headers['x-ratelimit-limit']).toBe('50');
        expect(res.headers['ratelimit-limit']).toBe('50');
      }
    );
  });

  describe('error handling (domain preservation + CWE-209 redaction)', () => {
    it('returns 500 INTERNAL_ERROR without leaking unexpected Prisma/internal error details', async () => {
      mockJwtSession('user-jwt');
      const internalSecret =
        'PrismaClientKnownRequestError: relation "face_avatars" column "internal_token" violates constraint';
      mockListAvatars.mockRejectedValueOnce(new Error(internalSecret));

      const res = await request(app)
        .get('/api/face-avatars')
        .set('Authorization', 'Bearer valid-jwt-token');

      expect(res.status).toBe(500);
      expect(res.body).toEqual({
        error: 'Internal server error',
        code: 'INTERNAL_ERROR',
      });
      expect(JSON.stringify(res.body)).not.toContain('Prisma');
      expect(JSON.stringify(res.body)).not.toContain('internal_token');
      expect(mockLoggerError).toHaveBeenCalled();
    });

    it.each([
      {
        label: '404 FaceAvatarNotFoundError',
        err: new FaceAvatarNotFoundError('Face avatar not found'),
        expectedStatus: 404,
        expectedCode: 'FACE_AVATAR_NOT_FOUND',
        expectedMessage: 'Face avatar not found',
      },
      {
        label: '403 FaceAvatarLimitError',
        err: new FaceAvatarLimitError(
          'Upgrade to create more face avatars.',
          'AVATAR_LIMIT_REACHED'
        ),
        expectedStatus: 403,
        expectedCode: 'AVATAR_LIMIT_REACHED',
        expectedMessage: 'Upgrade to create more face avatars.',
      },
      {
        label: '429 YOUTUBE_IMPORT_RATE_LIMITED',
        err: new FaceAvatarError(
          'Too many YouTube channel lookups. Please wait a few minutes.',
          429,
          'YOUTUBE_IMPORT_RATE_LIMITED'
        ),
        expectedStatus: 429,
        expectedCode: 'YOUTUBE_IMPORT_RATE_LIMITED',
        expectedMessage:
          'Too many YouTube channel lookups. Please wait a few minutes.',
      },
      {
        label: '503 YOUTUBE_QUOTA_EXCEEDED',
        err: new FaceAvatarError(
          'Daily YouTube import quota reached. Please try again tomorrow.',
          503,
          'YOUTUBE_QUOTA_EXCEEDED'
        ),
        expectedStatus: 503,
        expectedCode: 'YOUTUBE_QUOTA_EXCEEDED',
        expectedMessage:
          'Daily YouTube import quota reached. Please try again tomorrow.',
      },
    ])(
      'preserves status and code for $label',
      async ({ err, expectedStatus, expectedCode, expectedMessage }) => {
        mockJwtSession('user-jwt');
        mockCreateAvatar.mockRejectedValueOnce(err);

        const res = await request(app)
          .post('/api/face-avatars')
          .set('Authorization', 'Bearer valid-jwt-token')
          .send({ name: 'My Avatar' });

        expect(res.status).toBe(expectedStatus);
        expect(res.body).toEqual({
          error: expectedMessage,
          code: expectedCode,
        });
      }
    );
  });

  describe('Express 10 MiB JSON limit parity with 7 MiB base64 uploads', () => {
    it('accepts a 7 MiB base64 JSON upload through real requestSizeLimit + express.json({ limit: "10mb" }) without 413', async () => {
      const sizedApp = express();
      sizedApp.use(requestSizeLimit);
      sizedApp.use(express.json({ limit: '10mb' }));
      sizedApp.use('/api/face-avatars', faceAvatarRoutes);

      mockJwtSession('user-7mib-upload');

      const exactSevenMiB = Buffer.alloc(7 * 1024 * 1024, 0x2a);
      const imageData = `data:image/jpeg;base64,${exactSevenMiB.toString('base64')}`;

      const res = await request(sizedApp)
        .post('/api/face-avatars/avatar-1/photos')
        .set('Authorization', 'Bearer valid-jwt-token')
        .send({
          sourceType: 'upload',
          imageData,
        });

      expect(res.status).toBe(201);
      expect(res.body).toEqual({ photo: PUBLIC_SAMPLE_PHOTO, warnings: [] });
      expect(mockAttachPhoto).toHaveBeenCalledWith(
        'user-7mib-upload',
        'avatar-1',
        {
          sourceType: 'upload',
          imageData,
        }
      );
    });
  });

  describe('POST /postgen-polish & GET /postgen-polish/:jobId', () => {
    it('routes GET /postgen-polish/:jobId cleanly without matching GET /:id', async () => {
      mockJwtSession('user-polish');
      mockGetPostGenJob.mockResolvedValueOnce({
        id: 'polish-job-1',
        avatarId: null,
        passType: 'relight',
        tier: 'pro',
        status: 'completed',
        modelLabel: 'Nano Banana 3',
        resultUrl: 'https://res.cloudinary.com/demo/p.jpg',
        resultWidth: 1280,
        resultHeight: 720,
        creditsReserved: 20,
        creditsRefunded: 0,
        errorMessage: null,
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
      });

      const res = await request(app)
        .get('/api/face-avatars/postgen-polish/polish-job-1')
        .set('Authorization', 'Bearer valid-jwt-token');

      expect(res.status).toBe(200);
      expect(res.body.job.id).toBe('polish-job-1');
      expect(mockGetAvatarById).not.toHaveBeenCalled();
    });

    it('rejects face-crop pass without faceBox with 400 and accepts valid relight with 202', async () => {
      mockJwtSession('user-polish');
      const badRes = await request(app)
        .post('/api/face-avatars/postgen-polish')
        .set('Authorization', 'Bearer valid-jwt-token')
        .send({
          sourceImage: 'https://cdn.example.com/thumb.jpg',
          passType: 'pore_restore',
          tier: 'pro',
        });
      expect(badRes.status).toBe(400);
      expect(mockStartPostGenPass).not.toHaveBeenCalled();

      mockJwtSession('user-polish');
      mockStartPostGenPass.mockResolvedValueOnce({
        id: 'polish-job-2',
        avatarId: null,
        passType: 'relight',
        tier: 'pro',
        status: 'queued',
        modelLabel: 'Nano Banana 3',
        resultUrl: null,
        resultWidth: null,
        resultHeight: null,
        creditsReserved: 20,
        creditsRefunded: 0,
        errorMessage: null,
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
      });

      const okRes = await request(app)
        .post('/api/face-avatars/postgen-polish')
        .set('Authorization', 'Bearer valid-jwt-token')
        .set('Idempotency-Key', 'idem-polish-2')
        .send({
          sourceImage: 'https://cdn.example.com/thumb.jpg',
          passType: 'relight',
        });

      expect(okRes.status).toBe(202);
      expect(mockStartPostGenPass).toHaveBeenCalledWith(
        expect.objectContaining({
          userId: 'user-polish',
          passType: 'relight',
          tier: 'pro',
          idempotencyKey: 'idem-polish-2',
        })
      );
    });
  });
});
