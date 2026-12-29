import fetch from 'node-fetch';
import type { AbortSignal as NodeFetchAbortSignal } from 'node-fetch/externals';
import dotenv from 'dotenv';
import { logger } from '../../utils/logger';

dotenv.config();

const FAL_SYNC_BASE_URL = 'https://fal.run';
const FAL_REQUEST_TIMEOUT_MS = 60_000;
const FAL_MAX_RETRIES = 2;
const FAL_RETRY_DELAY_MS = 1500;
const RETRYABLE_STATUS = new Set([429, 500, 502, 503, 504]);

export interface FalImageRef {
  url?: string;
}

export interface FalRemoveBgResult {
  imageUrl: string;
  maskUrl?: string;
  model: string;
}

export interface FalSegmentMask {
  url: string;
  score?: number;
}

export interface FalSegmentResult {
  masks: FalSegmentMask[];
  model: string;
}

export interface FalEraseResult {
  imageUrl: string;
  model: string;
}

function sleep(ms: number): Promise<void> {
  return new Promise(resolve => setTimeout(resolve, ms));
}

/**
 * FalAIService — Optional high-speed, zero-cold-start primary adapter for
 * 3-Tier Smart Decompose / Magic Grab / Grab Text.
 *
 * Automatically activates when `FAL_KEY` is configured; otherwise
 * `smart-decompose.service.ts` falls back seamlessly to Replicate.
 *
 * Models (all overridable via env vars):
 * - BiRefNet v2 Matting: `fal-ai/birefnet/v2`
 * - SAM 3 Interactive/Box/Text: `fal-ai/sam-3/image`
 * - Eraser: `bria/fibo-edit-1.5/eraser` (or `fal-ai/object-removal` / `fal-ai/bria/eraser`)
 */
export class FalAIService {
  private readonly apiKey: string;
  private readonly baseUrl: string;

  static readonly DEFAULT_MODELS = {
    birefnet: 'fal-ai/birefnet/v2',
    sam3: 'fal-ai/sam-3/image',
    eraser: 'bria/fibo-edit-1.5/eraser',
  } as const;

  constructor(options?: { apiKey?: string; baseUrl?: string }) {
    this.apiKey = options?.apiKey ?? (process.env.FAL_KEY || '');
    this.baseUrl =
      options?.baseUrl ?? (process.env.FAL_API_URL || FAL_SYNC_BASE_URL);
  }

  isConfigured(): boolean {
    const effectiveKey =
      this.apiKey.trim() || (process.env.FAL_KEY || '').trim();
    return effectiveKey.length > 0;
  }

  getModelForTool(tool: keyof typeof FalAIService.DEFAULT_MODELS): string {
    switch (tool) {
      case 'birefnet':
        return (
          process.env.FAL_MODEL_BIREFNET?.trim() ||
          FalAIService.DEFAULT_MODELS.birefnet
        );
      case 'sam3':
        return (
          process.env.FAL_MODEL_SAM3?.trim() || FalAIService.DEFAULT_MODELS.sam3
        );
      case 'eraser':
        return (
          process.env.FAL_MODEL_ERASER?.trim() ||
          FalAIService.DEFAULT_MODELS.eraser
        );
    }
  }

  isFiboEraser(): boolean {
    const model = this.getModelForTool('eraser');
    return model.includes('fibo-edit') && model.includes('eraser');
  }

  isEconomyObjectRemoval(): boolean {
    return this.getModelForTool('eraser').includes('object-removal');
  }

  private async runModel<T>(
    model: string,
    payload: Record<string, unknown>,
    timeoutMs = FAL_REQUEST_TIMEOUT_MS
  ): Promise<T> {
    const effectiveKey =
      this.apiKey.trim() || (process.env.FAL_KEY || '').trim();
    if (!effectiveKey) {
      throw new Error('FAL_KEY is not configured');
    }

    const endpoint = `${this.baseUrl.replace(/\/+$/, '')}/${model.replace(/^\/+/, '')}`;
    let lastError: Error | null = null;

    for (let attempt = 0; attempt <= FAL_MAX_RETRIES; attempt++) {
      if (attempt > 0) {
        await sleep(FAL_RETRY_DELAY_MS * attempt);
      }

      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), timeoutMs);

      try {
        const res = await fetch(endpoint, {
          method: 'POST',
          headers: {
            Authorization: `Key ${effectiveKey}`,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify(payload),
          signal: controller.signal as unknown as NodeFetchAbortSignal,
        });

        clearTimeout(timer);

        if (!res.ok) {
          const text = await res.text().catch(() => '');
          const err = new Error(
            `fal.ai ${model} error (${res.status}): ${text.slice(0, 400)}`
          ) as Error & { statusCode?: number };
          err.statusCode = res.status;

          if (RETRYABLE_STATUS.has(res.status) && attempt < FAL_MAX_RETRIES) {
            logger.warn('[FalAI] Retryable error, retrying', {
              model,
              status: res.status,
              attempt: attempt + 1,
            });
            lastError = err;
            continue;
          }
          throw err;
        }

        return (await res.json()) as T;
      } catch (err) {
        clearTimeout(timer);
        if (err instanceof Error && err.name === 'AbortError') {
          lastError = new Error(
            `fal.ai ${model} timed out after ${Math.round(timeoutMs / 1000)}s`
          );
          throw lastError;
        }
        const status = (err as { statusCode?: number })?.statusCode;
        if (status && !RETRYABLE_STATUS.has(status)) {
          throw err;
        }
        lastError = err instanceof Error ? err : new Error(String(err));
        if (attempt >= FAL_MAX_RETRIES) {
          throw lastError;
        }
      }
    }

