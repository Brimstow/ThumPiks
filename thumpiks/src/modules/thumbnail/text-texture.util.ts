/**
 * Wave 3C-2: Deterministic Built-In & Sharp-Sanitized Custom Text Texture Utilities.
 *
 * - 6 YouTube-tuned procedural seamless tiles (256x256 RGBA -> PNG base64, cached in-memory).
 * - Zero external CDN dependency, zero CORS canvas tainting, crisp at 1280x720 and 320px feed scale.
 * - Custom uploads use a strict 2-stage gate: pre-Sharp magic bytes (PNG/JPEG/WebP ONLY)
 *   followed by Sharp re-encode (512x512 sRGB PNG, metadata stripped, NEVER calls global sharp.block()).
 */

import sharp from 'sharp';
import { z } from 'zod';

export const BUILTIN_TEXTURE_PRESET_IDS = [
  'gold-foil',
  'brushed-chrome',
  'magma-fire',
  'carbon-fiber',
  'distressed-paper',
  'neon-holo',
] as const;

export type BuiltinTexturePresetId =
  (typeof BUILTIN_TEXTURE_PRESET_IDS)[number];

export interface BuiltinTexturePresetMeta {
  id: BuiltinTexturePresetId;
  label: string;
  darkBase: boolean;
  defaultStroke: string;
  swatchGradient: string;
}

export const BUILTIN_TEXTURE_PRESETS_META: BuiltinTexturePresetMeta[] = [
  {
    id: 'gold-foil',
    label: 'Gold Foil',
    darkBase: false,
    defaultStroke: '#000000',
    swatchGradient:
      'linear-gradient(135deg, #9A6500 0%, #F5C542 40%, #FFF6C2 58%, #C98A09 100%)',
  },
  {
    id: 'brushed-chrome',
    label: 'Chrome',
    darkBase: false,
    defaultStroke: '#000000',
    swatchGradient:
      'linear-gradient(135deg, #3A434E 0%, #CBD5E1 42%, #FFFFFF 54%, #7C8794 100%)',
  },
  {
    id: 'magma-fire',
    label: 'Magma',
    darkBase: true,
    defaultStroke: '#000000',
    swatchGradient:
      'linear-gradient(135deg, #991B1B 0%, #FF6B00 48%, #FFF07A 75%, #DC2626 100%)',
  },
  {
    id: 'carbon-fiber',
    label: 'Carbon',
    darkBase: true,
    defaultStroke: '#000000',
    swatchGradient:
      'linear-gradient(135deg, #1F2937 0%, #64748B 48%, #0F172A 100%)',
  },
  {
    id: 'distressed-paper',
    label: 'Paper',
    darkBase: false,
    defaultStroke: '#000000',
    swatchGradient:
      'linear-gradient(135deg, #E5DDD0 0%, #F7F3EB 50%, #D9CFC0 100%)',
  },
  {
    id: 'neon-holo',
    label: 'Neon Holo',
    darkBase: false,
    defaultStroke: '#000000',
    swatchGradient:
      'linear-gradient(135deg, #67E8F9 0%, #F472B6 45%, #FDE047 85%, #67E8F9 100%)',
  },
];

export const TEXT_TEXTURE_BRAND_GRAPHIC_TYPE = 'text-texture';
export const CUSTOM_TEXTURE_MAX_BYTES = 5 * 1024 * 1024;
export const MAX_CUSTOM_TEXTURES_PER_USER = 20;
export const CUSTOM_TEXTURE_OUTPUT_SIZE = 512;
export const BUILTIN_TEXTURE_SIZE = 256;
export const TEXTURE_SCALE_MIN = 0.5;
export const TEXTURE_SCALE_MAX = 2.5;
export const TEXTURE_MAX_INPUT_PIXELS = 16_777_216;
const PNG_COMPRESSION_LEVEL = 6;
const BYTE_MASK = 0xff;
const MAX_SEED_UINT = 0x100000000;

