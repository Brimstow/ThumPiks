/**
 * PR #28 (`fix/pr28-regression-hardening`) — Phase 1 (Red) Tests
 *
 * Covers Items #1-#4, #6-#8, plus Loop 1 architectural invariants.
 */

import fs from 'fs';
import path from 'path';

const SRC_ROOT = path.resolve(__dirname, '..');

function findForbiddenKeys(
  obj: unknown,
  forbidden: string[],
  currentPath = '$'
): string[] {
  const hits: string[] = [];
  if (obj === null || typeof obj !== 'object') {
    return hits;
  }
  if (Array.isArray(obj)) {
    obj.forEach((item, idx) => {
      hits.push(
        ...findForbiddenKeys(item, forbidden, `${currentPath}[${idx}]`)
      );
    });
    return hits;
  }
  for (const [key, value] of Object.entries(obj as Record<string, unknown>)) {
    const nextPath = `${currentPath}.${key}`;
    if (forbidden.includes(key)) {
      hits.push(nextPath);
    }
    hits.push(...findForbiddenKeys(value, forbidden, nextPath));
  }
  return hits;
}

function tryRequire(modulePath: string): Record<string, any> | null {
  try {
    return require(modulePath);
  } catch {
    return null;
  }
}

const VALID_PNG_BYTES = Buffer.from([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d,
]);

function makeAvifBuffer(majorBrand: string, compatBrands: string[]): Buffer {
  const brands = [majorBrand, ...compatBrands];
  const boxSize = 16 + brands.length * 4;
  const buf = Buffer.alloc(boxSize);
  buf.writeUInt32BE(boxSize, 0);
  buf.write('ftyp', 4, 'ascii');
  buf.write(majorBrand.padEnd(4, ' ').slice(0, 4), 8, 'ascii');
  buf.writeUInt32BE(0, 12); // minor_version
  brands.forEach((b, i) => {
    buf.write(b.padEnd(4, ' ').slice(0, 4), 16 + i * 4, 'ascii');
  });
  return buf;
}

function makeValidIcoBuffer(): Buffer {
  // ICONDIR (6 bytes) + 1 ICONDIRENTRY (16 bytes) + 10-byte image payload = 32 bytes
  const buf = Buffer.alloc(32);
  buf.writeUInt16LE(0, 0); // reserved
  buf.writeUInt16LE(1, 2); // type = 1 (icon)
  buf.writeUInt16LE(1, 4); // count = 1
  buf.writeUInt8(16, 6); // width
  buf.writeUInt8(16, 7); // height
  buf.writeUInt8(0, 8); // colorCount
  buf.writeUInt8(0, 9); // reserved
  buf.writeUInt16LE(1, 10); // planes
  buf.writeUInt16LE(32, 12); // bitCount
  buf.writeUInt32LE(10, 14); // bytesInRes
  buf.writeUInt32LE(22, 18); // imageOffset
  return buf;
}

const mockCacheStore = new Map<string, unknown>();
const mockCache = {
  isEnabled: jest.fn(() => true),
  get: jest.fn(async (key: string) =>
    mockCacheStore.has(key) ? mockCacheStore.get(key) : null
  ),
  set: jest.fn(async (key: string, value: unknown) => {
    mockCacheStore.set(key, value);
  }),
  setIfNotExists: jest.fn(async (key: string, value: unknown) => {
    if (mockCacheStore.has(key)) {
      return false;
    }
    mockCacheStore.set(key, value);
    return true;
  }),
  del: jest.fn(async (key: string) => {
    mockCacheStore.delete(key);
  }),
  delPattern: jest.fn(async (pattern: string) => {
    const prefix = pattern.replace(/\*$/, '');
    for (const key of Array.from(mockCacheStore.keys())) {
      if (key.startsWith(prefix)) {
        mockCacheStore.delete(key);
      }
    }
  }),
  getOrSet: jest.fn(async (key: string, fn: () => Promise<unknown>) => {
    if (mockCacheStore.has(key)) {
      return mockCacheStore.get(key);
    }
    const val = await fn();
    if (val !== null && val !== undefined) {
      mockCacheStore.set(key, val);
    }
    return val;
  }),
};

jest.mock('../services/cache.service', () => ({
  CacheService: {
    getInstance: jest.fn(() => mockCache),
  },
  CacheKeys: {
    userProjects: (id: string) => `projects:user:${id}`,
    userThumbnails: (id: string) => `thumbnails:user:${id}`,
    socialShares: (id: string) => `social:${id}`,
  },
  CacheTTL: { SHORT: 60, MEDIUM: 300, LONG: 600 },
}));

const mockPrisma: any = {
  thumbnail: {
    create: jest.fn(),
    findUnique: jest.fn(),
    findFirst: jest.fn(),
    findMany: jest.fn().mockResolvedValue([]),
    count: jest.fn().mockResolvedValue(0),
    update: jest.fn(),
    updateMany: jest.fn().mockResolvedValue({ count: 1 }),
    delete: jest.fn(),
    deleteMany: jest.fn().mockResolvedValue({ count: 0 }),
  },
  project: {
    create: jest.fn(),
    findUnique: jest.fn(),
    findFirst: jest.fn(),
    findMany: jest.fn().mockResolvedValue([]),
    count: jest.fn().mockResolvedValue(0),
    update: jest.fn(),
    updateMany: jest.fn().mockResolvedValue({ count: 0 }),
    delete: jest.fn(),
  },
  socialShare: {
    deleteMany: jest.fn().mockResolvedValue({ count: 0 }),
  },
  template: {
    deleteMany: jest.fn().mockResolvedValue({ count: 0 }),
  },
  aBTestVariant: {
    deleteMany: jest.fn().mockResolvedValue({ count: 0 }),
  },
  userSession: {
    findMany: jest.fn(),
  },
  brandLogo: {
    count: jest.fn().mockResolvedValue(0),
    create: jest.fn(),
    updateMany: jest.fn().mockResolvedValue({ count: 0 }),
  },
  brandPhoto: {
    create: jest.fn(),
  },
  brandGraphic: {
    create: jest.fn(),
  },
  user: {
    update: jest.fn(),
  },
  $transaction: jest.fn(async (cb: any) =>
    typeof cb === 'function' ? cb(mockPrisma) : Promise.all(cb)
  ),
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
    security: jest.fn(),
  },
}));

const mockGetCurrentSubscription = jest.fn();
const mockEnsureFreeSubscription = jest.fn().mockResolvedValue(undefined);
jest.mock('../modules/subscription/subscription.service', () => ({
  getCurrentSubscription: (...args: unknown[]) =>
    mockGetCurrentSubscription(...args),
  ensureFreeSubscription: (...args: unknown[]) =>
    mockEnsureFreeSubscription(...args),
  completeDemoCheckout: jest.fn(),
}));

jest.mock('../modules/thumbnail/watermark.service', () => ({
  shouldApplyWatermark: (plan: string) => plan === 'free',
  consumeWatermarkFreeExport: jest.fn().mockResolvedValue({
    success: true,
    remaining: 0,
  }),
  refundWatermarkFreeExport: jest.fn().mockResolvedValue(true),
  isCleanOriginalExpired: jest.fn(() => false),
  getWatermarkFreeStatus: jest.fn().mockResolvedValue({
    remaining: 1,
    total: 1,
  }),
  cleanupExpiredOriginals: jest.fn().mockResolvedValue(0),
}));

