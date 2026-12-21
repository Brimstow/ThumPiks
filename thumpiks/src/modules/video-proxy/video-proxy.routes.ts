import { Router, Request, Response, NextFunction } from 'express';
import { videoProxyController } from './video-proxy.controller';
import { authenticateToken } from '../../middleware/auth.middleware';
import { userApiRateLimit } from '../../middleware/security.middleware';

const router = Router();

/**
 * Video Proxy Routes
 *
 * Base path: /api/video
 *
 * All URL-processing endpoints require authentication and per-user rate
 * limiting to prevent unauthenticated SSRF, compute DoS, and open-proxy abuse.
 */

/**
 * Middleware: Set CORS headers for video streaming endpoints.
 * Required so <video crossOrigin="anonymous"> can be drawn to a canvas
 * without tainting it. The global cors() middleware may set credentials
 * mode headers; this ensures the correct headers for anonymous access.
 */
function videoCors(req: Request, res: Response, next: NextFunction): void {
  const origin = req.headers.origin;
  res.setHeader('Access-Control-Allow-Origin', origin || '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Range');
  res.setHeader(
    'Access-Control-Expose-Headers',
    'Content-Length, Content-Range, Accept-Ranges'
  );
  // Override Helmet's same-origin CORP so cross-origin <video> can load
  res.setHeader('Cross-Origin-Resource-Policy', 'cross-origin');
  if (req.method === 'OPTIONS') {
    res.status(204).end();
    return;
  }
  next();
}

// Allow CORS preflight requests before authentication
router.options('/stream', videoCors);
router.options('/proxy/youtube', videoCors);
router.options('/proxy/tiktok', videoCors);
router.options('/proxy/instagram', videoCors);

// Require authentication and rate limiting on all video proxy endpoints
router.use(authenticateToken);
router.use(userApiRateLimit);

// Platform detection and info
router.get('/platforms', (req, res) =>
  videoProxyController.listPlatforms(req, res)
);
router.get('/detect', (req, res) =>
  videoProxyController.detectPlatform(req, res)
);
router.get('/info', (req, res) => videoProxyController.getVideoInfo(req, res));

// Frame Picker: selectable frames from allowlisted video URLs
router.get('/frames/stream', (req, res) =>
  videoProxyController.getVideoFramesStream(req, res)
);
// Frame cycle metadata (how many cycles cached, rate limit info)
router.get('/frames/cycles', (req, res) =>
  videoProxyController.getFrameCyclesMeta(req, res)
);
// Non-streaming fallback
router.get('/frames', (req, res) =>
  videoProxyController.getVideoFrames(req, res)
);

// YouTube storyboard frames (fallback for quick preview)
router.get('/storyboard', (req, res) =>
  videoProxyController.getStoryboardFrames(req, res)
);

// Generic video streaming (with explicit CORS for canvas access)
router.get('/stream', videoCors, (req, res) =>
  videoProxyController.streamVideo(req, res)
);

// Platform-specific proxy endpoints (with explicit CORS for canvas access)
router.get('/proxy/youtube', videoCors, (req, res) =>
  videoProxyController.proxyYouTube(req, res)
);
router.get('/proxy/tiktok', videoCors, (req, res) =>
  videoProxyController.proxyTikTok(req, res)
);
router.get('/proxy/instagram', videoCors, (req, res) =>
  videoProxyController.proxyInstagram(req, res)
);

export default router;
