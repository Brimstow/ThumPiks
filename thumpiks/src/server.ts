import express from 'express';
import cors from 'cors';
import dotenv from 'dotenv';
import path from 'path';
import zlib from 'zlib';
import compression from 'compression';
import cookieParser from 'cookie-parser';
import passport from 'passport';
import {
  isProductionLike,
  isDevelopmentEnv,
  validateDatabaseUrl,
} from './utils/env';

// Load environment variables FIRST
dotenv.config();

// Import security middleware
import {
  securityHeaders,
  createLayeredApiRateLimit,
  resolveLayeredApiRateLimitConfig,
  sanitizeInput,
  httpsRedirect,
  securityLogger,
  requestSizeLimit,
  apiVersioning,
  closeRateLimitRedis,
} from './middleware/security.middleware';
import { requestIdMiddleware } from './middleware/request-id.middleware';
import {
  detectMisspelledSecurityEnvVars,
  parseCorsOrigins,
  resolveRateLimitConfig,
  resolveSecurityFeatureFlags,
} from './config/security.config';

// Import services AFTER environment variables are loaded
import { getService } from './utils/service-factory';
import { OAuthService } from './modules/auth/oauth.service';
import { AuthRequest } from './types/auth';
import {
  performanceMiddleware,
  responseTimeMiddleware,
} from './middleware/performance.middleware';
import { logger, flushLogger } from './utils/logger';
import { getGatedBuildSha } from './utils/canary-token.util';
import { getRequestId } from './utils/request-context';
import { eventRegistry } from './events';
import { getReplicateQueue } from './modules/thumbnail/replicate-queue.service';
import { getAIPriorityQueue } from './modules/thumbnail/ai-priority-queue.service';
import { backfillThumbnailDisplayImageUrls } from './modules/thumbnail/thumbnail-backfill.service';
import { disconnectPrisma, healthCheckPrisma } from './utils/prisma-factory';

let backfillAbortController: AbortController | null = null;

// Import routes
import { createAuthRoutes } from './modules/auth/auth.routes';
import profileRoutes from './modules/auth/profile.routes';
import thumbnailRoutes from './modules/thumbnail/thumbnail.routes';
import thumbnailPublicRoutes from './modules/thumbnail/thumbnail.public.routes';
import { cleanupExpiredOriginalsHandler } from './modules/thumbnail/thumbnail.controller';
import { authenticateAdmin } from './modules/admin/admin-auth.middleware';
import projectRoutes from './modules/project/project.routes';
import analyticsRoutes from './modules/analytics/analytics.routes';
import {
  defaultTelemetryIngestGuards,
  telemetryRoutesWithPreParser,
} from './modules/telemetry/telemetry.routes';
import {
  startTelemetryRetentionScheduler,
  stopTelemetryRetentionScheduler,
} from './modules/telemetry/telemetry.service';
import templateRoutes from './modules/templates/template.routes';
import collaborationRoutes from './modules/collaboration/collaboration.routes';
import performanceRoutes from './routes/performance.routes';
import videoProxyRoutes from './modules/video-proxy/video-proxy.routes';
import subscriptionRoutes from './modules/subscription/subscription.routes';
import creditRoutes from './modules/credit/credit.routes';
import billingRoutes from './modules/billing/billing.routes';
import polarWebhookRoutes from './modules/billing/polar-webhook.routes';
import userSettingsRoutes from './modules/user/user-settings.routes';
import accountRoutes from './modules/account/account.routes';
import { apiKeysRoutes } from './modules/api-keys';
import { cliAuthRoutes } from './modules/cli-auth';
import visionRoutes from './modules/vision/vision.routes';
import visualSearchRoutes from './modules/visual-search/visual-search.routes';
import abTestingRoutes from './modules/ab-testing/ab-testing.routes';
import userAssetRoutes from './modules/user-asset/user-asset.routes';
import {
  faceAvatarRoutes,
  getExpressionPackQueue,
  getPostGenPolishQueue,
} from './modules/face-avatar';
import urlHistoryRoutes from './modules/user-url-history/user-url-history.routes';
import editorCommandRoutes from './modules/editor-command/editor-command.routes';
import editorChatRoutes from './modules/editor-chat/editor-chat.routes';
import compositionLayoutRoutes from './modules/composition-layout/composition-layout.routes';
import youtubeTrendingRoutes from './modules/youtube-trending/youtube-trending.routes';
import brandKitRoutes from './modules/brand-kit/brand-kit.routes';
import feedbackRoutes from './modules/feedback/feedback.routes';
import feedbackAdminRoutes from './modules/feedback/feedback.admin.routes';
import globalChatRoutes from './modules/global-chat/global-chat.routes';
import contactRoutes from './modules/contact/contact.routes';
import reviewRoutes from './modules/review/review.routes';
import reviewAdminRoutes from './modules/review/review.admin.routes';

