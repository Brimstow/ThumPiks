import fetch from 'node-fetch';
import type { AbortSignal as NodeFetchAbortSignal } from 'node-fetch/externals';
import dotenv from 'dotenv';
import { z } from 'zod';
import { logger } from '../../utils/logger';
import { getFrontendUrl } from '../../utils/env';

dotenv.config();

// ── OpenRouter API response types ─────────────────────────────────────────────
interface OpenRouterImageContent {
  type?: string;
  text?: string;
  image_url?: { url: string };
  url?: string;
}
interface OpenRouterMessage {
  role?: string;
  content?: string | OpenRouterImageContent[];
  images?: (OpenRouterImageContent | string)[];
}
interface OpenRouterChoice {
  message?: OpenRouterMessage;
  finish_reason?: string;
}
interface OpenRouterChatResponse {
  choices?: OpenRouterChoice[];
  error?: { message?: string };
}
interface OpenRouterModel {
  id: string;
  output_modalities?: string[];
}
interface OpenRouterModelsResponse {
  data?: OpenRouterModel[];
}
interface OpenRouterErrorResponse {
  error?: { message?: string };
}
// ─────────────────────────────────────────────────────────────────────────────

// Timeout configuration (in milliseconds) — per-tool timeouts
// Research-backed: Gemini Flash enhance/remove-bg ~5-15s, Pro inpaint ~10-30s, upscale ~15-45s
const TOOL_TIMEOUT_MS: Record<string, number> = {
  enhance: 30_000, // 30s - Gemini Pro, single image edit
  'remove-bg': 25_000, // 25s - Gemini Pro, simple task
  generate: 45_000, // 45s - Gemini Flash, text-to-image
  inpaint: 60_000, // 60s - Gemini Pro, complex edit with context
  'face-swap': 45_000, // 45s - Seedream, specialized portrait
  upscale: 60_000, // 60s - FLUX/Gemini, detail-heavy 2K/4K
  expand: 45_000, // 45s - outpainting, canvas expansion
  default: 45_000, // 45s fallback
} as const;

// JJ: Per-tool timeout lookup — replaces flat IMAGE_GENERATION_TIMEOUT
const DEFAULT_TIMEOUT_MS = 45_000;
function getToolTimeout(toolType?: string): number {
  if (!toolType) return DEFAULT_TIMEOUT_MS;
  const val = (TOOL_TIMEOUT_MS as Record<string, number>)[toolType];
  return typeof val === 'number' ? val : DEFAULT_TIMEOUT_MS;
}

const MAX_RETRIES = 2;
const RETRY_DELAY = 3000; // 3 seconds

// Detection categories for comprehensive scene decomposition
const VALID_CATEGORIES = [
  'foreground',
  'background',
  'text',
  'logo',
  'decoration',
] as const;
export type DetectionCategory = (typeof VALID_CATEGORIES)[number];

// Native tool definition for object detection via function calling
const DETECT_OBJECTS_TOOL = {
  type: 'function' as const,
  function: {
    name: 'report_detected_objects',
    description:
      'Report all detected visual elements in the image with their bounding boxes.',
    parameters: {
      type: 'object',
      properties: {
        objects: {
          type: 'array',
          items: {
            type: 'object',
            properties: {
              label: {
                type: 'string',
                description:
                  'Descriptive name (1-4 words). For text elements, prefix with "text:" (e.g. "text: SUBSCRIBE")',
              },
              category: {
                type: 'string',
                enum: [
                  'foreground',
                  'background',
                  'text',
                  'logo',
                  'decoration',
                ],
              },
              confidence: {
                type: 'number',
                description: 'Detection confidence 0.0-1.0',
              },
              box_2d: {
                type: 'array',
                items: { type: 'number' },
                minItems: 4,
                maxItems: 4,
                description:
                  'Bounding box [y_min, x_min, y_max, x_max] normalized to 0-1000',
              },
            },
            required: ['label', 'category', 'confidence', 'box_2d'],
          },
        },
      },
      required: ['objects'],
    },
  },
};

/**
 * OpenRouterAIService - AI Service using OpenRouter API
 *
 * OpenRouter supports image generation through models with "image" in their output_modalities.
 * Images are generated via the chat/completions endpoint with modalities: ["image", "text"]
 *
 * Supported Image Models:
 * - google/gemini-2.5-flash-image-preview (Nano Banana - fast, good quality)
 * - google/gemini-3-pro-image-preview (Nano Banana Pro - best quality)
 * - black-forest-labs/flux-pro (FLUX Pro - high quality)
 * - black-forest-labs/flux-dev (FLUX Dev - flexible)
 * - black-forest-labs/flux-schnell (FLUX Schnell - fast, cost-effective)
 * - sourceful/riverflow-v2-standard-preview
 *
 * @see https://openrouter.ai/docs/guides/overview/multimodal/image-generation
 */
export class OpenRouterAIService {
  private apiKey: string;
  private apiUrl: string;
  private defaultImageModel: string;

  // Available image generation models on OpenRouter (updated Dec 2026)
  static readonly IMAGE_MODELS = {
    // Dedicated /api/v1/images frontier models (recommended)
    FLUX_3_1: 'black-forest-labs/flux-3-1-image', // Fast Flash tier (~$0.008–$0.015)
    SEEDREAM_5_5: 'bytedance-seed/seedream-5-5', // Best-value all-rounder (~$0.020)
    MAI_IMAGE_2_7_FLASH: 'microsoft/mai-image-2.7-flash', // #8 Editing Elo (~$0.010)
    MAI_IMAGE_2_7: 'microsoft/mai-image-2.7', // #1 Editing Elo (~$0.035)
    NANO_BANANA_3: 'google/gemini-nano-banana-3', // Frontier Pro tier (~$0.034–$0.046)
    // Legacy chat-completions image models (kept for backwards compatibility)
    NANO_BANANA: 'google/gemini-2.5-flash-image',
    NANO_BANANA_PRO: 'google/gemini-3-pro-image-preview',
    SEEDREAM_4_5: 'bytedance-seed/seedream-4.5',
    FLUX_PRO: 'black-forest-labs/flux-pro',
    FLUX_DEV: 'black-forest-labs/flux-dev',
    FLUX_SCHNELL: 'black-forest-labs/flux-schnell',
    RIVERFLOW_V2_MAX: 'sourceful/riverflow-v2-max-preview',
    RIVERFLOW_V2_STANDARD: 'sourceful/riverflow-v2-standard-preview',
    RIVERFLOW_V2_FAST: 'sourceful/riverflow-v2-fast-preview',
  } as const;

  // Prefixes routed to OpenRouter's Dedicated Image API (POST /api/v1/images)
  private static readonly DEDICATED_IMAGE_PREFIXES = [
    'black-forest-labs/flux-3',
    'bytedance-seed/seedream-5',
    'microsoft/mai-image-',
    'meta/muse-image',
    'qwen/qwen-image-',
    'google/gemini-nano-banana-',
    'openai/gpt-image-2',
    'recraft/recraft-v4',
    'tencent/hy-image-',
    'minimax/minimax-h3-image',
  ] as const;

  static usesDedicatedImagesEndpoint(model: string): boolean {
    return OpenRouterAIService.DEDICATED_IMAGE_PREFIXES.some(prefix =>
      model.startsWith(prefix)
    );
  }

  // Recommended models for each AI tool type
  // These can be overridden via environment variables
  static readonly TOOL_MODELS = {
    // Text-to-image generation
    generate: {
      primary: 'bytedance-seed/seedream-5-5',
      fallback: 'black-forest-labs/flux-3-1-image',
      envVar: 'OPENROUTER_MODEL_GENERATE',
    },
    // Inpainting / editing
    inpaint: {
      primary: 'bytedance-seed/seedream-5-5',
      fallback: 'microsoft/mai-image-2.7-flash',
      envVar: 'OPENROUTER_MODEL_INPAINT',
    },
    // Image enhancement (color, sharpen, denoise, HDR)
    enhance: {
      primary: 'microsoft/mai-image-2.7-flash',
      fallback: 'bytedance-seed/seedream-5-5',
      envVar: 'OPENROUTER_MODEL_ENHANCE',
    },
    // Face swap / multi-reference likeness transfer
    faceSwap: {
      primary: 'bytedance-seed/seedream-5-5',
      fallback: 'google/gemini-nano-banana-3',
      envVar: 'OPENROUTER_MODEL_FACESWAP',
    },
    // Upscaling / high-resolution regeneration
    upscale: {
      primary: 'google/gemini-nano-banana-3',
      fallback: 'bytedance-seed/seedream-5-5',
      envVar: 'OPENROUTER_MODEL_UPSCALE',
    },
    // Object detection (Gemini) - returns JSON with labeled bounding boxes
    // Used by hybrid decompose pipeline alongside Reka Edge
    detect: {
      primary: 'google/gemini-3.1-flash-lite',
      fallback: 'qwen/qwen3.8-flash',
      envVar: 'OPENROUTER_MODEL_DETECT',
    },
    // Object detection (Reka Edge) - uses native Detect: format
    // Best-in-class spatial detection (RefCOCO-A: 93.13), runs parallel with Gemini
    detectReka: {
      primary: 'rekaai/reka-edge',
      fallback: 'rekaai/reka-flash-3',
      envVar: 'OPENROUTER_MODEL_DETECT_REKA',
    },
  } as const;

  // Supported aspect ratios for Gemini models
  static readonly ASPECT_RATIOS = {
    SQUARE: '1:1', // 1024×1024 (default)
    PORTRAIT_2_3: '2:3', // 832×1248
    LANDSCAPE_3_2: '3:2', // 1248×832
    PORTRAIT_3_4: '3:4', // 864×1184
    LANDSCAPE_4_3: '4:3', // 1184×864
    PORTRAIT_4_5: '4:5', // 896×1152
    LANDSCAPE_5_4: '5:4', // 1152×896
    PORTRAIT_9_16: '9:16', // 768×1344
    LANDSCAPE_16_9: '16:9', // 1344×768 (good for thumbnails)
    ULTRAWIDE: '21:9', // 1536×672
  } as const;

  constructor() {
    this.apiKey = process.env.OPENROUTER_API_KEY || '';
    this.apiUrl =
      process.env.OPENROUTER_API_URL || 'https://openrouter.ai/api/v1';
    // Default to Seedream 5.5 for best quality/cost balance
    this.defaultImageModel =
      process.env.OPENROUTER_IMAGE_MODEL ||
      OpenRouterAIService.IMAGE_MODELS.SEEDREAM_5_5;

    if (!this.apiKey) {
      logger.warn(
        'OPENROUTER_API_KEY not found in environment variables. OpenRouter AI features will not work.'
      );
    }
  }

