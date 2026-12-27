import { Prisma, PrismaClient } from '@prisma/client';
import { v4 as uuidv4 } from 'uuid';
import { getPrisma } from '../../utils/prisma-factory';
import type { ApiKeyMetadata, ApiKeyOwnerSummary } from './types';

export const MAX_ACTIVE_API_KEYS = 10;
const API_KEY_LOCK_NAMESPACE = 748291;

export class ApiKeyLimitError extends Error {
  readonly code = 'API_KEY_LIMIT_REACHED' as const;
  readonly statusCode = 409;

  constructor(maxKeys: number = MAX_ACTIVE_API_KEYS) {
    super(`Maximum of ${maxKeys} active API keys reached`);
    this.name = 'ApiKeyLimitError';
  }
}

export interface ApiKeyAuthRecord {
  id: string;
  userId: string;
  name: string;
  keyPrefix: string;
  keyHash: string;
  scopes: string[];
  expiresAt: Date | null;
  revokedAt: Date | null;
  user: ApiKeyOwnerSummary;
}

export interface CreateApiKeyRecordInput {
  userId: string;
  name: string;
  keyPrefix: string;
  keyHash: string;
  scopes: string[];
  expiresAt?: Date | null;
}

const SAFE_METADATA_SELECT = {
  id: true,
  userId: true,
  name: true,
  keyPrefix: true,
  scopes: true,
  lastUsedAt: true,
  expiresAt: true,
  revokedAt: true,
  createdAt: true,
} as const;

export class ApiKeyRepository {
  private readonly prisma: PrismaClient;

  constructor(prisma?: PrismaClient) {
    this.prisma = prisma ?? getPrisma();
  }

  /**
   * Atomically enforce the active key cap per user inside a Postgres
   * transaction serialized by a transaction-scoped advisory lock, create the
   * key row, and record the creation audit log.
   */
  async createWithActiveCap(
    input: CreateApiKeyRecordInput,
    maxActive: number = MAX_ACTIVE_API_KEYS
  ): Promise<ApiKeyMetadata> {
    const now = new Date();
    const keyId = uuidv4();

    return this.prisma.$transaction(async tx => {
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(${API_KEY_LOCK_NAMESPACE}, hashtext(${input.userId}))`;

      const activeCount = await tx.apiKey.count({
        where: {
          userId: input.userId,
          revokedAt: null,
          OR: [{ expiresAt: null }, { expiresAt: { gt: now } }],
        },
      });

      if (activeCount >= maxActive) {
        throw new ApiKeyLimitError(maxActive);
      }

      const created = await tx.apiKey.create({
        data: {
          id: keyId,
          userId: input.userId,
          name: input.name,
          keyPrefix: input.keyPrefix,
          keyHash: input.keyHash,
          scopes: input.scopes,
          expiresAt: input.expiresAt ?? null,
        },
        select: SAFE_METADATA_SELECT,
      });

      await tx.auditLog.create({
        data: {
          id: uuidv4(),
          userId: input.userId,
          action: 'API_KEY_CREATED',
          resource: 'API_KEY',
          resourceId: created.id,
          details: {
            keyPrefix: created.keyPrefix,
            name: created.name,
            scopes: created.scopes,
            expiresAt: created.expiresAt
              ? created.expiresAt.toISOString()
              : null,
          },
          severity: 'info',
        },
      });

      return created;
    });
  }

  /**
   * Point lookup by indexed SHA-256 key hash for auth verification.
   * Explicitly selects `keyHash` to override the global `omit` safety default.
   */
  async findByKeyHashForAuth(
    keyHash: string
  ): Promise<ApiKeyAuthRecord | null> {
    const row = await this.prisma.apiKey.findUnique({
      where: { keyHash },
      select: {
        id: true,
        userId: true,
        name: true,
        keyPrefix: true,
        keyHash: true,
        scopes: true,
        expiresAt: true,
        revokedAt: true,
        user: {
          select: {
            id: true,
            email: true,
            name: true,
            isVerified: true,
            isActive: true,
          },
        },
      },
    });
    return row;
  }

  async listByUser(userId: string): Promise<ApiKeyMetadata[]> {
    return this.prisma.apiKey.findMany({
      where: { userId },
      orderBy: { createdAt: 'desc' },
      select: SAFE_METADATA_SELECT,
    });
  }

  async revokeById(
    id: string,
    userId: string,
    reason: string = 'user_revoked'
  ): Promise<number> {
    return this.prisma.$transaction(async tx => {
      const result = await tx.apiKey.updateMany({
        where: {
          id,
          userId,
          revokedAt: null,
        },
        data: {
          revokedAt: new Date(),
          revokedReason: reason,
        },
      });

      if (result.count > 0) {
        await tx.auditLog.create({
          data: {
            id: uuidv4(),
            userId,
            action: 'API_KEY_REVOKED',
            resource: 'API_KEY',
            resourceId: id,
            details: { reason },
            severity: 'info',
          },
        });
      }

      return result.count;
    });
  }

  async revokeAllByUser(
    userId: string,
    reason: string,
    tx?: Prisma.TransactionClient
  ): Promise<number> {
    const client = tx ?? this.prisma;
    const result = await client.apiKey.updateMany({
      where: {
        userId,
        revokedAt: null,
      },
      data: {
        revokedAt: new Date(),
        revokedReason: reason,
      },
    });
    return result.count;
  }

  async touchLastUsedIfStale(id: string, cutoff: Date): Promise<number> {
    const result = await this.prisma.apiKey.updateMany({
      where: {
        id,
        revokedAt: null,
        OR: [{ lastUsedAt: null }, { lastUsedAt: { lt: cutoff } }],
      },
      data: {
        lastUsedAt: new Date(),
      },
    });
    return result.count;
  }
}
