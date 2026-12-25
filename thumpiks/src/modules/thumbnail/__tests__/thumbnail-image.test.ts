// ── Mocks (hoisted) ─────────────────────────────────────────────────

const mockGetThumbnailImageMeta = jest.fn();
const mockGetThumbnailRawImageUrl = jest.fn();
const mockGetThumbnailsByUser = jest.fn();
const mockCountThumbnailsByUser = jest.fn();

jest.mock('../thumbnail.shared', () => ({
  getThumbnailService: () => ({
    getThumbnailImageMeta: (...args: unknown[]) =>
      mockGetThumbnailImageMeta(...args),
    getThumbnailRawImageUrl: (...args: unknown[]) =>
      mockGetThumbnailRawImageUrl(...args),
    getThumbnailsByUser: (...args: unknown[]) =>
      mockGetThumbnailsByUser(...args),
    countThumbnailsByUser: (...args: unknown[]) =>
      mockCountThumbnailsByUser(...args),
  }),
}));

jest.mock('../../../middleware/auth.middleware', () => ({
  requireUser: (
    req: { user?: unknown },
    res: { status: (c: number) => { json: (b: unknown) => void } }
  ) => {
    if (req.user) return req.user;
    res.status(401).json({ error: 'Unauthorized' });
    return null;
  },
}));

jest.mock('../watermark.service', () => ({
  cleanupExpiredOriginals: jest.fn(),
}));

jest.mock('../../../utils/logger', () => ({
  logger: {
    info: jest.fn(),
    warn: jest.fn(),
    error: jest.fn(),
    debug: jest.fn(),
  },
}));

import express from 'express';
import request from 'supertest';
import {
  isAllowedRedirectImageUrl,
  isDataUri,
  normalizeThumbnailImageUrl,
  parseAndValidateInlineImage,
} from '../thumbnail-image.util';
import { getThumbnailImage, getThumbnails } from '../thumbnail-crud.controller';

const VALID_PNG = Buffer.from([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d,
]);
const VALID_JPEG = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10]);
const VALID_WEBP = Buffer.concat([
  Buffer.from('RIFF', 'ascii'),
  Buffer.from([0x04, 0x00, 0x00, 0x00]),
  Buffer.from('WEBP', 'ascii'),
  Buffer.from([0x00]),
]);
const VALID_GIF = Buffer.from('GIF89a\x01\x00\x01\x00', 'binary');

function toDataUrl(mimeType: string, buffer: Buffer): string {
  return `data:${mimeType};base64,${buffer.toString('base64')}`;
}

function binaryParser(
  res: request.Response,
  callback: (err: Error | null, body: Buffer) => void
): void {
  const chunks: Buffer[] = [];
  res.on('data', (chunk: Buffer) => chunks.push(chunk));
  res.on('end', () => callback(null, Buffer.concat(chunks)));
  res.on('error', err => callback(err, Buffer.alloc(0)));
}

function createApp(user: { id: string } | null = { id: 'user-1' }) {
  const app = express();
  app.use((req, _res, next) => {
    if (user) {
      (req as express.Request & { user?: { id: string } }).user = user;
    }
    next();
  });
  app.get('/api/thumbnails', (req, res) => {
    void getThumbnails(
      req as unknown as Parameters<typeof getThumbnails>[0],
      res
    );
  });
  app.get('/api/thumbnails/:id/image', (req, res) => {
    void getThumbnailImage(
      req as unknown as Parameters<typeof getThumbnailImage>[0],
      res
    );
  });
  return app;
}

