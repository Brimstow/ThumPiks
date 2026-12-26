import { Router } from 'express';
import { AuthRequest } from '../../types/auth';
import {
  getAssets,
  uploadAsset,
  deleteAsset,
  recategorizeAsset,
  getStorageUsage,
} from './user-asset.controller';
import { authenticateToken } from '../../middleware/auth.middleware';
import { userUploadRateLimit } from '../../middleware/security.middleware';

const router = Router();

// All routes require authentication
router.use(authenticateToken);

// GET /api/user-assets — list user's assets (optional ?type=face|background|logo|other)
router.get('/', (req, res) => getAssets(req as AuthRequest, res));

// POST /api/user-assets — upload a new asset (base64 imageData or imageUrl)
router.post('/', userUploadRateLimit, (req, res) =>
  uploadAsset(req as AuthRequest, res)
);

// PATCH /api/user-assets/:id/recategorize — recategorize an asset
router.patch('/:id/recategorize', (req, res) =>
  recategorizeAsset(req as unknown as AuthRequest, res)
);

// DELETE /api/user-assets/:id — delete an asset
router.delete('/:id', (req, res) =>
  deleteAsset(req as unknown as AuthRequest, res)
);

// GET /api/user-assets/usage — get storage usage stats
router.get('/usage', (req, res) => getStorageUsage(req as AuthRequest, res));

export default router;
