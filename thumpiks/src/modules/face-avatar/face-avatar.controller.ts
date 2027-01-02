import type { FaceAvatarPhoto } from '@prisma/client';
import type { Response } from 'express';
import type { z } from 'zod';
import { requireUser } from '../../middleware/auth.middleware';
import type { AuthRequest } from '../../types/auth';
import { logger } from '../../utils/logger';
import { hasControlChars } from './face-avatar.pure';
import type { FaceAvatarWithPhotos } from './face-avatar.repository';
import { getFaceAvatarService } from './face-avatar.service';
import { getExpressionPackService } from './expression-pack.service';
import { getPostGenPolishService } from './post-gen-polish.service';
import {
  AttachAvatarPhotoSchema,
  CreateFaceAvatarSchema,
  CreatePhotoVariantSchema,
  RegenerateExpressionSlotSchema,
  ReorderAvatarPhotosSchema,
  StartExpressionPackSchema,
  StartPostGenPolishSchema,
  UpdateAvatarPhotoSchema,
  UpdateFaceAvatarSchema,
  YouTubeCommitRequestSchema,
  YouTubePreviewRequestSchema,
} from './schemas';
import { FaceAvatarConflictError, FaceAvatarError } from './types';
import { getYouTubeImportService } from './youtube-import.service';

const HTTP_OK = 200;
const HTTP_CREATED = 201;
const HTTP_BAD_REQUEST = 400;
const HTTP_INTERNAL_SERVER_ERROR = 500;
const MAX_PATH_PARAM_LEN = 128;

const INVALID_INPUT_CODE = 'INVALID_FACE_AVATAR_INPUT';
const INTERNAL_ERROR_CODE = 'INTERNAL_ERROR';
const INTERNAL_ERROR_MESSAGE = 'Internal server error';

function parsePathId(
  raw: unknown,
  label: string,
  res: Response
): string | null {
  if (
    typeof raw !== 'string' ||
    raw.length === 0 ||
    raw.length > MAX_PATH_PARAM_LEN ||
    raw.trim() !== raw ||
    hasControlChars(raw)
  ) {
    res.status(HTTP_BAD_REQUEST).json({
      error: `Invalid ${label}`,
      code: INVALID_INPUT_CODE,
    });
    return null;
  }

  return raw;
}

function parseBody<T>(
  schema: z.ZodType<T>,
  rawBody: unknown,
  res: Response
): T | null {
  const parsed = schema.safeParse(rawBody);
  if (!parsed.success) {
    const message = parsed.error.issues[0]?.message ?? 'Invalid request body';
    res.status(HTTP_BAD_REQUEST).json({
      error: message,
      code: INVALID_INPUT_CODE,
    });
    return null;
  }
  return parsed.data;
}

type PublicFaceAvatarPhoto = Omit<
  FaceAvatarPhoto,
  'rawPublicId' | 'bakedPublicId'
>;

type PublicFaceAvatar = Omit<FaceAvatarWithPhotos, 'photos'> & {
  photos: PublicFaceAvatarPhoto[];
};

function serializePhoto(photo: FaceAvatarPhoto): PublicFaceAvatarPhoto {
  return {
    id: photo.id,
    avatarId: photo.avatarId,
    sourceType: photo.sourceType,
    sourceAssetRefId: photo.sourceAssetRefId,
    rawUrl: photo.rawUrl,
    bakedUrl: photo.bakedUrl,
    angle: photo.angle,
    expression: photo.expression,
    qualityScore: photo.qualityScore,
    isPrimary: photo.isPrimary,
    sortOrder: photo.sortOrder,
    pool: photo.pool,
    isActiveReference: photo.isActiveReference,
    customLabel: photo.customLabel,
    customPrompt: photo.customPrompt,
    modelLabel: photo.modelLabel,
    createdAt: photo.createdAt,
  };
}

function serializeAvatar(avatar: FaceAvatarWithPhotos): PublicFaceAvatar {
  return {
    ...avatar,
    photos: avatar.photos.map(serializePhoto),
  };
}

