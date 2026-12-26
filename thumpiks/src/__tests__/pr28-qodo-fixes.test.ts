/**
 * PR #28 Qodo Findings (All 6) — Phase 1 (Red) Tests
 *
 * Covers:
 * - Findings #1 & #6 (07c882a5 + 527b1759): HMAC demo checkout token + alreadyApplied
 * - Finding #2 (0151c143): Reset usage counters in scripts/comp-user.ts
 * - Finding #3 (0b6740b2): Server-side clean-original binding for saved AI thumbnails
 * - Finding #4 (217f8ef5): Direct dependencies for dompurify, jsdom, @types/jsdom
 * - Finding #5 (4c34ef8e): Redis reconnect reconciliation for bumped project cache versions
 */

import fs from 'fs';
import path from 'path';

const THUMPIKS_ROOT = path.resolve(__dirname, '../..');
const SRC_ROOT = path.resolve(__dirname, '..');

function tryRequire(modulePath: string): Record<string, any> | null {
  try {
    return require(modulePath);
  } catch {
    return null;
  }
}

const mockPrisma: any = {
  user: { update: jest.fn() },
  thumbnail: {
    create: jest.fn(),
    findUnique: jest.fn(),
    findFirst: jest.fn(),
    findMany: jest.fn().mockResolvedValue([]),
  },
  project: {
    findFirst: jest.fn(),
  },
  subscription: {
    findFirst: jest.fn(),
  },
};

jest.mock('../utils/prisma-factory', () => ({
  getPrisma: jest.fn(() => mockPrisma),
}));

jest.mock('../utils/logger', () => ({
  logger: {
    info: jest.fn(),
    warn: jest.fn(),
    error: jest.fn(),
    debug: jest.fn(),
  },
}));

const mockAddPurchasedCredits = jest.fn();
jest.mock('../modules/credit/credit.service', () => ({
  addPurchasedCredits: (...args: unknown[]) => mockAddPurchasedCredits(...args),
  CREDIT_PACKS: [
    { id: 'starter_pack', name: 'Starter Pack', credits: 300, price: 9 },
  ],
}));

const mockGetCurrentSubscription = jest.fn();
jest.mock('../modules/subscription/subscription.service', () => ({
  getCurrentSubscription: (...args: unknown[]) =>
    mockGetCurrentSubscription(...args),
  completeDemoCheckout: jest.fn().mockResolvedValue(undefined),
  ensureFreeSubscription: jest.fn().mockResolvedValue(undefined),
}));

const mockCreateThumbnail = jest.fn();
jest.mock('../modules/thumbnail/thumbnail.shared', () => ({
  getThumbnailService: jest.fn(() => ({
    createThumbnail: (...args: unknown[]) => mockCreateThumbnail(...args),
  })),
  getPrisma: jest.fn(() => mockPrisma),
  getImageProcessingService: jest.fn(() => ({})),
}));

import { DemoBillingProvider } from '../modules/billing/providers/demo.provider';
import { demoComplete } from '../modules/subscription/subscription.controller';
import * as watermarkService from '../modules/thumbnail/watermark.service';
import { createThumbnail } from '../modules/thumbnail/thumbnail-crud.controller';
import { CacheService } from '../services/cache.service';
import { bumpUserProjectCacheVersion } from '../modules/project/project-cache.util';

function makeRes() {
  return {
    status: jest.fn().mockReturnThis(),
    json: jest.fn().mockReturnThis(),
  } as any;
}

