import { Router } from 'express';
import { AuthRequest } from '../../types/auth';
import {
  createThumbnail,
  getThumbnails,
  getThumbnailById,
  getThumbnailImage,
  updateThumbnail,
  deleteThumbnail,
  bulkMoveThumbnails,
  generateThumbnail,
  downloadThumbnail,
  applyEdits,
  generateShareLink,
  accessSharedThumbnail,
  revokeShareLink,
  setAsFeatured,
  recategorizeThumbnail,
  applyStyleTransfer,
  applyImageEnhancement,
  getAvailableStyles,
  getAvailableEnhancements,
  // AI Tool endpoints (OpenRouter with tool-specific models)
  aiGenerate,
  aiGenerateText,
  aiInpaint,
  aiFaceSwap,
  aiUpscale,
  aiRemoveBackground,
  aiEnhance,
  aiSegment,
  aiDecompose,
  aiMagicGrab,
  aiGrabText,
  aiExpand,
  getAIToolModels,
  // Trash / Restore endpoints
  getDeletedThumbnails,
  restoreThumbnail,
  hardDeleteThumbnail,
} from './thumbnail.controller';
import {
  authenticateToken,
  authenticateWithScope,
} from '../../middleware/auth.middleware';
import { generateVariantsHandler } from './thumbnail-variant-generation.controller';
import { exportFeedMock, exportThumbnail } from './thumbnail-export.controller';
import { surgicalEditHandler } from './thumbnail-surgical-edit.controller';
import {
  extractDepthMatteForImage,
  getOrCreateDepthMatteForThumbnail,
} from './thumbnail-depth-matte.controller';
import {
  cacheMiddleware,
  invalidateCacheMiddleware,
} from '../../middleware/cache.middleware';
import {
  userAiRateLimit,
  creditGenerationRateLimit,
} from '../../middleware/security.middleware';
import { CacheKeys } from '../../services/cache.service';
import { getReplicateQueue } from './replicate-queue.service';

const router = Router();

// =============================================================================
// OPT-IN SCOPED API KEY ROUTES (Track D1)
// All routes below `router.use(authenticateToken)` remain strictly session-only.
// =============================================================================

// Service layer (`thumbnail.service.ts`) already caches list queries via getOrSet
router.get('/', authenticateWithScope('thumbnails:read'), (req, res) =>
  getThumbnails(req as AuthRequest, res)
);

router.post(
  '/generate-variants',
  authenticateWithScope('thumbnails:generate'),
  creditGenerationRateLimit,
  userAiRateLimit,
  invalidateCacheMiddleware([
    `api:v1:u:*:/api/thumbnails*`,
    `thumbnails:user:*`,
    `thumbnail:*`,
    CacheKeys.userThumbnails('*'),
  ]),
  (req, res) => generateVariantsHandler(req as AuthRequest, res)
);

// Session-only single-segment routes MUST precede GET /:id
router.get('/trash', authenticateToken, (req, res) =>
  getDeletedThumbnails(req as unknown as AuthRequest, res)
);

router.post('/depth-matte', authenticateToken, userAiRateLimit, (req, res) =>
  extractDepthMatteForImage(req as unknown as AuthRequest, res)
);

router.post(
  '/:id/depth-matte',
  authenticateToken,
  userAiRateLimit,
  (req, res) =>
    getOrCreateDepthMatteForThumbnail(req as unknown as AuthRequest, res)
);

router.get('/:id/image', authenticateWithScope('thumbnails:read'), (req, res) =>
  getThumbnailImage(req as unknown as AuthRequest, res)
);

router.get(
  '/:id/export',
  authenticateWithScope('thumbnails:read'),
  (req, res) => exportThumbnail(req as unknown as AuthRequest, res)
);

router.get(
  '/:id/feed-mock',
  authenticateWithScope('thumbnails:read'),
  (req, res) => exportFeedMock(req as unknown as AuthRequest, res)
);

router.post(
  '/:id/surgical-edit',
  authenticateWithScope('thumbnails:generate'),
  creditGenerationRateLimit,
  userAiRateLimit,
  invalidateCacheMiddleware([
    `api:v1:u:*:/api/thumbnails*`,
    `thumbnails:user:*`,
    `thumbnail:*`,
    CacheKeys.userThumbnails('*'),
  ]),
  (req, res) => surgicalEditHandler(req as unknown as AuthRequest, res)
);

