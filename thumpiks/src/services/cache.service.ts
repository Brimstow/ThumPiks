import crypto from 'crypto';
import Redis from 'ioredis';
import { LRUCache } from 'lru-cache';
import { logger } from '../utils/logger';
import {
  DEFAULT_CONNECT_TIMEOUT_MS,
  getFailFastRedisOptions,
} from '../config/redis.config';

const CACHE_REDIS_MAX_RETRIES = 1;
const CACHE_COMMAND_TIMEOUT_MS = 500;
const REDIS_QUIT_TIMEOUT_MS = 2000;
const RETRY_BASE_MS = 50;
const RETRY_MAX_EXPONENT = 8;
const RETRY_MAX_DELAY_MS = 10_000;
const RETRY_JITTER_MS = 250;

export const MAX_CACHE_VALUE_BYTES = 256 * 1024; // 256 KB big-key shield

const DEFAULT_MAX_CACHE_ENTRIES = 10_000;
const CAPACITY_WARNING_THRESHOLD = 0.8;
const MILLISECONDS_PER_SECOND = 1000;

export interface CacheHealthStatus {
  enabled: boolean;
  backend: 'redis' | 'memory-fallback' | 'disabled';
  status: 'healthy' | 'degraded' | 'disabled';
  redisStatus: string | null;
}

function isCacheEnabled(): boolean {
  if (process.env.ENABLE_CACHE === 'false') {
    return false;
  }
  if (process.env.ENABLE_CACHE === 'true') {
    return true;
  }
  if (process.env.NODE_ENV === 'test' || Boolean(process.env.JEST_WORKER_ID)) {
    return true;
  }
  return false;
}

// lru-cache requires V extends {}; this alias satisfies the constraint for any non-undefined value
// eslint-disable-next-line @typescript-eslint/no-empty-object-type, @typescript-eslint/consistent-type-definitions
type CacheValue = {};

export class CacheService {
  private static instance: CacheService;
  private redis: Redis | null = null;
  private inMemoryCache!: LRUCache<string, CacheValue>;
  private counterCache!: LRUCache<string, number>;
  private isRedisAvailable = false;
  private enabled: boolean;
  private capacityWarningLogged = false;
  private inflightRequests = new Map<string, Promise<unknown>>();
  private pendingVersionBumps = new Map<
    string,
    { value: string; ttlSeconds: number }
  >();
  private readonly maxPendingVersionBumps = 5000;
  private pendingVersionOverflow = false;
  private isReconcilingVersions = false;

  private constructor() {
    this.enabled = isCacheEnabled();
    const maxEntries = parseInt(
      process.env.MAX_CACHE_ENTRIES ?? String(DEFAULT_MAX_CACHE_ENTRIES)
    );
    this.inMemoryCache = new LRUCache<string, CacheValue>({
      max: maxEntries,
      noDisposeOnSet: true,
      dispose: (_value, key, reason) => {
        if (reason === 'evict') {
          logger.warn('Cache entry evicted due to capacity', { key });
        }
      },
    });
    // Operational counters stay active even when ENABLE_CACHE is false
    this.counterCache = new LRUCache<string, number>({
      max: DEFAULT_MAX_CACHE_ENTRIES,
      noDisposeOnSet: true,
    });

    if (!this.enabled) {
      logger.info('Cache disabled (ENABLE_CACHE is not true)');
      return;
    }

    // Skip Redis connection in test environment
    if (process.env.NODE_ENV === 'test' || process.env.JEST_WORKER_ID) {
      logger.info('Test environment detected - using in-memory cache only');
      return;
    }

    // Connect eagerly in background (never lazyConnect: true without .connect())
    this.initializeRedis();
  }

  isEnabled(): boolean {
    return this.enabled;
  }

