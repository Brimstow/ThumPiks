import { Response } from 'express';
import { AuthRequest } from '../../types/auth';
import { requireUser } from '../../middleware/auth.middleware';
import {
  getUserAssetService,
  ReorderUserAssetsSchema,
  UnsupportedImageFormatError,
  UserAssetConflictError,
  UserAssetValidationError,
} from './user-asset.service';
import { logger } from '../../utils/logger';
import {
  assertSafeExternalUrl,
  SafeUrlError,
} from '../../utils/safe-fetch.util';
import { validateBase64ImageUpload } from '../../utils/image-validation.util';

const HTTP_OK = 200;
const HTTP_BAD_REQUEST = 400;
const HTTP_CONFLICT = 409;
const HTTP_INTERNAL_SERVER_ERROR = 500;

export const VALID_USER_ASSET_TYPES = [
  'face',
  'background',
  'logo',
  'other',
] as const;

export type ValidUserAssetType = (typeof VALID_USER_ASSET_TYPES)[number];

function isValidUserAssetType(value: unknown): value is ValidUserAssetType {
  return (
    typeof value === 'string' &&
    (VALID_USER_ASSET_TYPES as readonly string[]).includes(value)
  );
}

export const getAssets = async (req: AuthRequest, res: Response) => {
  try {
    const user = requireUser(req, res);
    if (!user) return;

    const { type } = req.query;
    let validatedType: ValidUserAssetType | undefined;
    if (type !== undefined) {
      if (!isValidUserAssetType(type)) {
        return res.status(400).json({
          error: `Invalid type. Must be one of: ${VALID_USER_ASSET_TYPES.join(', ')}`,
        });
      }
      validatedType = type;
    }

    const assets = await getUserAssetService().getAssetsByUser(
      user.id,
      validatedType
    );

    return res.status(200).json({ assets });
  } catch (error) {
    logger.error(
      'Error fetching user assets',
      error instanceof Error ? error : new Error(String(error))
    );
    return res.status(500).json({ error: 'Failed to fetch assets' });
  }
};

export const uploadAsset = async (req: AuthRequest, res: Response) => {
  try {
    const user = requireUser(req, res);
    if (!user) return;

    const { type, name, imageData, imageUrl } = req.body;

    if (!isValidUserAssetType(type)) {
      return res.status(400).json({
        error: `Invalid type. Must be one of: ${VALID_USER_ASSET_TYPES.join(', ')}`,
      });
    }

    let asset;
    let warnings: string[] = [];

    if (imageUrl) {
      let safeImageUrl: string;
      try {
        safeImageUrl = (await assertSafeExternalUrl(imageUrl)).toString();
      } catch (err) {
        const message =
          err instanceof SafeUrlError ? err.message : 'Invalid imageUrl';
        return res.status(400).json({ error: message });
      }

      // Upload from URL (e.g., frame extraction result)
      const uploaded =
        await getUserAssetService().uploadAssetFromUrlWithWarnings({
          userId: user.id,
          type,
          url: safeImageUrl,
          name: name || undefined,
        });
      asset = uploaded.asset;
      warnings = uploaded.warnings;
    } else if (imageData) {
      // Upload from base64 data
      if (typeof imageData !== 'string') {
        return res.status(400).json({
          error: 'Invalid imageData format. Expected base64 data URI.',
        });
      }
      const matches = imageData.match(/^data:([^;]+);base64,(.+)$/);
      if (!matches) {
        return res.status(400).json({
          error: 'Invalid imageData format. Expected base64 data URI.',
        });
      }

      const declaredMime = matches[1] ?? '';
      const buffer = Buffer.from(matches[2] ?? '', 'base64');

      // 10MB limit
      if (buffer.length > 10 * 1024 * 1024) {
        return res
          .status(400)
          .json({ error: 'File size must be less than 10MB' });
      }

      const validation = validateBase64ImageUpload(declaredMime, buffer);
      if (!validation.valid) {
        return res.status(400).json({ error: validation.error });
      }

      const uploaded = await getUserAssetService().uploadAssetWithWarnings({
        userId: user.id,
        type,
        buffer,
        name: name || undefined,
        mimeType: validation.mimeType,
      });
      asset = uploaded.asset;
      warnings = uploaded.warnings;
    } else {
      return res
        .status(400)
        .json({ error: 'Either imageData (base64) or imageUrl is required' });
    }

    return res.status(201).json({ asset, warnings });
  } catch (error) {
    if (
      error instanceof UnsupportedImageFormatError ||
      error instanceof SafeUrlError
    ) {
      return res.status(400).json({ error: error.message });
    }
    logger.error(
      'Error uploading user asset',
      error instanceof Error ? error : new Error(String(error))
    );
    return res.status(500).json({ error: 'Failed to upload asset' });
  }
};

