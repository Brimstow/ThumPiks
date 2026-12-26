import { Request, Response, NextFunction } from 'express';
import { CacheService, CacheKeys, CacheTTL } from '../services/cache.service';
import { logger } from '../utils/logger';
import { AuthRequest } from '../types/auth';

interface CacheOptions {
  ttl?: number;
  keyGenerator?: (req: Request) => string | null;
  skipCache?: (req: Request) => boolean;
}

/**
 * Canonicalize query parameters deterministically so `?b=2&a=1` and `?a=1&b=2`
 * share a single cache entry.
 */
export function canonicalizeQuery(query: Record<string, unknown>): string {
  const params = new URLSearchParams();
  for (const key of Object.keys(query).sort()) {
    const val = query[key];
    if (Array.isArray(val)) {
      for (const item of val) {
        params.append(key, String(item));
      }
    } else if (val !== undefined) {
      params.append(
        key,
        typeof val === 'object' && val !== null
          ? JSON.stringify(val)
          : String(val)
      );
    }
  }
  const qs = params.toString();
  return qs ? `?${qs}` : '';
}

function hasRequestCredentials(req: Request): boolean {
  const cookies = (req as Request & { cookies?: Record<string, unknown> })
    .cookies;
  if (typeof cookies?.token === 'string' && cookies.token.length > 0) {
    return true;
  }
  return (
    typeof req.headers.authorization === 'string' &&
    req.headers.authorization.length > 0
  );
}

/**
 * Collision-free, tenant-scoped cache key builder using `req.baseUrl + req.path`
 * (preventing cross-router collisions on mounted `/` routes) and sorted query params.
 * Fails closed (`null`) if credentials are present without a verified `req.user.id`.
 */
export function buildApiCacheKey(req: Request): string | null {
  const userId = (req as AuthRequest).user?.id;
  if (hasRequestCredentials(req) && !userId) {
    return null;
  }

  const normalizedPath = `${req.baseUrl}${req.path}`.replace(/\/+$/, '') || '/';
  const scope = userId ? `u:${userId}` : 'public';
  const query = canonicalizeQuery((req.query ?? {}) as Record<string, unknown>);
  return `api:v1:${scope}:${normalizedPath}:${query}`;
}

function isCacheableResponse(res: Response): boolean {
  if (res.statusCode !== 200) {
    return false;
  }
  if (res.getHeader('Set-Cookie')) {
    return false;
  }
  const cacheControl = res.getHeader('Cache-Control');
  if (
    typeof cacheControl === 'string' &&
    cacheControl.toLowerCase().includes('no-store')
  ) {
    return false;
  }
  return true;
}

function scopePatternToUser(pattern: string, userId: string): string {
  if (pattern.includes('{userId}')) {
    return pattern.replace(/\{userId\}/g, userId);
  }
  if (pattern.includes(':userId')) {
    return pattern.replace(/:userId\b/g, userId);
  }
  if (pattern.startsWith('api:v1:u:*:')) {
    return pattern.replace('api:v1:u:*:', `api:v1:u:${userId}:`);
  }
  if (pattern.startsWith('api:*:')) {
    return pattern.replace('api:*:', `api:v1:u:${userId}:`);
  }
  if (pattern.startsWith('user:*:')) {
    return pattern.replace('user:*:', `user:${userId}:`);
  }
  if (pattern.startsWith('thumbnails:user:*:')) {
    return pattern.replace('thumbnails:user:*:', `thumbnails:user:${userId}:`);
  }
  if (pattern.startsWith('thumbnails:user:*')) {
    return pattern.replace('thumbnails:user:*', `thumbnails:user:${userId}:*`);
  }
  return pattern;
}

/**
 * Cache middleware for API responses
 */