  /**
   * Single-reference surgical image editing bypassing applyStyle() so models
   * perform pixel-faithful attribute edits instead of full stylized re-renders.
   */
  async editImage(
    imageOrImages: string | string[],
    prompt: string,
    options?: {
      model?: string | undefined;
      aspectRatio?: string | undefined;
      imageSize?: '1K' | '2K' | '4K' | undefined;
      toolType?: string | undefined;
    }
  ): Promise<string[]> {
    if (!this.apiKey) {
      throw new Error('OpenRouter API key not configured');
    }
    const rawList = Array.isArray(imageOrImages)
      ? imageOrImages
      : [imageOrImages];
    if (rawList.length === 0) {
      throw new Error('Source image is required');
    }
    if (rawList.length > 4) {
      throw new Error('At most 4 reference images are supported for editImage');
    }
    for (const img of rawList) {
      if (typeof img !== 'string' || img.trim().length === 0) {
        throw new Error('Each source image must be a non-empty string');
      }
      const trimmed = img.trim();
      if (trimmed.startsWith('http://')) {
        throw new Error('Plain http:// source image URLs are not permitted');
      }
      if (trimmed.startsWith('data:') && !trimmed.startsWith('data:image/')) {
        throw new Error('Only image data URIs are permitted for editImage');
      }
    }
    if (!prompt || prompt.trim().length === 0) {
      throw new Error('Prompt is required');
    }
    const model = options?.model ?? this.defaultImageModel;
    return this.callImageAPIWithImage(
      rawList,
      prompt,
      model,
      options?.aspectRatio ?? '1:1',
      options?.imageSize ?? '1K',
      options?.toolType
    );
  }

  /**
   * Generate images using OpenRouter API
   *
   * @param prompt Text prompt for image generation
   * @param model Specific model to use (must support image output)
   * @param style Style of the image (bold, minimalist, dramatic, cinematic, professional, creative, gaming)
   * @param options Optional generation overrides (reference images, text-free plate mode, aspect/size)
   * @returns Array of image URLs (base64 data URLs)
   */
  async generateImages(
    prompt: string,
    model: string = this.defaultImageModel,
    style: string = 'default',
    options?: {
      referenceImages?: string[] | undefined;
      textFree?: boolean | undefined;
      aspectRatio?: string | undefined;
      imageSize?: '1K' | '2K' | '4K' | undefined;
    }
  ): Promise<string[]> {
    if (!this.apiKey) {
      throw new Error('OpenRouter API key not configured');
    }

    if (!prompt || prompt.trim().length === 0) {
      throw new Error('Prompt is required');
    }

    // Apply style modifications to prompt
    const styledPrompt = this.applyStyle(prompt, style, {
      textFree: options?.textFree,
    });

    // Use 16:9 aspect ratio for thumbnails by default
    const aspectRatio =
      options?.aspectRatio || OpenRouterAIService.ASPECT_RATIOS.LANDSCAPE_16_9;

    const refs = options?.referenceImages?.filter(Boolean);
    if (refs && refs.length > 0) {
      if (OpenRouterAIService.usesDedicatedImagesEndpoint(model)) {
        return await this.executeDedicatedImageRequest(
          styledPrompt,
          model,
          aspectRatio,
          options?.imageSize,
          refs,
          'generate'
        );
      }
      return await this.callImageAPIWithMultipleImages(
        refs,
        styledPrompt,
        model,
        'generate',
        aspectRatio,
        options?.imageSize
      );
    }

    return await this.callImageAPI(
      styledPrompt,
      model,
      aspectRatio,
      options?.imageSize,
      'generate'
    );
  }

  /**
   * Generate images with specific model and options
   *
   * @param prompt Text prompt for image generation
   * @param model Model to use
   * @param aspectRatio Aspect ratio (for Gemini models)
   * @param imageSize Image size: '1K', '2K', or '4K' (for Gemini models)
   * @param style Style to apply
   * @returns Array of image URLs
   */
  async generateWithOptions(
    prompt: string,
    model: string,
    aspectRatio: string = '16:9',
    imageSize: '1K' | '2K' | '4K' = '1K',
    style: string = 'default'
  ): Promise<string[]> {
    if (!this.apiKey) {
      throw new Error('OpenRouter API key not configured');
    }

    const styledPrompt = this.applyStyle(prompt, style);
    return await this.callImageAPI(
      styledPrompt,
      model,
      aspectRatio,
      imageSize,
      'generate'
    );
  }

  /**
   * Apply style modifications to prompt for OpenRouter image models
   */
  private applyStyle(
    prompt: string,
    style: string,
    options?: { textFree?: boolean | undefined }
  ): string {
    const textFree = Boolean(options?.textFree);
    const suffix = textFree
      ? ' No text, no letters, no numbers, no readable UI labels, no captions, no watermark.'
      : '';
    switch (style.toLowerCase()) {
      case 'bold':
        return `Generate an image: Bold, eye-catching design with high contrast and vibrant colors. ${prompt}. Make it visually striking with a clear focal point.${suffix}`;
      case 'minimalist':
        return `Generate an image: Minimalist design with clean lines and simple elements. ${prompt}. Keep it elegant and uncluttered.${suffix}`;
      case 'dramatic':
        return `Generate an image: Dramatic style with strong lighting and high contrast. ${prompt}. Give it a cinematic, impactful feel.${suffix}`;
      case 'cinematic':
        return `Generate an image: Cinematic style with movie poster quality, professional photography, dramatic composition and lighting. ${prompt}. Make it look like a high-budget film frame.${suffix}`;
      case 'professional':
        return `Generate an image: Professional, corporate style with clean design, business-like aesthetic, trustworthy and polished look. ${prompt}. Keep it sophisticated and credible.${suffix}`;
      case 'creative':
        return `Generate an image: Creative, artistic style with unique perspective, artistic flair and imaginative design. ${prompt}. Make it eye-catching with creative visual elements.${suffix}`;
      case 'gaming':
        return `Generate an image: Gaming-style with energetic, action-packed visuals, vibrant neon colors and gaming aesthetic. ${prompt}. Make it exciting and dynamic like a game thumbnail.${suffix}`;
      case 'thumbnail':
        return textFree
          ? `Generate a YouTube thumbnail background plate: ${prompt}. Make it eye-catching with bold colors and high contrast, leaving clean negative space.${suffix}`
          : `Generate a YouTube thumbnail image: ${prompt}. Make it eye-catching with bold colors, high contrast, clear text, suitable for a video thumbnail.`;
      default:
        return `Generate an image: ${prompt}${suffix}`;
    }
  }

  /**
   * Call the OpenRouter API for image generation
   *
   * @param prompt The styled prompt
   * @param model The model to use
   * @param aspectRatio Aspect ratio for the image
   * @param imageSize Image size (Gemini only)
   * @returns Array of image URLs
   */
  private async callImageAPI(
    prompt: string,
    model: string,
    aspectRatio: string = '16:9',
    imageSize?: '1K' | '2K' | '4K',
    toolType?: string
  ): Promise<string[]> {
    let lastError: Error | null = null;

    // Retry loop for resilience
    for (let attempt = 0; attempt <= MAX_RETRIES; attempt++) {
      try {
        if (attempt > 0) {
          logger.info(`OpenRouter: Retry attempt ${attempt}/${MAX_RETRIES}`, {
            service: 'openrouter',
          });
          await new Promise(resolve => setTimeout(resolve, RETRY_DELAY));
        }

        return await this.executeImageRequest(
          prompt,
          model,
          aspectRatio,
          imageSize,
          toolType
        );
      } catch (error) {
        lastError = error instanceof Error ? error : new Error(String(error));

        // Don't retry on certain errors
        const noRetryErrors = [
          'API key',
          'credits',
          'Invalid',
          '400',
          '401',
          '402',
        ];
        if (noRetryErrors.some(e => lastError!.message.includes(e))) {
          throw lastError;
        }

        logger.warn('OpenRouter attempt failed', {
          attempt: attempt + 1,
          error: lastError.message,
        });
      }
    }

    throw lastError || new Error('Image generation failed after retries');
  }

  /**
   * Call OpenRouter's Dedicated Image API (POST /api/v1/images).
   * Used by FLUX 3.1, Seedream 5.x, MAI-Image 2.7, Nano Banana 3, Qwen Image 3, etc.
   */
  private async executeDedicatedImageRequest(
    prompt: string,
    model: string,
    aspectRatio: string = '16:9',
    imageSize?: '1K' | '2K' | '4K',
    referenceImages?: string[],
    toolType?: string
  ): Promise<string[]> {
    const timeout = getToolTimeout(toolType);
    const controller = new AbortController();
    const timeoutId = setTimeout(() => controller.abort(), timeout);

    try {
      const requestBody: Record<string, unknown> = {
        model,
        prompt,
        aspect_ratio: aspectRatio,
      };

      // MAI-Image models do not expose a resolution parameter
      const supportsResolution = !model.startsWith('microsoft/mai-image-');
      if (supportsResolution && imageSize) {
        // Seedream 5.5 caps resolution at 2K on OpenRouter
        const clampedSize =
          model.startsWith('bytedance-seed/seedream-5-5') && imageSize === '4K'
            ? '2K'
            : imageSize;
        requestBody.resolution = clampedSize;
      }

      // FLUX 3.1 supports quality: 'low' | 'high'; use 'low' for Flash generation cost control
      if (
        model.startsWith('black-forest-labs/flux-3-1-image') &&
        toolType === 'generate' &&
        (!imageSize || imageSize === '1K')
      ) {
        requestBody.quality = 'low';
      }

      if (referenceImages && referenceImages.length > 0) {
        requestBody.input_references = referenceImages.map(img => {
          const url =
            img.startsWith('data:') ||
            img.startsWith('http://') ||
            img.startsWith('https://')
              ? img
              : `data:image/png;base64,${img}`;
          return {
            type: 'image_url',
            image_url: { url },
          };
        });
      }

      const response = await fetch(`${this.apiUrl}/images`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${this.apiKey}`,
          'HTTP-Referer': getFrontendUrl(),
          'X-Title': 'ThumPiks Canvas Editor',
        },
        body: JSON.stringify(requestBody),
        signal: controller.signal as unknown as NodeFetchAbortSignal,
      });

      clearTimeout(timeoutId);

      if (!response.ok) {
        const errorText = await response.text();
        let errorData: OpenRouterErrorResponse = {};
        try {
          errorData = JSON.parse(errorText);
        } catch {
          // Not JSON
        }
        if (response.status === 401) {
          throw new Error('OpenRouter API key is invalid or expired');
        }
        if (response.status === 402) {
          throw new Error(
            'OpenRouter: Insufficient credits or payment required'
          );
        }
        if (response.status === 429) {
          const retryAfter: string | null | undefined =
            response.headers?.get?.('Retry-After');
          const retryAfterSec = retryAfter ? parseInt(retryAfter, 10) : NaN;
          const waitHint = !isNaN(retryAfterSec)
            ? ` Retry after ${retryAfterSec}s.`
            : '';
          throw new Error(
            `OpenRouter rate limit exceeded.${waitHint} Please try again later.`
          );
        }
        const errorMsg = errorData.error?.message || errorText;
        throw new Error(
          `OpenRouter API error (${response.status}): ${errorMsg}`
        );
      }

      const data = (await response.json()) as {
        data?: Array<{ b64_json?: string; media_type?: string; url?: string }>;
        usage?: { cost?: number };
      };

      if (data.usage?.cost !== undefined) {
        logger.info('OpenRouter /images usage cost', {
          model,
          toolType: toolType || 'generate',
          costUsd: data.usage.cost,
        });
      }

      const items = data.data;
      if (!Array.isArray(items) || items.length === 0) {
        throw new Error('No images returned from OpenRouter /images API');
      }

      const images: string[] = [];
      for (const item of items) {
        if (item.b64_json) {
          const mediaType = item.media_type || 'image/png';
          images.push(`data:${mediaType};base64,${item.b64_json}`);
        } else if (item.url) {
          images.push(item.url);
        }
      }

      if (images.length === 0) {
        throw new Error(
          'No image payloads found in OpenRouter /images response'
        );
      }

      return images;
    } catch (error) {
      clearTimeout(timeoutId);

      if (error instanceof Error && error.name === 'AbortError') {
        throw new Error(
          `OpenRouter: Request timed out after ${timeout / 1000}s. Image generation may take longer - please try again.`
        );
      }
      if (error instanceof Error && error.message.startsWith('OpenRouter')) {
        throw error;
      }
      throw new Error(
        `OpenRouter AI generation failed: ${error instanceof Error ? error.message : String(error)}`
      );
    }
  }

  /**
   * Execute a single image generation request with timeout
   */
  private async executeImageRequest(
    prompt: string,
    model: string,
    aspectRatio: string = '16:9',
    imageSize?: '1K' | '2K' | '4K',
    toolType?: string
  ): Promise<string[]> {
    if (OpenRouterAIService.usesDedicatedImagesEndpoint(model)) {
      return this.executeDedicatedImageRequest(
        prompt,
        model,
        aspectRatio,
        imageSize,
        undefined,
        toolType
      );
    }

    // JJ: Per-tool timeout instead of flat 120s
    const timeout = getToolTimeout(toolType);
    const controller = new AbortController();
    const timeoutId = setTimeout(() => controller.abort(), timeout);

    try {
      // Build request body
      const requestBody: Record<string, unknown> = {
        model: model,
        messages: [
          {
            role: 'user',
            content: prompt,
          },
        ],
        stream: false,
      };

      // Add modalities based on model type
      // FLUX models: image-only output, use ["image"]
      // Gemini/GPT: text+image output, use ["image", "text"]
      if (model.includes('flux')) {
        requestBody.modalities = ['image'];
      } else if (
        model.includes('gemini') ||
        model.includes('google/') ||
        model.includes('gpt-')
      ) {
        requestBody.modalities = ['image', 'text'];
      }

      // Add image_config for Gemini models
      if (model.includes('gemini') || model.includes('google/')) {
        const imageConfig: Record<string, unknown> = {
          aspect_ratio: aspectRatio,
        };
        if (imageSize) {
          imageConfig.image_size = imageSize;
        }
        requestBody.image_config = imageConfig;
      }

      const response = await fetch(`${this.apiUrl}/chat/completions`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${this.apiKey}`,
          'HTTP-Referer': getFrontendUrl(),
          'X-Title': 'ThumPiks Canvas Editor',
        },
        body: JSON.stringify(requestBody),
        signal: controller.signal as unknown as NodeFetchAbortSignal, // Cast for node-fetch compatibility
      });