describe('thumbnail-image.util', () => {
  describe('normalizeThumbnailImageUrl', () => {
    it('prefers displayImageUrl over rawImageUrl', () => {
      expect(
        normalizeThumbnailImageUrl(
          'thumb-1',
          'https://res.cloudinary.com/demo/image/upload/v1/display.png',
          'https://res.cloudinary.com/demo/image/upload/v1/raw.png',
          0
        )
      ).toBe('https://res.cloudinary.com/demo/image/upload/v1/display.png');
    });

    it('falls back to rawImageUrl when displayImageUrl is null or empty', () => {
      expect(
        normalizeThumbnailImageUrl(
          'thumb-1',
          null,
          'https://res.cloudinary.com/demo/image/upload/v1/raw.png',
          0
        )
      ).toBe('https://res.cloudinary.com/demo/image/upload/v1/raw.png');
      expect(
        normalizeThumbnailImageUrl(
          'thumb-1',
          '',
          'https://res.cloudinary.com/demo/image/upload/v1/raw.png',
          0
        )
      ).toBe('https://res.cloudinary.com/demo/image/upload/v1/raw.png');
    });

    it('returns empty string when neither URL is present', () => {
      expect(normalizeThumbnailImageUrl('thumb-1', null, null, 0)).toBe('');
      expect(normalizeThumbnailImageUrl('thumb-1')).toBe('');
    });

    it('falls back to /api/thumbnails/:id/image for unbackfilled rows (null displayImageUrl and omitted rawImageUrl)', () => {
      expect(normalizeThumbnailImageUrl('t-legacy', null, undefined, 0)).toBe(
        '/api/thumbnails/t-legacy/image'
      );
      expect(normalizeThumbnailImageUrl('t-legacy', null, undefined, 3)).toBe(
        '/api/thumbnails/t-legacy/image?v=3'
      );
      expect(normalizeThumbnailImageUrl('t-empty', '', undefined, 0)).toBe('');
    });

    it('rewrites data: URLs to /api/thumbnails/:id/image', () => {
      const pngDataUrl = toDataUrl('image/png', VALID_PNG);
      expect(normalizeThumbnailImageUrl('thumb-42', pngDataUrl, null, 0)).toBe(
        '/api/thumbnails/thumb-42/image'
      );
      expect(normalizeThumbnailImageUrl('thumb-42', null, pngDataUrl, 0)).toBe(
        '/api/thumbnails/thumb-42/image'
      );
    });

    it('treats uppercase DATA: URIs as data URIs in isDataUri and normalizeThumbnailImageUrl', () => {
      const upperDataUrl = `DATA:image/png;base64,${VALID_PNG.toString('base64')}`;
      expect(isDataUri(upperDataUrl)).toBe(true);
      expect(isDataUri('data:image/png;base64,AAAA')).toBe(true);
      expect(isDataUri('https://res.cloudinary.com/demo/x.png')).toBe(false);
      expect(isDataUri(null)).toBe(false);
      expect(
        normalizeThumbnailImageUrl('thumb-upper', upperDataUrl, null, 0)
      ).toBe('/api/thumbnails/thumb-upper/image');
    });

    it('appends ?v=editCount when editCount > 0 without duplicating ?v=', () => {
      const pngDataUrl = toDataUrl('image/png', VALID_PNG);
      expect(normalizeThumbnailImageUrl('thumb-42', pngDataUrl, null, 3)).toBe(
        '/api/thumbnails/thumb-42/image?v=3'
      );
      expect(
        normalizeThumbnailImageUrl(
          'thumb-42',
          '/api/thumbnails/thumb-42/image?v=2',
          null,
          5
        )
      ).toBe('/api/thumbnails/thumb-42/image?v=2');
      expect(normalizeThumbnailImageUrl('thumb-42', pngDataUrl, null, 0)).toBe(
        '/api/thumbnails/thumb-42/image'
      );
    });

    it('preserves https://res.cloudinary.com/... URLs untouched even when editCount > 0', () => {
      const cdnUrl = 'https://res.cloudinary.com/demo/image/upload/v1/x.png';
      expect(normalizeThumbnailImageUrl('thumb-99', cdnUrl, null, 7)).toBe(
        cdnUrl
      );
    });
  });

  describe('parseAndValidateInlineImage', () => {
    it.each([
      ['image/png', VALID_PNG],
      ['image/jpeg', VALID_JPEG],
      ['image/webp', VALID_WEBP],
      ['image/gif', VALID_GIF],
    ])(
      'accepts valid %s buffer with matching magic bytes',
      (mimeType, buffer) => {
        const result = parseAndValidateInlineImage(toDataUrl(mimeType, buffer));
        expect(result).not.toBeNull();
        expect(result?.mimeType).toBe(mimeType);
        expect(result?.buffer.equals(buffer)).toBe(true);
      }
    );

    it('rejects image/svg+xml data URLs', () => {
      const svg = Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"></svg>');
      expect(
        parseAndValidateInlineImage(toDataUrl('image/svg+xml', svg))
      ).toBeNull();
    });

    it('rejects mismatched magic bytes', () => {
      expect(
        parseAndValidateInlineImage(toDataUrl('image/png', VALID_JPEG))
      ).toBeNull();
      expect(
        parseAndValidateInlineImage(toDataUrl('image/jpeg', VALID_PNG))
      ).toBeNull();
    });

    it('rejects empty or malformed data URL strings', () => {
      expect(parseAndValidateInlineImage('')).toBeNull();
      expect(parseAndValidateInlineImage('not-a-data-url')).toBeNull();
      expect(parseAndValidateInlineImage('data:image/png;base64,')).toBeNull();
      expect(parseAndValidateInlineImage('data:image/png,rawdata')).toBeNull();
      expect(
        parseAndValidateInlineImage('data:image/png;base64,!!!invalid!!!')
      ).toBeNull();
    });
  });

  describe('isAllowedRedirectImageUrl', () => {
    it('allows https://res.cloudinary.com URLs', () => {
      expect(
        isAllowedRedirectImageUrl(
          'https://res.cloudinary.com/demo/image/upload/v1/x.png'
        )
      ).toBe(true);
    });

    it('rejects http://res.cloudinary.com URLs', () => {
      expect(
        isAllowedRedirectImageUrl(
          'http://res.cloudinary.com/demo/image/upload/v1/x.png'
        )
      ).toBe(false);
    });

    it('rejects non-allowlisted https hosts', () => {
      expect(isAllowedRedirectImageUrl('https://evil.example.com/x.png')).toBe(
        false
      );
    });

    it('rejects non-URL strings', () => {
      expect(isAllowedRedirectImageUrl('')).toBe(false);
      expect(isAllowedRedirectImageUrl('not-a-url')).toBe(false);
      expect(isAllowedRedirectImageUrl('/relative/path.png')).toBe(false);
    });
  });
});

