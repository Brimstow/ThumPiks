import { Prisma, PrismaClient } from '@prisma/client';
import { LRUCache } from 'lru-cache';
import { v4 as uuidv4 } from 'uuid';
import { getPrisma } from '../../utils/prisma-factory';
import { isProductionLike } from '../../utils/env';
import { logger } from '../../utils/logger';
import {
  generateApiKeyToken,
  hashApiKey,
  isSyntacticallyValidApiKey,
  timingSafeHashEquals,
  type ApiKeyEnvironment,
} from './api-keys.crypto';
import { validateRequestedScopes } from './api-keys.scopes';
import { ApiKeyRepository, MAX_ACTIVE_API_KEYS } from './api-keys.repository';
import type {
  ApiKeyMetadata,
  CreateApiKeyInput,
  CreatedApiKeyResult,
  VerifiedApiKeyResult,
} from './types';

const LAST_USED_THROTTLE_MS = 5 * 60 * 1000;
const LAST_USED_CACHE_MAX = 10_000;
const MAX_KEY_NAME_LENGTH = 64;

export class InvalidApiKeyInputError extends Error {
  readonly code = 'INVALID_API_KEY_INPUT' as const;
  readonly statusCode = 400;

  constructor(message: string) {
    super(message);
    this.name = 'InvalidApiKeyInputError';
  }
}

export class ApiKeyService {
  private readonly repository: ApiKeyRepository;
  private readonly prisma: PrismaClient;
  private readonly pepper: string | undefined;
  private readonly lastUsedThrottle: LRUCache<string, number>;

  constructor(
    repository?: ApiKeyRepository,
    prisma?: PrismaClient,
    pepper?: string
  ) {
    this.prisma = prisma ?? getPrisma();
    this.repository = repository ?? new ApiKeyRepository(this.prisma);
    this.pepper = pepper ?? process.env.API_KEY_PEPPER;
    // Operational debounce gate independent of ENABLE_CACHE
    this.lastUsedThrottle = new LRUCache<string, number>({
      max: LAST_USED_CACHE_MAX,
      ttl: LAST_USED_THROTTLE_MS,
    });
  }

  private resolveKeyEnvironment(): ApiKeyEnvironment {
    return isProductionLike() ? 'live' : 'test';
  }

  private prepareCreateInput(input: CreateApiKeyInput): {
    name: string;
    scopes: string[];
    expiresAt: Date | null;
    source: 'manual' | 'cli_device';
    deviceInfo: ApiKeyMetadata['deviceInfo'];
    deviceAuthId?: string;
    plaintext: string;
    keyPrefix: string;
    keyHash: string;
  } {
    const name = typeof input.name === 'string' ? input.name.trim() : '';
    if (name.length === 0 || name.length > MAX_KEY_NAME_LENGTH) {
      throw new InvalidApiKeyInputError(
        `API key name must be between 1 and ${MAX_KEY_NAME_LENGTH} characters`
      );
    }

    const scopes = validateRequestedScopes(input.scopes);

    if (input.expiresAt !== undefined && input.expiresAt !== null) {
      if (
        !(input.expiresAt instanceof Date) ||
        Number.isNaN(input.expiresAt.getTime()) ||
        input.expiresAt.getTime() <= Date.now()
      ) {
        throw new InvalidApiKeyInputError(
          'Expiration date must be in the future'
        );
      }
    }

    const env = this.resolveKeyEnvironment();
    const { plaintext, keyPrefix, keyHash } = generateApiKeyToken(
      env,
      this.pepper
    );

    return {
      name,
      scopes,
      expiresAt: input.expiresAt ?? null,
      source: input.source === 'cli_device' ? 'cli_device' : 'manual',
      deviceInfo: input.deviceInfo ?? null,
      ...(input.deviceAuthId ? { deviceAuthId: input.deviceAuthId } : {}),
      plaintext,
      keyPrefix,
      keyHash,
    };
  }

  async createApiKey(
    userId: string,
    input: CreateApiKeyInput
  ): Promise<CreatedApiKeyResult> {
    const prepared = this.prepareCreateInput(input);
    const created = await this.repository.createWithActiveCap(
      {
        userId,
        name: prepared.name,
        keyPrefix: prepared.keyPrefix,
        keyHash: prepared.keyHash,
        scopes: prepared.scopes,
        expiresAt: prepared.expiresAt,
        source: prepared.source,
        deviceInfo: prepared.deviceInfo,
        ...(prepared.deviceAuthId
          ? { deviceAuthId: prepared.deviceAuthId }
          : {}),
      },
      MAX_ACTIVE_API_KEYS
    );

    return {
      ...created,
      plaintext: prepared.plaintext,
    };
  }

