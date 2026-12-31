import fs from 'node:fs/promises';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import {
  EXIT_CODES,
  GENERATE_TIMEOUT_MS,
  type GenerationTier,
  type ThumbnailStyle,
} from '../constants.js';
import { CliError, redactSecrets } from '../errors.js';
import { preflightOutputPath, writeFileAtomic } from '../fs-atomic.js';
import type { ThumPiksHttpClient } from '../http.js';
import type { OutputWriter } from '../output.js';
import {
  resolveAvatarReference,
  type CliExpressionTag,
} from './avatars.js';

export interface GenerateOptions {
  prompt: string;
  variants: number;
  tier: GenerationTier;
  style?: ThumbnailStyle;
  projectId?: string;
  brandKit?: boolean | string;
  outDir?: string;
  idempotencyKey?: string;
  faces?: string[];
  faceAssets?: string[];
  brandPhotos?: string[];
  avatar?: string;
  expression?: CliExpressionTag;
  logo?: string;
  logoAsset?: string;
  screenshot?: string;
  screenshotAsset?: string;
  inspire?: string;
  headline?: string;
  noText?: boolean;
  flat?: boolean;
}

interface GeneratedVariant {
  id: string;
  title?: string;
  projectId?: string;
  imageUrl?: string;
  exportUrl?: string;
  studioPath?: string;
  studioUrl?: string;
  layered?: boolean;
  archetype?: string;
  textLane?: string;
  headline?: string;
  localPath?: string;
  downloadError?: string;
}

interface GenerateVariantsResponse {
  status?: string;
  projectId?: string;
  projectUrl?: string;
  brandKitApplied?: boolean;
  plannerFallback?: boolean;
  plannerFallbackReason?: string;
  plannerModel?: string;
  warnings?: string[];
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

const MAX_LOCAL_ASSET_BYTES = 5 * 1024 * 1024;
const MAX_COMBINED_JSON_BYTES = 8 * 1024 * 1024;

function sanitizeFileToken(raw: string): string {
  return raw.replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 48) || 'variant';
}

function mimeFromExtension(filePath: string, role: 'face' | 'logo' | 'screenshot' | 'inspire'): string {
  const ext = path.extname(filePath).toLowerCase();
  if (ext === '.png') return 'image/png';
  if (ext === '.jpg' || ext === '.jpeg') return 'image/jpeg';
  if (ext === '.webp') return 'image/webp';
  if (ext === '.svg') {
    if (role !== 'logo') {
      throw new CliError(
        `SVG files are only supported for --logo (got "${filePath}" for --${role}).`,
        { code: 'INVALID_ASSETS', exitCode: EXIT_CODES.USAGE }
      );
    }
    return 'image/svg+xml';
  }
  throw new CliError(
    `Unsupported image extension "${ext || '(none)'}" for --${role}. Use .png, .jpg, .webp${role === 'logo' ? ', or .svg' : ''}.`,
    { code: 'INVALID_ASSETS', exitCode: EXIT_CODES.USAGE }
  );
}

