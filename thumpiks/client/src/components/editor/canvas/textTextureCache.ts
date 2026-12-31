/**
 * Wave 3C-2: Deterministic Browser Texture Tile Cache for Canvas 2D Text Fills.
 *
 * Mirrors `src/modules/thumbnail/text-texture.util.ts` so Canvas 2D preview/export
 * and server `@resvg/resvg-js` output match 1:1 with zero external CDN latency and
 * zero canvas CORS tainting.
 */

import { authGet } from '../../../utils/api';
import type {
  BuiltinTexturePresetId,
  Layer,
  TextFillTexture,
  TextLayer,
} from '../types/editor.types';

export interface BuiltinTexturePresetMeta {
  id: BuiltinTexturePresetId;
  label: string;
  darkBase: boolean;
  defaultStroke: string;
  swatchGradient: string;
}

export const BUILTIN_TEXTURE_PRESETS: BuiltinTexturePresetMeta[] = [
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

const TILE_SIZE = 256;
const MAX_SEED_UINT = 0x100000000;

function clampByte(v: number): number {
  return Math.max(0, Math.min(255, Math.round(v)));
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

function hash2d(x: number, y: number, period: number, seed: number): number {
  const px = ((x % period) + period) % period;
  const py = ((y % period) + period) % period;
  let h = (px * 374761393 + py * 668265263 + seed * 1442695041) >>> 0;
  h = ((h ^ (h >>> 13)) * 1274126177) >>> 0;
  return ((h ^ (h >>> 16)) >>> 0) / MAX_SEED_UINT;
}

function periodicNoise(u: number, v: number, freq: number, seed: number): number {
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
      // Integer periods on both U and V guarantee seamless horizontal & vertical tiling
      const brush =
        periodicNoise(u, v, 16, 29) * 0.45 +
        periodicNoise(u, v * 4, 16, 31) * 0.55;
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
      // Periodic macro sheen wraps seamlessly across top/bottom tile edges
      const sheen = (0.5 + 0.5 * Math.cos(v * Math.PI * 2)) * 88;
      const g = clampByte(base + sheen);
      return [g, clampByte(g + 4), clampByte(g + 12)];
    }
    case 'distressed-paper': {
      const fiber =
        periodicNoise(u, v, 10, 61) * 0.55 +
        periodicNoise(u, v, 32, 67) * 0.45;
      const speck = hash2d(
        Math.floor(u * 128),
        Math.floor(v * 128),
        128,
        71
      );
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

const KNOWN_PRESET_IDS = new Set<string>(
  BUILTIN_TEXTURE_PRESETS.map((p) => p.id)
);
const FAILED_RETRY_MS = 30_000;

const builtinCanvasCache = new Map<BuiltinTexturePresetId, HTMLCanvasElement>();
const customImageCache = new Map<string, HTMLImageElement>();
const customObjectUrlCache = new Map<string, string>();
const customLoadingPromises = new Map<string, Promise<HTMLImageElement | null>>();
const failedCustomTextureAt = new Map<string, number>();
const customTextureGen = new Map<string, number>();

function getBuiltinTextureCanvas(
  presetId: BuiltinTexturePresetId
): HTMLCanvasElement | null {
  if (!KNOWN_PRESET_IDS.has(presetId)) return null;
  const cached = builtinCanvasCache.get(presetId);
  if (cached) return cached;
  if (typeof document === 'undefined') return null;

  const canvas = document.createElement('canvas');
  canvas.width = TILE_SIZE;
  canvas.height = TILE_SIZE;
  const ctx = canvas.getContext('2d');
  if (!ctx || typeof ctx.createImageData !== 'function') return null;

  const imgData = ctx.createImageData(TILE_SIZE, TILE_SIZE);
  const buf = imgData.data;
  for (let y = 0; y < TILE_SIZE; y++) {
    const v = y / TILE_SIZE;
    for (let x = 0; x < TILE_SIZE; x++) {
      const u = x / TILE_SIZE;
      const [r, g, b] = samplePresetRgb(presetId, u, v);
      const idx = (y * TILE_SIZE + x) * 4;
      buf[idx] = clampByte(r);
      buf[idx + 1] = clampByte(g);
      buf[idx + 2] = clampByte(b);
      buf[idx + 3] = 255;
    }
  }
  ctx.putImageData(imgData, 0, 0);
  builtinCanvasCache.set(presetId, canvas);
  return canvas;
}

export function getResolvedTextureSource(
  texture: TextFillTexture | null | undefined,
  onReady?: () => void
): CanvasImageSource | null {
  if (!texture) return null;
  if (texture.kind === 'builtin' && texture.presetId) {
    return getBuiltinTextureCanvas(texture.presetId);
  }
  if (texture.kind === 'custom' && texture.assetId) {
    const existing = customImageCache.get(texture.assetId);
    if (existing && existing.complete && existing.naturalWidth > 0) {
      return existing;
    }
    const failedAt = failedCustomTextureAt.get(texture.assetId);
    if (failedAt !== undefined && Date.now() - failedAt < FAILED_RETRY_MS) {
      return null;
    }
    if (!customLoadingPromises.has(texture.assetId)) {
      void ensureCustomTextureLoaded(texture.assetId).then((img) => {
        if (img && onReady) onReady();
      });
    }
  }
  return null;
}

export async function ensureCustomTextureLoaded(
  assetId: string
): Promise<HTMLImageElement | null> {
  const cached = customImageCache.get(assetId);
  if (cached && cached.complete && cached.naturalWidth > 0) return cached;

  const failedAt = failedCustomTextureAt.get(assetId);
  if (failedAt !== undefined && Date.now() - failedAt < FAILED_RETRY_MS) {
    return null;
  }

  const inflight = customLoadingPromises.get(assetId);
  if (inflight) return inflight;

  const genAtStart = customTextureGen.get(assetId) ?? 0;
  const promise = (async () => {
    let objUrl: string | null = null;
    try {
      const res = await authGet(
        `/api/brand-kit/text-textures/${encodeURIComponent(assetId)}/content`
      );
      if (!res.ok) {
        if ((customTextureGen.get(assetId) ?? 0) === genAtStart) {
          failedCustomTextureAt.set(assetId, Date.now());
        }
        return null;
      }
      const blob = await res.blob();
      objUrl = URL.createObjectURL(blob);
      const img = new Image();
      img.crossOrigin = 'anonymous';
      img.src = objUrl;
      if (typeof img.decode === 'function') {
        await img.decode();
      } else {
        await new Promise<void>((resolve, reject) => {
          img.onload = () => resolve();
          img.onerror = () => reject(new Error('Image decode failed'));
        });
      }
      // Abort storing if deleted or cache cleared while request was in flight
      if ((customTextureGen.get(assetId) ?? 0) !== genAtStart) {
        URL.revokeObjectURL(objUrl);
        return null;
      }
      const prevUrl = customObjectUrlCache.get(assetId);
      if (prevUrl && prevUrl !== objUrl) {
        URL.revokeObjectURL(prevUrl);
      }
      failedCustomTextureAt.delete(assetId);
      customObjectUrlCache.set(assetId, objUrl);
      customImageCache.set(assetId, img);
      return img;
    } catch {
      if (objUrl) {
        URL.revokeObjectURL(objUrl);
      }
      if ((customTextureGen.get(assetId) ?? 0) === genAtStart) {
        failedCustomTextureAt.set(assetId, Date.now());
      }
      return null;
    } finally {
      if ((customTextureGen.get(assetId) ?? 0) === genAtStart) {
        customLoadingPromises.delete(assetId);
      }
    }
  })();

  customLoadingPromises.set(assetId, promise);
  return promise;
}

export async function preloadLayerTextures(
  layers: Layer[]
): Promise<{ failedAssetIds: string[] }> {
  const customIds = new Set<string>();
  for (const layer of layers) {
    if (layer.type !== 'text' || !layer.visible) continue;
    const tl = layer as TextLayer;
    if (tl.fillTexture?.kind === 'builtin' && tl.fillTexture.presetId) {
      getBuiltinTextureCanvas(tl.fillTexture.presetId);
    } else if (tl.fillTexture?.kind === 'custom' && tl.fillTexture.assetId) {
      customIds.add(tl.fillTexture.assetId);
    }
  }
  const ids = Array.from(customIds);
  const results = await Promise.all(
    ids.map(async (id) => ({ id, img: await ensureCustomTextureLoaded(id) }))
  );
  const failedAssetIds = results.filter((r) => !r.img).map((r) => r.id);
  return { failedAssetIds };
}

export function createScaledTexturePattern(
  ctx: CanvasRenderingContext2D,
  texture: TextFillTexture | null | undefined,
  onReady?: () => void,
  glyphTransform?: { x: number; y: number; rotationRad: number }
): CanvasPattern | null {
  if (!texture || typeof ctx.createPattern !== 'function') return null;
  const source = getResolvedTextureSource(texture, onReady);
  if (!source) return null;
  const pat = ctx.createPattern(source, 'repeat');
  if (!pat) return null;

  const rawScale = Number(texture.scale ?? 1);
  const clampedScale = Number.isFinite(rawScale)
    ? Math.max(0.5, Math.min(2.5, rawScale))
    : 1;
  // Normalize 512x512 custom textures to match 256px logical tile base
  const srcWidth =
    typeof HTMLImageElement !== 'undefined' && source instanceof HTMLImageElement
      ? source.naturalWidth || TILE_SIZE
      : TILE_SIZE;
  const norm = srcWidth > 0 ? TILE_SIZE / srcWidth : 1;
  const factor = Math.max(0.05, clampedScale * norm);

  if (
    typeof pat.setTransform === 'function' &&
    typeof DOMMatrix === 'function'
  ) {
    let m = new DOMMatrix();
    // Compensate per-glyph transform on curved text so texture stays continuous across letters
    if (glyphTransform) {
      m = m
        .rotate((-glyphTransform.rotationRad * 180) / Math.PI)
        .translate(-glyphTransform.x, -glyphTransform.y);
    }
    m = m.scale(factor, factor);
    pat.setTransform(m);
  }
  return pat;
}

export function clearCustomTextureFromCache(assetId: string): void {
  customTextureGen.set(assetId, (customTextureGen.get(assetId) ?? 0) + 1);
  const objUrl = customObjectUrlCache.get(assetId);
  if (objUrl) {
    URL.revokeObjectURL(objUrl);
    customObjectUrlCache.delete(assetId);
  }
  customImageCache.delete(assetId);
  customLoadingPromises.delete(assetId);
  failedCustomTextureAt.delete(assetId);
}

export function clearAllCustomTexturesFromCache(): void {
  const allIds = new Set<string>([
    ...customObjectUrlCache.keys(),
    ...customImageCache.keys(),
    ...customLoadingPromises.keys(),
    ...failedCustomTextureAt.keys(),
  ]);
  for (const id of allIds) {
    customTextureGen.set(id, (customTextureGen.get(id) ?? 0) + 1);
  }
  for (const objUrl of customObjectUrlCache.values()) {
    URL.revokeObjectURL(objUrl);
  }
  customObjectUrlCache.clear();
  customImageCache.clear();
  customLoadingPromises.clear();
  failedCustomTextureAt.clear();
}