  async createApiKeyInTx(
    tx: Prisma.TransactionClient,
    userId: string,
    input: CreateApiKeyInput
  ): Promise<CreatedApiKeyResult> {
    const prepared = this.prepareCreateInput(input);
    const created = await this.repository.createWithActiveCapInTx(
      tx,
      {
        userId,
        name: prepared.name,
        keyPrefix: prepared.keyPrefix,
        keyHash: prepared.keyHash,
        scopes: prepared.scopes,
        expiresAt: prepared.expiresAt,
        source: prepared.source,
        deviceInfo: prepared.deviceInfo,
        ...(prepared.deviceAuthId
          ? { deviceAuthId: prepared.deviceAuthId }
          : {}),
      },
      MAX_ACTIVE_API_KEYS
    );

    return {
      ...created,
      plaintext: prepared.plaintext,
    };
  }

  async countActiveApiKeys(userId: string): Promise<number> {
    return this.repository.countActiveByUser(userId);
  }

  async listApiKeys(userId: string): Promise<ApiKeyMetadata[]> {
    return this.repository.listByUser(userId);
  }

  /**
   * Verify a bearer API key. Performs zero DB calls on invalid syntax/CRC32,
   * validates digest with timingSafeHashEquals, enforces revocation/expiry/
   * owner-active checks uniformly, and schedules a debounced async lastUsedAt
   * touch strictly AFTER verification succeeds.
   */
  async verifyApiKey(rawKey: string): Promise<VerifiedApiKeyResult | null> {
    if (!isSyntacticallyValidApiKey(rawKey)) {
      return null;
    }

    const computedHash = hashApiKey(rawKey, this.pepper);
    const record = await this.repository.findByKeyHashForAuth(computedHash);
    if (!record) {
      return null;
    }

    if (!timingSafeHashEquals(computedHash, record.keyHash)) {
      return null;
    }

    if (record.revokedAt !== null) {
      return null;
    }

    if (record.expiresAt && record.expiresAt.getTime() <= Date.now()) {
      return null;
    }

    if (!record.user || record.user.isActive === false) {
      return null;
    }

    this.scheduleLastUsedTouch(record.id);

    return {
      id: record.id,
      userId: record.userId,
      name: record.name,
      keyPrefix: record.keyPrefix,
      scopes: record.scopes,
      expiresAt: record.expiresAt,
      user: record.user,
    };
  }

  private scheduleLastUsedTouch(apiKeyId: string): void {
    if (this.lastUsedThrottle.has(apiKeyId)) {
      return;
    }
    const now = Date.now();
    this.lastUsedThrottle.set(apiKeyId, now);
    const cutoff = new Date(now - LAST_USED_THROTTLE_MS);

    void this.repository.touchLastUsedIfStale(apiKeyId, cutoff).catch(err => {
      logger.warn('Failed to update API key lastUsedAt (non-fatal)', {
        apiKeyId,
        error: err instanceof Error ? err.message : String(err),
      });
    });
  }

  async revokeApiKey(id: string, userId: string): Promise<boolean> {
    const count = await this.repository.revokeById(id, userId, 'user_revoked');
    if (count === 0) {
      return false;
    }

    this.lastUsedThrottle.delete(id);
    return true;
  }

  async revokeCurrentApiKey(id: string, userId: string): Promise<boolean> {
    const count = await this.repository.revokeById(id, userId, 'cli_logout');
    if (count === 0) {
      return false;
    }

    this.lastUsedThrottle.delete(id);
    return true;
  }

  async revokeAllUserApiKeys(
    userId: string,
    reason: string,
    tx?: Prisma.TransactionClient
  ): Promise<number> {
    const count = await this.repository.revokeAllByUser(userId, reason, tx);

    if (!tx && count > 0) {
      try {
        await this.prisma.auditLog.create({
          data: {
            id: uuidv4(),
            userId,
            action: 'API_KEY_REVOKED_ALL',
            resource: 'API_KEY',
            details: { reason, revokedCount: count },
            severity: 'info',
          },
        });
      } catch (err) {
        logger.warn('Failed to record API_KEY_REVOKED_ALL audit log', {
          userId,
          error: err instanceof Error ? err.message : String(err),
        });
      }
    }

    return count;
  }
}

let sharedApiKeyService: ApiKeyService | null = null;

export function getApiKeyService(): ApiKeyService {
  if (!sharedApiKeyService) {
    sharedApiKeyService = new ApiKeyService();
  }
  return sharedApiKeyService;
}