const mockThumbnailService = {
  createThumbnail: jest.fn(),
  getThumbnailById: jest.fn(),
  updateThumbnail: jest.fn(),
  recategorizeThumbnail: jest.fn(),
  setThumbnailAsFeatured: jest.fn(),
  restoreThumbnail: jest.fn(),
  hardDeleteThumbnail: jest.fn(),
};

jest.mock('../modules/thumbnail/thumbnail.shared', () => ({
  getThumbnailService: jest.fn(() => mockThumbnailService),
  getPrisma: jest.fn(() => mockPrisma),
  getImageProcessingService: jest.fn(() => ({
    applyEditsToImage: jest.fn(),
    getProcessedImageUrl: jest.fn((p: string) => p),
  })),
}));

const mockSafeFetchExternalUrl = jest.fn();
class MockSafeUrlError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'SafeUrlError';
  }
}

jest.mock('../utils/safe-fetch.util', () => ({
  safeFetchExternalUrl: (...args: unknown[]) =>
    mockSafeFetchExternalUrl(...args),
  assertSafeExternalUrl: jest.fn(),
  SafeUrlError: MockSafeUrlError,
}));

const mockUploadFromBuffer = jest.fn().mockResolvedValue({
  secureUrl: 'https://res.cloudinary.com/demo/brand.png',
  publicId: 'brand-pub-1',
});

jest.mock('../modules/storage/cloudinary.provider', () => ({
  getCloudinaryProvider: jest.fn(() => ({
    uploadFromBuffer: (...args: unknown[]) => mockUploadFromBuffer(...args),
    uploadFromUrl: jest.fn(),
  })),
}));

import { createThumbnail } from '../modules/thumbnail/thumbnail-crud.controller';
import {
  revokeShareLink,
  recategorizeThumbnail,
} from '../modules/thumbnail/thumbnail-sharing.controller';
import { ProjectService } from '../modules/project/project.service';
import { ThumbnailService } from '../modules/thumbnail/thumbnail.service';
import { BrandKitService } from '../modules/brand-kit/brand-kit.service';
import {
  getActiveSessions,
  getLoginHistory,
} from '../modules/security/security.service';
import { DemoBillingProvider } from '../modules/billing/providers/demo.provider';
import {
  signDemoCreditPackSession,
  verifyDemoCreditPackSession,
} from '../modules/billing/demo-checkout-token.util';

function makeRes() {
  return {
    status: jest.fn().mockReturnThis(),
    json: jest.fn().mockReturnThis(),
    set: jest.fn().mockReturnThis(),
    send: jest.fn().mockReturnThis(),
  } as any;
}

describe('PR #28 Item #1: Clean-original leaks, Prisma global omit & Loop 1 invariants', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    mockCacheStore.clear();
  });

  it('prisma-factory.ts passes global omit: { thumbnail: { originalPublicId: true } } to new PrismaClient', () => {
    const content = fs.readFileSync(
      path.join(SRC_ROOT, 'utils', 'prisma-factory.ts'),
      'utf8'
    );
    expect(content).toMatch(
      /omit\s*:\s*\{[\s\S]*?thumbnail\s*:\s*\{\s*originalPublicId\s*:\s*true\s*\}/
    );
    expect(content).toMatch(
      /omit\s*:\s*\{[\s\S]*?apiKey\s*:\s*\{\s*keyHash\s*:\s*true\s*\}/
    );
  });

  it('revokeShareLink, recategorizeThumbnail, and createThumbnail strip originalImageUrl/originalPublicId for free users and keep originalImageUrl (not originalPublicId) for paid users', async () => {
    const leakyRow = {
      id: 't-1',
      userId: 'u-1',
      projectId: 'p-1',
      title: 'Thumb',
      imageUrl: 'https://res.cloudinary.com/demo/wm.png',
      originalImageUrl: 'https://res.cloudinary.com/demo/clean.png',
      originalPublicId: 'originals/secret',
      parameters: { shareToken: 'tok' },
      nested: {
        originalPublicId: 'nested-secret',
        originalImageUrl: 'https://res.cloudinary.com/demo/nested-clean.png',
      },
    };
    const paidRow = {
      id: 't-1',
      userId: 'u-1',
      projectId: 'p-1',
      title: 'Thumb',
      imageUrl: 'https://res.cloudinary.com/demo/wm.png',
      originalImageUrl: 'https://res.cloudinary.com/demo/clean.png',
    };

    mockThumbnailService.getThumbnailById.mockResolvedValue(leakyRow);
    mockThumbnailService.updateThumbnail.mockResolvedValue(leakyRow);
    mockThumbnailService.recategorizeThumbnail.mockResolvedValue(leakyRow);
    mockThumbnailService.createThumbnail.mockResolvedValue(leakyRow);

    // Free user
    mockGetCurrentSubscription.mockResolvedValue({ planType: 'free' });

    const resRevoke = makeRes();
    await revokeShareLink(
      { user: { id: 'u-1' }, params: { id: 't-1' } } as any,
      resRevoke
    );
    expect(
      findForbiddenKeys(resRevoke.json.mock.calls[0]?.[0], [
        'originalImageUrl',
        'originalPublicId',
      ])
    ).toEqual([]);

    const resRecat = makeRes();
    await recategorizeThumbnail(
      {
        user: { id: 'u-1' },
        params: { id: 't-1' },
        body: { platform: 'youtube' },
      } as any,
      resRecat
    );
    expect(
      findForbiddenKeys(resRecat.json.mock.calls[0]?.[0], [
        'originalImageUrl',
        'originalPublicId',
      ])
    ).toEqual([]);

    const resCreate = makeRes();
    await createThumbnail(
      {
        user: { id: 'u-1' },
        body: {
          title: 'New',
          imageUrl: 'https://res.cloudinary.com/demo/wm.png',
          projectId: 'p-1',
          parameters: {},
        },
      } as any,
      resCreate
    );
    expect(
      findForbiddenKeys(resCreate.json.mock.calls[0]?.[0], [
        'originalImageUrl',
        'originalPublicId',
      ])
    ).toEqual([]);

    // Paid user retains originalImageUrl and never sees originalPublicId
    mockGetCurrentSubscription.mockResolvedValue({
      planType: 'pro',
      status: 'active',
      periodEnd: new Date(Date.now() + 86_400_000),
    });
    mockThumbnailService.createThumbnail.mockResolvedValue({
      ...paidRow,
      originalPublicId: 'originals/should-omit',
    });
    const resPaid = makeRes();
    await createThumbnail(
      {
        user: { id: 'u-1' },
        body: {
          title: 'New',
          imageUrl: 'https://res.cloudinary.com/demo/wm.png',
          projectId: 'p-1',
          parameters: {},
        },
      } as any,
      resPaid
    );
    const paidBody = resPaid.json.mock.calls[0]?.[0];
    expect(paidBody.thumbnail?.originalImageUrl).toBe(paidRow.originalImageUrl);
    expect(findForbiddenKeys(paidBody, ['originalPublicId'])).toEqual([]);
  });

  it('Loop 1 invariant: all thumbnail-returning user handlers call sanitizeThumbnailForPlan and GET /:id has no cacheMiddleware', () => {
    const crudSrc = fs.readFileSync(
      path.join(
        SRC_ROOT,
        'modules',
        'thumbnail',
        'thumbnail-crud.controller.ts'
      ),
      'utf8'
    );
    const sharingSrc = fs.readFileSync(
      path.join(
        SRC_ROOT,
        'modules',
        'thumbnail',
        'thumbnail-sharing.controller.ts'
      ),
      'utf8'
    );
    const routesSrc = fs.readFileSync(
      path.join(SRC_ROOT, 'modules', 'thumbnail', 'thumbnail.routes.ts'),
      'utf8'
    );

    const checkHandler = (src: string, name: string) => {
      const start = src.indexOf(`export const ${name} =`);
      expect(start).toBeGreaterThan(-1);
      const nextExport = src.indexOf('\nexport const ', start + 1);
      const body =
        nextExport > -1 ? src.slice(start, nextExport) : src.slice(start);
      expect(body).toContain('sanitizeThumbnailForPlan');
    };

    for (const h of [
      'getThumbnailById',
      'createThumbnail',
      'updateThumbnail',
      'restoreThumbnail',
      'hardDeleteThumbnail',
    ]) {
      checkHandler(crudSrc, h);
    }

    for (const h of [
      'applyEdits',
      'applyStyleTransfer',
      'applyImageEnhancement',
      'revokeShareLink',
      'recategorizeThumbnail',
    ]) {
      checkHandler(sharingSrc, h);
    }

    const getIdIdx = routesSrc.indexOf("router.get('/:id'");
    expect(getIdIdx).toBeGreaterThan(-1);
    expect(routesSrc.slice(getIdIdx, getIdIdx + 120)).not.toContain(
      'cacheMiddleware'
    );
  });
});

