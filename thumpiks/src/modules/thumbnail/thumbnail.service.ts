import { PrismaClient } from '@prisma/client';
import { CacheService } from '../../services/cache.service';
import { createHash } from 'crypto';
import { emitThumbnailCreated, emitAnalyticsEvent } from '../../events';
import { eventEmitter } from '../../events/event-emitter';
import { v4 as uuidv4 } from 'uuid';
import { getPrisma } from '../../utils/prisma-factory';
import { ThumbnailParametersSchema } from './types';
import {
  validateJsonColumn,
  safeParseJsonColumn,
} from '../../utils/json-validation';
import { logger } from '../../utils/logger';
import { isDataUri, normalizeThumbnailImageUrl } from './thumbnail-image.util';
import { THUMBNAIL_LIST_OMIT } from './thumbnail-sanitizer.util';
import { bumpUserProjectCacheVersion } from '../project/project-cache.util';

export const DEFAULT_THUMBNAILS_LIMIT = 500;
export const MAX_THUMBNAILS_LIMIT = 1000;

// Default instances for production use
const defaultPrisma = getPrisma();
const defaultCache = CacheService.getInstance();

export interface ThumbnailServiceDependencies {
  prisma?: PrismaClient;
  cache?: CacheService;
  eventEmitter?: typeof eventEmitter;
  emitThumbnailCreated?: typeof emitThumbnailCreated;
  emitAnalyticsEvent?: typeof emitAnalyticsEvent;
}

export class ThumbnailService {
  private prisma: PrismaClient;
  private cache: CacheService;
  private eventEmitter: typeof eventEmitter;
  private emitThumbnailCreated: typeof emitThumbnailCreated;
  private emitAnalyticsEvent: typeof emitAnalyticsEvent;

  constructor(dependencies: ThumbnailServiceDependencies = {}) {
    this.prisma = dependencies.prisma || defaultPrisma;
    this.cache = dependencies.cache || defaultCache;
    this.eventEmitter = dependencies.eventEmitter || eventEmitter;
    this.emitThumbnailCreated =
      dependencies.emitThumbnailCreated || emitThumbnailCreated;
    this.emitAnalyticsEvent =
      dependencies.emitAnalyticsEvent || emitAnalyticsEvent;
  }
  async createThumbnail(data: {
    title: string;
    imageUrl: string;
    prompt: string;
    parameters: Record<string, unknown>;
    projectId: string;
    userId: string;
    storagePublicId?: string;
    storageProvider?: string;
    originalImageUrl?: string;
    originalPublicId?: string;
  }) {
    // Verify the caller owns the target project (prevents cross-tenant IDOR)
    const project = await this.prisma.project.findFirst({
      where: { id: data.projectId, userId: data.userId },
      select: { id: true },
    });
    if (!project) {
      const err = new Error('Project not found or access denied') as Error & {
        statusCode?: number;
      };
      err.statusCode = 403;
      throw err;
    }

    // Validate parameters JSON before writing
    validateJsonColumn(
      ThumbnailParametersSchema,
      data.parameters,
      'Thumbnail.parameters'
    );

    const id = uuidv4();
    const displayImageUrl = isDataUri(data.imageUrl)
      ? `/api/thumbnails/${id}/image`
      : data.imageUrl;

    const thumbnail = await this.prisma.thumbnail.create({
      data: {
        id,
        ...data,
        displayImageUrl,
        parameters: data.parameters as never,
        storageProvider: data.storageProvider || 'cloudinary',
      },
    });

    // EVENT-DRIVEN: Emit thumbnail created event
    await this.emitThumbnailCreated(
      data.userId,
      thumbnail.id,
      data.projectId,
      data.imageUrl,
      data.parameters,
      JSON.stringify(data.parameters).length // Approximate size
    );

    // Invalidate related caches
    await this.invalidateUserThumbnailsCache(data.userId);
    await this.invalidateProjectCache(data.projectId, data.userId);

    logger.info('Thumbnail created', {
      thumbnailId: thumbnail.id,
      userId: data.userId,
    });
    return thumbnail;
  }

