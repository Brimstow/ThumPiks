// Mock Redis and subscription dependencies before imports (hoisted)
const mockGetCurrentSubscription = jest.fn();
const mockGetPlanById = jest.fn();

jest.mock('ioredis', () => {
  return jest.fn().mockImplementation(() => ({
    on: jest.fn(),
    get: jest.fn(),
    setex: jest.fn(),
    del: jest.fn(),
    unlink: jest.fn(),
    scan: jest.fn(),
    incr: jest.fn(),
    expire: jest.fn(),
    exists: jest.fn(),
    ping: jest.fn(),
    quit: jest.fn(),
    disconnect: jest.fn(),
  }));
});

jest.mock('../../subscription/subscription.service', () => ({
  getCurrentSubscription: (...args: unknown[]) =>
    mockGetCurrentSubscription(...args),
}));

jest.mock('../../subscription/subscription.config', () => {
  const actual = jest.requireActual('../../subscription/subscription.config');
  return {
    ...actual,
    getPlanById: (...args: unknown[]) => mockGetPlanById(...args),
  };
});

import { MAX_CACHE_VALUE_BYTES } from '../../../services/cache.service';
import type { CacheService } from '../../../services/cache.service';
import {
  appendFrameCycle,
  clearFrameData,
  generateCycleFromPool,
  getFrameCycleByIndex,
  getFramePool,
  MAX_FRAME_CACHE_ENTRY_BYTES,
  POOL_EXTRACT_COUNT,
  storeFramePool,
  type StoredFrame,
} from '../frame-cycle-cache.service';
import type { FrameRateLimitResult } from '../frame-rate-limit.service';

function makeLargeFrames(
  count: number,
  payloadCharsPerFrame: number
): StoredFrame[] {
  const prefix = 'data:image/jpeg;base64,';
  return Array.from({ length: count }, (_, idx) => ({
    url: `${prefix}${'A'.repeat(payloadCharsPerFrame)}`,
    label: `00:${String(idx).padStart(2, '0')}`,
    width: 1280,
    height: 720,
  }));
}