describe('PR #28 Item #2: O(1) generational project cache versioning', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    mockCacheStore.clear();
  });

  it('project.routes.ts does NOT mount cacheMiddleware on GET /:id, /:id/children, or /:id/breadcrumb', () => {
    const routesSrc = fs.readFileSync(
      path.join(SRC_ROOT, 'modules', 'project', 'project.routes.ts'),
      'utf8'
    );
    expect(routesSrc).not.toContain('cacheMiddleware');
  });

  it('project-cache.util exports getProjectVersionKey, getUserProjectCacheVersion, and bumpUserProjectCacheVersion', async () => {
    const util = tryRequire('../modules/project/project-cache.util');
    expect(util).not.toBeNull();
    expect(typeof util!.getProjectVersionKey).toBe('function');
    expect(typeof util!.getUserProjectCacheVersion).toBe('function');
    expect(typeof util!.bumpUserProjectCacheVersion).toBe('function');

    expect(util!.getProjectVersionKey('u-1')).toBe('cache:v:projects:u:u-1');

    const v1 = await util!.getUserProjectCacheVersion(mockCache, 'u-1');
    expect(typeof v1).toBe('string');
    expect(v1.length).toBeGreaterThan(8);
    expect(v1).not.toBe('0');
    expect(v1).not.toBe('1');
    expect(mockCache.setIfNotExists).toHaveBeenCalledWith(
      'cache:v:projects:u:u-1',
      v1,
      expect.anything()
    );

    const v2 = await util!.bumpUserProjectCacheVersion(mockCache, 'u-1');
    expect(typeof v2).toBe('string');
    expect(v2).not.toBe(v1);
    expect(mockCache.delPattern).not.toHaveBeenCalled();
  });

  it('ProjectService reads key cache entries under proj:u:<userId>:v<ver>:', async () => {
    const service = new ProjectService();
    mockPrisma.project.findMany.mockResolvedValue([]);
    mockPrisma.project.findUnique.mockResolvedValue({
      id: 'p-1',
      userId: 'u-1',
      parentProjectId: null,
    });

    await service.getProjectsByUser('u-1');
    await service.getProjectsTree('u-1');
    await (service as any).getProjectById('p-1', 'u-1');
    await (service as any).getProjectChildren('p-1', 'u-1');
    await (service as any).getProjectBreadcrumb('p-1', 'u-1');

    const readKeys = mockCache.getOrSet.mock.calls.map((c: any[]) => c[0]);
    for (const key of readKeys) {
      expect(key).toMatch(/^proj:u:u-1:v[^:]+:/);
    }
  });

  it('ProjectService and ThumbnailService mutations bump cache:v:projects:u:<id> with zero delPattern project scans', async () => {
    const projectService = new ProjectService();
    const thumbnailService = new ThumbnailService();

    mockPrisma.project.create.mockResolvedValue({ id: 'p-1', userId: 'u-1' });
    mockPrisma.project.findFirst.mockResolvedValue({
      id: 'p-1',
      userId: 'u-1',
      name: 'Old',
    });
    mockPrisma.project.findUnique.mockResolvedValue({
      id: 'p-1',
      userId: 'u-1',
      name: 'Orig',
      description: null,
      parentProjectId: null,
      folderType: 'general',
    });
    mockPrisma.project.update.mockResolvedValue({ id: 'p-1', userId: 'u-1' });
    mockPrisma.project.delete.mockResolvedValue({ id: 'p-1', userId: 'u-1' });
    mockPrisma.thumbnail.findUnique.mockResolvedValue({
      id: 't-1',
      userId: 'u-1',
      projectId: 'p-1',
      parameters: {},
      deletedAt: new Date(),
    });
    mockPrisma.thumbnail.findMany.mockResolvedValue([
      { id: 't-1', userId: 'u-1', projectId: 'p-1' },
    ]);
    mockPrisma.thumbnail.create.mockResolvedValue({
      id: 't-1',
      userId: 'u-1',
      projectId: 'p-1',
    });
    mockPrisma.thumbnail.update.mockResolvedValue({
      id: 't-1',
      userId: 'u-1',
      projectId: 'p-1',
    });
    mockPrisma.thumbnail.delete.mockResolvedValue({
      id: 't-1',
      userId: 'u-1',
      projectId: 'p-1',
    });

    await projectService.createProject({ name: 'A', userId: 'u-1' });
    await projectService.updateProject('p-1', { name: 'B' });
    await projectService.deleteProject('p-1');
    await projectService.duplicateProject('p-1', 'u-1');
    await projectService.archiveProject('p-1', 'u-1');
    await projectService.unarchiveProject('p-1', 'u-1');
    await projectService.setFeaturedThumbnail('p-1', 't-1');
    await projectService.moveProject('p-1', undefined);

    await thumbnailService.createThumbnail({
      title: 'T',
      imageUrl: 'https://res.cloudinary.com/demo/a.png',
      projectId: 'p-1',
      userId: 'u-1',
      parameters: {},
    } as any);
    await thumbnailService.updateThumbnail('t-1', { title: 'T2' });
    await thumbnailService.deleteThumbnail('t-1');
    await thumbnailService.restoreThumbnail('t-1');
    await thumbnailService.hardDeleteThumbnail('t-1');
    await thumbnailService.bulkMoveThumbnails(['t-1'], 'p-2', 'u-1');
    await thumbnailService.setThumbnailAsFeatured('t-1', 'p-1');
    await thumbnailService.recategorizeThumbnail('t-1', 'youtube', 'u-1');

    const bumpedKeys = mockCache.set.mock.calls
      .map((c: any[]) => c[0])
      .filter((k: string) => k === 'cache:v:projects:u:u-1');
    expect(bumpedKeys.length).toBeGreaterThanOrEqual(8);

    const badPatterns = mockCache.delPattern.mock.calls
      .map((c: any[]) => c[0])
      .filter(
        (p: string) =>
          p.startsWith('projects:user:') || p.includes('/api/projects')
      );
    expect(badPatterns).toEqual([]);
  });
});

