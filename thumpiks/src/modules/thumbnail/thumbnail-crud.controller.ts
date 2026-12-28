import { Response } from 'express';
import { AuthRequest } from '../../types/auth';
import { requireUser } from '../../middleware/auth.middleware';
import { isZodError } from '../../utils/json-validation';
import { logger } from '../../utils/logger';
import {
  cleanupExpiredOriginals,
  resolveServerCleanOriginal,
} from './watermark.service';
import { getCurrentSubscription } from '../subscription/subscription.service';
import { isPaidSubscriptionActive } from '../subscription/subscription.config';
import { getThumbnailService } from './thumbnail.shared';
import { sanitizeThumbnailForPlan } from './thumbnail-sanitizer.util';
import {
  isAllowedRedirectImageUrl,
  isDataUri,
  parseAndValidateInlineImage,
} from './thumbnail-image.util';
import {
  DEFAULT_THUMBNAILS_LIMIT,
  MAX_THUMBNAILS_LIMIT,
} from './thumbnail.service';
import type { Request } from 'express';

async function shouldStripOriginalsForUser(userId: string): Promise<boolean> {
  const subscription = await getCurrentSubscription(userId);
  return !isPaidSubscriptionActive(subscription);
}

export const createThumbnail = async (req: AuthRequest, res: Response) => {
  try {
    const user = requireUser(req, res);
    if (!user) return;

    const { title, imageUrl, prompt, parameters, projectId } = req.body;

    // Validate required fields — prompt is optional for non-AI flows
    if (!title || !projectId) {
      return res.status(400).json({
        error: 'Title and projectId are required',
      });
    }

    const serverOriginal =
      typeof imageUrl === 'string' &&
      imageUrl.length > 0 &&
      typeof resolveServerCleanOriginal === 'function'
        ? await resolveServerCleanOriginal(user.id, imageUrl)
        : null;

    const thumbnail = await getThumbnailService().createThumbnail({
      title,
      imageUrl: imageUrl || '',
      prompt: prompt || '',
      parameters: parameters || {},
      projectId,
      userId: user.id,
      ...(serverOriginal
        ? {
            originalImageUrl: serverOriginal.originalImageUrl,
            originalPublicId: serverOriginal.originalPublicId,
          }
        : {}),
    });

    const shouldStrip = await shouldStripOriginalsForUser(user.id);
    return res.status(201).json({
      thumbnail: sanitizeThumbnailForPlan(thumbnail, shouldStrip),
    });
  } catch (error) {
    if (isZodError(error)) {
      return res.status(400).json({
        error: 'Invalid thumbnail parameters',
        details: error.issues.map(i => ({
          path: i.path.join('.'),
          message: i.message,
        })),
      });
    }
    if (
      (error instanceof Error &&
        (error as Error & { statusCode?: number }).statusCode === 403) ||
      (error instanceof Error &&
        error.message === 'Project not found or access denied')
    ) {
      return res
        .status(403)
        .json({ error: 'Project not found or access denied' });
    }
    logger.error(
      'Error creating thumbnail',
      error instanceof Error ? error : new Error(String(error))
    );
    return res.status(500).json({ error: 'Internal server error' });
  }
};

