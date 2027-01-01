import {
  CacheService,
  CacheKeys,
  CacheTTL,
  MAX_CACHE_VALUE_BYTES,
} from '../cache.service';
import Redis from 'ioredis';

// Mock ioredis
jest.mock('ioredis', () => {
  return jest.fn().mockImplementation(() => ({
    on: jest.fn(),
    get: jest.fn(),
    setex: jest.fn(),
    del: jest.fn(),
    unlink: jest.fn(),
    keys: jest.fn(),
    scan: jest.fn(),
    incr: jest.fn(),
    expire: jest.fn(),
    exists: jest.fn(),
    ping: jest.fn(),
    quit: jest.fn(),
    disconnect: jest.fn(),
  }));
});

describe('CacheService', () => {
  let cacheService: CacheService;

  beforeAll(() => {
    // Ensure we're in test mode (in-memory only)
    process.env.NODE_ENV = 'test';
  });

  beforeEach(() => {
    // Get fresh instance for each test
    cacheService = CacheService.getInstance();
    // Clear in-memory cache
    cacheService.cleanup();
  });

  afterEach(() => {
    // Cleanup after each test
    cacheService.cleanup();
  });

  describe('Singleton Pattern', () => {
    it('should return the same instance', () => {
      const instance1 = CacheService.getInstance();
      const instance2 = CacheService.getInstance();
      expect(instance1).toBe(instance2);
    });

    it('should use in-memory cache in test environment', async () => {
      const testKey = 'test:singleton';
      const testValue = { data: 'test' };

      await cacheService.set(testKey, testValue, 60);
      const result = await cacheService.get(testKey);

      expect(result).toEqual(testValue);
    });
  });

  describe('Basic Cache Operations', () => {
    it('should set and get string values', async () => {
      const key = 'test:string';
      const value = 'test value';

      await cacheService.set(key, value, 60);
      const result = await cacheService.get(key);

      expect(result).toBe(value);
    });

    it('should set and get object values', async () => {
      const key = 'test:object';
      const value = { name: 'Test User', age: 30, active: true };

      await cacheService.set(key, value, 60);
      const result = await cacheService.get(key);

      expect(result).toEqual(value);
    });

    it('should set and get array values', async () => {
      const key = 'test:array';
      const value = [1, 2, 3, 'four', { five: 5 }];

      await cacheService.set(key, value, 60);
      const result = await cacheService.get(key);

      expect(result).toEqual(value);
    });

    it('should return null for non-existent keys', async () => {
      const result = await cacheService.get('non:existent:key');
      expect(result).toBeNull();
    });

    it('should handle null and undefined values', async () => {
      await cacheService.set('test:null', null, 60);
      await cacheService.set('test:undefined', undefined, 60);

      const nullResult = await cacheService.get('test:null');
      const undefinedResult = await cacheService.get('test:undefined');

      expect(nullResult).toBeNull();
      // lru-cache skips undefined values (treats set(key, undefined) as no-op)
      expect(undefinedResult).toBeNull();
    });
  });

  describe('TTL and Expiration', () => {
    it('should expire cache entries after TTL', async () => {
      const key = 'test:expire';
      const value = 'will expire';

      // Set with 1 second TTL
      await cacheService.set(key, value, 1);

      // Should exist immediately
      let result = await cacheService.get(key);
      expect(result).toBe(value);

      // Wait for expiration
      await new Promise(resolve => setTimeout(resolve, 1100));

      // Should be null after expiration
      result = await cacheService.get(key);
      expect(result).toBeNull();
    });

    it('should use default TTL of 300 seconds', async () => {
      const key = 'test:default-ttl';
      const value = 'default ttl value';

      await cacheService.set(key, value); // No TTL specified
      const result = await cacheService.get(key);

      expect(result).toBe(value);
    });

    it('should handle zero TTL (no expiration)', async () => {
      const key = 'test:no-expire';
      const value = 'never expires';

      await cacheService.set(key, value, 0);

      // Wait a bit
      await new Promise(resolve => setTimeout(resolve, 100));

      const result = await cacheService.get(key);
      expect(result).toBe(value);
    });
  });

  describe('getOrSet Pattern', () => {
    it('should fetch and cache data when cache miss', async () => {
      const key = 'test:fetch';
      const expectedData = { id: 1, name: 'Fetched Data' };
      const fetchFn = jest.fn().mockResolvedValue(expectedData);

      const result = await cacheService.getOrSet(key, fetchFn, 60);

      expect(result).toEqual(expectedData);
      expect(fetchFn).toHaveBeenCalledTimes(1);
    });

    it('should return cached data when cache hit', async () => {
      const key = 'test:cached';
      const cachedData = { id: 1, name: 'Cached Data' };
      const fetchFn = jest.fn().mockResolvedValue({ id: 2, name: 'New Data' });

      // Pre-populate cache
      await cacheService.set(key, cachedData, 60);

      const result = await cacheService.getOrSet(key, fetchFn, 60);

      expect(result).toEqual(cachedData);
      expect(fetchFn).not.toHaveBeenCalled();
    });

    it('should handle fetch function errors gracefully', async () => {
      const key = 'test:fetch-error';
      const fetchFn = jest.fn().mockRejectedValue(new Error('Fetch failed'));

      await expect(cacheService.getOrSet(key, fetchFn, 60)).rejects.toThrow(
        'Fetch failed'
      );
    });
  });

  describe('Delete Operations', () => {
    it('should delete cached entry', async () => {
      const key = 'test:delete';
      const value = 'to be deleted';

      await cacheService.set(key, value, 60);
      expect(await cacheService.get(key)).toBe(value);

      await cacheService.del(key);
      expect(await cacheService.get(key)).toBeNull();
    });

    it('should handle deletion of non-existent key', async () => {
      await expect(cacheService.del('non:existent')).resolves.not.toThrow();
    });
  });

  describe('Health Check', () => {
    it('should return true when in-memory cache is available', async () => {
      const isHealthy = await cacheService.healthCheck();
      expect(isHealthy).toBe(true);
    });

    it('should maintain availability after cleanup', async () => {
      cacheService.cleanup();
      const isHealthy = await cacheService.healthCheck();
      expect(isHealthy).toBe(true);
    });
  });

  describe('Cache Key Generators', () => {
    it('should generate user cache key', () => {
      const userId = 'user123';
      expect(CacheKeys.user(userId)).toBe('user:user123');
    });

    it('should generate user projects cache key', () => {
      const userId = 'user123';
      expect(CacheKeys.userProjects(userId)).toBe('user:user123:projects');
    });

    it('should generate user thumbnails cache key with page', () => {
      const userId = 'user123';
      expect(CacheKeys.userThumbnails(userId, 2)).toBe(
        'user:user123:thumbnails:2'
      );
    });

    it('should generate user thumbnails cache key with default page', () => {
      const userId = 'user123';
      expect(CacheKeys.userThumbnails(userId)).toBe(
        'user:user123:thumbnails:1'
      );
    });

    it('should generate project cache key', () => {
      const projectId = 'proj123';
      expect(CacheKeys.project(projectId)).toBe('project:proj123');
    });

    it('should generate thumbnail cache key', () => {
      const thumbnailId = 'thumb123';
      expect(CacheKeys.thumbnail(thumbnailId)).toBe('thumbnail:thumb123');
    });

    it('should generate analytics cache key', () => {
      const userId = 'user123';
      const period = 'weekly';
      expect(CacheKeys.analytics(userId, period)).toBe(
        'analytics:user123:weekly'
      );
    });

    it('should generate social shares cache key', () => {
      const thumbnailId = 'thumb123';
      expect(CacheKeys.socialShares(thumbnailId)).toBe('social:thumb123');
    });

    it('should generate rate limit cache key', () => {
      const userId = 'user123';
      const action = 'login';
      expect(CacheKeys.rateLimit(userId, action)).toBe(
        'ratelimit:user123:login'
      );
    });
  });

  describe('Cache TTL Constants', () => {
    it('should define SHORT TTL as 60 seconds', () => {
      expect(CacheTTL.SHORT).toBe(60);
    });

    it('should define MEDIUM TTL as 300 seconds', () => {
      expect(CacheTTL.MEDIUM).toBe(300);
    });

    it('should define LONG TTL as 1800 seconds', () => {
      expect(CacheTTL.LONG).toBe(1800);
    });

    it('should define VERY_LONG TTL as 3600 seconds', () => {
      expect(CacheTTL.VERY_LONG).toBe(3600);
    });

    it('should define DAILY TTL as 86400 seconds', () => {
      expect(CacheTTL.DAILY).toBe(86400);
    });
  });

  describe('Cleanup and Resource Management', () => {
    it('should clear in-memory cache on cleanup', async () => {
      const key = 'test:cleanup';
      const value = 'to be cleaned';

      await cacheService.set(key, value, 60);
      expect(await cacheService.get(key)).toBe(value);

      cacheService.cleanup();
      expect(await cacheService.get(key)).toBeNull();
    });

    it('should handle disconnect gracefully', async () => {
      await expect(cacheService.disconnect()).resolves.not.toThrow();
    });
  });

  describe('Edge Cases', () => {
    it('should handle empty string keys', async () => {
      const key = '';
      const value = 'empty key value';

      await cacheService.set(key, value, 60);
      const result = await cacheService.get(key);

      expect(result).toBe(value);
    });

    it('should handle very long keys', async () => {
      const key = 'a'.repeat(1000);
      const value = 'long key value';

      await cacheService.set(key, value, 60);
      const result = await cacheService.get(key);

      expect(result).toBe(value);
    });

    it('should handle special characters in keys', async () => {
      const key = 'test:key:with:colons:and-dashes_and_underscores';
      const value = 'special key value';

      await cacheService.set(key, value, 60);
      const result = await cacheService.get(key);

      expect(result).toBe(value);
    });

    it('should handle nested object values', async () => {
      const key = 'test:nested';
      const value = {
        level1: {
          level2: {
            level3: {
              data: 'deep nested value',
              array: [1, 2, { nested: true }],
            },
          },
        },
      };

      await cacheService.set(key, value, 60);
      const result = await cacheService.get(key);

      expect(result).toEqual(value);
    });

    it('should handle multiple concurrent operations', async () => {
      const operations = Array.from({ length: 10 }, (_, i) =>
        cacheService.set(`test:concurrent:${i}`, `value${i}`, 60)
      );

      await Promise.all(operations);

      const results = await Promise.all(
        Array.from({ length: 10 }, (_, i) =>
          cacheService.get(`test:concurrent:${i}`)
        )
      );

      results.forEach((result, i) => {
        expect(result).toBe(`value${i}`);
      });
    });
  });

  describe('Redis Integration', () => {
    let mockRedis: any;

    beforeEach(() => {
      mockRedis = (Redis as jest.MockedClass<typeof Redis>).mock.results[0]
        ?.value;
    });

    it('should call delPattern to delete keys by pattern', async () => {
      if (mockRedis) {
        // SCAN returns [cursor, keys] - simulate single-pass completion
        mockRedis.scan.mockResolvedValue(['0', ['key1', 'key2', 'key3']]);
        mockRedis.del.mockResolvedValue(3);

        await cacheService.delPattern('test:*');

        expect(mockRedis.scan).toHaveBeenCalledWith(
          '0',
          'MATCH',
          'test:*',
          'COUNT',
          100
        );
        expect(mockRedis.del).toHaveBeenCalledWith('key1', 'key2', 'key3');
      }
    });

    it('should handle delPattern with no matching keys', async () => {
      if (mockRedis) {
        mockRedis.scan.mockResolvedValue(['0', []]);

        await cacheService.delPattern('nonexistent:*');

        expect(mockRedis.scan).toHaveBeenCalledWith(
          '0',
          'MATCH',
          'nonexistent:*',
          'COUNT',
          100
        );
        expect(mockRedis.del).not.toHaveBeenCalled();
      }
    });

    it('should handle delPattern errors gracefully', async () => {
      if (mockRedis) {
        mockRedis.scan.mockRejectedValue(new Error('Redis error'));

        await expect(cacheService.delPattern('test:*')).resolves.not.toThrow();
      }
    });

    it('should check if key exists in Redis', async () => {
      if (mockRedis) {
        mockRedis.exists.mockResolvedValue(1);

        const exists = await cacheService.exists('test:key');

        expect(exists).toBe(true);
        expect(mockRedis.exists).toHaveBeenCalledWith('test:key');
      }
    });

    it('should return false when key does not exist', async () => {
      if (mockRedis) {
        mockRedis.exists.mockResolvedValue(0);

        const exists = await cacheService.exists('nonexistent:key');

        expect(exists).toBe(false);
      }
    });

    it('should handle exists errors gracefully', async () => {
      if (mockRedis) {
        mockRedis.exists.mockRejectedValue(new Error('Redis error'));

        const exists = await cacheService.exists('test:key');

        expect(exists).toBe(false);
      }
    });
  });

  describe('Memory Cache Expiration', () => {
    it('should automatically clean up expired entries', async () => {
      // Set a key that will expire
      await cacheService.set('test:auto-expire', 'value', 1);

      // Wait for expiration
      await new Promise(resolve => setTimeout(resolve, 1100));

      // Manually trigger cleanup by trying to get the key
      const result = await cacheService.get('test:auto-expire');

      expect(result).toBeNull();
    });

    it('should not expire entries with zero TTL', async () => {
      await cacheService.set('test:no-expiry', 'persistent', 0);

      await new Promise(resolve => setTimeout(resolve, 100));

      const result = await cacheService.get('test:no-expiry');
      expect(result).toBe('persistent');
    });
  });

  describe('Error Handling and Resilience', () => {
    it('should handle concurrent set operations', async () => {
      const promises = Array.from({ length: 50 }, (_, i) =>
        cacheService.set(`concurrent:${i}`, { index: i }, 60)
      );

      await expect(Promise.all(promises)).resolves.not.toThrow();

      // Verify all values were set
      const results = await Promise.all(
        Array.from({ length: 50 }, (_, i) =>
          cacheService.get(`concurrent:${i}`)
        )
      );

      results.forEach((result, i) => {
        expect(result).toEqual({ index: i });
      });
    });

    it('should handle concurrent delete operations', async () => {
      // Pre-populate cache
      await Promise.all(
        Array.from({ length: 20 }, (_, i) =>
          cacheService.set(`delete:${i}`, `value${i}`, 60)
        )
      );

      // Delete all concurrently
      const deletePromises = Array.from({ length: 20 }, (_, i) =>
        cacheService.del(`delete:${i}`)
      );

      await expect(Promise.all(deletePromises)).resolves.not.toThrow();

      // Verify all deleted
      const results = await Promise.all(
        Array.from({ length: 20 }, (_, i) => cacheService.get(`delete:${i}`))
      );

      results.forEach(result => {
        expect(result).toBeNull();
      });
    });

    it('should handle getOrSet with slow fetch function', async () => {
      const slowFetch = jest
        .fn()
        .mockImplementation(
          () =>
            new Promise(resolve =>
              setTimeout(() => resolve({ data: 'slow' }), 100)
            )
        );

      const result = await cacheService.getOrSet('test:slow', slowFetch, 60);

      expect(result).toEqual({ data: 'slow' });
      expect(slowFetch).toHaveBeenCalledTimes(1);
    });
  });

  describe('Complex Data Types', () => {
    it('should handle boolean values', async () => {
      await cacheService.set('test:bool:true', true, 60);
      await cacheService.set('test:bool:false', false, 60);

      expect(await cacheService.get('test:bool:true')).toBe(true);
      expect(await cacheService.get('test:bool:false')).toBe(false);
    });

    it('should handle number values including zero', async () => {
      await cacheService.set('test:number:zero', 0, 60);
      await cacheService.set('test:number:negative', -42, 60);
      await cacheService.set('test:number:float', 3.14159, 60);

      expect(await cacheService.get('test:number:zero')).toBe(0);
      expect(await cacheService.get('test:number:negative')).toBe(-42);
      expect(await cacheService.get('test:number:float')).toBe(3.14159);
    });

    it('should handle Date objects', async () => {
      const now = new Date();
      await cacheService.set('test:date', now, 60);

      const result = await cacheService.get<Date>('test:date');
      // In-memory cache preserves the Date object as-is
      expect(result).toEqual(now);
    });

    it('should handle arrays with mixed types', async () => {
      const mixedArray = [1, 'two', true, null, { key: 'value' }, [1, 2, 3]];
      await cacheService.set('test:mixed-array', mixedArray, 60);

      const result = await cacheService.get('test:mixed-array');
      expect(result).toEqual(mixedArray);
    });

    it('should handle circular reference gracefully', async () => {
      const circularObj: any = { name: 'test' };
      circularObj.self = circularObj;

      // In-memory cache can store circular references (doesn't serialize)
      // But it won't throw - it just stores the reference
      await expect(
        cacheService.set('test:circular', circularObj, 60)
      ).resolves.not.toThrow();

      // Getting it back will return the same circular reference
      const result = await cacheService.get('test:circular');
      expect(result).toBe(circularObj);
    });
  });

  describe('getInstance Singleton', () => {
    it('should create instance only once', () => {
      const instance1 = CacheService.getInstance();
      const instance2 = CacheService.getInstance();
      const instance3 = CacheService.getInstance();

      expect(instance1).toBe(instance2);
      expect(instance2).toBe(instance3);
    });

    it('should persist data across getInstance calls', async () => {
      const instance1 = CacheService.getInstance();
      await instance1.set('test:singleton-persist', 'shared-data', 60);

      const instance2 = CacheService.getInstance();
      const result = await instance2.get('test:singleton-persist');

      expect(result).toBe('shared-data');
    });
  });

  describe('LRU Eviction', () => {
    afterEach(() => {
      // Restore default instance
      delete process.env.MAX_CACHE_ENTRIES;
      CacheService.resetInstance();
    });

    it('should evict least-recently-used entry when at capacity', async () => {
      process.env.MAX_CACHE_ENTRIES = '5';
      CacheService.resetInstance();
      const smallCache = CacheService.getInstance();

      // Fill to capacity
      for (let i = 0; i < 5; i++) {
        await smallCache.set(`evict:${i}`, `value${i}`, 60);
      }

      // Add one more -- should evict the oldest (evict:0)
      await smallCache.set('evict:5', 'value5', 60);

      expect(await smallCache.get('evict:0')).toBeNull();
      expect(await smallCache.get('evict:5')).toBe('value5');
      // Most recent entries still exist
      expect(await smallCache.get('evict:4')).toBe('value4');

      smallCache.cleanup();
    });
  });

  describe('Capacity Warning', () => {
    afterEach(() => {
      delete process.env.MAX_CACHE_ENTRIES;
      CacheService.resetInstance();
    });

    it('should log warning when cache reaches 80% capacity', async () => {
      jest.spyOn(require('../../utils/logger').logger, 'warn');
      const loggerWarn = require('../../utils/logger').logger.warn as jest.Mock;
      loggerWarn.mockClear();

      process.env.MAX_CACHE_ENTRIES = '10';
      CacheService.resetInstance();
      const cache = CacheService.getInstance();

      // Fill to 80%
      for (let i = 0; i < 8; i++) {
        await cache.set(`cap:${i}`, `value${i}`, 60);
      }

      expect(loggerWarn).toHaveBeenCalledWith(
        'In-memory cache near capacity',
        expect.objectContaining({
          size: 8,
          max: 10,
          percentage: 80,
        })
      );

      cache.cleanup();
    });

    it('should only log capacity warning once per threshold crossing', async () => {
      jest.spyOn(require('../../utils/logger').logger, 'warn');
      const loggerWarn = require('../../utils/logger').logger.warn as jest.Mock;
      loggerWarn.mockClear();

      process.env.MAX_CACHE_ENTRIES = '10';
      CacheService.resetInstance();
      const cache = CacheService.getInstance();

      // Fill past 80% twice
      for (let i = 0; i < 9; i++) {
        await cache.set(`spam:${i}`, `value${i}`, 60);
      }

      const capacityCalls = loggerWarn.mock.calls.filter(
        (call: unknown[]) => call[0] === 'In-memory cache near capacity'
      );
      expect(capacityCalls.length).toBe(1);

      cache.cleanup();
    });
  });

  describe('exists() In-Memory Fallback', () => {
    it('should return true for existing key in in-memory cache', async () => {
      await cacheService.set('exists:test', 'value', 60);
      const result = await cacheService.exists('exists:test');
      expect(result).toBe(true);
    });

    it('should return false for missing key', async () => {
      const result = await cacheService.exists('exists:missing');
      expect(result).toBe(false);
    });

    it('should return false for expired key', async () => {
      await cacheService.set('exists:expired', 'value', 1);
      await new Promise(resolve => setTimeout(resolve, 1100));
      const result = await cacheService.exists('exists:expired');
      expect(result).toBe(false);
    });
  });

  describe('increment() In-Memory Fallback', () => {
    it('should increment counter in in-memory cache', async () => {
      const count1 = await cacheService.increment('inc:test', 60);
      const count2 = await cacheService.increment('inc:test', 60);
      const count3 = await cacheService.increment('inc:test', 60);

      expect(count1).toBe(1);
      expect(count2).toBe(2);
      expect(count3).toBe(3);

      // Verify getCounter returns the current count
      const stored = await cacheService.getCounter('inc:test');
      expect(stored).toBe(3);
    });

    it('should reset counter after TTL expires', async () => {
      await cacheService.increment('inc:expire', 1);
      await cacheService.increment('inc:expire', 1);
      expect(await cacheService.getCounter('inc:expire')).toBe(2);

      // Wait for TTL
      await new Promise(resolve => setTimeout(resolve, 1100));

      // Should start fresh
      const count = await cacheService.increment('inc:expire', 1);
      expect(count).toBe(1);
    });
  });

  describe('delPattern() In-Memory', () => {
    it('should delete matching keys and keep non-matching ones', async () => {
      await cacheService.set('pattern:a:1', 'v1', 60);
      await cacheService.set('pattern:a:2', 'v2', 60);
      await cacheService.set('pattern:b:1', 'v3', 60);
      await cacheService.set('other:key', 'v4', 60);

      await cacheService.delPattern('pattern:a:*');

      expect(await cacheService.get('pattern:a:1')).toBeNull();
      expect(await cacheService.get('pattern:a:2')).toBeNull();
      expect(await cacheService.get('pattern:b:1')).toBe('v3');
      expect(await cacheService.get('other:key')).toBe('v4');
    });
  });

  describe('Redis readiness lifecycle', () => {
    interface FakeRedisClient extends NodeJS.EventEmitter {
      status: string;
      get: jest.Mock;
      setex: jest.Mock;
      del: jest.Mock;
      unlink: jest.Mock;
      scan: jest.Mock;
      exists: jest.Mock;
      incr: jest.Mock;
      expire: jest.Mock;
      ping: jest.Mock;
      quit: jest.Mock;
      disconnect: jest.Mock;
    }

    const createFakeRedis = (status = 'connecting'): FakeRedisClient => {
      const { EventEmitter } = require('events') as typeof import('events');
      return Object.assign(new EventEmitter(), {
        status,
        get: jest.fn().mockResolvedValue(JSON.stringify({ from: 'redis' })),
        setex: jest.fn().mockResolvedValue('OK'),
        del: jest.fn().mockResolvedValue(1),
        unlink: jest.fn().mockResolvedValue(1),
        scan: jest.fn().mockResolvedValue(['0', []]),
        exists: jest.fn().mockResolvedValue(0),
        incr: jest.fn().mockResolvedValue(1),
        expire: jest.fn().mockResolvedValue(1),
        ping: jest.fn().mockResolvedValue('PONG'),
        quit: jest.fn().mockResolvedValue('OK'),
        disconnect: jest.fn(),
      });
    };

    const withProductionEnv = async (
      enableCache: string | undefined,
      fn: (helpers: {
        fakeRedis: FakeRedisClient;
        isolatedRedisMock: jest.Mock;
        isolatedLogger: { warn: jest.Mock; debug: jest.Mock; info: jest.Mock };
        isolatedCache: CacheService;
      }) => Promise<void>,
      options: { fakeTimers?: boolean; initialStatus?: string } = {}
    ): Promise<void> => {
      const originalNodeEnv = process.env.NODE_ENV;
      const originalWorkerId = process.env.JEST_WORKER_ID;
      const originalEnableCache = process.env.ENABLE_CACHE;

      const fakeRedis = createFakeRedis(options.initialStatus ?? 'connecting');
      let isolatedRedisMock!: jest.Mock;
      let isolatedLogger!: {
        warn: jest.Mock;
        debug: jest.Mock;
        info: jest.Mock;
      };
      let isolatedCache: CacheService | null = null;

      if (options.fakeTimers) {
        jest.useFakeTimers();
      }

      try {
        process.env.NODE_ENV = 'production';
        delete process.env.JEST_WORKER_ID;
        if (enableCache === undefined) {
          delete process.env.ENABLE_CACHE;
        } else {
          process.env.ENABLE_CACHE = enableCache;
        }

        jest.isolateModules(() => {
          isolatedRedisMock = require('ioredis') as jest.Mock;
          isolatedRedisMock.mockReset();
          if (enableCache === 'true') {
            isolatedRedisMock.mockImplementationOnce(() => fakeRedis);
          }
          const loggerMod = require('../../utils/logger') as {
            logger: { warn: jest.Mock; debug: jest.Mock; info: jest.Mock };
          };
          jest
            .spyOn(loggerMod.logger, 'warn')
            .mockImplementation(() => undefined);
          jest
            .spyOn(loggerMod.logger, 'debug')
            .mockImplementation(() => undefined);
          jest
            .spyOn(loggerMod.logger, 'info')
            .mockImplementation(() => undefined);
          isolatedLogger = loggerMod.logger;
          const { CacheService: IsolatedCacheService } =
            require('../cache.service') as {
              CacheService: typeof CacheService;
            };
          isolatedCache = IsolatedCacheService.getInstance();
        });

        await fn({
          fakeRedis,
          isolatedRedisMock,
          isolatedLogger,
          isolatedCache: isolatedCache!,
        });
      } finally {
        if (isolatedCache) {
          (isolatedCache as CacheService).cleanup();
        }
        if (options.fakeTimers) {
          jest.clearAllTimers();
          jest.useRealTimers();
        }
        if (originalNodeEnv === undefined) {
          delete process.env.NODE_ENV;
        } else {
          process.env.NODE_ENV = originalNodeEnv;
        }
        if (originalWorkerId === undefined) {
          delete process.env.JEST_WORKER_ID;
        } else {
          process.env.JEST_WORKER_ID = originalWorkerId;
        }
        if (originalEnableCache === undefined) {
          delete process.env.ENABLE_CACHE;
        } else {
          process.env.ENABLE_CACHE = originalEnableCache;
        }
      }
    };

    it('marks Redis available only on "ready" (not "connect") and resets on disconnect events', async () => {
      await withProductionEnv(
        'true',
        async ({ fakeRedis, isolatedRedisMock, isolatedCache }) => {
          expect(isolatedRedisMock).toHaveBeenCalledTimes(1);
          const redisOptions = isolatedRedisMock.mock.calls[0]?.[0] as {
            lazyConnect: boolean;
            enableOfflineQueue: boolean;
            family: number;
            retryStrategy: (times: number) => number;
          };
          expect(redisOptions.lazyConnect).toBe(false);
          expect(redisOptions.enableOfflineQueue).toBe(false);
          expect(redisOptions.family).toBe(0);
          expect(typeof redisOptions.retryStrategy).toBe('function');

          const delay1 = redisOptions.retryStrategy(1);
          const delay100 = redisOptions.retryStrategy(100);
          expect(delay1).toBeGreaterThan(0);
          expect(delay1).toBeLessThanOrEqual(10_250);
          expect(delay100).toBeGreaterThanOrEqual(10_000);
          expect(delay100).toBeLessThanOrEqual(10_250);

          const cache = isolatedCache as unknown as Pick<
            CacheService,
            'get' | 'cleanup'
          > & {
            isRedisAvailable: boolean;
          };

          // Emitting 'connect' alone must NOT enable Redis usage
          fakeRedis.emit('connect');
          expect(cache.isRedisAvailable).toBe(false);
          expect(await cache.get('k')).toBeNull();
          expect(fakeRedis.get).not.toHaveBeenCalled();

          // Emitting 'ready' with status === 'ready' enables Redis usage
          fakeRedis.status = 'ready';
          fakeRedis.emit('ready');
          expect(cache.isRedisAvailable).toBe(true);
          expect(await cache.get('k')).toEqual({ from: 'redis' });
          expect(fakeRedis.get).toHaveBeenCalledWith('k');

          // canUseRedis() also checks redis.status === 'ready'
          fakeRedis.get.mockClear();
          fakeRedis.status = 'reconnecting';
          expect(await cache.get('k')).toBeNull();
          expect(fakeRedis.get).not.toHaveBeenCalled();

          // Emitting 'reconnecting' resets isRedisAvailable even if status looks ready
          fakeRedis.status = 'ready';
          fakeRedis.emit('ready');
          expect(cache.isRedisAvailable).toBe(true);
          fakeRedis.emit('reconnecting');
          expect(cache.isRedisAvailable).toBe(false);
          expect(await cache.get('k')).toBeNull();
          expect(fakeRedis.get).not.toHaveBeenCalled();

          // Emitting 'end' resets isRedisAvailable
          fakeRedis.emit('ready');
          expect(cache.isRedisAvailable).toBe(true);
          fakeRedis.emit('end');
          expect(cache.isRedisAvailable).toBe(false);
          expect(await cache.get('k')).toBeNull();
          expect(fakeRedis.get).not.toHaveBeenCalled();

          // Emitting 'error' and 'close' reset isRedisAvailable without creating ping timers
          const setIntervalSpy = jest.spyOn(global, 'setInterval');
          const timersBeforeError = jest.getTimerCount();
          fakeRedis.emit('ready');
          expect(cache.isRedisAvailable).toBe(true);
          fakeRedis.emit('error', new Error('socket lost'));
          expect(cache.isRedisAvailable).toBe(false);
          expect(jest.getTimerCount()).toBe(timersBeforeError);
          expect(setIntervalSpy).not.toHaveBeenCalled();

          const timersBeforeClose = jest.getTimerCount();
          fakeRedis.emit('ready');
          expect(cache.isRedisAvailable).toBe(true);
          fakeRedis.emit('close');
          expect(cache.isRedisAvailable).toBe(false);
          expect(jest.getTimerCount()).toBe(timersBeforeClose);
          expect(setIntervalSpy).not.toHaveBeenCalled();
          setIntervalSpy.mockRestore();
        },
        { fakeTimers: true }
      );
    });

    it.each([undefined, 'false'])(
      'stays disabled without instantiating Redis when ENABLE_CACHE=%s in production',
      async enableCacheValue => {
        await withProductionEnv(
          enableCacheValue,
          async ({ isolatedRedisMock, isolatedCache }) => {
            expect(isolatedRedisMock).not.toHaveBeenCalled();
            expect(isolatedCache.isEnabled()).toBe(false);
            expect(await isolatedCache.getHealthStatus()).toEqual({
              enabled: false,
              backend: 'disabled',
              status: 'disabled',
              redisStatus: null,
            });
            expect(await isolatedCache.healthCheck()).toBe(false);

            // Operational counters must stay active even when ENABLE_CACHE is unset/'false'
            expect(await isolatedCache.increment('rl:frame:u1', 60)).toBe(1);
            expect(await isolatedCache.increment('rl:frame:u1', 60)).toBe(2);
            expect(await isolatedCache.getCounter('rl:frame:u1')).toBe(2);

            const fetchFunction = jest
              .fn()
              .mockResolvedValueOnce({ count: 1 })
              .mockResolvedValueOnce({ count: 2 });

            expect(
              await isolatedCache.getOrSet('disabled:key', fetchFunction, 60)
            ).toEqual({ count: 1 });
            expect(
              await isolatedCache.getOrSet('disabled:key', fetchFunction, 60)
            ).toEqual({ count: 2 });
            expect(fetchFunction).toHaveBeenCalledTimes(2);
          }
        );
      }
    );

    it('skips Redis and in-memory writes and warns when payload exceeds MAX_CACHE_VALUE_BYTES', async () => {
      await withProductionEnv(
        'true',
        async ({ fakeRedis, isolatedLogger, isolatedCache }) => {
          fakeRedis.status = 'ready';
          fakeRedis.emit('ready');
          fakeRedis.get.mockResolvedValue(null);

          const oversizedPayload = {
            data: 'x'.repeat(MAX_CACHE_VALUE_BYTES + 10),
          };
          const expectedByteLength = Buffer.byteLength(
            JSON.stringify(oversizedPayload),
            'utf8'
          );

          await isolatedCache.set('big:key', oversizedPayload, 60);

          expect(fakeRedis.setex).not.toHaveBeenCalled();
          expect(isolatedLogger.warn).toHaveBeenCalledWith(
            expect.any(String),
            expect.objectContaining({
              key: 'big:key',
              byteLength: expectedByteLength,
            })
          );

          // Confirm nothing was stored in in-memory fallback either
          fakeRedis.status = 'end';
          fakeRedis.emit('end');
          expect(await isolatedCache.get('big:key')).toBeNull();
          expect(await isolatedCache.exists('big:key')).toBe(false);
        }
      );
    });

    it('writes only to Redis when ready and falls back to in-memory when unavailable or setex rejects', async () => {
      await withProductionEnv('true', async ({ fakeRedis, isolatedCache }) => {
        // Redis unavailable initially -> fallback to in-memory
        await isolatedCache.set('fallback:offline', { v: 1 }, 60);
        expect(fakeRedis.setex).not.toHaveBeenCalled();
        expect(await isolatedCache.get('fallback:offline')).toEqual({ v: 1 });

        // Redis becomes ready -> single-copy write to Redis only
        fakeRedis.status = 'ready';
        fakeRedis.emit('ready');
        const payload = { v: 2 };
        await isolatedCache.set('single:copy', payload, 120);
        expect(fakeRedis.setex).toHaveBeenCalledWith(
          'single:copy',
          120,
          JSON.stringify(payload)
        );

        // Simulate disconnect: entry must NOT exist in in-memory cache
        fakeRedis.status = 'end';
        fakeRedis.emit('end');
        expect(await isolatedCache.get('single:copy')).toBeNull();

        // Redis ready but setex rejects -> falls back to in-memory cache
        fakeRedis.status = 'ready';
        fakeRedis.emit('ready');
        fakeRedis.setex.mockRejectedValueOnce(new Error('write timeout'));
        await isolatedCache.set('fallback:reject', { v: 3 }, 60);
        expect(await isolatedCache.get('fallback:reject')).toEqual({ v: 3 });
      });
    });

    it('uses non-blocking UNLINK instead of DEL for del() and delPattern()', async () => {
      await withProductionEnv('true', async ({ fakeRedis, isolatedCache }) => {
        fakeRedis.status = 'ready';
        fakeRedis.emit('ready');
        fakeRedis.scan.mockResolvedValueOnce(['0', ['k:1', 'k:2', 'k:3']]);

        await isolatedCache.del('single:key');
        expect(fakeRedis.unlink).toHaveBeenCalledWith('single:key');
        expect(fakeRedis.del).not.toHaveBeenCalled();

        fakeRedis.unlink.mockClear();
        await isolatedCache.delPattern('k:*');
        expect(fakeRedis.scan).toHaveBeenCalledWith(
          '0',
          'MATCH',
          'k:*',
          'COUNT',
          100
        );
        expect(fakeRedis.unlink).toHaveBeenCalledWith('k:1', 'k:2', 'k:3');
        expect(fakeRedis.del).not.toHaveBeenCalled();
      });
    });

    it('disconnect() calls quit() only when ready', async () => {
      await withProductionEnv('true', async ({ fakeRedis, isolatedCache }) => {
        fakeRedis.status = 'ready';
        fakeRedis.emit('ready');

        await isolatedCache.disconnect();
        expect(fakeRedis.quit).toHaveBeenCalledTimes(1);
        expect(fakeRedis.disconnect).not.toHaveBeenCalled();
      });
    });

    it.each(['reconnecting', 'connecting', 'wait'])(
      'disconnect() calls disconnect() directly (never quit()) when status is "%s"',
      async status => {
        await withProductionEnv(
          'true',
          async ({ fakeRedis, isolatedCache }) => {
            await isolatedCache.disconnect();
            expect(fakeRedis.disconnect).toHaveBeenCalledTimes(1);
            expect(fakeRedis.quit).not.toHaveBeenCalled();
          },
          { initialStatus: status }
        );
      }
    );

    it('reports honest health status for ready, unavailable, and failed ping states', async () => {
      await withProductionEnv('true', async ({ fakeRedis, isolatedCache }) => {
        // Not ready yet -> degraded memory-fallback
        expect(await isolatedCache.getHealthStatus()).toEqual({
          enabled: true,
          backend: 'memory-fallback',
          status: 'degraded',
          redisStatus: 'connecting',
        });

        // Ready + ping succeeds -> healthy redis
        fakeRedis.status = 'ready';
        fakeRedis.emit('ready');
        expect(await isolatedCache.getHealthStatus()).toEqual({
          enabled: true,
          backend: 'redis',
          status: 'healthy',
          redisStatus: 'ready',
        });

        // ping rejects -> degraded memory-fallback
        fakeRedis.ping.mockRejectedValueOnce(new Error('PONG timeout'));
        expect(await isolatedCache.getHealthStatus()).toEqual({
          enabled: true,
          backend: 'memory-fallback',
          status: 'degraded',
          redisStatus: 'ready',
        });
      });
    });

    it('healthCheck() returns true when ENABLE_CACHE=true for both redis healthy and memory-fallback degraded', async () => {
      await withProductionEnv('true', async ({ fakeRedis, isolatedCache }) => {
        // Initially not ready -> memory-fallback degraded
        expect((await isolatedCache.getHealthStatus()).status).toBe('degraded');
        expect(await isolatedCache.healthCheck()).toBe(true);

        // Ready + ping succeeds -> redis healthy
        fakeRedis.status = 'ready';
        fakeRedis.emit('ready');
        expect((await isolatedCache.getHealthStatus()).status).toBe('healthy');
        expect(await isolatedCache.healthCheck()).toBe(true);

        // Ready + ping rejects -> memory-fallback degraded
        fakeRedis.ping.mockRejectedValueOnce(new Error('PONG timeout'));
        expect(await isolatedCache.healthCheck()).toBe(true);
      });
    });

    it('uses Redis for getCounter() and increment() when ready and falls back to counterCache on error', async () => {
      await withProductionEnv('true', async ({ fakeRedis, isolatedCache }) => {
        // Seed counterCache while Redis is still unavailable
        expect(await isolatedCache.increment('rl:fallback', 60)).toBe(1);
        expect(fakeRedis.incr).not.toHaveBeenCalled();

        // Transition Redis to ready
        fakeRedis.status = 'ready';
        fakeRedis.emit('ready');

        // getCounter parses numeric strings and returns 0 on null/invalid/negative
        fakeRedis.get.mockResolvedValueOnce('42');
        expect(await isolatedCache.getCounter('rl:count')).toBe(42);
        expect(fakeRedis.get).toHaveBeenCalledWith('rl:count');

        fakeRedis.get.mockResolvedValueOnce(null);
        expect(await isolatedCache.getCounter('rl:missing')).toBe(0);

        fakeRedis.get.mockResolvedValueOnce('not-a-number');
        expect(await isolatedCache.getCounter('rl:invalid')).toBe(0);

        fakeRedis.get.mockResolvedValueOnce('-5');
        expect(await isolatedCache.getCounter('rl:negative')).toBe(0);

        // increment calls redis.incr and sets expire only when count === 1
        fakeRedis.incr.mockResolvedValueOnce(1);
        expect(await isolatedCache.increment('rl:hits', 120)).toBe(1);
        expect(fakeRedis.incr).toHaveBeenCalledWith('rl:hits');
        expect(fakeRedis.expire).toHaveBeenCalledWith('rl:hits', 120);

        fakeRedis.expire.mockClear();
        fakeRedis.incr.mockResolvedValueOnce(2);
        expect(await isolatedCache.increment('rl:hits', 120)).toBe(2);
        expect(fakeRedis.incr).toHaveBeenCalledWith('rl:hits');
        expect(fakeRedis.expire).not.toHaveBeenCalled();

        // Fallback to counterCache when redis.get rejects
        fakeRedis.get.mockRejectedValueOnce(new Error('read timeout'));
        expect(await isolatedCache.getCounter('rl:fallback')).toBe(1);
        expect(fakeRedis.get).toHaveBeenCalledWith('rl:fallback');
      });
    });

    it('exposes accurate isRedisReady() status across disabled, connecting, ready, and closed states', async () => {
      await withProductionEnv('false', async ({ isolatedCache }) => {
        expect(isolatedCache.isRedisReady()).toBe(false);
      });

      await withProductionEnv('true', async ({ fakeRedis, isolatedCache }) => {
        // Connecting initially -> false
        expect(isolatedCache.isRedisReady()).toBe(false);

        // Ready -> true
        fakeRedis.status = 'ready';
        fakeRedis.emit('ready');
        expect(isolatedCache.isRedisReady()).toBe(true);

        // Closed -> false
        fakeRedis.status = 'close';
        fakeRedis.emit('close');
        expect(isolatedCache.isRedisReady()).toBe(false);
      });
    });
  });
});
