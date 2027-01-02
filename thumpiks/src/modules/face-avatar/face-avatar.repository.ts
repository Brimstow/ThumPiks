import type {
  FaceAvatarPhoto,
  FaceExpressionJob,
  FacePolishJob,
  Prisma,
  PrismaClient,
} from '@prisma/client';
import { getPrisma } from '../../utils/prisma-factory';
import type {
  AvatarAngle,
  ExpressionTag,
  FramingPreset,
  PhotoPool,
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
  postGenRecipeJson?: Prisma.InputJsonValue | undefined;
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
  pool?: PhotoPool | undefined;
  isActiveReference?: boolean | undefined;
  customLabel?: string | null | undefined;
  customPrompt?: string | null | undefined;
  modelLabel?: string | null | undefined;
}

export interface UpdateFaceAvatarPhotoRecordData {
  angle?: AvatarAngle | undefined;
  expression?: ExpressionTag | undefined;
  isPrimary?: boolean | undefined;
  sortOrder?: number | undefined;
  pool?: PhotoPool | undefined;
  isActiveReference?: boolean | undefined;
  customLabel?: string | null | undefined;
  customPrompt?: string | null | undefined;
  modelLabel?: string | null | undefined;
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
    ...(data.postGenRecipeJson !== undefined
      ? { postGenRecipeJson: data.postGenRecipeJson }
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
    ...(data.pool !== undefined ? { pool: data.pool } : {}),
    ...(data.isActiveReference !== undefined
      ? { isActiveReference: data.isActiveReference }
      : {}),
    ...(data.customLabel !== undefined
      ? { customLabel: data.customLabel }
      : {}),
    ...(data.customPrompt !== undefined
      ? { customPrompt: data.customPrompt }
      : {}),
    ...(data.modelLabel !== undefined ? { modelLabel: data.modelLabel } : {}),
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
    ...(data.pool !== undefined ? { pool: data.pool } : {}),
    ...(data.isActiveReference !== undefined
      ? { isActiveReference: data.isActiveReference }
      : {}),
    ...(data.customLabel !== undefined
      ? { customLabel: data.customLabel }
      : {}),
    ...(data.customPrompt !== undefined
      ? { customPrompt: data.customPrompt }
      : {}),
    ...(data.modelLabel !== undefined ? { modelLabel: data.modelLabel } : {}),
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
    tx?: Prisma.TransactionClient,
    pool?: PhotoPool
  ): Promise<number> {
    return this.getClient(tx).faceAvatarPhoto.count({
      where: {
        avatarId,
        ...(pool !== undefined ? { pool } : {}),
      },
    });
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
      where: { avatarId, pool: 'reference', isActiveReference: true },
      orderBy: [{ sortOrder: 'asc' }, { createdAt: 'asc' }],
    });
  }

  async listPhotosByAvatar(
    avatarId: string,
    tx?: Prisma.TransactionClient,
    pool?: PhotoPool
  ): Promise<FaceAvatarPhoto[]> {
    return this.getClient(tx).faceAvatarPhoto.findMany({
      where: {
        avatarId,
        ...(pool !== undefined ? { pool } : {}),
      },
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
          ...(index === 0 ? { isActiveReference: true } : {}),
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

  async updatePhotoBake(
    photoId: string,
    avatarId: string,
    bake: { bakedUrl: string; bakedPublicId: string },
    tx?: Prisma.TransactionClient
  ): Promise<FaceAvatarPhoto | null> {
    const updated = await this.getClient(tx).faceAvatarPhoto.updateMany({
      where: { id: photoId, avatarId },
      data: {
        bakedUrl: bake.bakedUrl,
        bakedPublicId: bake.bakedPublicId,
      },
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

  async findActiveExpressionJobForUser(
    userId: string,
    tx?: Prisma.TransactionClient
  ): Promise<FaceExpressionJob | null> {
    return this.getClient(tx).faceExpressionJob.findFirst({
      where: {
        userId,
        status: { in: ['queued', 'processing'] },
      },
      orderBy: { createdAt: 'desc' },
    });
  }

  async findExpressionJobByIdempotencyKey(
    userId: string,
    idempotencyKey: string,
    tx?: Prisma.TransactionClient
  ): Promise<FaceExpressionJob | null> {
    return this.getClient(tx).faceExpressionJob.findUnique({
      where: {
        userId_idempotencyKey: { userId, idempotencyKey },
      },
    });
  }

  async createExpressionJob(
    data: {
      id: string;
      avatarId: string;
      userId: string;
      idempotencyKey?: string | null;
      status: string;
      slotsJson: Prisma.InputJsonValue;
      creditsReserved: number;
    },
    tx?: Prisma.TransactionClient
  ): Promise<FaceExpressionJob> {
    return this.getClient(tx).faceExpressionJob.create({
      data: {
        id: data.id,
        avatarId: data.avatarId,
        userId: data.userId,
        idempotencyKey: data.idempotencyKey ?? null,
        status: data.status,
        slotsJson: data.slotsJson,
        creditsReserved: data.creditsReserved,
      },
    });
  }

  async findExpressionJobTripleBound(
    jobId: string,
    avatarId: string,
    userId: string,
    tx?: Prisma.TransactionClient
  ): Promise<FaceExpressionJob | null> {
    return this.getClient(tx).faceExpressionJob.findFirst({
      where: { id: jobId, avatarId, userId },
    });
  }

  async findExpressionJobById(
    jobId: string,
    tx?: Prisma.TransactionClient
  ): Promise<FaceExpressionJob | null> {
    return this.getClient(tx).faceExpressionJob.findUnique({
      where: { id: jobId },
    });
  }

  async updateExpressionJobState(
    jobId: string,
    data: {
      status?: string;
      slotsJson?: Prisma.InputJsonValue;
      creditsRefunded?: number;
    },
    tx?: Prisma.TransactionClient
  ): Promise<FaceExpressionJob> {
    return this.getClient(tx).faceExpressionJob.update({
      where: { id: jobId },
      data,
    });
  }

  async updateActiveExpressionJobState(
    jobId: string,
    data: {
      status?: string;
      slotsJson?: Prisma.InputJsonValue;
      creditsRefunded?: number;
    },
    tx?: Prisma.TransactionClient
  ): Promise<boolean> {
    const res = await this.getClient(tx).faceExpressionJob.updateMany({
      where: { id: jobId, status: { in: ['queued', 'processing'] } },
      data,
    });
    return res.count > 0;
  }

  async lockExpressionJobForSettlement(
    jobId: string,
    tx: Prisma.TransactionClient
  ): Promise<FaceExpressionJob | null> {
    const rows = await tx.$queryRaw<FaceExpressionJob[]>`
      SELECT * FROM "FaceExpressionJob"
      WHERE "id" = ${jobId}
      FOR UPDATE
    `;
    return rows[0] ?? null;
  }

  async findStaleActiveExpressionJobs(
    olderThan: Date,
    tx?: Prisma.TransactionClient
  ): Promise<Array<{ id: string; status: string; updatedAt: Date }>> {
    return this.getClient(tx).faceExpressionJob.findMany({
      where: {
        status: { in: ['queued', 'processing'] },
        updatedAt: { lt: olderThan },
      },
      select: { id: true, status: true, updatedAt: true },
      take: 50,
    });
  }

  async createPolishJob(
    data: {
      id: string;
      userId: string;
      avatarId?: string | null;
      idempotencyKey?: string | null;
      passType: string;
      tier: string;
      status: string;
      payloadJson: Prisma.InputJsonValue;
      creditsReserved: number;
    },
    tx?: Prisma.TransactionClient
  ): Promise<FacePolishJob> {
    return this.getClient(tx).facePolishJob.create({
      data: {
        id: data.id,
        userId: data.userId,
        avatarId: data.avatarId ?? null,
        idempotencyKey: data.idempotencyKey ?? null,
        passType: data.passType,
        tier: data.tier,
        status: data.status,
        payloadJson: data.payloadJson,
        creditsReserved: data.creditsReserved,
      },
    });
  }

  async findPolishJobById(
    jobId: string,
    tx?: Prisma.TransactionClient
  ): Promise<FacePolishJob | null> {
    return this.getClient(tx).facePolishJob.findUnique({
      where: { id: jobId },
    });
  }

  async findPolishJobByIdForUser(
    jobId: string,
    userId: string,
    tx?: Prisma.TransactionClient
  ): Promise<FacePolishJob | null> {
    return this.getClient(tx).facePolishJob.findFirst({
      where: { id: jobId, userId },
    });
  }

  async findPolishJobByIdempotencyKey(
    userId: string,
    idempotencyKey: string,
    tx?: Prisma.TransactionClient
  ): Promise<FacePolishJob | null> {
    return this.getClient(tx).facePolishJob.findUnique({
      where: {
        userId_idempotencyKey: { userId, idempotencyKey },
      },
    });
  }

  async updatePolishJobState(
    jobId: string,
    data: {
      status?: string;
      resultUrl?: string | null;
      resultWidth?: number | null;
      resultHeight?: number | null;
      creditsRefunded?: number;
      errorMessage?: string | null;
    },
    tx?: Prisma.TransactionClient
  ): Promise<FacePolishJob> {
    return this.getClient(tx).facePolishJob.update({
      where: { id: jobId },
      data,
    });
  }

  async updateActivePolishJobState(
    jobId: string,
    data: {
      status?: string;
      resultUrl?: string | null;
      resultWidth?: number | null;
      resultHeight?: number | null;
      creditsRefunded?: number;
      errorMessage?: string | null;
    },
    tx?: Prisma.TransactionClient
  ): Promise<boolean> {
    const res = await this.getClient(tx).facePolishJob.updateMany({
      where: { id: jobId, status: { in: ['queued', 'processing'] } },
      data,
    });
    return res.count > 0;
  }

  async lockPolishJobForSettlement(
    jobId: string,
    tx: Prisma.TransactionClient
  ): Promise<FacePolishJob | null> {
    const rows = await tx.$queryRaw<FacePolishJob[]>`
      SELECT * FROM "FacePolishJob"
      WHERE "id" = ${jobId}
      FOR UPDATE
    `;
    return rows[0] ?? null;
  }

  async settlePolishJobAtomically(
    jobId: string,
    data: {
      status: 'completed' | 'failed';
      resultUrl?: string | null;
      resultWidth?: number | null;
      resultHeight?: number | null;
      creditsRefunded?: number;
      errorMessage?: string | null;
    },
    tx?: Prisma.TransactionClient
  ): Promise<{ job: FacePolishJob | null; settled: boolean }> {
    const client = this.getClient(tx);
    const updated = await client.facePolishJob.updateMany({
      where: { id: jobId, status: { in: ['queued', 'processing'] } },
      data,
    });
    const job = await client.facePolishJob.findUnique({ where: { id: jobId } });
    return { job, settled: updated.count === 1 };
  }

  async findStaleActivePolishJobs(
    olderThan: Date,
    tx?: Prisma.TransactionClient
  ): Promise<Array<{ id: string; status: string; updatedAt: Date }>> {
    return this.getClient(tx).facePolishJob.findMany({
      where: {
        status: { in: ['queued', 'processing'] },
        updatedAt: { lt: olderThan },
      },
      select: { id: true, status: true, updatedAt: true },
      take: 50,
    });
  }
}
