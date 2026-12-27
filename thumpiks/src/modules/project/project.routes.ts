import { Router } from 'express';
import { ProjectController } from './project.controller';
import {
  authenticateToken,
  authenticateWithScope,
} from '../../middleware/auth.middleware';
import { AuthRequest } from '../../types/auth';

const router = Router();
const projectController = new ProjectController();

// 🏗️ HIERARCHY ROUTES (must come before /:id routes to avoid conflicts)
// Service layer (`project.service.ts`) caches /tree and / via getOrSet
router.get('/tree', authenticateWithScope('projects:read'), (req, res) => {
  projectController.getProjectsTree(req as AuthRequest, res);
});

// Project CRUD operations with authentication and caching
// Cache invalidation is owned exclusively by ProjectService.
router.post('/', authenticateWithScope('projects:write'), (req, res) => {
  projectController.createProject(req as AuthRequest, res);
});
// GET - cached by ProjectService.getProjectsByUser()
router.get('/', authenticateWithScope('projects:read'), (req, res) => {
  projectController.getProjects(req as AuthRequest, res);
});
router.get('/:id', authenticateWithScope('projects:read'), (req, res) => {
  projectController.getProjectById(req as AuthRequest, res);
});
router.put('/:id', authenticateToken, (req, res) => {
  projectController.updateProject(req as AuthRequest, res);
});
router.delete('/:id', authenticateToken, (req, res) => {
  projectController.deleteProject(req as AuthRequest, res);
});

// Duplicate project
router.post('/:id/duplicate', authenticateToken, (req, res) => {
  projectController.duplicateProject(req as AuthRequest, res);
});

// Archive/Unarchive project
router.put('/:id/archive', authenticateToken, (req, res) => {
  projectController.archiveProject(req as AuthRequest, res);
});

router.put('/:id/unarchive', authenticateToken, (req, res) => {
  projectController.unarchiveProject(req as AuthRequest, res);
});

// Additional project operations
router.put('/:projectId/featured-thumbnail', authenticateToken, (req, res) => {
  projectController.setFeaturedThumbnail(req as AuthRequest, res);
});

// More hierarchy routes
router.get('/:id/children', authenticateToken, (req, res) => {
  projectController.getProjectChildren(req as AuthRequest, res);
});
router.get('/:id/breadcrumb', authenticateToken, (req, res) => {
  projectController.getProjectBreadcrumb(req as AuthRequest, res);
});
router.put('/:id/move', authenticateToken, (req, res) => {
  projectController.moveProject(req as AuthRequest, res);
});

export default router;
