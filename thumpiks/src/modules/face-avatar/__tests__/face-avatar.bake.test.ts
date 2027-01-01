import type { FaceAvatarPhoto } from '@prisma/client';
import { FaceAvatarService } from '../face-avatar.service';
import type { FaceAvatarRepository } from '../face-avatar.repository';
import { FaceAvatarNotFoundError } from '../types';

jest.mock('../../../utils/sharp-semaphore.util', () => ({
  sanitizeRasterImageBuffer: jest.fn(async (buf: Buffer) => ({
    buffer: buf,
    mimeType: 'image/jpeg',
    width: 1024,
    height: 1024,
    format: 'jpeg',
  })),
}));

function makePhoto(overrides: Partial<FaceAvatarPhoto> = {}): FaceAvatarPhoto {
  return {
    id: 'photo-1',
    avatarId: 'avatar-1',
    sourceType: 'upload',
    sourceAssetRefId: null,
    rawUrl: 'https://res.cloudinary.com/demo/image/upload/v1/raw.jpg',
    rawPublicId: 'face-avatars/user-1/avatar-1/raw-1',
    bakedUrl: null,
    bakedPublicId: null,
    angle: 'front',
    expression: 'neutral',
    qualityScore: 0.9,
    isPrimary: true,
    sortOrder: 0,
    pool: 'reference',
    isActiveReference: true,
    customLabel: null,
    customPrompt: null,
    modelLabel: null,
    createdAt: new Date('2027-01-01T00:00:00.000Z'),
    ...overrides,
  };
}

function makeDeps(photo: FaceAvatarPhoto | null) {
  const repository = {
    findPhotoTripleBound: jest.fn(async () => photo),
    withUserLock: jest.fn(
      async (_userId: string, fn: (tx: unknown) => Promise<unknown>) => fn({})
    ),
    updatePhotoBake: jest.fn(
      async (
        _photoId: string,
        _avatarId: string,
        bake: { bakedUrl: string; bakedPublicId: string }
      ) =>
        photo
          ? {
              ...photo,
              bakedUrl: bake.bakedUrl,
              bakedPublicId: bake.bakedPublicId,
            }
          : null
    ),
  };

  const cloudinary = {
    uploadFromBuffer: jest.fn(async () => ({
      url: 'https://res.cloudinary.com/demo/image/upload/v2/baked.jpg',
      secureUrl: 'https://res.cloudinary.com/demo/image/upload/v2/baked.jpg',
      publicId: 'face-avatars/user-1/avatar-1/baked-new',
      format: 'jpg',
      width: 1024,
      height: 1024,
      bytes: 12345,
      provider: 'cloudinary' as const,
      createdAt: new Date('2027-01-01T00:00:00.000Z'),
    })),
    delete: jest.fn(async () => ({
      success: true,
      publicId: 'face-avatars/user-1/avatar-1/baked-old',
      provider: 'cloudinary' as const,
    })),
  };

  const service = new FaceAvatarService({
    repository: repository as unknown as FaceAvatarRepository,
    cloudinary,
    expectedCloudName: 'demo',
    sleep: async () => undefined,
  });

  return { service, repository, cloudinary };
}

describe('FaceAvatarService.bakePhoto', () => {
  it('uploads baked JPEG, updates photo record, and destroys previous bakedPublicId with invalidate: true', async () => {
    const existing = makePhoto({
      bakedUrl: 'https://res.cloudinary.com/demo/image/upload/v1/old.jpg',
      bakedPublicId: 'face-avatars/user-1/avatar-1/baked-old',
    });
    const { service, repository, cloudinary } = makeDeps(existing);

    const updated = await service.bakePhoto(
      'user-1',
      'avatar-1',
      'photo-1',
      Buffer.from([0xff, 0xd8, 0xff, 0xe0])
    );

    expect(updated.bakedUrl).toBe(
      'https://res.cloudinary.com/demo/image/upload/v2/baked.jpg'
    );
    expect(cloudinary.uploadFromBuffer).toHaveBeenCalledWith(
      expect.any(Buffer),
      expect.objectContaining({
        folder: 'face-avatars/user-1/avatar-1',
        publicId: expect.stringMatching(/^baked-/),
        allowedFormats: ['jpg', 'png', 'webp'],
      })
    );
    expect(repository.updatePhotoBake).toHaveBeenCalledTimes(1);
    expect(cloudinary.delete).toHaveBeenCalledWith(
      'face-avatars/user-1/avatar-1/baked-old',
      { invalidate: true }
    );
  });

  it('rejects with 404 before uploading when photo fails triple-bound ownership check', async () => {
    const { service, cloudinary } = makeDeps(null);

    await expect(
      service.bakePhoto(
        'other-user',
        'avatar-1',
        'photo-1',
        Buffer.from([1, 2, 3])
      )
    ).rejects.toBeInstanceOf(FaceAvatarNotFoundError);
    expect(cloudinary.uploadFromBuffer).not.toHaveBeenCalled();
  });

  it('rolls back newly uploaded Cloudinary bake if DB update throws', async () => {
    const existing = makePhoto();
    const { service, repository, cloudinary } = makeDeps(existing);
    repository.updatePhotoBake.mockRejectedValueOnce(
      new Error('DB write failed')
    );

    await expect(
      service.bakePhoto('user-1', 'avatar-1', 'photo-1', Buffer.from([1, 2, 3]))
    ).rejects.toThrow('DB write failed');

    expect(cloudinary.delete).toHaveBeenCalledWith(
      'face-avatars/user-1/avatar-1/baked-new',
      { invalidate: true }
    );
  });
});