export const TextFillTextureSchema = z
  .object({
    kind: z.enum(['builtin', 'custom']),
    presetId: z.enum(BUILTIN_TEXTURE_PRESET_IDS).optional(),
    assetId: z.string().uuid().optional(),
    scale: z
      .number()
      .finite()
      .min(TEXTURE_SCALE_MIN)
      .max(TEXTURE_SCALE_MAX)
      .optional(),
  })
  .strict()
  .superRefine((val, ctx) => {
    if (val.kind === 'builtin') {
      if (!val.presetId) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message: 'presetId is required when kind is builtin',
        });
      }
      if (val.assetId !== undefined) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message: 'assetId is not allowed when kind is builtin',
        });
      }
    } else {
      if (!val.assetId) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message: 'assetId is required when kind is custom',
        });
      }
      if (val.presetId !== undefined) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message: 'presetId is not allowed when kind is custom',
        });
      }
    }
  });

export type TextFillTexture = z.infer<typeof TextFillTextureSchema>;

export class InvalidTextureError extends Error {
  readonly code: string;
  readonly statusCode: number;

  constructor(code: string, message: string, statusCode = 400) {
    super(message);
    this.name = 'InvalidTextureError';
    this.code = code;
    this.statusCode = statusCode;
  }
}

function clampByte(v: number): number {
  return Math.max(0, Math.min(BYTE_MASK, Math.round(v)));
}

function lerp(a: number, b: number, t: number): number {
  return a + (b - a) * t;
}

function mixRgb(
  c1: [number, number, number],
  c2: [number, number, number],
  t: number
): [number, number, number] {
  const k = Math.max(0, Math.min(1, t));
  return [lerp(c1[0], c2[0], k), lerp(c1[1], c2[1], k), lerp(c1[2], c2[2], k)];
}

/** Deterministic integer hash in [0, 1] for seamless periodic textures. */
function hash2d(x: number, y: number, period: number, seed: number): number {
  const px = ((x % period) + period) % period;
  const py = ((y % period) + period) % period;
  let h = (px * 374761393 + py * 668265263 + seed * 1442695041) >>> 0;
  h = ((h ^ (h >>> 13)) * 1274126177) >>> 0;
  return ((h ^ (h >>> 16)) >>> 0) / MAX_SEED_UINT;
}

function periodicNoise(
  u: number,
  v: number,
  freq: number,
  seed: number
): number {
  const fx = u * freq;
  const fy = v * freq;
  const x0 = Math.floor(fx);
  const y0 = Math.floor(fy);
  const tx = fx - x0;
  const ty = fy - y0;
  const sx = tx * tx * (3 - 2 * tx);
  const sy = ty * ty * (3 - 2 * ty);

  const n00 = hash2d(x0, y0, freq, seed);
  const n10 = hash2d(x0 + 1, y0, freq, seed);
  const n01 = hash2d(x0, y0 + 1, freq, seed);
  const n11 = hash2d(x0 + 1, y0 + 1, freq, seed);
  return lerp(lerp(n00, n10, sx), lerp(n01, n11, sx), sy);
}

