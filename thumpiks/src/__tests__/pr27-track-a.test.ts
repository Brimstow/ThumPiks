/**
 * PR #27 Track A Red Tests: H-2, H-4, H-5, M-1, M-4
 */

import fs from 'fs';
import path from 'path';

const mockPrisma: any = {
  userSession: {
    update: jest.fn(),
    updateMany: jest.fn(),
  },
  user: {
    findUnique: jest.fn(),
  },
  subscription: {
    findFirst: jest.fn(),
    updateMany: jest.fn(),
  },
  creditTransaction: {
    findMany: jest.fn(),
  },
  project: {
    create: jest.fn(),
    findUnique: jest.fn(),
    findFirst: jest.fn(),
    update: jest.fn(),
    delete: jest.fn(),
  },
};

jest.mock('../utils/prisma-factory', () => ({
  getPrisma: jest.fn(() => mockPrisma),
}));

jest.mock('../utils/logger', () => ({
  logger: {
    info: jest.fn(),
    warn: jest.fn(),
    error: jest.fn(),
    debug: jest.fn(),
    security: jest.fn(),
  },
}));

const mockBillingProvider = {
  getPaymentMethods: jest.fn().mockResolvedValue([{ id: 'pm_polar_1' }]),
  getInvoices: jest.fn().mockResolvedValue([]),
  createOrGetCustomer: jest.fn().mockResolvedValue('cus_new'),
  createPortalSession: jest
    .fn()
    .mockResolvedValue({ url: 'https://polar.sh/portal' }),
};

const mockGetBillingProviderByName = jest.fn(
  (..._args: unknown[]) => mockBillingProvider
);

jest.mock('../modules/billing', () => ({
  getBillingProviderByName: (...args: unknown[]) =>
    mockGetBillingProviderByName(...args),
}));

const mockDeductCredits = jest.fn();
jest.mock('../modules/credit/credit.service', () => ({
  CREDIT_PACKS: [{ name: 'Starter Pack', price: 9 }],
  deductCredits: (...args: unknown[]) => mockDeductCredits(...args),
}));

const mockCache = {
  isEnabled: jest.fn(() => true),
  get: jest.fn(),
  set: jest.fn(),
  del: jest.fn().mockResolvedValue(undefined),
  delPattern: jest.fn().mockResolvedValue(undefined),
  getOrSet: jest.fn((_k: string, fn: () => Promise<unknown>) => fn()),
};

jest.mock('../services/cache.service', () => ({
  CacheService: {
    getInstance: jest.fn(() => mockCache),
  },
  CacheKeys: {
    userProjects: (id: string) => `projects:user:${id}`,
  },
  CacheTTL: {
    SHORT: 60,
    MEDIUM: 300,
    LONG: 600,
  },
}));

import { terminateSession } from '../modules/security/security.service';
import {
  getPaymentMethods,
  getBillingHistory,
  createBillingPortalSession,
} from '../modules/billing/billing.service';
import { createBillingPortal } from '../modules/billing/billing.controller';
import { deduct as deductCreditsHandler } from '../modules/subscription/subscription.controller';
import { invalidateUserCache } from '../middleware/cache.middleware';
import { getUserSettings } from '../modules/user/user-settings.service';
import { ProjectService } from '../modules/project/project.service';

const SRC_ROOT = path.resolve(__dirname, '..');

function makeRes() {
  return {
    status: jest.fn().mockReturnThis(),
    json: jest.fn().mockReturnThis(),
    set: jest.fn().mockReturnThis(),
  } as any;
}

describe('PR #27 Track A - H-2: Session termination IDOR prevention', () => {
  beforeEach(() => {
    jest.clearAllMocks();
  });

  it('terminateSession uses atomic updateMany scoped by { id, userId } and returns boolean', async () => {
    mockPrisma.userSession.updateMany
      .mockResolvedValueOnce({ count: 1 })
      .mockResolvedValueOnce({ count: 0 });

    const ok = await (terminateSession as any)('sess-1', 'user-a');
    expect(mockPrisma.userSession.updateMany).toHaveBeenCalledWith({
      where: { id: 'sess-1', userId: 'user-a' },
      data: {
        isActive: false,
        logoutAt: expect.any(Date),
      },
    });
    expect(ok).toBe(true);

    const notOwned = await (terminateSession as any)('sess-2', 'user-a');
    expect(notOwned).toBe(false);
    expect(mockPrisma.userSession.update).not.toHaveBeenCalled();
  });

  it('DELETE /api/account/security/sessions/:sessionId passes req.user.id and returns 404 when not terminated', () => {
    const accountRoutesPath = path.join(
      SRC_ROOT,
      'modules',
      'account',
      'account.routes.ts'
    );
    const content = fs.readFileSync(accountRoutesPath, 'utf8');

    expect(content).toMatch(
      /terminateSession\(\s*sessionId\s*,\s*userId\s*\)|terminateSession\(\s*sessionId\s*,\s*\(req as AuthRequest\)\.user!\.id\s*\)/
    );
    expect(content).toContain('404');
  });
});