describe('frame-cycle-cache.service (dedicated LRU cache)', () => {
  const userId = 'user-frame-cache-1';
  const videoId = 'video-frame-cache-1';
  const originalEnableCache = process.env.ENABLE_CACHE;

  beforeEach(async () => {
    process.env.ENABLE_CACHE = 'false';
    await clearFrameData(userId, videoId);
  });

  afterEach(async () => {
    await clearFrameData(userId, videoId);
    jest.restoreAllMocks();
    if (originalEnableCache === undefined) {
      delete process.env.ENABLE_CACHE;
    } else {
      process.env.ENABLE_CACHE = originalEnableCache;
    }
  });

  it('round-trips a >300 KB frame pool and cycles even when ENABLE_CACHE=false', async () => {
    const frames = makeLargeFrames(POOL_EXTRACT_COUNT, 14_000);
    const byteSize = Buffer.byteLength(JSON.stringify(frames), 'utf8');
    expect(byteSize).toBeGreaterThan(300 * 1024);
    expect(byteSize).toBeGreaterThan(MAX_CACHE_VALUE_BYTES);
    expect(byteSize).toBeLessThan(MAX_FRAME_CACHE_ENTRY_BYTES);

    await storeFramePool(userId, videoId, frames);

    const pool = await getFramePool(userId, videoId);
    expect(pool).not.toBeNull();
    expect(pool?.videoId).toBe(videoId);
    expect(pool?.frames).toHaveLength(POOL_EXTRACT_COUNT);
    expect(pool?.frames[0]?.label).toBe('00:00');
    expect(pool?.frames[POOL_EXTRACT_COUNT - 1]?.label).toBe(
      `00:${String(POOL_EXTRACT_COUNT - 1).padStart(2, '0')}`
    );

    // Generate 3 disjoint cycles of 8 frames from the 24-frame pool
    const seenLabels = new Set<string>();
    for (let i = 0; i < 3; i++) {
      const generated = await generateCycleFromPool(userId, videoId);
      expect(generated).not.toBeNull();
      expect(generated?.cycleIndex).toBe(i);
      expect(generated?.totalCycles).toBe(i + 1);
      expect(generated?.frames).toHaveLength(8);

      const storedCycle = await getFrameCycleByIndex(userId, videoId, i);
      expect(storedCycle).not.toBeNull();
      expect(storedCycle?.cycleIndex).toBe(i);
      expect(storedCycle?.frames).toEqual(generated?.frames);

      for (const frame of generated?.frames ?? []) {
        expect(seenLabels.has(frame.label)).toBe(false);
        seenLabels.add(frame.label);
      }
    }
    expect(seenLabels.size).toBe(POOL_EXTRACT_COUNT);

    // Pool is now exhausted -> returns null
    expect(await generateCycleFromPool(userId, videoId)).toBeNull();

    // Direct append still works and increments index
    const extraFrames = makeLargeFrames(2, 100);
    const appended = await appendFrameCycle(userId, videoId, extraFrames);
    expect(appended.cycle.cycleIndex).toBe(3);
    expect(appended.totalCycles).toBe(4);
    expect(await getFrameCycleByIndex(userId, videoId, 3)).toEqual(
      appended.cycle
    );

    // clearFrameData removes both pool and cycles
    await clearFrameData(userId, videoId);
    expect(await getFramePool(userId, videoId)).toBeNull();
    expect(await getFrameCycleByIndex(userId, videoId, 0)).toBeNull();
    expect(await getFrameCycleByIndex(userId, videoId, 3)).toBeNull();
  });

  it('safely skips oversized (>5 MB) frame pools without throwing and returns null', async () => {
    const validFrames = makeLargeFrames(2, 128);
    await storeFramePool(userId, videoId, validFrames);
    expect(await getFramePool(userId, videoId)).not.toBeNull();

    const oversizedFrames: StoredFrame[] = [
      {
        url: `data:image/jpeg;base64,${'B'.repeat(MAX_FRAME_CACHE_ENTRY_BYTES + 1024)}`,
        label: '00:00',
        width: 1920,
        height: 1080,
      },
    ];
    expect(
      Buffer.byteLength(JSON.stringify(oversizedFrames), 'utf8')
    ).toBeGreaterThan(MAX_FRAME_CACHE_ENTRY_BYTES);

    await expect(
      storeFramePool(userId, videoId, oversizedFrames)
    ).resolves.toBeUndefined();
    expect(await getFramePool(userId, videoId)).toBeNull();
  });
});