  private buildUserThumbnailsWhere(
    userId: string,
    filters?: {
      search?: string;
      projectId?: string;
      style?: string;
      dateFrom?: Date;
      dateTo?: Date;
    }
  ): Record<string, unknown> {
    const where: Record<string, unknown> = { userId, deletedAt: null };

    if (filters?.projectId) {
      where.projectId = filters.projectId;
    }

    if (filters?.search) {
      where.OR = [
        { title: { contains: filters.search, mode: 'insensitive' } },
        { prompt: { contains: filters.search, mode: 'insensitive' } },
      ];
    }

    if (filters?.dateFrom || filters?.dateTo) {
      const dateFilter: Record<string, unknown> = {};
      if (filters.dateFrom) {
        dateFilter.gte = filters.dateFrom;
      }
      if (filters.dateTo) {
        dateFilter.lte = filters.dateTo;
      }
      where.createdAt = dateFilter;
    }

    if (filters?.style) {
      where.parameters = {
        path: ['style'],
        equals: filters.style,
      };
    }

    return where;
  }

  async countThumbnailsByUser(
    userId: string,
    filters?: {
      search?: string;
      projectId?: string;
      style?: string;
      dateFrom?: Date;
      dateTo?: Date;
    }
  ): Promise<number> {
    const where = this.buildUserThumbnailsWhere(userId, filters);
    return this.prisma.thumbnail.count({ where });
  }

  async getThumbnailsByUser(
    userId: string,
    filters?: {
      search?: string;
      projectId?: string;
      sortBy?: string;
      sortOrder?: 'asc' | 'desc';
      style?: string;
      dateFrom?: Date;
      dateTo?: Date;
      limit?: number;
      offset?: number;
    }
  ) {
    const rawLimit = filters?.limit;
    const safeLimit =
      typeof rawLimit === 'number' && Number.isFinite(rawLimit)
        ? Math.min(Math.max(1, Math.floor(rawLimit)), MAX_THUMBNAILS_LIMIT)
        : DEFAULT_THUMBNAILS_LIMIT;
    const rawOffset = filters?.offset;
    const safeOffset =
      typeof rawOffset === 'number' && Number.isFinite(rawOffset)
        ? Math.max(0, Math.floor(rawOffset))
        : 0;

    // Create cache key based on user ID and normalized filters
    const filterHash = createHash('md5')
      .update(
        JSON.stringify({
          ...(filters || {}),
          limit: safeLimit,
          offset: safeOffset,
        })
      )
      .digest('hex');
    const cacheKey = `thumbnails:user:${userId}:${filterHash}`;

    // Use cache-aside pattern
    return this.cache.getOrSet(
      cacheKey,
      async () => {
        const where = this.buildUserThumbnailsWhere(userId, filters);

        // Build deterministic orderBy clause for sorting (tie-break by id desc)
        let sortField = 'createdAt';
        if (filters?.sortBy) {
          const allowedSortFields = ['createdAt', 'title', 'prompt'];
          sortField = allowedSortFields.includes(filters.sortBy)
            ? filters.sortBy
            : 'createdAt';
        }
        const sortOrder = filters?.sortOrder || 'desc';
        const orderBy: Array<Record<string, string>> = [
          { [sortField]: sortOrder },
          { id: 'desc' },
        ];

        const rows = await this.prisma.thumbnail.findMany({
          where,
          omit: THUMBNAIL_LIST_OMIT,
          include: {
            Project_Thumbnail_projectIdToProject: true,
          },
          orderBy,
          take: safeLimit,
          skip: safeOffset,
        });

        return rows.map(row => {
          const legacyRow = row as typeof row & {
            imageUrl?: string | null;
            originalImageUrl?: string | null;
            originalPublicId?: string | null;
            displayImageUrl?: string | null;
          };
          const { originalPublicId: ignoredOriginalPublicId, ...safeRow } =
            legacyRow;
          void ignoredOriginalPublicId;
          const imageUrl = normalizeThumbnailImageUrl(
            row.id,
            legacyRow.displayImageUrl,
            legacyRow.imageUrl,
            row.editCount
          );
          const originalImageUrl =
            typeof legacyRow.originalImageUrl === 'string' &&
            !isDataUri(legacyRow.originalImageUrl)
              ? legacyRow.originalImageUrl
              : null;

          return {
            ...safeRow,
            imageUrl,
            originalImageUrl,
          };
        });
      },
      300 // Cache for 5 minutes
    );
  }

