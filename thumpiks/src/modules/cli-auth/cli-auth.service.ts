/**
 * RFC 8628 CLI Device Authorization Service (Track D2).
 *
 * Security invariants:
 * - Only SHA-256 `deviceCodeHash` is stored in Postgres (plaintext `device_code`
 *   is returned once from `startDeviceAuth` and never persisted).
 * - Browser approval NEVER mints or returns a plaintext `tpk_` key; the key is
 *   lazily minted inside the CLI's single-use atomic `approved -> consumed`
 *   transaction on `POST /api/auth/device/token`.
 * - Enforces RFC 8628 §3.5 `slow_down` (+5s backoff, updates `lastPolledAt`
 *   even on violation, denies after repeated abuse).
 */

import { Prisma, PrismaClient } from '@prisma/client';
import { v4 as uuidv4 } from 'uuid';
import { getPrisma } from '../../utils/prisma-factory';
import { logger } from '../../utils/logger';
import { resolveFrontendBaseUrl } from '../../utils/studio-url.util';
import {
  API_KEY_SCOPES,
  ApiKeyLimitError,
  ApiKeyService,
  MAX_ACTIVE_API_KEYS,
  getApiKeyService,
  type ApiKeyDeviceInfo,
} from '../api-keys';
import {
  buildCliDeviceInfo,
  buildCliDeviceName,
  generateDeviceCode,
  generateUserCode,
  hashDeviceCode,
  normalizeUserCode,
} from './cli-auth.crypto';

export const DEVICE_CODE_TTL_SECONDS = 600; // 10 minutes
export const DEFAULT_POLL_INTERVAL_SECONDS = 5;
export const SLOW_DOWN_INCREMENT_SECONDS = 5;
const MAX_SLOW_DOWN_VIOLATIONS = 10;
const MAX_CODE_COLLISION_RETRIES = 3;
const CLEANUP_INTERVAL_MS = 10 * 60 * 1000;
const EXPIRED_GRACE_MS = 60 * 1000;

export const DEFAULT_CLI_SCOPES: readonly string[] = [...API_KEY_SCOPES];

export interface StartDeviceAuthInput {
  os?: unknown;
  hostname?: unknown;
  cliVersion?: unknown;
}

export interface StartDeviceAuthResponse {
  device_code: string;
  user_code: string;
  verification_uri: string;
  verification_uri_complete: string;
  expires_in: number;
  interval: number;
}

export type InspectDeviceCodeResult =
  | { status: 'invalid_code' }
  | { status: 'invalid_or_expired' }
  | {
      status: 'pending';
      userCode: string;
      deviceName: string;
      deviceInfo: ApiKeyDeviceInfo | null;
      scopes: string[];
      expiresAt: string;
      activeKeyCount: number;
      maxActiveKeys: number;
    };

export type ApproveDeviceCodeResult =
  | { status: 'invalid_code' }
  | { status: 'invalid_or_expired' }
  | { status: 'key_limit_reached'; maxActiveKeys: number }
  | { status: 'approved'; deviceName: string; scopes: string[] };

export type DenyDeviceCodeResult =
  | { status: 'invalid_code' }
  | { status: 'invalid_or_expired' }
  | { status: 'denied' };

export interface PollDeviceTokenResponse {
  statusCode: number;
  body: Record<string, unknown>;
}

function isUniqueViolation(err: unknown): boolean {
  if (!err || typeof err !== 'object') return false;
  return (err as { code?: unknown }).code === 'P2002';
}

