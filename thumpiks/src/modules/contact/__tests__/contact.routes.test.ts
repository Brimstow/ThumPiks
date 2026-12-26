// Mock dependencies before imports (hoisted)
jest.mock('../../admin/admin-auth.service', () => {
  const actual = jest.requireActual('../../admin/admin-auth.service');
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

jest.mock('../../../middleware/auth.middleware', () => ({
  authenticateToken: jest.fn((_req, _res, next) => next()),
  optionalAuth: jest.fn((_req, _res, next) => next()),
}));

jest.mock('../contact.controller', () => ({
  submitContactForm: jest.fn((_req, res) =>
    res.status(201).json({ success: true })
  ),
  listContactSubmissions: jest.fn((_req, res) =>
    res.status(200).json({ data: [] })
  ),
  getContactSubmission: jest.fn((_req, res) =>
    res.status(200).json({ id: 'c-1' })
  ),
  updateContactStatus: jest.fn((_req, res) =>
    res.status(200).json({ id: 'c-1', status: 'TRIAGED' })
  ),
  getContactStats: jest.fn((_req, res) => res.status(200).json({ total: 0 })),
}));

import express from 'express';
import request from 'supertest';
import contactRoutes from '../contact.routes';
import {
  adminAuthService,
  ADMIN_PERMISSIONS,
} from '../../admin/admin-auth.service';

const mockAdminAuthService = adminAuthService as jest.Mocked<
  typeof adminAuthService
>;

function createApp() {
  const app = express();
  app.use(express.json());
  app.use('/api/contact', contactRoutes);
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

describe('contact.routes admin permission gating', () => {
  beforeEach(() => {
    jest.clearAllMocks();
  });

  it.each([
    { method: 'get' as const, path: '/api/contact/stats' },
    { method: 'get' as const, path: '/api/contact' },
    { method: 'get' as const, path: '/api/contact/sub-1' },
  ])('gates $method $path behind SUPPORT_VIEW', async ({ method, path }) => {
    mockAdminWithPermissions([ADMIN_PERMISSIONS.USERS_VIEW]);
    const denied = await request(createApp())
      [method](path)
      .set('Authorization', 'Bearer admin-token');
    expect(denied.status).toBe(403);
    expect(denied.body.required).toBe(ADMIN_PERMISSIONS.SUPPORT_VIEW);

    mockAdminWithPermissions([ADMIN_PERMISSIONS.SUPPORT_VIEW]);
    const allowed = await request(createApp())
      [method](path)
      .set('Authorization', 'Bearer admin-token');
    expect(allowed.status).toBe(200);
  });

  it('gates PATCH /api/contact/:id/status behind SUPPORT_MANAGE', async () => {
    mockAdminWithPermissions([ADMIN_PERMISSIONS.SUPPORT_VIEW]);
    const denied = await request(createApp())
      .patch('/api/contact/sub-1/status')
      .set('Authorization', 'Bearer admin-token')
      .send({ status: 'TRIAGED' });
    expect(denied.status).toBe(403);
    expect(denied.body.required).toBe(ADMIN_PERMISSIONS.SUPPORT_MANAGE);

    mockAdminWithPermissions([ADMIN_PERMISSIONS.SUPPORT_MANAGE]);
    const allowed = await request(createApp())
      .patch('/api/contact/sub-1/status')
      .set('Authorization', 'Bearer admin-token')
      .send({ status: 'TRIAGED' });
    expect(allowed.status).toBe(200);
  });
});