describe('PR #28 Qodo #1 & #6 (07c882a5 + 527b1759): HMAC demo checkout token & alreadyApplied', () => {
  const originalEnv = process.env.NODE_ENV;
  const originalJwt = process.env.JWT_SECRET;

  beforeEach(() => {
    jest.clearAllMocks();
    process.env.NODE_ENV = 'test';
    process.env.JWT_SECRET = 'test-pr28-qodo-hmac-secret-32-chars!!';
    mockAddPurchasedCredits.mockResolvedValue(true);
  });

  afterEach(() => {
    process.env.NODE_ENV = originalEnv;
    process.env.JWT_SECRET = originalJwt;
  });

  it('signDemoCreditPackSession returns unique demo_pack_<payload>.<sig> tokens and verifyDemoCreditPackSession enforces validity, binding & expiry', () => {
    const tokenUtil = tryRequire('../modules/billing/demo-checkout-token.util');
    expect(tokenUtil).not.toBeNull();
    expect(typeof tokenUtil!.signDemoCreditPackSession).toBe('function');
    expect(typeof tokenUtil!.verifyDemoCreditPackSession).toBe('function');

    const t1: string = tokenUtil!.signDemoCreditPackSession(
      'u-1',
      'starter_pack',
      300
    );
    const t2: string = tokenUtil!.signDemoCreditPackSession(
      'u-1',
      'starter_pack',
      300
    );
    expect(t1).toMatch(/^demo_pack_[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/);
    expect(t2).toMatch(/^demo_pack_[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/);
    expect(t1).not.toBe(t2);

    const verified = tokenUtil!.verifyDemoCreditPackSession(
      t1,
      'u-1',
      'starter_pack'
    );
    expect(verified).toMatchObject({
      sid: expect.any(String),
      uid: 'u-1',
      pid: 'starter_pack',
      exp: expect.any(Number),
    });

    // Reject forged, tampered, wrong-length sig (no RangeError), wrong uid/pid, expired
    expect(
      tokenUtil!.verifyDemoCreditPackSession(
        'demo_pack_fake',
        'u-1',
        'starter_pack'
      )
    ).toBeNull();
    const [prefix, sig] = t1.split('.');
    const tamperedPayload = `${prefix!.slice(0, -1)}${prefix!.endsWith('A') ? 'B' : 'A'}.${sig}`;
    expect(
      tokenUtil!.verifyDemoCreditPackSession(
        tamperedPayload,
        'u-1',
        'starter_pack'
      )
    ).toBeNull();
    expect(() =>
      tokenUtil!.verifyDemoCreditPackSession(
        `${prefix}.short`,
        'u-1',
        'starter_pack'
      )
    ).not.toThrow();
    expect(
      tokenUtil!.verifyDemoCreditPackSession(
        `${prefix}.short`,
        'u-1',
        'starter_pack'
      )
    ).toBeNull();
    expect(
      tokenUtil!.verifyDemoCreditPackSession(t1, 'u-other', 'starter_pack')
    ).toBeNull();
    expect(
      tokenUtil!.verifyDemoCreditPackSession(t1, 'u-1', 'pro_pack')
    ).toBeNull();

    const expired = tokenUtil!.signDemoCreditPackSession(
      'u-1',
      'starter_pack',
      -10
    );
    expect(
      tokenUtil!.verifyDemoCreditPackSession(expired, 'u-1', 'starter_pack')
    ).toBeNull();
  });

  it('DemoBillingProvider.createCreditPackCheckout embeds a verifiable signed session token', async () => {
    const tokenUtil = tryRequire('../modules/billing/demo-checkout-token.util');
    expect(tokenUtil).not.toBeNull();

    const provider = DemoBillingProvider.getInstance();
    const urlStr = await provider.createCreditPackCheckout({
      userId: 'u-1',
      email: 'u1@example.com',
      packId: 'starter_pack',
      packName: 'Starter Pack',
      credits: 300,
      price: 9,
      successUrl: 'https://example.com/s',
      cancelUrl: 'https://example.com/c',
    } as any);

    const session = new URL(urlStr).searchParams.get('session');
    expect(session).toBeTruthy();
    const verified = tokenUtil!.verifyDemoCreditPackSession(
      session,
      'u-1',
      'starter_pack'
    );
    expect(verified).toMatchObject({ uid: 'u-1', pid: 'starter_pack' });
  });

  it('demoComplete rejects forged session with 400 and returns alreadyApplied boolean for valid signed tokens', async () => {
    const tokenUtil = tryRequire('../modules/billing/demo-checkout-token.util');
    expect(tokenUtil).not.toBeNull();

    // Forged session -> 400
    const resForged = makeRes();
    await demoComplete(
      {
        user: { id: 'u-1', email: 'u1@example.com' },
        body: {
          session: 'demo_pack_fake',
          plan: 'starter_pack',
          cycle: 'one_time',
          type: 'credit_pack',
        },
      } as any,
      resForged
    );
    expect(resForged.status).toHaveBeenCalledWith(400);
    expect(mockAddPurchasedCredits).not.toHaveBeenCalled();

    // Valid token, first apply -> alreadyApplied: false
    const signed = tokenUtil!.signDemoCreditPackSession(
      'u-1',
      'starter_pack',
      300
    );
    const verified = tokenUtil!.verifyDemoCreditPackSession(
      signed,
      'u-1',
      'starter_pack'
    );
    mockAddPurchasedCredits.mockResolvedValueOnce(true);

    const resFirst = makeRes();
    await demoComplete(
      {
        user: { id: 'u-1', email: 'u1@example.com' },
        body: {
          session: signed,
          plan: 'starter_pack',
          cycle: 'one_time',
          type: 'credit_pack',
        },
      } as any,
      resFirst
    );
    expect(mockAddPurchasedCredits).toHaveBeenCalledWith(
      'u-1',
      'starter_pack',
      `demo_pack:${verified.sid}`,
      'demo'
    );
    expect(resFirst.status).toHaveBeenCalledWith(200);
    expect(resFirst.json).toHaveBeenCalledWith({
      success: true,
      type: 'credit_pack',
      alreadyApplied: false,
      message: expect.any(String),
    });

    // Valid token, replay -> alreadyApplied: true
    mockAddPurchasedCredits.mockResolvedValueOnce(false);
    const resReplay = makeRes();
    await demoComplete(
      {
        user: { id: 'u-1', email: 'u1@example.com' },
        body: {
          session: signed,
          plan: 'starter_pack',
          cycle: 'one_time',
          type: 'credit_pack',
        },
      } as any,
      resReplay
    );
    expect(resReplay.status).toHaveBeenCalledWith(200);
    expect(resReplay.json).toHaveBeenCalledWith({
      success: true,
      type: 'credit_pack',
      alreadyApplied: true,
      message: expect.any(String),
    });
  });
});

describe('PR #28 Qodo #2 (0151c143): Reset usage counters in scripts/comp-user.ts', () => {
  it('resets creditsUsed, watermarkFreeUsed, and watermarkFreeResetDate on update and explicitly sets watermarkFree fields on create', () => {
    const content = fs.readFileSync(
      path.join(THUMPIKS_ROOT, 'scripts', 'comp-user.ts'),
      'utf8'
    );

    const updateMatch = content.match(
      /tx\.subscription\.update\(\{[\s\S]*?\}\);/
    );
    expect(updateMatch).not.toBeNull();
    const updateBlock = updateMatch![0];
    expect(updateBlock).toMatch(/creditsUsed:\s*0/);
    expect(updateBlock).toMatch(/watermarkFreeUsed:\s*0/);
    expect(updateBlock).toMatch(/watermarkFreeResetDate:\s*now/);

    const createMatch = content.match(
      /tx\.subscription\.create\(\{[\s\S]*?\}\);/
    );
    expect(createMatch).not.toBeNull();
    const createBlock = createMatch![0];
    expect(createBlock).toMatch(/watermarkFreeUsed:\s*0/);
    expect(createBlock).toMatch(/watermarkFreeResetDate:\s*now/);
  });
});

describe('PR #28 Qodo #3 (0b6740b2): Server-side clean-original binding for saved AI thumbnails', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    mockGetCurrentSubscription.mockResolvedValue({ planType: 'free' });
    mockCreateThumbnail.mockImplementation(async (data: any) => ({
      id: 't-saved',
      ...data,
    }));
  });

  it('watermark.service exports user-scoped recordServerCleanOriginal / resolveServerCleanOriginal and calls recordServerCleanOriginal inside watermarkImageUrls', async () => {
    expect(typeof (watermarkService as any).recordServerCleanOriginal).toBe(
      'function'
    );
    expect(typeof (watermarkService as any).resolveServerCleanOriginal).toBe(
      'function'
    );

    const displayUrl = 'https://res.cloudinary.com/demo/wm-bound.png';
    const origUrl = 'https://res.cloudinary.com/demo/clean-bound.png';
    const origPubId = 'thumpiks/originals/clean-bound';

    await (watermarkService as any).recordServerCleanOriginal(
      'u-1',
      displayUrl,
      origUrl,
      origPubId
    );

    expect(
      await (watermarkService as any).resolveServerCleanOriginal(
        'u-1',
        displayUrl
      )
    ).toEqual({
      originalImageUrl: origUrl,
      originalPublicId: origPubId,
    });
    expect(
      await (watermarkService as any).resolveServerCleanOriginal(
        'u-2',
        displayUrl
      )
    ).toBeNull();

    const wmSrc = fs.readFileSync(
      path.join(SRC_ROOT, 'modules', 'thumbnail', 'watermark.service.ts'),
      'utf8'
    );
    const fnStart = wmSrc.indexOf('export async function watermarkImageUrls');
    expect(fnStart).toBeGreaterThan(-1);
    const fnBody = wmSrc.slice(
      fnStart,
      wmSrc.indexOf('export async function getWatermarkFreeStatus')
    );
    expect(fnBody).toContain('recordServerCleanOriginal(');
  });

  it('createThumbnail ignores client-supplied clean original fields, binds server-trusted record, and strips originals from free response', async () => {
    expect(typeof (watermarkService as any).recordServerCleanOriginal).toBe(
      'function'
    );
    const displayUrl = 'https://res.cloudinary.com/demo/wm-create.png';
    const trustedOrigUrl = 'https://res.cloudinary.com/demo/clean-trusted.png';
    const trustedOrigPubId = 'thumpiks/originals/trusted-1';

    (watermarkService as any).recordServerCleanOriginal(
      'u-1',
      displayUrl,
      trustedOrigUrl,
      trustedOrigPubId
    );

    const res = makeRes();
    await createThumbnail(
      {
        user: { id: 'u-1' },
        body: {
          title: 'Saved AI Thumb',
          imageUrl: displayUrl,
          projectId: 'p-1',
          parameters: {},
          originalImageUrl: 'https://evil.test/spoofed-clean.png',
          originalPublicId: '../evil/spoofed',
        },
      } as any,
      res
    );

    expect(mockCreateThumbnail).toHaveBeenCalledTimes(1);
    const passed = mockCreateThumbnail.mock.calls[0]?.[0];
    expect(passed.originalImageUrl).toBe(trustedOrigUrl);
    expect(passed.originalPublicId).toBe(trustedOrigPubId);

    const responseBody = res.json.mock.calls[0]?.[0];
    expect(responseBody.thumbnail).not.toHaveProperty('originalImageUrl');
    expect(responseBody.thumbnail).not.toHaveProperty('originalPublicId');
  });
});

