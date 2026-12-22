import { EmbeddingService } from '../embedding.service';
import { QdrantService } from '../qdrant.service';
import { VisualSearchService } from '../visual-search.service';

// Set NODE_ENV to test
process.env.NODE_ENV = 'test';

// Mock node-fetch
jest.mock('node-fetch', () => jest.fn());
import fetch from 'node-fetch';
const mockFetch = fetch as jest.MockedFunction<typeof fetch>;

// Mock safe-fetch (keep real SafeUrlError)
jest.mock('../../../utils/safe-fetch.util', () => {
  const actual = jest.requireActual('../../../utils/safe-fetch.util');
  return {
    ...actual,
    safeFetchExternalUrl: jest.fn(),
  };
});
import {
  safeFetchExternalUrl,
  SafeUrlError,
} from '../../../utils/safe-fetch.util';
const mockSafeFetch = safeFetchExternalUrl as jest.MockedFunction<
  typeof safeFetchExternalUrl
>;

// Mock prisma-factory
jest.mock('../../../utils/prisma-factory', () => ({
  getPrisma: jest.fn(() => mockPrisma),
}));

// Mock CacheService
jest.mock('../../../services/cache.service', () => ({
  CacheService: {
    getInstance: jest.fn(() => mockCache),
  },
}));

const mockPrisma: any = {
  thumbnail: {
    findUnique: jest.fn(),
    findMany: jest.fn(),
  },
};

const mockCache: any = {
  get: jest.fn(),
  set: jest.fn(),
  getOrSet: jest.fn(),
};

describe('EmbeddingService', () => {
  let service: EmbeddingService;

  beforeEach(() => {
    jest.clearAllMocks();
    process.env.OPENROUTER_API_KEY = 'test-openrouter-key';
    process.env.OPENROUTER_API_URL = 'https://openrouter.ai/api/v1';
    delete process.env.OPENROUTER_EMBED_MODEL_INDEX;
    delete process.env.OPENROUTER_EMBED_MODEL_QUERY;
    mockSafeFetch.mockResolvedValue({
      buffer: Buffer.from([137, 80, 78, 71]),
      contentType: 'image/png',
      finalUrl: 'https://example.com/img.jpg',
      status: 200,
    });
    service = new EmbeddingService({ cache: mockCache });
  });

  afterEach(() => {
    delete process.env.OPENROUTER_API_KEY;
    delete process.env.OPENROUTER_API_URL;
  });

  describe('embedImage', () => {
    it('should fetch remote URL via safeFetchExternalUrl, convert to data URL, and use index model', async () => {
      mockCache.get.mockResolvedValue(null);

      const mockVector = new Array(1024).fill(0.1);
      mockFetch.mockResolvedValue({
        ok: true,
        json: jest.fn().mockResolvedValue({
          data: [{ embedding: mockVector }],
        }),
      } as any);

      const result = await service.embedImage('https://example.com/img.jpg');

      expect(result.vector).toHaveLength(1024);
      expect(result.dimensions).toBe(1024);
      expect(mockSafeFetch).toHaveBeenCalledWith(
        'https://example.com/img.jpg',
        expect.objectContaining({ timeoutMs: 15_000 })
      );
      expect(mockFetch).toHaveBeenCalledWith(
        'https://openrouter.ai/api/v1/embeddings',
        expect.objectContaining({
          method: 'POST',
          headers: expect.objectContaining({
            Authorization: 'Bearer test-openrouter-key',
          }),
        })
      );

      const callBody = JSON.parse((mockFetch.mock.calls[0]![1] as any).body);
      expect(callBody.model).toBe('cohere/embed-5-pro');
      expect(callBody.dimensions).toBe(1024);
      expect(callBody.encoding_format).toBe('float');
      expect(callBody.input_type).toBe('search_document');
      expect(callBody.input[0].content[0].type).toBe('image_url');
      expect(callBody.input[0].content[0].image_url.url).toMatch(
        /^data:image\/png;base64,/
      );

      // Verify caching (24h TTL)
      expect(mockCache.set).toHaveBeenCalledWith(
        expect.stringContaining('embedding:image:cohere/embed-5-pro:'),
        result,
        86400
      );
    });

    it('should use query model and skip safeFetch for valid data URLs', async () => {
      mockCache.get.mockResolvedValue(null);
      const dataUrl =
        'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==';

      const mockVector = new Array(1024).fill(0.2);
      mockFetch.mockResolvedValue({
        ok: true,
        json: jest.fn().mockResolvedValue({
          data: [{ embedding: mockVector }],
        }),
      } as any);

      const result = await service.embedImage(dataUrl, 'query');

      expect(result.dimensions).toBe(1024);
      expect(mockSafeFetch).not.toHaveBeenCalled();

      const callBody = JSON.parse((mockFetch.mock.calls[0]![1] as any).body);
      expect(callBody.model).toBe('cohere/embed-5-fast');
      expect(callBody.input_type).toBe('search_query');
      expect(callBody.input[0].content[0].image_url.url).toBe(dataUrl);
    });

    it('should reject invalid image data URLs with SafeUrlError', async () => {
      mockCache.get.mockResolvedValue(null);

      await expect(
        service.embedImage('data:image/svg+xml;base64,PHN2Zz4=')
      ).rejects.toThrow(SafeUrlError);
      expect(mockFetch).not.toHaveBeenCalled();
    });

    it('should return cached embedding when available', async () => {
      const cached = { vector: new Array(1024).fill(0.2), dimensions: 1024 };
      mockCache.get.mockResolvedValue(cached);

      const result = await service.embedImage('https://example.com/cached.jpg');

      expect(result).toEqual(cached);
      expect(mockFetch).not.toHaveBeenCalled();
    });

    it('should throw error when OpenRouter API key is missing', async () => {
      delete process.env.OPENROUTER_API_KEY;
      const noKeyService = new EmbeddingService({ cache: mockCache });

      await expect(
        noKeyService.embedImage('https://example.com/img.jpg')
      ).rejects.toThrow('OpenRouter API key not configured');
    });

    it('should throw error on OpenRouter API failure', async () => {
      mockCache.get.mockResolvedValue(null);
      mockFetch.mockResolvedValue({
        ok: false,
        status: 429,
        text: jest.fn().mockResolvedValue('Rate limited'),
      } as any);

      await expect(
        service.embedImage('https://example.com/img.jpg')
      ).rejects.toThrow('OpenRouter embedding failed (429): Rate limited');
    });
  });

  describe('embedText', () => {
    it('should generate embedding from text using query model', async () => {
      mockCache.get.mockResolvedValue(null);

      const mockVector = new Array(1024).fill(0.3);
      mockFetch.mockResolvedValue({
        ok: true,
        json: jest.fn().mockResolvedValue({
          data: [{ embedding: mockVector }],
        }),
      } as any);

      const result = await service.embedText('gaming thumbnail');

      expect(result.vector).toHaveLength(1024);

      const callBody = JSON.parse((mockFetch.mock.calls[0]![1] as any).body);
      expect(callBody.model).toBe('cohere/embed-5-fast');
      expect(callBody.dimensions).toBe(1024);
      expect(callBody.input_type).toBe('search_query');
      expect(callBody.input).toBe('gaming thumbnail');

      // Text cache is 1 hour
      expect(mockCache.set).toHaveBeenCalledWith(
        expect.stringContaining('embedding:text:cohere/embed-5-fast:'),
        result,
        3600
      );
    });
  });
});

