import { Prisma, PrismaClient } from '@prisma/client';
import { v4 as uuidv4 } from 'uuid';
import { getPrisma } from '../../utils/prisma-factory';
import type {
  ApiKeyDeviceInfo,
  ApiKeyMetadata,
  ApiKeyOwnerSummary,
  ApiKeySource,
} from './types';

export const MAX_ACTIVE_API_KEYS = 10;
export const API_KEY_LOCK_NAMESPACE = 748291;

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
  source?: ApiKeySource;
  deviceInfo?: ApiKeyDeviceInfo | null;
  deviceAuthId?: string;
}

const SAFE_METADATA_SELECT = {
  id: true,
  userId: true,
  name: true,
  keyPrefix: true,
  scopes: true,
  source: true,
  deviceInfo: true,
  lastUsedAt: true,
  expiresAt: true,
  revokedAt: true,
  createdAt: true,
} as const;

function normalizeSource(value: string | undefined): ApiKeySource {
  return value === 'cli_device' ? 'cli_device' : 'manual';
}

function normalizeDeviceInfo(value: unknown): ApiKeyDeviceInfo | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    return null;
  }
  const obj = value as Record<string, unknown>;
  const info: ApiKeyDeviceInfo = {};
  if (typeof obj.os === 'string' && obj.os.length > 0) info.os = obj.os;
  if (typeof obj.hostname === 'string' && obj.hostname.length > 0) {
    info.hostname = obj.hostname;
  }
  if (typeof obj.cliVersion === 'string' && obj.cliVersion.length > 0) {
    info.cliVersion = obj.cliVersion;
  }
  return Object.keys(info).length > 0 ? info : null;
}

function mapApiKeyRow(row: {
  id: string;
  userId: string;
  name: string;
  keyPrefix: string;
  scopes: string[];
  source?: string;
  deviceInfo?: unknown;
  lastUsedAt: Date | null;
  expiresAt: Date | null;
  revokedAt: Date | null;
  createdAt: Date;
}): ApiKeyMetadata {
  return {
    id: row.id,
    userId: row.userId,
    name: row.name,
    keyPrefix: row.keyPrefix,
    scopes: row.scopes,
    source: normalizeSource(row.source),
    deviceInfo: normalizeDeviceInfo(row.deviceInfo),
    lastUsedAt: row.lastUsedAt,
    expiresAt: row.expiresAt,
    revokedAt: row.revokedAt,
    createdAt: row.createdAt,
  };
}

export class ApiKeyRepository {
  private readonly prisma: PrismaClient;

  constructor(prisma?: PrismaClient) {
    this.prisma = prisma ?? getPrisma();
  }

  /**
   * Atomically enforce the active key cap per user inside an existing Prisma
   * transaction serialized by a transaction-scoped advisory lock, create the
   * key row, and record the creation audit log.
   */
  async createWithActiveCapInTx(
    tx: Prisma.TransactionClient,
    input: CreateApiKeyRecordInput,
    maxActive: number = MAX_ACTIVE_API_KEYS
  ): Promise<ApiKeyMetadata> {
    const now = new Date();
    const keyId = uuidv4();
    const source: ApiKeySource = input.source ?? 'manual';

    await tx.$executeRaw`SELECT pg_advisory_xact_lock(CAST(${API_KEY_LOCK_NAMESPACE} AS integer), hashtext(${input.userId}))`;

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
        source,
        deviceInfo: input.deviceInfo
          ? (input.deviceInfo as Prisma.InputJsonValue)
          : Prisma.JsonNull,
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
          source,
          ...(input.deviceAuthId ? { deviceAuthId: input.deviceAuthId } : {}),
          expiresAt: created.expiresAt ? created.expiresAt.toISOString() : null,
        },
        severity: 'info',
      },
    });

    return mapApiKeyRow(created);
  }

  /**
   * Atomically enforce the active key cap per user inside a new Postgres
   * transaction serialized by a transaction-scoped advisory lock.
   */
  async createWithActiveCap(
    input: CreateApiKeyRecordInput,
    maxActive: number = MAX_ACTIVE_API_KEYS
  ): Promise<ApiKeyMetadata> {
    return this.prisma.$transaction(tx =>
      this.createWithActiveCapInTx(tx, input, maxActive)
    );
  }

  async countActiveByUser(userId: string): Promise<number> {
    const now = new Date();
    return this.prisma.apiKey.count({
      where: {
        userId,
        revokedAt: null,
        OR: [{ expiresAt: null }, { expiresAt: { gt: now } }],
      },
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
    const rows = await this.prisma.apiKey.findMany({
      where: { userId },
      orderBy: { createdAt: 'desc' },
      select: SAFE_METADATA_SELECT,
    });
    return rows.map(mapApiKeyRow);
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
    if (
      client.cliDeviceAuth &&
      typeof client.cliDeviceAuth.updateMany === 'function'
    ) {
      await client.cliDeviceAuth.updateMany({
        where: {
          userId,
          status: { in: ['pending', 'approved'] },
        },
        data: { status: 'denied' },
      });
    }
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