describe('PR #28 Qodo #4 (217f8ef5): Direct dependencies for dompurify, jsdom, @types/jsdom', () => {
  it('declares dompurify and jsdom in dependencies, @types/jsdom in devDependencies, and removes src/types/jsdom.d.ts', () => {
    const pkg = JSON.parse(
      fs.readFileSync(path.join(THUMPIKS_ROOT, 'package.json'), 'utf8')
    );

    expect(pkg.dependencies?.dompurify).toBeDefined();
    expect(pkg.dependencies?.jsdom).toBeDefined();
    expect(pkg.devDependencies?.['@types/jsdom']).toBeDefined();
    expect(fs.existsSync(path.join(SRC_ROOT, 'types', 'jsdom.d.ts'))).toBe(
      false
    );
  });
});

describe('PR #28 Qodo #5 (4c34ef8e): Redis reconnect reconciliation for bumped project cache versions', () => {
  it('CacheService defines setVersionToken & reconcilePendingVersions and flushes fresh token while clearing stale fallback entries and preserving mid-flight bumps', async () => {
    const cache = CacheService.getInstance() as any;
    expect(typeof cache.setVersionToken).toBe('function');
    expect(typeof cache.reconcilePendingVersions).toBe('function');

    const versionKey = 'cache:v:projects:u:u-reconcile';
    const staleFallbackKey = 'proj:u:u-reconcile:vOld:list';

    // Simulate outage: Redis unavailable
    cache.redis = null;
    cache.isRedisAvailable = false;
    await cache.set(staleFallbackKey, { stale: true }, 300);
    await cache.setVersionToken(versionKey, 'v-dirty', 86400);
    expect(await cache.get(versionKey)).toBe('v-dirty');

    // Simulate reconnect with stubbed Redis client
    const setexCalls: Array<[string, number, string]> = [];
    const mockRedis = {
      status: 'ready',
      setex: jest.fn(async (k: string, ttl: number, val: string) => {
        setexCalls.push([k, ttl, val]);
        // Simulate a newer bump arriving mid-flight while flushing v-dirty
        if (val === 'v-dirty' || val !== 'v-midflight') {
          await cache.setVersionToken(versionKey, 'v-midflight', 86400);
        }
        return 'OK';
      }),
      get: jest.fn(async () => 'v-stale-redis'),
      del: jest.fn(async () => 1),
    };
    cache.redis = mockRedis;
    cache.isRedisAvailable = true;

    await cache.reconcilePendingVersions();

    expect(setexCalls.length).toBeGreaterThanOrEqual(1);
    const flushedForKey = setexCalls.filter(c => c[0] === versionKey);
    expect(flushedForKey.length).toBeGreaterThanOrEqual(1);
    expect(flushedForKey[0]![2]).not.toBe('v-stale-redis');
    // Stale non-version fallback entry cleared
    expect(cache.inMemoryCache.has(staleFallbackKey)).toBe(false);
    // Mid-flight bump preserved (not dropped during reconciliation)
    expect(await cache.get(versionKey)).toBe('v-midflight');

    // Reset stub
    cache.redis = null;
    cache.isRedisAvailable = false;
  });

  it('bumpUserProjectCacheVersion calls cache.setVersionToken when defined', async () => {
    const mockVersionCache = {
      get: jest.fn(),
      set: jest.fn(),
      setIfNotExists: jest.fn(),
      setVersionToken: jest.fn().mockResolvedValue(undefined),
    } as any;

    const token = await bumpUserProjectCacheVersion(mockVersionCache, 'u-1');

    expect(mockVersionCache.setVersionToken).toHaveBeenCalledWith(
      'cache:v:projects:u:u-1',
      token,
      86400
    );
    expect(mockVersionCache.set).not.toHaveBeenCalled();
  });
});