function samplePresetRgb(
  presetId: BuiltinTexturePresetId,
  u: number,
  v: number
): [number, number, number] {
  const diag = (u + v) % 1;
  switch (presetId) {
    case 'gold-foil': {
      const crinkle =
        periodicNoise(u, v, 8, 11) * 0.6 + periodicNoise(u, v, 24, 17) * 0.4;
      const sheen = Math.pow(
        Math.max(0, Math.sin((diag * 2 + crinkle * 0.14) * Math.PI)),
        2.2
      );
      const base = mixRgb([154, 101, 0], [245, 197, 66], 0.3 + crinkle * 0.7);
      return mixRgb(base, [255, 246, 194], sheen * 0.85);
    }
    case 'brushed-chrome': {
      const brush =
        periodicNoise(u * 0.25, v, 64, 29) * 0.55 +
        periodicNoise(u, v, 8, 31) * 0.45;
      const band = Math.pow(Math.abs(Math.sin(diag * Math.PI * 2)), 1.6);
      const dark = mixRgb([58, 67, 78], [160, 174, 192], brush);
      return mixRgb(dark, [255, 255, 255], band * 0.82);
    }
    case 'magma-fire': {
      const n1 = periodicNoise(u, v, 6, 41);
      const n2 = periodicNoise(u, v, 14, 47);
      const vein = Math.pow(Math.max(0, 1 - Math.abs(n1 * 2 - 1) * 2.2), 1.5);
      const glow = Math.max(0, Math.min(1, n2 * 0.45 + vein * 0.85));
      if (glow < 0.5) {
        return mixRgb([165, 28, 28], [255, 107, 0], glow * 2);
      }
      return mixRgb([255, 107, 0], [255, 242, 130], (glow - 0.5) * 2);
    }
    case 'carbon-fiber': {
      const cellX = Math.floor(u * 16);
      const cellY = Math.floor(v * 16);
      const localX = (u * 16) % 1;
      const localY = (v * 16) % 1;
      const parity = (cellX + cellY) % 2 === 0;
      const rib = parity
        ? Math.sin(localX * Math.PI)
        : Math.sin(localY * Math.PI);
      const base = parity ? 34 + rib * 44 : 20 + rib * 30;
      // Macro top sheen so carbon stays legible on dark thumbnails
      const sheen = Math.pow(Math.max(0, 1 - v * 0.9), 1.8) * 95;
      const g = clampByte(base + sheen);
      return [g, clampByte(g + 4), clampByte(g + 12)];
    }
    case 'distressed-paper': {
      const fiber =
        periodicNoise(u, v, 10, 61) * 0.55 + periodicNoise(u, v, 32, 67) * 0.45;
      const speck = hash2d(Math.floor(u * 128), Math.floor(v * 128), 128, 71);
      const scratch = speck > 0.965 ? -42 : speck < 0.03 ? 18 : 0;
      const base = mixRgb([216, 206, 190], [247, 243, 235], fiber);
      return [
        clampByte(base[0] + scratch),
        clampByte(base[1] + scratch),
        clampByte(base[2] + scratch),
      ];
    }
    case 'neon-holo': {
      const swirl = diag + periodicNoise(u, v, 4, 83) * 0.16;
      const phase = ((swirl % 1) + 1) % 1;
      const streak = Math.pow(
        Math.max(0, Math.sin((diag * 2 + 0.15) * Math.PI)),
        6
      );
      let c: [number, number, number];
      if (phase < 0.33) {
        c = mixRgb([103, 232, 249], [244, 114, 182], phase / 0.33);
      } else if (phase < 0.66) {
        c = mixRgb([244, 114, 182], [253, 224, 71], (phase - 0.33) / 0.33);
      } else {
        c = mixRgb([253, 224, 71], [103, 232, 249], (phase - 0.66) / 0.34);
      }
      return mixRgb(c, [255, 255, 255], streak * 0.72);
    }
  }
}

export function generateBuiltinTextureRgba(
  presetId: BuiltinTexturePresetId,
  size = BUILTIN_TEXTURE_SIZE
): Uint8Array {
  const buf = new Uint8Array(size * size * 4);
  for (let y = 0; y < size; y++) {
    const v = y / size;
    for (let x = 0; x < size; x++) {
      const u = x / size;
      const [r, g, b] = samplePresetRgb(presetId, u, v);
      const idx = (y * size + x) * 4;
      buf[idx] = clampByte(r);
      buf[idx + 1] = clampByte(g);
      buf[idx + 2] = clampByte(b);
      buf[idx + 3] = 255;
    }
  }
  return buf;
}

const builtinPngBase64Cache = new Map<BuiltinTexturePresetId, string>();

export async function getBuiltinTexturePngBase64(
  presetId: BuiltinTexturePresetId
): Promise<string> {
  const cached = builtinPngBase64Cache.get(presetId);
  if (cached) return cached;

  const rgba = generateBuiltinTextureRgba(presetId, BUILTIN_TEXTURE_SIZE);
  const png = await sharp(Buffer.from(rgba), {
    raw: {
      width: BUILTIN_TEXTURE_SIZE,
      height: BUILTIN_TEXTURE_SIZE,
      channels: 4,
    },
  })
    .png({ compressionLevel: PNG_COMPRESSION_LEVEL, force: true })
    .toBuffer();

  const b64 = png.toString('base64');
  builtinPngBase64Cache.set(presetId, b64);
  return b64;
}

