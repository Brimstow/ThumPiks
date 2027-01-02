import express, { Router } from 'express';
import {
  authenticateToken,
  authenticateWithScope,
} from '../../middleware/auth.middleware';
import { userUploadRateLimit } from '../../middleware/security.middleware';
import type { AuthRequest } from '../../types/auth';
import {
  attachFaceAvatarPhoto,
  bakeFaceAvatarPhoto,
  commitYouTubeImport,
  createFaceAvatar,
  createPhotoVariant,
  deleteFaceAvatar,
  deleteFaceAvatarPhoto,
  getExpressionPackJob,
  getFaceAvatar,
  getPostGenPolishJob,
  listFaceAvatars,
  previewYouTubeImport,
  regenerateExpressionSlot,
  reorderFaceAvatarPhotos,
  startExpressionPack,
  startPostGenPolish,
  updateFaceAvatar,
  updateFaceAvatarPhoto,
} from './face-avatar.controller';

const BAKE_IMAGE_RAW_PARSER = express.raw({
  type: ['image/jpeg', 'image/png', 'image/webp'],
  limit: '10mb',
  inflate: false,
});

const router = Router();

router.use((_req, res, next) => {
  res.set('Cache-Control', 'private, no-store');
  res.set('Vary', 'Authorization, Cookie');
  next();
});

// Post-gen AI Studio Passes (session-only; declared BEFORE /:id to prevent route shadowing)
router.post(
  '/postgen-polish',
  authenticateToken,
  userUploadRateLimit,
  (req, res) => startPostGenPolish(req as AuthRequest, res)
);
router.get('/postgen-polish/:jobId', authenticateToken, (req, res) =>
  getPostGenPolishJob(req as unknown as AuthRequest, res)
);

// Read routes opt into API key `thumbnails:read` scope (for CLI `avatars list` & `--avatar <name>`)
router.get('/', authenticateWithScope('thumbnails:read'), (req, res) =>
  listFaceAvatars(req as AuthRequest, res)
);
router.get('/:id', authenticateWithScope('thumbnails:read'), (req, res) =>
  getFaceAvatar(req as unknown as AuthRequest, res)
);

// All mutating routes & YouTube import are strictly session-only
router.use(authenticateToken);

router.post('/', (req, res) => createFaceAvatar(req as AuthRequest, res));
router.post('/youtube-import/preview', userUploadRateLimit, (req, res) =>
  previewYouTubeImport(req as AuthRequest, res)
);
router.patch('/:id', (req, res) =>
  updateFaceAvatar(req as unknown as AuthRequest, res)
);
router.delete('/:id', (req, res) =>
  deleteFaceAvatar(req as unknown as AuthRequest, res)
);
router.post('/:id/photos', userUploadRateLimit, (req, res) =>
  attachFaceAvatarPhoto(req as unknown as AuthRequest, res)
);
router.patch('/:id/photos/reorder', (req, res) =>
  reorderFaceAvatarPhotos(req as unknown as AuthRequest, res)
);
router.patch('/:id/photos/:photoId', (req, res) =>
  updateFaceAvatarPhoto(req as unknown as AuthRequest, res)
);
router.post(
  '/:id/photos/:photoId/bake',
  userUploadRateLimit,
  BAKE_IMAGE_RAW_PARSER,
  (req, res) => bakeFaceAvatarPhoto(req as unknown as AuthRequest, res)
);
router.post('/:id/photos/:photoId/variants', userUploadRateLimit, (req, res) =>
  createPhotoVariant(req as unknown as AuthRequest, res)
);
router.delete('/:id/photos/:photoId', (req, res) =>
  deleteFaceAvatarPhoto(req as unknown as AuthRequest, res)
);
router.post('/:id/expression-pack', userUploadRateLimit, (req, res) =>
  startExpressionPack(req as unknown as AuthRequest, res)
);
router.get('/:id/expression-pack/:jobId', (req, res) =>
  getExpressionPackJob(req as unknown as AuthRequest, res)
);
router.post(
  '/:id/expression-pack/:photoId/regenerate',
  userUploadRateLimit,
  (req, res) => regenerateExpressionSlot(req as unknown as AuthRequest, res)
);
router.post('/:id/youtube-import/commit', userUploadRateLimit, (req, res) =>
  commitYouTubeImport(req as unknown as AuthRequest, res)
);

export default router;