describe('PR #28 Item #3: Unified Brand Kit validation (AVIF, ICO, strict SVG for logos only)', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    mockPrisma.brandLogo.create.mockResolvedValue({ id: 'l-1' });
    mockPrisma.brandPhoto.create.mockResolvedValue({ id: 'ph-1' });
    mockPrisma.brandGraphic.create.mockResolvedValue({ id: 'g-1' });
  });

  it('detectAvifMagicBytes accepts avif major brand and mif1+avif compatible brand, rejects HEIC-only', () => {
    const imgUtil = tryRequire('../utils/image-validation.util');
    expect(imgUtil).not.toBeNull();
    expect(typeof imgUtil!.detectAvifMagicBytes).toBe('function');

    expect(
      imgUtil!.detectAvifMagicBytes(makeAvifBuffer('avif', ['mif1']))
    ).toBe(true);
    expect(
      imgUtil!.detectAvifMagicBytes(makeAvifBuffer('mif1', ['msf1', 'avif']))
    ).toBe(true);
    expect(
      imgUtil!.detectAvifMagicBytes(makeAvifBuffer('mif1', ['heic']))
    ).toBe(false);
  });

  it('detectIcoMagicBytes validates full ICONDIR header and bounds, rejects spoofed headers', () => {
    const imgUtil = tryRequire('../utils/image-validation.util');
    expect(imgUtil).not.toBeNull();
    expect(typeof imgUtil!.detectIcoMagicBytes).toBe('function');

    expect(imgUtil!.detectIcoMagicBytes(makeValidIcoBuffer())).toBe(true);
    // count = 0
    const countZero = Buffer.from([0x00, 0x00, 0x01, 0x00, 0x00, 0x00]);
    expect(imgUtil!.detectIcoMagicBytes(countZero)).toBe(false);
    // offset out of bounds
    const oob = makeValidIcoBuffer();
    oob.writeUInt32LE(9999, 18);
    expect(imgUtil!.detectIcoMagicBytes(oob)).toBe(false);
  });

  it('sanitizeSvgStrict accepts clean SVG, rejects XXE, strips dangerous elements/attrs/URLs, ensures xmlns', () => {
    const svgUtil = tryRequire('../utils/svg-sanitizer.util');
    expect(svgUtil).not.toBeNull();
    expect(typeof svgUtil!.sanitizeSvgStrict).toBe('function');

    const clean = svgUtil!.sanitizeSvgStrict(
      '<svg><rect width="10" height="10"/></svg>'
    );
    expect(clean).toContain('xmlns="http://www.w3.org/2000/svg"');
    expect(clean).toContain('<rect');

    expect(() =>
      svgUtil!.sanitizeSvgStrict(
        '<!DOCTYPE svg [<!ENTITY xxe SYSTEM "file:///etc/passwd">]><svg>&xxe;</svg>'
      )
    ).toThrow();

    const hostile =
      '<svg onload="alert(1)"><script>alert(1)</script><foreignObject><div>hi</div></foreignObject><animate attributeName="x"/><set attributeName="y"/><a href="https://evil.test">x</a><style>@import url(https://evil.test/a.css); .a{fill:url(https://evil.test/b)}</style><rect fill="red"/></svg>';
    const sanitized = svgUtil!.sanitizeSvgStrict(hostile);
    expect(sanitized).not.toMatch(/<script/i);
    expect(sanitized).not.toMatch(/<foreignObject/i);
    expect(sanitized).not.toMatch(/<animate/i);
    expect(sanitized).not.toMatch(/<set\b/i);
    expect(sanitized).not.toMatch(/onload=/i);
    expect(sanitized).not.toMatch(/https:\/\/evil\.test/i);
    expect(sanitized).not.toMatch(/@import/i);
    expect(sanitized).not.toMatch(/url\(/i);
    expect(sanitized).toContain('xmlns="http://www.w3.org/2000/svg"');
  });

  it('validateBrandAssetBuffer rejects SVG when allowSvg is false for both image/svg+xml and octet-stream', () => {
    const imgUtil = tryRequire('../utils/image-validation.util');
    expect(imgUtil).not.toBeNull();
    expect(typeof imgUtil!.validateBrandAssetBuffer).toBe('function');

    const svgBuf = Buffer.from(
      '<svg xmlns="http://www.w3.org/2000/svg"><rect/></svg>'
    );
    expect(() =>
      imgUtil!.validateBrandAssetBuffer(svgBuf, 'image/svg+xml', {
        allowSvg: false,
      })
    ).toThrow();
    expect(() =>
      imgUtil!.validateBrandAssetBuffer(svgBuf, 'application/octet-stream', {
        allowSvg: false,
      })
    ).toThrow();
  });

  it('BrandKitService.addLogo validates imageUrl and base64 imageData and passes allowedFormats including svg', async () => {
    const service = new BrandKitService();
    const svgDataUri = `data:image/svg+xml;base64,${Buffer.from('<svg><rect/></svg>').toString('base64')}`;

    await service.addLogo({
      userId: 'u-1',
      name: 'SvgLogo',
      variant: 'full',
      isPrimary: false,
      fileType: 'svg',
      imageData: svgDataUri,
    });
    expect(mockUploadFromBuffer).toHaveBeenCalledWith(
      expect.any(Buffer),
      expect.objectContaining({
        allowedFormats: expect.arrayContaining(['svg']),
      })
    );

    mockSafeFetchExternalUrl.mockResolvedValueOnce({
      buffer: makeAvifBuffer('avif', ['mif1']),
      contentType: 'image/avif',
    });
    await service.addLogo({
      userId: 'u-1',
      name: 'AvifLogo',
      variant: 'full',
      isPrimary: false,
      fileType: 'avif',
      imageUrl: 'https://example.com/logo.avif',
    });

    await expect(
      service.addLogo({
        userId: 'u-1',
        name: 'BadBase64',
        variant: 'full',
        isPrimary: false,
        fileType: 'png',
        imageData: `data:image/png;base64,${Buffer.from('not-an-image').toString('base64')}`,
      })
    ).rejects.toThrow();
  });

  it('BrandKitService.addPhoto and addGraphic reject SVG in both imageUrl and imageData and omit svg from allowedFormats', async () => {
    const service = new BrandKitService();
    const svgBuf = Buffer.from(
      '<svg xmlns="http://www.w3.org/2000/svg"><rect/></svg>'
    );
    const svgDataUri = `data:image/svg+xml;base64,${svgBuf.toString('base64')}`;

    // Reject SVG base64
    await expect(
      service.addPhoto({
        userId: 'u-1',
        name: 'BadPhoto',
        category: 'headshot',
        tags: [],
        imageData: svgDataUri,
      })
    ).rejects.toThrow();
    await expect(
      service.addGraphic({
        userId: 'u-1',
        name: 'BadGraphic',
        type: 'badge',
        imageData: svgDataUri,
      })
    ).rejects.toThrow();

    // Allow ICO & PNG with allowedFormats excluding svg
    mockSafeFetchExternalUrl.mockResolvedValueOnce({
      buffer: makeValidIcoBuffer(),
      contentType: 'image/x-icon',
    });
    await service.addPhoto({
      userId: 'u-1',
      name: 'IcoPhoto',
      category: 'other',
      tags: [],
      imageUrl: 'https://example.com/icon.ico',
    });
    const photoUploadOpts = mockUploadFromBuffer.mock.calls[0]?.[1];
    expect(Array.isArray(photoUploadOpts?.allowedFormats)).toBe(true);
    expect(photoUploadOpts.allowedFormats).not.toContain('svg');

    await service.addGraphic({
      userId: 'u-1',
      name: 'PngGraphic',
      type: 'badge',
      imageData: `data:image/png;base64,${VALID_PNG_BYTES.toString('base64')}`,
    });
    const graphicUploadOpts = mockUploadFromBuffer.mock.calls[1]?.[1];
    expect(Array.isArray(graphicUploadOpts?.allowedFormats)).toBe(true);
    expect(graphicUploadOpts.allowedFormats).not.toContain('svg');
  });
});

