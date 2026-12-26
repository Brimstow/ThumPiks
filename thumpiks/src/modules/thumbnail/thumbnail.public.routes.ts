import { Router } from 'express';
import {
  accessSharedThumbnail,
  accessSharedThumbnailImage,
} from './thumbnail.controller';

const router = Router();

// Public routes for accessing shared thumbnails (no authentication required)
router.get('/share/:token', accessSharedThumbnail);
router.get('/share/:token/image', accessSharedThumbnailImage);

export default router;
