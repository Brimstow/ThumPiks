/**
 * WCAG 2.2 Relative Luminance & Adaptive Directional Contrast Scrim Solver.
 * Uses the official IEC 61966-2-1 linearization threshold (0.04045) and solves
 * scrim opacity in Canvas 2D's actual gamma-encoded sRGB compositing space.
 */

import type { ShapeLayer } from '../types/editor.types';

export interface RgbColor {
  r: number; // 0..255
  g: number; // 0..255
  b: number; // 0..255
}

export function hexToRgb(hex: string): RgbColor {
  const cleaned = hex.trim().replace(/^#/, '');
  if (cleaned.length === 3) {
    return {
      r: parseInt(cleaned[0] + cleaned[0], 16) || 0,
      g: parseInt(cleaned[1] + cleaned[1], 16) || 0,
      b: parseInt(cleaned[2] + cleaned[2], 16) || 0,
    };
  }
  const rgbaMatch = hex.match(/rgba?\(\s*(\d+)\s*,\s*(\d+)\s*,\s*(\d+)/i);
  if (rgbaMatch) {
    return {
      r: Number(rgbaMatch[1]) || 0,
      g: Number(rgbaMatch[2]) || 0,
      b: Number(rgbaMatch[3]) || 0,
    };
  }
  return {
    r: parseInt(cleaned.substring(0, 2), 16) || 0,
    g: parseInt(cleaned.substring(2, 4), 16) || 0,
    b: parseInt(cleaned.substring(4, 6), 16) || 0,
  };
}

function linearizeChannel(channel8bit: number): number {
  const s = Math.max(0, Math.min(1, channel8bit / 255));
  return s <= 0.04045 ? s / 12.92 : Math.pow((s + 0.055) / 1.055, 2.4);
}

/** W3C WCAG 2.2 relative luminance in [0, 1]. */
export function relativeLuminance(rgb: RgbColor): number {
  return (
    0.2126 * linearizeChannel(rgb.r) +
    0.7152 * linearizeChannel(rgb.g) +
    0.0722 * linearizeChannel(rgb.b)
  );
}

/** W3C WCAG 2.2 contrast ratio in [1, 21]. */
export function contrastRatio(fg: RgbColor, bg: RgbColor): number {
  const l1 = relativeLuminance(fg);
  const l2 = relativeLuminance(bg);
  const light = Math.max(l1, l2);
  const dark = Math.min(l1, l2);
  return (light + 0.05) / (dark + 0.05);
}

/** Blend scrim color over background in Canvas 2D sRGB compositing space. */
function blendSrgb(scrim: RgbColor, bg: RgbColor, alpha: number): RgbColor {
  const a = Math.max(0, Math.min(1, alpha));
  return {
    r: a * scrim.r + (1 - a) * bg.r,
    g: a * scrim.g + (1 - a) * bg.g,
    b: a * scrim.b + (1 - a) * bg.b,
  };
}

/**
 * 10-iteration binary search solving the minimum scrim opacity in [0, 1]
 * required to reach `targetContrast` (default WCAG AAA 7.0:1).
 */
export function solveScrimOpacityForContrast(
  bgRgb: RgbColor,
  textHex: string,
  scrimHex = '#000000',
  targetContrast = 7.0
): number {
  const textRgb = hexToRgb(textHex);
  const scrimRgb = hexToRgb(scrimHex);

  if (contrastRatio(textRgb, bgRgb) >= targetContrast) {
    return 0;
  }
  if (contrastRatio(textRgb, scrimRgb) < targetContrast) {
    return 1;
  }

  let low = 0;
  let high = 1;
  for (let i = 0; i < 10; i++) {
    const mid = (low + high) / 2;
    const effective = blendSrgb(scrimRgb, bgRgb, mid);
    if (contrastRatio(textRgb, effective) >= targetContrast) {
      high = mid;
    } else {
      low = mid;
    }
  }
  return Math.round(high * 1000) / 1000;
}

/**
 * Samples the 90th-percentile brightest (for light text) or 10th-percentile darkest
 * (for dark text) pixel RGB in a canvas rectangle. Falls back gracefully if tainted.
 */
export function sampleRegionPercentileRgb(
  ctx: CanvasRenderingContext2D,
  x: number,
  y: number,
  w: number,
  h: number,
  preferBright = true
): RgbColor {
  try {
    const sx = Math.max(0, Math.floor(x));
    const sy = Math.max(0, Math.floor(y));
    const sw = Math.max(1, Math.min(ctx.canvas.width - sx, Math.ceil(w)));
    const sh = Math.max(1, Math.min(ctx.canvas.height - sy, Math.ceil(h)));
    const data = ctx.getImageData(sx, sy, sw, sh).data;

    const samples: Array<{ lum: number; rgb: RgbColor }> = [];
    const stride = Math.max(1, Math.floor((sw * sh) / 600));
    for (let i = 0; i < sw * sh; i += stride) {
      const idx = i * 4;
      const rgb = { r: data[idx], g: data[idx + 1], b: data[idx + 2] };
      samples.push({ lum: relativeLuminance(rgb), rgb });
    }
    if (samples.length === 0) return { r: 128, g: 128, b: 128 };
    samples.sort((a, b) => a.lum - b.lum);
    const pickIdx = preferBright
      ? Math.min(samples.length - 1, Math.floor(samples.length * 0.9))
      : Math.floor(samples.length * 0.1);
    return samples[pickIdx].rgb;
  } catch {
    // Tainted or empty canvas fallback
    return preferBright ? { r: 180, g: 180, b: 180 } : { r: 60, g: 60, b: 60 };
  }
}

/** 11-stop eased scrim alpha ramp matching server compositor (eliminates Mach banding). */
export const SCRIM_EASING_STOPS: ReadonlyArray<readonly [number, number]> = [
  [0.0, 1.0],
  [0.25, 0.94],
  [0.45, 0.86],
  [0.55, 0.8],
  [0.65, 0.62],
  [0.74, 0.42],
  [0.82, 0.24],
  [0.89, 0.11],
  [0.94, 0.04],
  [0.975, 0.01],
  [1.0, 0.0],
];

/** Renders a directional or radial adaptive contrast scrim layer. */
export function renderScrimLayer(
  ctx: CanvasRenderingContext2D,
  layer: ShapeLayer
): void {
  const cfg = layer.scrimConfig;
  if (!cfg) return;
  const { width: w, height: h } = layer.transform;
  const rgb = hexToRgb(cfg.color || '#000000');
  const maxAlpha = Math.max(0, Math.min(1, cfg.opacity));
  const cov = Math.max(0.2, Math.min(1, cfg.coverage || 0.55));

  const applyEasedStops = (grad: CanvasGradient): void => {
    for (const [offset, factor] of SCRIM_EASING_STOPS) {
      grad.addColorStop(
        offset,
        `rgba(${rgb.r}, ${rgb.g}, ${rgb.b}, ${(maxAlpha * factor).toFixed(4)})`
      );
    }
  };

  if (cfg.direction === 'radial') {
    const rx = w / 2;
    const ry = h / 2;
    const rad = Math.max(rx, ry) * cov;
    const grad = ctx.createRadialGradient(rx, ry, 0, rx, ry, rad);
    applyEasedStops(grad);
    ctx.fillStyle = grad;
    ctx.fillRect(0, 0, w, h);
    return;
  }

  let grad: CanvasGradient;
  switch (cfg.direction) {
    case 'right':
      grad = ctx.createLinearGradient(w, 0, w * (1 - cov), 0);
      break;
    case 'top':
      grad = ctx.createLinearGradient(0, 0, 0, h * cov);
      break;
    case 'bottom':
      grad = ctx.createLinearGradient(0, h, 0, h * (1 - cov));
      break;
    case 'left':
    default:
      grad = ctx.createLinearGradient(0, 0, w * cov, 0);
      break;
  }
  applyEasedStops(grad);
  ctx.fillStyle = grad;
  ctx.fillRect(0, 0, w, h);
}