export function handleFaceAvatarError(
  err: unknown,
  context: string,
  res: Response
): Response {
  if (err instanceof FaceAvatarConflictError) {
    return res.status(err.statusCode).json({
      success: false,
      error: err.message,
      code: err.code,
      ...(err.photos !== undefined
        ? { photos: err.photos.map(serializePhoto) }
        : {}),
    });
  }

  if (err instanceof FaceAvatarError) {
    return res.status(err.statusCode).json({
      error: err.message,
      code: err.code,
    });
  }

  logger.error(context, err instanceof Error ? err : new Error(String(err)));
  return res.status(HTTP_INTERNAL_SERVER_ERROR).json({
    error: INTERNAL_ERROR_MESSAGE,
    code: INTERNAL_ERROR_CODE,
  });
}

export const listFaceAvatars = async (
  req: AuthRequest,
  res: Response
): Promise<Response | void> => {
  try {
    const user = requireUser(req, res);
    if (!user) return;

    const avatars = await getFaceAvatarService().listAvatars(user.id);
    return res.status(HTTP_OK).json({ avatars: avatars.map(serializeAvatar) });
  } catch (err) {
    return handleFaceAvatarError(err, 'Error listing face avatars', res);
  }
};

export const getFaceAvatar = async (
  req: AuthRequest,
  res: Response
): Promise<Response | void> => {
  try {
    const user = requireUser(req, res);
    if (!user) return;

    const avatarId = parsePathId(req.params.id, 'avatar ID', res);
    if (!avatarId) return;

    const avatar = await getFaceAvatarService().getAvatarById(
      user.id,
      avatarId
    );
    return res.status(HTTP_OK).json({ avatar: serializeAvatar(avatar) });
  } catch (err) {
    return handleFaceAvatarError(err, 'Error fetching face avatar', res);
  }
};

export const createFaceAvatar = async (
  req: AuthRequest,
  res: Response
): Promise<Response | void> => {
  try {
    const user = requireUser(req, res);
    if (!user) return;

    const input = parseBody(CreateFaceAvatarSchema, req.body, res);
    if (!input) return;

    const avatar = await getFaceAvatarService().createAvatar(user.id, input);
    return res.status(HTTP_CREATED).json({ avatar: serializeAvatar(avatar) });
  } catch (err) {
    return handleFaceAvatarError(err, 'Error creating face avatar', res);
  }
};

export const updateFaceAvatar = async (
  req: AuthRequest,
  res: Response
): Promise<Response | void> => {
  try {
    const user = requireUser(req, res);
    if (!user) return;

    const avatarId = parsePathId(req.params.id, 'avatar ID', res);
    if (!avatarId) return;

    const input = parseBody(UpdateFaceAvatarSchema, req.body, res);
    if (!input) return;

    const avatar = await getFaceAvatarService().updateAvatar(
      user.id,
      avatarId,
      input
    );
    return res.status(HTTP_OK).json({ avatar: serializeAvatar(avatar) });
  } catch (err) {
    return handleFaceAvatarError(err, 'Error updating face avatar', res);
  }
};

export const deleteFaceAvatar = async (
  req: AuthRequest,
  res: Response
): Promise<Response | void> => {
  try {
    const user = requireUser(req, res);
    if (!user) return;

    const avatarId = parsePathId(req.params.id, 'avatar ID', res);
    if (!avatarId) return;

    await getFaceAvatarService().deleteAvatar(user.id, avatarId);
    return res.status(HTTP_OK).json({ deleted: true });
  } catch (err) {
    return handleFaceAvatarError(err, 'Error deleting face avatar', res);
  }
};

export const attachFaceAvatarPhoto = async (
  req: AuthRequest,
  res: Response
): Promise<Response | void> => {
  try {
    const user = requireUser(req, res);
    if (!user) return;

    const avatarId = parsePathId(req.params.id, 'avatar ID', res);
    if (!avatarId) return;

    const input = parseBody(AttachAvatarPhotoSchema, req.body, res);
    if (!input) return;

    const { photo, warnings } = await getFaceAvatarService().attachPhoto(
      user.id,
      avatarId,
      input
    );
    return res
      .status(HTTP_CREATED)
      .json({ photo: serializePhoto(photo), warnings });
  } catch (err) {
    return handleFaceAvatarError(err, 'Error attaching face avatar photo', res);
  }
};

