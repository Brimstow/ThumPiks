jest.unmock('sharp');

import crypto from 'crypto';
import sharp from 'sharp';
import type { FaceAvatarPhoto } from '@prisma/client';
import { logger } from '../../../utils/logger';
import * as safeFetchUtil from '../../../utils/safe-fetch.util';
import * as sharpSemaphoreUtil from '../../../utils/sharp-semaphore.util';
import type { FaceAvatarEntitlements } from '../../subscription/subscription.config';
import type { FaceAvatarWithPhotos } from '../face-avatar.repository';
import {
  FaceAvatarService,
  type AttachSanitizedBufferInput,
} from '../face-avatar.service';
import {
  FaceAvatarError,
  FaceAvatarLimitError,
  FaceAvatarNotFoundError,
  FaceAvatarValidationError,
} from '../types';
import {
  GLOBAL_DAILY_UNIT_BUDGET,
  MAX_PLAYLIST_RESULTS,
  MAX_YT_THUMBNAIL_BYTES,
  NEGATIVE_CACHE_TTL_SECONDS,
  POSITIVE_CACHE_TTL_SECONDS,
  USER_DAILY_LIMIT,
  USER_WINDOW_LIMIT,
  YOUTUBE_API_ALLOWED_HOSTS,
  YOUTUBE_API_BASE,
  YOUTUBE_IMG_ALLOWED_HOSTS,
  YouTubeImportService,
  getYouTubeImportService,
  setYouTubeImportServiceForTest,
  type YouTubeImportCacheAdapter,
} from '../youtube-import.service';

const TEST_SECRET_API_KEY = 'AIzaSyTestSecretKey_DO_NOT_LEAK_987654321';
const TEST_SIGNING_SECRET = 'test-jwt-signing-secret-for-yt-import-preview';
const VALID_VIDEO_ID = 'dQw4w9WgXcQ';
const OTHER_VIDEO_ID = 'abcDEF12345';
const VALID_CHANNEL_ID = 'UC1234567890abcdefghijkl';
const VALID_UPLOADS_ID = 'UU1234567890abcdefghijkl';
const DEFAULT_TEST_NOW_MS = Date.parse('2026-06-01T12:00:00.000Z');

function mintTestPreviewToken(options?: {
  userId?: string;
  videoIds?: string[];
  nowMs?: number;
  ttlSec?: number;
  secret?: string;
  purpose?: string;
  version?: number;
}): string {
  const secret = options?.secret ?? TEST_SIGNING_SECRET;
  const nowSec = Math.floor((options?.nowMs ?? DEFAULT_TEST_NOW_MS) / 1000);
  const payload = {
    v: options?.version ?? 1,
    purpose: options?.purpose ?? 'yt_avatar_import',
    uid: options?.userId ?? 'user-1',
    vids: options?.videoIds ?? [VALID_VIDEO_ID],
    exp: nowSec + (options?.ttlSec ?? 900),
  };
  const key = crypto
    .createHmac('sha256', secret)
    .update('yt-avatar-import-preview-v1')
    .digest();
  const payloadB64 = Buffer.from(JSON.stringify(payload), 'utf8').toString(
    'base64url'
  );
  const sigB64 = crypto
    .createHmac('sha256', key)
    .update(payloadB64)
    .digest('base64url');
  return `${payloadB64}.${sigB64}`;
}

interface InMemoryCacheEntry {
  value: unknown;
  expiresAtMs: number;
  ttlSeconds: number;
}

class FakeClockCache implements YouTubeImportCacheAdapter {
  readonly entries = new Map<string, InMemoryCacheEntry>();
  readonly setCalls: Array<{
    key: string;
    value: unknown;
    ttlSeconds: number | undefined;
  }> = [];

  constructor(
    private readonly nowMs: () => number,
    private readonly sharedAvailable?: () => boolean
  ) {}

  isSharedStoreAvailable(): boolean {
    return this.sharedAvailable ? this.sharedAvailable() : true;
  }

  private getValidEntry(key: string): InMemoryCacheEntry | null {
    const entry = this.entries.get(key);
    if (!entry) {
      return null;
    }
    if (entry.expiresAtMs <= this.nowMs()) {
      this.entries.delete(key);
      return null;
    }
    return entry;
  }

  async get<T>(key: string): Promise<T | null> {
    const entry = this.getValidEntry(key);
    return entry ? (entry.value as T) : null;
  }

  async set(key: string, value: unknown, ttlSeconds = 3600): Promise<void> {
    this.setCalls.push({ key, value, ttlSeconds });
    this.entries.set(key, {
      value,
      ttlSeconds,
      expiresAtMs: this.nowMs() + ttlSeconds * 1000,
    });
  }

  async increment(key: string, ttlSeconds: number): Promise<number> {
    const existing = this.getValidEntry(key);
    const current =
      existing && typeof existing.value === 'number' ? existing.value : 0;
    const next = current + 1;
    this.entries.set(key, {
      value: next,
      ttlSeconds,
      expiresAtMs: existing
        ? existing.expiresAtMs
        : this.nowMs() + ttlSeconds * 1000,
    });
    return next;
  }
}

const FREE_ENTITLEMENTS: FaceAvatarEntitlements = {
  tier: 'free',
  maxFaceAvatars: 1,
  maxPhotosPerAvatar: 3,
  expressionPackEnabled: false,
};

function makePreflightStub(overrides: Partial<FaceAvatarWithPhotos> = {}) {
  return {
    avatar: makeAvatarStub(overrides),
    entitlements: FREE_ENTITLEMENTS,
  };
}

function makeAvatarStub(
  overrides: Partial<FaceAvatarWithPhotos> = {}
): FaceAvatarWithPhotos {
  return {
    id: overrides.id ?? 'avatar-1',
    userId: overrides.userId ?? 'user-1',
    name: overrides.name ?? 'Main Host',
    isDefault: overrides.isDefault ?? true,
    bakedRecipeJson: overrides.bakedRecipeJson ?? {},
    postGenRecipeJson: overrides.postGenRecipeJson ?? {},
    preserveTraitsJson: overrides.preserveTraitsJson ?? {},
    framingPreset: overrides.framingPreset ?? '85mm_portrait',
    createdAt: overrides.createdAt ?? new Date('2026-06-01T00:00:00.000Z'),
    updatedAt: overrides.updatedAt ?? new Date('2026-06-01T00:00:00.000Z'),
    photos: overrides.photos ?? [],
  };
}

function makePhotoStub(
  overrides: Partial<FaceAvatarPhoto> = {}
): FaceAvatarPhoto {
  return {
    id: overrides.id ?? 'photo-1',
    avatarId: overrides.avatarId ?? 'avatar-1',
    sourceType: overrides.sourceType ?? 'youtube_import',
    sourceAssetRefId: overrides.sourceAssetRefId ?? VALID_VIDEO_ID,
    rawUrl:
      overrides.rawUrl ??
      'https://res.cloudinary.com/demo/image/upload/v1/face-avatars/user-1/avatar-1/raw-1.jpg',
    rawPublicId: overrides.rawPublicId ?? 'face-avatars/user-1/avatar-1/raw-1',
    bakedUrl: overrides.bakedUrl ?? null,
    bakedPublicId: overrides.bakedPublicId ?? null,
    angle: overrides.angle ?? 'front',
    expression: overrides.expression ?? 'neutral',
    qualityScore: overrides.qualityScore ?? 0.92,
    isPrimary: overrides.isPrimary ?? true,
    sortOrder: overrides.sortOrder ?? 0,
    pool: overrides.pool ?? 'reference',
    isActiveReference: overrides.isActiveReference ?? true,
    customLabel: overrides.customLabel ?? null,
    customPrompt: overrides.customPrompt ?? null,
    modelLabel: overrides.modelLabel ?? null,
    createdAt: overrides.createdAt ?? new Date('2026-06-01T00:00:00.000Z'),
  };
}

async function create1280x720JpegWithExif(): Promise<Buffer> {
  return sharp({
    create: {
      width: 1280,
      height: 720,
      channels: 3,
      background: { r: 220, g: 120, b: 60 },
    },
  })
    .jpeg({ quality: 92 })
    .withExif({
      IFD0: {
        Make: 'SecretThumbnailCamera',
        ImageDescription: 'GPS 40.7128 N, 74.0060 W',
      },
    })
    .toBuffer();
}

async function create1280x720Png(): Promise<Buffer> {
  return sharp({
    create: {
      width: 1280,
      height: 720,
      channels: 4,
      background: { r: 40, g: 160, b: 210, alpha: 1 },
    },
  })
    .png()
    .toBuffer();
}

function makeChannelApiBody(options?: {
  channelId?: string;
  title?: string;
  thumbnailUrl?: string;
  uploadsPlaylistId?: string | null;
}) {
  return {
    items: [
      {
        id: options?.channelId ?? VALID_CHANNEL_ID,
        snippet: {
          title: options?.title ?? 'Creator Studio',
          thumbnails: {
            high: {
              url:
                options?.thumbnailUrl ??
                'https://yt3.ggpht.com/ytc/channel-avatar=s800-c-k-c0x00ffffff-no-rj',
            },
          },
        },
        contentDetails: {
          relatedPlaylists: {
            uploads:
              options?.uploadsPlaylistId === undefined
                ? VALID_UPLOADS_ID
                : options.uploadsPlaylistId,
          },
        },
      },
    ],
  };
}