async function resolveAssetInput(
  raw: string,
  role: 'face' | 'logo' | 'screenshot' | 'inspire'
): Promise<string> {
  const trimmed = raw.trim();
  if (trimmed.startsWith('data:image/')) {
    return trimmed;
  }
  if (/^https?:\/\//i.test(trimmed)) {
    if (role === 'inspire') {
      // Server validates strictly to YouTube ID + i.ytimg.com (zero SSRF)
      return trimmed;
    }
    throw new CliError(
      `--${role} must be a local file path (remote URLs are only accepted on --inspire for YouTube links).`,
      { code: 'INVALID_ASSETS', exitCode: EXIT_CODES.USAGE }
    );
  }

  const resolved = path.resolve(trimmed);
  let stat;
  try {
    stat = await fs.stat(resolved);
  } catch {
    throw new CliError(`Asset file not found for --${role}: "${trimmed}".`, {
      code: 'ASSET_NOT_FOUND',
      exitCode: EXIT_CODES.USAGE,
    });
  }
  if (!stat.isFile()) {
    throw new CliError(`Asset path for --${role} is not a file: "${trimmed}".`, {
      code: 'INVALID_ASSETS',
      exitCode: EXIT_CODES.USAGE,
    });
  }
  if (stat.size === 0 || stat.size > MAX_LOCAL_ASSET_BYTES) {
    throw new CliError(
      `Asset file for --${role} must be between 1 byte and 5 MiB (got ${stat.size} bytes).`,
      { code: 'INVALID_ASSETS', exitCode: EXIT_CODES.USAGE }
    );
  }

  const mime = mimeFromExtension(resolved, role);
  const buf = await fs.readFile(resolved);
  return `data:${mime};base64,${buf.toString('base64')}`;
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

  // Resolve and validate typed reference assets BEFORE spending credits
  const assets: Record<string, unknown> = {};
  if (options.faces && options.faces.length > 0) {
    const faceUris: string[] = [];
    for (const facePath of options.faces) {
      faceUris.push(await resolveAssetInput(facePath, 'face'));
    }
    assets.faces = faceUris;
  }
  if (options.faceAssets && options.faceAssets.length > 0) {
    assets.faceAssetIds = options.faceAssets;
  }
  if (options.brandPhotos && options.brandPhotos.length > 0) {
    assets.brandPhotoIds = options.brandPhotos;
  }
  if (options.logo) {
    assets.logo = await resolveAssetInput(options.logo, 'logo');
  }
  if (options.logoAsset) {
    assets.logoAssetId = options.logoAsset;
  }
  if (options.screenshot) {
    assets.screenshot = await resolveAssetInput(options.screenshot, 'screenshot');
  }
  if (options.screenshotAsset) {
    assets.screenshotAssetId = options.screenshotAsset;
  }
  if (options.inspire) {
    assets.inspire = await resolveAssetInput(options.inspire, 'inspire');
  }
  if (options.avatar) {
    assets.avatarId = await resolveAvatarReference(client, options.avatar);
    if (options.expression) {
      assets.expression = options.expression;
    }
  }

  const idempotencyKey = options.idempotencyKey?.trim() || randomUUID();
  const payload: Record<string, unknown> = {
    prompt: options.prompt,
    variants: options.variants,
    tier: options.tier,
    layered: !options.flat,
    ...(options.style ? { style: options.style } : {}),
    ...(options.projectId ? { projectId: options.projectId } : {}),
    ...(options.brandKit !== undefined ? { brandKit: options.brandKit } : {}),
    ...(options.headline ? { headline: options.headline } : {}),
    ...(options.noText ? { noText: true } : {}),
    ...(Object.keys(assets).length > 0 ? { assets } : {}),
  };

  const payloadBytes = Buffer.byteLength(JSON.stringify(payload), 'utf8');
  if (payloadBytes > MAX_COMBINED_JSON_BYTES) {
    throw new CliError(
      `Combined request payload (${(payloadBytes / (1024 * 1024)).toFixed(1)} MiB) exceeds the ${(MAX_COMBINED_JSON_BYTES / (1024 * 1024)).toFixed(0)} MiB limit. Compress or remove one or more reference images before generating.`,
      { code: 'PAYLOAD_TOO_LARGE', exitCode: EXIT_CODES.USAGE }
    );
  }

  if (!output.jsonMode) {
    output.info(`Generating ${options.variants} thumbnail variant(s) (${options.tier})...`);
  }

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
  if (data.plannerFallback) {
    const safeModel = data.plannerModel ? redactSecrets(data.plannerModel) : '';
    const safeReason = data.plannerFallbackReason
      ? redactSecrets(data.plannerFallbackReason)
      : '';
    const modelNote = safeModel ? ` (model=${safeModel}` : '';
    const reasonNote = safeReason
      ? `${modelNote ? ', ' : ' ('}reason=${safeReason})`
      : modelNote
        ? ')'
        : '';
    warnings.push(
      `Planner fell back to deterministic bet layout for this batch${modelNote}${reasonNote}.`
    );
  }
  const serverWarnings: string[] = [];
  if (Array.isArray(data.warnings)) {
    for (const w of data.warnings) {
      if (typeof w === 'string' && w.trim()) {
        const clean = redactSecrets(w.trim());
        serverWarnings.push(clean);
        warnings.push(clean);
      }
    }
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

  const { warnings: _rawServerWarnings, ...dataRest } = data;
  const outData = {
    ...dataRest,
    ...(serverWarnings.length > 0 ? { warnings: serverWarnings } : {}),
    idempotencyKey,
    variants,
  };

  output.emitSuccess('generate', outData, { warnings });
  return EXIT_CODES.OK;
}
