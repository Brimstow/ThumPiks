import * as apiUtils from '../../../utils/api';
import {
  attachAvatarPhoto,
  commitYouTubeVideo,
  createFaceAvatar,
  deleteAvatarPhoto,
  deleteFaceAvatar,
  FaceAvatarApiError,
  getFaceAvatar,
  listFaceAvatars,
  previewYouTubeChannel,
  reorderAvatarPhotos,
  updateAvatarPhoto,
  updateFaceAvatar,
} from '../services/faceAvatarApi';
import type { FaceAvatarPhotoRecord, FaceAvatarRecord } from '../types';

function makeJsonResponse(
  body: unknown,
  ok = true,
  status = ok ? 200 : 400
): Response {
  return {
    ok,
    status,
    json: async () => body,
  } as Response;
}

const VALID_PHOTO: FaceAvatarPhotoRecord = {
  id: 'photo-1',
  avatarId: 'avatar-1',
  sourceType: 'upload',
  sourceAssetRefId: null,
  rawUrl: 'https://res.cloudinary.com/demo/image/upload/v1/face.png',
  bakedUrl: null,
  angle: 'front',
  expression: 'neutral',
  qualityScore: 0.95,
  isPrimary: true,
  sortOrder: 0,
  createdAt: '2026-01-01T00:00:00.000Z',
};

const VALID_AVATAR: FaceAvatarRecord = {
  id: 'avatar-1',
  userId: 'user-1',
  name: 'Primary Host',
  isDefault: true,
  framingPreset: '85mm_portrait',
  preserveTraitsJson: { keepGlasses: true },
  bakedRecipeJson: {},
  createdAt: '2026-01-01T00:00:00.000Z',
  updatedAt: '2026-01-01T00:00:00.000Z',
  photos: [VALID_PHOTO],
};