  private initializeRedis() {
    const redisConfig = getFailFastRedisOptions({
      maxRetriesPerRequest: CACHE_REDIS_MAX_RETRIES,
      lazyConnect: false,
      connectTimeout: DEFAULT_CONNECT_TIMEOUT_MS,
      commandTimeout: CACHE_COMMAND_TIMEOUT_MS,
    });

    this.redis = new Redis({
      ...redisConfig,
      retryStrategy: (times: number) =>
        Math.min(
          RETRY_BASE_MS * 2 ** Math.min(times, RETRY_MAX_EXPONENT),
          RETRY_MAX_DELAY_MS
        ) + Math.floor(Math.random() * RETRY_JITTER_MS),
    });

    // Handle connection events — only mark available on 'ready' (after AUTH/SELECT/LOADING),
    // never on 'connect', to avoid synchronous rejections with enableOfflineQueue: false.
    this.redis.on('ready', () => {
      logger.info('Redis ready - using Redis cache');
      this.isRedisAvailable = true;
      void this.reconcilePendingVersions();
    });

    this.redis.on('error', _error => {
      if (!this.isRedisAvailable) {
        // Only log once when initially failing
        logger.info('Redis unavailable - falling back to in-memory cache');
      }
      this.isRedisAvailable = false;
    });

    this.redis.on('reconnecting', () => {
      this.isRedisAvailable = false;
    });

    this.redis.on('close', () => {
      logger.info('Redis connection closed - using in-memory cache');
      this.isRedisAvailable = false;
    });

    this.redis.on('end', () => {
      this.isRedisAvailable = false;
    });
  }

  private canUseRedis(): boolean {
    return (
      this.enabled &&
      this.redis !== null &&
      this.isRedisAvailable &&
      (this.redis.status === undefined || this.redis.status === 'ready')
    );
  }

  /**
   * Public read-only readiness check for shared Redis quota/rate-limit stores.
   */
  isRedisReady(): boolean {
    return this.canUseRedis();
  }

  static getInstance(): CacheService {
    if (!CacheService.instance) {
      CacheService.instance = new CacheService();
    }
    return CacheService.instance;
  }

  /**
   * Get cached data - tries Redis first, falls back to in-memory
   */
  async get<T>(key: string): Promise<T | null> {
    if (!this.enabled) {
      return null;
    }

    // Never serve stale pre-outage Redis version tokens while a local bump awaits flush
    if (this.pendingVersionBumps.has(key)) {
      const localValue = this.inMemoryCache.get(key);
      return localValue === undefined ? null : (localValue as T);
    }

    let result: T | null = null;
    let source: 'redis' | 'memory' = 'memory';

    // Try Redis first (production-like)
    if (this.canUseRedis()) {
      try {
        const data = await this.redis!.get(key);
        if (data) {
          result = JSON.parse(data);
          source = 'redis';
        }
        // Log cache event at debug to avoid flooding prod logs
        logger.debug('cache', {
          category: 'cache',
          operation: 'get',
          key,
          hit: result !== null,
          source,
        });
        return result;
      } catch {
        // Redis failed, fall back to in-memory
        this.isRedisAvailable = false;
      }
    }

    // Use in-memory cache as fallback
    const value = this.inMemoryCache.get(key);
    result = value === undefined ? null : (value as T);
    logger.debug('cache', {
      category: 'cache',
      operation: 'get',
      key,
      hit: result !== null,
      source,
    });
    return result;
  }

