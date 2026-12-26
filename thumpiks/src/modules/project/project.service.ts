import { PrismaClient } from '@prisma/client';
import { CacheService } from '../../services/cache.service';
import { v4 as uuidv4 } from 'uuid';
import { getPrisma } from '../../utils/prisma-factory';
import { logger } from '../../utils/logger';
import { normalizeThumbnailImageUrl } from '../thumbnail/thumbnail-image.util';
import { THUMBNAIL_LIST_OMIT } from '../thumbnail/thumbnail-sanitizer.util';
import {
  bumpUserProjectCacheVersion,
  getUserProjectCacheVersion,
} from './project-cache.util';

const FEATURED_THUMBNAIL_SELECT = {
  id: true,
  title: true,
  displayImageUrl: true,
  editCount: true,
} as const;

const PREVIEW_THUMBNAIL_SELECT = {
  id: true,
  displayImageUrl: true,
  editCount: true,
  title: true,
} as const;

function mapSafeFeaturedThumbnail(
  thumb: {
    id: string;
    title: string;
    displayImageUrl?: string | null;
    imageUrl?: string | null;
    editCount?: number;
  } | null
) {
  if (!thumb) {
    return null;
  }
  const imageUrl = normalizeThumbnailImageUrl(
    thumb.id,
    thumb.displayImageUrl,
    thumb.imageUrl,
    thumb.editCount
  );
  return { ...thumb, imageUrl };
}

interface TreeNode {
  [key: string]: unknown;
  children: unknown[];
}

// Default instances for production use
const defaultPrisma = getPrisma();
const defaultCache = CacheService.getInstance();

export interface ProjectServiceDependencies {
  prisma?: PrismaClient;
  cache?: CacheService;
}

export class ProjectService {
  private prisma: PrismaClient;
  private cache: CacheService;

  constructor(dependencies: ProjectServiceDependencies = {}) {
    this.prisma = dependencies.prisma || defaultPrisma;
    this.cache = dependencies.cache || defaultCache;
  }
  // 🏗️ HIERARCHY HELPER METHODS

  /**
   * Generate project path for efficient hierarchy queries
   * Example: "/root-id/sub1-id/sub2-id"
   */
  private async generateProjectPath(parentProjectId?: string): Promise<string> {
    if (!parentProjectId) {
      return '/'; // Root project
    }

    const parentProject = await this.prisma.project.findUnique({
      where: { id: parentProjectId },
      select: { projectPath: true },
    });

    return `${parentProject?.projectPath || '/'}${parentProjectId}/`;
  }

  /**
   * Calculate project depth based on parent
   */
  private async calculateDepth(parentProjectId?: string): Promise<number> {
    if (!parentProjectId) {
      return 0; // Root project
    }

    const parentProject = await this.prisma.project.findUnique({
      where: { id: parentProjectId },
      select: { depth: true },
    });

    return (parentProject?.depth || 0) + 1;
  }

  /**
   * Validate hierarchy rules (max depth = 2 for 3-level structure)
   */
  private async validateHierarchy(
    parentProjectId?: string,
    folderType: 'project' | 'folder' = 'project'
  ): Promise<void> {
    if (!parentProjectId) return; // Root projects are always valid

    const parentProject = await this.prisma.project.findUnique({
      where: { id: parentProjectId },
      select: { depth: true, folderType: true },
    });

    if (!parentProject) {
      throw new Error('Parent project not found');
    }

    // 3-level structure: Root (0) -> Sub-Project (1) -> Thumbnails (2)
    if (parentProject.depth >= 2) {
      throw new Error('Maximum nesting depth of 3 levels exceeded');
    }

    // Only projects can contain sub-projects
    if (parentProject.folderType === 'folder' && folderType === 'project') {
      throw new Error('Folders cannot contain sub-projects');
    }
  }

