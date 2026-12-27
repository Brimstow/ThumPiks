import path from 'node:path';
import { randomUUID } from 'node:crypto';
import {
  EXIT_CODES,
  GENERATE_TIMEOUT_MS,
  type GenerationTier,
  type ThumbnailStyle,
} from '../constants.js';
import { redactSecrets } from '../errors.js';
import { preflightOutputPath, writeFileAtomic } from '../fs-atomic.js';
import type { ThumPiksHttpClient } from '../http.js';
import type { OutputWriter } from '../output.js';

export interface GenerateOptions {
  prompt: string;
  variants: number;
  tier: GenerationTier;
  style?: ThumbnailStyle;
  projectId?: string;
  brandKit?: boolean | string;
  outDir?: string;
  idempotencyKey?: string;
}

interface GeneratedVariant {
  id: string;
  title?: string;
  projectId?: string;
  imageUrl?: string;
  exportUrl?: string;
  studioPath?: string;
  studioUrl?: string;
  localPath?: string;
  downloadError?: string;
}

interface GenerateVariantsResponse {
  status?: string;
  projectId?: string;
  projectUrl?: string;
  brandKitApplied?: boolean;
  requested?: number;
  succeeded?: number;
  failed?: number;
  creditsCharged?: number;
  creditsRefunded?: number;
  refundPending?: boolean;
  idempotencyStatus?: 'saved' | 'unknown';
  variants: GeneratedVariant[];
  errors?: Array<{ index: number; message: string }>;
}

function sanitizeFileToken(raw: string): string {
  return raw.replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 48) || 'variant';
}

export async function runGenerate(
  client: ThumPiksHttpClient,
  output: OutputWriter,
  options: GenerateOptions
): Promise<number> {
  // Pre-flight --out directory BEFORE spending credits on generation
  const resolvedOutDir = options.outDir
    ? await preflightOutputPath(options.outDir, 'dir')
    : undefined;

  const idempotencyKey = options.idempotencyKey?.trim() || randomUUID();
  const payload: Record<string, unknown> = {
    prompt: options.prompt,
    variants: options.variants,
    tier: options.tier,
    ...(options.style ? { style: options.style } : {}),
    ...(options.projectId ? { projectId: options.projectId } : {}),
    ...(options.brandKit !== undefined ? { brandKit: options.brandKit } : {}),
  };

  output.info(`Generating ${options.variants} thumbnail variant(s) (${options.tier})...`);

  const res = await client.requestJson<GenerateVariantsResponse>(
    '/api/thumbnails/generate-variants',
    {
      method: 'POST',
      body: payload,
      idempotencyKey,
      timeoutMs: GENERATE_TIMEOUT_MS,
    }
  );

  const data = res.data;
  const warnings: string[] = [];

  if (data.idempotencyStatus === 'unknown') {
    warnings.push(
      'Server reported idempotencyStatus="unknown". Do NOT automatically retry this generate command; inspect saved variants first.'
    );
  }
  if (data.refundPending) {
    warnings.push('A partial credit refund is pending settlement.');
  }

  const variants: GeneratedVariant[] = Array.isArray(data.variants)
    ? data.variants.map(v => ({ ...v }))
    : [];

  if (resolvedOutDir) {
    for (let i = 0; i < variants.length; i += 1) {
      const variant = variants[i]!;
      const exportPath =
        typeof variant.exportUrl === 'string' && variant.exportUrl.startsWith('/')
          ? variant.exportUrl
          : `/api/thumbnails/${encodeURIComponent(variant.id)}/export`;
      try {
        const pngBuffer = await client.downloadPng(exportPath);
        const fileName = `${i + 1}-${sanitizeFileToken(variant.id)}.png`;
        const destPath = path.join(resolvedOutDir, fileName);
        await writeFileAtomic(destPath, pngBuffer);
        variant.localPath = destPath;
      } catch (err) {
        const safeMsg = redactSecrets(
          err instanceof Error ? err.message : String(err)
        );
        variant.downloadError = safeMsg;
        warnings.push(
          `Variant ${variant.id} was generated (idempotencyKey=${idempotencyKey}) but PNG download failed: ${safeMsg}. Recover without regenerating via: thumpiks export ${variant.id} --out <file.png>`
        );
      }
    }
  }

  const outData = {
    ...data,
    idempotencyKey,
    variants,
  };

  output.emitSuccess('generate', outData, { warnings });
  return EXIT_CODES.OK;
}
