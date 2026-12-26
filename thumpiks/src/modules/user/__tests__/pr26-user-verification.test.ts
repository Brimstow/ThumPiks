/**
 * PR #26 User.isVerified Reader Switch & Dual-Write Contract Tests
 */

const mockPrisma: any = {
  user: {
    findUnique: jest.fn(),
    findFirst: jest.fn(),
    create: jest.fn(),
    update: jest.fn(),
  },
  subscription: {
    findMany: jest.fn(),
    findFirst: jest.fn(),
    create: jest.fn(),
  },
  userSession: {
    create: jest.fn(),
    findUnique: jest.fn(),
    updateMany: jest.fn(),
  },
  creditTransaction: { findMany: jest.fn() },
  project: { findMany: jest.fn() },
  thumbnail: { findMany: jest.fn() },
  userAsset: { findMany: jest.fn() },
  userUrlHistory: { findMany: jest.fn() },
  visionAnalysis: { findMany: jest.fn() },
  aBTest: { findMany: jest.fn() },
  socialShare: { findMany: jest.fn() },
  brandLogo: { findMany: jest.fn() },
  brandColorPalette: { findMany: jest.fn() },
  brandFont: { findMany: jest.fn() },
  brandVoice: { findFirst: jest.fn() },
  brandPhoto: { findMany: jest.fn() },
  brandGraphic: { findMany: jest.fn() },
  brandIcon: { findMany: jest.fn() },
  brandStylePreset: { findMany: jest.fn() },
  team: { findMany: jest.fn() },
  teamMember: { findMany: jest.fn() },
  template: { findMany: jest.fn() },
  userNotification: { findMany: jest.fn() },
  auditLog: { create: jest.fn() },
  $transaction: jest.fn(async (fn: (tx: any) => Promise<any>) =>
    fn(mockPrisma)
  ),
};

jest.mock('@prisma/client', () => ({
  PrismaClient: jest.fn(() => mockPrisma),
}));

jest.mock('../../../utils/prisma-factory', () => ({
  getPrisma: jest.fn(() => mockPrisma),
}));

jest.mock('../../../utils/logger', () => ({
  logger: {
    info: jest.fn(),
    warn: jest.fn(),
    error: jest.fn(),
    debug: jest.fn(),
    security: jest.fn(),
  },
}));

jest.mock('bcryptjs', () => ({
  hash: jest.fn().mockResolvedValue('hashed-password'),
  compare: jest.fn().mockResolvedValue(true),
}));

jest.mock('jsonwebtoken', () => ({
  sign: jest.fn().mockReturnValue('mock-jwt'),
  verify: jest.fn(),
}));

jest.mock('../../email/email.service', () => ({
  EmailService: {
    sendVerificationEmail: jest.fn().mockResolvedValue(undefined),
  },
}));

jest.mock('../../../services/jwt.enhanced.service', () => ({
  EnhancedJWTService: {
    createTokens: jest.fn(() => ({
      accessToken: 'access-token',
      refreshToken: 'refresh-token',
      sessionId: 'session-1',
    })),
  },
}));

jest.mock('../../../utils/password.utils', () => ({
  PasswordUtils: {
    validate: jest.fn(() => ({ valid: true, errors: [] })),
  },
}));

jest.mock('../../../utils/username.utils', () => ({
  UsernameUtils: {
    validateUsername: jest.fn().mockResolvedValue({ valid: true }),
  },
}));

jest.mock('passport', () => ({
  use: jest.fn(),
  serializeUser: jest.fn(),
  deserializeUser: jest.fn(),
}));

jest.mock('passport-google-oauth20', () => ({
  Strategy: jest.fn().mockImplementation((_opts: unknown, verify: any) => ({
    name: 'google',
    verify,
  })),
}));

jest.mock('passport-github2', () => ({
  Strategy: jest.fn().mockImplementation((_opts: unknown, verify: any) => ({
    name: 'github',
    verify,
  })),
}));

import passport from 'passport';
import { getUserProfile } from '../profile.service';
import { getUserSettings } from '../user-settings.service';
import { exportUserData } from '../data-export.service';
import { AuthService } from '../../auth/auth.service';
import { OAuthService } from '../../auth/oauth.service';
import { UserManagementService } from '../../admin/user-management.service';