export const getThumbnails = async (req: AuthRequest, res: Response) => {
  try {
    const user = requireUser(req, res);
    if (!user) return;

    // Extract query parameters for filtering and sorting
    const {
      search,
      projectId,
      sortBy = 'createdAt',
      sortOrder = 'desc',
      style,
      dateFrom,
      dateTo,
      limit,
      offset,
    } = req.query;

    // Build filter object conditionally to handle exactOptionalPropertyTypes
    const filters: Record<string, unknown> = {};
    if (search) filters.search = String(search);
    if (projectId) filters.projectId = String(projectId);
    if (sortBy) filters.sortBy = String(sortBy);
    if (sortOrder === 'asc' || sortOrder === 'desc')
      filters.sortOrder = sortOrder;
    if (style) filters.style = String(style);
    if (dateFrom) filters.dateFrom = new Date(String(dateFrom));
    if (dateTo) filters.dateTo = new Date(String(dateTo));
    if (typeof limit === 'string' && /^\d+$/.test(limit.trim())) {
      filters.limit = Number(limit.trim());
    }
    if (typeof offset === 'string' && /^\d+$/.test(offset.trim())) {
      filters.offset = Number(offset.trim());
    }

    const appliedLimit =
      typeof filters.limit === 'number' && Number.isFinite(filters.limit)
        ? Math.min(Math.max(1, Math.floor(filters.limit)), MAX_THUMBNAILS_LIMIT)
        : DEFAULT_THUMBNAILS_LIMIT;
    const appliedOffset =
      typeof filters.offset === 'number' && Number.isFinite(filters.offset)
        ? Math.max(0, Math.floor(filters.offset))
        : 0;

    const service = getThumbnailService();
    const [thumbnails, countedTotal] = await Promise.all([
      service.getThumbnailsByUser(user.id, filters),
      typeof service.countThumbnailsByUser === 'function'
        ? service.countThumbnailsByUser(user.id, filters)
        : Promise.resolve(null),
    ]);
    const list = Array.isArray(thumbnails) ? thumbnails : [];
    const total =
      typeof countedTotal === 'number'
        ? countedTotal
        : appliedOffset + list.length;

    return res.status(200).json({
      thumbnails,
      pagination: {
        total,
        limit: appliedLimit,
        offset: appliedOffset,
        hasMore: appliedOffset + list.length < total,
      },
    });
  } catch (error) {
    logger.error(
      'Error fetching thumbnails',
      error instanceof Error ? error : new Error(String(error)),
      {
        message: error instanceof Error ? error.message : String(error),
        userId: req.user?.id || '',
      }
    );
    return res.status(500).json({
      error: 'Internal server error',
      debug: process.env.NODE_ENV === 'test' ? String(error) : undefined,
    });
  }
};

export const getThumbnailById = async (req: AuthRequest, res: Response) => {
  try {
    const user = requireUser(req, res);
    if (!user) return;

    const id = req.params.id as string;
    if (!id) {
      return res.status(400).json({ error: 'Thumbnail ID is required' });
    }

    const thumbnail = await getThumbnailService().getThumbnailById(id);

    if (!thumbnail) {
      return res.status(404).json({ error: 'Thumbnail not found' });
    }

    // Check if user owns this thumbnail
    if (thumbnail.userId !== user.id) {
      return res.status(403).json({ error: 'Forbidden' });
    }

    // Always prevent caching of per-plan sanitized thumbnail details
    res.set('Cache-Control', 'private, no-store');

    // Strip clean unwatermarked original references for free-tier users (DB row untouched)
    const shouldStrip = await shouldStripOriginalsForUser(user.id);
    return res
      .status(200)
      .json({ thumbnail: sanitizeThumbnailForPlan(thumbnail, shouldStrip) });
  } catch (error) {
    logger.error(
      'Error fetching thumbnail',
      error instanceof Error ? error : new Error(String(error))
    );
    return res.status(500).json({ error: 'Internal server error' });
  }
};

/**
 * GET /api/thumbnails/:id/image
 * Serve legacy inline base64 thumbnail bytes privately with ownership checks,
 * zero-TOAST weak ETag / 304 short-circuiting, strict raster MIME + magic-byte
 * validation (rejecting SVG XSS), and allowlisted 302 redirects for Cloudinary.
 */
export const getThumbnailImage = async (req: AuthRequest, res: Response) => {
  try {
    const user = requireUser(req, res);
    if (!user) return;

    const id = req.params.id as string;
    if (!id) {
      return res.status(400).json({ error: 'Thumbnail ID is required' });
    }

    const service = getThumbnailService();
    const meta = await service.getThumbnailImageMeta(id);
    if (!meta || meta.deletedAt) {
      return res.status(404).json({ error: 'Thumbnail not found' });
    }

    if (meta.userId !== user.id) {
      return res.status(403).json({ error: 'Forbidden' });
    }

    if (
      meta.displayImageUrl &&
      !meta.displayImageUrl.startsWith('/api/thumbnails/') &&
      !isDataUri(meta.displayImageUrl)
    ) {
      if (isAllowedRedirectImageUrl(meta.displayImageUrl)) {
        res.set('Cache-Control', 'private, max-age=300');
        res.set('Vary', 'Cookie');
        return res.redirect(302, meta.displayImageUrl);
      }
      return res.status(404).json({ error: 'Image not available' });
    }

    const etag = `W/"thumb-${meta.id}-${meta.editCount}-${meta.createdAt.getTime()}"`;
    const versionMatches =
      typeof req.query.v === 'string' && req.query.v === String(meta.editCount);
    res.set({
      ETag: etag,
      'Cache-Control': versionMatches
        ? 'private, max-age=31536000, immutable'
        : 'private, no-cache',
      Vary: 'Cookie',
      'X-Content-Type-Options': 'nosniff',
      'Content-Security-Policy': "default-src 'none'; sandbox",
    });

    if (req.fresh) {
      return res.status(304).end();
    }

    const raw = await service.getThumbnailRawImageUrl(id);
    if (!raw?.imageUrl) {
      return res.status(404).json({ error: 'Image not found' });
    }

    if (isAllowedRedirectImageUrl(raw.imageUrl)) {
      res.set('Cache-Control', 'private, max-age=300');
      return res.redirect(302, raw.imageUrl);
    }

    const parsed = parseAndValidateInlineImage(raw.imageUrl);
    if (!parsed) {
      return res.status(415).json({ error: 'Unsupported image format' });
    }

    res.set('Content-Type', parsed.mimeType);
    return res.status(200).send(parsed.buffer);
  } catch (error) {
    logger.error(
      'Error serving thumbnail image',
      error instanceof Error ? error : new Error(String(error))
    );
    return res.status(500).json({ error: 'Internal server error' });
  }
};

