import { Router } from 'express';
import { AuthRequest } from '../../types/auth';
import {
  getAssets,
  uploadAsset,
  reorderAssets,
  deleteAsset,
  recategorizeAsset,
  getStorageUsage,
} from './user-asset.controller';
import {
  authenticateToken,
  authenticateWithScope,
} from '../../middleware/auth.middleware';
import { userUploadRateLimit } from '../../middleware/security.middleware';

const router = Router();

// GET /api/user-assets — list user's assets (opt-in API key read scope + session)
router.get('/', authenticateWithScope('thumbnails:read'), (req, res) =>
  getAssets(req as AuthRequest, res)
);

// All remaining user-asset routes are strictly session-only
router.use(authenticateToken);

// POST /api/user-assets — upload a new asset (base64 imageData or imageUrl)
router.post('/', userUploadRateLimit, (req, res) =>
  uploadAsset(req as AuthRequest, res)
);

// PATCH /api/user-assets/reorder — atomically reorder user assets (registered before /:id)
router.patch('/reorder', (req, res) => reorderAssets(req as AuthRequest, res));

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
