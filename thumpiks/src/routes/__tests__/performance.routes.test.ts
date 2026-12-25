// Mock dependencies before imports (hoisted)
jest.mock('../../modules/admin/admin-auth.service', () => {
  const actual = jest.requireActual('../../modules/admin/admin-auth.service');
  return {
    ...actual,
    adminAuthService: {
      verifyAdminToken: jest.fn(),
      hasPermission: jest.fn(
        (adminUser: { permissions?: string[] }, permission: string) =>
          Boolean(adminUser.permissions?.includes(permission))
      ),
      logAdminAction: jest.fn(),
    },
  };
});

jest.mock('../../middleware/performance.middleware', () => ({
  getPerformanceMetrics: jest.fn().mockResolvedValue({ requests: 10 }),
  clearPerformanceMetrics: jest.fn().mockResolvedValue(true),
}));

const mockHealthCheck = jest.fn().mockResolvedValue(true);
const mockGetHealthStatus = jest.fn().mockResolvedValue({
  enabled: true,
  backend: 'redis',
  status: 'healthy',
  redisStatus: 'ready',
});

jest.mock('../../services/cache.service', () => ({
  CacheService: {
    getInstance: jest.fn(() => ({
      healthCheck: mockHealthCheck,
      getHealthStatus: mockGetHealthStatus,
    })),
  },
}));

jest.mock('../../middleware/security.middleware', () => ({
  userApiRateLimit: jest.fn((_req, _res, next) => next()),
  getTrustedClientIp: jest.fn(() => '127.0.0.1'),
  getRateLimitRedis: jest.fn(() => null),
}));

import express from 'express';
import request from 'supertest';
import performanceRoutes from '../performance.routes';
import {
  adminAuthService,
  ADMIN_PERMISSIONS,
} from '../../modules/admin/admin-auth.service';

const mockAdminAuthService = adminAuthService as jest.Mocked<
  typeof adminAuthService
>;

function createApp() {
  const app = express();
  app.use(express.json());
  app.use('/api/performance', performanceRoutes);
  return app;
}

function mockAdminWithPermissions(permissions: string[]) {
  mockAdminAuthService.verifyAdminToken.mockResolvedValue({
    id: 'admin-1',
    email: 'admin@test.com',
    roles: ['admin'],
    permissions,
    isActive: true,
  } as any);
}

describe('performance.routes admin permission gating', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    mockHealthCheck.mockResolvedValue(true);
    mockGetHealthStatus.mockResolvedValue({
      enabled: true,
      backend: 'redis',
      status: 'healthy',
      redisStatus: 'ready',
    });
  });

  it.each([
    '/api/performance/metrics',
    '/api/performance/cache',
    '/api/performance/health',
  ])('gates GET %s behind SYSTEM_HEALTH', async path => {
    mockAdminWithPermissions([ADMIN_PERMISSIONS.SUPPORT_VIEW]);
    const denied = await request(createApp())
      .get(path)
      .set('Authorization', 'Bearer admin-token');
    expect(denied.status).toBe(403);
    expect(denied.body.required).toBe(ADMIN_PERMISSIONS.SYSTEM_HEALTH);

    mockAdminWithPermissions([ADMIN_PERMISSIONS.SYSTEM_HEALTH]);
    const allowed = await request(createApp())
      .get(path)
      .set('Authorization', 'Bearer admin-token');
    expect(allowed.status).toBe(200);
  });

  it('gates DELETE /api/performance/metrics behind SYSTEM_CONFIG', async () => {
    mockAdminWithPermissions([ADMIN_PERMISSIONS.SYSTEM_HEALTH]);
    const denied = await request(createApp())
      .delete('/api/performance/metrics')
      .set('Authorization', 'Bearer admin-token');
    expect(denied.status).toBe(403);
    expect(denied.body.required).toBe(ADMIN_PERMISSIONS.SYSTEM_CONFIG);

    mockAdminWithPermissions([ADMIN_PERMISSIONS.SYSTEM_CONFIG]);
    const allowed = await request(createApp())
      .delete('/api/performance/metrics')
      .set('Authorization', 'Bearer admin-token');
    expect(allowed.status).toBe(200);
  });

  it.each([
    {
      label: 'disabled',
      healthStatus: {
        enabled: false,
        backend: 'disabled',
        status: 'disabled',
        redisStatus: null,
      },
      expectedStatus: 'disabled',
      expectedConnected: false,
    },
    {
      label: 'degraded',
      healthStatus: {
        enabled: true,
        backend: 'memory-fallback',
        status: 'degraded',
        redisStatus: 'reconnecting',
      },
      expectedStatus: 'degraded',
      expectedConnected: false,
    },
    {
      label: 'healthy',
      healthStatus: {
        enabled: true,
        backend: 'redis',
        status: 'healthy',
        redisStatus: 'ready',
      },
      expectedStatus: 'healthy',
      expectedConnected: true,
    },
  ])(
    'reports $label cache status on GET /api/performance/cache and GET /api/performance/health',
    async ({ healthStatus, expectedStatus, expectedConnected }) => {
      mockAdminWithPermissions([ADMIN_PERMISSIONS.SYSTEM_HEALTH]);
      mockGetHealthStatus.mockResolvedValue(healthStatus);

      const cacheRes = await request(createApp())
        .get('/api/performance/cache')
        .set('Authorization', 'Bearer admin-token');
      expect(cacheRes.status).toBe(200);
      expect(cacheRes.body.data.status).toBe(expectedStatus);
      expect(cacheRes.body.data.connected).toBe(expectedConnected);

      const healthRes = await request(createApp())
        .get('/api/performance/health')
        .set('Authorization', 'Bearer admin-token');
      expect(healthRes.status).toBe(200);
      expect(healthRes.body.data.services.cache).toBe(expectedStatus);
    }
  );
});