  async createProject(data: {
    name: string;
    description?: string;
    userId: string;
    // 🏗️ NEW HIERARCHY FIELDS
    parentProjectId?: string;
    folderType?: 'project' | 'folder';
  }) {
    const folderType = data.folderType || 'project';

    // Validate hierarchy rules
    await this.validateHierarchy(data.parentProjectId, folderType);

    // Calculate depth and path
    const depth = await this.calculateDepth(data.parentProjectId);
    const projectPath = await this.generateProjectPath(data.parentProjectId);

    const project = await this.prisma.project.create({
      data: {
        id: uuidv4(),
        name: data.name,
        description: data.description || null,
        userId: data.userId,
        parentProjectId: data.parentProjectId || null,
        folderType,
        depth,
        projectPath,
        updatedAt: new Date(),
      },
    });

    // O(1) generational cache invalidation for this user's project caches
    await bumpUserProjectCacheVersion(this.cache, data.userId);

    return project;
  }

  async getProjectsByUser(
    userId: string,
    filters?: {
      searchTerm?: string;
      category?: string;
      type?: 'project' | 'folder' | 'all';
      sortBy?: 'name' | 'createdAt' | 'updatedAt';
      sortOrder?: 'asc' | 'desc';
      isArchived?: boolean;
    }
  ) {
    const version = await getUserProjectCacheVersion(this.cache, userId);
    const cacheKey = `proj:u:${userId}:v${version}:list:${JSON.stringify(filters || {})}`;

    return this.cache.getOrSet(
      cacheKey,
      async () => {
        // Build where clause
        const where: Record<string, unknown> = { userId };

        // Apply filters
        if (filters?.searchTerm) {
          where.OR = [
            { name: { contains: filters.searchTerm, mode: 'insensitive' } },
            {
              description: {
                contains: filters.searchTerm,
                mode: 'insensitive',
              },
            },
          ];
        }

        if (filters?.category && filters.category !== 'all') {
          where.category = filters.category;
        }

        if (filters?.type && filters.type !== 'all') {
          where.folderType = filters.type;
        }

        if (filters?.isArchived !== undefined) {
          where.isArchived = filters.isArchived;
        }

        // Build orderBy clause
        const orderBy: Record<string, string> = {};
        if (filters?.sortBy) {
          orderBy[filters.sortBy] = filters.sortOrder || 'desc';
        } else {
          orderBy.createdAt = 'desc';
        }

        const projects = await this.prisma.project.findMany({
          where,
          orderBy,
          include: {
            Thumbnail_Project_featuredThumbnailIdToThumbnail: {
              select: FEATURED_THUMBNAIL_SELECT,
            },
            _count: {
              select: { Thumbnail_Thumbnail_projectIdToProject: true },
            },
            // Include preview thumbnails for folder cards (up to 4)
            Thumbnail_Thumbnail_projectIdToProject: {
              take: 4,
              orderBy: { createdAt: 'desc' },
              select: PREVIEW_THUMBNAIL_SELECT,
            },
          },
        });

        // Map _count to a flat thumbnailCount field for frontend
        return projects.map(p => {
          const safeFeatured = mapSafeFeaturedThumbnail(
            p.Thumbnail_Project_featuredThumbnailIdToThumbnail
          );
          const safePreviews = p.Thumbnail_Thumbnail_projectIdToProject.map(
            t => ({
              id: t.id,
              imageUrl: normalizeThumbnailImageUrl(
                t.id,
                (t as { displayImageUrl?: string | null }).displayImageUrl,
                (t as { imageUrl?: string | null }).imageUrl,
                (t as { editCount?: number }).editCount
              ),
              title: t.title,
            })
          );
          return {
            ...p,
            Thumbnail_Project_featuredThumbnailIdToThumbnail: safeFeatured,
            Thumbnail_Thumbnail_projectIdToProject: safePreviews,
            thumbnailCount:
              p._count?.Thumbnail_Thumbnail_projectIdToProject ?? 0,
            featuredThumbnail: safeFeatured
              ? { imageUrl: safeFeatured.imageUrl }
              : null,
            // Map preview thumbnails
            previewThumbnails: safePreviews,
          };
        });
      },
      300 // Cache for 5 minutes
    );
  }