  /**
   * Set cached data with TTL. Writes ONLY to Redis when connected (avoiding
   * duplicate heap copies), falling back to in-memory LRU when Redis is down.
   * Refuses payloads larger than MAX_CACHE_VALUE_BYTES to protect shared Redis.
   */
  async set(
    key: string,
    value: unknown,
    ttlSeconds = CacheTTL.MEDIUM
  ): Promise<void> {
    if (!this.enabled || value === undefined) {
      return;
    }

    let serialized: string | null = null;
    try {
      serialized = JSON.stringify(value);
      const byteLength = Buffer.byteLength(serialized, 'utf8');
      if (byteLength > MAX_CACHE_VALUE_BYTES) {
        logger.warn('Skipping cache write for oversized payload', {
          category: 'cache',
          key,
          byteLength,
          maxBytes: MAX_CACHE_VALUE_BYTES,
        });
        return;
      }
    } catch {
      // Non-serializable values (e.g. circular refs) skip Redis and use in-memory fallback
      serialized = null;
    }

    // Try Redis first (production-like); skip in-memory copy when Redis succeeds
    if (serialized !== null && this.canUseRedis()) {
      try {
        await this.redis!.setex(key, ttlSeconds, serialized);
        return;
      } catch {
        // Redis failed, mark as unavailable and fall back to in-memory
        this.isRedisAvailable = false;
      }
    }

    // In-memory fallback
    this.inMemoryCache.set(key, value as CacheValue, {
      ttl: ttlSeconds > 0 ? ttlSeconds * MILLISECONDS_PER_SECOND : 0,
    });

    // Capacity warning (log once per crossing)
    const ratio = this.inMemoryCache.size / this.inMemoryCache.max;
    if (ratio >= CAPACITY_WARNING_THRESHOLD && !this.capacityWarningLogged) {
      logger.warn('In-memory cache near capacity', {
        size: this.inMemoryCache.size,
        max: this.inMemoryCache.max,
        percentage: Math.round(ratio * 100),
      });
      this.capacityWarningLogged = true;
    } else if (ratio < CAPACITY_WARNING_THRESHOLD) {
      this.capacityWarningLogged = false;
    }
  }

  /**
   * Atomically set a key only if it does not already exist (Redis `SET EX NX`).
   * Returns `true` if this caller wrote the key, `false` if it already existed.
   */
  async setIfNotExists(
    key: string,
    value: unknown,
    ttlSeconds = CacheTTL.MEDIUM
  ): Promise<boolean> {
    if (!this.enabled || value === undefined) {
      return false;
    }

    let serialized: string | null = null;
    try {
      serialized = JSON.stringify(value);
      const byteLength = Buffer.byteLength(serialized, 'utf8');
      if (byteLength > MAX_CACHE_VALUE_BYTES) {
        logger.warn('Skipping cache NX write for oversized payload', {
          category: 'cache',
          key,
          byteLength,
          maxBytes: MAX_CACHE_VALUE_BYTES,
        });
        return false;
      }
    } catch {
      serialized = null;
    }

    if (serialized !== null && this.canUseRedis()) {
      try {
        const res = await this.redis!.set(
          key,
          serialized,
          'EX',
          ttlSeconds,
          'NX'
        );
        return res === 'OK';
      } catch {
        this.isRedisAvailable = false;
      }
    }

    // In-memory fallback (single-threaded Node = atomic check-and-set)
    if (this.inMemoryCache.has(key)) {
      return false;
    }
    this.inMemoryCache.set(key, value as CacheValue, {
      ttl: ttlSeconds > 0 ? ttlSeconds * MILLISECONDS_PER_SECOND : 0,
    });
    return true;
  }

  /**
   * Write a cache version token and track it locally if Redis is unavailable
   * or reconciling so bumped versions are never lost across reconnects.
   */
  async setVersionToken(
    key: string,
    value: string,
    ttlSeconds: number
  ): Promise<void> {
    if (!this.enabled) {
      return;
    }

    if (!this.isReconcilingVersions && this.canUseRedis()) {
      try {
        await this.redis!.setex(key, ttlSeconds, JSON.stringify(value));
        this.pendingVersionBumps.delete(key);
        return;
      } catch {
        this.isRedisAvailable = false;
      }
    }

    this.inMemoryCache.set(key, value as CacheValue, {
      ttl: ttlSeconds > 0 ? ttlSeconds * MILLISECONDS_PER_SECOND : 0,
    });
    if (
      this.pendingVersionBumps.has(key) ||
      this.pendingVersionBumps.size < this.maxPendingVersionBumps
    ) {
      this.pendingVersionBumps.set(key, { value, ttlSeconds });
    } else {
      this.pendingVersionOverflow = true;
    }
  }