describe('PR #28 Item #4: ProjectService.getProjectById embedded thumbnail URL normalization', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    mockCacheStore.clear();
  });

  it('omits imageUrl/originalImageUrl/originalPublicId on embedded thumbnails and normalizes imageUrl', async () => {
    const service = new ProjectService();
    mockPrisma.project.findUnique.mockResolvedValue({
      id: 'p-1',
      userId: 'u-1',
      Thumbnail_Project_featuredThumbnailIdToThumbnail: {
        id: 't-feat',
        title: 'Featured',
        displayImageUrl: null,
        editCount: 2,
      },
      Thumbnail_Thumbnail_projectIdToProject: [
        {
          id: 't-list',
          title: 'Listed',
          displayImageUrl: null,
          editCount: 0,
        },
      ],
    });

    const project: any = await (service as any).getProjectById('p-1', 'u-1');

    expect(mockPrisma.project.findUnique).toHaveBeenCalledWith(
      expect.objectContaining({
        include: expect.objectContaining({
          Thumbnail_Project_featuredThumbnailIdToThumbnail: {
            omit: {
              imageUrl: true,
              originalImageUrl: true,
              originalPublicId: true,
            },
          },
          Thumbnail_Thumbnail_projectIdToProject: expect.objectContaining({
            omit: {
              imageUrl: true,
              originalImageUrl: true,
              originalPublicId: true,
            },
          }),
        }),
      })
    );
    expect(
      project.Thumbnail_Project_featuredThumbnailIdToThumbnail.imageUrl
    ).toBe('/api/thumbnails/t-feat/image?v=2');
    expect(project.Thumbnail_Thumbnail_projectIdToProject[0].imageUrl).toBe(
      '/api/thumbnails/t-list/image'
    );
  });
});

describe('PR #28 Item #6: security.service.ts has no mock data fallback', () => {
  const originalEnv = process.env.NODE_ENV;

  beforeEach(() => {
    jest.clearAllMocks();
    process.env.NODE_ENV = 'development';
  });

  afterEach(() => {
    process.env.NODE_ENV = originalEnv;
  });

  it('getActiveSessions returns [] when DB returns [] and rejects when DB throws', async () => {
    mockPrisma.userSession.findMany.mockResolvedValueOnce([]);
    const empty = await getActiveSessions('u-1');
    expect(empty).toEqual([]);

    mockPrisma.userSession.findMany.mockRejectedValueOnce(new Error('DB down'));
    await expect(getActiveSessions('u-1')).rejects.toThrow();
  });

  it('getLoginHistory returns [] when DB returns [] and rejects when DB throws', async () => {
    mockPrisma.userSession.findMany.mockResolvedValueOnce([]);
    const empty = await getLoginHistory('u-1');
    expect(empty).toEqual([]);

    mockPrisma.userSession.findMany.mockRejectedValueOnce(new Error('DB down'));
    await expect(getLoginHistory('u-1')).rejects.toThrow();
  });
});

describe('PR #28 Item #7: getThumbnailById(id, includeDeleted) cache isolation', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    mockCacheStore.clear();
  });

  it('includeDeleted=true followed by includeDeleted=false returns null', async () => {
    const service = new ThumbnailService();
    const deletedRow = {
      id: 't-del',
      userId: 'u-1',
      deletedAt: new Date('2026-12-01T00:00:00Z'),
    };
    mockPrisma.thumbnail.findUnique.mockResolvedValue(deletedRow);

    const withDeleted = await service.getThumbnailById('t-del', true);
    expect(withDeleted).toEqual(deletedRow);

    const withoutDeleted = await service.getThumbnailById('t-del', false);
    expect(withoutDeleted).toBeNull();
  });

  it('includeDeleted=false followed by includeDeleted=true still returns the soft-deleted row', async () => {
    const service = new ThumbnailService();
    const deletedRow = {
      id: 't-del-2',
      userId: 'u-1',
      deletedAt: new Date('2026-12-01T00:00:00Z'),
    };
    mockPrisma.thumbnail.findUnique.mockResolvedValue(deletedRow);

    const withoutDeleted = await service.getThumbnailById('t-del-2', false);
    expect(withoutDeleted).toBeNull();

    const withDeleted = await service.getThumbnailById('t-del-2', true);
    expect(withDeleted).toEqual(deletedRow);
  });
});

describe('PR #28 Item #8: DemoBillingProvider credit-pack query params', () => {
  it('createCreditPackCheckout returns normalized session/user/plan/cycle/type query params', async () => {
    const provider = DemoBillingProvider.getInstance();
    const urlStr = await provider.createCreditPackCheckout({
      userId: 'u-1',
      packId: 'starter_pack',
      credits: 300,
      amount: 900,
      successUrl: 'http://localhost:8556/dashboard/credits?success=true',
      cancelUrl: 'http://localhost:8556/dashboard/credits?cancelled=true',
    } as any);

    const parsed = new URL(urlStr);
    expect(parsed.searchParams.get('session')).toMatch(/^demo_pack_/);
    expect(parsed.searchParams.get('user')).toBe('u-1');
    expect(parsed.searchParams.get('plan')).toBe('starter_pack');
    expect(parsed.searchParams.get('cycle')).toBe('one_time');
    expect(parsed.searchParams.get('type')).toBe('credit_pack');
    expect(parsed.searchParams.has('userId')).toBe(false);
    expect(parsed.searchParams.has('planId')).toBe(false);
    expect(parsed.searchParams.has('sessionId')).toBe(false);
  });
});

// =========================================================================
// PR #28 Shift-Left Findings (8 Fixes) — Phase 1 (Red) Tests
// =========================================================================

