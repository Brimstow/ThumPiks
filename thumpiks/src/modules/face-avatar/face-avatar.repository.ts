import type { FaceAvatarPhoto, Prisma, PrismaClient } from '@prisma/client';
import { getPrisma } from '../../utils/prisma-factory';
import type {
  AvatarAngle,
  ExpressionTag,
  FramingPreset,
  PhotoSourceType,
} from './types';

export type FaceAvatarWithPhotos = Prisma.FaceAvatarGetPayload<{
  include: { photos: true };
}>;

export interface CreateFaceAvatarRecordData {
  userId: string;
  name: string;
  isDefault: boolean;
  framingPreset?: FramingPreset | undefined;
  preserveTraitsJson?: Prisma.InputJsonValue | undefined;
}

export interface UpdateFaceAvatarRecordData {
  name?: string | undefined;
  isDefault?: boolean | undefined;
  framingPreset?: FramingPreset | undefined;
  preserveTraitsJson?: Prisma.InputJsonValue | undefined;
  bakedRecipeJson?: Prisma.InputJsonValue | undefined;
}

export interface CreateFaceAvatarPhotoRecordData {
  avatarId: string;
  sourceType: PhotoSourceType;
  sourceAssetRefId?: string | null | undefined;
  rawUrl: string;
  rawPublicId: string;
  bakedUrl?: string | null | undefined;
  bakedPublicId?: string | null | undefined;
  angle?: AvatarAngle | undefined;
  expression?: ExpressionTag | undefined;
  qualityScore?: number | null | undefined;
  isPrimary: boolean;
  sortOrder?: number | undefined;
}

export interface UpdateFaceAvatarPhotoRecordData {
  angle?: AvatarAngle | undefined;
  expression?: ExpressionTag | undefined;
  isPrimary?: boolean | undefined;
  sortOrder?: number | undefined;
}

export interface OwnedSourceAssetRecord {
  id: string;
  url: string;
}

const PHOTO_ORDER_BY: Prisma.FaceAvatarPhotoOrderByWithRelationInput[] = [
  { isPrimary: 'desc' },
  { sortOrder: 'asc' },
  { createdAt: 'asc' },
];

const AVATAR_ORDER_BY: Prisma.FaceAvatarOrderByWithRelationInput[] = [
  { isDefault: 'desc' },
  { updatedAt: 'desc' },
];

type PrismaQueryClient = PrismaClient | Prisma.TransactionClient;

function toAvatarCreateData(
  data: CreateFaceAvatarRecordData
): Prisma.FaceAvatarUncheckedCreateInput {
  return {
    userId: data.userId,
    name: data.name,
    isDefault: data.isDefault,
    ...(data.framingPreset !== undefined
      ? { framingPreset: data.framingPreset }
      : {}),
    ...(data.preserveTraitsJson !== undefined
      ? { preserveTraitsJson: data.preserveTraitsJson }
      : {}),
  };
}

function toAvatarUpdateData(
  data: UpdateFaceAvatarRecordData
): Prisma.FaceAvatarUpdateManyMutationInput {
  return {
    ...(data.name !== undefined ? { name: data.name } : {}),
    ...(data.isDefault !== undefined ? { isDefault: data.isDefault } : {}),
    ...(data.framingPreset !== undefined
      ? { framingPreset: data.framingPreset }
      : {}),
    ...(data.preserveTraitsJson !== undefined
      ? { preserveTraitsJson: data.preserveTraitsJson }
      : {}),
    ...(data.bakedRecipeJson !== undefined
      ? { bakedRecipeJson: data.bakedRecipeJson }
      : {}),
  };
}

function toPhotoCreateData(
  data: CreateFaceAvatarPhotoRecordData
): Prisma.FaceAvatarPhotoUncheckedCreateInput {
  return {
    avatarId: data.avatarId,
    sourceType: data.sourceType,
    rawUrl: data.rawUrl,
    rawPublicId: data.rawPublicId,
    isPrimary: data.isPrimary,
    ...(data.sourceAssetRefId !== undefined
      ? { sourceAssetRefId: data.sourceAssetRefId }
      : {}),
    ...(data.bakedUrl !== undefined ? { bakedUrl: data.bakedUrl } : {}),
    ...(data.bakedPublicId !== undefined
      ? { bakedPublicId: data.bakedPublicId }
      : {}),
    ...(data.angle !== undefined ? { angle: data.angle } : {}),
    ...(data.expression !== undefined ? { expression: data.expression } : {}),
    ...(data.qualityScore !== undefined
      ? { qualityScore: data.qualityScore }
      : {}),
    ...(data.sortOrder !== undefined ? { sortOrder: data.sortOrder } : {}),
  };
}