export const updateThumbnail = async (req: AuthRequest, res: Response) => {
  try {
    const user = requireUser(req, res);
    if (!user) return;

    const id = req.params.id as string;
    if (!id) {
      return res.status(400).json({ error: 'Thumbnail ID is required' });
    }

    const { title, imageUrl, prompt, parameters, projectId } = req.body;

    const thumbnail = await getThumbnailService().getThumbnailById(id);

    if (!thumbnail) {
      return res.status(404).json({ error: 'Thumbnail not found' });
    }

    // Check if user owns this thumbnail
    if (thumbnail.userId !== user.id) {
      return res.status(403).json({ error: 'Forbidden' });
    }

    // If moving to a new project, validate the target project belongs to this user
    if (
      projectId &&
      projectId !== (thumbnail as Record<string, unknown>).projectId
    ) {
      const { ProjectService } = await import('../project/project.service');
      const projectService = new ProjectService();
      const targetProject = await projectService.getProjectById(projectId);
      if (targetProject?.userId !== user.id) {
        return res
          .status(403)
          .json({ error: 'Target project not found or not owned by you' });
      }
    }

    const updatedThumbnail = await getThumbnailService().updateThumbnail(id, {
      title,
      imageUrl,
      prompt,
      parameters,
      projectId,
    });

    const shouldStrip = await shouldStripOriginalsForUser(user.id);
    return res.status(200).json({
      thumbnail: sanitizeThumbnailForPlan(updatedThumbnail, shouldStrip),
    });
  } catch (error) {
    if (isZodError(error)) {
      return res.status(400).json({
        error: 'Invalid thumbnail parameters',
        details: error.issues.map(i => ({
          path: i.path.join('.'),
          message: i.message,
        })),
      });
    }
    logger.error(
      'Error updating thumbnail',
      error instanceof Error ? error : new Error(String(error))
    );
    return res.status(500).json({ error: 'Internal server error' });
  }
};

export const deleteThumbnail = async (req: AuthRequest, res: Response) => {
  try {
    const user = requireUser(req, res);
    if (!user) return;

    const id = req.params.id as string;
    if (!id) {
      return res.status(400).json({ error: 'Thumbnail ID is required' });
    }

    const thumbnail = await getThumbnailService().getThumbnailById(id);

    if (!thumbnail) {
      return res.status(404).json({ error: 'Thumbnail not found' });
    }

    // Check if user owns this thumbnail
    if (thumbnail.userId !== user.id) {
      return res.status(403).json({ error: 'Forbidden' });
    }

    await getThumbnailService().deleteThumbnail(id);
    return res.status(204).send();
  } catch (error) {
    logger.error(
      'Error deleting thumbnail',
      error instanceof Error ? error : new Error(String(error))
    );
    return res.status(500).json({ error: 'Internal server error' });
  }
};

export const bulkMoveThumbnails = async (req: AuthRequest, res: Response) => {
  try {
    const user = requireUser(req, res);
    if (!user) return;

    const { thumbnailIds, targetProjectId } = req.body;

    if (!Array.isArray(thumbnailIds) || thumbnailIds.length === 0) {
      return res.status(400).json({ error: 'thumbnailIds array is required' });
    }
    if (!targetProjectId) {
      return res.status(400).json({ error: 'targetProjectId is required' });
    }

    // Validate target project belongs to user
    const { ProjectService } = await import('../project/project.service');
    const projectService = new ProjectService();
    const targetProject = await projectService.getProjectById(targetProjectId);
    if (targetProject?.userId !== user.id) {
      return res
        .status(403)
        .json({ error: 'Target project not found or not owned by you' });
    }

    const result = await getThumbnailService().bulkMoveThumbnails(
      thumbnailIds,
      targetProjectId,
      user.id
    );

    return res.status(200).json(result);
  } catch (error: unknown) {
    const errMsg = error instanceof Error ? error.message : '';
    if (errMsg === 'No valid thumbnails found') {
      return res.status(404).json({ error: errMsg });
    }
    logger.error(
      'Error bulk moving thumbnails',
      error instanceof Error ? error : new Error(String(error))
    );
    return res.status(500).json({ error: 'Internal server error' });
  }
};

