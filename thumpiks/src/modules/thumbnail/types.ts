import { z } from 'zod';
import type { Prisma } from '@prisma/client';

/**
 * Zod schema for persisted layered Canvas 2D documents inside Thumbnail.parameters.
 */
export const CanvasDocumentSchema = z.object({
  schemaVersion: z.number().int().min(1),
  canvas: z
    .object({
      width: z.number().positive(),
      height: z.number().positive(),
      backgroundColor: z.string(),
    })
    .optional(),
  layers: z.array(
    z.custom<Prisma.InputJsonObject>(
      val => typeof val === 'object' && val !== null && !Array.isArray(val),
      { message: 'Each layer must be a plain object' }
    )
  ),
  layerOrder: z.array(z.string()),
  updatedAt: z.string().optional(),
});

export type CanvasDocument = z.infer<typeof CanvasDocumentSchema>;

/**
 * Recursively strips NUL bytes (\u0000) from string values before writing to
 * PostgreSQL jsonb columns, which reject embedded NUL characters.
 */
export function stripNulBytes<T>(value: T): T {
  if (typeof value === 'string') {
    return value.split('\u0000').join('') as unknown as T;
  }
  if (Array.isArray(value)) {
    return value.map(item => stripNulBytes(item)) as unknown as T;
  }
  if (value !== null && typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      out[k] = stripNulBytes(v);
    }
    return out as T;
  }
  return value;
}

/**
 * Zod schema for Thumbnail.parameters JSON column.
 *
 * This column stores different shapes depending on how the thumbnail was created:
 * - AI generation: { style, variation, aiGenerated, ... }
 * - Canvas editor: { width, height, tool, canvasDocument }
 * - Video URL import: { videoUrl, videoId, platform, generatedFrom, ... }
 * - Edits/processing: { edits, processedImageUrl, ... }
 * - Share links: { shareToken, shareExpiresAt, ... }
 *
 * Uses .passthrough() to allow extra/variant-specific fields while
 * validating the known optional fields that are commonly used.
 */
export const ThumbnailParametersSchema = z
  .object({
    style: z.string().optional(),
    width: z.number().optional(),
    height: z.number().optional(),
    tool: z.string().optional(),
    aiGenerated: z.boolean().optional(),
    variation: z.number().optional(),
    platform: z.string().optional(),
    videoUrl: z.string().optional(),
    videoId: z.string().optional(),
    generatedFrom: z.string().optional(),
    canvasDocument: CanvasDocumentSchema.optional(),
  })
  .passthrough();

export type ThumbnailParameters = z.infer<typeof ThumbnailParametersSchema>;