router.get('/:id', authenticateWithScope('thumbnails:read'), (req, res) =>
  getThumbnailById(req as unknown as AuthRequest, res)
);

// All remaining routes in this file are strictly session-only
router.use(authenticateToken);

// Thumbnail CRUD operations
// POST - invalidate thumbnails cache after creating new thumbnail
router.post(
  '/',
  invalidateCacheMiddleware([
    `api:v1:u:*:/api/thumbnails*`,
    `thumbnails:user:*`,
    CacheKeys.userThumbnails('*'),
  ]),
  (req, res) => createThumbnail(req as AuthRequest, res)
);

router.post(
  '/generate',
  creditGenerationRateLimit, // Strict per-user limit: 10/min (credit-deducting endpoint)
  userAiRateLimit, // Broader AI limit: 30/15min per user
  invalidateCacheMiddleware([
    `api:v1:u:*:/api/thumbnails*`,
    `thumbnails:user:*`,
    CacheKeys.userThumbnails('*'),
  ]),
  (req, res) => generateThumbnail(req as AuthRequest, res)
);

// Bulk move thumbnails between projects
router.post(
  '/bulk-move',
  invalidateCacheMiddleware([
    `api:v1:u:*:/api/thumbnails*`,
    `thumbnails:user:*`,
    `thumbnail:*`,
    CacheKeys.userThumbnails('*'),
  ]),
  (req, res) => bulkMoveThumbnails(req as AuthRequest, res)
);

// PUT - invalidate cache after updating thumbnail
router.put(
  '/:id',
  invalidateCacheMiddleware([
    `api:v1:u:*:/api/thumbnails*`,
    `thumbnails:user:*`,
    `thumbnail:*`,
    CacheKeys.userThumbnails('*'),
  ]),
  (req, res) => updateThumbnail(req as unknown as AuthRequest, res)
);

// DELETE - invalidate cache after deleting thumbnail
router.delete(
  '/:id',
  invalidateCacheMiddleware([
    `api:v1:u:*:/api/thumbnails*`,
    `thumbnails:user:*`,
    `thumbnail:*`,
    CacheKeys.userThumbnails('*'),
  ]),
  (req, res) => deleteThumbnail(req as unknown as AuthRequest, res)
);

// Download thumbnail route
router.get('/:id/download', (req, res) =>
  downloadThumbnail(req as unknown as AuthRequest, res)
);

router.post(
  '/:id/restore',
  invalidateCacheMiddleware([
    `api:v1:u:*:/api/thumbnails*`,
    `thumbnails:user:*`,
    `thumbnail:*`,
    CacheKeys.userThumbnails('*'),
  ]),
  (req, res) => restoreThumbnail(req as unknown as AuthRequest, res)
);
router.delete(
  '/:id/permanent',
  invalidateCacheMiddleware([
    `api:v1:u:*:/api/thumbnails*`,
    `thumbnails:user:*`,
    `thumbnail:*`,
    CacheKeys.userThumbnails('*'),
  ]),
  (req, res) => hardDeleteThumbnail(req as unknown as AuthRequest, res)
);

// Apply edits to thumbnail route - invalidate cache after edits
router.post(
  '/:id/edit',
  invalidateCacheMiddleware([
    `api:v1:u:*:/api/thumbnails*`,
    `thumbnails:user:*`,
    `thumbnail:*`,
    CacheKeys.userThumbnails('*'),
  ]),
  (req, res) => applyEdits(req as unknown as AuthRequest, res)
);

// Thumbnail sharing routes
router.post(
  '/:id/share',
  invalidateCacheMiddleware([`social:*`, CacheKeys.socialShares('*')]),
  (req, res) => generateShareLink(req as unknown as AuthRequest, res)
);
router.get('/share/:token', (req, res) =>
  accessSharedThumbnail(req as unknown as AuthRequest, res)
);
router.delete(
  '/:id/share',
  invalidateCacheMiddleware([`social:*`, CacheKeys.socialShares('*')]),
  (req, res) => revokeShareLink(req as unknown as AuthRequest, res)
);

// Set thumbnail as featured
router.post(
  '/:id/featured',
  invalidateCacheMiddleware([
    `api:v1:u:*:/api/thumbnails*`,
    `thumbnails:user:*`,
    `thumbnail:*`,
  ]),
  (req, res) => setAsFeatured(req as unknown as AuthRequest, res)
);

