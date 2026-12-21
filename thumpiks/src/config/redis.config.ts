/**
 * Shared Redis Connection Configuration (Functional Core)
 *
 * Pure env-to-options parser and role-specific profile builders.
 * Zero I/O, zero `new Redis()` side effects — callers instantiate clients
 * and own lifecycle / graceful shutdown.
 *
 * Reads REDIS_URL (`redis://` or `rediss://`, e.g. Railway private network)
 * and falls back to REDIS_HOST / REDIS_PORT / REDIS_PASSWORD for local dev.
 */

export const DEFAULT_REDIS_PORT = 6379;
export const LOCAL_REDIS_PORT = 8520;
export const DEFAULT_CONNECT_TIMEOUT_MS = 3000;
export const DEFAULT_COMMAND_TIMEOUT_MS = 2000;
export const DEFAULT_FAIL_FAST_RETRIES = 1;

export interface RedisTlsOptions {
  servername: string;
}

export interface RedisBaseOptions {
  host: string;
  port: number;
  username?: string;
  password?: string;
  db?: number;
  family: 0;
  tls?: RedisTlsOptions;
}

export interface BullMQRedisOptions extends RedisBaseOptions {
  maxRetriesPerRequest: null;
}

export interface FailFastRedisOptions extends RedisBaseOptions {
  enableOfflineQueue: false;
  maxRetriesPerRequest: number;
  connectTimeout: number;
  commandTimeout?: number;
  lazyConnect?: boolean;
}

// Backwards-compatible alias for BullMQ queue callers
export type RedisConfig = BullMQRedisOptions;

function parseDbFromPathname(pathname: string): number | undefined {
  if (!pathname || pathname.length <= 1) {
    return undefined;
  }
  const dbStr = pathname.slice(1);
  if (!/^\d+$/.test(dbStr)) {
    return undefined;
  }
  const db = parseInt(dbStr, 10);
  return Number.isSafeInteger(db) && db >= 0 ? db : undefined;
}

function parseRedisUrl(redisUrl: string): RedisBaseOptions | null {
  if (!redisUrl.startsWith('redis://') && !redisUrl.startsWith('rediss://')) {
    return null;
  }

  try {
    const parsed = new URL(redisUrl);
    const host = parsed.hostname.replace(/^\[|\]$/g, '');
    if (!host) {
      return null;
    }

    const options: RedisBaseOptions = {
      host,
      port: parsed.port ? parseInt(parsed.port, 10) : DEFAULT_REDIS_PORT,
      family: 0, // Dual-stack IPv4/IPv6 for Railway *.railway.internal
    };

    if (parsed.username) {
      options.username = decodeURIComponent(parsed.username);
    }
    if (parsed.password) {
      options.password = decodeURIComponent(parsed.password);
    }

    const db = parseDbFromPathname(parsed.pathname);
    if (db !== undefined) {
      options.db = db;
    }

    if (parsed.protocol === 'rediss:') {
      options.tls = { servername: host };
    }

    return options;
  } catch {
    return null;
  }
}

/**
 * Parse Redis connection options from environment variables.
 * Prefers REDIS_URL; falls back to REDIS_HOST / REDIS_PORT / REDIS_PASSWORD.
 */
export function parseRedisBaseOptions(
  env: NodeJS.ProcessEnv = process.env
): RedisBaseOptions {
  if (env.REDIS_URL) {
    const fromUrl = parseRedisUrl(env.REDIS_URL);
    if (fromUrl) {
      return fromUrl;
    }
  }

  const portRaw = env.REDIS_PORT || String(LOCAL_REDIS_PORT);
  const parsedPort = parseInt(portRaw, 10);
  const options: RedisBaseOptions = {
    host: env.REDIS_HOST || 'localhost',
    port:
      Number.isInteger(parsedPort) && parsedPort > 0
        ? parsedPort
        : LOCAL_REDIS_PORT,
    family: 0,
  };

  if (env.REDIS_PASSWORD) {
    options.password = env.REDIS_PASSWORD;
  }

  return options;
}

/**
 * BullMQ Worker/QueueEvents profile.
 * BullMQ requires `maxRetriesPerRequest: null` for blocking commands
 * and warns against setting ioredis `keyPrefix`.
 */
export function getBullMQWorkerRedisOptions(
  env: NodeJS.ProcessEnv = process.env
): BullMQRedisOptions {
  return {
    ...parseRedisBaseOptions(env),
    maxRetriesPerRequest: null,
  };
}

/**
 * Backwards-compatible helper for BullMQ queue callers.
 */
export function getRedisConfig(
  env: NodeJS.ProcessEnv = process.env
): BullMQRedisOptions {
  return getBullMQWorkerRedisOptions(env);
}

/**
 * Fail-fast profile for HTTP-path clients (rate limiter, cache, sessions, monitoring).
 * Disables offline queue and bounds retries so Redis outages degrade cleanly
 * instead of hanging Express requests.
 */
export function getFailFastRedisOptions(
  overrides: Partial<FailFastRedisOptions> = {},
  env: NodeJS.ProcessEnv = process.env
): FailFastRedisOptions {
  return {
    ...parseRedisBaseOptions(env),
    enableOfflineQueue: false,
    maxRetriesPerRequest: DEFAULT_FAIL_FAST_RETRIES,
    connectTimeout: DEFAULT_CONNECT_TIMEOUT_MS,
    ...overrides,
  };
}

/**
 * Returns true when Redis is explicitly configured via REDIS_URL or REDIS_HOST.
 */
export function isRedisConfigured(
  env: NodeJS.ProcessEnv = process.env
): boolean {
  return Boolean(env.REDIS_URL || env.REDIS_HOST);
}