    throw lastError || new Error(`fal.ai ${model} failed after retries`);
  }

  /**
   * Soft foreground matting via BiRefNet v2 (`model: "Matting"`, `refine_foreground: true`).
   * Returns RGBA PNG URL plus optional raw mask URL in one call.
   */
  async removeBackground(
    imageUrl: string,
    options?: { operatingResolution?: '1024x1024' | '2048x2048' }
  ): Promise<FalRemoveBgResult> {
    const model = this.getModelForTool('birefnet');
    const data = await this.runModel<{
      image?: FalImageRef;
      mask_image?: FalImageRef;
    }>(model, {
      image_url: imageUrl,
      model: 'Matting',
      operating_resolution: options?.operatingResolution ?? '2048x2048',
      refine_foreground: true,
      output_mask: true,
      output_format: 'png',
    });

    const outUrl = data.image?.url;
    if (!outUrl) {
      throw new Error(`fal.ai ${model} returned no image URL`);
    }

    return {
      imageUrl: outUrl,
      ...(data.mask_image?.url ? { maskUrl: data.mask_image.url } : {}),
      model,
    };
  }

  /**
   * Single-image interactive point, box, or text-prompted segmentation via SAM 3.
   */
  async segmentInteractive(
    imageUrl: string,
    params: {
      points?: Array<{ x: number; y: number; label: 0 | 1 }>;
      boxes?: Array<{
        xMin: number;
        yMin: number;
        xMax: number;
        yMax: number;
        objectId?: number;
      }>;
      prompt?: string;
      returnMultipleMasks?: boolean;
    }
  ): Promise<FalSegmentResult> {
    const model = this.getModelForTool('sam3');
    const payload: Record<string, unknown> = {
      image_url: imageUrl,
      apply_mask: false,
      output_format: 'png',
      return_multiple_masks: params.returnMultipleMasks ?? false,
    };

    if (params.prompt && params.prompt.trim().length > 0) {
      payload.prompt = params.prompt.trim();
    }
    if (params.points && params.points.length > 0) {
      payload.point_prompts = params.points.map(p => ({
        x: Math.round(p.x),
        y: Math.round(p.y),
        label: p.label,
      }));
    }
    if (params.boxes && params.boxes.length > 0) {
      payload.box_prompts = params.boxes.map((b, idx) => ({
        x_min: Math.round(b.xMin),
        y_min: Math.round(b.yMin),
        x_max: Math.round(b.xMax),
        y_max: Math.round(b.yMax),
        object_id: b.objectId ?? idx + 1,
      }));
    }

    const data = await this.runModel<{
      image?: FalImageRef;
      masks?: Array<FalImageRef & { score?: number }>;
      scores?: number[];
    }>(model, payload);

    const masks: FalSegmentMask[] = [];
    if (Array.isArray(data.masks)) {
      data.masks.forEach((m, idx) => {
        if (m?.url) {
          const score =
            typeof m.score === 'number'
              ? m.score
              : typeof data.scores?.[idx] === 'number'
                ? data.scores[idx]
                : undefined;
          masks.push({ url: m.url, ...(score !== undefined ? { score } : {}) });
        }
      });
    }
    if (masks.length === 0 && data.image?.url) {
      masks.push({ url: data.image.url, score: 1 });
    }
    if (masks.length === 0) {
      throw new Error(`fal.ai ${model} returned no masks`);
    }

    return { masks, model };
  }

  /**
   * Clean-plate erasure using Bria FIBO-Edit-1.5 Eraser (supports `composite: false`
   * for context-aware shadow/reflection erasure!), Bria Eraser, or `fal-ai/object-removal`.
   *
   * IMPORTANT: Always passes `preserve_alpha` explicitly because `fal-ai/bria/eraser`
   * defaults `preserve_alpha` to `false`.
   */
  async eraseRegion(
    imageUrl: string,
    maskUrl: string,
    options?: { preserveAlpha?: boolean; composite?: boolean }
  ): Promise<FalEraseResult> {
    const model = this.getModelForTool('eraser');
    let payload: Record<string, unknown>;

    if (this.isEconomyObjectRemoval()) {
      payload = {
        image_url: imageUrl,
        mask_url: maskUrl,
        quality: 'high',
      };
    } else if (this.isFiboEraser()) {
      payload = {
        image_url: imageUrl,
        mask_url: maskUrl,
        preserve_alpha: options?.preserveAlpha ?? true,
        composite: options?.composite ?? false,
      };
    } else {
      payload = {
        image_url: imageUrl,
        mask_url: maskUrl,
        preserve_alpha: options?.preserveAlpha ?? true,
      };
    }

    const data = await this.runModel<{
      image?: FalImageRef;
      images?: FalImageRef[];
    }>(model, payload);

    const outUrl = data.image?.url || data.images?.[0]?.url;
    if (!outUrl) {
      throw new Error(`fal.ai ${model} returned no output image URL`);
    }

    return { imageUrl: outUrl, model };
  }
}