  /**
   * Reconcile version tokens bumped while Redis was unavailable and discard
   * stale non-version fallback entries from the local LRU cache.
   */
  async reconcilePendingVersions(): Promise<void> {
    if (this.isReconcilingVersions || !this.canUseRedis()) {
      return;
    }

    this.isReconcilingVersions = true;
    try {
      const entries = Array.from(this.pendingVersionBumps.entries());

      const staleKeys: string[] = [];
      for (const key of this.inMemoryCache.keys()) {
        if (!this.pendingVersionBumps.has(key)) {
          staleKeys.push(key);
        }
      }
      for (const key of staleKeys) {
        this.inMemoryCache.delete(key);
      }

      if (this.pendingVersionOverflow) {
        logger.warn(
          'Pending cache version bump overflow during Redis outage; clearing version keys on reconnect'
        );
        try {
          await this.scanAndDelete(this.redis!, 'cache:v:*');
          this.pendingVersionOverflow = false;
        } catch (error) {
          logger.warn('Failed to clear Redis version keys after overflow', {
            error: error instanceof Error ? error.message : String(error),
          });
        }
      }

      for (const [key, entry] of entries) {
        try {
          const freshToken = `${Date.now().toString(36)}-${crypto.randomUUID().slice(0, 8)}`;
          await this.redis!.setex(
            key,
            entry.ttlSeconds,
            JSON.stringify(freshToken)
          );
          if (this.pendingVersionBumps.get(key)?.value === entry.value) {
            this.pendingVersionBumps.delete(key);
            this.inMemoryCache.delete(key);
          }
        } catch (error) {
          logger.warn('Failed to reconcile pending cache version token', {
            key,
            error: error instanceof Error ? error.message : String(error),
          });
        }
      }

      if (this.pendingVersionBumps.size === 0) {
        this.pendingVersionOverflow = false;
      }
    } finally {
      this.isReconcilingVersions = false;
    }
  }

  /**
   * Delete cached data using non-blocking UNLINK when supported.
   */
  async del(key: string): Promise<void> {
    if (!this.enabled) {
      return;
    }

    // Delete from Redis if available
    if (this.canUseRedis()) {
      try {
        if (typeof this.redis!.unlink === 'function') {
          await this.redis!.unlink(key);
        } else {
          await this.redis!.del(key);
        }
      } catch (error) {
        logger.warn('Cache del error', {
          key,
          error: error instanceof Error ? error.message : String(error),
        });
      }
    }

    // Also delete from in-memory cache
    this.inMemoryCache.delete(key);
  }

  /**
   * Delete multiple keys by pattern (glob-style: * matches any characters)
   * Works with BOTH Redis and in-memory cache.
   */
  async delPattern(pattern: string): Promise<void> {
    if (!this.enabled) {
      return;
    }

    // 1. Clear from Redis if available (using non-blocking SCAN + UNLINK)
    if (this.canUseRedis()) {
      try {
        await this.scanAndDelete(this.redis!, pattern);
      } catch (error) {
        logger.warn('Cache delPattern error', {
          pattern,
          error: error instanceof Error ? error.message : String(error),
        });
      }
    }

    // 2. Always clear matching keys from in-memory cache
    //    Convert glob pattern (e.g. "api:*:/:*") to a RegExp
    const regexStr =
      '^' +
      pattern.replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*') +
      '$';
    const regex = new RegExp(regexStr);
    const keysToDelete: string[] = [];
    for (const key of this.inMemoryCache.keys()) {
      if (regex.test(key)) keysToDelete.push(key);
    }
    for (const key of keysToDelete) {
      this.inMemoryCache.delete(key);
    }
  }