describe('PR #27 Track A - H-4: Free-tier billingProvider "none"', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    mockPrisma.creditTransaction.findMany.mockResolvedValue([
      {
        id: 'tx-1',
        createdAt: new Date('2026-12-01T00:00:00Z'),
        description: 'Starter Pack',
      },
    ]);
  });

  it('getPaymentMethods returns [] without calling getBillingProviderByName("none") when user has no customer IDs', async () => {
    mockPrisma.user.findUnique.mockResolvedValue({
      stripeCustomerId: null,
      polarCustomerId: null,
    });
    mockPrisma.subscription.findFirst.mockResolvedValue({
      billingProvider: 'none',
    });

    const methods = await getPaymentMethods('user-free');

    expect(methods).toEqual([]);
    expect(mockGetBillingProviderByName).not.toHaveBeenCalledWith('none');
  });

  it('getPaymentMethods uses Polar provider when Free user has polarCustomerId', async () => {
    mockPrisma.user.findUnique.mockResolvedValue({
      stripeCustomerId: null,
      polarCustomerId: 'cus_polar_1',
    });
    mockPrisma.subscription.findFirst.mockResolvedValue({
      billingProvider: 'none',
    });

    const methods = await getPaymentMethods('user-free-polar');

    expect(mockGetBillingProviderByName).toHaveBeenCalledWith('polar');
    expect(mockBillingProvider.getPaymentMethods).toHaveBeenCalledWith(
      'cus_polar_1'
    );
    expect(methods).toEqual([{ id: 'pm_polar_1' }]);
  });

  it('getBillingHistory returns credit transactions without calling getBillingProviderByName("none")', async () => {
    mockPrisma.user.findUnique.mockResolvedValue({
      stripeCustomerId: null,
      polarCustomerId: null,
    });
    mockPrisma.subscription.findFirst.mockResolvedValue({
      billingProvider: 'none',
    });

    const history = await getBillingHistory('user-free');

    expect(mockGetBillingProviderByName).not.toHaveBeenCalledWith('none');
    expect(history).toHaveLength(1);
    expect(history[0]).toMatchObject({ id: 'tx-1', type: 'credit_pack' });
  });

  it('createBillingPortalSession throws NoBillingAccountError (400 / NO_BILLING_ACCOUNT) for Free user without customer IDs', async () => {
    mockPrisma.user.findUnique.mockResolvedValue({
      stripeCustomerId: null,
      polarCustomerId: null,
      email: 'free@example.com',
    });
    mockPrisma.subscription.findFirst.mockResolvedValue({
      billingProvider: 'none',
    });

    await expect(
      createBillingPortalSession(
        'user-free',
        'https://app.thumpiks.com/billing'
      )
    ).rejects.toMatchObject({
      code: 'NO_BILLING_ACCOUNT',
      statusCode: 400,
    });
  });

  it('billingController.createBillingPortal returns HTTP 400 with code NO_BILLING_ACCOUNT (not 500)', async () => {
    mockPrisma.user.findUnique.mockResolvedValue({
      stripeCustomerId: null,
      polarCustomerId: null,
      email: 'free@example.com',
    });
    mockPrisma.subscription.findFirst.mockResolvedValue({
      billingProvider: 'none',
    });

    const req = {
      user: { id: 'user-free' },
      body: { returnUrl: 'https://app.thumpiks.com/billing' },
    } as any;
    const res = makeRes();

    await createBillingPortal(req, res);

    expect(res.status).toHaveBeenCalledWith(400);
    expect(res.json).toHaveBeenCalledWith(
      expect.objectContaining({ code: 'NO_BILLING_ACCOUNT' })
    );
  });

  it('createBillingPortalSession uses Polar provider when Free user has polarCustomerId', async () => {
    mockPrisma.user.findUnique.mockResolvedValue({
      stripeCustomerId: null,
      polarCustomerId: 'cus_polar_1',
      email: 'free@example.com',
    });
    mockPrisma.subscription.findFirst.mockResolvedValue({
      billingProvider: 'none',
    });

    const result = await createBillingPortalSession(
      'user-free-polar',
      'https://app.thumpiks.com/billing'
    );

    expect(mockGetBillingProviderByName).toHaveBeenCalledWith('polar');
    expect(mockBillingProvider.createPortalSession).toHaveBeenCalledWith(
      'cus_polar_1',
      'https://app.thumpiks.com/billing'
    );
    expect(result).toEqual({ url: 'https://polar.sh/portal' });
  });
});