// Recategorize thumbnail platform
router.patch(
  '/:id/recategorize',
  invalidateCacheMiddleware([
    `api:v1:u:*:/api/thumbnails*`,
    `thumbnails:user:*`,
    `thumbnail:*`,
  ]),
  (req, res) => recategorizeThumbnail(req as unknown as AuthRequest, res)
);

// AI Enhancement routes with caching for static data
router.post(
  '/:id/style-transfer',
  invalidateCacheMiddleware([
    `api:v1:u:*:/api/thumbnails*`,
    `thumbnails:user:*`,
    `thumbnail:*`,
  ]),
  (req, res) => applyStyleTransfer(req as unknown as AuthRequest, res)
);
router.post(
  '/:id/image-enhancement',
  invalidateCacheMiddleware([
    `api:v1:u:*:/api/thumbnails*`,
    `thumbnails:user:*`,
    `thumbnail:*`,
  ]),
  (req, res) => applyImageEnhancement(req as unknown as AuthRequest, res)
);
router.get('/ai/styles', cacheMiddleware({ ttl: 3600 }), (req, res) =>
  getAvailableStyles(req as AuthRequest, res)
);
router.get('/ai/enhancements', cacheMiddleware({ ttl: 3600 }), (req, res) =>
  getAvailableEnhancements(req as AuthRequest, res)
);

// =============================================================================
// AI TOOL ROUTES - Multi-provider with tool-specific models
// =============================================================================
// Provider routing:
// - Replicate: segment (SAM 2), remove-bg (RMBG 2.0), upscale (Real-ESRGAN)
// - OpenRouter: generate, inpaint (Gemini 3 Pro), face-swap (Seedream 4.5), enhance
// - Fallback: remove-bg and upscale fall back to OpenRouter if Replicate unavailable
// =============================================================================

// Get AI tool model configurations (which model is used for each tool)
router.get('/ai/models', cacheMiddleware({ ttl: 3600 }), (req, res) =>
  getAIToolModels(req as AuthRequest, res)
);

// Generate - Text-to-image generation (invalidates thumbnail cache)
// Body: { prompt: string, style?: string, tier?: string, model?: string, aspectRatio?: string }
router.post(
  '/ai/generate',
  creditGenerationRateLimit,
  userAiRateLimit,
  invalidateCacheMiddleware([
    `api:v1:u:*:/api/thumbnails*`,
    `thumbnails:user:*`,
    `thumbnail:*`,
  ]),
  (req, res) => aiGenerate(req as AuthRequest, res)
);

// Inpaint - Edit specific areas of an image (invalidates thumbnail cache)
// Body: { image: base64, mask?: base64, prompt: string }
router.post(
  '/ai/inpaint',
  creditGenerationRateLimit,
  userAiRateLimit,
  invalidateCacheMiddleware([
    `api:v1:u:*:/api/thumbnails*`,
    `thumbnails:user:*`,
    `thumbnail:*`,
  ]),
  (req, res) => aiInpaint(req as AuthRequest, res)
);

// Face Swap - Replace face in target with face from source (invalidates thumbnail cache)
// Body: { sourceImage: base64, targetImage: base64, prompt?: string }
router.post(
  '/ai/face-swap',
  creditGenerationRateLimit,
  userAiRateLimit,
  invalidateCacheMiddleware([
    `api:v1:u:*:/api/thumbnails*`,
    `thumbnails:user:*`,
    `thumbnail:*`,
  ]),
  (req, res) => aiFaceSwap(req as AuthRequest, res)
);

// Upscale - Increase image resolution (invalidates thumbnail cache)
// Body: { image: base64, scale?: '2x' | '4x' }
router.post(
  '/ai/upscale',
  creditGenerationRateLimit,
  userAiRateLimit,
  invalidateCacheMiddleware([
    `api:v1:u:*:/api/thumbnails*`,
    `thumbnails:user:*`,
    `thumbnail:*`,
  ]),
  (req, res) => aiUpscale(req as AuthRequest, res)
);

// Remove Background - Extract subject from background (invalidates thumbnail cache)
// Body: { image: base64, backgroundColor?: string }
router.post(
  '/ai/remove-background',
  creditGenerationRateLimit,
  userAiRateLimit,
  invalidateCacheMiddleware([
    `api:v1:u:*:/api/thumbnails*`,
    `thumbnails:user:*`,
    `thumbnail:*`,
  ]),
  (req, res) => aiRemoveBackground(req as AuthRequest, res)
);