describe('QdrantService', () => {
  let service: QdrantService;

  beforeEach(() => {
    jest.clearAllMocks();
    process.env.QDRANT_URL = 'http://localhost:6333';
    service = new QdrantService();
  });

  describe('ensureCollection', () => {
    it('should skip creation if collection exists', async () => {
      mockFetch.mockResolvedValueOnce({ ok: true } as any);

      await service.ensureCollection();

      expect(mockFetch).toHaveBeenCalledTimes(1);
      expect(mockFetch).toHaveBeenCalledWith(
        'http://localhost:6333/collections/thumbnails',
        expect.objectContaining({ method: 'GET' })
      );
    });

    it('should create collection and tenant userId index if not exists', async () => {
      mockFetch
        .mockResolvedValueOnce({ ok: false } as any) // Check returns 404
        .mockResolvedValueOnce({ ok: true } as any) // Create collection succeeds
        .mockResolvedValueOnce({ ok: true } as any); // Create userId index succeeds

      await service.ensureCollection();

      expect(mockFetch).toHaveBeenCalledTimes(3);
      const createCall = mockFetch.mock.calls[1]!;
      const body = JSON.parse((createCall[1] as any).body);
      expect(body.vectors.size).toBe(1024);
      expect(body.vectors.distance).toBe('Cosine');

      const indexCall = mockFetch.mock.calls[2]!;
      expect(indexCall[0]).toBe(
        'http://localhost:6333/collections/thumbnails/index'
      );
      const indexBody = JSON.parse((indexCall[1] as any).body);
      expect(indexBody).toEqual({
        field_name: 'userId',
        field_schema: {
          type: 'keyword',
          is_tenant: true,
        },
      });
    });
  });

  describe('search', () => {
    it('should return similarity matches', async () => {
      const mockResults = {
        result: [
          {
            id: 'point-1',
            score: 0.95,
            payload: {
              thumbnailId: 'thumb-1',
              imageUrl: 'https://example.com/img1.jpg',
              title: 'Test Thumbnail',
              userId: 'user-1',
            },
          },
          {
            id: 'point-2',
            score: 0.82,
            payload: {
              thumbnailId: 'thumb-2',
              imageUrl: 'https://example.com/img2.jpg',
              title: 'Another Thumbnail',
              userId: 'user-2',
            },
          },
        ],
      };

      mockFetch.mockResolvedValue({
        ok: true,
        json: jest.fn().mockResolvedValue(mockResults),
      } as any);

      const vector = new Array(1024).fill(0.1);
      const results = await service.search(vector, 20);

      expect(results).toHaveLength(2);
      expect(results[0]!.score).toBe(0.95);
      expect(results[0]!.thumbnailId).toBe('thumb-1');
      expect(results[1]!.score).toBe(0.82);

      const searchBody = JSON.parse((mockFetch.mock.calls[0]![1] as any).body);
      expect(searchBody.score_threshold).toBeUndefined();
    });
  });

  describe('healthCheck', () => {
    it('should return true when Qdrant is available', async () => {
      mockFetch.mockResolvedValue({ ok: true } as any);
      expect(await service.healthCheck()).toBe(true);
    });

    it('should return false when Qdrant is unavailable', async () => {
      mockFetch.mockRejectedValue(new Error('Connection refused'));
      expect(await service.healthCheck()).toBe(false);
    });
  });
});