export const cacheMiddleware = (options: CacheOptions = {}) => {
  const {
    ttl = CacheTTL.MEDIUM,
    keyGenerator = buildApiCacheKey,
    skipCache = () => false,
  } = options;

  return async (req: Request, res: Response, next: NextFunction) => {
    const cache = CacheService.getInstance();
    if (!cache.isEnabled() || req.method !== 'GET' || skipCache(req)) {
      return next();
    }

    const cacheKey = keyGenerator(req);
    if (!cacheKey) {
      return next();
    }

    try {
      // Try to get cached response
      const cachedResponse = await cache.get<unknown>(cacheKey);
      if (cachedResponse) {
        logger.debug('cache-middleware', {
          category: 'cache',
          operation: 'hit',
          key: cacheKey,
        });
        if ((req as AuthRequest).user?.id) {
          res.set('Cache-Control', 'private, max-age=0, must-revalidate');
        }
        return res.json(cachedResponse);
      }

      logger.debug('cache-middleware', {
        category: 'cache',
        operation: 'miss',
        key: cacheKey,
      });

      // Intercept response to cache only safe 200 responses
      const originalJson = res.json;
      res.json = function (data: unknown) {
        if (isCacheableResponse(res)) {
          cache
            .set(cacheKey, data, ttl)
            .catch(err =>
              logger.error(
                'Cache set error',
                err instanceof Error ? err : undefined
              )
            );
        }
        return originalJson.call(this, data);
      };

      next();
    } catch (error) {
      logger.warn('cache-middleware-error', {
        category: 'cache',
        operation: 'middleware-error',
        error: error instanceof Error ? error.message : String(error),
      });
      next();
    }
  };
};

/**
 * Cache invalidation middleware.
 * Scopes user wildcard patterns to the authenticated `req.user.id` so mutations
 * never scan or evict another tenant's cache keys.
 */
export const invalidateCacheMiddleware = (
  patterns: string[] | ((req: Request) => string[])
) => {
  return async (req: Request, res: Response, next: NextFunction) => {
    const cache = CacheService.getInstance();
    if (!cache.isEnabled()) {
      return next();
    }

    const originalJson = res.json.bind(res);

    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    res.json = function (data: unknown): any {
      if (res.statusCode >= 200 && res.statusCode < 300) {
        const userId = (req as AuthRequest).user?.id;
        const rawPatterns =
          typeof patterns === 'function' ? patterns(req) : patterns;
        const scopedPatterns = userId
          ? rawPatterns.map(pattern => scopePatternToUser(pattern, userId))
          : rawPatterns;

        Promise.all(scopedPatterns.map(pattern => cache.delPattern(pattern)))
          .then(() => {
            logger.debug('cache-invalidation', {
              category: 'cache',
              operation: 'invalidate',
              patterns: scopedPatterns.length,
              method: req.method,
              path: req.path,
            });
          })
          .catch((err: unknown) => {
            logger.warn('cache-invalidation-failed', {
              category: 'cache',
              operation: 'invalidate-error',
              patterns: scopedPatterns,
              error: err instanceof Error ? err.message : String(err),
            });
          });
      }
      return originalJson(data);
    };

    next();
  };
};

/**
 * User-specific cache invalidation
 */
export const invalidateUserCache = (req: Request) => {
  const userId = (req as AuthRequest).user?.id;
  if (userId) {
    const cache = CacheService.getInstance();
    const patterns = [
      `api:v1:u:${userId}:*`,
      `user:${userId}*`,
      `analytics:${userId}*`,
    ];
    patterns.forEach(pattern => {
      cache
        .delPattern(pattern)
        .catch(err =>
          logger.error(
            'Cache delete error',
            err instanceof Error ? err : undefined
          )
        );
    });
  }
};

/**
 * Specific cache middleware configurations
 */
export const CacheMiddlewares = {
  // Cache user projects for 5 minutes
  userProjects: cacheMiddleware({
    ttl: CacheTTL.MEDIUM,
    keyGenerator: req => {
      const userId = (req as AuthRequest).user?.id ?? '';
      return CacheKeys.userProjects(userId);
    },
  }),

  // Cache thumbnails for 5 minutes with pagination
  userThumbnails: cacheMiddleware({
    ttl: CacheTTL.MEDIUM,
    keyGenerator: req => {
      const userId = (req as AuthRequest).user?.id ?? '';
      const page = req.query.page || '1';
      return CacheKeys.userThumbnails(userId, parseInt(page as string));
    },
  }),

  // Cache analytics for 30 minutes
  analytics: cacheMiddleware({
    ttl: CacheTTL.LONG,
    keyGenerator: req => {
      const userId = (req as AuthRequest).user?.id ?? '';
      const period = req.query.period || 'week';
      return CacheKeys.analytics(userId, period as string);
    },
  }),

  // Cache social shares for 10 minutes
  socialShares: cacheMiddleware({
    ttl: CacheTTL.MEDIUM * 2,
    keyGenerator: req => {
      const thumbnailId = req.params.id as string;
      if (!thumbnailId) {
        throw new Error('Thumbnail ID is required for cache key');
      }
      return CacheKeys.socialShares(thumbnailId);
    },
  }),
};