// Import admin routes
import adminAuthRoutes from './modules/admin/admin-auth.routes';
import userManagementRoutes from './modules/admin/user-management.routes';
import analyticsAdminRoutes from './modules/admin/analytics.routes';
import systemMonitoringRoutes from './modules/admin/system-monitoring.routes';
import sitemapRoutes from './modules/admin/sitemap.routes';
import notificationConfigRoutes from './modules/notification-config/notification-config.routes';
import adminNotificationRoutes from './modules/admin-notification/admin-notification.routes';
import userNotificationRoutes from './modules/user-notification/user-notification.routes';
import userSSERoutes, {
  adminSSERouter,
} from './modules/notification-sse/notification-sse.routes';
import {
  startDigestScheduler,
  stopDigestScheduler,
} from './schedulers/digest.scheduler';

// Fail fast: ensure critical secrets are set in production/staging
if (isProductionLike()) {
  const requiredSecrets = ['JWT_SECRET', 'REFRESH_TOKEN_SECRET'];
  const missing = requiredSecrets.filter(key => !process.env[key]);
  if (missing.length > 0) {
    throw new Error(
      `Missing required secrets in production: ${missing.join(', ')}`
    );
  }
}

const app = express();
const PORT = Number(process.env.PORT) || 8550;
let shuttingDown = false;

const HTTP_DRAIN_TIMEOUT_MS = 10_000;
const SHUTDOWN_HARD_EXIT_TIMEOUT_MS = 25_000;
const QUEUE_SHUTDOWN_TIMEOUT_MS = 8_000;
const PRISMA_DISCONNECT_TIMEOUT_MS = 3_000;
const LOGGER_FLUSH_TIMEOUT_MS = 2_000;
const SHUTDOWN_RETRY_AFTER_SECONDS = '5';

export interface GracefulShutdownServer {
  close: (callback: (err?: Error) => void) => unknown;
  closeIdleConnections?: () => void;
  closeAllConnections?: () => void;
}

export interface GracefulShutdownDeps {
  server?: GracefulShutdownServer | null | undefined;
  shutdownSse: () => void;
  stopMonitoring: () => void;
  stopDigest: () => void;
  stopTelemetryRetention?: () => void;
  abortBackfill: () => void;
  shutdownReplicateQueue: () => Promise<void>;
  shutdownAiQueue: () => Promise<void>;
  shutdownExpressionPackQueue?: (() => Promise<void>) | undefined;
  shutdownPostGenPolishQueue?: (() => Promise<void>) | undefined;
  disconnectEmail: () => Promise<void>;
  closeRateLimitRedis: () => Promise<void>;
  cleanupCache: () => void;
  disconnectCache: () => Promise<void>;
  disconnectPrisma: () => Promise<void>;
  flushLogger: (timeoutMs?: number) => Promise<void>;
  exit: (code: number) => void;
}

async function runBoundedStep(
  label: string,
  fn: () => Promise<void>,
  timeoutMs: number
): Promise<void> {
  let timer: NodeJS.Timeout | undefined;
  try {
    await Promise.race([
      fn(),
      new Promise<void>(resolve => {
        timer = setTimeout(() => {
          logger.warn(`Shutdown step timed out: ${label}`, { timeoutMs });
          resolve();
        }, timeoutMs);
        timer.unref?.();
      }),
    ]);
  } catch (err) {
    logger.warn(`Shutdown step failed: ${label}`, {
      error: err instanceof Error ? err.message : String(err),
    });
  } finally {
    if (timer) {
      clearTimeout(timer);
    }
  }
}

/**
 * Deterministic graceful shutdown orchestrator.
 * Exported with dependency injection for unit testing without killing the Jest worker.
 */