  /**
   * Lean metadata read for `GET /api/thumbnails/:id/image` — avoids reading
   * the TOASTed base64 `imageUrl` column on ownership checks or `304` hits.
   */
  async getThumbnailImageMeta(id: string) {
    return this.prisma.thumbnail.findUnique({
      where: { id },
      select: {
        id: true,
        userId: true,
        createdAt: true,
        editCount: true,
        deletedAt: true,
        displayImageUrl: true,
      },
    });
  }

  /**
   * Fetch raw `imageUrl` only on cache miss after ownership + ETag checks pass.
   */
  async getThumbnailRawImageUrl(id: string) {
    return this.prisma.thumbnail.findUnique({
      where: { id },
      select: { imageUrl: true },
    });
  }

  private fetchThumbnailWithProject(id: string) {
    return this.prisma.thumbnail.findUnique({
      where: { id },
      include: {
        Project_Thumbnail_projectIdToProject: true,
      },
    });
  }

  async getThumbnailById(id: string, includeDeleted = false) {
    const cacheKey = `thumbnail:${id}`;
    type ThumbnailWithProject = Awaited<
      ReturnType<ThumbnailService['fetchThumbnailWithProject']>
    >;
    let thumbnail = await this.cache.get<ThumbnailWithProject>(cacheKey);

    if (!thumbnail) {
      thumbnail = await this.fetchThumbnailWithProject(id);
      if (thumbnail) {
        await this.cache.set(cacheKey, thumbnail, 600);
      }
    }

    // Filter out soft-deleted AFTER cache lookup so includeDeleted=true/false never poison each other
    if (!thumbnail || (thumbnail.deletedAt && !includeDeleted)) {
      return null;
    }

    return thumbnail;
  }

  async updateThumbnail(
    id: string,
    data: Partial<{
      title: string;
      imageUrl: string;
      prompt: string;
      parameters: Record<string, unknown>;
      storagePublicId: string;
      storageProvider: string;
      projectId: string;
    }>
  ) {
    // Validate parameters JSON if it's being updated
    if (data.parameters !== undefined) {
      validateJsonColumn(
        ThumbnailParametersSchema,
        data.parameters,
        'Thumbnail.parameters'
      );
    }

    // Get thumbnail info for cache invalidation
    const existingThumbnail = await this.prisma.thumbnail.findUnique({
      where: { id },
      select: { userId: true, projectId: true },
    });

    const updateData =
      data.imageUrl !== undefined
        ? {
            ...data,
            displayImageUrl: isDataUri(data.imageUrl)
              ? `/api/thumbnails/${id}/image`
              : data.imageUrl,
            originalImageUrl: null,
            originalPublicId: null,
            editCount: { increment: 1 },
          }
        : data;

    const thumbnail = await this.prisma.thumbnail.update({
      where: { id },
      data: updateData as never,
    });

    // EVENT-DRIVEN: Emit thumbnail updated event
    if (existingThumbnail) {
      await this.eventEmitter.createAndEmit(
        'thumbnail.updated',
        existingThumbnail.userId,
        {
          thumbnailId: id,
          changes: data,
          previousVersion: JSON.stringify(existingThumbnail),
        }
      );

      // Emit analytics event for the update
      await this.emitAnalyticsEvent(
        existingThumbnail.userId,
        'thumbnail_updated',
        'thumbnail',
        id,
        {
          fieldsChanged: Object.keys(data),
          hasTitle: !!data.title,
          hasParameters: !!data.parameters,
        }
      );
    }

    // Invalidate caches
    await this.cache.del(`thumbnail:${id}`);
    if (existingThumbnail) {
      await this.invalidateUserThumbnailsCache(existingThumbnail.userId);
      await this.invalidateProjectCache(
        existingThumbnail.projectId,
        existingThumbnail.userId
      );
    }

    logger.info('Thumbnail updated', { thumbnailId: id });
    return thumbnail;
  }