  private async scanAndDelete(redis: Redis, pattern: string): Promise<void> {
    let cursor = '0';
    do {
      const [nextCursor, keys] = await redis.scan(
        cursor,
        'MATCH',
        pattern,
        'COUNT',
        100
      );
      cursor = nextCursor;
      if (keys.length > 0) {
        if (typeof redis.unlink === 'function') {
          await redis.unlink(...keys);
        } else {
          await redis.del(...keys);
        }
      }
    } while (cursor !== '0');
  }

  /**
   * Check if key exists
   */
  async exists(key: string): Promise<boolean> {
    if (!this.enabled) {
      return false;
    }

    if (this.canUseRedis()) {
      try {
        return (await this.redis!.exists(key)) === 1;
      } catch (error) {
        logger.warn('Cache exists error', {
          key,
          error: error instanceof Error ? error.message : String(error),
        });
        this.isRedisAvailable = false;
      }
    }

    // In-memory fallback (has() respects TTL in lru-cache)
    return this.inMemoryCache.has(key);
  }

  /**
   * Get or set cached data (cache-aside pattern with singleflight).
   * Prevents cache stampede: if multiple callers miss the same key
   * concurrently, only one invokes fetchFunction; the rest await
   * the same in-flight promise.
   */
  async getOrSet<T>(
    key: string,
    fetchFunction: () => Promise<T>,
    ttlSeconds = CacheTTL.MEDIUM
  ): Promise<T> {
    if (!this.enabled) {
      return fetchFunction();
    }

    const cached = await this.get<T>(key);
    if (cached !== null) {
      return cached;
    }

    // Singleflight: deduplicate concurrent fetches for the same key
    const inflight = this.inflightRequests.get(key);
    if (inflight) {
      return inflight as Promise<T>;
    }

    const promise = fetchFunction()
      .then(async data => {
        // Add ±10% jitter to TTL to stagger expiration across keys
        const jitter = Math.floor(ttlSeconds * 0.1 * (Math.random() * 2 - 1));
        await this.set(key, data, ttlSeconds + jitter);
        return data;
      })
      .finally(() => {
        this.inflightRequests.delete(key);
      });

    this.inflightRequests.set(key, promise);
    return promise;
  }

  /**
   * Read an operational counter (for rate limiting).
   * Intentionally bypasses `ENABLE_CACHE` so toggling optional response caching
   * off never disables plan or abuse-control limits.
   */
  async getCounter(key: string): Promise<number> {
    if (this.canUseRedis()) {
      try {
        const raw = await this.redis!.get(key);
        if (raw === null) {
          return 0;
        }
        const parsed = Number.parseInt(raw, 10);
        return Number.isFinite(parsed) && parsed >= 0 ? parsed : 0;
      } catch (error) {
        logger.warn('Cache getCounter error', {
          key,
          error: error instanceof Error ? error.message : String(error),
        });
        this.isRedisAvailable = false;
      }
    }

    const value = this.counterCache.get(key);
    return typeof value === 'number' && Number.isFinite(value) ? value : 0;
  }

  /**
   * Increment an operational counter (for rate limiting).
   * Intentionally bypasses `ENABLE_CACHE` so counters remain enforced.
   */
  async increment(
    key: string,
    ttlSeconds = CacheTTL.VERY_LONG
  ): Promise<number> {
    if (this.canUseRedis()) {
      try {
        const count = await this.redis!.incr(key);
        if (count === 1) {
          await this.redis!.expire(key, ttlSeconds);
        }
        return count;
      } catch (error) {
        logger.warn('Cache increment error', {
          key,
          error: error instanceof Error ? error.message : String(error),
        });
        this.isRedisAvailable = false;
      }
    }

    // In-memory fallback (single-threaded Node = inherently atomic)
    const current = this.counterCache.get(key) ?? 0;
    const next = current + 1;
    const remainingTtl = this.counterCache.getRemainingTTL(key);
    const ttlMs =
      remainingTtl > 0 ? remainingTtl : ttlSeconds * MILLISECONDS_PER_SECOND;
    this.counterCache.set(key, next, { ttl: ttlMs });
    return next;
  }

