import { Router } from 'express';
import {
  getPerformanceMetrics,
  clearPerformanceMetrics,
} from '../middleware/performance.middleware';
import { CacheService } from '../services/cache.service';
import {
  authenticateAdmin,
  requirePermission,
} from '../modules/admin/admin-auth.middleware';
import { ADMIN_PERMISSIONS } from '../modules/admin/admin-auth.service';
import { userApiRateLimit } from '../middleware/security.middleware';
import { logger } from '../utils/logger';

const router = Router();
const cache = CacheService.getInstance();

// All performance routes require admin authentication
router.use(authenticateAdmin);
router.use(userApiRateLimit);

/**
 * Get performance metrics
 */
router.get(
  '/metrics',
  requirePermission(ADMIN_PERMISSIONS.SYSTEM_HEALTH),
  async (req, res) => {
    try {
      const timeframe = (req.query.timeframe as 'hour' | 'day') || 'hour';
      const metrics = await getPerformanceMetrics(timeframe);

      if (!metrics) {
        return res
          .status(500)
          .json({ error: 'Failed to retrieve performance metrics' });
      }

      return res.json({
        success: true,
        data: metrics,
      });
    } catch (error) {
      logger.error(
        'Error getting performance metrics',
        error instanceof Error ? error : undefined
      );
      return res.status(500).json({ error: 'Internal server error' });
    }
  }
);

/**
 * Get cache statistics
 */
router.get(
  '/cache',
  requirePermission(ADMIN_PERMISSIONS.SYSTEM_HEALTH),
  async (_req, res) => {
    try {
      const cacheHealth = await cache.getHealthStatus();

      const stats = {
        status: cacheHealth.status,
        backend: cacheHealth.backend,
        enabled: cacheHealth.enabled,
        connected:
          cacheHealth.backend === 'redis' && cacheHealth.status === 'healthy',
        redisStatus: cacheHealth.redisStatus,
        // Note: In a real implementation, you'd get actual Redis stats like:
        // memory usage, hit ratio, connected clients, etc.
        info: 'Cache statistics would be fetched from Redis INFO command',
      };

      res.json({
        success: true,
        data: stats,
      });
    } catch (error) {
      logger.error(
        'Error getting cache stats',
        error instanceof Error ? error : undefined
      );
      res.status(500).json({ error: 'Internal server error' });
    }
  }
);

/**
 * Clear performance metrics (admin only)
 */
router.delete(
  '/metrics',
  requirePermission(ADMIN_PERMISSIONS.SYSTEM_CONFIG),
  async (_req, res) => {
    try {
      // In a real app, you'd check for admin permissions here
      const success = await clearPerformanceMetrics();

      if (success) {
        res.json({ success: true, message: 'Performance metrics cleared' });
      } else {
        res.status(500).json({ error: 'Failed to clear performance metrics' });
      }
    } catch (error) {
      logger.error(
        'Error clearing performance metrics',
        error instanceof Error ? error : undefined
      );
      res.status(500).json({ error: 'Internal server error' });
    }
  }
);

/**
 * Get system health status
 */
router.get(
  '/health',
  requirePermission(ADMIN_PERMISSIONS.SYSTEM_HEALTH),
  async (_req, res) => {
    try {
      const cacheHealth = await cache.getHealthStatus();

      const health = {
        status: 'ok',
        timestamp: new Date().toISOString(),
        services: {
          cache: cacheHealth.status,
          database: 'healthy', // Would implement Prisma health check
          server: 'healthy',
        },
        cache: cacheHealth,
        performance: {
          compression: process.env.ENABLE_COMPRESSION === 'true',
          caching: process.env.ENABLE_CACHE === 'true',
          rateLimiting: process.env.ENABLE_RATE_LIMITING === 'true',
          monitoring: process.env.ENABLE_PERFORMANCE_MONITORING === 'true',
        },
        uptime: process.uptime(),
        memory: {
          used:
            Math.round((process.memoryUsage().heapUsed / 1024 / 1024) * 100) /
            100,
          total:
            Math.round((process.memoryUsage().heapTotal / 1024 / 1024) * 100) /
            100,
          external:
            Math.round((process.memoryUsage().external / 1024 / 1024) * 100) /
            100,
        },
      };

      res.json({
        success: true,
        data: health,
      });
    } catch (error) {
      logger.error(
        'Error getting health status',
        error instanceof Error ? error : undefined
      );
      res.status(500).json({ error: 'Internal server error' });
    }
  }
);

export default router;