  async deleteThumbnail(id: string) {
    // Soft-delete: mark with deletedAt timestamp instead of removing
    const existingThumbnail = await this.prisma.thumbnail.findUnique({
      where: { id },
      select: {
        userId: true,
        projectId: true,
        imageUrl: true,
        storagePublicId: true,
      },
    });

    const thumbnail = await this.prisma.thumbnail.update({
      where: { id },
      data: { deletedAt: new Date() },
    });

    // EVENT-DRIVEN: Emit thumbnail deleted event
    if (existingThumbnail) {
      await this.eventEmitter.createAndEmit(
        'thumbnail.deleted',
        existingThumbnail.userId,
        {
          thumbnailId: id,
          filePath: existingThumbnail.imageUrl,
          softDelete: true,
        }
      );

      // Emit analytics event for the deletion
      await this.emitAnalyticsEvent(
        existingThumbnail.userId,
        'thumbnail_deleted',
        'thumbnail',
        id,
        {
          projectId: existingThumbnail.projectId,
          softDelete: true,
        }
      );
    }

    // Invalidate caches
    await this.cache.del(`thumbnail:${id}`);
    if (existingThumbnail) {
      await this.invalidateUserThumbnailsCache(existingThumbnail.userId);
      await this.invalidateProjectCache(
        existingThumbnail.projectId,
        existingThumbnail.userId
      );
    }

    logger.info('Thumbnail soft-deleted', {
      thumbnailId: id,
      recoverable: true,
    });
    return thumbnail;
  }

  async restoreThumbnail(id: string) {
    const thumbnail = await this.prisma.thumbnail.update({
      where: { id },
      data: { deletedAt: null },
    });

    // Invalidate caches
    await this.cache.del(`thumbnail:${id}`);
    await this.invalidateUserThumbnailsCache(thumbnail.userId);
    await this.invalidateProjectCache(thumbnail.projectId, thumbnail.userId);

    logger.info('Thumbnail restored', { thumbnailId: id });
    return thumbnail;
  }

  async hardDeleteThumbnail(id: string) {
    // Permanently delete from DB and storage — only for thumbnails past grace period
    const existingThumbnail = await this.prisma.thumbnail.findUnique({
      where: { id },
      select: {
        userId: true,
        projectId: true,
        imageUrl: true,
        storagePublicId: true,
        deletedAt: true,
      },
    });

    if (!existingThumbnail) {
      throw new Error('Thumbnail not found');
    }

    // Safety: only hard-delete if already soft-deleted
    if (!existingThumbnail.deletedAt) {
      throw new Error('Thumbnail must be soft-deleted first');
    }

    // Delete from storage provider
    if (existingThumbnail.storagePublicId) {
      try {
        const { getStorageService } = await import('../storage');
        await getStorageService().delete(existingThumbnail.storagePublicId);
        logger.info('Storage asset deleted', {
          storagePublicId: existingThumbnail.storagePublicId,
        });
      } catch (storageError) {
        logger.warn('Storage deletion failed (asset may already be removed)', {
          error: String(storageError),
        });
      }
    }

    // Permanently remove from DB
    const thumbnail = await this.prisma.thumbnail.delete({
      where: { id },
    });

    // Invalidate caches
    await this.cache.del(`thumbnail:${id}`);
    if (existingThumbnail) {
      await this.invalidateUserThumbnailsCache(existingThumbnail.userId);
      await this.invalidateProjectCache(
        existingThumbnail.projectId,
        existingThumbnail.userId
      );
    }

    logger.info('Thumbnail permanently deleted', { thumbnailId: id });
    return thumbnail;
  }

  async getDeletedThumbnails(userId: string) {
    const rows = await this.prisma.thumbnail.findMany({
      where: {
        userId,
        deletedAt: { not: null },
      },
      omit: THUMBNAIL_LIST_OMIT,
      orderBy: { deletedAt: 'desc' },
    });

    return rows.map(row => {
      const legacyRow = row as typeof row & {
        imageUrl?: string | null;
        originalImageUrl?: string | null;
        originalPublicId?: string | null;
        displayImageUrl?: string | null;
      };
      const {
        originalImageUrl: ignoredOriginalImageUrl,
        originalPublicId: ignoredOriginalPublicId,
        ...safeRow
      } = legacyRow;
      void ignoredOriginalImageUrl;
      void ignoredOriginalPublicId;
      const imageUrl = normalizeThumbnailImageUrl(
        row.id,
        legacyRow.displayImageUrl,
        legacyRow.imageUrl,
        row.editCount
      );

      return {
        ...safeRow,
        imageUrl,
      };
    });
  }