describe('VisualSearchService', () => {
  let service: VisualSearchService;

  beforeEach(() => {
    jest.clearAllMocks();
    process.env.OPENROUTER_API_KEY = 'test-openrouter-key';
    process.env.QDRANT_URL = 'http://localhost:6333';
    mockSafeFetch.mockResolvedValue({
      buffer: Buffer.from([137, 80, 78, 71]),
      contentType: 'image/png',
      finalUrl: 'https://example.com/query.jpg',
      status: 200,
    });

    service = new VisualSearchService({
      prisma: mockPrisma,
      cache: mockCache,
    });
  });

  afterEach(() => {
    delete process.env.OPENROUTER_API_KEY;
  });

  describe('searchByImage', () => {
    it('should embed image with query model and search Qdrant', async () => {
      const mockVector = new Array(1024).fill(0.1);

      // ensureCollection check
      mockFetch.mockResolvedValueOnce({ ok: true } as any);

      // embedImage - cache miss then OpenRouter API
      mockCache.get.mockResolvedValue(null);
      mockFetch.mockResolvedValueOnce({
        ok: true,
        json: jest.fn().mockResolvedValue({
          data: [{ embedding: mockVector }],
        }),
      } as any);

      // Qdrant search
      mockFetch.mockResolvedValueOnce({
        ok: true,
        json: jest.fn().mockResolvedValue({
          result: [
            {
              id: 'p1',
              score: 0.9,
              payload: {
                thumbnailId: 't1',
                imageUrl: 'https://example.com/match.jpg',
                title: 'Match',
                userId: 'u1',
              },
            },
          ],
        }),
      } as any);

      const result = await service.searchByImage(
        'https://example.com/query.jpg'
      );

      expect(result.matches).toHaveLength(1);
      expect(result.matches[0]!.score).toBe(0.9);
      expect(result.total).toBe(1);
      expect(result.query.imageUrl).toBe('https://example.com/query.jpg');

      const embedBody = JSON.parse((mockFetch.mock.calls[1]![1] as any).body);
      expect(embedBody.model).toBe('cohere/embed-5-fast');
    });
  });

  describe('indexThumbnail', () => {
    it('should fetch thumbnail, embed with index model, and upsert to Qdrant', async () => {
      const mockVector = new Array(1024).fill(0.1);

      // ensureCollection
      mockFetch.mockResolvedValueOnce({ ok: true } as any);

      mockPrisma.thumbnail.findUnique.mockResolvedValue({
        id: 'thumb-1',
        imageUrl: 'https://example.com/thumb.jpg',
        title: 'My Thumbnail',
        userId: 'user-1',
      });

      // embedImage
      mockCache.get.mockResolvedValue(null);
      mockFetch.mockResolvedValueOnce({
        ok: true,
        json: jest.fn().mockResolvedValue({
          data: [{ embedding: mockVector }],
        }),
      } as any);

      // Qdrant upsert
      mockFetch.mockResolvedValueOnce({ ok: true } as any);

      await service.indexThumbnail('thumb-1');

      expect(mockPrisma.thumbnail.findUnique).toHaveBeenCalledWith({
        where: { id: 'thumb-1' },
      });

      const embedBody = JSON.parse((mockFetch.mock.calls[1]![1] as any).body);
      expect(embedBody.model).toBe('cohere/embed-5-pro');

      const upsertCall = mockFetch.mock.calls[2]!;
      expect(upsertCall[0] as string).toContain(
        '/collections/thumbnails/points'
      );
    });

    it('should throw when thumbnail not found', async () => {
      mockFetch.mockResolvedValueOnce({ ok: true } as any); // ensureCollection
      mockPrisma.thumbnail.findUnique.mockResolvedValue(null);

      await expect(service.indexThumbnail('nonexistent')).rejects.toThrow(
        'Thumbnail not found: nonexistent'
      );
    });
  });

  describe('healthCheck', () => {
    it('should return qdrant, embeddings, and backward-compatible jina flags', async () => {
      mockFetch.mockResolvedValueOnce({ ok: true } as any);

      const health = await service.healthCheck();

      expect(health).toEqual({
        qdrant: true,
        embeddings: true,
        jina: true,
      });
    });
  });
});
