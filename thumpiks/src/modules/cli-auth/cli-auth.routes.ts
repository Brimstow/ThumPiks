import {
  Router,
  type Request,
  type Response,
  type NextFunction,
} from 'express';
import { RateLimiterMemory, RateLimiterRedis } from 'rate-limiter-flexible';
import { authenticateToken } from '../../middleware/auth.middleware';
import {
  getRateLimitRedis,
  getTrustedClientIp,
} from '../../middleware/security.middleware';
import type { AuthRequest } from '../../types/auth';
import {
  approveDeviceCodeHandler,
  denyDeviceCodeHandler,
  pollDeviceTokenHandler,
  startDeviceAuthHandler,
  verifyDeviceCodeHandler,
} from './cli-auth.controller';

function buildRateLimitMiddleware(options: {
  keyPrefix: string;
  points: number;
  duration: number;
  keyByUser?: boolean;
  failClosedOnError?: boolean;
  onRateLimited?: (res: Response, retryAfterSec: number) => void;
}) {
  const memory = new RateLimiterMemory({
    points: options.points,
    duration: options.duration,
    keyPrefix: options.keyPrefix,
  });
  const redis = getRateLimitRedis();
  const limiter = redis
    ? new RateLimiterRedis({
        storeClient: redis,
        points: options.points,
        duration: options.duration,
        keyPrefix: options.keyPrefix,
        insuranceLimiter: memory,
      })
    : memory;

  return async (req: Request, res: Response, next: NextFunction) => {
    const authReq = req as AuthRequest;
    const key =
      options.keyByUser && authReq.user?.id
        ? `u:${authReq.user.id}`
        : `ip:${getTrustedClientIp(req)}`;
    try {
      await limiter.consume(key);
      next();
    } catch (rej: unknown) {
      if (rej instanceof Error) {
        if (options.failClosedOnError) {
          res.status(503).json({
            error: 'Service temporarily unavailable. Please try again shortly.',
          });
          return;
        }
        next();
        return;
      }
      const rl = rej as { msBeforeNext?: number };
      const retryAfter = Math.max(
        1,
        Math.ceil((rl.msBeforeNext ?? 1000) / 1000)
      );
      if (options.onRateLimited) {
        options.onRateLimited(res, retryAfter);
        return;
      }
      res.set('Retry-After', String(retryAfter));
      res.status(429).json({
        error: 'Too many requests. Please wait before trying again.',
      });
    }
  };
}

const authorizeLimit = buildRateLimitMiddleware({
  keyPrefix: 'rl:cli:authorize:',
  points: 15,
  duration: 900,
});

// Sized for up to 5 concurrent RFC 8628 device logins behind a shared NAT IP
// (5 * 120 polls / 10m), returning RFC-compliant `slow_down` instead of 429.
const tokenPollLimit = buildRateLimitMiddleware({
  keyPrefix: 'rl:cli:token:',
  points: 600,
  duration: 600,
  onRateLimited: (res, retryAfter) => {
    res.set('Retry-After', String(retryAfter));
    res.status(400).json({
      error: 'slow_down',
      error_description: 'Too many polling requests. Please slow down.',
      interval: Math.max(10, retryAfter),
    });
  },
});

const userCodeActionLimit = buildRateLimitMiddleware({
  keyPrefix: 'rl:cli:usercode:',
  points: 10,
  duration: 600,
  keyByUser: true,
  failClosedOnError: true,
});

const router = Router();

// Public RFC 8628 device flow endpoints
router.post('/authorize', authorizeLimit, startDeviceAuthHandler);
router.post('/token', tokenPollLimit, pollDeviceTokenHandler);

// Browser confirmation endpoints: STRICTLY session-only (rejects API keys)
router.get('/verify', authenticateToken, userCodeActionLimit, (req, res) =>
  verifyDeviceCodeHandler(req as AuthRequest, res)
);
router.post('/approve', authenticateToken, userCodeActionLimit, (req, res) =>
  approveDeviceCodeHandler(req as AuthRequest, res)
);
router.post('/deny', authenticateToken, userCodeActionLimit, (req, res) =>
  denyDeviceCodeHandler(req as AuthRequest, res)
);

export default router;