  async getProjectById(id: string, userId?: string) {
    const fetchProject = async () => {
      const project = await this.prisma.project.findUnique({
        where: { id },
        include: {
          Thumbnail_Project_featuredThumbnailIdToThumbnail: {
            omit: THUMBNAIL_LIST_OMIT,
          },
          Thumbnail_Thumbnail_projectIdToProject: {
            take: 5, // Get the 5 most recent thumbnails
            orderBy: {
              createdAt: 'desc',
            },
            omit: THUMBNAIL_LIST_OMIT,
          },
        },
      });
      if (!project) {
        return null;
      }
      const featured = project.Thumbnail_Project_featuredThumbnailIdToThumbnail
        ? mapSafeFeaturedThumbnail(
            project.Thumbnail_Project_featuredThumbnailIdToThumbnail
          )
        : null;
      const recentThumbs = Array.isArray(
        project.Thumbnail_Thumbnail_projectIdToProject
      )
        ? project.Thumbnail_Thumbnail_projectIdToProject.map(t => ({
            ...t,
            imageUrl: normalizeThumbnailImageUrl(
              t.id,
              (t as { displayImageUrl?: string | null }).displayImageUrl,
              undefined,
              (t as { editCount?: number }).editCount
            ),
          }))
        : project.Thumbnail_Thumbnail_projectIdToProject;
      return {
        ...project,
        Thumbnail_Project_featuredThumbnailIdToThumbnail: featured,
        Thumbnail_Thumbnail_projectIdToProject: recentThumbs,
      };
    };

    if (!userId) {
      return fetchProject();
    }

    const version = await getUserProjectCacheVersion(this.cache, userId);
    const cacheKey = `proj:u:${userId}:v${version}:detail:${id}`;
    return this.cache.getOrSet(cacheKey, fetchProject, 600);
  }

  async updateProject(
    id: string,
    data: Partial<{
      name: string;
      description?: string;
      featuredThumbnailId?: string;
    }>
  ) {
    // Get project info for cache invalidation
    const existingProject = await this.prisma.project.findUnique({
      where: { id },
      select: { userId: true },
    });

    const project = await this.prisma.project.update({
      where: { id },
      data,
    });

    // O(1) generational cache invalidation for this user's project caches
    if (existingProject) {
      await bumpUserProjectCacheVersion(this.cache, existingProject.userId);
    }

    return project;
  }