describe('frame-rate-limit.service with ENABLE_CACHE=false in production', () => {
  const withProductionDisabledCache = async (
    fn: (helpers: {
      isolatedRedisMock: jest.Mock;
      isolatedCache: CacheService;
      checkFrameRateLimit: (
        userId: string,
        videoId: string,
        isRegenerate: boolean
      ) => Promise<FrameRateLimitResult>;
      recordFrameExtraction: (
        userId: string,
        videoId: string,
        isRegenerate: boolean
      ) => Promise<void>;
    }) => Promise<void>
  ): Promise<void> => {
    const originalNodeEnv = process.env.NODE_ENV;
    const originalWorkerId = process.env.JEST_WORKER_ID;
    const originalEnableCache = process.env.ENABLE_CACHE;

    let isolatedRedisMock!: jest.Mock;
    let isolatedCache: CacheService | null = null;
    let checkFrameRateLimitFn!: (
      userId: string,
      videoId: string,
      isRegenerate: boolean
    ) => Promise<FrameRateLimitResult>;
    let recordFrameExtractionFn!: (
      userId: string,
      videoId: string,
      isRegenerate: boolean
    ) => Promise<void>;

    try {
      process.env.NODE_ENV = 'production';
      delete process.env.JEST_WORKER_ID;
      process.env.ENABLE_CACHE = 'false';

      jest.isolateModules(() => {
        isolatedRedisMock = require('ioredis') as jest.Mock;
        isolatedRedisMock.mockReset();

        const loggerMod = require('../../../utils/logger') as {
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

        const { CacheService: IsolatedCacheService } =
          require('../../../services/cache.service') as {
            CacheService: typeof CacheService;
          };
        isolatedCache = IsolatedCacheService.getInstance();

        const rateLimitMod = require('../frame-rate-limit.service') as {
          checkFrameRateLimit: typeof checkFrameRateLimitFn;
          recordFrameExtraction: typeof recordFrameExtractionFn;
        };
        checkFrameRateLimitFn = rateLimitMod.checkFrameRateLimit;
        recordFrameExtractionFn = rateLimitMod.recordFrameExtraction;
      });

      await fn({
        isolatedRedisMock,
        isolatedCache: isolatedCache!,
        checkFrameRateLimit: checkFrameRateLimitFn,
        recordFrameExtraction: recordFrameExtractionFn,
      });
    } finally {
      if (isolatedCache) {
        (isolatedCache as CacheService).cleanup();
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
      mockGetCurrentSubscription.mockReset();
      mockGetPlanById.mockReset();
    }
  };

  it('enforces dailyLimit even when ENABLE_CACHE=false in production', async () => {
    await withProductionDisabledCache(
      async ({
        isolatedRedisMock,
        isolatedCache,
        checkFrameRateLimit,
        recordFrameExtraction,
      }) => {
        expect(isolatedRedisMock).not.toHaveBeenCalled();
        expect(isolatedCache.isEnabled()).toBe(false);

        mockGetCurrentSubscription.mockResolvedValue({ planType: 'limited' });
        mockGetPlanById.mockReturnValue({
          id: 'limited',
          features: {
            frameExtractionsPerDay: 2,
            frameRegeneratesPerUrl: 5,
          },
        });

        const firstCheck = await checkFrameRateLimit('u-daily', 'vid-1', false);
        expect(firstCheck).toMatchObject({
          allowed: true,
          dailyUsed: 0,
          dailyLimit: 2,
          urlRegenerateUsed: 0,
          urlRegenerateLimit: 5,
          planType: 'limited',
        });

        await recordFrameExtraction('u-daily', 'vid-1', false);
        const secondCheck = await checkFrameRateLimit(
          'u-daily',
          'vid-2',
          false
        );
        expect(secondCheck).toMatchObject({
          allowed: true,
          dailyUsed: 1,
          dailyLimit: 2,
        });

        await recordFrameExtraction('u-daily', 'vid-2', false);
        const blockedCheck = await checkFrameRateLimit(
          'u-daily',
          'vid-3',
          false
        );
        expect(blockedCheck.allowed).toBe(false);
        expect(blockedCheck.dailyUsed).toBe(2);
        expect(blockedCheck.dailyLimit).toBe(2);
        expect(blockedCheck.reason).toContain(
          'Daily extraction limit reached (2/day)'
        );
      }
    );
  });

  it('enforces urlRegenerateLimit even when ENABLE_CACHE=false in production', async () => {
    await withProductionDisabledCache(
      async ({
        isolatedRedisMock,
        isolatedCache,
        checkFrameRateLimit,
        recordFrameExtraction,
      }) => {
        expect(isolatedRedisMock).not.toHaveBeenCalled();
        expect(isolatedCache.isEnabled()).toBe(false);

        mockGetCurrentSubscription.mockResolvedValue({ planType: 'regen-cap' });
        mockGetPlanById.mockReturnValue({
          id: 'regen-cap',
          features: {
            frameExtractionsPerDay: 10,
            frameRegeneratesPerUrl: 1,
          },
        });

        // Initial non-regenerate extraction on vid-a
        await recordFrameExtraction('u-regen', 'vid-a', false);

        // First regenerate on vid-a is allowed
        const firstRegen = await checkFrameRateLimit('u-regen', 'vid-a', true);
        expect(firstRegen).toMatchObject({
          allowed: true,
          dailyUsed: 1,
          urlRegenerateUsed: 0,
          urlRegenerateLimit: 1,
          planType: 'regen-cap',
        });

        await recordFrameExtraction('u-regen', 'vid-a', true);

        // Second regenerate on vid-a is blocked
        const blockedRegen = await checkFrameRateLimit(
          'u-regen',
          'vid-a',
          true
        );
        expect(blockedRegen.allowed).toBe(false);
        expect(blockedRegen.urlRegenerateUsed).toBe(1);
        expect(blockedRegen.urlRegenerateLimit).toBe(1);
        expect(blockedRegen.reason).toContain(
          'Regeneration limit reached for this video (1/video/day)'
        );

        // Different video vid-b is still allowed
        const otherVideo = await checkFrameRateLimit('u-regen', 'vid-b', false);
        expect(otherVideo.allowed).toBe(true);
        expect(otherVideo.urlRegenerateUsed).toBe(0);
      }
    );
  });
});