export const updateFaceAvatarPhoto = async (
  req: AuthRequest,
  res: Response
): Promise<Response | void> => {
  try {
    const user = requireUser(req, res);
    if (!user) return;

    const avatarId = parsePathId(req.params.id, 'avatar ID', res);
    if (!avatarId) return;

    const photoId = parsePathId(req.params.photoId, 'photo ID', res);
    if (!photoId) return;

    const input = parseBody(UpdateAvatarPhotoSchema, req.body, res);
    if (!input) return;

    const photo = await getFaceAvatarService().updatePhoto(
      user.id,
      avatarId,
      photoId,
      input
    );
    return res.status(HTTP_OK).json({ photo: serializePhoto(photo) });
  } catch (err) {
    return handleFaceAvatarError(err, 'Error updating face avatar photo', res);
  }
};

export const reorderFaceAvatarPhotos = async (
  req: AuthRequest,
  res: Response
): Promise<Response | void> => {
  try {
    const user = requireUser(req, res);
    if (!user) return;

    const avatarId = parsePathId(req.params.id, 'avatar ID', res);
    if (!avatarId) return;

    const input = parseBody(ReorderAvatarPhotosSchema, req.body, res);
    if (!input) return;

    const photos = await getFaceAvatarService().reorderAvatarPhotos(
      user.id,
      avatarId,
      input.photoIds
    );
    return res.status(HTTP_OK).json({
      success: true,
      photos: photos.map(serializePhoto),
    });
  } catch (err) {
    return handleFaceAvatarError(
      err,
      'Error reordering face avatar photos',
      res
    );
  }
};

export const deleteFaceAvatarPhoto = async (
  req: AuthRequest,
  res: Response
): Promise<Response | void> => {
  try {
    const user = requireUser(req, res);
    if (!user) return;

    const avatarId = parsePathId(req.params.id, 'avatar ID', res);
    if (!avatarId) return;

    const photoId = parsePathId(req.params.photoId, 'photo ID', res);
    if (!photoId) return;

    const result = await getFaceAvatarService().deletePhoto(
      user.id,
      avatarId,
      photoId
    );
    return res.status(HTTP_OK).json({
      deleted: true,
      promotedPrimaryPhotoId: result.promotedPrimaryPhotoId,
    });
  } catch (err) {
    return handleFaceAvatarError(err, 'Error deleting face avatar photo', res);
  }
};

export const previewYouTubeImport = async (
  req: AuthRequest,
  res: Response
): Promise<Response | void> => {
  try {
    const user = requireUser(req, res);
    if (!user) return;

    const input = parseBody(YouTubePreviewRequestSchema, req.body, res);
    if (!input) return;

    const preview = await getYouTubeImportService().previewChannelThumbnails(
      user.id,
      input.channelInput
    );
    return res.status(HTTP_OK).json({
      channelId: preview.channelId,
      channelTitle: preview.channelTitle,
      channelThumbnailUrl: preview.channelThumbnailUrl,
      videos: preview.videos,
      previewToken: preview.previewToken,
    });
  } catch (err) {
    return handleFaceAvatarError(
      err,
      'Error previewing YouTube channel import',
      res
    );
  }
};