describe('faceAvatarApi', () => {
  afterEach(() => {
    jest.restoreAllMocks();
  });

  it('lists and fetches avatars with AbortSignal and URI-encoded IDs', async () => {
    const controller = new AbortController();
    const authGetSpy = jest
      .spyOn(apiUtils, 'authGet')
      .mockResolvedValueOnce(makeJsonResponse({ avatars: [VALID_AVATAR] }))
      .mockResolvedValueOnce(makeJsonResponse({ avatar: VALID_AVATAR }));

    const list = await listFaceAvatars({ signal: controller.signal });
    expect(list).toEqual([VALID_AVATAR]);
    expect(authGetSpy).toHaveBeenNthCalledWith(1, '/api/face-avatars', {
      signal: controller.signal,
    });

    const single = await getFaceAvatar('av/1 2', { signal: controller.signal });
    expect(single).toEqual(VALID_AVATAR);
    expect(authGetSpy).toHaveBeenNthCalledWith(
      2,
      '/api/face-avatars/av%2F1%202',
      { signal: controller.signal }
    );
  });

  it('creates, updates, and deletes avatars', async () => {
    const authPostSpy = jest
      .spyOn(apiUtils, 'authPost')
      .mockResolvedValueOnce(makeJsonResponse({ avatar: VALID_AVATAR }, true, 201));
    const authPatchSpy = jest
      .spyOn(apiUtils, 'authPatch')
      .mockResolvedValueOnce(
        makeJsonResponse({ avatar: { ...VALID_AVATAR, name: 'Renamed' } })
      );
    const authDeleteSpy = jest
      .spyOn(apiUtils, 'authDelete')
      .mockResolvedValueOnce(makeJsonResponse({ deleted: true }));

    const created = await createFaceAvatar({
      name: 'Primary Host',
      isDefault: true,
      framingPreset: '85mm_portrait',
    });
    expect(created.id).toBe('avatar-1');
    expect(authPostSpy).toHaveBeenCalledWith('/api/face-avatars', {
      name: 'Primary Host',
      isDefault: true,
      framingPreset: '85mm_portrait',
    });

    const updated = await updateFaceAvatar('avatar/1', { name: 'Renamed' });
    expect(updated.name).toBe('Renamed');
    expect(authPatchSpy).toHaveBeenCalledWith('/api/face-avatars/avatar%2F1', {
      name: 'Renamed',
    });

    await expect(deleteFaceAvatar('avatar/1')).resolves.toBeUndefined();
    expect(authDeleteSpy).toHaveBeenCalledWith('/api/face-avatars/avatar%2F1');
  });

  it('attaches, updates, and deletes avatar photos', async () => {
    const authPostSpy = jest
      .spyOn(apiUtils, 'authPost')
      .mockResolvedValueOnce(
        makeJsonResponse(
          { photo: VALID_PHOTO, warnings: ['Soft focus warning', ''] },
          true,
          201
        )
      );
    const authPatchSpy = jest
      .spyOn(apiUtils, 'authPatch')
      .mockResolvedValueOnce(
        makeJsonResponse({ photo: { ...VALID_PHOTO, expression: 'confident' } })
      );
    const authDeleteSpy = jest
      .spyOn(apiUtils, 'authDelete')
      .mockResolvedValueOnce(
        makeJsonResponse({ deleted: true, promotedPrimaryPhotoId: 'ph/2' })
      )
      .mockResolvedValueOnce(makeJsonResponse({ deleted: true }));

    const attached = await attachAvatarPhoto('av/1', {
      sourceType: 'user_asset',
      sourceAssetId: 'ua-1',
    });
    expect(attached).toEqual({
      photo: VALID_PHOTO,
      warnings: ['Soft focus warning'],
    });
    expect(authPostSpy).toHaveBeenCalledWith('/api/face-avatars/av%2F1/photos', {
      sourceType: 'user_asset',
      sourceAssetId: 'ua-1',
    });

    const patched = await updateAvatarPhoto('av/1', 'ph/1', {
      expression: 'confident',
    });
    expect(patched.expression).toBe('confident');
    expect(authPatchSpy).toHaveBeenCalledWith(
      '/api/face-avatars/av%2F1/photos/ph%2F1',
      { expression: 'confident' }
    );

    await expect(deleteAvatarPhoto('av/1', 'ph/1')).resolves.toEqual({
      promotedPrimaryPhotoId: 'ph/2',
    });
    expect(authDeleteSpy).toHaveBeenNthCalledWith(
      1,
      '/api/face-avatars/av%2F1/photos/ph%2F1'
    );

    await expect(deleteAvatarPhoto('av/1', 'ph/2')).resolves.toEqual({
      promotedPrimaryPhotoId: null,
    });
  });

  it('previews YouTube channels with AbortSignal, validates previewToken, and commits { videoId, previewToken, crop? }', async () => {
    const controller = new AbortController();
    const authPostSpy = jest
      .spyOn(apiUtils, 'authPost')
      .mockResolvedValueOnce(
        makeJsonResponse({
          channelId: 'UC123456',
          channelTitle: 'Creator',
          channelThumbnailUrl: 'https://yt3.ggpht.com/a.jpg',
          previewToken: 'signed-preview-token-123',
          videos: [
            {
              videoId: 'dQw4w9WgXcQ',
              title: 'Demo',
              previewUrl: 'https://i.ytimg.com/vi/dQw4w9WgXcQ/hqdefault.jpg',
            },
          ],
        })
      )
      .mockResolvedValueOnce(
        makeJsonResponse({ photo: VALID_PHOTO, warnings: [] }, true, 201)
      )
      .mockResolvedValueOnce(
        makeJsonResponse({ photo: VALID_PHOTO, warnings: [] }, true, 201)
      );

    const preview = await previewYouTubeChannel('@creator', {
      signal: controller.signal,
    });
    expect(preview.channelId).toBe('UC123456');
    expect(preview.previewToken).toBe('signed-preview-token-123');
    expect(preview.videos).toHaveLength(1);
    expect(authPostSpy).toHaveBeenNthCalledWith(
      1,
      '/api/face-avatars/youtube-import/preview',
      { channelInput: '@creator' },
      { signal: controller.signal }
    );

    const committed = await commitYouTubeVideo('av/1', {
      videoId: 'dQw4w9WgXcQ',
      previewToken: 'signed-preview-token-123',
      crop: { x: 0.25, y: 0.05, width: 0.5, height: 0.9 },
    });
    expect(committed.photo.id).toBe('photo-1');
    expect(authPostSpy).toHaveBeenNthCalledWith(
      2,
      '/api/face-avatars/av%2F1/youtube-import/commit',
      {
        videoId: 'dQw4w9WgXcQ',
        previewToken: 'signed-preview-token-123',
        crop: { x: 0.25, y: 0.05, width: 0.5, height: 0.9 },
      }
    );

    await commitYouTubeVideo('av/1', {
      videoId: 'dQw4w9WgXcQ',
      previewToken: 'signed-preview-token-123',
    });
    expect(authPostSpy).toHaveBeenNthCalledWith(
      3,
      '/api/face-avatars/av%2F1/youtube-import/commit',
      {
        videoId: 'dQw4w9WgXcQ',
        previewToken: 'signed-preview-token-123',
      }
    );
  });

  it('rejects YouTube preview responses missing or with blank previewToken', async () => {
    jest
      .spyOn(apiUtils, 'authPost')
      .mockResolvedValueOnce(
        makeJsonResponse({
          channelId: 'UC123456',
          channelTitle: 'Creator',
          channelThumbnailUrl: null,
          videos: [],
        })
      )
      .mockResolvedValueOnce(
        makeJsonResponse({
          channelId: 'UC123456',
          channelTitle: 'Creator',
          channelThumbnailUrl: null,
          previewToken: '   ',
          videos: [],
        })
      );

    await expect(previewYouTubeChannel('@creator')).rejects.toThrow(
      FaceAvatarApiError
    );
    await expect(previewYouTubeChannel('@creator')).rejects.toThrow(
      FaceAvatarApiError
    );
  });

  it('throws FaceAvatarApiError on non-JSON error bodies and malformed 200 envelopes', async () => {
    jest.spyOn(apiUtils, 'authGet').mockResolvedValueOnce({
      ok: false,
      status: 502,
      json: async () => {
        throw new SyntaxError('Unexpected token < in JSON');
      },
    } as unknown as Response);

    await expect(listFaceAvatars()).rejects.toThrow(FaceAvatarApiError);

    // Malformed 200: { avatars: [null] }
    jest
      .spyOn(apiUtils, 'authGet')
      .mockResolvedValueOnce(makeJsonResponse({ avatars: [null] }));
    await expect(listFaceAvatars()).rejects.toThrow(FaceAvatarApiError);

    // Malformed 200: { avatar: { id: 'a' } } missing name/photos
    jest
      .spyOn(apiUtils, 'authGet')
      .mockResolvedValueOnce(makeJsonResponse({ avatar: { id: 'a' } }));
    await expect(getFaceAvatar('a')).rejects.toThrow(FaceAvatarApiError);

    // Malformed 200: { photo: null } and { photo: {} }
    jest
      .spyOn(apiUtils, 'authPost')
      .mockResolvedValueOnce(makeJsonResponse({ photo: null }, true, 201))
      .mockResolvedValueOnce(makeJsonResponse({ photo: {} }, true, 201))
      .mockResolvedValueOnce(
        makeJsonResponse({
          channelId: 'UC123',
          channelTitle: 'Test',
          channelThumbnailUrl: null,
          videos: [null],
        })
      );

    await expect(
      attachAvatarPhoto('av-1', { sourceType: 'user_asset', sourceAssetId: 'u1' })
    ).rejects.toThrow(FaceAvatarApiError);

    await expect(
      commitYouTubeVideo('av-1', {
        videoId: 'dQw4w9WgXcQ',
        previewToken: 'signed-preview-token-123',
      })
    ).rejects.toThrow(FaceAvatarApiError);

    await expect(previewYouTubeChannel('@test')).rejects.toThrow(
      FaceAvatarApiError
    );
  });

  it('reorders avatar photos via PATCH /photos/reorder and returns canonical ordered photos', async () => {
    const photo2: FaceAvatarPhotoRecord = {
      ...VALID_PHOTO,
      id: 'photo-2',
      isPrimary: true,
      sortOrder: 0,
    };
    const photo1: FaceAvatarPhotoRecord = {
      ...VALID_PHOTO,
      id: 'photo-1',
      isPrimary: false,
      sortOrder: 1,
    };

    const authPatchSpy = jest
      .spyOn(apiUtils, 'authPatch')
      .mockResolvedValueOnce(
        makeJsonResponse({ success: true, photos: [photo2, photo1] })
      );

    const reordered = await reorderAvatarPhotos('av/1', ['photo-2', 'photo-1']);
    expect(reordered).toEqual([photo2, photo1]);
    expect(authPatchSpy).toHaveBeenCalledWith(
      '/api/face-avatars/av%2F1/photos/reorder',
      { photoIds: ['photo-2', 'photo-1'] }
    );
  });

  it('attaches canonicalPhotos to FaceAvatarApiError when reorder returns 409 PHOTO_LIST_STALE', async () => {
    const canonical: FaceAvatarPhotoRecord[] = [
      { ...VALID_PHOTO, id: 'photo-3', isPrimary: true, sortOrder: 0 },
      { ...VALID_PHOTO, id: 'photo-1', isPrimary: false, sortOrder: 1 },
    ];

    jest.spyOn(apiUtils, 'authPatch').mockResolvedValueOnce(
      makeJsonResponse(
        {
          success: false,
          error: 'Avatar photo list is out of date.',
          code: 'PHOTO_LIST_STALE',
          photos: canonical,
        },
        false,
        409
      )
    );

    let caught: unknown;
    try {
      await reorderAvatarPhotos('avatar-1', ['photo-2', 'photo-1']);
    } catch (err) {
      caught = err;
    }

    expect(caught).toBeInstanceOf(FaceAvatarApiError);
    const apiErr = caught as FaceAvatarApiError;
    expect(apiErr.status).toBe(409);
    expect(apiErr.code).toBe('PHOTO_LIST_STALE');
    expect(apiErr.message).toBe('Avatar photo list is out of date.');
    expect(apiErr.canonicalPhotos).toEqual(canonical);
  });

  it('throws FaceAvatarApiError on malformed 200 reorder response', async () => {
    jest
      .spyOn(apiUtils, 'authPatch')
      .mockResolvedValueOnce(makeJsonResponse({ success: true, photos: [null] }));

    await expect(
      reorderAvatarPhotos('avatar-1', ['photo-1'])
    ).rejects.toThrow(FaceAvatarApiError);
  });
});