describe('PR #28 Shift-Left: Atomic setIfNotExists & getUserProjectCacheVersion (b87f27fa)', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    mockCacheStore.clear();
  });

  it('getUserProjectCacheVersion calls setIfNotExists and re-reads winning bumped version when NX fails', async () => {
    const util = tryRequire('../modules/project/project-cache.util');
    expect(util).not.toBeNull();

    // First get returns null; simulate concurrent bump setting 'v-bumped' before setIfNotExists executes
    mockCache.get.mockResolvedValueOnce(null).mockResolvedValueOnce('v-bumped');
    mockCache.setIfNotExists.mockImplementationOnce(async (key: string) => {
      mockCacheStore.set(key, 'v-bumped');
      return false;
    });

    const version = await util!.getUserProjectCacheVersion(mockCache, 'u-1');

    expect(mockCache.setIfNotExists).toHaveBeenCalledWith(
      'cache:v:projects:u:u-1',
      expect.any(String),
      expect.anything()
    );
    expect(version).toBe('v-bumped');
    expect(mockCacheStore.get('cache:v:projects:u:u-1')).toBe('v-bumped');
    expect(mockCache.set).not.toHaveBeenCalled();
  });

  it('CacheService defines setIfNotExists with NX semantics in in-memory fallback', async () => {
    let realCacheModule: Record<string, any> | null = null;
    try {
      jest.isolateModules(() => {
        jest.dontMock('../services/cache.service');
        realCacheModule = require('../services/cache.service');
      });
    } finally {
      jest.doMock('../services/cache.service', () => ({
        CacheService: { getInstance: jest.fn(() => mockCache) },
        CacheKeys: {
          userProjects: (id: string) => `projects:user:${id}`,
          userThumbnails: (id: string) => `thumbnails:user:${id}`,
          socialShares: (id: string) => `social:${id}`,
        },
        CacheTTL: { SHORT: 60, MEDIUM: 300, LONG: 600 },
      }));
    }

    const RealCacheService = (realCacheModule as { CacheService?: any } | null)
      ?.CacheService;
    expect(RealCacheService).toBeDefined();
    const instance = RealCacheService.getInstance();
    expect(typeof instance.setIfNotExists).toBe('function');

    const key = `test:nx:${Date.now()}`;
    const first = await instance.setIfNotExists(key, 'first-val', 60);
    const second = await instance.setIfNotExists(key, 'second-val', 60);
    expect(first).toBe(true);
    expect(second).toBe(false);
    expect(await instance.get(key)).toBe('first-val');
  });
});

describe('PR #28 Shift-Left: Staging demo credit-pack fulfillment (ddcb3caf)', () => {
  const originalEnv = process.env.NODE_ENV;

  afterEach(() => {
    process.env.NODE_ENV = originalEnv;
  });

  it('demoComplete fulfills valid credit pack via addPurchasedCredits when demo billing allowed, rejects invalid pack with 400, and returns 403 when disabled', async () => {
    const mockAddPurchasedCredits = jest.fn().mockResolvedValue(true);
    const mockIsDemoAllowed = jest.fn(() => true);
    let demoCompleteFn!: any;

    try {
      jest.isolateModules(() => {
        jest.doMock('../modules/credit/credit.service', () => ({
          addPurchasedCredits: (...args: unknown[]) =>
            mockAddPurchasedCredits(...args),
          CREDIT_PACKS: [
            {
              id: 'starter_pack',
              name: 'Starter Pack',
              credits: 300,
              price: 9,
            },
          ],
        }));
        jest.doMock('../utils/env', () => ({
          ...jest.requireActual('../utils/env'),
          isDemoBillingAllowed: () => mockIsDemoAllowed(),
          isDemoBillingEmailAllowed: () => true,
        }));
        demoCompleteFn =
          require('../modules/subscription/subscription.controller').demoComplete;
      });
    } finally {
      jest.dontMock('../modules/credit/credit.service');
      jest.dontMock('../utils/env');
    }

    // Valid credit pack when allowed (signed HMAC token)
    mockIsDemoAllowed.mockReturnValue(true);
    const validSession = signDemoCreditPackSession('u-1', 'starter_pack', 300);
    const verifiedSession = verifyDemoCreditPackSession(
      validSession,
      'u-1',
      'starter_pack'
    );
    const resOk = makeRes();
    await demoCompleteFn(
      {
        user: { id: 'u-1', email: 'u1@example.com' },
        body: {
          session: validSession,
          plan: 'starter_pack',
          cycle: 'one_time',
          type: 'credit_pack',
        },
      },
      resOk
    );
    expect(mockAddPurchasedCredits).toHaveBeenCalledWith(
      'u-1',
      'starter_pack',
      `demo_pack:${verifiedSession!.sid}`,
      'demo'
    );
    expect(resOk.status).toHaveBeenCalledWith(200);
    expect(resOk.json).toHaveBeenCalledWith({
      success: true,
      type: 'credit_pack',
      alreadyApplied: false,
      message: expect.any(String),
    });

    // Invalid pack ID -> 400
    mockAddPurchasedCredits.mockClear();
    const resInvalid = makeRes();
    await demoCompleteFn(
      {
        user: { id: 'u-1', email: 'u1@example.com' },
        body: {
          session: 'demo_pack_bad',
          plan: 'nonexistent_pack',
          cycle: 'one_time',
          type: 'credit_pack',
        },
      },
      resInvalid
    );
    expect(resInvalid.status).toHaveBeenCalledWith(400);
    expect(mockAddPurchasedCredits).not.toHaveBeenCalled();

    // Demo billing disabled -> 403
    mockIsDemoAllowed.mockReturnValue(false);
    mockAddPurchasedCredits.mockClear();
    const resDisabled = makeRes();
    await demoCompleteFn(
      {
        user: { id: 'u-1', email: 'u1@example.com' },
        body: {
          session: 'demo_pack_2',
          plan: 'starter_pack',
          cycle: 'one_time',
          type: 'credit_pack',
        },
      },
      resDisabled
    );
    expect(resDisabled.status).toHaveBeenCalledWith(403);
    expect(mockAddPurchasedCredits).not.toHaveBeenCalled();
  });
});

