import type { FaceAvatarPhoto } from '@prisma/client';
import type { Response } from 'express';
import type { z } from 'zod';
import { requireUser } from '../../middleware/auth.middleware';
import type { AuthRequest } from '../../types/auth';
import { logger } from '../../utils/logger';
import { hasControlChars } from './face-avatar.pure';
import type { FaceAvatarWithPhotos } from './face-avatar.repository';
import { getFaceAvatarService } from './face-avatar.service';
import {
  AttachAvatarPhotoSchema,
  CreateFaceAvatarSchema,
  ReorderAvatarPhotosSchema,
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