export const bakeFaceAvatarPhoto = async (
  req: AuthRequest,
  res: Response
): Promise<Response | void> => {
  try {
    const user = requireUser(req, res);
    if (!user) return;

    const avatarId = parsePathId(req.params.id, 'avatar ID', res);
    if (!avatarId) return;

    const photoId = parsePathId(req.params.photoId, 'photo ID', res);
    if (!photoId) return;

    if (!Buffer.isBuffer(req.body)) {
      return res.status(415).json({
        error: 'Expected a raw JPG, PNG, or WebP image body.',
        code: 'UNSUPPORTED_MEDIA_TYPE',
      });
    }

    if (req.body.length === 0) {
      return res.status(HTTP_BAD_REQUEST).json({
        error: 'Baked image body cannot be empty.',
        code: INVALID_INPUT_CODE,
      });
    }

    const photo = await getFaceAvatarService().bakePhoto(
      user.id,
      avatarId,
      photoId,
      req.body
    );
    return res.status(HTTP_OK).json({ photo: serializePhoto(photo) });
  } catch (err) {
    return handleFaceAvatarError(err, 'Error baking face avatar photo', res);
  }
};

export const startExpressionPack = async (
  req: AuthRequest,
  res: Response
): Promise<Response | void> => {
  try {
    const user = requireUser(req, res);
    if (!user) return;

    const avatarId = parsePathId(req.params.id, 'avatar ID', res);
    if (!avatarId) return;

    const input = parseBody(StartExpressionPackSchema, req.body ?? {}, res);
    if (!input) return;

    const rawKey = req.header('Idempotency-Key');
    const idempotencyKey =
      typeof rawKey === 'string' && rawKey.trim().length > 0
        ? rawKey.trim().slice(0, 128)
        : null;

    const job = await getExpressionPackService().startExpressionPack(
      user.id,
      avatarId,
      {
        tier: input.tier ?? 'pro',
        idempotencyKey,
        ...(input.reactions !== undefined
          ? { reactions: input.reactions }
          : {}),
        ...(input.customPrompt !== undefined
          ? { customPrompt: input.customPrompt }
          : {}),
        ...(input.customLabel !== undefined
          ? { customLabel: input.customLabel }
          : {}),
      }
    );
    return res.status(202).json({ job });
  } catch (err) {
    if (err instanceof FaceAvatarError && err.code === 'QUEUE_OVERLOADED') {
      res.set('Retry-After', '15');
    }
    return handleFaceAvatarError(err, 'Error starting expression pack', res);
  }
};

export const getExpressionPackJob = async (
  req: AuthRequest,
  res: Response
): Promise<Response | void> => {
  try {
    const user = requireUser(req, res);
    if (!user) return;

    const avatarId = parsePathId(req.params.id, 'avatar ID', res);
    if (!avatarId) return;

    const jobId = parsePathId(req.params.jobId, 'job ID', res);
    if (!jobId) return;

    res.set('Cache-Control', 'private, no-store');
    const job = await getExpressionPackService().getExpressionPackJob(
      user.id,
      avatarId,
      jobId
    );
    return res.status(HTTP_OK).json({ job });
  } catch (err) {
    return handleFaceAvatarError(
      err,
      'Error fetching expression pack job status',
      res
    );
  }
};

export const createPhotoVariant = async (
  req: AuthRequest,
  res: Response
): Promise<Response | void> => {
  try {
    const user = requireUser(req, res);
    if (!user) return;

    const avatarId = parsePathId(req.params.id, 'avatar ID', res);
    if (!avatarId) return;

    const photoId = parsePathId(req.params.photoId, 'photo ID', res);
    if (!photoId) return;

    const input = parseBody(CreatePhotoVariantSchema, req.body ?? {}, res);
    if (!input) return;

    const rawKey = req.header('Idempotency-Key');
    const idempotencyKey =
      typeof rawKey === 'string' && rawKey.trim().length > 0
        ? rawKey.trim().slice(0, 128)
        : null;

    const job = await getExpressionPackService().startPhotoVariant(
      user.id,
      avatarId,
      photoId,
      {
        preset: input.preset,
        hairColor: input.hairColor,
        customPrompt: input.customPrompt,
        customLabel: input.customLabel,
        tier: input.tier,
        targetPool: input.targetPool,
      },
      idempotencyKey
    );
    return res.status(202).json({ job });
  } catch (err) {
    if (err instanceof FaceAvatarError && err.code === 'QUEUE_OVERLOADED') {
      res.set('Retry-After', '15');
    }
    return handleFaceAvatarError(
      err,
      'Error creating avatar photo variant',
      res
    );
  }
};