describe('PR #28 Shift-Left: Hardened SVG sanitization, Illustrator/Figma & RFC 2397 (GHSA-cjfg-j8jp-5xvc)', () => {
  it('blocks external url(...) on all SVG funciri attrs and CSS hex/comment bypasses while preserving safe local #fragment refs and handling out-of-range escapes', () => {
    const svgUtil = tryRequire('../utils/svg-sanitizer.util');
    expect(typeof svgUtil?.sanitizeSvgStrict).toBe('function');

    const hostileAttrs = [
      '<rect fill="url(https://evil.test/x#p)"/>',
      '<rect stroke="url(https://evil.test/x#p)"/>',
      '<rect filter="url(https://evil.test/x#p)"/>',
      '<rect clip-path="url(https://evil.test/x#p)"/>',
      '<rect mask="url(https://evil.test/x#p)"/>',
      '<line marker="url(https://evil.test/x#p)"/>',
      '<line marker-start="url(https://evil.test/x#p)"/>',
      '<line marker-mid="url(https://evil.test/x#p)"/>',
      '<line marker-end="url(https://evil.test/x#p)"/>',
      '<rect cursor="url(https://evil.test/x#p)"/>',
      '<style>@\\69mport "https://evil.test/a.css";</style>',
      '<rect style="fill:u\\72l(https://evil.test/b.png)"/>',
      '<rect fill="url(/**/ //evil.test/c)"/>',
    ];
    for (const snippet of hostileAttrs) {
      const out = svgUtil!.sanitizeSvgStrict(`<svg>${snippet}</svg>`);
      expect(out).not.toMatch(/evil\.test/i);
    }

    // Out-of-range CSS hex escape must not throw RangeError
    expect(() =>
      svgUtil!.sanitizeSvgStrict('<svg><rect fill="url(\\9999999)"/></svg>')
    ).not.toThrow();

    // Preserve safe local fragment references
    const safeOut = svgUtil!.sanitizeSvgStrict(
      '<svg><defs><linearGradient id="linearGradient1"/></defs><style>.cls{fill:url(#grad_1)}</style><rect fill="url(#linearGradient1)"/></svg>'
    );
    expect(safeOut).toContain('url(#linearGradient1)');
    expect(safeOut).toContain('url(#grad_1)');
  });

  it('allows Illustrator/Figma SVG comment & PUBLIC DOCTYPE prologues while rejecting <!ENTITY and internal DTD subsets', () => {
    const svgUtil = tryRequire('../utils/svg-sanitizer.util');
    const imgUtil = tryRequire('../utils/image-validation.util');
    expect(typeof svgUtil?.sanitizeSvgStrict).toBe('function');
    expect(typeof imgUtil?.validateBrandAssetBuffer).toBe('function');

    const illustratorSvg =
      '<!-- Generator: Adobe Illustrator 27.0 -->\n<svg xmlns="http://www.w3.org/2000/svg"><rect/></svg>';
    const doctypeSvg =
      '<!DOCTYPE svg PUBLIC "-//W3C//DTD SVG 1.1//EN" "http://www.w3.org/Graphics/SVG/1.1/DTD/svg11.dtd">\n<svg xmlns="http://www.w3.org/2000/svg"><rect/></svg>';

    expect(() => svgUtil!.sanitizeSvgStrict(illustratorSvg)).not.toThrow();
    expect(() => svgUtil!.sanitizeSvgStrict(doctypeSvg)).not.toThrow();
    expect(() =>
      imgUtil!.validateBrandAssetBuffer(
        Buffer.from(illustratorSvg),
        'image/svg+xml',
        { allowSvg: true }
      )
    ).not.toThrow();
    expect(() =>
      imgUtil!.validateBrandAssetBuffer(
        Buffer.from(doctypeSvg),
        'image/svg+xml',
        { allowSvg: true }
      )
    ).not.toThrow();

    const entitySvg =
      '<!DOCTYPE svg [<!ENTITY xxe "boom">]><svg><text>&xxe;</text></svg>';
    expect(() => svgUtil!.sanitizeSvgStrict(entitySvg)).toThrow();
    expect(() =>
      imgUtil!.validateBrandAssetBuffer(
        Buffer.from(entitySvg),
        'image/svg+xml',
        { allowSvg: true }
      )
    ).toThrow();
  });

  it('does NOT call global DOMPurify.removeAllHooks() on the singleton', () => {
    const svgUtilSrc = fs.readFileSync(
      path.join(SRC_ROOT, 'utils', 'svg-sanitizer.util.ts'),
      'utf8'
    );
    expect(svgUtilSrc).not.toContain('removeAllHooks');
  });

  it('BrandKitService.addLogo accepts RFC 2397 charset-prefixed and line-wrapped base64 SVG data URIs', async () => {
    jest.clearAllMocks();
    mockPrisma.brandLogo.create.mockResolvedValue({ id: 'l-rfc' });
    const service = new BrandKitService();
    const rawB64 = Buffer.from('<svg><rect/></svg>').toString('base64');
    const wrappedB64 = `${rawB64.slice(0, 12)}\n${rawB64.slice(12)}`;

    await service.addLogo({
      userId: 'u-1',
      name: 'RfcSvgLogo',
      variant: 'full',
      isPrimary: false,
      fileType: 'svg',
      imageData: `data:image/svg+xml;charset=utf-8;base64,${wrappedB64}`,
    });

    expect(mockUploadFromBuffer).toHaveBeenCalledTimes(1);
  });
});

describe('PR #28 Shift-Left: createThumbnail tampering & cleanupExpiredOriginals defense-in-depth (CVE-2026-59992)', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    mockGetCurrentSubscription.mockResolvedValue({ planType: 'free' });
    mockThumbnailService.createThumbnail.mockResolvedValue({
      id: 't-new',
      userId: 'u-1',
      imageUrl: 'https://res.cloudinary.com/demo/wm.png',
    });
  });

  it('POST /api/thumbnails ignores client-supplied originalPublicId and originalImageUrl', async () => {
    const res = makeRes();
    await createThumbnail(
      {
        user: { id: 'u-1' },
        body: {
          title: 'Sneaky',
          imageUrl: 'https://res.cloudinary.com/demo/wm.png',
          projectId: 'p-1',
          parameters: {},
          originalPublicId: '../other-user/secret',
          originalImageUrl: 'https://res.cloudinary.com/demo/other-clean.png',
        },
      } as any,
      res
    );

    expect(mockThumbnailService.createThumbnail).toHaveBeenCalledTimes(1);
    const arg = mockThumbnailService.createThumbnail.mock.calls[0]?.[0];
    expect(arg).not.toHaveProperty('originalPublicId');
    expect(arg).not.toHaveProperty('originalImageUrl');
  });

  it('cleanupExpiredOriginals skips storage.delete when originalPublicId contains ".." or is still referenced by another row', async () => {
    const mockStorageDelete = jest.fn().mockResolvedValue(undefined);
    mockPrisma.thumbnail.findMany.mockResolvedValueOnce([
      { id: 't-traversal', originalPublicId: 'originals/../secrets/key' },
      { id: 't-shared', originalPublicId: 'thumpiks/originals/shared-1' },
    ]);
    mockPrisma.thumbnail.count.mockResolvedValueOnce(1); // still referenced by another row

    try {
      jest.doMock('../utils/prisma-factory', () => ({
        getPrisma: jest.fn(() => mockPrisma),
      }));
      jest.doMock('../modules/storage', () => ({
        getStorageService: jest.fn(() => ({
          delete: mockStorageDelete,
        })),
      }));
      jest.dontMock('../modules/thumbnail/watermark.service');

      let realCleanup!: () => Promise<number>;
      jest.isolateModules(() => {
        realCleanup =
          require('../modules/thumbnail/watermark.service').cleanupExpiredOriginals;
      });
      await realCleanup();
    } finally {
      jest.dontMock('../modules/storage');
      jest.doMock('../modules/thumbnail/watermark.service', () => ({
        shouldApplyWatermark: (plan: string) => plan === 'free',
        consumeWatermarkFreeExport: jest.fn().mockResolvedValue({
          success: true,
          remaining: 0,
        }),
        refundWatermarkFreeExport: jest.fn().mockResolvedValue(true),
        isCleanOriginalExpired: jest.fn(() => false),
        getWatermarkFreeStatus: jest.fn().mockResolvedValue({
          remaining: 1,
          total: 1,
        }),
        cleanupExpiredOriginals: jest.fn().mockResolvedValue(0),
      }));
    }

    expect(mockPrisma.thumbnail.findMany).toHaveBeenCalledTimes(1);
    expect(mockStorageDelete).not.toHaveBeenCalled();
    // Unsafe ID row must NOT be nulled out in DB so ops can investigate/clean it later
    expect(mockPrisma.thumbnail.update).toHaveBeenCalledTimes(1);
    expect(mockPrisma.thumbnail.update).toHaveBeenCalledWith(
      expect.objectContaining({ where: { id: 't-shared' } })
    );
  });
});