function sniffAllowedRasterFormat(buf: Buffer): 'png' | 'jpeg' | 'webp' | null {
  if (buf.length < 12) return null;
  // PNG: 89 50 4E 47 0D 0A 1A 0A
  if (
    buf[0] === 0x89 &&
    buf[1] === 0x50 &&
    buf[2] === 0x4e &&
    buf[3] === 0x47 &&
    buf[4] === 0x0d &&
    buf[5] === 0x0a &&
    buf[6] === 0x1a &&
    buf[7] === 0x0a
  ) {
    return 'png';
  }
  // JPEG: FF D8 FF
  if (buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) {
    return 'jpeg';
  }
  // WebP: RIFF....WEBP
  if (
    buf[0] === 0x52 &&
    buf[1] === 0x49 &&
    buf[2] === 0x46 &&
    buf[3] === 0x46 &&
    buf[8] === 0x57 &&
    buf[9] === 0x45 &&
    buf[10] === 0x42 &&
    buf[11] === 0x50
  ) {
    return 'webp';
  }
  return null;
}

/**
 * Validates and re-encodes an untrusted user-uploaded texture buffer to a clean
 * 512x512 sRGB PNG with all EXIF/XMP/ICC metadata stripped.
 * Never calls process-global `sharp.block()`.
 */
export async function sanitizeCustomTextTextureBuffer(
  rawBuffer: Buffer
): Promise<Buffer> {
  if (!Buffer.isBuffer(rawBuffer) || rawBuffer.length === 0) {
    throw new InvalidTextureError('EMPTY_TEXTURE', 'Texture file is empty.');
  }
  if (rawBuffer.length > CUSTOM_TEXTURE_MAX_BYTES) {
    throw new InvalidTextureError(
      'TEXTURE_TOO_LARGE',
      'Texture file must be 5 MB or smaller.',
      413
    );
  }

  const sniffed = sniffAllowedRasterFormat(rawBuffer);
  if (!sniffed) {
    throw new InvalidTextureError(
      'INVALID_TEXTURE_FORMAT',
      'Only PNG, JPEG, and WebP images are allowed for custom textures.'
    );
  }

  const opts: sharp.SharpOptions = {
    failOn: 'error',
    limitInputPixels: TEXTURE_MAX_INPUT_PIXELS,
    animated: false,
    pages: 1,
  };

  let meta: sharp.Metadata;
  try {
    meta = await sharp(rawBuffer, opts).metadata();
  } catch {
    throw new InvalidTextureError(
      'INVALID_TEXTURE_IMAGE',
      'Could not decode texture image.'
    );
  }

  if (!meta.format || !['png', 'jpeg', 'webp'].includes(meta.format)) {
    throw new InvalidTextureError(
      'INVALID_TEXTURE_FORMAT',
      'Only static PNG, JPEG, and WebP images are allowed.'
    );
  }
  if ((meta.pages ?? 1) > 1) {
    throw new InvalidTextureError(
      'ANIMATED_TEXTURE_DISALLOWED',
      'Animated images are not supported for custom textures.'
    );
  }

  try {
    return await sharp(rawBuffer, opts)
      .autoOrient()
      .resize(CUSTOM_TEXTURE_OUTPUT_SIZE, CUSTOM_TEXTURE_OUTPUT_SIZE, {
        fit: 'cover',
        position: 'centre',
      })
      .toColorspace('srgb')
      .png({ compressionLevel: PNG_COMPRESSION_LEVEL, force: true })
      .toBuffer();
  } catch {
    throw new InvalidTextureError(
      'INVALID_TEXTURE_IMAGE',
      'Failed to sanitize texture image.'
    );
  }
}

export interface LayerTextureRequirements {
  hasBuiltin: boolean;
  hasCustom: boolean;
  customAssetIds: string[];
}

export function extractLayerTextureRequirements(
  layers: unknown[]
): LayerTextureRequirements {
  let hasBuiltin = false;
  let hasCustom = false;
  const customSet = new Set<string>();

  for (const raw of layers) {
    if (!raw || typeof raw !== 'object') continue;
    const layer = raw as {
      id?: unknown;
      type?: unknown;
      visible?: unknown;
      fillTexture?: unknown;
    };
    const isHeadline = layer.id === 'headline-text';
    if (layer.type !== 'text') continue;
    if (!isHeadline && layer.visible === false) continue;
    if (!layer.fillTexture) continue;

    const parsed = TextFillTextureSchema.safeParse(layer.fillTexture);
    if (!parsed.success) continue;
    if (parsed.data.kind === 'builtin') {
      hasBuiltin = true;
    } else if (parsed.data.assetId) {
      hasCustom = true;
      customSet.add(parsed.data.assetId);
    }
  }

  return {
    hasBuiltin,
    hasCustom,
    customAssetIds: Array.from(customSet),
  };
}