// Enhance - Improve image quality (invalidates thumbnail cache)
// Body: { image: base64, enhancementType?: 'auto' | 'color' | 'sharpen' | 'denoise' | 'hdr' }
router.post(
  '/ai/enhance',
  creditGenerationRateLimit,
  userAiRateLimit,
  invalidateCacheMiddleware([
    `api:v1:u:*:/api/thumbnails*`,
    `thumbnails:user:*`,
    `thumbnail:*`,
  ]),
  (req, res) => aiEnhance(req as AuthRequest, res)
);

// Generate Text - AI-powered title/text suggestions (no cache invalidation needed)
// Body: { prompt: string, context?: string, tone?: string, count?: number, maxLength?: number }
router.post(
  '/ai/generate-text',
  creditGenerationRateLimit,
  userAiRateLimit,
  (req, res) => aiGenerateText(req as AuthRequest, res)
);

// Segment - SAM 2 object segmentation via Replicate (invalidates thumbnail cache)
// Body: { image: base64, points?: Array<{x, y, label}>, box?: [x1, y1, x2, y2] }
router.post(
  '/ai/segment',
  creditGenerationRateLimit,
  userAiRateLimit,
  invalidateCacheMiddleware([
    `api:v1:u:*:/api/thumbnails*`,
    `thumbnails:user:*`,
    `thumbnail:*`,
  ]),
  (req, res) => aiSegment(req as AuthRequest, res)
);

// Decompose - 3-Tier Smart Decompose (quick, multi-object, legacy)
// Body: { image: base64|url, mode?: 'quick' | 'multi-object' | 'legacy', maxLayers?: number, includeText?: boolean }
router.post(
  '/ai/decompose',
  creditGenerationRateLimit,
  userAiRateLimit,
  invalidateCacheMiddleware([
    `api:v1:u:*:/api/thumbnails*`,
    `thumbnails:user:*`,
    `thumbnail:*`,
  ]),
  (req, res) => aiDecompose(req as AuthRequest, res)
);

// Magic Grab - Tier 2 targeted / recursive sub-grab
// Body: { image: base64|url, clicks?: Array<{x,y,label:0|1}>, box?: {x,y,width,height}, prompt?: string, eraseFromSource?: boolean }
router.post(
  '/ai/magic-grab',
  creditGenerationRateLimit,
  userAiRateLimit,
  invalidateCacheMiddleware([
    `api:v1:u:*:/api/thumbnails*`,
    `thumbnails:user:*`,
    `thumbnail:*`,
  ]),
  (req, res) => aiMagicGrab(req as AuthRequest, res)
);

// Grab Text - Tier 3 OCR -> editable Canvas 2D TextLayer + optional text erasure
// Body: { image: base64|url, eraseFromSource?: boolean, maxBlocks?: number }
router.post(
  '/ai/grab-text',
  creditGenerationRateLimit,
  userAiRateLimit,
  invalidateCacheMiddleware([
    `api:v1:u:*:/api/thumbnails*`,
    `thumbnails:user:*`,
    `thumbnail:*`,
  ]),
  (req, res) => aiGrabText(req as AuthRequest, res)
);

// Expand - Outpaint/extend canvas in any direction (invalidates thumbnail cache)
// Body: { image: base64, prompt?: string, direction?: 'left'|'right'|'top'|'bottom'|'all', expandPixels?: number }
router.post(
  '/ai/expand',
  creditGenerationRateLimit,
  userAiRateLimit,
  invalidateCacheMiddleware([
    `api:v1:u:*:/api/thumbnails*`,
    `thumbnails:user:*`,
    `thumbnail:*`,
  ]),
  (req, res) => aiExpand(req as AuthRequest, res)
);

// =============================================================================
// JOB STATUS POLLING — enables async AI operations without blocking HTTP
// Frontend submits job via POST, then polls GET /ai/job/:jobId for result.
// =============================================================================
router.get('/ai/job/:jobId', async (req, res) => {
  try {
    const userId = (req as unknown as AuthRequest).user?.id;
    if (!userId) {
      return res.status(401).json({ error: 'Unauthorized' });
    }

    const { jobId } = req.params;
    const queue = getReplicateQueue();

    if (!queue.isReady()) {
      return res.status(503).json({ error: 'Queue service not available' });
    }

    const status = await queue.getJobStatus(jobId, userId);
    if (!status) {
      return res.status(404).json({ error: 'Job not found' });
    }

    return res.json(status);
  } catch (error) {
    return res.status(500).json({ error: 'Failed to get job status' });
  }
});

export default router;