describe('PR #27 Track A - H-5: POST /api/subscription/deduct-credits', () => {
  beforeEach(() => {
    jest.clearAllMocks();
  });

  it('returns HTTP 402 { error: "Insufficient credits" } when deductCredits returns false', async () => {
    mockDeductCredits.mockResolvedValue(false);

    const req = {
      user: { id: 'user-1' },
      body: { amount: 50 },
    } as any;
    const res = makeRes();

    await deductCreditsHandler(req, res);

    expect(res.status).toHaveBeenCalledWith(402);
    expect(res.json).toHaveBeenCalledWith({ error: 'Insufficient credits' });
  });
});

describe('PR #27 Track A - M-1: Tenant-scoped cache invalidation', () => {
  beforeEach(() => {
    jest.clearAllMocks();
  });

  it('invalidateUserCache targets api:v1:u:${userId}:* and not legacy api:${userId}:*', () => {
    invalidateUserCache({ user: { id: 'tenant-42' } } as any);

    const patterns = mockCache.delPattern.mock.calls.map((c: any[]) => c[0]);
    expect(patterns).toContain('api:v1:u:tenant-42:*');
    expect(patterns).not.toContain('api:tenant-42:*');
  });

  it('ProjectService.updateProject invalidates projects:user:<id>* and api:v1:u:<id>:/api/projects*', async () => {
    const projectService = new ProjectService();
    mockPrisma.project.findUnique.mockResolvedValue({
      id: 'proj-1',
      userId: 'tenant-42',
      name: 'Old',
    });
    mockPrisma.project.update.mockResolvedValue({
      id: 'proj-1',
      userId: 'tenant-42',
      name: 'New',
    });

    await projectService.updateProject('proj-1', { name: 'New' });

    const patterns = mockCache.delPattern.mock.calls.map((c: any[]) => c[0]);
    expect(patterns).toContain('projects:user:tenant-42*');
    expect(patterns).toContain('api:v1:u:tenant-42:/api/projects*');
    expect(patterns).not.toContain('api:tenant-42:*');
  });

  it('project.routes.ts mounts tenant-scoped invalidation on mutation routes without cross-tenant wildcard', () => {
    const routesPath = path.join(
      SRC_ROOT,
      'modules',
      'project',
      'project.routes.ts'
    );
    const content = fs.readFileSync(routesPath, 'utf8');

    expect(content).not.toContain('api:v1:u:*:/api/projects*');
    for (const op of [
      'duplicate',
      'archive',
      'unarchive',
      'featured-thumbnail',
      'move',
    ]) {
      const idx = content.indexOf(op);
      expect(idx).toBeGreaterThan(-1);
      const snippet = content.slice(idx, idx + 220);
      expect(snippet).toContain('invalidateCacheMiddleware');
    }
  });
});

describe('PR #27 Track A - M-4: GET /api/user/settings shadowing', () => {
  beforeEach(() => {
    jest.clearAllMocks();
  });

  it('profile.routes.ts does NOT mount GET /settings while keeping PUT /settings', () => {
    const routesPath = path.join(
      SRC_ROOT,
      'modules',
      'auth',
      'profile.routes.ts'
    );
    const content = fs.readFileSync(routesPath, 'utf8');

    expect(content).not.toMatch(/router\.get\(\s*['"]\/settings['"]/);
    expect(content).toMatch(/router\.put\(\s*['"]\/settings['"]/);
  });

  it('user-settings.service getUserSettings returns { settings, email, other }', async () => {
    mockPrisma.user.findUnique.mockResolvedValue({
      isVerified: true,
      marketingEmails: true,
      productUpdates: true,
      weeklyDigest: false,
      securityAlerts: true,
      emailUnsubscribedAt: null,
      settings: { theme: 'dark' },
    });

    const result = await getUserSettings('user-1');

    expect(result).toEqual(
      expect.objectContaining({
        settings: { theme: 'dark' },
        email: expect.objectContaining({ verified: true }),
        other: { theme: 'dark' },
      })
    );
  });
});