export async function executeGracefulShutdown(
  signal: string,
  deps: GracefulShutdownDeps
): Promise<void> {
  const safetyTimer = setTimeout(() => {
    logger.error('Graceful shutdown exceeded hard timeout; forcing exit(1)');
    deps.exit(1);
  }, SHUTDOWN_HARD_EXIT_TIMEOUT_MS);
  safetyTimer.unref?.();

  try {
    logger.info(`Received ${signal}, shutting down gracefully`);

    // 1. Drain HTTP server when it has bound a listening socket
    if (deps.server) {
      const server = deps.server;
      const serverClosed = new Promise<void>(resolve => {
        server.close(() => {
          logger.info('HTTP server closed');
          resolve();
        });
      });

      // Actively end long-lived SSE streams so server.close() can complete
      try {
        deps.shutdownSse();
      } catch (err) {
        logger.warn('SSE shutdown error', {
          error: err instanceof Error ? err.message : String(err),
        });
      }

      // Close any keep-alive sockets that are now idle
      server.closeIdleConnections?.();

      // Wait for active HTTP requests with a bounded timeout fallback
      const drainTimer = setTimeout(() => {
        logger.warn(
          'HTTP drain timeout reached; forcing remaining sockets closed'
        );
        server.closeAllConnections?.();
      }, HTTP_DRAIN_TIMEOUT_MS);
      drainTimer.unref?.();

      await serverClosed;
      clearTimeout(drainTimer);
    } else {
      try {
        deps.shutdownSse();
      } catch (err) {
        logger.warn('SSE shutdown error', {
          error: err instanceof Error ? err.message : String(err),
        });
      }
    }

    // 2. Stop background work before tearing down dependencies
    try {
      deps.abortBackfill();
    } catch {
      // ignore
    }
    try {
      deps.stopDigest();
    } catch {
      // ignore
    }
    try {
      deps.stopTelemetryRetention?.();
    } catch {
      // ignore
    }
    try {
      deps.stopMonitoring();
    } catch {
      // ignore
    }

    // 3. Drain BullMQ queues in parallel BEFORE disconnecting Prisma
    await Promise.allSettled([
      runBoundedStep(
        'replicateQueue.shutdown',
        deps.shutdownReplicateQueue,
        QUEUE_SHUTDOWN_TIMEOUT_MS
      ),
      runBoundedStep(
        'aiQueue.shutdown',
        deps.shutdownAiQueue,
        QUEUE_SHUTDOWN_TIMEOUT_MS
      ),
      ...(deps.shutdownExpressionPackQueue
        ? [
            runBoundedStep(
              'expressionPackQueue.shutdown',
              deps.shutdownExpressionPackQueue,
              QUEUE_SHUTDOWN_TIMEOUT_MS
            ),
          ]
        : []),
      ...(deps.shutdownPostGenPolishQueue
        ? [
            runBoundedStep(
              'postGenPolishQueue.shutdown',
              deps.shutdownPostGenPolishQueue,
              QUEUE_SHUTDOWN_TIMEOUT_MS
            ),
          ]
        : []),
    ]);

    // 4. Clean up cache timers synchronously, then disconnect downstream deps in parallel
    try {
      deps.cleanupCache();
    } catch {
      // ignore
    }
    await Promise.allSettled([
      runBoundedStep('email.disconnect', deps.disconnectEmail, 4_000),
      runBoundedStep('rateLimitRedis.close', deps.closeRateLimitRedis, 4_000),
      runBoundedStep('cache.disconnect', deps.disconnectCache, 4_000),
      runBoundedStep(
        'prisma.disconnect',
        deps.disconnectPrisma,
        PRISMA_DISCONNECT_TIMEOUT_MS
      ),
    ]);

    // 5. Flush structured logs last
    await deps.flushLogger(LOGGER_FLUSH_TIMEOUT_MS);
  } finally {
    clearTimeout(safetyTimer);
  }

  deps.exit(0);
}

// Unconditionally suppress Express fingerprint header
app.disable('x-powered-by');

// Trust single proxy hop (Railway edge) for req.protocol / Secure cookies.
// Rate-limit IP resolution uses resolveTrustedClientIp() with X-Proxy-Secret.
if (isProductionLike()) {
  app.set('trust proxy', 1);
}