function resetEmptyExportRelations(): void {
  [
    mockPrisma.subscription,
    mockPrisma.creditTransaction,
    mockPrisma.project,
    mockPrisma.thumbnail,
    mockPrisma.userAsset,
    mockPrisma.userUrlHistory,
    mockPrisma.visionAnalysis,
    mockPrisma.aBTest,
    mockPrisma.socialShare,
    mockPrisma.brandLogo,
    mockPrisma.brandColorPalette,
    mockPrisma.brandFont,
    mockPrisma.brandPhoto,
    mockPrisma.brandGraphic,
    mockPrisma.brandIcon,
    mockPrisma.brandStylePreset,
    mockPrisma.team,
    mockPrisma.teamMember,
    mockPrisma.template,
    mockPrisma.userNotification,
  ].forEach(model => model.findMany.mockResolvedValue([]));
  mockPrisma.brandVoice.findFirst.mockResolvedValue(null);
}

describe('PR #26 User.isVerified reader switch', () => {
  const originalNodeEnv = process.env.NODE_ENV;

  beforeEach(() => {
    jest.clearAllMocks();
    resetEmptyExportRelations();
    mockPrisma.auditLog.create.mockResolvedValue({});
    mockPrisma.userSession.create.mockResolvedValue({ isActive: true });
    mockPrisma.$transaction.mockImplementation(
      async (fn: (tx: any) => Promise<any>) => fn(mockPrisma)
    );
  });

  afterEach(() => {
    process.env.NODE_ENV = originalNodeEnv;
  });

  it('profile.service getUserProfile selects isVerified (not emailVerified) and maps emailVerified: user.isVerified', async () => {
    process.env.NODE_ENV = 'development';
    mockPrisma.user.findUnique.mockResolvedValue({
      name: 'Ada Lovelace',
      email: 'ada@example.com',
      username: 'ada',
      avatarUrl: null,
      isVerified: true,
      emailVerified: false,
      createdAt: new Date('2026-01-01T00:00:00Z'),
      settings: null,
    });

    const profile = await getUserProfile('user-ada');

    const callArg = mockPrisma.user.findUnique.mock.calls[0]?.[0];
    expect(callArg.select.isVerified).toBe(true);
    expect(callArg.select).not.toHaveProperty('emailVerified');
    expect(profile?.emailVerified).toBe(true);
  });

  it('user-settings.service getUserSettings selects isVerified (not emailVerified) and returns email.verified from isVerified', async () => {
    mockPrisma.user.findUnique.mockResolvedValue({
      isVerified: true,
      emailVerified: false,
      marketingEmails: true,
      productUpdates: true,
      weeklyDigest: false,
      securityAlerts: true,
      emailUnsubscribedAt: null,
      settings: {},
    });

    const settings = await getUserSettings('user-ada');

    const callArg = mockPrisma.user.findUnique.mock.calls[0]?.[0];
    expect(callArg.select.isVerified).toBe(true);
    expect(callArg.select).not.toHaveProperty('emailVerified');
    expect(settings.email.verified).toBe(true);
  });

  it('data-export.service exportUserData selects isVerified (not emailVerified) and maps profile.emailVerified from user.isVerified', async () => {
    mockPrisma.user.findUnique.mockResolvedValue({
      id: 'user-ada',
      email: 'ada@example.com',
      username: 'ada',
      name: 'Ada',
      avatarUrl: null,
      isVerified: true,
      emailVerified: false,
      displayPreference: 'name',
      settings: null,
      createdAt: new Date('2026-01-01T00:00:00Z'),
      updatedAt: new Date('2026-01-01T00:00:00Z'),
      lastLoginAt: new Date('2026-01-01T00:00:00Z'),
      isActive: true,
      youtubeChannelId: null,
      youtubeConnectedAt: null,
      marketingEmails: true,
      productUpdates: true,
      securityAlerts: true,
      weeklyDigest: false,
      emailUnsubscribedAt: null,
    });

    const result = await exportUserData('user-ada');

    const callArg = mockPrisma.user.findUnique.mock.calls[0]?.[0];
    expect(callArg.select.isVerified).toBe(true);
    expect(callArg.select).not.toHaveProperty('emailVerified');
    expect(result.profile.isVerified).toBe(true);
    expect(result.profile.emailVerified).toBe(true);
  });
});