export const regenerateExpressionSlot = async (
  req: AuthRequest,
  res: Response
): Promise<Response | void> => {
  try {
    const user = requireUser(req, res);
    if (!user) return;

    const avatarId = parsePathId(req.params.id, 'avatar ID', res);
    if (!avatarId) return;

    const photoId = parsePathId(req.params.photoId, 'photo ID', res);
    if (!photoId) return;

    const input = parseBody(
      RegenerateExpressionSlotSchema,
      req.body ?? {},
      res
    );
    if (!input) return;

    const rawKey = req.header('Idempotency-Key');
    const idempotencyKey =
      typeof rawKey === 'string' && rawKey.trim().length > 0
        ? rawKey.trim().slice(0, 128)
        : null;

    const job = await getExpressionPackService().regenerateExpressionSlot(
      user.id,
      avatarId,
      photoId,
      {
        tier: input.tier ?? 'pro',
        idempotencyKey,
      }
    );
    return res.status(202).json({ job });
  } catch (err) {
    if (err instanceof FaceAvatarError && err.code === 'QUEUE_OVERLOADED') {
      res.set('Retry-After', '15');
    }
    return handleFaceAvatarError(
      err,
      'Error regenerating expression pack slot',
      res
    );
  }
};

export const commitYouTubeImport = async (
  req: AuthRequest,
  res: Response
): Promise<Response | void> => {
  try {
    const user = requireUser(req, res);
    if (!user) return;

    const avatarId = parsePathId(req.params.id, 'avatar ID', res);
    if (!avatarId) return;

    const input = parseBody(YouTubeCommitRequestSchema, req.body, res);
    if (!input) return;

    const { photo, warnings } =
      await getYouTubeImportService().commitYouTubeVideoCrop(
        user.id,
        avatarId,
        input
      );
    return res
      .status(HTTP_CREATED)
      .json({ photo: serializePhoto(photo), warnings });
  } catch (err) {
    return handleFaceAvatarError(
      err,
      'Error committing YouTube avatar import',
      res
    );
  }
};

export const startPostGenPolish = async (
  req: AuthRequest,
  res: Response
): Promise<Response | void> => {
  try {
    const user = requireUser(req, res);
    if (!user) return;

    const input = parseBody(StartPostGenPolishSchema, req.body ?? {}, res);
    if (!input) return;

    const rawKey = req.header('Idempotency-Key');
    const idempotencyKey =
      typeof rawKey === 'string' && rawKey.trim().length > 0
        ? rawKey.trim().slice(0, 128)
        : null;

    const job = await getPostGenPolishService().startPass({
      userId: user.id,
      sourceImage: input.sourceImage,
      passType: input.passType,
      tier: input.tier ?? 'pro',
      faceBox: input.faceBox ?? null,
      avatarId: input.avatarId ?? null,
      expressionPhotoId: input.expressionPhotoId ?? null,
      preserveAlpha: input.preserveAlpha ?? false,
      idempotencyKey,
    });
    return res.status(202).json({ job });
  } catch (err) {
    if (err instanceof FaceAvatarError && err.code === 'QUEUE_OVERLOADED') {
      res.set('Retry-After', '15');
    }
    return handleFaceAvatarError(err, 'Error starting AI Studio Pass', res);
  }
};

export const getPostGenPolishJob = async (
  req: AuthRequest,
  res: Response
): Promise<Response | void> => {
  try {
    const user = requireUser(req, res);
    if (!user) return;

    const jobId = parsePathId(req.params.jobId, 'job ID', res);
    if (!jobId) return;

    res.set('Cache-Control', 'private, no-store');
    const job = await getPostGenPolishService().getJob(user.id, jobId);
    return res.status(HTTP_OK).json({ job });
  } catch (err) {
    return handleFaceAvatarError(
      err,
      'Error fetching AI Studio Pass job status',
      res
    );
  }
};