  async deleteProject(id: string) {
    // Get project info for cache invalidation and to verify existence
    const existingProject = await this.prisma.project.findUnique({
      where: { id },
      select: { userId: true, featuredThumbnailId: true },
    });

    if (!existingProject) {
      throw new Error('Project not found');
    }

    // Use a transaction to clean up ALL dependent records before deleting.
    // Without this, Prisma throws foreign key constraint errors because:
    //   - Thumbnail.projectId → Project.id (no onDelete cascade)
    //   - Project.parentProjectId → Project.id (no onDelete cascade for children)
    //   - SocialShare/Template/ABTestVariant → Thumbnail.id (no onDelete cascade)
    const deletedThumbnailIds = await this.prisma.$transaction(async tx => {
      // 1. Get all thumbnail IDs belonging to this project
      const thumbnails = await tx.thumbnail.findMany({
        where: { projectId: id },
        select: { id: true },
      });
      const thumbnailIds = thumbnails.map((t: { id: string }) => t.id);

      // 2. Clear featuredThumbnailId on THIS project (self-referencing FK)
      if (existingProject.featuredThumbnailId) {
        await tx.project.update({
          where: { id },
          data: { featuredThumbnailId: null },
        });
      }

      if (thumbnailIds.length > 0) {
        // 3. Clear featuredThumbnailId on ANY OTHER project that features
        //    one of our thumbnails (the unique FK would block thumbnail deletion)
        await tx.project.updateMany({
          where: {
            featuredThumbnailId: { in: thumbnailIds },
            id: { not: id },
          },
          data: { featuredThumbnailId: null },
        });

        // 4. Delete SocialShares referencing our thumbnails
        await tx.socialShare.deleteMany({
          where: { thumbnailId: { in: thumbnailIds } },
        });

        // 5. Delete Templates referencing our thumbnails
        await tx.template.deleteMany({
          where: { thumbnailId: { in: thumbnailIds } },
        });

        // 6. Delete ABTestVariants referencing our thumbnails
        //    (ABTestImpressions cascade automatically via onDelete: Cascade)
        await tx.aBTestVariant.deleteMany({
          where: { thumbnailId: { in: thumbnailIds } },
        });

        // 7. Delete all Thumbnails belonging to this project
        await tx.thumbnail.deleteMany({
          where: { projectId: id },
        });
      }

      // 8. Reassign child projects to root level (orphan them)
      //    so their parentProjectId FK doesn't block our deletion
      await tx.project.updateMany({
        where: { parentProjectId: id },
        data: { parentProjectId: null, depth: 0, projectPath: '/' },
      });

      // 9. Finally delete the project itself
      await tx.project.delete({
        where: { id },
      });

      return thumbnailIds;
    });

    // Invalidate ALL cache layers after successful deletion.
    // There are multiple cache key formats used across the codebase:
    //   - Middleware cache keys: "api:${userId}:${path}:${base64query}"
    //   - Service cache keys:   "projects:user:${userId}:${JSON.stringify(filters)}"
    //   - Individual project:   "project:${id}"
    //   - Projects tree:        "projects:tree:${userId}"
    //   - Children cache:       "projects:children:${id}"
    // We must nuke ALL of them or stale data will reappear in the UI.

    const userId = existingProject.userId;

    // O(1) generational cache invalidation for this user's project caches
    await bumpUserProjectCacheVersion(this.cache, userId);

    // Invalidate thumbnail caches affected by cascading deletion
    await this.cache.delPattern(`thumbnails:user:${userId}*`);
    await Promise.all(
      deletedThumbnailIds.map((tid: string) =>
        this.cache.del(`thumbnail:${tid}`)
      )
    );

    return { success: true };
  }

  /**
   * Duplicate a project (creates a copy with "(Copy)" suffix)
   */
  async duplicateProject(id: string, userId: string) {
    // Get original project
    const originalProject = await this.prisma.project.findUnique({
      where: { id },
      select: {
        name: true,
        description: true,
        userId: true,
        parentProjectId: true,
        folderType: true,
      },
    });

    if (!originalProject) {
      throw new Error('Project not found');
    }

    // Verify ownership
    if (originalProject.userId !== userId) {
      throw new Error('You do not have permission to duplicate this project');
    }

    // Create duplicate with "(Copy)" suffix
    const duplicateName = `${originalProject.name} (Copy)`;

    // Validate hierarchy if has parent
    if (originalProject.parentProjectId) {
      const folderType = originalProject.folderType as 'project' | 'folder';
      await this.validateHierarchy(originalProject.parentProjectId, folderType);
    }

    const depth = await this.calculateDepth(
      originalProject.parentProjectId || undefined
    );
    const projectPath = await this.generateProjectPath(
      originalProject.parentProjectId || undefined
    );

    const duplicateProject = await this.prisma.project.create({
      data: {
        id: uuidv4(),
        name: duplicateName,
        description: originalProject.description,
        userId: originalProject.userId,
        parentProjectId: originalProject.parentProjectId,
        folderType: originalProject.folderType,
        depth,
        projectPath,
        updatedAt: new Date(),
      },
    });

    // O(1) generational cache invalidation for this user's project caches
    await bumpUserProjectCacheVersion(this.cache, userId);

    return duplicateProject;
  }