describe('PR #26 User.isVerified <-> emailVerified dual-write contracts', () => {
  const originalEnv = process.env;

  beforeEach(() => {
    jest.clearAllMocks();
    process.env = { ...originalEnv };
    mockPrisma.auditLog.create.mockResolvedValue({});
    mockPrisma.userSession.create.mockResolvedValue({ isActive: true });
    mockPrisma.$transaction.mockImplementation(
      async (fn: (tx: any) => Promise<any>) => fn(mockPrisma)
    );
  });

  afterAll(() => {
    process.env = originalEnv;
  });

  it('AuthService.register dual-writes isVerified: false and emailVerified: false', async () => {
    const authService = new AuthService();
    mockPrisma.user.findUnique.mockResolvedValue(null);
    mockPrisma.user.findFirst.mockResolvedValue(null);
    mockPrisma.user.create.mockResolvedValue({
      id: 'u-new',
      username: 'newuser',
      email: 'new@example.com',
      name: 'New User',
      isVerified: false,
      displayPreference: 'name',
    });

    await authService.register(
      'newuser',
      'new@example.com',
      'New User',
      'StrongPass123!'
    );

    expect(mockPrisma.user.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          isVerified: false,
          emailVerified: false,
        }),
      })
    );
  });

  it('AuthService.verifyEmail dual-writes isVerified: true and emailVerified: true', async () => {
    const authService = new AuthService();
    mockPrisma.user.findFirst.mockResolvedValue({
      id: 'u-verify',
      email: 'verify@example.com',
      username: 'verifyuser',
      name: 'Verify User',
    });
    mockPrisma.user.update.mockResolvedValue({});

    await authService.verifyEmail('valid-token');

    expect(mockPrisma.user.update).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          isVerified: true,
          emailVerified: true,
        }),
      })
    );
  });

  it('OAuthService dual-writes isVerified: true and emailVerified: true on update and create', async () => {
    process.env.GOOGLE_CLIENT_ID = 'google-id';
    process.env.GOOGLE_CLIENT_SECRET = 'google-secret';
    OAuthService.initializePassport();

    const googleStrategy = (passport.use as jest.Mock).mock.calls
      .map((call: any[]) => call[0])
      .find((strategy: any) => strategy?.name === 'google');
    expect(googleStrategy).toBeDefined();

    const profile = {
      id: 'g-1',
      displayName: 'OAuth User',
      emails: [{ value: 'oauth@example.com' }],
      photos: [{ value: 'https://example.com/a.png' }],
    };

    // Case 1: existing user update
    mockPrisma.user.findUnique.mockResolvedValueOnce({
      id: 'u-existing',
      email: 'oauth@example.com',
      name: 'Existing',
      avatarUrl: null,
    });
    mockPrisma.user.update.mockResolvedValueOnce({
      id: 'u-existing',
      email: 'oauth@example.com',
    });
    mockPrisma.subscription.findFirst.mockResolvedValueOnce({ id: 'sub-1' });

    await new Promise<void>((resolve, reject) => {
      googleStrategy.verify('at', 'rt', profile, (err: Error | null) =>
        err ? reject(err) : resolve()
      );
    });

    expect(mockPrisma.user.update).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          isVerified: true,
          emailVerified: true,
        }),
      })
    );

    // Case 2: new user create
    mockPrisma.user.findUnique.mockResolvedValueOnce(null);
    mockPrisma.user.create.mockResolvedValueOnce({
      id: 'u-oauth-new',
      email: 'oauth@example.com',
    });
    mockPrisma.subscription.create.mockResolvedValueOnce({ id: 'sub-2' });

    await new Promise<void>((resolve, reject) => {
      googleStrategy.verify('at', 'rt', profile, (err: Error | null) =>
        err ? reject(err) : resolve()
      );
    });

    expect(mockPrisma.user.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          isVerified: true,
          emailVerified: true,
        }),
      })
    );
  });

  it('UserManagementService.createUser and updateUser dual-write emailVerified alongside isVerified', async () => {
    const service = new UserManagementService();

    mockPrisma.user.findUnique.mockResolvedValueOnce(null);
    mockPrisma.user.create.mockResolvedValueOnce({
      id: 'u-admin-created',
      email: 'created@example.com',
      name: 'Created',
      isVerified: true,
      isActive: true,
    });

    await service.createUser(
      {
        email: 'created@example.com',
        password: 'StrongPassword123!',
        name: 'Created',
        isVerified: true,
      },
      'admin-1'
    );

    expect(mockPrisma.user.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          isVerified: true,
          emailVerified: true,
        }),
      })
    );

    mockPrisma.user.findUnique.mockResolvedValueOnce({
      id: 'u-admin-created',
      email: 'created@example.com',
      isVerified: true,
    });
    mockPrisma.user.update.mockResolvedValueOnce({});

    await service.updateUser(
      'u-admin-created',
      { isVerified: false },
      'admin-1'
    );

    expect(mockPrisma.user.update).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          isVerified: false,
          emailVerified: false,
        }),
      })
    );
  });
});