function parseStoredDeviceInfo(value: unknown): ApiKeyDeviceInfo | null {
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

export class CliAuthService {
  private readonly prisma: PrismaClient;
  private readonly apiKeyService: ApiKeyService;
  private lastCleanupAt = 0;

  constructor(prisma?: PrismaClient, apiKeyService?: ApiKeyService) {
    this.prisma = prisma ?? getPrisma();
    this.apiKeyService = apiKeyService ?? getApiKeyService();
  }

  private scheduleExpiredCleanup(now: Date): void {
    if (now.getTime() - this.lastCleanupAt < CLEANUP_INTERVAL_MS) {
      return;
    }
    this.lastCleanupAt = now.getTime();
    const cutoff = new Date(now.getTime() - EXPIRED_GRACE_MS);
    void this.prisma.cliDeviceAuth
      .deleteMany({ where: { expiresAt: { lt: cutoff } } })
      .catch(err => {
        logger.warn('Failed to prune expired CliDeviceAuth rows (non-fatal)', {
          error: err instanceof Error ? err.message : String(err),
        });
      });
  }

  async startDeviceAuth(
    input: StartDeviceAuthInput = {}
  ): Promise<StartDeviceAuthResponse> {
    const now = new Date();
    this.scheduleExpiredCleanup(now);

    const deviceInfo = buildCliDeviceInfo(input);
    const deviceName = buildCliDeviceName(deviceInfo);
    const deviceCode = generateDeviceCode();
    const expiresAt = new Date(now.getTime() + DEVICE_CODE_TTL_SECONDS * 1000);
    const hasDeviceInfo = Object.keys(deviceInfo).length > 0;

    let displayUserCode = '';
    for (let attempt = 1; attempt <= MAX_CODE_COLLISION_RETRIES; attempt += 1) {
      const userCode = generateUserCode();
      try {
        await this.prisma.cliDeviceAuth.create({
          data: {
            id: uuidv4(),
            deviceCodeHash: deviceCode.hash,
            userCodeNormalized: userCode.normalized,
            userCodeDisplay: userCode.display,
            status: 'pending',
            scopes: [...DEFAULT_CLI_SCOPES],
            deviceName,
            deviceInfo: hasDeviceInfo
              ? (deviceInfo as Prisma.InputJsonValue)
              : Prisma.JsonNull,
            intervalSeconds: DEFAULT_POLL_INTERVAL_SECONDS,
            expiresAt,
          },
          select: { id: true },
        });
        displayUserCode = userCode.display;
        break;
      } catch (err) {
        if (isUniqueViolation(err) && attempt < MAX_CODE_COLLISION_RETRIES) {
          continue;
        }
        throw err;
      }
    }

    const baseUrl = resolveFrontendBaseUrl().replace(/\/+$/, '');
    const verificationUri = `${baseUrl}/cli/authorize`;
    const verificationUriComplete = `${verificationUri}?user_code=${encodeURIComponent(displayUserCode)}`;

    return {
      device_code: deviceCode.plaintext,
      user_code: displayUserCode,
      verification_uri: verificationUri,
      verification_uri_complete: verificationUriComplete,
      expires_in: DEVICE_CODE_TTL_SECONDS,
      interval: DEFAULT_POLL_INTERVAL_SECONDS,
    };
  }

  async inspectPendingUserCode(
    userId: string,
    rawUserCode: unknown
  ): Promise<InspectDeviceCodeResult> {
    const normalized = normalizeUserCode(rawUserCode);
    if (!normalized) {
      return { status: 'invalid_code' };
    }

    const now = new Date();
    const row = await this.prisma.cliDeviceAuth.findUnique({
      where: { userCodeNormalized: normalized },
      select: {
        userCodeDisplay: true,
        status: true,
        deviceName: true,
        deviceInfo: true,
        scopes: true,
        expiresAt: true,
      },
    });

    if (row?.status !== 'pending' || row.expiresAt.getTime() <= now.getTime()) {
      return { status: 'invalid_or_expired' };
    }

    const activeKeyCount = await this.apiKeyService.countActiveApiKeys(userId);
    return {
      status: 'pending',
      userCode: row.userCodeDisplay,
      deviceName: row.deviceName,
      deviceInfo: parseStoredDeviceInfo(row.deviceInfo),
      scopes: row.scopes,
      expiresAt: row.expiresAt.toISOString(),
      activeKeyCount,
      maxActiveKeys: MAX_ACTIVE_API_KEYS,
    };
  }

  async approveUserCode(
    userId: string,
    rawUserCode: unknown
  ): Promise<ApproveDeviceCodeResult> {
    const normalized = normalizeUserCode(rawUserCode);
    if (!normalized) {
      return { status: 'invalid_code' };
    }

    const activeKeyCount = await this.apiKeyService.countActiveApiKeys(userId);
    if (activeKeyCount >= MAX_ACTIVE_API_KEYS) {
      return {
        status: 'key_limit_reached',
        maxActiveKeys: MAX_ACTIVE_API_KEYS,
      };
    }

    const now = new Date();
    return this.prisma.$transaction(async tx => {
      const updated = await tx.cliDeviceAuth.updateMany({
        where: {
          userCodeNormalized: normalized,
          status: 'pending',
          expiresAt: { gt: now },
        },
        data: {
          status: 'approved',
          userId,
          approvedAt: now,
        },
      });

      if (updated.count !== 1) {
        return { status: 'invalid_or_expired' as const };
      }

      const row = await tx.cliDeviceAuth.findUnique({
        where: { userCodeNormalized: normalized },
        select: { id: true, deviceName: true, scopes: true },
      });

      await tx.auditLog.create({
        data: {
          id: uuidv4(),
          userId,
          action: 'CLI_DEVICE_AUTH_APPROVED',
          resource: 'CLI_DEVICE_AUTH',
          ...(row?.id ? { resourceId: row.id } : {}),
          details: {
            userCodePrefix: normalized.slice(0, 4),
            deviceName: row?.deviceName ?? 'ThumPiks CLI',
            scopes: row?.scopes ?? [...DEFAULT_CLI_SCOPES],
          },
          severity: 'info',
        },
      });

      return {
        status: 'approved' as const,
        deviceName: row?.deviceName ?? 'ThumPiks CLI',
        scopes: row?.scopes ?? [...DEFAULT_CLI_SCOPES],
      };
    });
  }

  async denyUserCode(
    userId: string,
    rawUserCode: unknown
  ): Promise<DenyDeviceCodeResult> {
    const normalized = normalizeUserCode(rawUserCode);
    if (!normalized) {
      return { status: 'invalid_code' };
    }

    const now = new Date();
    return this.prisma.$transaction(async tx => {
      const updated = await tx.cliDeviceAuth.updateMany({
        where: {
          userCodeNormalized: normalized,
          status: 'pending',
          expiresAt: { gt: now },
        },
        data: {
          status: 'denied',
        },
      });

      if (updated.count !== 1) {
        return { status: 'invalid_or_expired' as const };
      }

      const row = await tx.cliDeviceAuth.findUnique({
        where: { userCodeNormalized: normalized },
        select: { id: true, deviceName: true },
      });

      await tx.auditLog.create({
        data: {
          id: uuidv4(),
          userId,
          action: 'CLI_DEVICE_AUTH_DENIED',
          resource: 'CLI_DEVICE_AUTH',
          ...(row?.id ? { resourceId: row.id } : {}),
          details: {
            userCodePrefix: normalized.slice(0, 4),
            ...(row?.deviceName ? { deviceName: row.deviceName } : {}),
          },
          severity: 'info',
        },
      });

      return { status: 'denied' as const };
    });
  }

  async pollDeviceToken(
    rawDeviceCode: unknown
  ): Promise<PollDeviceTokenResponse> {
    if (
      typeof rawDeviceCode !== 'string' ||
      rawDeviceCode.length < 20 ||
      rawDeviceCode.length > 256
    ) {
      return {
        statusCode: 400,
        body: {
          error: 'invalid_grant',
          error_description: 'Invalid device code',
        },
      };
    }

    const now = new Date();
    const deviceCodeHash = hashDeviceCode(rawDeviceCode);
    const row = await this.prisma.cliDeviceAuth.findUnique({
      where: { deviceCodeHash },
      select: {
        id: true,
        status: true,
        userId: true,
        scopes: true,
        deviceName: true,
        deviceInfo: true,
        intervalSeconds: true,
        lastPolledAt: true,
        slowDownCount: true,
        expiresAt: true,
      },
    });

    if (!row) {
      return {
        statusCode: 400,
        body: {
          error: 'invalid_grant',
          error_description: 'Invalid device code',
        },
      };
    }

    if (row.expiresAt.getTime() <= now.getTime()) {
      return {
        statusCode: 400,
        body: {
          error: 'expired_token',
          error_description: 'Device authorization code has expired',
        },
      };
    }

    if (row.status === 'denied') {
      return {
        statusCode: 400,
        body: {
          error: 'access_denied',
          error_description: 'Authorization request was denied',
        },
      };
    }

    if (row.status === 'consumed') {
      return {
        statusCode: 400,
        body: {
          error: 'invalid_grant',
          error_description: 'Device code has already been used',
        },
      };
    }

    // RFC 8628 §3.5 slow_down enforcement using atomic DB increments so
    // concurrent rapid polls cannot overwrite each other's violation counters.
    if (
      row.lastPolledAt &&
      now.getTime() - row.lastPolledAt.getTime() < row.intervalSeconds * 1000
    ) {
      const updated = await this.prisma.cliDeviceAuth.update({
        where: { id: row.id },
        data: {
          lastPolledAt: now,
          intervalSeconds: { increment: SLOW_DOWN_INCREMENT_SECONDS },
          slowDownCount: { increment: 1 },
        },
        select: { intervalSeconds: true, slowDownCount: true },
      });

      if (updated.slowDownCount >= MAX_SLOW_DOWN_VIOLATIONS) {
        await this.prisma.cliDeviceAuth.updateMany({
          where: { id: row.id, status: { in: ['pending', 'approved'] } },
          data: { status: 'denied' },
        });
        return {
          statusCode: 400,
          body: {
            error: 'access_denied',
            error_description: 'Too many rapid polling attempts',
          },
        };
      }

      return {
        statusCode: 400,
        body: {
          error: 'slow_down',
          error_description: 'Polling too frequently',
          interval: updated.intervalSeconds,
        },
      };
    }

    if (row.status === 'pending') {
      await this.prisma.cliDeviceAuth.updateMany({
        where: { id: row.id, status: 'pending' },
        data: { lastPolledAt: now },
      });
      return {
        statusCode: 400,
        body: {
          error: 'authorization_pending',
          error_description: 'Waiting for user approval in browser',
        },
      };
    }

    if (row.status === 'approved' && row.userId) {
      const approvedUserId = row.userId;
      const parsedDeviceInfo = parseStoredDeviceInfo(row.deviceInfo);

      try {
        const exchange = await this.prisma.$transaction(async tx => {
          const txNow = new Date();
          if (row.expiresAt.getTime() <= txNow.getTime()) {
            return { kind: 'expired' as const };
          }

          const owner = await tx.user.findUnique({
            where: { id: approvedUserId },
            select: { id: true, email: true, name: true, isActive: true },
          });

          if (!owner || owner.isActive === false) {
            await tx.cliDeviceAuth.updateMany({
              where: { id: row.id, status: { in: ['pending', 'approved'] } },
              data: { status: 'denied', lastPolledAt: txNow },
            });
            return { kind: 'inactive_account' as const };
          }

          const consumed = await tx.cliDeviceAuth.updateMany({
            where: {
              id: row.id,
              status: 'approved',
              expiresAt: { gt: txNow },
            },
            data: {
              status: 'consumed',
              consumedAt: txNow,
              lastPolledAt: txNow,
            },
          });

          if (consumed.count !== 1) {
            return { kind: 'already_used' as const };
          }

          const created = await this.apiKeyService.createApiKeyInTx(
            tx,
            approvedUserId,
            {
              name: row.deviceName,
              scopes: row.scopes,
              expiresAt: null,
              source: 'cli_device',
              deviceInfo: parsedDeviceInfo,
              deviceAuthId: row.id,
            }
          );

          await tx.cliDeviceAuth.update({
            where: { id: row.id },
            data: { apiKeyId: created.id },
          });

          return { kind: 'ok' as const, created, owner };
        });

        if (exchange.kind === 'expired') {
          return {
            statusCode: 400,
            body: {
              error: 'expired_token',
              error_description: 'Device authorization code has expired',
            },
          };
        }

        if (exchange.kind === 'inactive_account') {
          return {
            statusCode: 400,
            body: {
              error: 'access_denied',
              error_description: 'Account is inactive',
            },
          };
        }

        if (exchange.kind === 'already_used') {
          return {
            statusCode: 400,
            body: {
              error: 'invalid_grant',
              error_description: 'Device code has already been used',
            },
          };
        }

        const { created, owner } = exchange;
        return {
          statusCode: 200,
          body: {
            access_token: created.plaintext,
            token_type: 'Bearer',
            apiKey: {
              id: created.id,
              name: created.name,
              keyPrefix: created.keyPrefix,
              scopes: created.scopes,
              source: created.source,
              deviceInfo: created.deviceInfo,
              expiresAt: created.expiresAt,
              createdAt: created.createdAt,
            },
            user: {
              id: owner.id,
              email: owner.email,
              ...(owner.name !== null ? { name: owner.name } : {}),
            },
          },
        };
      } catch (err) {
        if (err instanceof ApiKeyLimitError) {
          // Keep status='approved' (retryable) so revoking an unused key lets
          // this device code complete instead of permanently stranding the login.
          // Prisma rolls back the transaction on throw, so the row is still 'approved'.
          await this.prisma.cliDeviceAuth.updateMany({
            where: { id: row.id, status: 'approved' },
            data: { lastPolledAt: now },
          });
          return {
            statusCode: 400,
            body: {
              error: 'key_limit_exceeded',
              error_description: `Maximum of ${MAX_ACTIVE_API_KEYS} active API keys reached. Revoke an unused key in Account Settings and retry.`,
            },
          };
        }
        throw err;
      }
    }

    return {
      statusCode: 400,
      body: {
        error: 'invalid_grant',
        error_description: 'Invalid device code state',
      },
    };
  }
}

let sharedCliAuthService: CliAuthService | null = null;
export function getCliAuthService(): CliAuthService {
  if (!sharedCliAuthService) {
    sharedCliAuthService = new CliAuthService();
  }
  return sharedCliAuthService;
}