// Reject new HTTP/SSE requests arriving over existing keep-alives during drain
app.use((_req, res, next) => {
  if (shuttingDown) {
    res.setHeader('Connection', 'close');
    res.setHeader('Retry-After', SHUTDOWN_RETRY_AFTER_SECONDS);
    res.status(503).json({
      status: 'SHUTTING_DOWN',
      message: 'Server is shutting down',
    });
    return;
  }
  next();
});

// Single source of truth for security & performance feature flags
const featureFlags = resolveSecurityFeatureFlags();
const rateLimitConfig = resolveRateLimitConfig();
for (const warning of detectMisspelledSecurityEnvVars()) {
  logger.error(warning);
}

// Initialize cache service via Service Factory
const cache = getService('cache');

// Security middleware (first priority)
if (featureFlags.enableHttpsRedirect) {
  app.use(httpsRedirect);
}

if (featureFlags.enableHeaders) {
  app.use(securityHeaders);
  logger.info('Security headers enabled');
}

// Request ID tracking (must be before any logging middleware)
app.use(requestIdMiddleware);

// Request size limiting
app.use(requestSizeLimit);

// API versioning
app.use(apiVersioning);

// Performance monitoring middleware
if (featureFlags.enablePerformanceMonitoring) {
  app.use(performanceMiddleware());
  app.use(responseTimeMiddleware());
  logger.info('Performance monitoring enabled');
}

// Performance middleware (tuned compression avoiding oversized body stalls & SSE)
if (featureFlags.enableCompression) {
  const MAX_COMPRESS_BYTES = 2 * 1024 * 1024;
  app.use(
    compression({
      threshold: 1024,
      level: 4,
      brotli: {
        params: {
          [zlib.constants.BROTLI_PARAM_QUALITY]: 4,
          [zlib.constants.BROTLI_PARAM_MODE]: zlib.constants.BROTLI_MODE_TEXT,
          [zlib.constants.BROTLI_PARAM_LGWIN]: 19,
        },
      },
      filter: (req, res) => {
        if (req.headers['x-no-compression']) {
          return false;
        }
        const contentType = String(res.getHeader('Content-Type') ?? '');
        if (contentType.includes('text/event-stream')) {
          return false;
        }
        const contentLength = Number(res.getHeader('Content-Length'));
        if (
          Number.isFinite(contentLength) &&
          contentLength > MAX_COMPRESS_BYTES
        ) {
          return false;
        }
        return compression.filter(req, res);
      },
    })
  );
  logger.info('Compression enabled');
}

// Enhanced CORS configuration
// Development: Always include localhost for local testing
// Production: Only use CORS_ORIGIN env var (no localhost exposure)
const isDev = isDevelopmentEnv();
const devOrigins = ['http://localhost:8556', 'http://127.0.0.1:8556'];
const prodOrigins = parseCorsOrigins(process.env.CORS_ORIGIN);

const corsOptions = {
  origin: isDev ? [...devOrigins, ...prodOrigins] : prodOrigins,
  credentials: true, // Always enable credentials for HttpOnly cookies
  methods: ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'],
  allowedHeaders: [
    'Content-Type',
    'Authorization',
    'X-Requested-With',
    'X-Request-Id',
    'Idempotency-Key',
  ],
  exposedHeaders: [
    'X-API-Version',
    'X-Request-Id',
    'Idempotent-Replayed',
    'RateLimit-Limit',
    'RateLimit-Remaining',
    'RateLimit-Reset',
    'X-RateLimit-Limit',
    'X-RateLimit-Remaining',
  ],
  maxAge: 86400, // 24 hours
};

app.use(cors(corsOptions));
logger.info('CORS enabled', { origins: corsOptions.origin });

// Cookie parser for HttpOnly authentication cookies
app.use(cookieParser());
logger.info('Cookie parser enabled');

