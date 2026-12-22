import crypto from 'crypto';
import fetch from 'node-fetch';
import { CacheService } from '../../services/cache.service';
import {
  safeFetchExternalUrl,
  SafeUrlError,
} from '../../utils/safe-fetch.util';
import { EmbeddingResult, EmbeddingServiceDependencies } from './types';

const EMBEDDING_DIMENSIONS = 1024;
const SUPPORTED_DATA_URL_RE =
  /^data:image\/(png|jpeg|jpg|webp|gif);base64,[A-Za-z0-9+/=]+$/i;

/**
 * Embedding service using Cohere Embed 5 via OpenRouter's unified embeddings API.
 * Uses `cohere/embed-5-pro` for indexing and `cohere/embed-5-fast` for querying
 * (both share the exact same 1024-dimensional Matryoshka vector space).
 */
export class EmbeddingService {
  private cache: CacheService;
  private apiKey: string;
  private apiUrl: string;
  private indexModel: string;
  private queryModel: string;

  constructor(dependencies: EmbeddingServiceDependencies = {}) {
    this.cache = dependencies.cache || CacheService.getInstance();
    this.apiKey = process.env.OPENROUTER_API_KEY || '';
    this.apiUrl = (
      process.env.OPENROUTER_API_URL || 'https://openrouter.ai/api/v1'
    ).replace(/\/$/, '');
    this.indexModel =
      process.env.OPENROUTER_EMBED_MODEL_INDEX || 'cohere/embed-5-pro';
    this.queryModel =
      process.env.OPENROUTER_EMBED_MODEL_QUERY || 'cohere/embed-5-fast';
  }

  isConfigured(): boolean {
    return !!this.apiKey;
  }

  /**
   * Cohere Embed 5 on OpenRouter requires base64 data URLs for image_url inputs
   * (remote HTTPS URLs return 400). Validates data URLs or fetches remote URLs
   * through SSRF-safe safeFetch.
   */
  private async toImageDataUrl(imageUrl: string): Promise<string> {
    if (imageUrl.startsWith('data:image/')) {
      if (!SUPPORTED_DATA_URL_RE.test(imageUrl)) {
        throw new SafeUrlError(
          'Unsupported image data URL format (use base64 png, jpeg, webp, or gif)'
        );
      }
      return imageUrl;
    }

    const fetched = await safeFetchExternalUrl(imageUrl, {
      timeoutMs: 15_000,
      maxBytes: 10 * 1024 * 1024,
    });

    const rawMime = (fetched.contentType || '')
      .split(';')[0]!
      .trim()
      .toLowerCase();
    const mime = rawMime === 'image/jpg' ? 'image/jpeg' : rawMime;
    if (
      !['image/png', 'image/jpeg', 'image/webp', 'image/gif'].includes(mime)
    ) {
      throw new SafeUrlError(
        `Unsupported image content type: ${rawMime || 'unknown'}`
      );
    }

    return `data:${mime};base64,${fetched.buffer.toString('base64')}`;
  }

  /**
   * Generate embedding from an image URL or base64 data URL.
   * Uses `index` model (cohere/embed-5-pro) when indexing and `query` model
   * (cohere/embed-5-fast) when searching.
   */
  async embedImage(
    imageUrl: string,
    mode: 'index' | 'query' = 'index'
  ): Promise<EmbeddingResult> {
    if (!this.apiKey) {
      throw new Error('OpenRouter API key not configured');
    }

    const model = mode === 'query' ? this.queryModel : this.indexModel;
    const urlHash = crypto.createHash('sha256').update(imageUrl).digest('hex');
    const cacheKey = `embedding:image:${model}:${urlHash}`;

    const cached = await this.cache.get<EmbeddingResult>(cacheKey);
    if (cached) {
      return cached;
    }

    const dataUrl = await this.toImageDataUrl(imageUrl);

    const response = await fetch(`${this.apiUrl}/embeddings`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${this.apiKey}`,
      },
      body: JSON.stringify({
        model,
        dimensions: EMBEDDING_DIMENSIONS,
        encoding_format: 'float',
        input_type: mode === 'query' ? 'search_query' : 'search_document',
        input: [
          {
            content: [
              {
                type: 'image_url',
                image_url: { url: dataUrl },
              },
            ],
          },
        ],
      }),
    });

    if (!response.ok) {
      const errorText = await response.text();
      throw new Error(
        `OpenRouter embedding failed (${response.status}): ${errorText}`
      );
    }

    const data: { data?: Array<{ embedding?: number[] }> } =
      await response.json();
    const vector = data.data?.[0]?.embedding;

    if (!vector || !Array.isArray(vector)) {
      throw new Error('Invalid embedding response from OpenRouter API');
    }

    const result: EmbeddingResult = {
      vector,
      dimensions: vector.length,
    };

    // Cache embedding for 24 hours (deterministic, won't change)
    await this.cache.set(cacheKey, result, 86400);

    return result;
  }

  /**
   * Generate embedding from text query.
   * Uses `query` model (cohere/embed-5-fast), which shares the same vector space
   * as `cohere/embed-5-pro`.
   */
  async embedText(text: string): Promise<EmbeddingResult> {
    if (!this.apiKey) {
      throw new Error('OpenRouter API key not configured');
    }

    const cacheKey = `embedding:text:${this.queryModel}:${text}`;
    const cached = await this.cache.get<EmbeddingResult>(cacheKey);
    if (cached) {
      return cached;
    }

    const response = await fetch(`${this.apiUrl}/embeddings`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${this.apiKey}`,
      },
      body: JSON.stringify({
        model: this.queryModel,
        dimensions: EMBEDDING_DIMENSIONS,
        encoding_format: 'float',
        input_type: 'search_query',
        input: text,
      }),
    });

    if (!response.ok) {
      const errorText = await response.text();
      throw new Error(
        `OpenRouter embedding failed (${response.status}): ${errorText}`
      );
    }

    const data: { data?: Array<{ embedding?: number[] }> } =
      await response.json();
    const vector = data.data?.[0]?.embedding;

    if (!vector || !Array.isArray(vector)) {
      throw new Error('Invalid embedding response from OpenRouter API');
    }

    const result: EmbeddingResult = {
      vector,
      dimensions: vector.length,
    };

    // Cache text embeddings for 1 hour
    await this.cache.set(cacheKey, result, 3600);

    return result;
  }
}