function makePlaylistItemsApiBody(
  videos: Array<{
    videoId: string;
    title: string;
    publishedAt?: string;
    maliciousThumbUrl?: string;
  }>
) {
  return {
    items: videos.map(v => ({
      snippet: {
        title: v.title,
        publishedAt: v.publishedAt ?? '2026-05-15T12:00:00Z',
        resourceId: {
          kind: 'youtube#video',
          videoId: v.videoId,
        },
        thumbnails: {
          high: {
            url: v.maliciousThumbUrl ?? 'https://evil.example.com/tracker.jpg',
          },
        },
      },
    })),
  };
}

describe('YouTubeImportService', () => {
  afterEach(() => {
    jest.restoreAllMocks();
    setYouTubeImportServiceForTest(null);
  });

  describe('constants & singleton factory', () => {
    it('exports expected security & quota constants', () => {
      expect(YOUTUBE_API_BASE).toBe('https://www.googleapis.com/youtube/v3');
      expect(YOUTUBE_API_ALLOWED_HOSTS.has('www.googleapis.com')).toBe(true);
      expect(YOUTUBE_API_ALLOWED_HOSTS.size).toBe(1);
      expect(YOUTUBE_IMG_ALLOWED_HOSTS.has('i.ytimg.com')).toBe(true);
      expect(YOUTUBE_IMG_ALLOWED_HOSTS.size).toBe(1);
      expect(POSITIVE_CACHE_TTL_SECONDS).toBe(86_400);
      expect(NEGATIVE_CACHE_TTL_SECONDS).toBe(2_700);
      expect(USER_WINDOW_LIMIT).toBe(5);
      expect(USER_DAILY_LIMIT).toBe(15);
      expect(GLOBAL_DAILY_UNIT_BUDGET).toBe(5_000);
      expect(MAX_YT_THUMBNAIL_BYTES).toBe(5 * 1024 * 1024);
      expect(MAX_PLAYLIST_RESULTS).toBe(15);
    });

    it('supports lazy singleton creation and test override', () => {
      const first = getYouTubeImportService();
      const second = getYouTubeImportService();
      expect(first).toBe(second);

      const override = new YouTubeImportService({ apiKey: 'override-key' });
      setYouTubeImportServiceForTest(override);
      expect(getYouTubeImportService()).toBe(override);

      setYouTubeImportServiceForTest(null);
      const fresh = getYouTubeImportService();
      expect(fresh).not.toBe(override);
    });
  });

  describe('previewChannelThumbnails', () => {
    it('calls ONLY channels.list and playlistItems.list (never search.list) and constructs server-owned i.ytimg.com URLs', async () => {
      let currentTimeMs = Date.parse('2026-06-01T12:00:00.000Z');
      const cache = new FakeClockCache(() => currentTimeMs);
      const fetchedUrls: string[] = [];

      const fetchJson = jest.fn(async (url: string) => {
        fetchedUrls.push(url);
        if (url.includes('/channels?')) {
          return { status: 200, body: makeChannelApiBody() };
        }
        if (url.includes('/playlistItems?')) {
          return {
            status: 200,
            body: makePlaylistItemsApiBody([
              {
                videoId: 'abcDEF12345',
                title: '  Big Reveal \u0007 Video  ',
                maliciousThumbUrl: 'https://evil.example.com/steal.png',
              },
              {
                videoId: 'abcDEF12345', // duplicate should be deduplicated
                title: 'Duplicate Entry',
              },
              {
                videoId: 'invalid-id', // invalid 10-char ID should be ignored
                title: 'Bad ID',
              },
              {
                videoId: 'xyz98765432',
                title: 'Second Video',
              },
            ]),
          };
        }
        throw new Error(`Unexpected URL: ${url}`);
      });

      const service = new YouTubeImportService({
        cache,
        fetchJson,
        apiKey: TEST_SECRET_API_KEY,
        signingSecret: TEST_SIGNING_SECRET,
        now: () => new Date(currentTimeMs),
      });

      const result = await service.previewChannelThumbnails(
        'user-1',
        '@CreatorStudio'
      );

      expect(fetchedUrls).toHaveLength(2);
      expect(fetchedUrls[0]).toContain(`${YOUTUBE_API_BASE}/channels?`);
      expect(fetchedUrls[0]).toContain('forHandle=CreatorStudio');
      expect(fetchedUrls[0]).not.toContain('search');
      expect(fetchedUrls[1]).toContain(`${YOUTUBE_API_BASE}/playlistItems?`);
      expect(fetchedUrls[1]).toContain(`playlistId=${VALID_UPLOADS_ID}`);
      expect(fetchedUrls[1]).toContain(`maxResults=${MAX_PLAYLIST_RESULTS}`);
      expect(fetchedUrls[1]).not.toContain('search');

      expect(result).toEqual({
        channelId: VALID_CHANNEL_ID,
        channelTitle: 'Creator Studio',
        channelThumbnailUrl:
          'https://yt3.ggpht.com/ytc/channel-avatar=s800-c-k-c0x00ffffff-no-rj',
        videos: [
          {
            videoId: 'abcDEF12345',
            title: 'Big Reveal Video',
            previewUrl: 'https://i.ytimg.com/vi/abcDEF12345/hqdefault.jpg',
            publishedAt: '2026-05-15T12:00:00Z',
          },
          {
            videoId: 'xyz98765432',
            title: 'Second Video',
            previewUrl: 'https://i.ytimg.com/vi/xyz98765432/hqdefault.jpg',
            publishedAt: '2026-05-15T12:00:00Z',
          },
        ],
        previewToken: expect.any(String),
      });

      // Exact 2 units consumed in daily budget
      expect(await cache.get<number>('yt-import:budget:2026-06-01')).toBe(2);

      // Positive cache stored with 24h TTL and MUST NOT contain previewToken
      const positiveWrite = cache.setCalls.find(
        c => c.key === 'yt-import:preview:handle:creatorstudio'
      );
      expect(positiveWrite?.ttlSeconds).toBe(POSITIVE_CACHE_TTL_SECONDS);
      expect(positiveWrite?.value).not.toHaveProperty('previewToken');

      // Advance time by 1 minute and query again -> 0 API calls & 0 extra budget units,
      // and a fresh user-2 bound previewToken is minted (different from user-1's token)
      currentTimeMs += 60_000;
      const cachedResult = await service.previewChannelThumbnails(
        'user-2',
        'https://www.youtube.com/@creatorstudio/videos'
      );
      expect(cachedResult).toEqual({
        channelId: result.channelId,
        channelTitle: result.channelTitle,
        channelThumbnailUrl: result.channelThumbnailUrl,
        videos: result.videos,
        previewToken: expect.any(String),
      });
      expect(cachedResult.previewToken).not.toBe(result.previewToken);
      expect(fetchJson).toHaveBeenCalledTimes(2);
      expect(await cache.get<number>('yt-import:budget:2026-06-01')).toBe(2);
    });

    it('supports UC channel IDs and /user/ usernames and nulls untrusted channel thumbnails', async () => {
      const currentTimeMs = Date.parse('2026-06-01T12:00:00.000Z');
      const cache = new FakeClockCache(() => currentTimeMs);
      const fetchedUrls: string[] = [];

      const fetchJson = jest.fn(async (url: string) => {
        fetchedUrls.push(url);
        if (url.includes('/channels?')) {
          return {
            status: 200,
            body: makeChannelApiBody({
              thumbnailUrl: 'http://evil.example.com/avatar.jpg',
            }),
          };
        }
        return { status: 200, body: { items: [] } };
      });

      const service = new YouTubeImportService({
        cache,
        fetchJson,
        apiKey: TEST_SECRET_API_KEY,
        now: () => new Date(currentTimeMs),
      });

      const byId = await service.previewChannelThumbnails(
        'user-1',
        VALID_CHANNEL_ID
      );
      expect(fetchedUrls[0]).toContain(`id=${VALID_CHANNEL_ID}`);
      expect(byId.channelThumbnailUrl).toBeNull();

      await service.previewChannelThumbnails(
        'user-1',
        'https://www.youtube.com/user/OldCreator'
      );
      expect(fetchedUrls[2]).toContain('forUsername=OldCreator');
    });

    it('caches 404 channel-not-found for 45 min with 1 budget unit and 0 repeat API calls', async () => {
      let currentTimeMs = Date.parse('2026-06-01T12:00:00.000Z');
      const cache = new FakeClockCache(() => currentTimeMs);

      const fetchJson = jest.fn(async (_url: string) => ({
        status: 200,
        body: { items: [] },
      }));

      const service = new YouTubeImportService({
        cache,
        fetchJson,
        apiKey: TEST_SECRET_API_KEY,
        now: () => new Date(currentTimeMs),
      });

      await expect(
        service.previewChannelThumbnails('user-1', '@MissingCreator')
      ).rejects.toMatchObject({
        statusCode: 404,
        code: 'YOUTUBE_CHANNEL_NOT_FOUND',
      });

      expect(fetchJson).toHaveBeenCalledTimes(1);
      expect(await cache.get<number>('yt-import:budget:2026-06-01')).toBe(1);

      const negativeWrite = cache.setCalls.find(
        c => c.key === 'yt-import:notfound:handle:missingcreator'
      );
      expect(negativeWrite?.ttlSeconds).toBe(NEGATIVE_CACHE_TTL_SECONDS);

      // Repeat call within 45 min -> 0 repeat API calls & 0 extra budget units
      currentTimeMs += 20 * 60 * 1000;
      await expect(
        service.previewChannelThumbnails('user-2', '@missingcreator')
      ).rejects.toMatchObject({
        statusCode: 404,
        code: 'YOUTUBE_CHANNEL_NOT_FOUND',
      });
      expect(fetchJson).toHaveBeenCalledTimes(1);
      expect(await cache.get<number>('yt-import:budget:2026-06-01')).toBe(1);

      // After 45 min TTL expires -> queries YouTube API again
      currentTimeMs += 30 * 60 * 1000;
      await expect(
        service.previewChannelThumbnails('user-2', '@missingcreator')
      ).rejects.toMatchObject({
        statusCode: 404,
        code: 'YOUTUBE_CHANNEL_NOT_FOUND',
      });
      expect(fetchJson).toHaveBeenCalledTimes(2);
    });

    it('handles legacy /c/slug by querying forHandle and throwing helpful 404 FaceAvatarNotFoundError on miss', async () => {
      const currentTimeMs = Date.parse('2026-06-01T12:00:00.000Z');
      const cache = new FakeClockCache(() => currentTimeMs);
      const fetchJson = jest.fn(async (_url: string) => ({
        status: 200,
        body: { items: [] },
      }));

      const service = new YouTubeImportService({
        cache,
        fetchJson,
        apiKey: TEST_SECRET_API_KEY,
        now: () => new Date(currentTimeMs),
      });

      let caught: unknown;
      try {
        await service.previewChannelThumbnails(
          'user-1',
          'https://www.youtube.com/c/LegacySlug'
        );
      } catch (err) {
        caught = err;
      }

      expect(fetchJson).toHaveBeenCalledTimes(1);
      expect(fetchJson.mock.calls[0]?.[0]).toContain('forHandle=LegacySlug');
      expect(caught).toBeInstanceOf(FaceAvatarNotFoundError);
      expect(caught).toMatchObject({
        statusCode: 404,
        code: 'YOUTUBE_CHANNEL_NOT_FOUND',
      });
      expect((caught as Error).message).toMatch(/@handle/i);
      expect((caught as Error).message).toMatch(/UC/);
    });

    it('enforces per-user 5 / 10 min window rate limit (429) even on cached lookups', async () => {
      const currentTimeMs = Date.parse('2026-06-01T12:00:00.000Z');
      const cache = new FakeClockCache(() => currentTimeMs);
      const fetchJson = jest.fn(async (url: string) => {
        if (url.includes('/channels?')) {
          return { status: 200, body: makeChannelApiBody() };
        }
        return { status: 200, body: { items: [] } };
      });

      const service = new YouTubeImportService({
        cache,
        fetchJson,
        apiKey: TEST_SECRET_API_KEY,
        now: () => new Date(currentTimeMs),
      });

      for (let i = 0; i < USER_WINDOW_LIMIT; i += 1) {
        await service.previewChannelThumbnails('user-rate', '@CachedChannel');
      }

      await expect(
        service.previewChannelThumbnails('user-rate', '@CachedChannel')
      ).rejects.toMatchObject({
        statusCode: 429,
        code: 'YOUTUBE_IMPORT_RATE_LIMITED',
      });

      // Another user is unaffected
      await expect(
        service.previewChannelThumbnails('user-other', '@CachedChannel')
      ).resolves.toMatchObject({ channelId: VALID_CHANNEL_ID });
    });

    it('enforces per-user 15 / UTC day rate limit (429) across rolling 10-minute windows', async () => {
      let currentTimeMs = Date.parse('2026-06-01T00:05:00.000Z');
      const cache = new FakeClockCache(() => currentTimeMs);
      const fetchJson = jest.fn(async (url: string) => {
        if (url.includes('/channels?')) {
          return { status: 200, body: makeChannelApiBody() };
        }
        return { status: 200, body: { items: [] } };
      });

      const service = new YouTubeImportService({
        cache,
        fetchJson,
        apiKey: TEST_SECRET_API_KEY,
        now: () => new Date(currentTimeMs),
      });

      // 3 windows x 5 calls = 15 calls in one UTC day
      for (let windowIdx = 0; windowIdx < 3; windowIdx += 1) {
        for (let i = 0; i < USER_WINDOW_LIMIT; i += 1) {
          await service.previewChannelThumbnails('user-daily', '@CreatorDaily');
        }
        currentTimeMs += 11 * 60 * 1000; // expire 10m window
      }

      // 16th call on the same UTC day must be blocked with 429
      await expect(
        service.previewChannelThumbnails('user-daily', '@CreatorDaily')
      ).rejects.toMatchObject({
        statusCode: 429,
        code: 'YOUTUBE_IMPORT_RATE_LIMITED',
      });

      // Next UTC day resets daily quota
      currentTimeMs = Date.parse('2026-06-02T00:05:00.000Z');
      await expect(
        service.previewChannelThumbnails('user-daily', '@CreatorDaily')
      ).resolves.toMatchObject({ channelId: VALID_CHANNEL_ID });
    });

    it('enforces global daily unit budget (5,000 units/UTC day -> 503 YOUTUBE_QUOTA_EXCEEDED with 0 API calls)', async () => {
      const currentTimeMs = Date.parse('2026-06-01T12:00:00.000Z');
      const cache = new FakeClockCache(() => currentTimeMs);
      await cache.set(
        'yt-import:budget:2026-06-01',
        GLOBAL_DAILY_UNIT_BUDGET,
        86_400
      );

      const fetchJson = jest.fn();
      const service = new YouTubeImportService({
        cache,
        fetchJson,
        apiKey: TEST_SECRET_API_KEY,
        now: () => new Date(currentTimeMs),
      });

      await expect(
        service.previewChannelThumbnails('user-1', '@UncachedCreator')
      ).rejects.toMatchObject({
        statusCode: 503,
        code: 'YOUTUBE_QUOTA_EXCEEDED',
      });
      expect(fetchJson).not.toHaveBeenCalled();
    });

    it('returns 503 YOUTUBE_NOT_CONFIGURED when apiKey is missing, blank, or placeholder', async () => {
      const fetchJson = jest.fn();
      const invalidKeys: Array<string | null> = [
        null,
        '',
        '   ',
        'CHANGE_ME_TO_YOUR_YOUTUBE_API_KEY',
        'CHANGE_ME_CUSTOM_PLACEHOLDER',
      ];

      for (const apiKey of invalidKeys) {
        const service = new YouTubeImportService({
          cache: new FakeClockCache(() => Date.now()),
          fetchJson,
          apiKey,
        });

        await expect(
          service.previewChannelThumbnails('user-1', '@SomeCreator')
        ).rejects.toMatchObject({
          statusCode: 503,
          code: 'YOUTUBE_NOT_CONFIGURED',
        });
      }
      expect(fetchJson).not.toHaveBeenCalled();
    });

    it('maps upstream 403/429, 5xx, and timeouts cleanly and NEVER leaks apiKey in errors or logs', async () => {
      const warnSpy = jest.spyOn(logger, 'warn').mockImplementation();
      const errorSpy = jest.spyOn(logger, 'error').mockImplementation();
      const currentTimeMs = Date.parse('2026-06-01T12:00:00.000Z');

      // 1. Upstream 403 quotaExceeded
      const quotaService = new YouTubeImportService({
        cache: new FakeClockCache(() => currentTimeMs),
        apiKey: TEST_SECRET_API_KEY,
        now: () => new Date(currentTimeMs),
        fetchJson: jest.fn(async () => ({
          status: 403,
          body: {
            error: {
              message: `Quota exceeded for key=${TEST_SECRET_API_KEY}`,
              errors: [{ reason: 'quotaExceeded' }],
            },
          },
        })),
      });

      await expect(
        quotaService.previewChannelThumbnails('user-1', '@QuotaHit')
      ).rejects.toMatchObject({
        statusCode: 503,
        code: 'YOUTUBE_QUOTA_EXCEEDED',
      });

      // 2. Upstream network error embedding full URL with ?key=...
      const networkErrService = new YouTubeImportService({
        cache: new FakeClockCache(() => currentTimeMs),
        apiKey: TEST_SECRET_API_KEY,
        now: () => new Date(currentTimeMs),
        fetchJson: jest.fn(async (url: string) => {
          throw new Error(`ECONNRESET fetching ${url}`);
        }),
      });

      let caughtNetworkErr: unknown;
      try {
        await networkErrService.previewChannelThumbnails('user-1', '@NetFail');
      } catch (err) {
        caughtNetworkErr = err;
      }

      expect(caughtNetworkErr).toBeInstanceOf(FaceAvatarError);
      expect(caughtNetworkErr).toMatchObject({
        statusCode: 502,
        code: 'UPSTREAM_YOUTUBE_ERROR',
      });
      expect((caughtNetworkErr as Error).message).not.toContain(
        TEST_SECRET_API_KEY
      );

      // 3. Upstream timeout -> 504 UPSTREAM_TIMEOUT
      const timeoutService = new YouTubeImportService({
        cache: new FakeClockCache(() => currentTimeMs),
        apiKey: TEST_SECRET_API_KEY,
        now: () => new Date(currentTimeMs),
        fetchJson: jest.fn(async (url: string) => {
          const err = new Error(`Request timed out for ${url}`);
          err.name = 'TimeoutError';
          throw err;
        }),
      });

      await expect(
        timeoutService.previewChannelThumbnails('user-1', '@SlowChannel')
      ).rejects.toMatchObject({
        statusCode: 504,
        code: 'UPSTREAM_TIMEOUT',
      });

      // Assert API key never appeared in any logger call
      const serializedLogs = JSON.stringify([
        ...warnSpy.mock.calls,
        ...errorSpy.mock.calls,
      ]);
      expect(serializedLogs).not.toContain(TEST_SECRET_API_KEY);
    });

    it('gracefully returns empty videos when playlistItems.list returns 404 (channel has no uploads)', async () => {
      const currentTimeMs = Date.parse('2026-06-01T12:00:00.000Z');
      const cache = new FakeClockCache(() => currentTimeMs);
      const fetchJson = jest.fn(async (url: string) => {
        if (url.includes('/channels?')) {
          return { status: 200, body: makeChannelApiBody() };
        }
        return {
          status: 404,
          body: { error: { message: 'playlistNotFound' } },
        };
      });

      const service = new YouTubeImportService({
        cache,
        fetchJson,
        apiKey: TEST_SECRET_API_KEY,
        now: () => new Date(currentTimeMs),
      });

      const result = await service.previewChannelThumbnails(
        'user-1',
        '@BrandNewChannel'
      );
      expect(result.channelId).toBe(VALID_CHANNEL_ID);
      expect(result.videos).toEqual([]);
    });

    it('returns videos: [] with 1 API call and 1 daily unit when channels.list has empty or null uploads playlist', async () => {
      const currentTimeMs = Date.parse('2026-06-01T12:00:00.000Z');
      const cache = new FakeClockCache(() => currentTimeMs);
      const fetchJson = jest.fn(async () => ({
        status: 200,
        body: makeChannelApiBody({ uploadsPlaylistId: null }),
      }));

      const service = new YouTubeImportService({
        cache,
        fetchJson,
        apiKey: TEST_SECRET_API_KEY,
        now: () => new Date(currentTimeMs),
      });

      const result = await service.previewChannelThumbnails(
        'user-1',
        '@NoUploadsChannel'
      );

      expect(result.channelId).toBe(VALID_CHANNEL_ID);
      expect(result.videos).toEqual([]);
      expect(fetchJson).toHaveBeenCalledTimes(1);
      expect(await cache.get<number>('yt-import:budget:2026-06-01')).toBe(1);
    });

    it('throws 502 UPSTREAM_YOUTUBE_ERROR without poisoning negative cache on malformed non-JSON containing "HTTP 404" or malformed JSON bodies', async () => {
      const currentTimeMs = Date.parse('2026-06-01T12:00:00.000Z');
      const cache = new FakeClockCache(() => currentTimeMs);

      // 1. defaultFetchJson receives non-JSON 200 body containing "HTTP 404"
      jest.spyOn(safeFetchUtil, 'safeFetchExternalUrl').mockResolvedValueOnce({
        status: 200,
        contentType: 'text/plain',
        finalUrl: `${YOUTUBE_API_BASE}/channels`,
        buffer: Buffer.from('HTTP 404 Not Found', 'utf8'),
      });

      const defaultFetchService = new YouTubeImportService({
        cache,
        apiKey: TEST_SECRET_API_KEY,
        now: () => new Date(currentTimeMs),
      });

      await expect(
        defaultFetchService.previewChannelThumbnails(
          'user-malformed-1',
          '@BrokenJsonChannel'
        )
      ).rejects.toMatchObject({
        statusCode: 502,
        code: 'UPSTREAM_YOUTUBE_ERROR',
      });
      expect(
        await cache.get<boolean>('yt-import:notfound:handle:brokenjsonchannel')
      ).toBeNull();

      // 2. Malformed 200 JSON payloads must NOT trigger negative cache
      const malformedBodies: unknown[] = [
        null,
        [],
        { unexpected: true },
        { items: [{ snippet: { title: 'Missing ID' } }] },
      ];

      for (let i = 0; i < malformedBodies.length; i += 1) {
        const handle = `@MalformedPayload${i}`;
        const service = new YouTubeImportService({
          cache,
          apiKey: TEST_SECRET_API_KEY,
          now: () => new Date(currentTimeMs),
          fetchJson: jest.fn(async () => ({
            status: 200,
            body: malformedBodies[i],
          })),
        });

        await expect(
          service.previewChannelThumbnails(`user-mal-${i}`, handle)
        ).rejects.toMatchObject({
          statusCode: 502,
          code: 'UPSTREAM_YOUTUBE_ERROR',
        });
        expect(
          await cache.get<boolean>(
            `yt-import:notfound:handle:malformedpayload${i}`
          )
        ).toBeNull();
      }
    });

    it('accepts yt3.googleusercontent.com thumbnails, strips control chars from publishedAt, and rejects hostile thumbnail URLs', async () => {
      const currentTimeMs = Date.parse('2026-06-01T12:00:00.000Z');
      const cache = new FakeClockCache(() => currentTimeMs);

      const goodUrl = 'https://yt3.googleusercontent.com/ytc/valid-avatar=s800';
      const goodService = new YouTubeImportService({
        cache,
        apiKey: TEST_SECRET_API_KEY,
        now: () => new Date(currentTimeMs),
        fetchJson: jest.fn(async (url: string) => {
          if (url.includes('/channels?')) {
            return {
              status: 200,
              body: makeChannelApiBody({ thumbnailUrl: goodUrl }),
            };
          }
          return {
            status: 200,
            body: makePlaylistItemsApiBody([
              {
                videoId: VALID_VIDEO_ID,
                title: 'Clean Video',
                publishedAt: '2026-05-15T12:00:00Z\r\n\u0000',
              },
            ]),
          };
        }),
      });

      const goodResult = await goodService.previewChannelThumbnails(
        'user-thumb-good',
        '@GoogleUserContentChannel'
      );
      expect(goodResult.channelThumbnailUrl).toBe(goodUrl);
      expect(goodResult.videos[0]?.publishedAt).toBe('2026-05-15T12:00:00Z');

      const hostileUrls = [
        'https://@yt3.ggpht.com/avatar.jpg',
        'https://user:pass@yt3.ggpht.com/avatar.jpg',
        'https://yt3.ggpht.com:443/avatar.jpg',
        'https://yt3.ggpht.com:8443/avatar.jpg',
        'https://yt3.ggpht.com/avatar\u0000.jpg',
        'https://yt3.ggpht.com/avatar.jpg\r\n',
        'https://yt3.ggpht.com/../secret.jpg',
        'https://yt3.ggpht.com/%2e%2e/secret.jpg',
        'https://yt3.ggpht.com/a\\b.jpg',
      ];

      for (const [i, hostileUrl] of hostileUrls.entries()) {
        const hostileService = new YouTubeImportService({
          cache,
          apiKey: TEST_SECRET_API_KEY,
          now: () => new Date(currentTimeMs),
          fetchJson: jest.fn(async (url: string) => {
            if (url.includes('/channels?')) {
              return {
                status: 200,
                body: makeChannelApiBody({ thumbnailUrl: hostileUrl }),
              };
            }
            return { status: 200, body: { items: [] } };
          }),
        });

        const res = await hostileService.previewChannelThumbnails(
          `user-hostile-${i}`,
          `@HostileThumb${i}`
        );
        expect(res.channelThumbnailUrl).toBeNull();
      }
    });
  });

  describe('commitYouTubeVideoCrop', () => {
    it('rejects invalid videoId or raw URLs before touching avatarService or remote fetch', async () => {
      const preflightPhotoAttachment = jest.fn();
      const attachSanitizedBuffer = jest.fn();
      const fetchImageBuffer = jest.fn();

      const service = new YouTubeImportService({
        cache: new FakeClockCache(() => DEFAULT_TEST_NOW_MS),
        signingSecret: TEST_SIGNING_SECRET,
        now: () => new Date(DEFAULT_TEST_NOW_MS),
        avatarService: { preflightPhotoAttachment, attachSanitizedBuffer },
        fetchImageBuffer,
      });

      await expect(
        service.commitYouTubeVideoCrop('user-1', 'avatar-1', {
          videoId: 'https://i.ytimg.com/vi/dQw4w9WgXcQ/maxresdefault.jpg',
          previewToken: mintTestPreviewToken(),
        })
      ).rejects.toBeInstanceOf(FaceAvatarValidationError);

      expect(preflightPhotoAttachment).not.toHaveBeenCalled();
      expect(fetchImageBuffer).not.toHaveBeenCalled();
    });

    it('pre-verifies avatar ownership (404 -> 0 remote fetches)', async () => {
      const preflightPhotoAttachment = jest.fn(async () => {
        throw new FaceAvatarNotFoundError();
      });
      const attachSanitizedBuffer = jest.fn();
      const fetchImageBuffer = jest.fn();

      const service = new YouTubeImportService({
        cache: new FakeClockCache(() => DEFAULT_TEST_NOW_MS),
        signingSecret: TEST_SIGNING_SECRET,
        now: () => new Date(DEFAULT_TEST_NOW_MS),
        avatarService: { preflightPhotoAttachment, attachSanitizedBuffer },
        fetchImageBuffer,
      });

      await expect(
        service.commitYouTubeVideoCrop('user-1', 'foreign-avatar', {
          videoId: VALID_VIDEO_ID,
          previewToken: mintTestPreviewToken(),
        })
      ).rejects.toBeInstanceOf(FaceAvatarNotFoundError);

      expect(preflightPhotoAttachment).toHaveBeenCalledWith(
        'user-1',
        'foreign-avatar'
      );
      expect(fetchImageBuffer).not.toHaveBeenCalled();
      expect(attachSanitizedBuffer).not.toHaveBeenCalled();
    });

    it('enforces maxPhotosPerAvatar cap BEFORE remote fetch and Sharp work (403 AVATAR_PHOTO_LIMIT_REACHED -> 0 fetches, 0 Sharp calls)', async () => {
      const fullAvatar = makeAvatarStub({
        photos: [
          makePhotoStub({ id: 'p1', sortOrder: 0 }),
          makePhotoStub({ id: 'p2', sortOrder: 1 }),
          makePhotoStub({ id: 'p3', sortOrder: 2 }),
        ],
      });
      const fakeRepo = {
        findByIdForUser: jest.fn(async () => fullAvatar),
      };
      const realAvatarService = new FaceAvatarService({
        repository: fakeRepo as never,
        getEntitlements: async () => FREE_ENTITLEMENTS,
      });

      const fetchImageBuffer = jest.fn();
      const sharpRunSpy = jest.spyOn(
        sharpSemaphoreUtil.sharedSharpSemaphore,
        'run'
      );

      const service = new YouTubeImportService({
        cache: new FakeClockCache(() => DEFAULT_TEST_NOW_MS),
        signingSecret: TEST_SIGNING_SECRET,
        now: () => new Date(DEFAULT_TEST_NOW_MS),
        avatarService: realAvatarService,
        fetchImageBuffer,
      });

      let caught: unknown;
      try {
        await service.commitYouTubeVideoCrop('user-1', 'avatar-1', {
          videoId: VALID_VIDEO_ID,
          previewToken: mintTestPreviewToken(),
          crop: { x: 0.1, y: 0.1, width: 0.5, height: 0.5 },
        });
      } catch (err) {
        caught = err;
      }

      expect(caught).toBeInstanceOf(FaceAvatarLimitError);
      expect(caught).toMatchObject({
        statusCode: 403,
        code: 'AVATAR_PHOTO_LIMIT_REACHED',
      });

      expect(fetchImageBuffer).not.toHaveBeenCalled();
      expect(sharpRunSpy).not.toHaveBeenCalled();
    });

    it('falls back once from maxresdefault.jpg to hqdefault.jpg on HTTP 404', async () => {
      const validJpeg = await create1280x720JpegWithExif();
      const fetchedUrls: string[] = [];
      const photo = makePhotoStub();

      const preflightPhotoAttachment = jest.fn(async () => makePreflightStub());
      const attachSanitizedBuffer = jest.fn(
        async (_input: AttachSanitizedBufferInput) => ({
          photo,
          warnings: [],
        })
      );
      const fetchImageBuffer = jest.fn(async (url: string) => {
        fetchedUrls.push(url);
        if (url.endsWith('/maxresdefault.jpg')) {
          return { status: 404, buffer: Buffer.alloc(0) };
        }
        return { status: 200, buffer: validJpeg };
      });

      const service = new YouTubeImportService({
        cache: new FakeClockCache(() => DEFAULT_TEST_NOW_MS),
        signingSecret: TEST_SIGNING_SECRET,
        now: () => new Date(DEFAULT_TEST_NOW_MS),
        avatarService: { preflightPhotoAttachment, attachSanitizedBuffer },
        fetchImageBuffer,
      });

      const result = await service.commitYouTubeVideoCrop(
        'user-1',
        'avatar-1',
        { videoId: VALID_VIDEO_ID, previewToken: mintTestPreviewToken() }
      );

      expect(fetchedUrls).toEqual([
        `https://i.ytimg.com/vi/${VALID_VIDEO_ID}/maxresdefault.jpg`,
        `https://i.ytimg.com/vi/${VALID_VIDEO_ID}/hqdefault.jpg`,
      ]);
      expect(result).toEqual({ photo, warnings: [] });
      expect(attachSanitizedBuffer).toHaveBeenCalledTimes(1);
      const attachedArg = attachSanitizedBuffer.mock.calls[0]?.[0];
      expect(attachedArg?.sourceType).toBe('youtube_import');
      expect(attachedArg?.sourceAssetRefId).toBe(VALID_VIDEO_ID);
      expect(attachedArg?.sanitized.width).toBe(1280);
      expect(attachedArg?.sanitized.height).toBe(720);

      // Verify EXIF was stripped even without crop
      const outMeta = await sharp(attachedArg!.sanitized.buffer).metadata();
      expect(outMeta.exif).toBeUndefined();
    });

    it('does NOT fall back to hqdefault.jpg when maxresdefault.jpg returns HTTP 500 or times out', async () => {
      const preflightPhotoAttachment = jest.fn(async () => makePreflightStub());
      const attachSanitizedBuffer = jest.fn();

      // 1. HTTP 500 on maxresdefault.jpg -> single fetch, no fallback
      const fetch500 = jest.fn(async () => ({
        status: 500,
        buffer: Buffer.alloc(0),
      }));
      const service500 = new YouTubeImportService({
        cache: new FakeClockCache(() => DEFAULT_TEST_NOW_MS),
        signingSecret: TEST_SIGNING_SECRET,
        now: () => new Date(DEFAULT_TEST_NOW_MS),
        avatarService: { preflightPhotoAttachment, attachSanitizedBuffer },
        fetchImageBuffer: fetch500,
      });
      await expect(
        service500.commitYouTubeVideoCrop('user-1', 'avatar-1', {
          videoId: VALID_VIDEO_ID,
          previewToken: mintTestPreviewToken(),
        })
      ).rejects.toMatchObject({
        statusCode: 502,
        code: 'UPSTREAM_YOUTUBE_ERROR',
      });
      expect(fetch500).toHaveBeenCalledTimes(1);
      expect(fetch500).toHaveBeenCalledWith(
        `https://i.ytimg.com/vi/${VALID_VIDEO_ID}/maxresdefault.jpg`
      );

      // 2. Timeout on maxresdefault.jpg -> single fetch, no fallback
      const fetchTimeout = jest.fn(async () => {
        const err = new Error('Request timed out after 15000ms');
        err.name = 'TimeoutError';
        throw err;
      });
      const serviceTimeout = new YouTubeImportService({
        cache: new FakeClockCache(() => DEFAULT_TEST_NOW_MS),
        signingSecret: TEST_SIGNING_SECRET,
        now: () => new Date(DEFAULT_TEST_NOW_MS),
        avatarService: { preflightPhotoAttachment, attachSanitizedBuffer },
        fetchImageBuffer: fetchTimeout,
      });
      await expect(
        serviceTimeout.commitYouTubeVideoCrop('user-1', 'avatar-1', {
          videoId: VALID_VIDEO_ID,
          previewToken: mintTestPreviewToken(),
        })
      ).rejects.toMatchObject({
        statusCode: 504,
        code: 'UPSTREAM_TIMEOUT',
      });
      expect(fetchTimeout).toHaveBeenCalledTimes(1);
    });

    it('uses safeFetchBuffer with allowedHosts=i.ytimg.com, allowHttp=false, maxRedirects=0, and 5 MiB cap by default', async () => {
      const validPng = await create1280x720Png();
      const photo = makePhotoStub();
      const safeFetchSpy = jest
        .spyOn(safeFetchUtil, 'safeFetchBuffer')
        .mockRejectedValueOnce(new Error('Failed to fetch URL (404)'))
        .mockResolvedValueOnce(validPng);

      const preflightPhotoAttachment = jest.fn(async () => makePreflightStub());
      const attachSanitizedBuffer = jest.fn(async () => ({
        photo,
        warnings: [],
      }));

      const service = new YouTubeImportService({
        cache: new FakeClockCache(() => DEFAULT_TEST_NOW_MS),
        signingSecret: TEST_SIGNING_SECRET,
        now: () => new Date(DEFAULT_TEST_NOW_MS),
        avatarService: { preflightPhotoAttachment, attachSanitizedBuffer },
      });

      await service.commitYouTubeVideoCrop('user-1', 'avatar-1', {
        videoId: VALID_VIDEO_ID,
        previewToken: mintTestPreviewToken(),
      });

      expect(safeFetchSpy).toHaveBeenCalledTimes(2);
      expect(safeFetchSpy).toHaveBeenNthCalledWith(
        1,
        `https://i.ytimg.com/vi/${VALID_VIDEO_ID}/maxresdefault.jpg`,
        expect.objectContaining({
          allowedHosts: YOUTUBE_IMG_ALLOWED_HOSTS,
          allowHttp: false,
          maxRedirects: 0,
          maxBytes: MAX_YT_THUMBNAIL_BYTES,
          timeoutMs: 15_000,
        })
      );
      expect(safeFetchSpy).toHaveBeenNthCalledWith(
        2,
        `https://i.ytimg.com/vi/${VALID_VIDEO_ID}/hqdefault.jpg`,
        expect.objectContaining({
          allowedHosts: YOUTUBE_IMG_ALLOWED_HOSTS,
          allowHttp: false,
          maxRedirects: 0,
          maxBytes: MAX_YT_THUMBNAIL_BYTES,
          timeoutMs: 15_000,
        })
      );
    });

    it('crops a real 1280x720 JPEG with EXIF via sharp to exact crop dimensions in 2 semaphore passes and strips EXIF', async () => {
      const rawJpegWithExif = await create1280x720JpegWithExif();
      // Confirm fixture truly has EXIF before processing
      const inMeta = await sharp(rawJpegWithExif).metadata();
      expect(inMeta.exif).toBeDefined();
      expect(inMeta.width).toBe(1280);
      expect(inMeta.height).toBe(720);

      const photo = makePhotoStub();
      const preflightPhotoAttachment = jest.fn(async () => makePreflightStub());
      const attachSanitizedBuffer = jest.fn(
        async (_input: AttachSanitizedBufferInput) => ({
          photo,
          warnings: ['Low resolution'],
        })
      );
      const fetchImageBuffer = jest.fn(async () => ({
        status: 200,
        buffer: rawJpegWithExif,
      }));
      const sharpRunSpy = jest.spyOn(
        sharpSemaphoreUtil.sharedSharpSemaphore,
        'run'
      );

      const service = new YouTubeImportService({
        cache: new FakeClockCache(() => DEFAULT_TEST_NOW_MS),
        signingSecret: TEST_SIGNING_SECRET,
        now: () => new Date(DEFAULT_TEST_NOW_MS),
        avatarService: { preflightPhotoAttachment, attachSanitizedBuffer },
        fetchImageBuffer,
      });

      // Crop right-hand face region: x=0.5 (640), y=0.1 (72), width=0.4 (512), height=0.8 (576)
      const result = await service.commitYouTubeVideoCrop(
        'user-1',
        'avatar-1',
        {
          videoId: VALID_VIDEO_ID,
          previewToken: mintTestPreviewToken(),
          crop: { x: 0.5, y: 0.1, width: 0.4, height: 0.8 },
        }
      );

      expect(result).toEqual({ photo, warnings: ['Low resolution'] });
      expect(attachSanitizedBuffer).toHaveBeenCalledTimes(1);
      // 1 pass for initial sanitize + 1 pass for crop/encode (NO redundant 3rd re-encode pass)
      expect(sharpRunSpy).toHaveBeenCalledTimes(2);

      const attachedArg = attachSanitizedBuffer.mock.calls[0]?.[0];
      expect(attachedArg).toBeDefined();
      expect(attachedArg?.userId).toBe('user-1');
      expect(attachedArg?.avatarId).toBe('avatar-1');
      expect(attachedArg?.sourceType).toBe('youtube_import');
      expect(attachedArg?.sourceAssetRefId).toBe(VALID_VIDEO_ID);
      expect(attachedArg?.sanitized.mimeType).toBe('image/jpeg');
      expect(attachedArg?.sanitized.width).toBe(512);
      expect(attachedArg?.sanitized.height).toBe(576);

      // Verify the actual encoded image bytes have exact dimensions and zero EXIF
      const outMeta = await sharp(attachedArg!.sanitized.buffer).metadata();
      expect(outMeta.format).toBe('jpeg');
      expect(outMeta.width).toBe(512);
      expect(outMeta.height).toBe(576);
      expect(outMeta.exif).toBeUndefined();
    });

    it('sanitizes Sharp crop-pass failures into FaceAvatarValidationError without leaking raw libvips details', async () => {
      const rawJpeg = await create1280x720JpegWithExif();
      const preflightPhotoAttachment = jest.fn(async () => makePreflightStub());
      const attachSanitizedBuffer = jest.fn();
      const fetchImageBuffer = jest.fn(async () => ({
        status: 200,
        buffer: rawJpeg,
      }));

      // Let pass 1 (initial sanitize) succeed, fail pass 2 (crop pass) with a raw libvips error
      const originalRun = sharpSemaphoreUtil.sharedSharpSemaphore.run;
      let runCount = 0;
      jest
        .spyOn(sharpSemaphoreUtil.sharedSharpSemaphore, 'run')
        .mockImplementation(async fn => {
          runCount += 1;
          if (runCount === 2) {
            throw new Error(
              'VipsJpeg: corrupt JPEG data: bad extract_area internal ptr 0xdeadbeef'
            );
          }
          return originalRun(fn);
        });

      const service = new YouTubeImportService({
        cache: new FakeClockCache(() => DEFAULT_TEST_NOW_MS),
        signingSecret: TEST_SIGNING_SECRET,
        now: () => new Date(DEFAULT_TEST_NOW_MS),
        avatarService: { preflightPhotoAttachment, attachSanitizedBuffer },
        fetchImageBuffer,
      });

      let caught: unknown;
      try {
        await service.commitYouTubeVideoCrop('user-1', 'avatar-1', {
          videoId: VALID_VIDEO_ID,
          previewToken: mintTestPreviewToken(),
          crop: { x: 0.25, y: 0.25, width: 0.5, height: 0.5 },
        });
      } catch (err) {
        caught = err;
      }

      expect(caught).toBeInstanceOf(FaceAvatarValidationError);
      expect(caught).toMatchObject({
        statusCode: 400,
        code: 'INVALID_AVATAR_IMAGE',
      });
      expect((caught as Error).message).not.toContain('VipsJpeg');
      expect((caught as Error).message).not.toContain('0xdeadbeef');
      expect(attachSanitizedBuffer).not.toHaveBeenCalled();
    });

    it('maps remote thumbnail fetch failures per RFC 9110 without exposing raw URLs', async () => {
      const preflightPhotoAttachment = jest.fn(async () => makePreflightStub());
      const attachSanitizedBuffer = jest.fn();

      // Both maxres and hq return 404 -> 404 YOUTUBE_THUMBNAIL_NOT_FOUND
      const notFoundService = new YouTubeImportService({
        cache: new FakeClockCache(() => DEFAULT_TEST_NOW_MS),
        signingSecret: TEST_SIGNING_SECRET,
        now: () => new Date(DEFAULT_TEST_NOW_MS),
        avatarService: { preflightPhotoAttachment, attachSanitizedBuffer },
        fetchImageBuffer: jest.fn(async () => ({
          status: 404,
          buffer: Buffer.alloc(0),
        })),
      });
      await expect(
        notFoundService.commitYouTubeVideoCrop('user-1', 'avatar-1', {
          videoId: VALID_VIDEO_ID,
          previewToken: mintTestPreviewToken(),
        })
      ).rejects.toMatchObject({
        statusCode: 404,
        code: 'YOUTUBE_THUMBNAIL_NOT_FOUND',
      });

      // Timeout -> 504 UPSTREAM_TIMEOUT
      const timeoutService = new YouTubeImportService({
        cache: new FakeClockCache(() => DEFAULT_TEST_NOW_MS),
        signingSecret: TEST_SIGNING_SECRET,
        now: () => new Date(DEFAULT_TEST_NOW_MS),
        avatarService: { preflightPhotoAttachment, attachSanitizedBuffer },
        fetchImageBuffer: jest.fn(async () => {
          const err = new Error(
            `Request timed out for https://i.ytimg.com/vi/${VALID_VIDEO_ID}/maxresdefault.jpg`
          );
          err.name = 'TimeoutError';
          throw err;
        }),
      });
      let caughtTimeout: unknown;
      try {
        await timeoutService.commitYouTubeVideoCrop('user-1', 'avatar-1', {
          videoId: VALID_VIDEO_ID,
          previewToken: mintTestPreviewToken(),
        });
      } catch (err) {
        caughtTimeout = err;
      }
      expect(caughtTimeout).toMatchObject({
        statusCode: 504,
        code: 'UPSTREAM_TIMEOUT',
      });
      expect((caughtTimeout as Error).message).not.toContain('i.ytimg.com');

      // Oversize (> 5 MiB) -> 400 IMAGE_TOO_LARGE
      const oversizeService = new YouTubeImportService({
        cache: new FakeClockCache(() => DEFAULT_TEST_NOW_MS),
        signingSecret: TEST_SIGNING_SECRET,
        now: () => new Date(DEFAULT_TEST_NOW_MS),
        avatarService: { preflightPhotoAttachment, attachSanitizedBuffer },
        fetchImageBuffer: jest.fn(async () => ({
          status: 200,
          buffer: Buffer.alloc(MAX_YT_THUMBNAIL_BYTES + 1),
        })),
      });
      await expect(
        oversizeService.commitYouTubeVideoCrop('user-1', 'avatar-1', {
          videoId: VALID_VIDEO_ID,
          previewToken: mintTestPreviewToken(),
        })
      ).rejects.toMatchObject({
        statusCode: 400,
        code: 'IMAGE_TOO_LARGE',
      });

      // Non-image garbage bytes -> 400 INVALID_AVATAR_IMAGE
      const badImageService = new YouTubeImportService({
        cache: new FakeClockCache(() => DEFAULT_TEST_NOW_MS),
        signingSecret: TEST_SIGNING_SECRET,
        now: () => new Date(DEFAULT_TEST_NOW_MS),
        avatarService: { preflightPhotoAttachment, attachSanitizedBuffer },
        fetchImageBuffer: jest.fn(async () => ({
          status: 200,
          buffer: Buffer.from('<html>not an image</html>', 'utf8'),
        })),
      });
      await expect(
        badImageService.commitYouTubeVideoCrop('user-1', 'avatar-1', {
          videoId: VALID_VIDEO_ID,
          previewToken: mintTestPreviewToken(),
        })
      ).rejects.toMatchObject({
        statusCode: 400,
        code: 'INVALID_AVATAR_IMAGE',
      });
    });

    it('uses safeFetchExternalUrl with www.googleapis.com allowlist by default and atomic cache.increment without resetting TTL', async () => {
      let currentTimeMs = Date.parse('2026-06-01T12:00:00.000Z');
      const cache = new FakeClockCache(() => currentTimeMs);

      const safeFetchExternalSpy = jest
        .spyOn(safeFetchUtil, 'safeFetchExternalUrl')
        .mockResolvedValueOnce({
          status: 200,
          contentType: 'application/json',
          finalUrl: `${YOUTUBE_API_BASE}/channels`,
          buffer: Buffer.from(JSON.stringify(makeChannelApiBody()), 'utf8'),
        })
        .mockResolvedValueOnce({
          status: 200,
          contentType: 'application/json',
          finalUrl: `${YOUTUBE_API_BASE}/playlistItems`,
          buffer: Buffer.from(
            JSON.stringify(
              makePlaylistItemsApiBody([
                { videoId: VALID_VIDEO_ID, title: 'Default Fetch Video' },
              ])
            ),
            'utf8'
          ),
        });

      const service = new YouTubeImportService({
        cache,
        apiKey: TEST_SECRET_API_KEY,
        signingSecret: TEST_SIGNING_SECRET,
        now: () => new Date(currentTimeMs),
      });

      const result = await service.previewChannelThumbnails(
        'user-default-fetch',
        '@DefaultFetchChannel'
      );

      expect(result.videos).toHaveLength(1);
      expect(result.videos[0]?.previewUrl).toBe(
        `https://i.ytimg.com/vi/${VALID_VIDEO_ID}/hqdefault.jpg`
      );
      expect(safeFetchExternalSpy).toHaveBeenCalledTimes(2);
      expect(safeFetchExternalSpy).toHaveBeenNthCalledWith(
        1,
        expect.stringContaining(`${YOUTUBE_API_BASE}/channels?`),
        expect.objectContaining({
          allowedHosts: YOUTUBE_API_ALLOWED_HOSTS,
          allowHttp: false,
          maxRedirects: 0,
        })
      );
      expect(await cache.get<number>('yt-import:budget:2026-06-01')).toBe(2);

      // Verify fixed-window TTL is not extended by subsequent increments
      const firstExpiry = cache.entries.get(
        'yt-import:rl:user:user-default-fetch:10m'
      )?.expiresAtMs;
      currentTimeMs += 60_000;
      await service.previewChannelThumbnails(
        'user-default-fetch',
        '@DefaultFetchChannel'
      );
      const secondExpiry = cache.entries.get(
        'yt-import:rl:user:user-default-fetch:10m'
      )?.expiresAtMs;
      expect(secondExpiry).toBe(firstExpiry);
    });
  });

  describe('fail-closed Redis quota guard (Finding 45f163df)', () => {
    it('fails closed with 503 YOUTUBE_IMPORT_UNAVAILABLE and 0 upstream calls when requireSharedQuotaStore=true and Redis is unavailable', async () => {
      const warnSpy = jest.spyOn(logger, 'warn').mockImplementation();
      const currentTimeMs = DEFAULT_TEST_NOW_MS;
      const unavailableCache = new FakeClockCache(
        () => currentTimeMs,
        () => false
      );
      const fetchJson = jest.fn();
      const fetchImageBuffer = jest.fn();
      const preflightPhotoAttachment = jest.fn();
      const attachSanitizedBuffer = jest.fn();

      const service = new YouTubeImportService({
        cache: unavailableCache,
        fetchJson,
        fetchImageBuffer,
        avatarService: { preflightPhotoAttachment, attachSanitizedBuffer },
        apiKey: TEST_SECRET_API_KEY,
        signingSecret: TEST_SIGNING_SECRET,
        requireSharedQuotaStore: true,
        now: () => new Date(currentTimeMs),
      });

      await expect(
        service.previewChannelThumbnails('user-1', '@ProdChannel')
      ).rejects.toMatchObject({
        statusCode: 503,
        code: 'YOUTUBE_IMPORT_UNAVAILABLE',
      });
      expect(fetchJson).not.toHaveBeenCalled();

      await expect(
        service.commitYouTubeVideoCrop('user-1', 'avatar-1', {
          videoId: VALID_VIDEO_ID,
          previewToken: mintTestPreviewToken({ nowMs: currentTimeMs }),
        })
      ).rejects.toMatchObject({
        statusCode: 503,
        code: 'YOUTUBE_IMPORT_UNAVAILABLE',
      });
      expect(preflightPhotoAttachment).not.toHaveBeenCalled();
      expect(fetchImageBuffer).not.toHaveBeenCalled();
      expect(attachSanitizedBuffer).not.toHaveBeenCalled();

      expect(warnSpy).toHaveBeenCalledWith(
        expect.any(String),
        expect.objectContaining({
          event: 'youtube_import_fail_closed_no_redis',
        })
      );
    });

    it('allows local counters when requireSharedQuotaStore=false and Redis is unavailable', async () => {
      const validJpeg = await create1280x720JpegWithExif();
      const currentTimeMs = DEFAULT_TEST_NOW_MS;
      const localOnlyCache = new FakeClockCache(
        () => currentTimeMs,
        () => false
      );
      const photo = makePhotoStub();

      const service = new YouTubeImportService({
        cache: localOnlyCache,
        apiKey: TEST_SECRET_API_KEY,
        signingSecret: TEST_SIGNING_SECRET,
        requireSharedQuotaStore: false,
        now: () => new Date(currentTimeMs),
        fetchJson: jest.fn(async (url: string) => {
          if (url.includes('/channels?')) {
            return { status: 200, body: makeChannelApiBody() };
          }
          return {
            status: 200,
            body: makePlaylistItemsApiBody([
              { videoId: VALID_VIDEO_ID, title: 'Dev Video' },
            ]),
          };
        }),
        fetchImageBuffer: jest.fn(async () => ({
          status: 200,
          buffer: validJpeg,
        })),
        avatarService: {
          preflightPhotoAttachment: jest.fn(async () => makePreflightStub()),
          attachSanitizedBuffer: jest.fn(async () => ({ photo, warnings: [] })),
        },
      });

      const preview = await service.previewChannelThumbnails(
        'user-1',
        '@DevChannel'
      );
      expect(preview.videos).toHaveLength(1);
      expect(preview.previewToken).toBeTruthy();

      const committed = await service.commitYouTubeVideoCrop(
        'user-1',
        'avatar-1',
        {
          videoId: VALID_VIDEO_ID,
          previewToken: preview.previewToken,
        }
      );
      expect(committed.photo).toEqual(photo);
    });
  });

  describe('HMAC previewToken binding & commit rate limits (Finding d149ba4a)', () => {
    it('supports full preview -> commit flow and mints distinct user-bound tokens on cache hits', async () => {
      const validJpeg = await create1280x720JpegWithExif();
      let currentTimeMs = DEFAULT_TEST_NOW_MS;
      const cache = new FakeClockCache(() => currentTimeMs);
      const photo = makePhotoStub();
      const preflightPhotoAttachment = jest.fn(async () => makePreflightStub());
      const attachSanitizedBuffer = jest.fn(async () => ({
        photo,
        warnings: [],
      }));
      const fetchJson = jest.fn(async (url: string) => {
        if (url.includes('/channels?')) {
          return { status: 200, body: makeChannelApiBody() };
        }
        return {
          status: 200,
          body: makePlaylistItemsApiBody([
            { videoId: VALID_VIDEO_ID, title: 'Video 1' },
          ]),
        };
      });
      const fetchImageBuffer = jest.fn(async () => ({
        status: 200,
        buffer: validJpeg,
      }));

      const service = new YouTubeImportService({
        cache,
        fetchJson,
        fetchImageBuffer,
        avatarService: { preflightPhotoAttachment, attachSanitizedBuffer },
        apiKey: TEST_SECRET_API_KEY,
        signingSecret: TEST_SIGNING_SECRET,
        now: () => new Date(currentTimeMs),
      });

      const previewUserA = await service.previewChannelThumbnails(
        'user-A',
        '@SharedChannel'
      );
      currentTimeMs += 5_000;
      const previewUserB = await service.previewChannelThumbnails(
        'user-B',
        '@SharedChannel'
      );

      // Cache hit: only 2 API calls total, distinct per-user tokens
      expect(fetchJson).toHaveBeenCalledTimes(2);
      expect(previewUserA.previewToken).not.toBe(previewUserB.previewToken);

      // User B cannot replay User A's token
      await expect(
        service.commitYouTubeVideoCrop('user-B', 'avatar-B', {
          videoId: VALID_VIDEO_ID,
          previewToken: previewUserA.previewToken,
        })
      ).rejects.toMatchObject({
        statusCode: 403,
        code: 'INVALID_PREVIEW_TOKEN',
      });
      expect(preflightPhotoAttachment).not.toHaveBeenCalled();

      // User B succeeds with their own fresh token from the cache hit
      await expect(
        service.commitYouTubeVideoCrop('user-B', 'avatar-B', {
          videoId: VALID_VIDEO_ID,
          previewToken: previewUserB.previewToken,
        })
      ).resolves.toEqual({ photo, warnings: [] });
      expect(attachSanitizedBuffer).toHaveBeenCalledTimes(1);
    });

    it('rejects wrong videoId, cross-user replay, expired token, tampered signature, and malformed tokens with uniform 403 INVALID_PREVIEW_TOKEN and 0 fetches', async () => {
      const currentTimeMs = DEFAULT_TEST_NOW_MS;
      const preflightPhotoAttachment = jest.fn();
      const attachSanitizedBuffer = jest.fn();
      const fetchImageBuffer = jest.fn();

      const service = new YouTubeImportService({
        cache: new FakeClockCache(() => currentTimeMs),
        signingSecret: TEST_SIGNING_SECRET,
        now: () => new Date(currentTimeMs),
        avatarService: { preflightPhotoAttachment, attachSanitizedBuffer },
        fetchImageBuffer,
      });

      const validToken = mintTestPreviewToken({
        userId: 'user-1',
        videoIds: [VALID_VIDEO_ID],
        nowMs: currentTimeMs,
      });
      const [payloadPart, sigPart] = validToken.split('.');
      const tamperedSig = `${sigPart!.slice(0, -1)}${sigPart!.endsWith('A') ? 'B' : 'A'}`;

      const invalidCases: Array<{
        label: string;
        userId: string;
        videoId: string;
        previewToken: string;
      }> = [
        {
          label: 'videoId not in previewed list',
          userId: 'user-1',
          videoId: OTHER_VIDEO_ID,
          previewToken: validToken,
        },
        {
          label: 'cross-user token replay',
          userId: 'user-attacker',
          videoId: VALID_VIDEO_ID,
          previewToken: validToken,
        },
        {
          label: 'expired token (>15 min)',
          userId: 'user-1',
          videoId: VALID_VIDEO_ID,
          previewToken: mintTestPreviewToken({
            userId: 'user-1',
            videoIds: [VALID_VIDEO_ID],
            nowMs: currentTimeMs - 16 * 60 * 1000,
          }),
        },
        {
          label: 'tampered signature',
          userId: 'user-1',
          videoId: VALID_VIDEO_ID,
          previewToken: `${payloadPart}.${tamperedSig}`,
        },
        {
          label: 'wrong signing secret',
          userId: 'user-1',
          videoId: VALID_VIDEO_ID,
          previewToken: mintTestPreviewToken({
            userId: 'user-1',
            videoIds: [VALID_VIDEO_ID],
            nowMs: currentTimeMs,
            secret: 'completely-different-secret',
          }),
        },
        {
          label: 'wrong purpose',
          userId: 'user-1',
          videoId: VALID_VIDEO_ID,
          previewToken: mintTestPreviewToken({
            userId: 'user-1',
            videoIds: [VALID_VIDEO_ID],
            nowMs: currentTimeMs,
            purpose: 'other_purpose',
          }),
        },
        {
          label: 'malformed token without dot',
          userId: 'user-1',
          videoId: VALID_VIDEO_ID,
          previewToken: 'not-a-valid-token',
        },
        {
          label: 'short signature length',
          userId: 'user-1',
          videoId: VALID_VIDEO_ID,
          previewToken: `${payloadPart}.abc`,
        },
      ];

      for (const testCase of invalidCases) {
        await expect(
          service.commitYouTubeVideoCrop(testCase.userId, 'avatar-1', {
            videoId: testCase.videoId,
            previewToken: testCase.previewToken,
          })
        ).rejects.toMatchObject({
          statusCode: 403,
          code: 'INVALID_PREVIEW_TOKEN',
          message:
            'Invalid or expired YouTube preview session. Please fetch the channel thumbnails again.',
        });
      }

      expect(preflightPhotoAttachment).not.toHaveBeenCalled();
      expect(fetchImageBuffer).not.toHaveBeenCalled();
      expect(attachSanitizedBuffer).not.toHaveBeenCalled();
    });

    it('fails closed with 503 YOUTUBE_IMPORT_UNAVAILABLE when signingSecret is missing in production-like env', async () => {
      const originalNodeEnv = process.env.NODE_ENV;
      const originalJwtSecret = process.env.JWT_SECRET;
      jest.spyOn(logger, 'error').mockImplementation();

      try {
        process.env.NODE_ENV = 'production';
        delete process.env.JWT_SECRET;

        const cache = new FakeClockCache(
          () => DEFAULT_TEST_NOW_MS,
          () => true
        );
        const service = new YouTubeImportService({
          cache,
          apiKey: TEST_SECRET_API_KEY,
          now: () => new Date(DEFAULT_TEST_NOW_MS),
          fetchJson: jest.fn(async (url: string) => {
            if (url.includes('/channels?')) {
              return { status: 200, body: makeChannelApiBody() };
            }
            return { status: 200, body: { items: [] } };
          }),
        });

        await expect(
          service.commitYouTubeVideoCrop('user-1', 'avatar-1', {
            videoId: VALID_VIDEO_ID,
            previewToken: 'any.token',
          })
        ).rejects.toMatchObject({
          statusCode: 503,
          code: 'YOUTUBE_IMPORT_UNAVAILABLE',
        });
      } finally {
        if (originalNodeEnv === undefined) {
          delete process.env.NODE_ENV;
        } else {
          process.env.NODE_ENV = originalNodeEnv;
        }
        if (originalJwtSecret === undefined) {
          delete process.env.JWT_SECRET;
        } else {
          process.env.JWT_SECRET = originalJwtSecret;
        }
      }
    });

    it('enforces dedicated per-user commit rate limits (15 / 10m window and 30 / UTC day -> 429 YOUTUBE_IMPORT_RATE_LIMITED)', async () => {
      const validJpeg = await create1280x720JpegWithExif();
      let currentTimeMs = Date.parse('2026-06-01T00:05:00.000Z');
      const cache = new FakeClockCache(() => currentTimeMs);
      const photo = makePhotoStub();

      const preflightPhotoAttachment = jest.fn(async () => makePreflightStub());
      const attachSanitizedBuffer = jest.fn(async () => ({
        photo,
        warnings: [],
      }));
      const fetchImageBuffer = jest.fn(async () => ({
        status: 200,
        buffer: validJpeg,
      }));

      const service = new YouTubeImportService({
        cache,
        fetchImageBuffer,
        avatarService: { preflightPhotoAttachment, attachSanitizedBuffer },
        signingSecret: TEST_SIGNING_SECRET,
        now: () => new Date(currentTimeMs),
      });

      // 15 commits in first 10-minute window succeed
      for (let i = 0; i < 15; i += 1) {
        const token = mintTestPreviewToken({
          userId: 'user-commit-rl',
          videoIds: [VALID_VIDEO_ID],
          nowMs: currentTimeMs,
        });
        await service.commitYouTubeVideoCrop('user-commit-rl', 'avatar-1', {
          videoId: VALID_VIDEO_ID,
          previewToken: token,
        });
      }

      // 16th commit in same 10m window blocked with 429 (0 extra fetches)
      const callsBeforeWindowBlock = fetchImageBuffer.mock.calls.length;
      await expect(
        service.commitYouTubeVideoCrop('user-commit-rl', 'avatar-1', {
          videoId: VALID_VIDEO_ID,
          previewToken: mintTestPreviewToken({
            userId: 'user-commit-rl',
            videoIds: [VALID_VIDEO_ID],
            nowMs: currentTimeMs,
          }),
        })
      ).rejects.toMatchObject({
        statusCode: 429,
        code: 'YOUTUBE_IMPORT_RATE_LIMITED',
      });
      expect(fetchImageBuffer.mock.calls.length).toBe(callsBeforeWindowBlock);

      // Expire 10m window -> next 15 commits (total 30/day) succeed
      currentTimeMs += 11 * 60 * 1000;
      for (let i = 0; i < 15; i += 1) {
        const token = mintTestPreviewToken({
          userId: 'user-commit-rl',
          videoIds: [VALID_VIDEO_ID],
          nowMs: currentTimeMs,
        });
        await service.commitYouTubeVideoCrop('user-commit-rl', 'avatar-1', {
          videoId: VALID_VIDEO_ID,
          previewToken: token,
        });
      }

      // Expire 10m window again -> 31st commit on same UTC day blocked with 429
      currentTimeMs += 11 * 60 * 1000;
      await expect(
        service.commitYouTubeVideoCrop('user-commit-rl', 'avatar-1', {
          videoId: VALID_VIDEO_ID,
          previewToken: mintTestPreviewToken({
            userId: 'user-commit-rl',
            videoIds: [VALID_VIDEO_ID],
            nowMs: currentTimeMs,
          }),
        })
      ).rejects.toMatchObject({
        statusCode: 429,
        code: 'YOUTUBE_IMPORT_RATE_LIMITED',
      });

      // Next UTC day resets daily limit
      currentTimeMs = Date.parse('2026-06-02T00:05:00.000Z');
      await expect(
        service.commitYouTubeVideoCrop('user-commit-rl', 'avatar-1', {
          videoId: VALID_VIDEO_ID,
          previewToken: mintTestPreviewToken({
            userId: 'user-commit-rl',
            videoIds: [VALID_VIDEO_ID],
            nowMs: currentTimeMs,
          }),
        })
      ).resolves.toEqual({ photo, warnings: [] });
    });
  });
});
