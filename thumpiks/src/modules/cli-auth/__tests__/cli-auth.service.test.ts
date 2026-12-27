jest.mock('../../../utils/prisma-factory', () => ({
  getPrisma: jest.fn(() => ({})),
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

import {
  USER_CODE_CHARSET,
  buildCliDeviceName,
  generateUserCode,
  hashDeviceCode,
  normalizeUserCode,
} from '../cli-auth.crypto';
import { CliAuthService } from '../cli-auth.service';
import { ApiKeyLimitError } from '../../api-keys';

describe('cli-auth crypto helpers', () => {
  it('generates 8-char RFC 8628 base-20 consonant codes formatted as XXXX-XXXX', () => {
    const allowed = new Set(USER_CODE_CHARSET.split(''));
    for (let i = 0; i < 25; i += 1) {
      const code = generateUserCode();
      expect(code.display).toMatch(
        /^[BCDFGHJKLMNPQRSTVWXZ]{4}-[BCDFGHJKLMNPQRSTVWXZ]{4}$/
      );
      expect(code.normalized).toHaveLength(8);
      for (const ch of code.normalized) {
        expect(allowed.has(ch)).toBe(true);
      }
      expect(code.normalized).not.toMatch(/[0O1IAEU]/);
    }
  });

  it('normalizes case/spaces/hyphens and rejects ambiguous or wrong-length codes', () => {
    expect(normalizeUserCode('bcdf-ghjk')).toBe('BCDFGHJK');
    expect(normalizeUserCode('  bcdf  ghjk  ')).toBe('BCDFGHJK');
    expect(normalizeUserCode('ABCD-EFGH')).toBeNull(); // vowels disallowed
    expect(normalizeUserCode('0123-4567')).toBeNull(); // digits disallowed
    expect(normalizeUserCode('BCDF-GHJ')).toBeNull(); // too short
    expect(normalizeUserCode(12345)).toBeNull();
  });

  it('builds sanitized CLI device display names capped at 64 chars', () => {
    expect(buildCliDeviceName({ os: 'Windows', hostname: 'DESKTOP-ABC' })).toBe(
      'ThumPiks CLI — Windows (DESKTOP-ABC)'
    );
    expect(
      buildCliDeviceName({ os: 'A'.repeat(100) }).length
    ).toBeLessThanOrEqual(64);
    expect(buildCliDeviceName({})).toBe('ThumPiks CLI');
  });
});

describe('CliAuthService', () => {
  let mockPrisma: any;
  let mockApiKeyService: any;
  let service: CliAuthService;

  beforeEach(() => {
    jest.clearAllMocks();
    mockPrisma = {
      cliDeviceAuth: {
        create: jest.fn().mockResolvedValue({ id: 'dev-auth-1' }),
        findUnique: jest.fn(),
        update: jest.fn().mockResolvedValue({
          id: 'dev-auth-1',
          intervalSeconds: 10,
          slowDownCount: 1,
        }),
        updateMany: jest.fn().mockResolvedValue({ count: 1 }),
        deleteMany: jest.fn().mockResolvedValue({ count: 0 }),
      },
      user: {
        findUnique: jest.fn().mockResolvedValue({
          id: 'user-1',
          email: 'creator@example.com',
          name: 'Creator',
          isActive: true,
        }),
      },
      auditLog: {
        create: jest.fn().mockResolvedValue({ id: 'audit-1' }),
      },
      $transaction: jest.fn(async (fn: (tx: any) => Promise<any>) =>
        fn(mockPrisma)
      ),
    };

    mockApiKeyService = {
      countActiveApiKeys: jest.fn().mockResolvedValue(0),
      createApiKeyInTx: jest.fn().mockResolvedValue({
        id: 'key-cli-1',
        userId: 'user-1',
        name: 'ThumPiks CLI — Windows',
        keyPrefix: 'tpk_test_abcd123',
        scopes: ['thumbnails:generate'],
        source: 'cli_device',
        deviceInfo: { os: 'Windows' },
        lastUsedAt: null,
        expiresAt: null,
        revokedAt: null,
        createdAt: new Date('2026-01-01T00:00:00.000Z'),
        plaintext: 'tpk_test_fake_exchange_token_for_unit_tests_only',
      }),
    };

    service = new CliAuthService(mockPrisma, mockApiKeyService);
  });

  it('startDeviceAuth stores ONLY 64-char SHA-256 deviceCodeHash (never plaintext device_code)', async () => {
    const res = await service.startDeviceAuth({
      os: 'Windows',
      hostname: 'WELA-PC',
      cliVersion: '1.0.0',
    });

    expect(res.device_code.length).toBeGreaterThanOrEqual(40);
    expect(res.user_code).toMatch(
      /^[BCDFGHJKLMNPQRSTVWXZ]{4}-[BCDFGHJKLMNPQRSTVWXZ]{4}$/
    );
    expect(res.verification_uri).toMatch(/\/cli\/authorize$/);
    expect(res.verification_uri_complete).toContain(
      `?user_code=${encodeURIComponent(res.user_code)}`
    );
    expect(res.expires_in).toBe(600);
    expect(res.interval).toBe(5);

    const createData = mockPrisma.cliDeviceAuth.create.mock.calls[0][0].data;
    expect(createData.deviceCodeHash).toBe(hashDeviceCode(res.device_code));
    expect(createData.deviceCodeHash).toHaveLength(64);
    expect(createData.deviceCodeHash).not.toBe(res.device_code);
    expect(createData.status).toBe('pending');
  });

  it('approveUserCode rejects at 10-key limit and NEVER mints a plaintext key during approval', async () => {
    mockApiKeyService.countActiveApiKeys.mockResolvedValueOnce(10);
    const limitRes = await service.approveUserCode('user-1', 'BCDF-GHJK');
    expect(limitRes).toEqual({
      status: 'key_limit_reached',
      maxActiveKeys: 10,
    });
    expect(mockApiKeyService.createApiKeyInTx).not.toHaveBeenCalled();

    mockApiKeyService.countActiveApiKeys.mockResolvedValueOnce(1);
    mockPrisma.cliDeviceAuth.updateMany.mockResolvedValueOnce({ count: 1 });
    mockPrisma.cliDeviceAuth.findUnique.mockResolvedValueOnce({
      id: 'dev-auth-1',
      deviceName: 'ThumPiks CLI — Windows',
      scopes: ['thumbnails:generate'],
    });
    const ok = await service.approveUserCode('user-1', 'bcdf-ghjk');
    expect(ok).toEqual({
      status: 'approved',
      deviceName: 'ThumPiks CLI — Windows',
      scopes: ['thumbnails:generate'],
    });
    expect(mockApiKeyService.createApiKeyInTx).not.toHaveBeenCalled();
    expect(mockPrisma.auditLog.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          userId: 'user-1',
          action: 'CLI_DEVICE_AUTH_APPROVED',
          resource: 'CLI_DEVICE_AUTH',
          resourceId: 'dev-auth-1',
        }),
      })
    );
    expect(mockPrisma.$transaction).toHaveBeenCalled();
  });

  it('pollDeviceToken returns authorization_pending, enforces RFC 8628 slow_down (+5s), denied, and expired_token', async () => {
    const rawCode = 'd'.repeat(43);

    // Pending
    mockPrisma.cliDeviceAuth.findUnique.mockResolvedValueOnce({
      id: 'row-1',
      status: 'pending',
      userId: null,
      scopes: ['thumbnails:generate'],
      deviceName: 'ThumPiks CLI',
      deviceInfo: null,
      intervalSeconds: 5,
      lastPolledAt: null,
      slowDownCount: 0,
      expiresAt: new Date(Date.now() + 60_000),
    });
    const pending = await service.pollDeviceToken(rawCode);
    expect(pending.statusCode).toBe(400);
    expect(pending.body.error).toBe('authorization_pending');

    // Too fast -> slow_down +5s and updates lastPolledAt
    mockPrisma.cliDeviceAuth.findUnique.mockResolvedValueOnce({
      id: 'row-1',
      status: 'pending',
      userId: null,
      scopes: ['thumbnails:generate'],
      deviceName: 'ThumPiks CLI',
      deviceInfo: null,
      intervalSeconds: 5,
      lastPolledAt: new Date(),
      slowDownCount: 0,
      expiresAt: new Date(Date.now() + 60_000),
    });
    const slow = await service.pollDeviceToken(rawCode);
    expect(slow.statusCode).toBe(400);
    expect(slow.body.error).toBe('slow_down');
    expect(slow.body.interval).toBe(10);
    expect(mockPrisma.cliDeviceAuth.update).toHaveBeenLastCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          intervalSeconds: { increment: 5 },
          slowDownCount: { increment: 1 },
          lastPolledAt: expect.any(Date),
        }),
      })
    );

    // Denied
    mockPrisma.cliDeviceAuth.findUnique.mockResolvedValueOnce({
      id: 'row-1',
      status: 'denied',
      userId: null,
      scopes: [],
      deviceName: 'ThumPiks CLI',
      deviceInfo: null,
      intervalSeconds: 5,
      lastPolledAt: null,
      slowDownCount: 0,
      expiresAt: new Date(Date.now() + 60_000),
    });
    expect((await service.pollDeviceToken(rawCode)).body.error).toBe(
      'access_denied'
    );

    // Expired
    mockPrisma.cliDeviceAuth.findUnique.mockResolvedValueOnce({
      id: 'row-1',
      status: 'pending',
      userId: null,
      scopes: [],
      deviceName: 'ThumPiks CLI',
      deviceInfo: null,
      intervalSeconds: 5,
      lastPolledAt: null,
      slowDownCount: 0,
      expiresAt: new Date(Date.now() - 1_000),
    });
    expect((await service.pollDeviceToken(rawCode)).body.error).toBe(
      'expired_token'
    );
  });

  it('atomically consumes approved -> consumed and mints cli_device key once (blocks concurrent double-mint)', async () => {
    const rawCode = 'x'.repeat(43);
    const approvedRow = {
      id: 'row-ok',
      status: 'approved',
      userId: 'user-1',
      scopes: ['thumbnails:generate'],
      deviceName: 'ThumPiks CLI — Windows',
      deviceInfo: { os: 'Windows' },
      intervalSeconds: 5,
      lastPolledAt: new Date(Date.now() - 10_000),
      slowDownCount: 0,
      expiresAt: new Date(Date.now() + 60_000),
    };

    mockPrisma.cliDeviceAuth.findUnique.mockResolvedValueOnce(approvedRow);
    mockPrisma.cliDeviceAuth.updateMany.mockResolvedValueOnce({ count: 1 });

    const exchanged = await service.pollDeviceToken(rawCode);
    expect(exchanged.statusCode).toBe(200);
    expect(exchanged.body.token_type).toBe('Bearer');
    expect(exchanged.body.access_token).toBeTruthy();
    expect(mockApiKeyService.createApiKeyInTx).toHaveBeenCalledWith(
      mockPrisma,
      'user-1',
      expect.objectContaining({
        source: 'cli_device',
        expiresAt: null,
        deviceAuthId: 'row-ok',
      })
    );

    // Concurrent/replay poll loses CAS (count: 0) -> invalid_grant, NO second mint
    mockApiKeyService.createApiKeyInTx.mockClear();
    mockPrisma.cliDeviceAuth.findUnique.mockResolvedValueOnce(approvedRow);
    mockPrisma.cliDeviceAuth.updateMany.mockResolvedValueOnce({ count: 0 });
    const race = await service.pollDeviceToken(rawCode);
    expect(race.statusCode).toBe(400);
    expect(race.body.error).toBe('invalid_grant');
    expect(mockApiKeyService.createApiKeyInTx).not.toHaveBeenCalled();
  });

  it('keeps status=approved (retryable) and returns key_limit_exceeded if cap hits during token exchange', async () => {
    const rawCode = 'y'.repeat(43);
    mockPrisma.cliDeviceAuth.findUnique.mockResolvedValueOnce({
      id: 'row-cap',
      status: 'approved',
      userId: 'user-1',
      scopes: ['thumbnails:generate'],
      deviceName: 'ThumPiks CLI',
      deviceInfo: null,
      intervalSeconds: 5,
      lastPolledAt: new Date(Date.now() - 10_000),
      slowDownCount: 0,
      expiresAt: new Date(Date.now() + 60_000),
    });
    mockPrisma.cliDeviceAuth.updateMany.mockResolvedValueOnce({ count: 1 });
    mockApiKeyService.createApiKeyInTx.mockRejectedValueOnce(
      new ApiKeyLimitError(10)
    );

    const res = await service.pollDeviceToken(rawCode);
    expect(res.statusCode).toBe(400);
    expect(res.body.error).toBe('key_limit_exceeded');
    expect(mockPrisma.cliDeviceAuth.updateMany).toHaveBeenLastCalledWith(
      expect.objectContaining({
        where: { id: 'row-cap', status: 'approved' },
        data: expect.objectContaining({
          lastPolledAt: expect.any(Date),
        }),
      })
    );
  });

  it('denies exchange and never mints a key when the approving account has been deactivated', async () => {
    const rawCode = 'z'.repeat(43);
    mockPrisma.cliDeviceAuth.findUnique.mockResolvedValueOnce({
      id: 'row-deactivated',
      status: 'approved',
      userId: 'user-deactivated',
      scopes: ['thumbnails:generate'],
      deviceName: 'ThumPiks CLI',
      deviceInfo: null,
      intervalSeconds: 5,
      lastPolledAt: new Date(Date.now() - 10_000),
      slowDownCount: 0,
      expiresAt: new Date(Date.now() + 60_000),
    });
    mockPrisma.user.findUnique.mockResolvedValueOnce({
      id: 'user-deactivated',
      email: 'gone@example.com',
      name: 'Gone',
      isActive: false,
    });

    const res = await service.pollDeviceToken(rawCode);
    expect(res.statusCode).toBe(400);
    expect(res.body.error).toBe('access_denied');
    expect(mockApiKeyService.createApiKeyInTx).not.toHaveBeenCalled();
    expect(mockPrisma.cliDeviceAuth.updateMany).toHaveBeenLastCalledWith(
      expect.objectContaining({
        where: {
          id: 'row-deactivated',
          status: { in: ['pending', 'approved'] },
        },
        data: expect.objectContaining({ status: 'denied' }),
      })
    );
  });

  it('rolls back approveUserCode when atomic auditLog.create fails', async () => {
    mockPrisma.cliDeviceAuth.findUnique.mockResolvedValueOnce({
      id: 'dev-auth-1',
      deviceName: 'ThumPiks CLI',
      scopes: ['thumbnails:read'],
    });
    mockPrisma.auditLog.create.mockRejectedValueOnce(
      new Error('audit db down')
    );

    await expect(
      service.approveUserCode('user-1', 'BCDF-GHJK')
    ).rejects.toThrow('audit db down');
  });
});