  /**
   * Archive a project (soft delete)
   */
  async archiveProject(id: string, userId: string) {
    const project = await this.prisma.project.findUnique({
      where: { id },
      select: { userId: true },
    });

    if (!project) {
      throw new Error('Project not found');
    }

    if (project.userId !== userId) {
      throw new Error('You do not have permission to archive this project');
    }

    const archivedProject = await this.prisma.project.update({
      where: { id },
      data: { isArchived: true, updatedAt: new Date() },
    });

    // O(1) generational cache invalidation for this user's project caches
    await bumpUserProjectCacheVersion(this.cache, userId);

    return archivedProject;
  }

  /**
   * Unarchive a project
   */
  async unarchiveProject(id: string, userId: string) {
    const project = await this.prisma.project.findUnique({
      where: { id },
      select: { userId: true },
    });

    if (!project) {
      throw new Error('Project not found');
    }

    if (project.userId !== userId) {
      throw new Error('You do not have permission to unarchive this project');
    }

    const unarchivedProject = await this.prisma.project.update({
      where: { id },
      data: { isArchived: false, updatedAt: new Date() },
    });

    // O(1) generational cache invalidation for this user's project caches
    await bumpUserProjectCacheVersion(this.cache, userId);

    return unarchivedProject;
  }

  async setFeaturedThumbnail(projectId: string, thumbnailId: string) {
    // First verify that the thumbnail belongs to this project
    const thumbnail = await this.prisma.thumbnail.findUnique({
      where: { id: thumbnailId },
    });

    if (thumbnail?.projectId !== projectId) {
      throw new Error('Thumbnail does not belong to this project');
    }

    // Update the project with the featured thumbnail
    const project = await this.prisma.project.update({
      where: { id: projectId },
      data: {
        featuredThumbnailId: thumbnailId,
      },
    });

    // Get user ID for O(1) generational cache invalidation
    const projectInfo = await this.prisma.project.findUnique({
      where: { id: projectId },
      select: { userId: true },
    });

    if (projectInfo) {
      await bumpUserProjectCacheVersion(this.cache, projectInfo.userId);
    }

    return project;
  }

  // 🏗️ HIERARCHY-SPECIFIC METHODS

  /**
   * Get projects in hierarchical tree structure
   */
  async getProjectsTree(userId: string) {
    const version = await getUserProjectCacheVersion(this.cache, userId);
    const cacheKey = `proj:u:${userId}:v${version}:tree`;

    return this.cache.getOrSet(
      cacheKey,
      async () => {
        // Get all projects for the user
        const allProjects = await this.prisma.project.findMany({
          where: { userId },
          orderBy: [{ depth: 'asc' }, { name: 'asc' }],
          include: {
            Thumbnail_Project_featuredThumbnailIdToThumbnail: {
              select: FEATURED_THUMBNAIL_SELECT,
            },
            _count: {
              select: {
                other_Project: true,
                Thumbnail_Thumbnail_projectIdToProject: true,
              },
            },
          },
        });

        logger.debug('Projects tree fetched', { total: allProjects.length });
        logger.debug('Projects with parent IDs', {
          count: allProjects.filter(p => p.parentProjectId).length,
        });
        logger.debug('Projects by depth', {
          depth0: allProjects.filter(p => p.depth === 0).length,
          depth1: allProjects.filter(p => p.depth === 1).length,
          depth2: allProjects.filter(p => p.depth === 2).length,
        });

        // Build tree structure
        const projectMap = new Map<string, TreeNode>();
        const rootProjects: TreeNode[] = [];

        // First pass: create map of all projects
        allProjects.forEach(project => {
          projectMap.set(project.id, {
            ...project,
            Thumbnail_Project_featuredThumbnailIdToThumbnail:
              mapSafeFeaturedThumbnail(
                project.Thumbnail_Project_featuredThumbnailIdToThumbnail
              ),
            children: [],
          });
        });

        // Second pass: build tree
        allProjects.forEach(project => {
          if (project.parentProjectId) {
            const parent = projectMap.get(project.parentProjectId);
            const child = projectMap.get(project.id);
            if (parent && child) {
              parent.children.push(child);
            }
          } else {
            const node = projectMap.get(project.id);
            if (node) rootProjects.push(node);
          }
        });

        logger.debug('Root projects count', { count: rootProjects.length });
        logger.debug('Sample root project', {
          sample: rootProjects[0]
            ? {
                id: rootProjects[0].id,
                name: rootProjects[0].name,
                childrenCount:
                  (rootProjects[0].children as unknown[])?.length || 0,
              }
            : null,
        });

        return rootProjects;
      },
      300 // Cache for 5 minutes
    );
  }