function toPhotoUpdateData(
  data: UpdateFaceAvatarPhotoRecordData
): Prisma.FaceAvatarPhotoUpdateInput {
  return {
    ...(data.angle !== undefined ? { angle: data.angle } : {}),
    ...(data.expression !== undefined ? { expression: data.expression } : {}),
    ...(data.isPrimary !== undefined ? { isPrimary: data.isPrimary } : {}),
    ...(data.sortOrder !== undefined ? { sortOrder: data.sortOrder } : {}),
  };
}

export class FaceAvatarRepository {
  private readonly prisma: PrismaClient;

  constructor(prisma?: PrismaClient) {
    this.prisma = prisma ?? getPrisma();
  }

  private getClient(tx?: Prisma.TransactionClient): PrismaQueryClient {
    return tx ?? this.prisma;
  }

  async withUserLock<T>(
    userId: string,
    fn: (tx: Prisma.TransactionClient) => Promise<T>
  ): Promise<T> {
    return this.prisma.$transaction(async tx => {
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext('face_avatar'), hashtext(${userId}))`;
      return fn(tx);
    });
  }

  async listByUser(
    userId: string,
    tx?: Prisma.TransactionClient
  ): Promise<FaceAvatarWithPhotos[]> {
    return this.getClient(tx).faceAvatar.findMany({
      where: { userId },
      orderBy: AVATAR_ORDER_BY,
      include: { photos: { orderBy: PHOTO_ORDER_BY } },
    });
  }

  async findByIdForUser(
    id: string,
    userId: string,
    tx?: Prisma.TransactionClient
  ): Promise<FaceAvatarWithPhotos | null> {
    return this.getClient(tx).faceAvatar.findFirst({
      where: { id, userId },
      include: { photos: { orderBy: PHOTO_ORDER_BY } },
    });
  }

  async countByUser(
    userId: string,
    tx?: Prisma.TransactionClient
  ): Promise<number> {
    return this.getClient(tx).faceAvatar.count({ where: { userId } });
  }

  async countPhotosByAvatar(
    avatarId: string,
    tx?: Prisma.TransactionClient
  ): Promise<number> {
    return this.getClient(tx).faceAvatarPhoto.count({ where: { avatarId } });
  }

  async clearDefaultForUser(
    userId: string,
    excludeAvatarId?: string,
    tx?: Prisma.TransactionClient
  ): Promise<void> {
    const where: Prisma.FaceAvatarWhereInput = { userId, isDefault: true };
    if (excludeAvatarId !== undefined) {
      where.id = { not: excludeAvatarId };
    }
    await this.getClient(tx).faceAvatar.updateMany({
      where,
      data: { isDefault: false },
    });
  }

  async createAvatar(
    data: CreateFaceAvatarRecordData,
    tx?: Prisma.TransactionClient
  ): Promise<FaceAvatarWithPhotos> {
    return this.getClient(tx).faceAvatar.create({
      data: toAvatarCreateData(data),
      include: { photos: { orderBy: PHOTO_ORDER_BY } },
    });
  }

  async updateAvatarForUser(
    id: string,
    userId: string,
    data: UpdateFaceAvatarRecordData,
    tx?: Prisma.TransactionClient
  ): Promise<FaceAvatarWithPhotos | null> {
    const updated = await this.getClient(tx).faceAvatar.updateMany({
      where: { id, userId },
      data: toAvatarUpdateData(data),
    });
    if (updated.count === 0) {
      return null;
    }
    return this.findByIdForUser(id, userId, tx);
  }

  async deleteAvatarForUser(
    id: string,
    userId: string,
    tx?: Prisma.TransactionClient
  ): Promise<boolean> {
    const deleted = await this.getClient(tx).faceAvatar.deleteMany({
      where: { id, userId },
    });
    return deleted.count > 0;
  }

  async clearPrimaryPhoto(
    avatarId: string,
    excludePhotoId?: string,
    tx?: Prisma.TransactionClient
  ): Promise<void> {
    const where: Prisma.FaceAvatarPhotoWhereInput = {
      avatarId,
      isPrimary: true,
    };
    if (excludePhotoId !== undefined) {
      where.id = { not: excludePhotoId };
    }
    await this.getClient(tx).faceAvatarPhoto.updateMany({
      where,
      data: { isPrimary: false },
    });
  }

  async createPhoto(
    data: CreateFaceAvatarPhotoRecordData,
    tx?: Prisma.TransactionClient
  ): Promise<FaceAvatarPhoto> {
    return this.getClient(tx).faceAvatarPhoto.create({
      data: toPhotoCreateData(data),
    });
  }

  async findPhotoTripleBound(
    photoId: string,
    avatarId: string,
    userId: string,
    tx?: Prisma.TransactionClient
  ): Promise<FaceAvatarPhoto | null> {
    return this.getClient(tx).faceAvatarPhoto.findFirst({
      where: {
        id: photoId,
        avatarId,
        Avatar: { userId },
      },
    });
  }

  async findNextPrimaryPhoto(
    avatarId: string,
    tx?: Prisma.TransactionClient
  ): Promise<FaceAvatarPhoto | null> {
    return this.getClient(tx).faceAvatarPhoto.findFirst({
      where: { avatarId },
      orderBy: [{ sortOrder: 'asc' }, { createdAt: 'asc' }],
    });
  }

  async listPhotosByAvatar(
    avatarId: string,
    tx?: Prisma.TransactionClient
  ): Promise<FaceAvatarPhoto[]> {
    return this.getClient(tx).faceAvatarPhoto.findMany({
      where: { avatarId },
      orderBy: [{ sortOrder: 'asc' }, { createdAt: 'asc' }],
    });
  }

  async reorderPhotos(
    avatarId: string,
    orderedPhotoIds: readonly string[],
    tx?: Prisma.TransactionClient
  ): Promise<FaceAvatarPhoto[]> {
    const client = this.getClient(tx);
    for (let index = 0; index < orderedPhotoIds.length; index += 1) {
      const photoId = orderedPhotoIds[index]!;
      await client.faceAvatarPhoto.updateMany({
        where: { id: photoId, avatarId },
        data: {
          sortOrder: index,
          isPrimary: index === 0,
        },
      });
    }
    return this.listPhotosByAvatar(avatarId, tx);
  }

  async updatePhoto(
    photoId: string,
    avatarId: string,
    data: UpdateFaceAvatarPhotoRecordData,
    tx?: Prisma.TransactionClient
  ): Promise<FaceAvatarPhoto | null> {
    const updated = await this.getClient(tx).faceAvatarPhoto.updateMany({
      where: { id: photoId, avatarId },
      data: toPhotoUpdateData(data),
    });
    if (updated.count === 0) {
      return null;
    }
    return this.getClient(tx).faceAvatarPhoto.findFirst({
      where: { id: photoId, avatarId },
    });
  }

  async deletePhoto(
    photoId: string,
    avatarId: string,
    tx?: Prisma.TransactionClient
  ): Promise<boolean> {
    const deleted = await this.getClient(tx).faceAvatarPhoto.deleteMany({
      where: { id: photoId, avatarId },
    });
    return deleted.count > 0;
  }

  async findOwnedUserAsset(
    assetId: string,
    userId: string,
    tx?: Prisma.TransactionClient
  ): Promise<OwnedSourceAssetRecord | null> {
    return this.getClient(tx).userAsset.findFirst({
      where: { id: assetId, userId },
      select: { id: true, url: true },
    });
  }

  async findOwnedBrandPhoto(
    photoId: string,
    userId: string,
    tx?: Prisma.TransactionClient
  ): Promise<OwnedSourceAssetRecord | null> {
    return this.getClient(tx).brandPhoto.findFirst({
      where: { id: photoId, userId },
      select: { id: true, url: true },
    });
  }
}