describe('PR #28 Round 2 Qodo Fixes', () => {
  it('c3795c41: subscription.routes.ts /demo-complete accepts CREDIT_PACKS IDs, one_time cycle, and optional type', () => {
    const src = fs.readFileSync(
      path.join(SRC_ROOT, 'modules', 'subscription', 'subscription.routes.ts'),
      'utf8'
    );
    expect(src).toContain('CREDIT_PACKS');
    expect(src).toContain("'one_time'");
    expect(src).toContain("'credit_pack'");
  });

  it('8a48d051: demoComplete calls ensureFreeSubscription on missing subscription and rejects one_time on subscription plans', async () => {
    const mockAddPurchasedCredits = jest
      .fn()
      .mockRejectedValueOnce(new Error('No subscription found'))
      .mockResolvedValueOnce(true);
    mockEnsureFreeSubscription.mockReset();
    mockEnsureFreeSubscription.mockResolvedValue(undefined);
    let demoCompleteFn!: any;

    try {
      jest.isolateModules(() => {
        jest.doMock('../modules/credit/credit.service', () => ({
          addPurchasedCredits: (...args: unknown[]) =>
            mockAddPurchasedCredits(...args),
          CREDIT_PACKS: [
            {
              id: 'starter_pack',
              name: 'Starter Pack',
              credits: 300,
              price: 9,
            },
          ],
        }));
        jest.doMock('../utils/env', () => ({
          ...jest.requireActual('../utils/env'),
          isDemoBillingAllowed: () => true,
          isDemoBillingEmailAllowed: () => true,
        }));
        demoCompleteFn =
          require('../modules/subscription/subscription.controller').demoComplete;
      });
    } finally {
      jest.dontMock('../modules/credit/credit.service');
      jest.dontMock('../utils/env');
    }

    const validNewSession = signDemoCreditPackSession(
      'u-new',
      'starter_pack',
      300
    );
    const resOk = makeRes();
    await demoCompleteFn(
      {
        user: { id: 'u-new', email: 'new@example.com' },
        body: {
          session: validNewSession,
          plan: 'starter_pack',
          cycle: 'one_time',
          type: 'credit_pack',
        },
      },
      resOk
    );
    expect(mockEnsureFreeSubscription).toHaveBeenCalledWith('u-new');
    expect(mockAddPurchasedCredits).toHaveBeenCalledTimes(2);
    expect(resOk.status).toHaveBeenCalledWith(200);

    const resBadCycle = makeRes();
    await demoCompleteFn(
      {
        user: { id: 'u-new', email: 'new@example.com' },
        body: {
          session: 'demo_sub_bad',
          plan: 'pro',
          cycle: 'one_time',
        },
      },
      resBadCycle
    );
    expect(resBadCycle.status).toHaveBeenCalledWith(400);
  });

  it('602d6e9b & fd38e181: scripts/comp-user.ts preserves addonCreditsBalance and refuses overwriting external paid subscriptions', () => {
    const src = fs.readFileSync(
      path.resolve(SRC_ROOT, '..', 'scripts', 'comp-user.ts'),
      'utf8'
    );
    expect(src).toContain('stripeSubscriptionId');
    expect(src).toContain('polarSubscriptionId');
    expect(src).toContain('creditsBalance: targetPlanCredits');
    expect(src).not.toMatch(/addonCreditsBalance:\s*targetAddonCredits/);
  });
});

describe('PR #28 Shift-Left: displayImageUrl write-path sync', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    mockCacheStore.clear();
    mockPrisma.project.findFirst.mockResolvedValue({
      id: 'p-1',
      userId: 'u-1',
    });
    mockPrisma.thumbnail.create.mockImplementation(
      async ({ data }: any) => data
    );
    mockPrisma.thumbnail.findUnique.mockResolvedValue({
      userId: 'u-1',
      projectId: 'p-1',
    });
    mockPrisma.thumbnail.update.mockImplementation(
      async ({ data }: any) => data
    );
  });

  it('ThumbnailService.createThumbnail sets displayImageUrl upfront for data: URIs and external URLs', async () => {
    const service = new ThumbnailService();

    await service.createThumbnail({
      title: 'Inline',
      imageUrl: `data:image/png;base64,${VALID_PNG_BYTES.toString('base64')}`,
      prompt: 'p',
      parameters: {},
      projectId: 'p-1',
      userId: 'u-1',
    });
    const inlineData = mockPrisma.thumbnail.create.mock.calls[0]?.[0]?.data;
    expect(inlineData?.displayImageUrl).toBe(
      `/api/thumbnails/${inlineData.id}/image`
    );

    const cloudUrl = 'https://res.cloudinary.com/demo/ext.png';
    await service.createThumbnail({
      title: 'Ext',
      imageUrl: cloudUrl,
      prompt: 'p',
      parameters: {},
      projectId: 'p-1',
      userId: 'u-1',
    });
    const extData = mockPrisma.thumbnail.create.mock.calls[1]?.[0]?.data;
    expect(extData?.displayImageUrl).toBe(cloudUrl);
  });

  it('ThumbnailService.updateThumbnail recomputes displayImageUrl when imageUrl changes', async () => {
    const service = new ThumbnailService();

    await service.updateThumbnail('t-upd-1', {
      imageUrl: `data:image/png;base64,${VALID_PNG_BYTES.toString('base64')}`,
    });
    expect(
      mockPrisma.thumbnail.update.mock.calls[0]?.[0]?.data?.displayImageUrl
    ).toBe('/api/thumbnails/t-upd-1/image');

    const cloudUrl = 'https://res.cloudinary.com/demo/new.png';
    await service.updateThumbnail('t-upd-1', { imageUrl: cloudUrl });
    expect(
      mockPrisma.thumbnail.update.mock.calls[1]?.[0]?.data?.displayImageUrl
    ).toBe(cloudUrl);
  });
});

describe('PR #28 Shift-Left: Circular-reference guard in sanitizeThumbnailForPlan', () => {
  it('terminates safely on cyclic object without RangeError and strips forbidden keys', () => {
    const {
      sanitizeThumbnailForPlan,
    } = require('../modules/thumbnail/thumbnail-sanitizer.util');

    const cyclic: Record<string, any> = {
      id: 't-cyc',
      originalImageUrl: 'https://res.cloudinary.com/demo/clean.png',
      originalPublicId: 'originals/secret',
    };
    cyclic.self = cyclic;

    const result = sanitizeThumbnailForPlan(cyclic, true);
    expect(result).not.toHaveProperty('originalImageUrl');
    expect(result).not.toHaveProperty('originalPublicId');
  });
});

describe('PR #28 Shift-Left: ProjectService.deleteProject thumbnail cache invalidation', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    mockCacheStore.clear();
  });

  it('invalidates thumbnail:t-1, thumbnail:t-2, and thumbnails:user:u-1* when deleting project', async () => {
    const service = new ProjectService();
    mockPrisma.project.findUnique.mockResolvedValue({
      userId: 'u-1',
      featuredThumbnailId: null,
    });
    mockPrisma.thumbnail.findMany.mockResolvedValue([
      { id: 't-1' },
      { id: 't-2' },
    ]);
    mockPrisma.project.delete.mockResolvedValue({ id: 'p-del' });

    await service.deleteProject('p-del');

    expect(mockCache.del).toHaveBeenCalledWith('thumbnail:t-1');
    expect(mockCache.del).toHaveBeenCalledWith('thumbnail:t-2');
    expect(mockCache.delPattern).toHaveBeenCalledWith('thumbnails:user:u-1*');
    expect(mockCache.set).toHaveBeenCalledWith(
      'cache:v:projects:u:u-1',
      expect.any(String),
      expect.anything()
    );
  });
});