  /**
   * Honest cache backend status distinguishing Redis-ready, memory-fallback
   * (degraded), and disabled (ENABLE_CACHE !== 'true').
   */
  async getHealthStatus(): Promise<CacheHealthStatus> {
    if (!this.enabled) {
      return {
        enabled: false,
        backend: 'disabled',
        status: 'disabled',
        redisStatus: null,
      };
    }

    if (this.canUseRedis()) {
      try {
        await this.redis!.ping();
        return {
          enabled: true,
          backend: 'redis',
          status: 'healthy',
          redisStatus: this.redis!.status ?? 'ready',
        };
      } catch {
        this.isRedisAvailable = false;
      }
    }

    return {
      enabled: true,
      backend: 'memory-fallback',
      status: 'degraded',
      redisStatus: this.redis?.status ?? 'unavailable',
    };
  }

  /**
   * Health check - returns true only when caching is enabled and active
   * (`healthy` or `degraded` memory-fallback). Returns false when disabled.
   */
  async healthCheck(): Promise<boolean> {
    const status = await this.getHealthStatus();
    return status.enabled && status.status !== 'disabled';
  }

  /**
   * Cleanup method for tests - clears in-memory entries, counters, and warning flags.
   */
  cleanup(): void {
    this.inMemoryCache.clear();
    this.counterCache.clear();
    this.capacityWarningLogged = false;
  }

  /**
   * Reset singleton instance (for testing only)
   */
  static resetInstance(): void {
    if (process.env.NODE_ENV === 'test' || process.env.JEST_WORKER_ID) {
      CacheService.instance = undefined as unknown as CacheService;
    }
  }

  /**
   * Close connection (for graceful shutdown).
   * Calls quit() only when status === 'ready'; otherwise calls disconnect()
   * directly so enableOfflineQueue: false never rejects on shutdown.
   */
  async disconnect(): Promise<void> {
    if (!this.redis) {
      return;
    }

    const client = this.redis;
    this.redis = null;
    this.isRedisAvailable = false;

    if (client.status !== 'ready') {
      client.disconnect();
      return;
    }

    try {
      await Promise.race([
        client.quit(),
        new Promise<never>((_resolve, reject) => {
          setTimeout(
            () => reject(new Error('Redis quit timeout')),
            REDIS_QUIT_TIMEOUT_MS
          ).unref();
        }),
      ]);
    } catch {
      client.disconnect();
    }
  }
}

// Cache key generators
export const CACHE_KEYS = {
  user: (userId: string) => `user:${userId}`,
  userProjects: (userId: string) => `user:${userId}:projects`,
  userThumbnails: (userId: string, page = 1) =>
    `user:${userId}:thumbnails:${page}`,
  project: (projectId: string) => `project:${projectId}`,
  thumbnail: (thumbnailId: string) => `thumbnail:${thumbnailId}`,
  analytics: (userId: string, period: string) =>
    `analytics:${userId}:${period}`,
  socialShares: (thumbnailId: string) => `social:${thumbnailId}`,
  rateLimit: (userId: string, action: string) =>
    `ratelimit:${userId}:${action}`,
};

// Cache TTL constants (in seconds)
const TTL_SHORT = 60; // 1 minute
const TTL_MEDIUM = 300; // 5 minutes
const TTL_LONG = 1800; // 30 minutes
const TTL_VERY_LONG = 3600; // 1 hour
const TTL_DAILY = 86400; // 24 hours

/* eslint-disable @typescript-eslint/naming-convention */
export const CacheTTL = {
  SHORT: TTL_SHORT,
  MEDIUM: TTL_MEDIUM,
  LONG: TTL_LONG,
  VERY_LONG: TTL_VERY_LONG,
  DAILY: TTL_DAILY,
};
/* eslint-enable @typescript-eslint/naming-convention */

// Re-export with backwards compatibility
// eslint-disable-next-line @typescript-eslint/naming-convention
export const CacheKeys = CACHE_KEYS;