  async recategorizeThumbnail(id: string, platform: string, userId: string) {
    const thumbnail = await this.prisma.thumbnail.findUnique({
      where: { id },
      select: { id: true, userId: true, projectId: true, parameters: true },
    });

    if (!thumbnail) {
      throw new Error('Thumbnail not found');
    }
    if (thumbnail.userId !== userId) {
      throw new Error('Not authorized');
    }

    const currentParams =
      safeParseJsonColumn(
        ThumbnailParametersSchema,
        thumbnail.parameters,
        'Thumbnail.parameters'
      ) || {};
    const updatedParams = { ...currentParams, platform };

    const updated = await this.prisma.thumbnail.update({
      where: { id },
      data: { parameters: updatedParams },
    });

    // Invalidate caches
    await this.cache.del(`thumbnail:${id}`);
    await this.invalidateUserThumbnailsCache(userId);
    await this.invalidateProjectCache(thumbnail.projectId, userId);

    logger.info('Thumbnail recategorized', { thumbnailId: id, platform });
    return updated;
  }

  async setThumbnailAsFeatured(thumbnailId: string, projectId: string) {
    // First verify that the thumbnail belongs to this project
    const thumbnail = await this.prisma.thumbnail.findUnique({
      where: { id: thumbnailId },
      select: { id: true, projectId: true, userId: true },
    });

    if (thumbnail?.projectId !== projectId) {
      throw new Error('Thumbnail does not belong to this project');
    }

    // Set this thumbnail as featured for the project
    await this.prisma.project.update({
      where: { id: projectId },
      data: {
        featuredThumbnailId: thumbnailId,
      },
    });

    // EVENT-DRIVEN: Emit analytics event for featured thumbnail
    await this.emitAnalyticsEvent(
      thumbnail.userId,
      'thumbnail_featured',
      'thumbnail',
      thumbnailId,
      {
        projectId: projectId,
      }
    );

    await this.invalidateProjectCache(projectId, thumbnail.userId);

    logger.info('Thumbnail set as featured', { thumbnailId, projectId });
    return thumbnail;
  }

  async bulkMoveThumbnails(
    thumbnailIds: string[],
    targetProjectId: string,
    userId: string
  ) {
    // Get existing thumbnails to find affected source projects
    const existingThumbnails = await this.prisma.thumbnail.findMany({
      where: {
        id: { in: thumbnailIds },
        userId,
        deletedAt: null,
      },
      select: { id: true, projectId: true },
    });

    if (existingThumbnails.length === 0) {
      throw new Error('No valid thumbnails found');
    }

    // Batch update all thumbnails to the new project
    const result = await this.prisma.thumbnail.updateMany({
      where: {
        id: { in: existingThumbnails.map(t => t.id) },
        userId,
      },
      data: { projectId: targetProjectId },
    });

    // Invalidate caches for all affected projects + user thumbnails (single O(1) version bump)
    await this.invalidateUserThumbnailsCache(userId);
    await this.invalidateProjectCache(targetProjectId, userId);

    // Invalidate individual thumbnail caches
    for (const tid of existingThumbnails.map(t => t.id)) {
      await this.cache.del(`thumbnail:${tid}`);
    }

    logger.info('Bulk moved thumbnails', {
      count: result.count,
      targetProjectId,
    });
    return { count: result.count, movedIds: existingThumbnails.map(t => t.id) };
  }

  // Cache invalidation helper methods
  private async invalidateUserThumbnailsCache(userId: string) {
    // Delete all cache keys that start with the user thumbnail pattern
    const pattern = `thumbnails:user:${userId}:*`;
    await this.cache.delPattern(pattern);
  }

  private async invalidateProjectCache(_projectId: string, userId?: string) {
    if (userId) {
      await bumpUserProjectCacheVersion(this.cache, userId);
    }
  }
}
