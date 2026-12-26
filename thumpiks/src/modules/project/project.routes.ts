import { Router, Request } from 'express';
import { ProjectController } from './project.controller';
import { authenticateToken } from '../../middleware/auth.middleware';
import { AuthRequest } from '../../types/auth';
import {
  cacheMiddleware,
  invalidateCacheMiddleware,
} from '../../middleware/cache.middleware';
import { CacheKeys } from '../../services/cache.service';

const router = Router();
const projectController = new ProjectController();

const getProjectInvalidationPatterns = (req: Request): string[] => {
  const userId = (req as AuthRequest).user?.id;
  if (!userId) {
    return [];
  }
  return [
    `api:v1:u:${userId}:/api/projects*`,
    `${CacheKeys.userProjects(userId)}*`,
  ];
};

// 🏗️ HIERARCHY ROUTES (must come before /:id routes to avoid conflicts)
// Service layer (`project.service.ts`) caches /tree and / via getOrSet
router.get('/tree', authenticateToken, (req, res) => {
  projectController.getProjectsTree(req as AuthRequest, res);
});

// Project CRUD operations with authentication and caching
// POST - invalidate user cache after creating project to ensure fresh data
router.post(
  '/',
  authenticateToken,
  invalidateCacheMiddleware(getProjectInvalidationPatterns),
  (req, res) => {
    projectController.createProject(req as AuthRequest, res);
  }
);
// GET - cached by ProjectService.getProjectsByUser()
router.get('/', authenticateToken, (req, res) => {
  projectController.getProjects(req as AuthRequest, res);
});
router.get(
  '/:id',
  authenticateToken,
  cacheMiddleware({ ttl: 600 }),
  (req, res) => {
    projectController.getProjectById(req as AuthRequest, res);
  }
);
router.put(
  '/:id',
  authenticateToken,
  invalidateCacheMiddleware(getProjectInvalidationPatterns),
  (req, res) => {
    projectController.updateProject(req as AuthRequest, res);
  }
);
router.delete(
  '/:id',
  authenticateToken,
  invalidateCacheMiddleware(getProjectInvalidationPatterns),
  (req, res) => {
    projectController.deleteProject(req as AuthRequest, res);
  }
);

// Duplicate project
router.post(
  '/:id/duplicate',
  authenticateToken,
  invalidateCacheMiddleware(getProjectInvalidationPatterns),
  (req, res) => {
    projectController.duplicateProject(req as AuthRequest, res);
  }
);

// Archive/Unarchive project
router.put(
  '/:id/archive',
  authenticateToken,
  invalidateCacheMiddleware(getProjectInvalidationPatterns),
  (req, res) => {
    projectController.archiveProject(req as AuthRequest, res);
  }
);

router.put(
  '/:id/unarchive',
  authenticateToken,
  invalidateCacheMiddleware(getProjectInvalidationPatterns),
  (req, res) => {
    projectController.unarchiveProject(req as AuthRequest, res);
  }
);

// Additional project operations
router.put(
  '/:projectId/featured-thumbnail',
  authenticateToken,
  invalidateCacheMiddleware(getProjectInvalidationPatterns),
  (req, res) => {
    projectController.setFeaturedThumbnail(req as AuthRequest, res);
  }
);

// More hierarchy routes
router.get(
  '/:id/children',
  authenticateToken,
  cacheMiddleware({ ttl: 300 }),
  (req, res) => {
    projectController.getProjectChildren(req as AuthRequest, res);
  }
);
router.get(
  '/:id/breadcrumb',
  authenticateToken,
  cacheMiddleware({ ttl: 600 }),
  (req, res) => {
    projectController.getProjectBreadcrumb(req as AuthRequest, res);
  }
);
router.put(
  '/:id/move',
  authenticateToken,
  invalidateCacheMiddleware(getProjectInvalidationPatterns),
  (req, res) => {
    projectController.moveProject(req as AuthRequest, res);
  }
);

export default router;