      // Clear timeout on successful response
      clearTimeout(timeoutId);

      if (!response.ok) {
        const errorText = await response.text();
        let errorData: OpenRouterErrorResponse = {};
        try {
          errorData = JSON.parse(errorText);
        } catch {
          // Not JSON
        }

        // Handle specific error codes
        if (response.status === 401) {
          throw new Error('OpenRouter API key is invalid or expired');
        }
        if (response.status === 402) {
          throw new Error(
            'OpenRouter: Insufficient credits or payment required'
          );
        }
        if (response.status === 429) {
          // JJ: Parse Retry-After header for smarter backoff
          const retryAfter: string | null | undefined =
            response.headers?.get?.('Retry-After');
          const retryAfterSec = retryAfter ? parseInt(retryAfter, 10) : NaN;
          const waitHint = !isNaN(retryAfterSec)
            ? ` Retry after ${retryAfterSec}s.`
            : '';
          throw new Error(
            `OpenRouter rate limit exceeded.${waitHint} Please try again later.`
          );
        }
        if (response.status === 400) {
          // Check if it's a model-specific error
          const errorMsg = errorData.error?.message || errorText;
          if (
            errorMsg.includes('modalities') ||
            errorMsg.includes('image') ||
            errorMsg.includes('not support')
          ) {
            throw new Error(
              `Model '${model}' may not support image generation. Try: ${Object.values(OpenRouterAIService.IMAGE_MODELS).join(', ')}`
            );
          }
          throw new Error(
            errorMsg || 'Bad request - check model and parameters'
          );
        }

        throw new Error(
          errorData.error?.message ||
            `OpenRouter API error (${response.status}): ${response.statusText}`
        );
      }

      const data = (await response.json()) as OpenRouterChatResponse;