// =============================================================================
// TRASH / RESTORE ENDPOINTS - Soft-delete lifecycle management
// =============================================================================

/**
 * Get user's deleted (trashed) thumbnails
 */
export const getDeletedThumbnails = async (req: AuthRequest, res: Response) => {
  try {
    const user = requireUser(req, res);
    if (!user) return;

    const thumbnails = await getThumbnailService().getDeletedThumbnails(
      user.id
    );

    return res.status(200).json({
      message: 'Deleted thumbnails retrieved',
      thumbnails,
      count: thumbnails.length,
    });
  } catch (error) {
    logger.error(
      'Error fetching deleted thumbnails',
      error instanceof Error ? error : new Error(String(error))
    );
    return res.status(500).json({ error: 'Internal server error' });
  }
};

/**
 * Restore a soft-deleted thumbnail
 */
export const restoreThumbnail = async (req: AuthRequest, res: Response) => {
  try {
    const user = requireUser(req, res);
    if (!user) return;

    const id = req.params.id as string;
    if (!id) {
      return res.status(400).json({ error: 'Thumbnail ID is required' });
    }

    // Fetch including deleted
    const thumbnail = await getThumbnailService().getThumbnailById(id, true);

    if (!thumbnail) {
      return res.status(404).json({ error: 'Thumbnail not found' });
    }

    if (thumbnail.userId !== user.id) {
      return res.status(403).json({ error: 'Forbidden' });
    }

    if (!thumbnail.deletedAt) {
      return res.status(400).json({ error: 'Thumbnail is not deleted' });
    }

    const restored = await getThumbnailService().restoreThumbnail(id);
    const shouldStrip = await shouldStripOriginalsForUser(user.id);

    return res.status(200).json({
      message: 'Thumbnail restored successfully',
      thumbnail: sanitizeThumbnailForPlan(restored, shouldStrip),
    });
  } catch (error) {
    logger.error(
      'Error restoring thumbnail',
      error instanceof Error ? error : new Error(String(error))
    );
    return res.status(500).json({ error: 'Internal server error' });
  }
};

/**
 * Permanently delete a soft-deleted thumbnail (hard delete)
 */
export const hardDeleteThumbnail = async (req: AuthRequest, res: Response) => {
  try {
    const user = requireUser(req, res);
    if (!user) return;

    const id = req.params.id as string;
    if (!id) {
      return res.status(400).json({ error: 'Thumbnail ID is required' });
    }

    const thumbnail = await getThumbnailService().getThumbnailById(id, true);

    if (!thumbnail) {
      return res.status(404).json({ error: 'Thumbnail not found' });
    }

    if (thumbnail.userId !== user.id) {
      return res.status(403).json({ error: 'Forbidden' });
    }

    const deleted = await getThumbnailService().hardDeleteThumbnail(id);
    const shouldStrip = await shouldStripOriginalsForUser(user.id);

    return res.status(200).json({
      message: 'Thumbnail permanently deleted',
      thumbnail: sanitizeThumbnailForPlan(deleted, shouldStrip),
    });
  } catch (error: unknown) {
    if (
      error instanceof Error &&
      error.message === 'Thumbnail must be soft-deleted first'
    ) {
      return res.status(400).json({ error: error.message });
    }
    logger.error(
      'Error hard-deleting thumbnail',
      error instanceof Error ? error : new Error(String(error))
    );
    return res.status(500).json({ error: 'Internal server error' });
  }
};

// Admin: cleanup expired clean originals (45-day TTL)
export const cleanupExpiredOriginalsHandler = async (
  _req: Request,
  res: Response
) => {
  try {
    const cleaned = await cleanupExpiredOriginals();
    return res.status(200).json({
      success: true,
      cleaned,
    });
  } catch (error) {
    logger.error(
      'Error cleaning up expired originals',
      error instanceof Error ? error : new Error(String(error))
    );
    return res.status(500).json({ error: 'Internal server error' });
  }
};