  /**
   * Get direct children of a project
   */
  async getProjectChildren(parentProjectId: string, userId?: string) {
    const fetchChildren = async () => {
      const children = await this.prisma.project.findMany({
        where: { parentProjectId },
        orderBy: [
          { folderType: 'asc' }, // Projects first, then folders
          { name: 'asc' },
        ],
        include: {
          Thumbnail_Project_featuredThumbnailIdToThumbnail: {
            select: FEATURED_THUMBNAIL_SELECT,
          },
          _count: {
            select: {
              other_Project: true,
              Thumbnail_Thumbnail_projectIdToProject: true,
            },
          },
        },
      });

      return children.map(child => ({
        ...child,
        Thumbnail_Project_featuredThumbnailIdToThumbnail:
          mapSafeFeaturedThumbnail(
            child.Thumbnail_Project_featuredThumbnailIdToThumbnail
          ),
      }));
    };

    if (!userId) {
      return fetchChildren();
    }

    const version = await getUserProjectCacheVersion(this.cache, userId);
    const cacheKey = `proj:u:${userId}:v${version}:children:${parentProjectId}`;
    return this.cache.getOrSet(cacheKey, fetchChildren, 300);
  }

  private async fetchProjectBreadcrumbUncached(
    projectId: string
  ): Promise<Array<{ id: string; name: string; folderType: string }>> {
    const project = await this.prisma.project.findUnique({
      where: { id: projectId },
      select: { id: true, name: true, folderType: true, parentProjectId: true },
    });

    if (!project) return [];

    const breadcrumb = [
      {
        id: project.id,
        name: project.name,
        folderType: project.folderType,
      },
    ];

    if (project.parentProjectId) {
      const parentBreadcrumb = await this.fetchProjectBreadcrumbUncached(
        project.parentProjectId
      );
      return [...parentBreadcrumb, ...breadcrumb];
    }

    return breadcrumb;
  }

  /**
   * Get project breadcrumb path
   */
  async getProjectBreadcrumb(
    projectId: string,
    userId?: string
  ): Promise<Array<{ id: string; name: string; folderType: string }>> {
    if (!userId) {
      return this.fetchProjectBreadcrumbUncached(projectId);
    }

    const version = await getUserProjectCacheVersion(this.cache, userId);
    const cacheKey = `proj:u:${userId}:v${version}:breadcrumb:${projectId}`;
    return this.cache.getOrSet(
      cacheKey,
      () => this.fetchProjectBreadcrumbUncached(projectId),
      600
    );
  }

  /**
   * Move project to different parent (with validation)
   */
  async moveProject(projectId: string, newParentId?: string) {
    // Validate the move won't create cycles or exceed depth
    if (newParentId) {
      await this.validateHierarchy(newParentId, 'project');

      // Check for circular reference
      const breadcrumb = await this.fetchProjectBreadcrumbUncached(newParentId);
      if (breadcrumb.some(item => item.id === projectId)) {
        throw new Error('Cannot move project: would create circular reference');
      }
    }

    const newDepth = await this.calculateDepth(newParentId);
    const newPath = await this.generateProjectPath(newParentId);

    const project = await this.prisma.project.update({
      where: { id: projectId },
      data: {
        parentProjectId: newParentId || null,
        depth: newDepth,
        projectPath: newPath,
      },
    });

    // Invalidate relevant caches
    const projectInfo = await this.prisma.project.findUnique({
      where: { id: projectId },
      select: { userId: true },
    });

    if (projectInfo) {
      await bumpUserProjectCacheVersion(this.cache, projectInfo.userId);
    }

    return project;
  }
}