      // Extract images from OpenRouter response
      return this.extractImagesFromResponse(data);
    } catch (error) {
      // Always clear timeout
      clearTimeout(timeoutId);

      // Handle abort/timeout specifically
      if (error instanceof Error && error.name === 'AbortError') {
        throw new Error(
          `OpenRouter: Request timed out after ${timeout / 1000}s. Image generation may take longer - please try again.`
        );
      }

      if (error instanceof Error) {
        // Re-throw if already formatted
        if (error.message.startsWith('OpenRouter')) {
          throw error;
        }
        throw new Error(`OpenRouter AI generation failed: ${error.message}`);
      }
      throw new Error(`OpenRouter AI generation failed: ${String(error)}`);
    }
  }

  /**
   * Extract images from OpenRouter response
   *
   * Response format:
   * {
   *   choices: [{
   *     message: {
   *       role: "assistant",
   *       content: "...",
   *       images: [{
   *         type: "image_url",
   *         image_url: { url: "data:image/png;base64,..." }
   *       }]
   *     }
   *   }]
   * }
   *
   * @param data The API response data
   * @returns Array of image URLs
   */
  private extractImagesFromResponse(data: OpenRouterChatResponse): string[] {
    const images: string[] = [];

    if (!data.choices || !Array.isArray(data.choices)) {
      throw new Error('Invalid response format - no choices array');
    }

    for (const choice of data.choices) {
      const message = choice.message;
      if (!message) continue;

      // Primary format: images array in message
      if (message.images && Array.isArray(message.images)) {
        for (const img of message.images) {
          // Direct base64 data (some APIs return plain string)
          if (typeof img === 'string') {
            if (img.startsWith('data:image')) images.push(img);
          }
          // Format: { type: "image_url", image_url: { url: "data:..." } }
          else if (img.image_url?.url) {
            images.push(img.image_url.url);
          }
          // Alternative format: { url: "data:..." }
          else if (img.url) {
            images.push(img.url);
          }
        }
      }

      // Fallback: check content for embedded images
      if (typeof message.content === 'string') {
        // Check for base64 images in content
        const base64Matches = message.content.match(
          /data:image\/[^;]+;base64,[A-Za-z0-9+/=]+/g
        );
        if (base64Matches) {
          images.push(...base64Matches);
        }
      }

      // Fallback: content as array (multimodal format)
      if (Array.isArray(message.content)) {
        for (const part of message.content) {
          if (part.type === 'image_url' && part.image_url?.url) {
            images.push(part.image_url.url);
          } else if (part.type === 'image' && part.url) {
            images.push(part.url);
          }
        }
      }
    }

    if (images.length === 0) {
      throw new Error(
        'No images found in response. The model may not have generated an image. ' +
          'Ensure the model supports image output and modalities includes "image".'
      );
    }

    return images;
  }

  /**
   * List available image generation models on OpenRouter
   * Fetches models and filters for those with image output capability
   *
   * @returns Array of model IDs that support image generation
   */
  async listImageModels(): Promise<string[]> {
    if (!this.apiKey) {
      throw new Error('OpenRouter API key not configured');
    }

    try {
      const response = await fetch(`${this.apiUrl}/models`, {
        method: 'GET',
        headers: {
          Authorization: `Bearer ${this.apiKey}`,
        },
      });

      if (!response.ok) {
        throw new Error(`Failed to fetch models (${response.status})`);
      }

      const data = (await response.json()) as OpenRouterModelsResponse;

      if (data.data && Array.isArray(data.data)) {
        // Filter for models with image output capability
        return data.data
          .filter((model: OpenRouterModel) => {
            const outputModalities = model.output_modalities || [];
            return outputModalities.includes('image');
          })
          .map((model: OpenRouterModel) => model.id);
      }

      return [];
    } catch (error) {
      logger.error(
        'Failed to list OpenRouter image models',
        error instanceof Error ? error : new Error(String(error))
      );
      // Return known image models as fallback
      return Object.values(OpenRouterAIService.IMAGE_MODELS);
    }
  }

  /**
   * List all available models on OpenRouter
   * @returns Array of all available model IDs
   */
  async listModels(): Promise<string[]> {
    if (!this.apiKey) {
      throw new Error('OpenRouter API key not configured');
    }

    try {
      const response = await fetch(`${this.apiUrl}/models`, {
        method: 'GET',
        headers: {
          Authorization: `Bearer ${this.apiKey}`,
        },
      });

      if (!response.ok) {
        throw new Error(`Failed to fetch models (${response.status})`);
      }

      const data = (await response.json()) as OpenRouterModelsResponse;

      if (data.data && Array.isArray(data.data)) {
        return data.data.map((model: OpenRouterModel) => model.id);
      }

      return [];
    } catch (error) {
      logger.error(
        'Failed to list OpenRouter models',
        error instanceof Error ? error : new Error(String(error))
      );
      return [];
    }
  }

  /**
   * Get available image models (static list)
   * @returns Array of known image model identifiers
   */
  getAvailableImageModels(): string[] {
    return Object.values(OpenRouterAIService.IMAGE_MODELS);
  }

  /**
   * Get the best model for a specific AI tool type
   * Checks environment variables first, then uses recommended defaults
   *
   * @param toolType The type of AI tool (generate, inpaint, faceSwap, upscale)
   * @param useFallback Whether to use the fallback model instead of primary
   * @returns The model ID to use
   */
  getModelForTool(
    toolType: keyof typeof OpenRouterAIService.TOOL_MODELS,
    useFallback: boolean = false
  ): string {
    const toolConfig = OpenRouterAIService.TOOL_MODELS[toolType];
    if (!toolConfig) {
      // Unknown tool type, return default image model
      return this.defaultImageModel;
    }

    // Check for environment variable override
    const envModel = process.env[toolConfig.envVar];
    if (envModel) {
      return envModel;
    }

    // Return primary or fallback based on preference
    return useFallback ? toolConfig.fallback : toolConfig.primary;
  }

  /**
   * Get all tool model configurations
   * @returns Object with model configs for each tool type
   */
  getToolModelConfigs(): typeof OpenRouterAIService.TOOL_MODELS {
    return OpenRouterAIService.TOOL_MODELS;
  }

  /**
   * Inpaint (edit) an image by providing a mask and prompt
   * Uses the inpaint-optimized model
   *
   * @param imageBase64 Base64-encoded source image
   * @param maskBase64 Base64-encoded mask (white = edit area)
   * @param prompt Description of what to fill in the masked area
   * @returns Array of image URLs
   */
  async inpaintImage(
    imageBase64: string,
    _maskBase64: string, // Reserved for future mask-based inpainting
    prompt: string,
    modelOverride?: string
  ): Promise<string[]> {
    if (!this.apiKey) {
      throw new Error('OpenRouter API key not configured');
    }

    const model = modelOverride || this.getModelForTool('inpaint');
    const fullPrompt = `Edit this image. Apply a mask and modify the masked region as follows: ${prompt}. Preserve the unmasked areas exactly as they are.`;

    // Send image with prompt for inpainting
    return await this.callImageAPIWithImage(
      imageBase64,
      fullPrompt,
      model,
      '16:9',
      undefined,
      'inpaint'
    );
  }

  /**
   * Face swap - replace a face in an image with another face
   * Uses ByteDance Seedream 4.5 - specifically designed for portrait and face swap operations
   *
   * @param sourceImageBase64 Base64-encoded source image (contains the face to keep)
   * @param targetImageBase64 Base64-encoded target image (where face will be placed)
   * @param prompt Additional instructions for the swap
   * @returns Array of image URLs
   */
  async faceSwapImage(
    sourceImageBase64: string,
    targetImageBase64: string,
    prompt: string = '',
    modelOverride?: string
  ): Promise<string[]> {
    if (!this.apiKey) {
      throw new Error('OpenRouter API key not configured');
    }

    const model = modelOverride || this.getModelForTool('faceSwap');
    const fullPrompt =
      `Perform a face swap. Take the face from the first image and seamlessly blend it onto the person in the second image. Maintain natural lighting, skin tone matching, and preserve the expression. ${prompt}`.trim();

    // Send both images for face swap
    return await this.callImageAPIWithMultipleImages(
      [sourceImageBase64, targetImageBase64],
      fullPrompt,
      model,
      'face-swap'
    );
  }

  /**
   * Upscale an image to higher resolution
   * Uses FLUX.2 Max for best detail preservation
   *
   * @param imageBase64 Base64-encoded source image
   * @param scale Scale factor (2x, 4x)
   * @returns Array of image URLs
   */
  async upscaleImage(
    imageBase64: string,
    scale: '2x' | '4x' = '2x',
    modelOverride?: string
  ): Promise<string[]> {
    if (!this.apiKey) {
      throw new Error('OpenRouter API key not configured');
    }

    const model = modelOverride || this.getModelForTool('upscale');
    const imageSize = scale === '4x' ? '4K' : '2K';
    const fullPrompt = `Upscale this image to ${scale} resolution. Enhance details, sharpen edges, reduce artifacts, and improve overall quality while maintaining the original composition and style.`;

    // Gemini models support image_size for higher resolution output
    return await this.callImageAPIWithImage(
      imageBase64,
      fullPrompt,
      model,
      '16:9',
      imageSize,
      'upscale'
    );
  }

  /**
   * Remove background from an image
   * Creates a transparent or solid color background
   *
   * @param imageBase64 Base64-encoded source image
   * @param backgroundColor Background to apply ('transparent', 'white', 'black', or hex color)
   * @returns Array of image URLs
   */
  async removeBackground(
    imageBase64: string,
    backgroundColor: string = 'transparent'
  ): Promise<string[]> {
    if (!this.apiKey) {
      throw new Error('OpenRouter API key not configured');
    }

    const model = this.getModelForTool('inpaint'); // Inpaint model works well for this
    const bgDesc =
      backgroundColor === 'transparent'
        ? 'a completely transparent background (PNG with alpha channel)'
        : `a solid ${backgroundColor} background`;
    const fullPrompt = `Remove the background from this image. Keep only the main subject(s) in the foreground with ${bgDesc}. Preserve fine details like hair edges and semi-transparent elements.`;

    return await this.callImageAPIWithImage(
      imageBase64,
      fullPrompt,
      model,
      '16:9',
      undefined,
      'remove-bg'
    );
  }

  /**
   * Enhance image quality (color correction, sharpening, noise reduction)
   *
   * @param imageBase64 Base64-encoded source image
   * @param enhancementType Type of enhancement to apply
   * @returns Array of image URLs
   */
  async enhanceImage(
    imageBase64: string,
    enhancementType: 'auto' | 'color' | 'sharpen' | 'denoise' | 'hdr' = 'auto'
  ): Promise<string[]> {
    if (!this.apiKey) {
      throw new Error('OpenRouter API key not configured');
    }

    const model = this.getModelForTool('enhance');

    let enhancementDesc: string;
    switch (enhancementType) {
      case 'color':
        enhancementDesc =
          'Enhance the colors: improve saturation, correct white balance, and make colors more vibrant while keeping them natural.';
        break;
      case 'sharpen':
        enhancementDesc =
          'Sharpen the image: enhance edges and fine details without introducing artifacts or halos.';
        break;
      case 'denoise':
        enhancementDesc =
          'Remove noise and grain from the image while preserving important details and textures.';
        break;
      case 'hdr':
        enhancementDesc =
          'Apply HDR-style enhancement: expand dynamic range, bring out shadow details, and control highlights.';
        break;
      default:
        enhancementDesc =
          'Automatically enhance this image: improve colors, sharpness, reduce noise, and optimize overall quality.';
    }

    const fullPrompt = `${enhancementDesc} Maintain the original composition and style.`;

    return await this.callImageAPIWithImage(
      imageBase64,
      fullPrompt,
      model,
      '16:9',
      undefined,
      'enhance'
    );
  }

  // ===========================================================================
  // DETECTION HELPERS
  // ===========================================================================

  /** Compute Intersection-over-Union for two bounding boxes. */
  private static computeIoU(
    a: { yMin: number; xMin: number; yMax: number; xMax: number },
    b: { yMin: number; xMin: number; yMax: number; xMax: number }
  ): number {
    const interYMin = Math.max(a.yMin, b.yMin);
    const interXMin = Math.max(a.xMin, b.xMin);
    const interYMax = Math.min(a.yMax, b.yMax);
    const interXMax = Math.min(a.xMax, b.xMax);
    const interArea =
      Math.max(0, interYMax - interYMin) * Math.max(0, interXMax - interXMin);
    const aArea = (a.yMax - a.yMin) * (a.xMax - a.xMin);
    const bArea = (b.yMax - b.yMin) * (b.xMax - b.xMin);
    const unionArea = aArea + bArea - interArea;
    return unionArea > 0 ? interArea / unionArea : 0;
  }

  /** Remove detections with >70% bbox overlap, keeping earlier (higher-priority) entries. */
  private static deduplicateDetections(
    detections: Array<{
      label: string;
      category: DetectionCategory;
      confidence: number;
      bbox: { yMin: number; xMin: number; yMax: number; xMax: number };
    }>,
    iouThreshold: number = 0.7
  ): Array<{
    label: string;
    category: DetectionCategory;
    confidence: number;
    bbox: { yMin: number; xMin: number; yMax: number; xMax: number };
  }> {
    return detections.filter((a, i) => {
      for (let j = 0; j < i; j++) {
        if (
          OpenRouterAIService.computeIoU(a.bbox, detections[j]!.bbox) >
          iouThreshold
        )
          return false;
      }
      return true;
    });
  }

  // ===========================================================================
  // OBJECT DETECTION - Detect objects with labeled bounding boxes
  // ===========================================================================

  /**
   * Detect objects in an image using native function calling (Gemini).
   * Returns semantic labels and bounding boxes for each detected object.
   * Used by the hybrid decompose pipeline.
   *
   * @param imageBase64 Base64-encoded image to analyze
   * @param maxObjects Maximum number of objects to detect
   * @returns Array of detected objects with labels and bounding boxes, or empty array on failure
   */
  async detectObjects(
    imageBase64: string,
    maxObjects: number = 14
  ): Promise<
    Array<{
      label: string;
      category: DetectionCategory;
      confidence: number;
      bbox: { yMin: number; xMin: number; yMax: number; xMax: number };
    }>
  > {
    if (!this.apiKey) {
      logger.warn('[detectObjects] OpenRouter API key not configured');
      return [];
    }

    const model = this.getModelForTool('detect');
    const imageUrl = imageBase64.startsWith('data:image')
      ? imageBase64
      : `data:image/png;base64,${imageBase64}`;

    const systemPrompt = `You are a comprehensive visual element detection model. Analyze the image and identify ALL visible elements across these categories:

FOREGROUND — Main subjects: people, animals, vehicles, products, furniture
BACKGROUND — Scene regions: sky, mountains, ground, floor, water, walls, horizon
TEXT — Any rendered text: titles, captions, subtitles, watermarks, labels, timestamps
LOGO — Brand marks: YouTube play button, channel logos, product logos, social icons
DECORATION — Visual embellishments: arrows, borders, frames, shapes, lines, circles, stars, emoji

Rules:
- Detect up to ${maxObjects} elements across ALL categories
- Include at least one background region if visible
- For text elements, include the readable content in the label prefixed with "text:" (e.g. "text: SUBSCRIBE")
- Each distinct text block is a separate detection
- Merge overlapping detections of the same element
- Order by visual importance: foreground first, then text, logos, backgrounds last
- Call report_detected_objects with your results`;

    const controller = new AbortController();
    const timeoutId = setTimeout(() => controller.abort(), 30000);

    try {
      const requestBody: Record<string, unknown> = {
        model,
        messages: [
          { role: 'system', content: systemPrompt },
          {
            role: 'user',
            content: [
              { type: 'image_url', image_url: { url: imageUrl } },
              {
                type: 'text',
                text: `Detect all visual elements in this image — foreground subjects, background regions, text overlays, logos, and decorations (up to ${maxObjects}). Call report_detected_objects with the results.`,
              },
            ],
          },
        ],
        tools: [DETECT_OBJECTS_TOOL],
        tool_choice: {
          type: 'function',
          function: { name: 'report_detected_objects' },
        },
        stream: false,
      };

      const response = await fetch(`${this.apiUrl}/chat/completions`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${this.apiKey}`,
          'HTTP-Referer': getFrontendUrl(),
          'X-Title': 'ThumPiks Canvas Editor',
        },
        body: JSON.stringify(requestBody),
        signal: controller.signal as unknown as NodeFetchAbortSignal,
      });

      clearTimeout(timeoutId);

      if (!response.ok) {
        const errorText = await response.text();
        logger.warn('[detectObjects] API error', {
          status: response.status,
          model,
          errorPreview: errorText.slice(0, 500),
        });
        return [];
      }

      const data = (await response.json()) as OpenRouterChatResponse & {
        choices?: Array<
          OpenRouterChoice & {
            message?: OpenRouterMessage & {
              tool_calls?: Array<{ function: { arguments: string | unknown } }>;
            };
          }
        >;
      };
      const toolCalls = data.choices?.[0]?.message?.tool_calls;

      if (!Array.isArray(toolCalls) || toolCalls.length === 0) {
        // Fallback: try to parse text content as JSON (in case model ignores tool_choice)
        const rawContent =
          (data.choices?.[0]?.message?.content as string) || '';
        logger.warn(
          '[detectObjects] No tool_calls in response, attempting text fallback',
          { contentPreview: rawContent.slice(0, 300) }
        );
        return this.parseDetectionFallback(rawContent);
      }

      const toolCall = toolCalls[0];
      if (!toolCall) {
        return this.parseDetectionFallback(
          (data.choices?.[0]?.message?.content as string) || ''
        );
      }
      let args: Record<string, unknown>;
      try {
        args =
          typeof toolCall.function.arguments === 'string'
            ? JSON.parse(toolCall.function.arguments)
            : toolCall.function.arguments;
      } catch {
        logger.warn('[detectObjects] Failed to parse tool_call arguments', {
          raw: String(toolCall.function?.arguments).slice(0, 500),
        });
        return [];
      }

      const objects = Array.isArray(args.objects) ? args.objects : [];
      const results: Array<{
        label: string;
        category: DetectionCategory;
        confidence: number;
        bbox: { yMin: number; xMin: number; yMax: number; xMax: number };
      }> = [];

      for (const item of objects) {
        const label = typeof item.label === 'string' ? item.label : '';
        if (!label) continue;

        const box = item.box_2d;
        if (
          !Array.isArray(box) ||
          box.length !== 4 ||
          !box.every((v: unknown) => typeof v === 'number')
        )
          continue;

        const [yMin, xMin, yMax, xMax] = box as [
          number,
          number,
          number,
          number,
        ];

        const category: DetectionCategory =
          typeof item.category === 'string' &&
          (VALID_CATEGORIES as readonly string[]).includes(item.category)
            ? (item.category as DetectionCategory)
            : 'foreground';

        const confidence: number =
          typeof item.confidence === 'number' &&
          item.confidence >= 0 &&
          item.confidence <= 1
            ? item.confidence
            : 0.5;

        results.push({
          label,
          category,
          confidence,
          bbox: { yMin, xMin, yMax, xMax },
        });
      }

      const deduped = OpenRouterAIService.deduplicateDetections(results);
      logger.info(
        '[detectObjects] Parsed detection results (native tool calling)',
        {
          raw: results.length,
          deduped: deduped.length,
          elements: deduped.map(r => `${r.label} [${r.category}]`),
        }
      );
      return deduped;
    } catch (error) {
      clearTimeout(timeoutId);
      logger.warn('[detectObjects] Detection failed', {
        error: error instanceof Error ? error.message : String(error),
      });
      return [];
    }
  }

  /**
   * Lightweight fallback parser for when the model ignores tool_choice
   * and returns detection results as plain text/JSON instead.
   */
  private parseDetectionFallback(rawContent: string): Array<{
    label: string;
    category: DetectionCategory;
    confidence: number;
    bbox: { yMin: number; xMin: number; yMax: number; xMax: number };
  }> {
    let content = rawContent.trim();
    if (!content) return [];

    // Strip markdown code fences if present
    if (content.startsWith('```')) {
      content = content.replace(/^```(?:json)?\n?/, '').replace(/\n?```$/, '');
    }
    if (!content.startsWith('[')) {
      const arrayMatch = content.match(/\[[\s\S]*\]/);
      if (arrayMatch) content = arrayMatch[0];
    }

    try {
      const parsed = JSON.parse(content);
      if (!Array.isArray(parsed)) return [];

      const results: Array<{
        label: string;
        category: DetectionCategory;
        confidence: number;
        bbox: { yMin: number; xMin: number; yMax: number; xMax: number };
      }> = [];
      for (const item of parsed) {
        const label = item.label || item.name || item.object;
        if (typeof label !== 'string') continue;

        const box = item.box_2d || item.bounding_box || item.bbox;
        if (
          !Array.isArray(box) ||
          box.length !== 4 ||
          !box.every((v: unknown) => typeof v === 'number')
        )
          continue;

        const [yMin, xMin, yMax, xMax] = box as [
          number,
          number,
          number,
          number,
        ];
        const category: DetectionCategory =
          typeof item.category === 'string' &&
          (VALID_CATEGORIES as readonly string[]).includes(item.category)
            ? (item.category as DetectionCategory)
            : 'foreground';
        const confidence =
          typeof item.confidence === 'number' &&
          item.confidence >= 0 &&
          item.confidence <= 1
            ? item.confidence
            : 0.5;
        results.push({
          label,
          category,
          confidence,
          bbox: { yMin, xMin, yMax, xMax },
        });
      }

      return OpenRouterAIService.deduplicateDetections(results);
    } catch {
      logger.warn('[detectObjects] Fallback text parsing failed', {
        preview: content.slice(0, 300),
      });
      return [];
    }
  }

  // ===========================================================================
  // REKA EDGE DETECTION - Native Detect: format for precision object detection
  // ===========================================================================

  /**
   * Category-specific expressions for Reka Edge's native Detect: format.
   * Each entry maps a DetectionCategory to a comma-separated expression string.
   * Reka was trained on "Detect: {expression}" and returns <obj> tagged output.
   */
  private static readonly REKA_DETECT_EXPRESSIONS: Record<
    DetectionCategory,
    string
  > = {
    foreground:
      'people, person, animal, vehicle, car, product, furniture, main subject, figure',
    text: 'text overlay, title text, caption, subtitle, watermark, label, timestamp, rendered text',
    logo: 'logo, brand mark, YouTube play button, channel logo, product logo, social media icon',
    decoration:
      'arrow, border, frame, shape, line, circle, star, emoji, graphic element, banner',
    background:
      'sky, mountain, ground, floor, water, wall, horizon, scenery, background region',
  };

  /**
   * Detect objects using Reka Edge's native Detect: format.
   * Makes category-specific calls in parallel for precision.
   * Returns the same interface as detectObjects() for seamless pipeline integration.
   */
  async detectObjectsReka(
    imageBase64: string,
    maxObjects: number = 14
  ): Promise<
    Array<{
      label: string;
      category: DetectionCategory;
      confidence: number;
      bbox: { yMin: number; xMin: number; yMax: number; xMax: number };
    }>
  > {
    if (!this.apiKey) {
      logger.warn('[detectObjectsReka] OpenRouter API key not configured');
      return [];
    }

    const model = this.getModelForTool('detectReka');
    const imageUrl = imageBase64.startsWith('data:image')
      ? imageBase64
      : `data:image/png;base64,${imageBase64}`;

    const categories = Object.keys(
      OpenRouterAIService.REKA_DETECT_EXPRESSIONS
    ) as DetectionCategory[];

    // Run all category-specific Detect: calls in parallel
    logger.info('[detectObjectsReka] Starting parallel Detect: calls', {
      model,
      categories: categories.length,
    });
    const categoryResults = await Promise.allSettled(
      categories.map(category =>
        this.rekaDetectCall(
          imageUrl,
          OpenRouterAIService.REKA_DETECT_EXPRESSIONS[category],
          model
        ).then(rawContent => ({ category, rawContent }))
      )
    );

    const allResults: Array<{
      label: string;
      category: DetectionCategory;
      confidence: number;
      bbox: { yMin: number; xMin: number; yMax: number; xMax: number };
    }> = [];

    for (const result of categoryResults) {
      if (result.status !== 'fulfilled') {
        logger.warn('[detectObjectsReka] Category call failed', {
          error: (result.reason as Error)?.message,
        });
        continue;
      }

      const { category, rawContent } = result.value;
      const parsed = this.parseRekaDetectResponse(rawContent, category);
      allResults.push(...parsed);
    }

    // Cap at maxObjects, sorted by confidence descending
    allResults.sort((a, b) => b.confidence - a.confidence);
    const capped = allResults.slice(0, maxObjects);

    logger.info('[detectObjectsReka] Reka detection complete', {
      total: capped.length,
      elements: capped.map(r => `${r.label} [${r.category}]`),
    });

    return capped;
  }

  /**
   * Make a single Reka Edge Detect: API call.
   * Returns raw response content string.
   */
  private async rekaDetectCall(
    imageUrl: string,
    expression: string,
    model: string
  ): Promise<string> {
    const controller = new AbortController();
    const timeoutId = setTimeout(() => controller.abort(), 20000); // 20s per call

    try {
      const requestBody: Record<string, unknown> = {
        model,
        messages: [
          {
            role: 'user',
            content: [
              { type: 'image_url', image_url: { url: imageUrl } },
              { type: 'text', text: `Detect: ${expression}` },
            ],
          },
        ],
        stream: false,
      };

      const response = await fetch(`${this.apiUrl}/chat/completions`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${this.apiKey}`,
          'HTTP-Referer': getFrontendUrl(),
          'X-Title': 'ThumPiks Canvas Editor',
        },
        body: JSON.stringify(requestBody),
        signal: controller.signal as unknown as NodeFetchAbortSignal,
      });

      clearTimeout(timeoutId);

      if (!response.ok) {
        const errorText = await response.text();
        logger.warn('[rekaDetectCall] API error', {
          status: response.status,
          model,
          errorPreview: errorText.slice(0, 300),
        });
        return '';
      }

      const data = (await response.json()) as OpenRouterChatResponse;
      const rawContent = (data.choices?.[0]?.message?.content as string) || '';
      logger.info('[rekaDetectCall] Reka response', {
        expression: expression.slice(0, 50),
        contentLength: rawContent.length,
        contentPreview: rawContent.slice(0, 300),
      });
      return rawContent;
    } catch (error) {
      clearTimeout(timeoutId);
      logger.warn('[rekaDetectCall] Failed', {
        expression: expression.slice(0, 50),
        error: error instanceof Error ? error.message : String(error),
      });
      return '';
    }
  }

  /**
   * Parse Reka Edge's native <obj> tag detection output.
   * Format: <obj> label x1,y1,x2,y2 </obj> or <obj> label x1,y1,x2,y2;x3,y3,x4,y4 </obj>
   * Coordinates may be pixel-based or normalized; we normalize to 0-1000.
   */
  private parseRekaDetectResponse(
    rawContent: string,
    category: DetectionCategory
  ): Array<{
    label: string;
    category: DetectionCategory;
    confidence: number;
    bbox: { yMin: number; xMin: number; yMax: number; xMax: number };
  }> {
    if (!rawContent.trim()) return [];

    const results: Array<{
      label: string;
      category: DetectionCategory;
      confidence: number;
      bbox: { yMin: number; xMin: number; yMax: number; xMax: number };
    }> = [];

    // Match <obj> ... </obj> tags
    const objRegex = /<obj>\s*([\s\S]*?)\s*<\/obj>/gi;
    let match: RegExpExecArray | null;

    while ((match = objRegex.exec(rawContent)) !== null) {
      const inner = match[1]!.trim();
      // Expected: "label x1,y1,x2,y2" or "label x1,y1,x2,y2;x3,y3,x4,y4"
      // The coordinates are at the end, separated from the label
      const coordPattern =
        /(\d+(?:\.\d+)?)\s*,\s*(\d+(?:\.\d+)?)\s*,\s*(\d+(?:\.\d+)?)\s*,\s*(\d+(?:\.\d+)?)/g;
      const allCoords: Array<[number, number, number, number]> = [];
      let coordMatch: RegExpExecArray | null;

      while ((coordMatch = coordPattern.exec(inner)) !== null) {
        allCoords.push([
          parseFloat(coordMatch[1]!),
          parseFloat(coordMatch[2]!),
          parseFloat(coordMatch[3]!),
          parseFloat(coordMatch[4]!),
        ]);
      }

      if (allCoords.length === 0) continue;

      // Extract label: everything before the first coordinate match
      const firstCoordIdx = inner.search(
        /\d+(?:\.\d+)?\s*,\s*\d+(?:\.\d+)?\s*,/
      );
      let label =
        firstCoordIdx > 0 ? inner.substring(0, firstCoordIdx).trim() : inner;
      // Clean up trailing/leading whitespace and punctuation
      label = label.replace(/[\s,;]+$/, '').trim();
      if (!label) label = `${category} element`;

      // Process each bounding box (multiple = multiple instances of same object)
      for (const [x1, y1, x2, y2] of allCoords) {
        // Reka may return pixel coords or normalized coords
        // If any coord > 1000, assume pixel coords and we can't normalize without image dims
        // For safety, clamp to 0-1000 range (Reka via OpenRouter likely uses 0-1000 like Gemini)
        const clamp = (v: number) => Math.max(0, Math.min(1000, Math.round(v)));

        results.push({
          label,
          category,
          confidence: 0.85, // Reka doesn't return confidence; use high default (strong detector)
          bbox: {
            yMin: clamp(y1),
            xMin: clamp(x1),
            yMax: clamp(y2),
            xMax: clamp(x2),
          },
        });
      }
    }

    // Fallback: if no <obj> tags found, try to parse as plain text with coordinates
    if (results.length === 0 && rawContent.includes(',')) {
      logger.info(
        '[parseRekaDetectResponse] No <obj> tags found, trying coordinate fallback',
        { category, preview: rawContent.slice(0, 200) }
      );
      // Some Reka responses may just return "label: x1,y1,x2,y2" without tags
      const lineRegex =
        /^(.+?)\s+(\d+(?:\.\d+)?)\s*,\s*(\d+(?:\.\d+)?)\s*,\s*(\d+(?:\.\d+)?)\s*,\s*(\d+(?:\.\d+)?)/gm;
      let lineMatch: RegExpExecArray | null;
      while ((lineMatch = lineRegex.exec(rawContent)) !== null) {
        const label = lineMatch[1]!.replace(/[\s:;]+$/, '').trim();
        if (!label) continue;
        const clamp = (v: string | undefined) =>
          Math.max(0, Math.min(1000, Math.round(parseFloat(v ?? '0'))));
        results.push({
          label,
          category,
          confidence: 0.8,
          bbox: {
            yMin: clamp(lineMatch[3]),
            xMin: clamp(lineMatch[2]),
            yMax: clamp(lineMatch[5]),
            xMax: clamp(lineMatch[4]),
          },
        });
      }
    }

    logger.info('[parseRekaDetectResponse] Parsed Reka results', {
      category,
      count: results.length,
    });
    return results;
  }

  // ===========================================================================
  // TRYBRID DETECTION - Reka Edge + Gemini in parallel, merged + deduped
  // ===========================================================================

  /**
   * Trybrid detection: Run Reka Edge and Gemini 3 Flash in parallel,
   * merge results, and deduplicate overlapping detections.
   *
   * Reka Edge excels at precise spatial detection (RefCOCO-A: 93.13).
   * Gemini excels at reasoning about abstract elements (text, logos, decorations).
   * Combined, they provide comprehensive scene decomposition.
   *
   * @param imageBase64 Base64-encoded image to analyze
   * @param maxObjects Maximum number of objects to detect
   * @returns Merged, deduplicated array of detected objects
   */
  async detectObjectsParallel(
    imageBase64: string,
    maxObjects: number = 14
  ): Promise<
    Array<{
      label: string;
      category: DetectionCategory;
      confidence: number;
      bbox: { yMin: number; xMin: number; yMax: number; xMax: number };
    }>
  > {
    logger.info(
      '[detectObjectsParallel] Starting trybrid detection (Reka + Gemini)'
    );

    // Run both detectors in parallel
    const [rekaResult, geminiResult] = await Promise.allSettled([
      this.detectObjectsReka(imageBase64, maxObjects),
      this.detectObjects(imageBase64, maxObjects),
    ]);

    const rekaObjects =
      rekaResult.status === 'fulfilled' ? rekaResult.value : [];
    const geminiObjects =
      geminiResult.status === 'fulfilled' ? geminiResult.value : [];

    if (rekaResult.status === 'rejected') {
      logger.warn(
        '[detectObjectsParallel] Reka detection failed, using Gemini only',
        { error: (rekaResult.reason as Error)?.message }
      );
    }
    if (geminiResult.status === 'rejected') {
      logger.warn(
        '[detectObjectsParallel] Gemini detection failed, using Reka only',
        { error: (geminiResult.reason as Error)?.message }
      );
    }

    logger.info('[detectObjectsParallel] Raw results', {
      reka: rekaObjects.length,
      gemini: geminiObjects.length,
    });

    // Merge: Reka results first (higher spatial precision), then Gemini
    const merged = [...rekaObjects, ...geminiObjects];

    // Deduplicate: remove detections with >70% bbox overlap, keeping earlier (Reka-priority)
    const deduped = OpenRouterAIService.deduplicateDetections(merged);

    // Cap at maxObjects
    const capped = deduped.slice(0, maxObjects);

    logger.info('[detectObjectsParallel] Trybrid detection complete', {
      reka: rekaObjects.length,
      gemini: geminiObjects.length,
      merged: merged.length,
      deduped: capped.length,
      elements: capped.map(r => `${r.label} [${r.category}]`),
    });

    return capped;
  }

  /**
   * Call OpenRouter API with an input image for editing tasks
   *
   * @param imageBase64 Base64-encoded image
   * @param prompt The editing prompt
   * @param model Model to use
   * @param aspectRatio Aspect ratio for output
   * @param imageSize Image size for Gemini models
   * @returns Array of image URLs
   */
  private async callImageAPIWithImage(
    imageOrImages: string | string[],
    prompt: string,
    model: string,
    aspectRatio: string = '16:9',
    imageSize?: '1K' | '2K' | '4K',
    toolType?: string
  ): Promise<string[]> {
    const images = Array.isArray(imageOrImages)
      ? imageOrImages
      : [imageOrImages];
    let lastError: Error | null = null;

    // JJ: Retry loop — mirrors callImageAPI's retry logic.
    // Without retries, a single transient 504/502/503 from Railway's edge proxy
    // (caused by keepAliveTimeout connection reuse) kills the entire operation.
    // A second attempt almost always succeeds on a fresh connection.
    for (let attempt = 0; attempt <= MAX_RETRIES; attempt++) {
      if (OpenRouterAIService.usesDedicatedImagesEndpoint(model)) {
        try {
          if (attempt > 0) {
            logger.info('OpenRouter (/images with image): Retry attempt', {
              attempt,
              maxRetries: MAX_RETRIES,
            });
            await new Promise(resolve => setTimeout(resolve, RETRY_DELAY));
          }
          return await this.executeDedicatedImageRequest(
            prompt,
            model,
            aspectRatio,
            imageSize,
            images,
            toolType
          );
        } catch (error) {
          lastError = error instanceof Error ? error : new Error(String(error));
          const noRetryErrors = [
            'API key',
            'credits',
            'Invalid',
            'timed out',
            '400',
            '401',
            '402',
          ];
          if (noRetryErrors.some(e => lastError!.message.includes(e))) {
            throw lastError;
          }
          logger.warn('OpenRouter (/images with image) attempt failed', {
            attempt: attempt + 1,
            error: lastError.message,
          });
          continue;
        }
      }

      // JJ: Per-tool timeout instead of flat 120s
      const timeout = getToolTimeout(toolType);
      const controller = new AbortController();
      const timeoutId = setTimeout(() => controller.abort(), timeout);

      try {
        if (attempt > 0) {
          logger.info('OpenRouter (image-with-image): Retry attempt', {
            attempt,
            maxRetries: MAX_RETRIES,
          });
          await new Promise(resolve => setTimeout(resolve, RETRY_DELAY));
        }

        // Ensure base64 entries have proper data URL prefix while preserving https/data URLs
        const contentParts: Array<Record<string, unknown>> = images.map(
          img => ({
            type: 'image_url',
            image_url: {
              url:
                img.startsWith('data:image') || img.startsWith('https://')
                  ? img
                  : `data:image/png;base64,${img}`,
            },
          })
        );
        contentParts.push({
          type: 'text',
          text: prompt,
        });

        const requestBody: Record<string, unknown> = {
          model: model,
          messages: [
            {
              role: 'user',
              content: contentParts,
            },
          ],
          stream: false,
        };

        // Add modalities based on model type
        // FLUX models: image-only output, use ["image"]
        // Gemini/GPT: text+image output, use ["image", "text"]
        if (model.includes('flux')) {
          requestBody.modalities = ['image'];
        } else if (
          model.includes('gemini') ||
          model.includes('google/') ||
          model.includes('gpt-')
        ) {
          requestBody.modalities = ['image', 'text'];
        }

        // Preserve target aspect ratio & resolution for Gemini/Google chat image models
        if (model.includes('gemini') || model.includes('google/')) {
          const imageConfig: Record<string, unknown> = {
            aspect_ratio: aspectRatio,
          };
          if (imageSize) {
            imageConfig.image_size = imageSize;
          }
          requestBody.image_config = imageConfig;
        }

        // Add image_config for Gemini models
        if (model.includes('gemini') || model.includes('google/')) {
          const imageConfig: Record<string, unknown> = {
            aspect_ratio: aspectRatio,
          };
          if (imageSize) {
            imageConfig.image_size = imageSize;
          }
          requestBody.image_config = imageConfig;
        }

        const response = await fetch(`${this.apiUrl}/chat/completions`, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Authorization: `Bearer ${this.apiKey}`,
            'HTTP-Referer': getFrontendUrl(),
            'X-Title': 'ThumPiks Canvas Editor',
          },
          body: JSON.stringify(requestBody),
          signal: controller.signal as unknown as NodeFetchAbortSignal,
        });

        clearTimeout(timeoutId);

        if (!response.ok) {
          const errorText = await response.text();
          throw new Error(
            `OpenRouter API error (${response.status}): ${errorText}`
          );
        }

        const data = (await response.json()) as OpenRouterChatResponse;
        return this.extractImagesFromResponse(data);
      } catch (error) {
        clearTimeout(timeoutId);

        if (error instanceof Error && error.name === 'AbortError') {
          lastError = new Error(
            `OpenRouter: Request timed out after ${timeout / 1000}s`
          );
          // JJ: Don't retry on timeout — if the model can't respond within
          // the per-tool timeout, retrying won't help (it's a capacity issue).
          throw lastError;
        }

        lastError = error instanceof Error ? error : new Error(String(error));

        // Don't retry on certain errors (same list as callImageAPI)
        const noRetryErrors = [
          'API key',
          'credits',
          'Invalid',
          '400',
          '401',
          '402',
        ];
        if (noRetryErrors.some(e => lastError!.message.includes(e))) {
          throw lastError;
        }

        logger.warn('OpenRouter (image-with-image) attempt failed', {
          attempt: attempt + 1,
          error: lastError.message,
        });
      }
    }

    throw (
      lastError || new Error('Image-with-image request failed after retries')
    );
  }

  /**
   * Call OpenRouter API with multiple input images (for face swap, etc.)
   */
  private async callImageAPIWithMultipleImages(
    imagesBase64: string[],
    prompt: string,
    model: string,
    toolType?: string,
    aspectRatio: string = '16:9',
    imageSize?: '1K' | '2K' | '4K'
  ): Promise<string[]> {
    let lastError: Error | null = null;

    // JJ: Retry loop — same rationale as callImageAPIWithImage.
    // Face-swap is especially vulnerable: it sends two large base64 images,
    // making the request payload larger and more likely to hit Railway proxy issues.
    for (let attempt = 0; attempt <= MAX_RETRIES; attempt++) {
      if (OpenRouterAIService.usesDedicatedImagesEndpoint(model)) {
        try {
          if (attempt > 0) {
            logger.info('OpenRouter (/images multi-image): Retry attempt', {
              attempt,
              maxRetries: MAX_RETRIES,
            });
            await new Promise(resolve => setTimeout(resolve, RETRY_DELAY));
          }
          return await this.executeDedicatedImageRequest(
            prompt,
            model,
            aspectRatio,
            imageSize,
            imagesBase64,
            toolType
          );
        } catch (error) {
          lastError = error instanceof Error ? error : new Error(String(error));
          const noRetryErrors = [
            'API key',
            'credits',
            'Invalid',
            'timed out',
            '400',
            '401',
            '402',
          ];
          if (noRetryErrors.some(e => lastError!.message.includes(e))) {
            throw lastError;
          }
          logger.warn('OpenRouter (/images multi-image) attempt failed', {
            attempt: attempt + 1,
            error: lastError.message,
          });
          continue;
        }
      }

      const timeout = getToolTimeout(toolType);
      const controller = new AbortController();
      const timeoutId = setTimeout(() => controller.abort(), timeout);

      try {
        if (attempt > 0) {
          logger.info('OpenRouter (multi-image): Retry attempt', {
            attempt,
            maxRetries: MAX_RETRIES,
          });
          await new Promise(resolve => setTimeout(resolve, RETRY_DELAY));
        }

        // Build content array with all images then the prompt
        const content: OpenRouterImageContent[] = imagesBase64.map(img => {
          const imageUrl = img.startsWith('data:image')
            ? img
            : `data:image/png;base64,${img}`;
          return {
            type: 'image_url',
            image_url: { url: imageUrl },
          };
        });
        content.push({ type: 'text', text: prompt });

        const requestBody: Record<string, unknown> = {
          model: model,
          messages: [{ role: 'user', content }],
          stream: false,
        };

        // Add modalities based on model type
        if (model.includes('flux')) {
          requestBody.modalities = ['image'];
        } else if (
          model.includes('gemini') ||
          model.includes('google/') ||
          model.includes('gpt-')
        ) {
          requestBody.modalities = ['image', 'text'];
        }

        // Preserve target aspect ratio & resolution for Gemini/Google chat image models
        if (model.includes('gemini') || model.includes('google/')) {
          const imageConfig: Record<string, unknown> = {
            aspect_ratio: aspectRatio,
          };
          if (imageSize) {
            imageConfig.image_size = imageSize;
          }
          requestBody.image_config = imageConfig;
        }

        const response = await fetch(`${this.apiUrl}/chat/completions`, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Authorization: `Bearer ${this.apiKey}`,
            'HTTP-Referer': getFrontendUrl(),
            'X-Title': 'ThumPiks Canvas Editor',
          },
          body: JSON.stringify(requestBody),
          signal: controller.signal as unknown as NodeFetchAbortSignal,
        });

        clearTimeout(timeoutId);

        if (!response.ok) {
          const errorText = await response.text();
          throw new Error(
            `OpenRouter API error (${response.status}): ${errorText}`
          );
        }

        const data = (await response.json()) as OpenRouterChatResponse;
        return this.extractImagesFromResponse(data);
      } catch (error) {
        clearTimeout(timeoutId);

        if (error instanceof Error && error.name === 'AbortError') {
          lastError = new Error(
            `OpenRouter: Request timed out after ${timeout / 1000}s`
          );
          // Don't retry on timeout — capacity issue, not transient.
          throw lastError;
        }

        lastError = error instanceof Error ? error : new Error(String(error));

        // Don't retry on certain errors (same list as callImageAPI)
        const noRetryErrors = [
          'API key',
          'credits',
          'Invalid',
          '400',
          '401',
          '402',
        ];
        if (noRetryErrors.some(e => lastError!.message.includes(e))) {
          throw lastError;
        }

        logger.warn('OpenRouter (multi-image) attempt failed', {
          attempt: attempt + 1,
          error: lastError.message,
        });
      }
    }

    throw lastError || new Error('Multi-image request failed after retries');
  }

  /**
   * Structured foreground subject detection for Tier 1+ VLM-guided multi-object decompose.
   * Uses flat strict JSON schema + provider.require_parameters + Gemini native box_2d (0-1000).
   */
  async detectForegroundSubjects(
    imageBase64: string,
    maxObjects = 5
  ): Promise<
    Array<{
      label: string;
      confidence: number;
      zOrder: number;
      box2d: [number, number, number, number];
    }>
  > {
    if (!this.apiKey) {
      logger.warn(
        '[detectForegroundSubjects] OpenRouter API key not configured'
      );
      return [];
    }

    const model =
      process.env.OPENROUTER_MODEL_DETECT?.trim() ||
      'google/gemini-3.1-flash-lite';
    const imageUrl = imageBase64.startsWith('data:image')
      ? imageBase64
      : `data:image/png;base64,${imageBase64}`;

    const schema = {
      type: 'object',
      additionalProperties: false,
      required: ['subjects'],
      properties: {
        subjects: {
          type: 'array',
          items: {
            type: 'object',
            additionalProperties: false,
            required: [
              'label',
              'confidence',
              'z_order',
              'ymin',
              'xmin',
              'ymax',
              'xmax',
            ],
            properties: {
              label: { type: 'string' },
              confidence: { type: 'number' },
              z_order: { type: 'integer' },
              ymin: { type: 'integer' },
              xmin: { type: 'integer' },
              ymax: { type: 'integer' },
              xmax: { type: 'integer' },
            },
          },
        },
      },
    };

    const controller = new AbortController();
    const timeoutId = setTimeout(() => controller.abort(), 30_000);

    try {
      const res = await fetch(`${this.apiUrl}/chat/completions`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${this.apiKey}`,
          'HTTP-Referer': getFrontendUrl(),
          'X-Title': 'ThumPiks Smart Decompose',
        },
        body: JSON.stringify({
          model,
          provider: { require_parameters: true },
          response_format: {
            type: 'json_schema',
            json_schema: {
              name: 'foreground_subjects',
              strict: true,
              schema,
            },
          },
          messages: [
            {
              role: 'system',
              content:
                'Detect distinct foreground subjects (people, animals, vehicles, products, held props, logos) suitable for cutting out as separate layers. Exclude background sky/walls and exclude text overlays. Assign z_order starting at 1 for closest to camera. Coordinates ymin, xmin, ymax, xmax are integers 0..1000.',
            },
            {
              role: 'user',
              content: [
                { type: 'image_url', image_url: { url: imageUrl } },
                {
                  type: 'text',
                  text: `List up to ${maxObjects} distinct foreground subjects ordered front-to-back.`,
                },
              ],
            },
          ],
          stream: false,
        }),
        signal: controller.signal as unknown as NodeFetchAbortSignal,
      });

      clearTimeout(timeoutId);
      if (!res.ok) {
        const errText = await res.text().catch(() => '');
        logger.warn('[detectForegroundSubjects] API error', {
          status: res.status,
          model,
          errorPreview: errText.slice(0, 300),
        });
        return [];
      }

      const data = (await res.json()) as OpenRouterChatResponse;
      const rawContent =
        typeof data.choices?.[0]?.message?.content === 'string'
          ? data.choices[0].message.content
          : '';
      const cleaned = rawContent
        .trim()
        .replace(/^```json\s*/i, '')
        .replace(/^```\s*/i, '')
        .replace(/\s*```$/, '');
      const parsedJson: unknown = JSON.parse(cleaned);

      const SubjectSchema = z.object({
        subjects: z.array(
          z.object({
            label: z.string().min(1).max(60),
            confidence: z.number().min(0).max(1),
            z_order: z.number().int().min(1),
            ymin: z.number().min(0).max(1000),
            xmin: z.number().min(0).max(1000),
            ymax: z.number().min(0).max(1000),
            xmax: z.number().min(0).max(1000),
          })
        ),
      });

      const parsed = SubjectSchema.safeParse(parsedJson);
      if (!parsed.success) {
        logger.warn('[detectForegroundSubjects] Zod validation failed', {
          issues: parsed.error.issues.slice(0, 3),
        });
        return [];
      }

      // Hallucination suppression gate
      return parsed.data.subjects
        .filter(s => {
          if (s.confidence < 0.5) return false;
          if (s.ymax <= s.ymin || s.xmax <= s.xmin) return false;
          const areaRatio = ((s.ymax - s.ymin) * (s.xmax - s.xmin)) / 1_000_000;
          return areaRatio >= 0.001 && areaRatio <= 0.95;
        })
        .sort((a, b) => a.z_order - b.z_order)
        .slice(0, maxObjects)
        .map(s => ({
          label: s.label.trim(),
          confidence: s.confidence,
          zOrder: s.z_order,
          box2d: [s.ymin, s.xmin, s.ymax, s.xmax] as [
            number,
            number,
            number,
            number,
          ],
        }));
    } catch (err) {
      clearTimeout(timeoutId);
      logger.warn('[detectForegroundSubjects] Failed', {
        error: err instanceof Error ? err.message : String(err),
      });
      return [];
    }
  }

  /**
   * Backwards-compatible wrapper returning only detected face boxes.
   */
  async detectFaceRegions(
    imageBase64: string,
    timeoutMs = 3_500
  ): Promise<
    Array<{
      x: number;
      y: number;
      width: number;
      height: number;
      confidence: number;
    }>
  > {
    const result = await this.detectFaceRegionsResult(imageBase64, timeoutMs);
    return result.faces;
  }

  /**
   * Fast best-effort human face/head bounding-box detection for deterministic
   * overlay collision avoidance. Reuses Gemini native box_2d (0..1000) and
   * flat strict JSON schema without custom temperature. Distinguishes a clean
   * empty result (`ok: true, faces: []`) from failures (`ok: false, faces: []`).
   * Never throws.
   */
  async detectFaceRegionsResult(
    imageBase64: string,
    timeoutMs = 3_500
  ): Promise<
    | {
        ok: true;
        faces: Array<{
          x: number;
          y: number;
          width: number;
          height: number;
          confidence: number;
        }>;
      }
    | { ok: false; faces: [] }
  > {
    if (!this.apiKey) {
      logger.warn('[detectFaceRegions] OpenRouter API key not configured');
      return { ok: false, faces: [] };
    }

    const model =
      process.env.OPENROUTER_MODEL_DETECT?.trim() ||
      'google/gemini-3.1-flash-lite';
    const imageUrl = imageBase64.startsWith('data:image')
      ? imageBase64
      : `data:image/png;base64,${imageBase64}`;

    const schema = {
      type: 'object',
      additionalProperties: false,
      required: ['faces'],
      properties: {
        faces: {
          type: 'array',
          items: {
            type: 'object',
            additionalProperties: false,
            required: ['ymin', 'xmin', 'ymax', 'xmax', 'confidence'],
            properties: {
              ymin: { type: 'integer' },
              xmin: { type: 'integer' },
              ymax: { type: 'integer' },
              xmax: { type: 'integer' },
              confidence: { type: 'number' },
            },
          },
        },
      },
    };

    const controller = new AbortController();
    const timeoutId = setTimeout(() => controller.abort(), timeoutMs);

    try {
      const res = await fetch(`${this.apiUrl}/chat/completions`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${this.apiKey}`,
          'HTTP-Referer': getFrontendUrl(),
          'X-Title': 'ThumPiks Face Guard',
        },
        body: JSON.stringify({
          model,
          provider: { require_parameters: true },
          response_format: {
            type: 'json_schema',
            json_schema: {
              name: 'face_regions',
              strict: true,
              schema,
            },
          },
          messages: [
            {
              role: 'system',
              content:
                'Detect every visible human head/face (including forehead, hair, eyes, nose, mouth, and chin) as tight bounding boxes. Exclude non-human objects, screens, and background clutter. Return integer coordinates ymin, xmin, ymax, xmax normalized 0..1000. Return {"faces": []} if no human face/head is visible.',
            },
            {
              role: 'user',
              content: [
                { type: 'image_url', image_url: { url: imageUrl } },
                {
                  type: 'text',
                  text: 'Locate up to 4 human heads/faces with ymin, xmin, ymax, xmax (0..1000) and confidence (0..1).',
                },
              ],
            },
          ],
          stream: false,
        }),
        signal: controller.signal as unknown as NodeFetchAbortSignal,
      });

      if (!res.ok) {
        const errText = await res.text().catch(() => '');
        logger.warn('[detectFaceRegions] API error', {
          status: res.status,
          model,
          errorPreview: errText.slice(0, 300),
        });
        return { ok: false, faces: [] };
      }

      const data = (await res.json()) as OpenRouterChatResponse & {
        error?: unknown;
      };
      if (data.error) {
        logger.warn('[detectFaceRegions] HTTP 200 provider error', { model });
        return { ok: false, faces: [] };
      }

      const rawContent =
        typeof data.choices?.[0]?.message?.content === 'string'
          ? data.choices[0].message.content
          : '';
      const cleaned = rawContent
        .trim()
        .replace(/^```json\s*/i, '')
        .replace(/^```\s*/i, '')
        .replace(/\s*```$/, '');
      const parsedJson: unknown = JSON.parse(cleaned);

      const FaceSchema = z.object({
        faces: z.array(
          z.object({
            ymin: z.number().int().min(0).max(1000),
            xmin: z.number().int().min(0).max(1000),
            ymax: z.number().int().min(0).max(1000),
            xmax: z.number().int().min(0).max(1000),
            confidence: z.number().min(0).max(1),
          })
        ),
      });

      const parsed = FaceSchema.safeParse(parsedJson);
      if (!parsed.success) {
        logger.warn('[detectFaceRegions] Zod validation failed', {
          issues: parsed.error.issues.slice(0, 3),
        });
        return { ok: false, faces: [] };
      }

      const faces = parsed.data.faces
        .filter(f => {
          if (f.confidence < 0.45) return false;
          if (f.ymax <= f.ymin || f.xmax <= f.xmin) return false;
          const areaRatio = ((f.ymax - f.ymin) * (f.xmax - f.xmin)) / 1_000_000;
          return areaRatio >= 0.002 && areaRatio <= 0.85;
        })
        .map(f => {
          const x = Math.round((f.xmin / 1000) * 1280);
          const y = Math.round((f.ymin / 1000) * 720);
          const width = Math.max(
            1,
            Math.round(((f.xmax - f.xmin) / 1000) * 1280)
          );
          const height = Math.max(
            1,
            Math.round(((f.ymax - f.ymin) / 1000) * 720)
          );
          return { x, y, width, height, confidence: f.confidence };
        })
        .sort((a, b) => b.width * b.height - a.width * a.height)
        .slice(0, 4);
      return { ok: true, faces };
    } catch (err) {
      logger.warn('[detectFaceRegions] Failed', {
        error: err instanceof Error ? err.message : String(err),
      });
      return { ok: false, faces: [] };
    } finally {
      clearTimeout(timeoutId);
    }
  }

  /**
   * Structured multimodal OCR for Tier 3 Grab Text -> native Canvas 2D TextLayer.
   * Uses Gemini native box_2d (0-1000) and restricts font_family to ThumPiks YouTube Google Fonts.
   */
  async extractTextBlocks(
    imageBase64: string,
    maxBlocks = 12
  ): Promise<
    Array<{
      text: string;
      box2d: [number, number, number, number];
      fontFamily:
        | 'Anton'
        | 'Bebas Neue'
        | 'Oswald'
        | 'Archivo Black'
        | 'Montserrat'
        | 'Inter'
        | 'Bangers'
        | 'Impact';
      fontWeight: number;
      fontStyle: 'normal' | 'italic';
      textAlign: 'left' | 'center' | 'right';
      isUppercase: boolean;
      rotationDeg: number;
      hasOutline: boolean;
      hasShadow: boolean;
      confidence: number;
    }>
  > {
    if (!this.apiKey) {
      logger.warn('[extractTextBlocks] OpenRouter API key not configured');
      return [];
    }

    const ALLOWED_FONTS = [
      'Anton',
      'Bebas Neue',
      'Oswald',
      'Archivo Black',
      'Montserrat',
      'Inter',
      'Bangers',
      'Impact',
    ] as const;

    const model =
      process.env.OPENROUTER_MODEL_DETECT?.trim() ||
      'google/gemini-3.1-flash-lite';
    const imageUrl = imageBase64.startsWith('data:image')
      ? imageBase64
      : `data:image/png;base64,${imageBase64}`;

    const schema = {
      type: 'object',
      additionalProperties: false,
      required: ['blocks'],
      properties: {
        blocks: {
          type: 'array',
          items: {
            type: 'object',
            additionalProperties: false,
            required: [
              'text',
              'ymin',
              'xmin',
              'ymax',
              'xmax',
              'font_family',
              'font_weight',
              'font_style',
              'text_align',
              'is_uppercase',
              'rotation_deg',
              'has_outline',
              'has_shadow',
              'confidence',
            ],
            properties: {
              text: { type: 'string' },
              ymin: { type: 'integer' },
              xmin: { type: 'integer' },
              ymax: { type: 'integer' },
              xmax: { type: 'integer' },
              font_family: { type: 'string', enum: [...ALLOWED_FONTS] },
              font_weight: { type: 'integer' },
              font_style: { type: 'string', enum: ['normal', 'italic'] },
              text_align: { type: 'string', enum: ['left', 'center', 'right'] },
              is_uppercase: { type: 'boolean' },
              rotation_deg: { type: 'number' },
              has_outline: { type: 'boolean' },
              has_shadow: { type: 'boolean' },
              confidence: { type: 'number' },
            },
          },
        },
      },
    };

    const controller = new AbortController();
    const timeoutId = setTimeout(() => controller.abort(), 30_000);

    try {
      const res = await fetch(`${this.apiUrl}/chat/completions`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${this.apiKey}`,
          'HTTP-Referer': getFrontendUrl(),
          'X-Title': 'ThumPiks Grab Text',
        },
        body: JSON.stringify({
          model,
          provider: { require_parameters: true },
          response_format: {
            type: 'json_schema',
            json_schema: {
              name: 'thumbnail_text_blocks',
              strict: true,
              schema,
            },
          },
          messages: [
            {
              role: 'system',
              content:
                'Extract all readable overlay text blocks from this YouTube thumbnail. Group multi-line headlines that share style/alignment into one block separated by \\n. Use exact characters visible. Return tight ymin, xmin, ymax, xmax integers 0..1000. Choose the closest font_family strictly from: Anton, Bebas Neue, Oswald, Archivo Black, Montserrat, Inter, Bangers, Impact.',
            },
            {
              role: 'user',
              content: [
                { type: 'image_url', image_url: { url: imageUrl } },
                {
                  type: 'text',
                  text: `Extract up to ${maxBlocks} stylized text blocks with tight bounding boxes and typography attributes.`,
                },
              ],
            },
          ],
          stream: false,
        }),
        signal: controller.signal as unknown as NodeFetchAbortSignal,
      });

      clearTimeout(timeoutId);
      if (!res.ok) {
        const errText = await res.text().catch(() => '');
        logger.warn('[extractTextBlocks] API error', {
          status: res.status,
          model,
          errorPreview: errText.slice(0, 300),
        });
        return [];
      }

      const data = (await res.json()) as OpenRouterChatResponse;
      const rawContent =
        typeof data.choices?.[0]?.message?.content === 'string'
          ? data.choices[0].message.content
          : '';
      const cleaned = rawContent
        .trim()
        .replace(/^```json\s*/i, '')
        .replace(/^```\s*/i, '')
        .replace(/\s*```$/, '');
      const parsedJson: unknown = JSON.parse(cleaned);

      const BlockSchema = z.object({
        blocks: z.array(
          z.object({
            text: z.string().min(1).max(200),
            ymin: z.number().min(0).max(1000),
            xmin: z.number().min(0).max(1000),
            ymax: z.number().min(0).max(1000),
            xmax: z.number().min(0).max(1000),
            font_family: z.enum(ALLOWED_FONTS),
            font_weight: z.number().min(100).max(900),
            font_style: z.enum(['normal', 'italic']),
            text_align: z.enum(['left', 'center', 'right']),
            is_uppercase: z.boolean(),
            rotation_deg: z.number().min(-180).max(180),
            has_outline: z.boolean(),
            has_shadow: z.boolean(),
            confidence: z.number().min(0).max(1),
          })
        ),
      });

      const parsed = BlockSchema.safeParse(parsedJson);
      if (!parsed.success) {
        logger.warn('[extractTextBlocks] Zod validation failed', {
          issues: parsed.error.issues.slice(0, 3),
        });
        return [];
      }

      return parsed.data.blocks
        .filter(
          b =>
            b.confidence >= 0.45 &&
            b.ymax > b.ymin &&
            b.xmax > b.xmin &&
            b.text.trim().length > 0
        )
        .slice(0, maxBlocks)
        .map(b => ({
          text: b.text.trim(),
          box2d: [b.ymin, b.xmin, b.ymax, b.xmax] as [
            number,
            number,
            number,
            number,
          ],
          fontFamily: b.font_family,
          fontWeight: Math.round(b.font_weight / 100) * 100,
          fontStyle: b.font_style,
          textAlign: b.text_align,
          isUppercase: b.is_uppercase,
          rotationDeg: b.rotation_deg,
          hasOutline: b.has_outline,
          hasShadow: b.has_shadow,
          confidence: b.confidence,
        }));
    } catch (err) {
      clearTimeout(timeoutId);
      logger.warn('[extractTextBlocks] Failed', {
        error: err instanceof Error ? err.message : String(err),
      });
      return [];
    }
  }

  /**
   * Validate if the OpenRouter AI service is properly configured
   * @returns Boolean indicating if the service is ready to use
   */
  isConfigured(): boolean {
    return !!this.apiKey;
  }

  /**
   * Get service information
   * @returns Object with service details
   */
  getServiceInfo(): {
    name: string;
    apiUrl: string;
    configured: boolean;
    defaultModel: string;
    availableModels: string[];
  } {
    return {
      name: 'OpenRouter AI',
      apiUrl: this.apiUrl,
      configured: this.isConfigured(),
      defaultModel: this.defaultImageModel,
      availableModels: this.getAvailableImageModels(),
    };
  }
}
