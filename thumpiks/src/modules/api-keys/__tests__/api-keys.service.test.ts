jest.mock('../../../utils/prisma-factory', () => {
  const store: any = (global as any).__apiKeyMockPrisma || {};
  (global as any).__apiKeyMockPrisma = store;
  return { getPrisma: jest.fn(() => store) };
});

jest.mock('../../../utils/logger', () => ({
  logger: {
    info: jest.fn(),
    warn: jest.fn(),
    error: jest.fn(),
    debug: jest.fn(),
    security: jest.fn(),
  },
}));

import { ApiKeyService } from '../api-keys.service';
import { ApiKeyRepository, ApiKeyLimitError } from '../api-keys.repository';
import { generateApiKeyToken, hashApiKey } from '../api-keys.crypto';

function mp() {
  return (global as any).__apiKeyMockPrisma as any;
}

describe('ApiKeyService', () => {
  let service: ApiKeyService;
  let repository: ApiKeyRepository;
  let mockTx: any;

  beforeEach(() => {
    jest.clearAllMocks();
    jest.useRealTimers();

    const p = mp();
    mockTx = {
      $executeRaw: jest.fn().mockResolvedValue(1),
      apiKey: {
        count: jest.fn().mockResolvedValue(0),
        create: jest.fn().mockImplementation(({ data }: any) =>
          Promise.resolve({
            id: 'key-1',
            userId: data.userId,
            name: data.name,
            keyPrefix: data.keyPrefix,
            keyHash: data.keyHash,
            scopes: data.scopes,
            source: data.source ?? 'manual',
            deviceInfo: data.deviceInfo ?? null,
            expiresAt: data.expiresAt ?? null,
            revokedAt: null,
            lastUsedAt: null,
            createdAt: new Date('2026-01-01T00:00:00.000Z'),
          })
        ),
        updateMany: jest.fn().mockResolvedValue({ count: 1 }),
      },
      auditLog: {
        create: jest.fn().mockResolvedValue({ id: 'audit-1' }),
      },
    };

    p.$transaction = jest.fn(async (fn: (tx: any) => Promise<any>) =>
      fn(mockTx)
    );
    p.$executeRaw = mockTx.$executeRaw;
    p.apiKey = {
      findUnique: jest.fn(),
      findMany: jest.fn().mockResolvedValue([]),
      count: mockTx.apiKey.count,
      create: mockTx.apiKey.create,
      update: jest.fn().mockResolvedValue({}),
      updateMany: jest.fn().mockResolvedValue({ count: 1 }),
    };
    p.auditLog = mockTx.auditLog;

    repository = new ApiKeyRepository(p);
    service = new ApiKeyService(repository, p);
  });

  describe('createApiKey', () => {
    it('acquires pg_advisory_xact_lock, enforces active count filter, returns plaintext once without keyHash, and writes AuditLog', async () => {
      const expiresAt = new Date(Date.now() + 86_400_000);
      const result = await service.createApiKey('user-1', {
        name: 'CI Generator',
        scopes: ['brand-kit:read', 'thumbnails:generate'],
        expiresAt,
      });

      expect(mp().$transaction).toHaveBeenCalledTimes(1);
      expect(mockTx.$executeRaw).toHaveBeenCalledTimes(1);
      const rawSqlCall = mockTx.$executeRaw.mock.calls[0];
      const serializedSql = JSON.stringify(rawSqlCall);
      expect(serializedSql).toContain('pg_advisory_xact_lock');
      expect(serializedSql).toContain('CAST(');
      expect(serializedSql).toContain('AS integer');

      expect(mockTx.apiKey.count).toHaveBeenCalledWith(
        expect.objectContaining({
          where: expect.objectContaining({
            userId: 'user-1',
            revokedAt: null,
            OR: [{ expiresAt: null }, { expiresAt: { gt: expect.any(Date) } }],
          }),
        })
      );

      expect(result.plaintext).toMatch(
        /^tpk_(live|test)_[A-Za-z0-9_-]{43}_[0-9a-f]{8}$/
      );
      expect(result.id).toBe('key-1');
      expect(result.name).toBe('CI Generator');
      expect(result.scopes).toEqual(['brand-kit:read', 'thumbnails:generate']);
      expect(result).not.toHaveProperty('keyHash');

      expect(mockTx.auditLog.create).toHaveBeenCalledWith(
        expect.objectContaining({
          data: expect.objectContaining({
            userId: 'user-1',
            resource: 'API_KEY',
            action: 'API_KEY_CREATED',
          }),
        })
      );
    });

    it('throws ApiKeyLimitError when user already has 10 active keys', async () => {
      mockTx.apiKey.count.mockResolvedValue(10);

      await expect(
        service.createApiKey('user-1', {
          name: 'Overflow Key',
          scopes: ['brand-kit:read'],
        })
      ).rejects.toBeInstanceOf(ApiKeyLimitError);

      expect(mockTx.apiKey.create).not.toHaveBeenCalled();
    });
  });

  describe('verifyApiKey', () => {
    it('rejects syntactically invalid key with null and zero DB calls', async () => {
      const touchSpy = jest.spyOn(repository, 'touchLastUsedIfStale');
      const invalidToken = ['tpk', 'live', 'bad', '00000000'].join('_');

      const result = await service.verifyApiKey(invalidToken);

      expect(result).toBeNull();
      expect(mp().apiKey.findUnique).not.toHaveBeenCalled();
      expect(touchSpy).not.toHaveBeenCalled();
    });

    it('returns null uniformly for missing row, revoked key, expired key, and inactive user without touching lastUsedAt', async () => {
      const { plaintext } = generateApiKeyToken('live');
      const storedHash = hashApiKey(plaintext);
      const touchSpy = jest.spyOn(repository, 'touchLastUsedIfStale');
      const baseRow = {
        id: 'key-1',
        userId: 'user-1',
        name: 'Primary',
        keyPrefix: plaintext.slice(0, 12),
        keyHash: storedHash,
        scopes: ['brand-kit:read'],
        expiresAt: new Date(Date.now() + 60_000),
        revokedAt: null,
        lastUsedAt: null,
        user: {
          id: 'user-1',
          email: 'owner@example.com',
          name: 'Owner',
          isVerified: true,
          isActive: true,
        },
      };

      // Missing row
      mp().apiKey.findUnique.mockResolvedValueOnce(null);
      expect(await service.verifyApiKey(plaintext)).toBeNull();

      // Revoked key
      mp().apiKey.findUnique.mockResolvedValueOnce({
        ...baseRow,
        revokedAt: new Date('2026-01-01T00:00:00.000Z'),
      });
      expect(await service.verifyApiKey(plaintext)).toBeNull();

      // Expired key
      mp().apiKey.findUnique.mockResolvedValueOnce({
        ...baseRow,
        expiresAt: new Date(Date.now() - 60_000),
      });
      expect(await service.verifyApiKey(plaintext)).toBeNull();

      // Inactive user
      mp().apiKey.findUnique.mockResolvedValueOnce({
        ...baseRow,
        user: { ...baseRow.user, isActive: false },
      });
      expect(await service.verifyApiKey(plaintext)).toBeNull();

      expect(touchSpy).not.toHaveBeenCalled();
    });

    it('verifies hash via timing-safe comparison, debounces touchLastUsedIfStale within 5 minutes, and swallows touch errors', async () => {
      const { plaintext } = generateApiKeyToken('live');
      const row = {
        id: 'key-touch-1',
        userId: 'user-1',
        name: 'Primary',
        keyPrefix: plaintext.slice(0, 12),
        keyHash: hashApiKey(plaintext),
        scopes: ['brand-kit:read'],
        expiresAt: null,
        revokedAt: null,
        lastUsedAt: null,
        user: {
          id: 'user-1',
          email: 'owner@example.com',
          name: 'Owner',
          isVerified: true,
          isActive: true,
        },
      };

      mp().apiKey.findUnique.mockResolvedValue(row);
      mp().apiKey.updateMany.mockRejectedValue(new Error('transient DB fault'));

      const first = await service.verifyApiKey(plaintext);
      expect(first).toEqual({
        id: 'key-touch-1',
        userId: 'user-1',
        name: 'Primary',
        keyPrefix: plaintext.slice(0, 12),
        scopes: ['brand-kit:read'],
        expiresAt: null,
        user: row.user,
      });

      // Allow fire-and-forget rejection handler to settle
      await Promise.resolve();
      await Promise.resolve();

      expect(mp().apiKey.updateMany).toHaveBeenCalledTimes(1);

      // Second verification within 5 minutes must NOT issue another DB update
      const second = await service.verifyApiKey(plaintext);
      expect(second).not.toBeNull();
      await Promise.resolve();
      expect(mp().apiKey.updateMany).toHaveBeenCalledTimes(1);
    });
  });

  describe('revokeApiKey', () => {
    it('returns false when key does not exist or is not owned by userId', async () => {
      mockTx.apiKey.updateMany.mockResolvedValueOnce({ count: 0 });

      const revoked = await service.revokeApiKey('key-1', 'other-user');

      expect(revoked).toBe(false);
      expect(mockTx.apiKey.updateMany).toHaveBeenCalledWith(
        expect.objectContaining({
          where: expect.objectContaining({
            id: 'key-1',
            userId: 'other-user',
            revokedAt: null,
          }),
        })
      );
      expect(mockTx.auditLog.create).not.toHaveBeenCalled();
    });

    it('revokes owned key and records API_KEY_REVOKED audit log atomically inside $transaction', async () => {
      mockTx.apiKey.updateMany.mockResolvedValueOnce({ count: 1 });

      const revoked = await service.revokeApiKey('key-1', 'user-1');

      expect(revoked).toBe(true);
      expect(mp().$transaction).toHaveBeenCalled();
      expect(mockTx.auditLog.create).toHaveBeenCalledWith(
        expect.objectContaining({
          data: expect.objectContaining({
            userId: 'user-1',
            resource: 'API_KEY',
            action: 'API_KEY_REVOKED',
          }),
        })
      );
    });
  });

  describe('revokeAllUserApiKeys', () => {
    it('updates all active keys for the user using supplied transaction client', async () => {
      const txClient: any = {
        apiKey: {
          updateMany: jest.fn().mockResolvedValue({ count: 3 }),
        },
        cliDeviceAuth: {
          updateMany: jest.fn().mockResolvedValue({ count: 2 }),
        },
      };

      const count = await service.revokeAllUserApiKeys(
        'user-1',
        'password_changed',
        txClient
      );

      expect(count).toBe(3);
      expect(txClient.apiKey.updateMany).toHaveBeenCalledWith(
        expect.objectContaining({
          where: expect.objectContaining({
            userId: 'user-1',
            revokedAt: null,
          }),
          data: expect.objectContaining({
            revokedAt: expect.any(Date),
            revokedReason: 'password_changed',
          }),
        })
      );
      expect(txClient.cliDeviceAuth.updateMany).toHaveBeenCalledWith({
        where: {
          userId: 'user-1',
          status: { in: ['pending', 'approved'] },
        },
        data: { status: 'denied' },
      });
    });
  });

  describe('createApiKeyInTx & revokeCurrentApiKey (Track D2)', () => {
    it('creates a cli_device key with deviceInfo inside supplied transaction client', async () => {
      const created = await service.createApiKeyInTx(mockTx, 'user-1', {
        name: 'ThumPiks CLI — Windows',
        scopes: ['thumbnails:generate'],
        expiresAt: null,
        source: 'cli_device',
        deviceInfo: { os: 'Windows', hostname: 'WELA-PC', cliVersion: '1.0.0' },
      });

      expect(created.source).toBe('cli_device');
      expect(created.deviceInfo).toEqual({
        os: 'Windows',
        hostname: 'WELA-PC',
        cliVersion: '1.0.0',
      });
      expect(mp().$transaction).not.toHaveBeenCalled();
      expect(mockTx.apiKey.create).toHaveBeenCalledWith(
        expect.objectContaining({
          data: expect.objectContaining({
            source: 'cli_device',
          }),
        })
      );
    });

    it('revokeCurrentApiKey records cli_logout reason', async () => {
      mockTx.apiKey.updateMany.mockResolvedValueOnce({ count: 1 });
      const ok = await service.revokeCurrentApiKey('key-cli-1', 'user-1');

      expect(ok).toBe(true);
      expect(mockTx.apiKey.updateMany).toHaveBeenCalledWith(
        expect.objectContaining({
          data: expect.objectContaining({
            revokedReason: 'cli_logout',
          }),
        })
      );
    });
  });
});