// Two-stage layered SPA-friendly rate limiting runs AFTER cors() + cookieParser() so
// OPTIONS preflights and 429s carry CORS headers. Stage 1 enforces the per-IP ceiling
// (and anonymous IP quota when no signature-valid token is present); Stage 2 bills
// verified active users (`u:${userId}`) inside authenticateToken / optionalAuth so
// revoked tokens cannot exhaust an active user's quota. Only signed webhooks, health
// checks, and the explicit allowlist of `/api/auth/*` routes with dedicated limiters
// are exempt here.
if (featureFlags.enableRateLimiting) {
  if (isProductionLike() && !process.env.API_PROXY_SECRET) {
    logger.error(
      'Rate limiting enabled in production/staging without API_PROXY_SECRET — proxied Netlify traffic will share egress IP buckets until API_PROXY_SECRET is set in both Netlify and Railway'
    );
  }

  const layeredApiLimitConfig = resolveLayeredApiRateLimitConfig();
  app.use('/api/', createLayeredApiRateLimit(layeredApiLimitConfig));

  logger.info('Enhanced layered rate limiting enabled', {
    ...layeredApiLimitConfig,
    authMaxAttempts: rateLimitConfig.authMaxAttempts,
    authWindowMs: rateLimitConfig.authWindowMs,
  });
}

// Initialize Passport for OAuth authentication
app.use(passport.initialize());
OAuthService.initializePassport();
logger.info('Passport OAuth initialized');

// /api/telemetry owns dedicated ingest & summary limiters (exempt from general layered API rate limiter).
// Enforce strict application/json Content-Type (415), 32 KiB limit (413), & rate limit on public telemetry
// BEFORE global 10 MB json/urlencoded parsers. Express 5 body-parser@2.2.2 skips already-finished bodies
// via onFinished.isFinished(req), while downstream securityLogger + sanitizeInput still execute normally.
app.post('/api/telemetry/client-events', ...defaultTelemetryIngestGuards);

// Enhanced JSON parsing with security limits
app.use(
  express.json({
    limit: process.env.MAX_FILE_SIZE || '10mb',
    strict: true,
    verify: ((req: { rawBody?: Buffer }, _res: unknown, buf: Buffer) => {
      // Store raw body for webhook verification if needed
      req.rawBody = buf;
    }) as unknown as (
      req: import('http').IncomingMessage,
      res: import('http').ServerResponse,
      buf: Buffer,
      encoding: string
    ) => void,
  })
);

app.use(
  express.urlencoded({
    extended: true,
    limit: process.env.MAX_FILE_SIZE || '10mb',
    parameterLimit: 20, // Prevent parameter pollution
  })
);

// Security logging & structural input guard MUST run AFTER body parsers
// so req.body is populated (Express 5 defaults req.body to undefined).
app.use(securityLogger);
if (featureFlags.enableSanitization) {
  app.use(sanitizeInput);
  logger.info('Input sanitization enabled');
}

// Serve static files for processed images only in non-production environments
if (!isProductionLike()) {
  app.use(
    '/processed-images',
    express.static(path.join(__dirname, '../processed-images'))
  );
}

// Routes
app.use('/api/auth/device', cliAuthRoutes);
app.use(
  '/api/auth',
  createAuthRoutes(
    featureFlags.enableRateLimiting ? rateLimitConfig : undefined
  )
);
app.use('/api/user', profileRoutes);
app.use('/api/user', userSettingsRoutes);
app.use('/api/thumbnails', thumbnailPublicRoutes);
app.post(
  '/api/thumbnails/cleanup-expired-originals',
  authenticateAdmin,
  cleanupExpiredOriginalsHandler
);
app.use('/api/thumbnails', thumbnailRoutes);
app.use('/api/projects', projectRoutes);
app.use('/api/analytics', analyticsRoutes);
app.use('/api/telemetry', telemetryRoutesWithPreParser);
app.use('/api/templates', templateRoutes);
app.use('/api/composition-layouts', compositionLayoutRoutes);
app.use('/api/collaboration', collaborationRoutes);
app.use('/api/performance', performanceRoutes);
app.use('/api/video', videoProxyRoutes);
app.use('/api/subscription', subscriptionRoutes);
app.use('/api/credits', creditRoutes);
app.use('/api/billing', billingRoutes);
app.use('/api/polar', polarWebhookRoutes);
app.use('/api/account/api-keys', apiKeysRoutes);
app.use('/api/account', accountRoutes);
app.use('/api/vision', visionRoutes);
app.use('/api/editor-command', editorCommandRoutes);
app.use('/api/editor-chat', editorChatRoutes);
app.use('/api/global-chat', globalChatRoutes);
app.use('/api/visual-search', visualSearchRoutes);
app.use('/api/ab-tests', abTestingRoutes);
app.use('/api/user-assets', userAssetRoutes);
app.use('/api/face-avatars', faceAvatarRoutes);
app.use('/api/url-history', urlHistoryRoutes);
app.use('/api/youtube-trending', youtubeTrendingRoutes);
app.use('/api/brand-kit', brandKitRoutes);
app.use('/api/feedback', feedbackRoutes);
app.use('/api/contact', contactRoutes);
app.use('/api/reviews', reviewRoutes);
app.use('/api/notifications', userNotificationRoutes);
app.use('/api/notifications', userSSERoutes);