describe('getThumbnailImage controller', () => {
  const createdAt = new Date('2026-06-01T12:00:00.000Z');
  const baseMeta = {
    id: 'thumb-1',
    userId: 'user-1',
    createdAt,
    editCount: 2,
    deletedAt: null,
    displayImageUrl: '/api/thumbnails/thumb-1/image',
  };

  beforeEach(() => {
    jest.clearAllMocks();
  });

  it('returns 404 when thumbnail is missing', async () => {
    mockGetThumbnailImageMeta.mockResolvedValueOnce(null);

    const res = await request(createApp()).get('/api/thumbnails/missing/image');

    expect(res.status).toBe(404);
    expect(mockGetThumbnailRawImageUrl).not.toHaveBeenCalled();
  });

  it('returns 404 when thumbnail is soft-deleted', async () => {
    mockGetThumbnailImageMeta.mockResolvedValueOnce({
      ...baseMeta,
      deletedAt: new Date('2026-06-02T00:00:00.000Z'),
    });

    const res = await request(createApp()).get('/api/thumbnails/thumb-1/image');

    expect(res.status).toBe(404);
    expect(mockGetThumbnailRawImageUrl).not.toHaveBeenCalled();
  });

  it('returns 403 when meta.userId does not match authenticated user', async () => {
    mockGetThumbnailImageMeta.mockResolvedValueOnce({
      ...baseMeta,
      userId: 'other-user',
    });

    const res = await request(createApp({ id: 'user-1' })).get(
      '/api/thumbnails/thumb-1/image'
    );

    expect(res.status).toBe(403);
    expect(mockGetThumbnailRawImageUrl).not.toHaveBeenCalled();
  });

  it('returns 304 Not Modified on matching If-None-Match weak ETag without calling getThumbnailRawImageUrl', async () => {
    mockGetThumbnailImageMeta.mockResolvedValueOnce(baseMeta);
    const expectedEtag = `W/"thumb-${baseMeta.id}-${baseMeta.editCount}-${createdAt.getTime()}"`;

    const res = await request(createApp())
      .get('/api/thumbnails/thumb-1/image')
      .set('If-None-Match', expectedEtag);

    expect(res.status).toBe(304);
    expect(res.headers.etag).toBe(expectedEtag);
    expect(res.headers.vary).toBe('Cookie');
    expect(res.headers['x-content-type-options']).toBe('nosniff');
    expect(res.headers['content-security-policy']).toBe(
      "default-src 'none'; sandbox"
    );
    expect(mockGetThumbnailRawImageUrl).not.toHaveBeenCalled();
  });

  it('returns 200 binary PNG with strict security and private, no-cache header when unversioned', async () => {
    mockGetThumbnailImageMeta.mockResolvedValueOnce(baseMeta);
    mockGetThumbnailRawImageUrl.mockResolvedValueOnce({
      imageUrl: toDataUrl('image/png', VALID_PNG),
    });

    const res = await request(createApp())
      .get('/api/thumbnails/thumb-1/image')
      .buffer(true)
      .parse(binaryParser);

    expect(res.status).toBe(200);
    expect(res.headers['content-type']).toBe('image/png');
    expect(res.headers['x-content-type-options']).toBe('nosniff');
    expect(res.headers['cache-control']).toBe('private, no-cache');
    expect(res.headers.vary).toBe('Cookie');
    expect(res.headers['content-security-policy']).toBe(
      "default-src 'none'; sandbox"
    );
    expect(Buffer.isBuffer(res.body)).toBe(true);
    expect((res.body as Buffer).equals(VALID_PNG)).toBe(true);
  });

  it('marks Cache-Control immutable when ?v= matches meta.editCount', async () => {
    mockGetThumbnailImageMeta.mockResolvedValueOnce(baseMeta);
    mockGetThumbnailRawImageUrl.mockResolvedValueOnce({
      imageUrl: toDataUrl('image/png', VALID_PNG),
    });

    const res = await request(createApp())
      .get('/api/thumbnails/thumb-1/image?v=2')
      .buffer(true)
      .parse(binaryParser);

    expect(res.status).toBe(200);
    expect(res.headers['cache-control']).toBe(
      'private, max-age=31536000, immutable'
    );
    expect(res.headers.vary).toBe('Cookie');
  });

  it('returns Cache-Control private, no-cache (never immutable) when ?v= is stale or mismatched', async () => {
    mockGetThumbnailImageMeta.mockResolvedValueOnce(baseMeta);
    mockGetThumbnailRawImageUrl.mockResolvedValueOnce({
      imageUrl: toDataUrl('image/png', VALID_PNG),
    });

    const res = await request(createApp())
      .get('/api/thumbnails/thumb-1/image?v=0')
      .buffer(true)
      .parse(binaryParser);

    expect(res.status).toBe(200);
    expect(res.headers['cache-control']).toBe('private, no-cache');
    expect(res.headers['cache-control']).not.toContain('immutable');
    expect(res.headers.vary).toBe('Cookie');
  });

  it('returns 302 redirect for allowlisted Cloudinary displayImageUrl', async () => {
    const cdnUrl = 'https://res.cloudinary.com/demo/image/upload/v1/x.png';
    mockGetThumbnailImageMeta.mockResolvedValueOnce({
      ...baseMeta,
      displayImageUrl: cdnUrl,
    });

    const res = await request(createApp()).get('/api/thumbnails/thumb-1/image');

    expect(res.status).toBe(302);
    expect(res.headers.location).toBe(cdnUrl);
    expect(res.headers['cache-control']).toBe('private, max-age=300');
    expect(res.headers.vary).toContain('Cookie');
    expect(mockGetThumbnailRawImageUrl).not.toHaveBeenCalled();
  });

  it('returns 404 for non-allowlisted external displayImageUrl', async () => {
    mockGetThumbnailImageMeta.mockResolvedValueOnce({
      ...baseMeta,
      displayImageUrl: 'https://evil.example.com/x.png',
    });

    const res = await request(createApp()).get('/api/thumbnails/thumb-1/image');

    expect(res.status).toBe(404);
    expect(mockGetThumbnailRawImageUrl).not.toHaveBeenCalled();
  });

  it('returns 415 when raw imageUrl is SVG', async () => {
    const svg = Buffer.from(
      '<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>'
    );
    mockGetThumbnailImageMeta.mockResolvedValueOnce(baseMeta);
    mockGetThumbnailRawImageUrl.mockResolvedValueOnce({
      imageUrl: toDataUrl('image/svg+xml', svg),
    });

    const res = await request(createApp()).get('/api/thumbnails/thumb-1/image');

    expect(res.status).toBe(415);
  });

  it('returns 415 when raw imageUrl has invalid or mismatched magic bytes', async () => {
    mockGetThumbnailImageMeta.mockResolvedValueOnce(baseMeta);
    mockGetThumbnailRawImageUrl.mockResolvedValueOnce({
      imageUrl: toDataUrl('image/png', VALID_JPEG),
    });

    const res = await request(createApp()).get('/api/thumbnails/thumb-1/image');

    expect(res.status).toBe(415);
  });
});

