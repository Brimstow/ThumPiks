const mockPrisma = {
  user: {
    findUnique: jest.fn(),
    findFirst: jest.fn(),
    create: jest.fn(),
    update: jest.fn(),
  },
  subscription: { findFirst: jest.fn(), create: jest.fn() },
  userSession: { update: jest.fn(), updateMany: jest.fn() },
};
jest.mock('@prisma/client', () => ({
  PrismaClient: jest.fn(() => mockPrisma),
}));
jest.mock('../../utils/logger', () => ({
  logger: {
    info: jest.fn(),
    warn: jest.fn(),
    error: jest.fn(),
    security: jest.fn(),
  },
}));
jest.mock('../../modules/email/email.service', () => ({
  EmailService: { sendVerificationEmail: jest.fn() },
}));
jest.mock('../../utils/username.utils', () => ({
  UsernameUtils: {
    validateUsername: jest.fn().mockResolvedValue({ valid: true }),
  },
}));
jest.mock('../../utils/password.utils', () => ({
  PasswordUtils: {
    validate: jest.fn().mockReturnValue({ valid: true, errors: [] }),
  },
}));
import { AuthService } from '../../modules/auth/auth.service';
import { terminateSession } from '../../modules/security/security.service';
describe('Security - Session Management', () => {
  const origEnv = process.env;
  beforeEach(() => {
    jest.clearAllMocks();
    process.env = { ...origEnv };
  });
  afterAll(() => {
    process.env = origEnv;
  });
  test('DEMO_MODE bypass blocked when unset', async () => {
    delete process.env.DEMO_MODE;
    mockPrisma.user.findUnique.mockResolvedValue(null);
    mockPrisma.user.findFirst.mockResolvedValue(null);
    await expect(
      new AuthService().login('test@example.com', 'Test123!')
    ).rejects.toThrow();
  });
  test('DEMO_MODE bypass blocked when false', async () => {
    process.env.DEMO_MODE = 'false';
    mockPrisma.user.findUnique.mockResolvedValue(null);
    mockPrisma.user.findFirst.mockResolvedValue(null);
    await expect(
      new AuthService().login('test@example.com', 'Test123!')
    ).rejects.toThrow();
  });
  test('session termination marks inactive scoped to userId', async () => {
    mockPrisma.userSession.updateMany.mockResolvedValue({ count: 1 });
    const ok = await terminateSession('s1', 'u1');
    expect(ok).toBe(true);
    expect(mockPrisma.userSession.updateMany).toHaveBeenCalledWith({
      where: { id: 's1', userId: 'u1' },
      data: expect.objectContaining({ isActive: false }),
    });
  });
  test('session termination returns false when session not owned by user', async () => {
    mockPrisma.userSession.updateMany.mockResolvedValue({ count: 0 });
    const ok = await terminateSession('bad', 'u1');
    expect(ok).toBe(false);
  });
});