// Admin routes
app.use('/api/admin/auth', adminAuthRoutes);
app.use('/api/admin/users', userManagementRoutes);
app.use('/api/admin/analytics', analyticsAdminRoutes);
app.use('/api/admin/system', systemMonitoringRoutes);
app.use('/api/admin/sitemap', sitemapRoutes);
app.use('/api/admin/support', feedbackAdminRoutes);
app.use('/api/admin/notifications', notificationConfigRoutes);
app.use('/api/admin/notifications', adminNotificationRoutes);
app.use('/api/admin/notifications', adminSSERouter);
app.use('/api/admin/reviews', reviewAdminRoutes);

// Health check endpoint - MUST be before error handler for Railway healthchecks
app.get('/health', async (req, res) => {
  try {
    const [cacheHealth, dbStatus] = await Promise.all([
      cache.getHealthStatus(),
      healthCheckPrisma(),
    ]);
    const eventStats = eventRegistry.getStats();

    // Check Replicate queue status
    const replicateQueue = getReplicateQueue();
    let queueStats = null;
    if (replicateQueue.isReady()) {
      queueStats = await replicateQueue.getStats();
    }

    const statusCode = dbStatus ? 200 : 503;
    const buildSha = getGatedBuildSha(req.headers['x-canary-token']);

    res.status(statusCode).json({
      status: dbStatus ? 'OK' : 'DEGRADED',
      message: dbStatus
        ? 'Thumbnail Maker API is running'
        : 'Thumbnail Maker API is degraded - database unreachable',
      services: {
        cache: cacheHealth.status,
        database: dbStatus ? 'healthy' : 'unhealthy',
        events: eventStats.totalHandlers > 0 ? 'healthy' : 'unhealthy',
        replicateQueue: replicateQueue.isReady()
          ? 'healthy'
          : 'not initialized',
      },
      cache: cacheHealth,
      events: {
        totalHandlers: eventStats.totalHandlers,
        eventTypes: eventStats.eventTypes,
        registeredEvents: eventStats.handlers,
        emitterStats: eventStats.emitterStats,
      },
      ...(queueStats && {
        replicateQueue: {
          waiting: queueStats.waiting,
          active: queueStats.active,
          completed: queueStats.completed,
          failed: queueStats.failed,
        },
      }),
      ...(buildSha ? { buildSha } : {}),
      performance: {
        compression: featureFlags.enableCompression,
        caching: featureFlags.enableCache,
        rateLimiting: featureFlags.enableRateLimiting,
        monitoring: featureFlags.enablePerformanceMonitoring,
      },
      timestamp: new Date().toISOString(),
    });
  } catch (error) {
    res.status(503).json({
      status: 'ERROR',
      message: 'Health check failed',
      timestamp: new Date().toISOString(),
    });
  }
});

// Production-like API-only mode (frontend deployed separately)
if (isProductionLike()) {
  app.get('/', (_req, res) => {
    res.json({
      message: 'Thumbnail Maker API',
      version: '1.0.0',
      environment: process.env.NODE_ENV || 'production',
      health: '/health',
      api: '/api',
    });
  });
} else {
  // Development mode - provide API info and redirect to frontend
  app.get('/admin', (_req, res) => {
    res.json({
      message: 'Admin panel is running in development mode',
      frontend: 'http://localhost:8556/admin',
      backend: `http://localhost:${PORT}/api`,
      note: 'Please access the admin panel through the frontend URL above',
    });
  });

  app.get('/', (_req, res) => {
    res.json({
      message: 'Thumbnail Maker API is running',
      environment: 'development',
      frontend: 'http://localhost:8556',
      backend: `http://localhost:${PORT}/api`,
      documentation: `http://localhost:${PORT}/health`,
    });
  });
}