describe('getThumbnails controller pagination', () => {
  beforeEach(() => {
    jest.clearAllMocks();
  });

  it('returns additive pagination metadata alongside thumbnails', async () => {
    const sampleThumbnails = [
      { id: 't1', imageUrl: '/api/thumbnails/t1/image' },
      { id: 't2', imageUrl: '/api/thumbnails/t2/image' },
    ];
    mockGetThumbnailsByUser.mockResolvedValueOnce(sampleThumbnails);
    mockCountThumbnailsByUser.mockResolvedValueOnce(5);

    const res = await request(createApp()).get(
      '/api/thumbnails?limit=2&offset=1'
    );

    expect(res.status).toBe(200);
    expect(res.body).toEqual({
      thumbnails: sampleThumbnails,
      pagination: {
        total: 5,
        limit: 2,
        offset: 1,
        hasMore: true,
      },
    });
  });

  it('sets hasMore to false when the page reaches the end of results', async () => {
    mockGetThumbnailsByUser.mockResolvedValueOnce([{ id: 't3' }]);
    mockCountThumbnailsByUser.mockResolvedValueOnce(3);

    const res = await request(createApp()).get(
      '/api/thumbnails?limit=2&offset=2'
    );

    expect(res.status).toBe(200);
    expect(res.body.pagination).toEqual({
      total: 3,
      limit: 2,
      offset: 2,
      hasMore: false,
    });
  });
});