export const deleteAsset = async (req: AuthRequest, res: Response) => {
  try {
    const user = requireUser(req, res);
    if (!user) return;

    const { id } = req.params;
    if (!id) {
      return res.status(400).json({ error: 'Asset ID is required' });
    }

    await getUserAssetService().deleteAsset(String(id), user.id);

    return res.status(200).json({ success: true });
  } catch (error: unknown) {
    if (error instanceof Error && error.message === 'Asset not found') {
      return res.status(404).json({ error: 'Asset not found' });
    }
    if (error instanceof Error && error.message === 'Forbidden') {
      return res.status(403).json({ error: 'Forbidden' });
    }
    logger.error(
      'Error deleting user asset',
      error instanceof Error ? error : new Error(String(error))
    );
    return res.status(500).json({ error: 'Failed to delete asset' });
  }
};

export const reorderAssets = async (req: AuthRequest, res: Response) => {
  try {
    const user = requireUser(req, res);
    if (!user) return;

    const parsed = ReorderUserAssetsSchema.safeParse(req.body);
    if (!parsed.success) {
      return res.status(HTTP_BAD_REQUEST).json({
        success: false,
        error: parsed.error.issues[0]?.message ?? 'Invalid assetIds',
        code: 'INVALID_USER_ASSET_INPUT',
      });
    }

    const assets = await getUserAssetService().reorderAssets(
      user.id,
      parsed.data.assetIds
    );

    return res.status(HTTP_OK).json({ success: true, assets });
  } catch (error: unknown) {
    if (error instanceof UserAssetValidationError) {
      return res.status(HTTP_BAD_REQUEST).json({
        success: false,
        error: error.message,
        code: error.code,
      });
    }
    if (error instanceof UserAssetConflictError) {
      return res.status(HTTP_CONFLICT).json({
        success: false,
        error: error.message,
        code: error.code,
      });
    }
    logger.error(
      'Error reordering user assets',
      error instanceof Error ? error : new Error(String(error))
    );
    return res
      .status(HTTP_INTERNAL_SERVER_ERROR)
      .json({ success: false, error: 'Failed to reorder assets' });
  }
};

export const recategorizeAsset = async (req: AuthRequest, res: Response) => {
  try {
    const user = requireUser(req, res);
    if (!user) return;

    const { id } = req.params;
    if (!id) {
      return res.status(400).json({ error: 'Asset ID is required' });
    }

    const { type } = req.body;
    if (!isValidUserAssetType(type)) {
      return res.status(400).json({
        error: `Invalid type. Must be one of: ${VALID_USER_ASSET_TYPES.join(', ')}`,
      });
    }

    const asset = await getUserAssetService().recategorizeAsset(
      String(id),
      type,
      user.id
    );

    return res.status(200).json({ asset });
  } catch (error: unknown) {
    if (error instanceof Error && error.message === 'Asset not found') {
      return res.status(404).json({ error: 'Asset not found' });
    }
    if (error instanceof Error && error.message === 'Forbidden') {
      return res.status(403).json({ error: 'Forbidden' });
    }
    logger.error(
      'Error recategorizing user asset',
      error instanceof Error ? error : new Error(String(error))
    );
    return res.status(500).json({ error: 'Failed to recategorize asset' });
  }
};

export const getStorageUsage = async (req: AuthRequest, res: Response) => {
  try {
    const user = requireUser(req, res);
    if (!user) return;

    const usage = await getUserAssetService().getStorageUsage(user.id);
    const counts = await getUserAssetService().getAssetCountByType(user.id);

    return res.status(200).json({ usage, counts });
  } catch (error) {
    logger.error(
      'Error fetching storage usage',
      error instanceof Error ? error : new Error(String(error))
    );
    return res.status(500).json({ error: 'Failed to fetch storage usage' });
  }
};