// Global error handler - MUST be after all routes
app.use(
  (
    err: Error,
    req: express.Request,
    res: express.Response,
    _next: express.NextFunction
  ) => {
    const requestId = getRequestId();

    const userId = (req as AuthRequest).user?.id;
    const userAgent = req.get('User-Agent');
    logger.error('Unhandled API error', err, {
      url: req.url,
      method: req.method,
      ...(userId !== undefined && { userId }),
      ...(userAgent !== undefined && { userAgent }),
    });

    // Don't leak error details in production/staging
    const isDevelopment = isDevelopmentEnv();

    res.status(500).json({
      error: 'Internal server error',
      requestId,
      ...(isDevelopment && { details: err.message, stack: err.stack }),
    });
  }
);

// Initialize event system before starting server
async function initializeServer() {
  try {
    // Initialize event handlers
    await eventRegistry.initialize();
    logger.info('Event system initialized');

    // Initialize Replicate queue if Redis is available
    if (process.env.ENABLE_REPLICATE_QUEUE !== 'false') {
      try {
        const replicateQueue = getReplicateQueue();
        await replicateQueue.initialize();
        logger.info('Replicate job queue initialized');
      } catch (queueError) {
        logger.warn(
          'Replicate queue not initialized (Redis may be unavailable)',
          {
            error:
              queueError instanceof Error
                ? queueError.message
                : String(queueError),
            fallback:
              'Replicate requests will be processed directly without queuing',
          }
        );
      }
    }

    // Initialize AI priority queue if Redis is available
    if (process.env.ENABLE_AI_PRIORITY_QUEUE !== 'false') {
      try {
        const aiQueue = getAIPriorityQueue();
        await aiQueue.initialize();
        logger.info('AI priority queue initialized');
      } catch (queueError) {
        logger.warn(
          'AI priority queue not initialized (Redis may be unavailable)',
          {
            error:
              queueError instanceof Error
                ? queueError.message
                : String(queueError),
            fallback:
              'AI requests will be processed directly without priority queuing',
          }
        );
      }
    }

    // Initialize Face Avatar Expression Pack queue if Redis is available
    if (process.env.ENABLE_EXPRESSION_PACK_QUEUE !== 'false') {
      try {
        const exprQueue = getExpressionPackQueue();
        await exprQueue.initialize();
        logger.info('Expression pack job queue initialized');
      } catch (queueError) {
        logger.warn(
          'Expression pack queue not initialized (Redis may be unavailable)',
          {
            error:
              queueError instanceof Error
                ? queueError.message
                : String(queueError),
          }
        );
      }
    }

    // Initialize Face Avatar Post-Gen AI Studio Passes queue if Redis is available
    if (process.env.ENABLE_POSTGEN_POLISH_QUEUE !== 'false') {
      try {
        const polishQueue = getPostGenPolishQueue();
        await polishQueue.initialize();
        logger.info('Post-gen polish job queue initialized');
      } catch (queueError) {
        logger.warn(
          'Post-gen polish queue not initialized (Redis may be unavailable)',
          {
            error:
              queueError instanceof Error
                ? queueError.message
                : String(queueError),
          }
        );
      }
    }

    // Do not bind a port if SIGTERM/SIGINT arrived during async boot
    if (shuttingDown) {
      logger.info('Shutdown requested during startup; skipping app.listen()');
      return null;
    }

    // Start server - bind to 0.0.0.0 for Railway
    const server = app.listen(PORT, '0.0.0.0', (error?: Error) => {
      if (error) {
        logger.error('Server failed to start', error);
        process.exit(1);
      }

      // JJ: Fix Railway 504 errors caused by Node.js default keepAliveTimeout=5s.
      // Railway's edge proxy reuses keep-alive connections, but Node.js closes idle
      // ones after 5s. When Railway sends a new request on a dead connection →
      // ECONNRESET → Railway returns 504 to the client.
      // Source: Node.js GitHub issue #27363 (same symptom on Railway).
      // 61s > Railway's 60s idle timeout; headersTimeout must be > keepAliveTimeout.
      server.keepAliveTimeout = 61_000; // 61 seconds
      server.headersTimeout = 65_000; // 65 seconds

      logger.info('Server started', {
        port: PORT,
        health: `http://localhost:${PORT}/health`,
      });

      if (featureFlags.enableCache) {
        logger.info('Redis caching enabled');
      }

      const eventStats = eventRegistry.getStats();
      logger.info('Event system ready', {
        handlers: eventStats.totalHandlers,
        eventTypes: eventStats.eventTypes,
      });

      // Start digest scheduler
      startDigestScheduler();
      // Start client telemetry retention scheduler (30-day TTL)
      startTelemetryRetentionScheduler();

      // Run idempotent, advisory-locked thumbnail displayImageUrl backfill non-blocking
      if (process.env.NODE_ENV !== 'test' && process.env.DATABASE_URL) {
        backfillAbortController = new AbortController();
        void backfillThumbnailDisplayImageUrls({
          signal: backfillAbortController.signal,
        }).catch(err => {
          logger.warn('Background thumbnail displayImageUrl backfill failed', {
            error: err instanceof Error ? err.message : String(err),
          });
        });
      }
    });

    return server;
  } catch (error) {
    logger.error(
      'Failed to initialize server',
      error instanceof Error ? error : new Error(String(error))
    );
    process.exit(1);
  }
}

// Export the app for testing (without starting server)
export default app;

// Only start server if this file is run directly (not imported by tests)
if (require.main === module) {
  // Fail fast on misconfigured database networking (e.g., public TCP proxy)
  try {
    validateDatabaseUrl();
  } catch (error) {
    logger.error(
      'Startup aborted: invalid DATABASE_URL configuration',
      error instanceof Error ? error : undefined
    );
    process.exit(1);
  }

  let activeServer: GracefulShutdownServer | null = null;

  // Graceful shutdown (shared, re-entrancy guarded)
  const gracefulShutdown = async (signal: string) => {
    if (shuttingDown) {
      return;
    }
    shuttingDown = true;

    await executeGracefulShutdown(signal, {
      server: activeServer,
      shutdownSse: () => getService('sse').shutdown(),
      stopMonitoring: () => {
        try {
          // eslint-disable-next-line @typescript-eslint/no-var-requires
          const {
            systemMonitoringService,
          } = require('./modules/admin/system-monitoring.service');
          systemMonitoringService.stop();
        } catch {
          // ignore if monitoring was never loaded
        }
      },
      stopDigest: () => stopDigestScheduler(),
      stopTelemetryRetention: () => stopTelemetryRetentionScheduler(),
      abortBackfill: () => backfillAbortController?.abort(),
      shutdownReplicateQueue: async () => {
        const replicateQueue = getReplicateQueue();
        if (replicateQueue.isReady()) {
          await replicateQueue.shutdown();
        }
      },
      shutdownAiQueue: async () => {
        const aiQueue = getAIPriorityQueue();
        if (aiQueue.isReady()) {
          await aiQueue.shutdown(QUEUE_SHUTDOWN_TIMEOUT_MS);
        }
      },
      shutdownExpressionPackQueue: async () => {
        const exprQueue = getExpressionPackQueue();
        if (exprQueue.isReady()) {
          await exprQueue.shutdown();
        }
      },
      shutdownPostGenPolishQueue: async () => {
        const polishQueue = getPostGenPolishQueue();
        if (polishQueue.isReady()) {
          await polishQueue.shutdown();
        }
      },
      disconnectEmail: () => getService('email').disconnect(),
      closeRateLimitRedis: () => closeRateLimitRedis(),
      cleanupCache: () => cache.cleanup(),
      disconnectCache: () => cache.disconnect(),
      disconnectPrisma: () => disconnectPrisma(),
      flushLogger: timeoutMs => flushLogger(timeoutMs),
      exit: code => process.exit(code),
    });
  };

  // Register signal handlers BEFORE initializeServer() so mid-boot SIGTERM is handled immediately
  process.on('SIGTERM', () => {
    void gracefulShutdown('SIGTERM');
  });

  process.on('SIGINT', () => {
    void gracefulShutdown('SIGINT');
  });

  // Initialize and start server
  void initializeServer().then(server => {
    activeServer = server;
  });

  // Handle unhandled promise rejections
  process.on('unhandledRejection', (reason, promise) => {
    logger.error(
      'Unhandled Promise Rejection',
      reason instanceof Error ? reason : new Error(String(reason)),
      {
        promise: promise.toString(),
      }
    );
    // For development, we don't exit the process
    if (isProductionLike()) {
      process.exit(1);
    }
  });
}
