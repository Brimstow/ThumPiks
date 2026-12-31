/**
 * YouTube-Native Typography Engine for HTML5 Canvas 2D.
 * - True outer-only strokes (lineWidth * 2, strokeText before fillText, round joins, miterLimit=2)
 * - Global multi-pass order (background/highlights -> Lift/hard shadows -> outer strokes -> clean fills)
 * - Per-word rich styling (TextStyleRun[]) compatible with flat & curved text
 * - Canva-style Curve slider (-100..+100) with Intl.Segmenter, prefix-diff kerning, and O(1) polar hit-test
 * - Non-arc warps (arch, wave, bulge, perspective) via 2x supersampled vertical slice drawImage()
 * - Emoji stroke guard & RTL/Arabic shaping preservation
 * - Deterministic document.fonts.load(font, actualText)
 */

import type { Layer, LayerTransform, TextLayer } from '../types/editor.types';
import { parseTextShadow } from '../../../constants/text-styles';
import { acquireScratchCanvas, getSrgbContext, releaseScratchCanvas } from './scratchCanvasPool';
import { createScaledTexturePattern } from './textTextureCache';

export const TEXT_BOX_PAD_X = 16;
export const TEXT_BOX_PAD_Y = 12;

let cachedMeasureCtx: CanvasRenderingContext2D | null | undefined;
function getMeasureContext(): CanvasRenderingContext2D | null {
  if (cachedMeasureCtx !== undefined) return cachedMeasureCtx;
  if (typeof document === 'undefined') {
    cachedMeasureCtx = null;
    return null;
  }
  try {
    const c = document.createElement('canvas');
    c.width = 1;
    c.height = 1;
    cachedMeasureCtx = c.getContext('2d');
  } catch {
    cachedMeasureCtx = null;
  }
  return cachedMeasureCtx;
}

const EMOJI_RE = /\p{Extended_Pictographic}/u;
const RTL_RE = /[\u0591-\u07FF\uFB1D-\uFDFD\uFE70-\uFEFC]/;
const FULL_TURN_RAD = Math.PI * 2 * 0.95;

export function applyTextTransform(
  text: string,
  transform: TextLayer['textTransform']
): string {
  switch (transform) {
    case 'uppercase':
      return text.toUpperCase();
    case 'lowercase':
      return text.toLowerCase();
    case 'capitalize':
      return text.replace(/\b\w/g, (c) => c.toUpperCase());
    case 'none':
    default:
      return text;
  }
}

export function isEmojiGrapheme(seg: string): boolean {
  return EMOJI_RE.test(seg);
}

export function isRtlText(text: string): boolean {
  return RTL_RE.test(text);
}

export function segmentGraphemes(text: string): string[] {
  if (!text) return [];
  if (typeof Intl !== 'undefined' && typeof Intl.Segmenter === 'function') {
    const seg = new Intl.Segmenter(undefined, { granularity: 'grapheme' });
    return Array.from(seg.segment(text), (s) => s.segment);
  }
  return Array.from(text);
}

let cachedLetterSpacingSupport: boolean | null = null;
export function supportsCanvasLetterSpacing(ctx: CanvasRenderingContext2D): boolean {
  if (cachedLetterSpacingSupport !== null) return cachedLetterSpacingSupport;
  try {
    const styled = ctx as CanvasRenderingContext2D & { letterSpacing?: string };
    if (!('letterSpacing' in styled)) {
      cachedLetterSpacingSupport = false;
      return false;
    }
    const prev = styled.letterSpacing;
    styled.letterSpacing = '1px';
    cachedLetterSpacingSupport = styled.letterSpacing === '1px';
    styled.letterSpacing = prev ?? '0px';
  } catch {
    cachedLetterSpacingSupport = false;
  }
  return cachedLetterSpacingSupport;
}

function setLetterSpacing(ctx: CanvasRenderingContext2D, px: number): void {
  if (supportsCanvasLetterSpacing(ctx)) {
    (ctx as CanvasRenderingContext2D & { letterSpacing: string }).letterSpacing = `${px}px`;
  }
}

/**
 * Forces loading of matching @font-face subsets for every visible TextLayer
 * by passing the ACTUAL rendered caption text (avoids the Google Fonts unicode-range space trap).
 */
export async function ensureFontsLoaded(layers: Layer[]): Promise<void> {
  if (typeof document === 'undefined' || !('fonts' in document)) return;
  const loads: Array<Promise<FontFace[]>> = [];
  for (const layer of layers) {
    if (layer.type !== 'text' || !layer.visible) continue;
    const tl = layer as TextLayer;
    const text = applyTextTransform(tl.content || ' ', tl.textTransform);
    const family = tl.fontFamily.split(',')[0].trim();
    const weight = tl.fontWeight || 700;
    const stylePrefix = tl.fontStyle === 'italic' ? 'italic ' : '';
    const size = Math.max(12, Math.round(tl.fontSize || 48));
    loads.push(
      document.fonts
        .load(`${stylePrefix}${weight} ${size}px ${family}`, text)
        .catch(() => [])
    );
    // Also load any styleRun custom weights / italic styles with their actual text subset
    if (tl.styleRuns) {
      for (const run of tl.styleRuns) {
        if (run.fontWeight || run.fontStyle) {
          const runWeight = run.fontWeight ?? weight;
          const runStylePrefix =
            (run.fontStyle ?? tl.fontStyle) === 'italic' ? 'italic ' : '';
          loads.push(
            document.fonts
              .load(
                `${runStylePrefix}${runWeight} ${size}px ${family}`,
                text.slice(run.start, run.end) || ' '
              )
              .catch(() => [])
          );
        }
      }
    }
  }
  await Promise.allSettled(loads);
  try {
    await document.fonts.ready;
  } catch {
    // Ignore FontFaceSet rejection
  }
}

export interface ResolvedCharStyle {
  fill: string;
  fillGradient?: { top: string; bottom: string } | undefined;
  stroke: string | undefined;
  highlightBg: string | undefined;
  highlightPadX: number;
  highlightPadY: number;
  highlightRadius: number;
  fontWeight: number;
  fontStyle: 'normal' | 'italic';
  fontScale: number;
}

export function getStyleAtIndex(
  layer: TextLayer,
  charIndex: number
): ResolvedCharStyle {
  let style: ResolvedCharStyle = {
    fill: layer.fill,
    ...(layer.fillGradient ? { fillGradient: layer.fillGradient } : {}),
    stroke: layer.stroke,
    highlightBg: undefined,
    highlightPadX: 8,
    highlightPadY: 4,
    highlightRadius: 6,
    fontWeight: layer.fontWeight || 700,
    fontStyle: layer.fontStyle || 'normal',
    fontScale: 1,
  };
  if (!layer.styleRuns || layer.styleRuns.length === 0) return style;
  for (const run of layer.styleRuns) {
    if (charIndex >= run.start && charIndex < run.end) {
      style = {
        fill: run.fill ?? style.fill,
        fillGradient: run.fillGradient ?? (run.fill ? undefined : style.fillGradient),
        stroke: run.strokeColor ?? style.stroke,
        highlightBg: run.highlightBg ?? style.highlightBg,
        highlightPadX: run.highlightPadX ?? style.highlightPadX,
        highlightPadY: run.highlightPadY ?? style.highlightPadY,
        highlightRadius: run.highlightRadius ?? style.highlightRadius,
        fontWeight: run.fontWeight ?? style.fontWeight,
        fontStyle: run.fontStyle ?? style.fontStyle,
        fontScale: run.fontScale ?? style.fontScale,
      };
    }
  }
  return style;
}

export interface CurvedGlyph {
  seg: string;
  x: number;
  y: number;
  rotation: number;
  width: number;
  angle: number;
  startIndex: number;
  isEmoji: boolean;
}

export interface CurvedLayout {
  glyphs: CurvedGlyph[];
  totalLength: number;
  radius: number;
  turn: number;
  sign: 1 | -1;
  apexX: number;
  apexY: number;
  bounds: { minX: number; minY: number; maxX: number; maxY: number };
}

/**
 * Computes scale-invariant circular arc layout using Intl.Segmenter + prefix-diff kerning.
 * curve in [-100, 100]: positive curves downward (rainbow arch), negative curves upward (smile).
 */
export function computeCurvedGlyphLayout(
  ctx: CanvasRenderingContext2D,
  text: string,
  fontSize: number,
  curve: number,
  letterSpacing: number,
  apexX: number,
  apexY: number,
  fontBuilder?: (charIndex: number) => string,
  strokePad = 0
): CurvedLayout {
  const graphemes = segmentGraphemes(text);
  const clampedCurve = Math.max(-100, Math.min(100, curve));
  const absCurve = Math.abs(clampedCurve);
  const sign: 1 | -1 = clampedCurve >= 0 ? 1 : -1;

  // Measure glyph advances with prefix-diff kerning when no per-char font changes
  const advances: number[] = [];
  const startIndices: number[] = [];
  const glyphInkBoxes: Array<{ x0: number; x1: number; y0: number; y1: number; hasInk: boolean }> = [];
  let cursor = 0;
  let prefix = '';
  let prevPrefixW = 0;

  for (let i = 0; i < graphemes.length; i++) {
    const seg = graphemes[i];
    startIndices.push(cursor);
    let advanceW: number;
    let m: TextMetrics;
    if (fontBuilder) {
      ctx.font = fontBuilder(cursor);
      m = ctx.measureText(seg);
      advanceW = Math.max(1, m.width + letterSpacing);
    } else {
      prefix += seg;
      const nextW = ctx.measureText(prefix).width;
      const kerningW = nextW - prevPrefixW;
      prevPrefixW = nextW;
      m = ctx.measureText(seg);
      advanceW = Math.max(1, kerningW + letterSpacing);
    }
    advances.push(advanceW);

    const hasInk = seg.trim().length > 0;
    const hw = advanceW / 2;
    const hasActualVertical =
      typeof m.actualBoundingBoxAscent === 'number' &&
      typeof m.actualBoundingBoxDescent === 'number' &&
      m.actualBoundingBoxAscent + m.actualBoundingBoxDescent > 0;

    if (hasActualVertical) {
      const leftRaw =
        typeof m.actualBoundingBoxLeft === 'number' && m.actualBoundingBoxLeft > 0
          ? m.actualBoundingBoxLeft
          : hw;
      const rightRaw =
        typeof m.actualBoundingBoxRight === 'number' && m.actualBoundingBoxRight > 0
          ? m.actualBoundingBoxRight
          : hw;
      let x0 = -leftRaw - strokePad;
      let x1 = rightRaw + strokePad;
      const minSpan = advanceW + strokePad * 2;
      if (x1 - x0 < minSpan) {
        const extra = (minSpan - (x1 - x0)) / 2;
        x0 -= extra;
        x1 += extra;
      }
      glyphInkBoxes.push({
        x0,
        x1,
        y0: -m.actualBoundingBoxAscent - strokePad,
        y1: m.actualBoundingBoxDescent + strokePad,
        hasInk,
      });
    } else {
      glyphInkBoxes.push({
        x0: -hw - strokePad,
        x1: hw + strokePad,
        y0: -fontSize * 0.55 - strokePad,
        y1: fontSize * 0.55 + strokePad,
        hasInk,
      });
    }
    cursor += seg.length;
  }

  const totalLength = advances.reduce((sum, w) => sum + w, 0);
  const turn = (absCurve / 100) * FULL_TURN_RAD;
  const minR = Math.max(20, fontSize * 0.65);
  const radius = turn > 0.0001 ? Math.max(totalLength / turn, minR) : Infinity;

  const glyphs: CurvedGlyph[] = [];
  let along = 0;
  let minX = Infinity;
  let minY = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;

  for (let i = 0; i < graphemes.length; i++) {
    const seg = graphemes[i];
    const w = advances[i];
    const u = along + w / 2 - totalLength / 2;
    const theta = Number.isFinite(radius) ? u / radius : 0;
    const x = Number.isFinite(radius) ? apexX + radius * Math.sin(theta) : apexX + u;
    const y = Number.isFinite(radius)
      ? apexY + sign * radius * (1 - Math.cos(theta))
      : apexY;
    const rotation = sign * theta;

    glyphs.push({
      seg,
      x,
      y,
      rotation,
      width: w,
      angle: theta,
      startIndex: startIndices[i],
      isEmoji: isEmojiGrapheme(seg),
    });

    const box = glyphInkBoxes[i];
    if (box.hasInk) {
      // Exact rotated rectangle AABB (zero array allocations)
      const cx = (box.x0 + box.x1) / 2;
      const cy = (box.y0 + box.y1) / 2;
      const ex = (box.x1 - box.x0) / 2;
      const ey = (box.y1 - box.y0) / 2;
      const cos = Math.cos(rotation);
      const sin = Math.sin(rotation);
      const xMid = x + cx * cos - cy * sin;
      const yMid = y + cx * sin + cy * cos;
      const hx = ex * Math.abs(cos) + ey * Math.abs(sin);
      const hy = ex * Math.abs(sin) + ey * Math.abs(cos);
      if (xMid - hx < minX) minX = xMid - hx;
      if (xMid + hx > maxX) maxX = xMid + hx;
      if (yMid - hy < minY) minY = yMid - hy;
      if (yMid + hy > maxY) maxY = yMid + hy;
    }

    along += w;
  }

  if (!Number.isFinite(minX)) {
    const fallbackHalfW = Math.max(40, fontSize * 0.6);
    const fallbackHalfH = fontSize * 0.6;
    minX = apexX - fallbackHalfW;
    maxX = apexX + fallbackHalfW;
    minY = apexY - fallbackHalfH;
    maxY = apexY + fallbackHalfH;
  }

  return {
    glyphs,
    totalLength,
    radius,
    turn,
    sign,
    apexX,
    apexY,
    bounds: { minX, minY, maxX, maxY },
  };
}

/**
 * Computes curved glyph layout geometrically centered inside [0..boxWidth, 0..boxHeight]
 * including outer stroke overhang so no glyph pokes out of the selection box.
 */
export function computeCenteredCurvedLayout(
  ctx: CanvasRenderingContext2D,
  layer: TextLayer,
  boxWidth: number,
  boxHeight: number
): { layout: CurvedLayout; strokePad: number } {
  const transformed = applyTextTransform(layer.content || '', layer.textTransform);
  const singleLine = transformed.replace(/\n+/g, ' ');
  const curve = layer.curve ?? 0;
  const strokePad = layer.strokeWidth || 0;
  const hasRuns = !!(layer.styleRuns && layer.styleRuns.length > 0);
  const fontBuilder = hasRuns
    ? (charIdx: number) => buildFontString(layer, getStyleAtIndex(layer, charIdx))
    : undefined;

  ctx.textAlign = 'center';
  ctx.textBaseline = 'middle';
  ctx.font = buildFontString(layer, getStyleAtIndex(layer, 0));

  const raw = computeCurvedGlyphLayout(
    ctx,
    singleLine,
    layer.fontSize,
    curve,
    layer.letterSpacing || 0,
    0,
    0,
    fontBuilder,
    strokePad
  );

  const boundsCx = (raw.bounds.minX + raw.bounds.maxX) / 2;
  const boundsCy = (raw.bounds.minY + raw.bounds.maxY) / 2;
  const shiftX = boxWidth / 2 - boundsCx;
  const shiftY = boxHeight / 2 - boundsCy;

  return {
    strokePad,
    layout: {
      ...raw,
      apexX: raw.apexX + shiftX,
      apexY: raw.apexY + shiftY,
      glyphs: raw.glyphs.map((g) => ({
        ...g,
        x: g.x + shiftX,
        y: g.y + shiftY,
      })),
      bounds: {
        minX: raw.bounds.minX + shiftX,
        maxX: raw.bounds.maxX + shiftX,
        minY: raw.bounds.minY + shiftY,
        maxY: raw.bounds.maxY + shiftY,
      },
    },
  };
}

/** O(1) polar hit-test for curved text (avoids dead-space clicks inside hollow arc center). */
export function hitTestCurvedText(
  localX: number,
  localY: number,
  layout: CurvedLayout,
  fontSize: number,
  pad = 12
): boolean {
  if (!Number.isFinite(layout.radius)) {
    return (
      localX >= layout.bounds.minX - pad &&
      localX <= layout.bounds.maxX + pad &&
      localY >= layout.bounds.minY - pad &&
      localY <= layout.bounds.maxY + pad
    );
  }
  const circleX = layout.apexX;
  const circleY = layout.apexY + layout.sign * layout.radius;
  const r = Math.hypot(localX - circleX, localY - circleY);
  const phi = Math.atan2(localX - circleX, layout.sign * (circleY - localY));
  const halfAngle = layout.turn / 2 + pad / layout.radius;
  return (
    Math.abs(r - layout.radius) <= fontSize * 0.65 + pad &&
    Math.abs(phi) <= halfAngle
  );
}

function buildFontString(layer: TextLayer, style: ResolvedCharStyle): string {
  const scaledSize = Math.max(8, layer.fontSize * style.fontScale);
  return `${style.fontStyle} ${style.fontWeight} ${scaledSize}px ${layer.fontFamily}`;
}

function drawRoundedRectPath(
  ctx: CanvasRenderingContext2D,
  x: number,
  y: number,
  w: number,
  h: number,
  r: number
): void {
  const rad = Math.max(0, Math.min(r, w / 2, h / 2));
  if (typeof ctx.roundRect === 'function') {
    ctx.beginPath();
    ctx.roundRect(x, y, w, h, rad);
    return;
  }
  ctx.beginPath();
  ctx.moveTo(x + rad, y);
  ctx.lineTo(x + w - rad, y);
  ctx.quadraticCurveTo(x + w, y, x + w, y + rad);
  ctx.lineTo(x + w, y + h - rad);
  ctx.quadraticCurveTo(x + w, y + h, x + w - rad, y + h);
  ctx.lineTo(x + rad, y + h);
  ctx.quadraticCurveTo(x, y + h, x, y + h - rad);
  ctx.lineTo(x, y + rad);
  ctx.quadraticCurveTo(x, y, x + rad, y);
  ctx.closePath();
}

function resetShadow(ctx: CanvasRenderingContext2D): void {
  ctx.shadowColor = 'transparent';
  ctx.shadowOffsetX = 0;
  ctx.shadowOffsetY = 0;
  ctx.shadowBlur = 0;
}

let colorParseScratchCtx: CanvasRenderingContext2D | null | undefined;

function getColorParseScratchCtx(): CanvasRenderingContext2D | null {
  if (colorParseScratchCtx !== undefined) return colorParseScratchCtx;
  if (typeof document === 'undefined') {
    colorParseScratchCtx = null;
    return null;
  }
  try {
    const c = document.createElement('canvas');
    c.width = 1;
    c.height = 1;
    colorParseScratchCtx = c.getContext('2d');
  } catch {
    colorParseScratchCtx = null;
  }
  return colorParseScratchCtx;
}

function parseRgbChannels(
  input: string
): { r: number; g: number; b: number; a: number } | null {
  const m = input.match(
    /^rgba?\(\s*([0-9.]+%?)\s*(?:,\s*|\s+)([0-9.]+%?)\s*(?:,\s*|\s+)([0-9.]+%?)(?:\s*(?:,|\/)\s*([0-9.]+%?))?\s*\)$/i
  );
  if (!m) return null;
  const parseChan = (val: string) =>
    val.endsWith('%')
      ? Math.max(0, Math.min(255, Math.round((parseFloat(val) / 100) * 255)))
      : Math.max(0, Math.min(255, Math.round(parseFloat(val))));
  const parseAlpha = (val: string | undefined) => {
    if (val === undefined) return 1;
    const raw = val.endsWith('%') ? parseFloat(val) / 100 : parseFloat(val);
    return Number.isFinite(raw) ? Math.max(0, Math.min(1, raw)) : 1;
  };
  const r = parseChan(m[1]!);
  const g = parseChan(m[2]!);
  const b = parseChan(m[3]!);
  const a = parseAlpha(m[4]);
  if (![r, g, b, a].every(Number.isFinite)) return null;
  return { r, g, b, a };
}

function parseCssColorToRgb(
  color: string
): { r: number; g: number; b: number; a: number } | null {
  const trimmed = color.trim();
  if (!trimmed) return null;
  if (/^#[0-9a-fA-F]{3,4}$/.test(trimmed)) {
    const r = parseInt(trimmed[1]! + trimmed[1]!, 16);
    const g = parseInt(trimmed[2]! + trimmed[2]!, 16);
    const b = parseInt(trimmed[3]! + trimmed[3]!, 16);
    const a =
      trimmed.length === 5
        ? parseInt(trimmed[4]! + trimmed[4]!, 16) / 255
        : 1;
    return { r, g, b, a };
  }
  if (/^#[0-9a-fA-F]{6}$/.test(trimmed)) {
    return {
      r: parseInt(trimmed.slice(1, 3), 16),
      g: parseInt(trimmed.slice(3, 5), 16),
      b: parseInt(trimmed.slice(5, 7), 16),
      a: 1,
    };
  }
  if (/^#[0-9a-fA-F]{8}$/.test(trimmed)) {
    return {
      r: parseInt(trimmed.slice(1, 3), 16),
      g: parseInt(trimmed.slice(3, 5), 16),
      b: parseInt(trimmed.slice(5, 7), 16),
      a: parseInt(trimmed.slice(7, 9), 16) / 255,
    };
  }
  const rgbParsed = parseRgbChannels(trimmed);
  if (rgbParsed) return rgbParsed;

  // Browser fallback for named colors (e.g. 'red', 'gold') and hsl()/oklch()
  // using two-sentinel validation per WHATWG Canvas 2D serialization spec.
  const ctx = getColorParseScratchCtx();
  if (!ctx) return null;
  ctx.fillStyle = '#010203';
  ctx.fillStyle = trimmed;
  if (ctx.fillStyle === '#010203') {
    ctx.fillStyle = '#040506';
    ctx.fillStyle = trimmed;
    if (ctx.fillStyle === '#040506') return null;
  }
  const normalized = ctx.fillStyle;
  if (typeof normalized !== 'string') return null;
  if (/^#[0-9a-fA-F]{6}$/.test(normalized)) {
    return {
      r: parseInt(normalized.slice(1, 3), 16),
      g: parseInt(normalized.slice(3, 5), 16),
      b: parseInt(normalized.slice(5, 7), 16),
      a: 1,
    };
  }
  return parseRgbChannels(normalized);
}

function colorWithAlpha(color: string, alpha: number, fallback: string): string {
  const rgb = parseCssColorToRgb(color);
  if (!rgb) return fallback;
  const clamped = Math.max(0, Math.min(1, alpha));
  return `rgba(${rgb.r},${rgb.g},${rgb.b},${clamped})`;
}

function darkenHexColor(color: string, factor = 0.42): string {
  const parsed = parseCssColorToRgb(color);
  if (!parsed) return '#1F2937';
  const f = Math.max(0, Math.min(1, factor));
  const { r, g, b } = parsed;
  const lum = (r * 0.2126 + g * 0.7152 + b * 0.0722) / 255;
  if (lum > 0.9) {
    const v = Math.max(0, Math.min(255, Math.round(55 + f * 190)))
      .toString(16)
      .padStart(2, '0');
    return `#${v}${v}${v}`;
  }
  const ch = (v: number) =>
    Math.max(0, Math.min(255, Math.round(v)))
      .toString(16)
      .padStart(2, '0');
  if (r > 180 && g > 140 && b < 110) {
    return `#${ch(r * f)}${ch(g * f ** 1.38)}${ch(b * f ** 1.85)}`;
  }
  return `#${ch(r * f)}${ch(g * f ** 1.12)}${ch(b * f ** 1.12)}`;
}

function extrudeStepColor(
  baseHex: string,
  step: number,
  depth: number,
  overrideColor?: string
): string {
  const t = depth <= 1 ? 1 : (step - 1) / (depth - 1);
  if (overrideColor && /^#[0-9a-fA-F]{6}$/.test(overrideColor.trim())) {
    return darkenHexColor(overrideColor.trim(), 1 - t * 0.45);
  }
  return darkenHexColor(baseHex, 0.54 - t * 0.36);
}

function subtleSurfaceGradient(hex: string): { top: string; bottom: string } | null {
  const trimmed = hex.trim();
  if (!/^#[0-9a-fA-F]{6}$/.test(trimmed)) return null;
  const r = parseInt(trimmed.slice(1, 3), 16);
  const g = parseInt(trimmed.slice(3, 5), 16);
  const b = parseInt(trimmed.slice(5, 7), 16);
  const lum = (r * 0.2126 + g * 0.7152 + b * 0.0722) / 255;
  if (lum < 0.12) return null;
  if (lum > 0.9) return { top: '#FFFFFF', bottom: '#E2E8F0' };
  const lift = (v: number) =>
    Math.max(0, Math.min(255, Math.round(v + (255 - v) * 0.16)))
      .toString(16)
      .padStart(2, '0');
  return {
    top: `#${lift(r)}${lift(g)}${lift(b)}`,
    bottom: darkenHexColor(trimmed, 0.85),
  };
}

/** Splits a single line into contiguous styled runs for flat multi-color/highlight rendering. */
interface FlatRunSegment {
  text: string;
  style: ResolvedCharStyle;
  width: number;
  isEmoji: boolean;
}

function splitLineIntoSegments(
  ctx: CanvasRenderingContext2D,
  line: string,
  lineStartOffset: number,
  layer: TextLayer
): FlatRunSegment[] {
  const hasRuns = !!(layer.styleRuns && layer.styleRuns.length > 0);
  if (!hasRuns && supportsCanvasLetterSpacing(ctx)) {
    const baseStyle = getStyleAtIndex(layer, lineStartOffset);
    ctx.font = buildFontString(layer, baseStyle);
    return [
      {
        text: line,
        style: baseStyle,
        width: ctx.measureText(line).width,
        isEmoji: false,
      },
    ];
  }

  const segments: FlatRunSegment[] = [];
  const graphemes = segmentGraphemes(line);
  let cursor = lineStartOffset;

  for (const seg of graphemes) {
    const st = getStyleAtIndex(layer, cursor);
    const emoji = isEmojiGrapheme(seg);
    ctx.font = buildFontString(layer, st);
    const w = ctx.measureText(seg).width + (supportsCanvasLetterSpacing(ctx) ? 0 : layer.letterSpacing || 0);
    const prev = segments[segments.length - 1];
    if (
      prev &&
      !emoji &&
      !prev.isEmoji &&
      supportsCanvasLetterSpacing(ctx) &&
      prev.style.fill === st.fill &&
      prev.style.fillGradient?.top === st.fillGradient?.top &&
      prev.style.fillGradient?.bottom === st.fillGradient?.bottom &&
      prev.style.stroke === st.stroke &&
      prev.style.highlightBg === st.highlightBg &&
      prev.style.fontWeight === st.fontWeight &&
      prev.style.fontStyle === st.fontStyle &&
      prev.style.fontScale === st.fontScale
    ) {
      prev.text += seg;
      prev.width = ctx.measureText(prev.text).width;
    } else {
      segments.push({ text: seg, style: st, width: w, isEmoji: emoji });
    }
    cursor += seg.length;
  }

  return segments;
}

export interface WrappedTextLine {
  text: string;
  startOffset: number;
  width: number;
  isParagraphEnd?: boolean;
}

function measureTextAdvance(
  ctx: CanvasRenderingContext2D,
  text: string,
  spacing: number
): number {
  if (!text) return 0;
  const rawW = ctx.measureText(text).width;
  if (supportsCanvasLetterSpacing(ctx) || spacing === 0) return rawW;
  const count = segmentGraphemes(text).length;
  return rawW + Math.max(0, count) * spacing;
}

/**
 * Shared flat-text line layout with optional word-wrap & grapheme-level long-word fallback
 * when maxInnerWidth is provided (Area Text: autoWidth === false).
 */
export function layoutFlatTextLines(
  ctx: CanvasRenderingContext2D,
  layer: TextLayer,
  maxInnerWidth?: number,
  breakWords = true
): WrappedTextLine[] {
  const transformed = applyTextTransform(layer.content || '', layer.textTransform);
  const spacing = isRtlText(transformed) ? 0 : layer.letterSpacing || 0;
  const hasRuns = !!(layer.styleRuns && layer.styleRuns.length > 0);
  ctx.font = buildFontString(layer, getStyleAtIndex(layer, 0));
  setLetterSpacing(ctx, spacing);

  const measureCandidateWidth = (text: string, startOffset: number): number => {
    if (!text) return 0;
    if (!hasRuns) return measureTextAdvance(ctx, text, spacing);
    const segs = splitLineIntoSegments(ctx, text, startOffset, layer);
    return segs.reduce((sum, s) => sum + s.width, 0);
  };

  const hardLines = transformed.split('\n');
  const out: WrappedTextLine[] = [];
  let lineStartOffset = 0;

  const canWrap =
    typeof maxInnerWidth === 'number' && Number.isFinite(maxInnerWidth) && maxInnerWidth > 0;

  for (const rawLine of hardLines) {
    if (!canWrap || rawLine.length === 0) {
      out.push({
        text: rawLine,
        startOffset: lineStartOffset,
        width: measureCandidateWidth(rawLine, lineStartOffset),
        isParagraphEnd: true,
      });
      lineStartOffset += rawLine.length + 1;
      continue;
    }

    const tokens = rawLine.match(/(\s+|\S+)/g) ?? [];
    let currentText = '';
    let currentStart = lineStartOffset;
    let cursor = lineStartOffset;

    const flush = (isParagraphEnd: boolean) => {
      out.push({
        text: currentText,
        startOffset: currentStart,
        width: measureCandidateWidth(currentText, currentStart),
        isParagraphEnd,
      });
      currentText = '';
    };

    for (const token of tokens) {
      const candidate = currentText + token;
      const candStart = currentText.length === 0 ? cursor : currentStart;
      const candW = measureCandidateWidth(candidate, candStart);
      if (candW <= maxInnerWidth) {
        if (currentText.length === 0) currentStart = cursor;
        currentText = candidate;
        cursor += token.length;
        continue;
      }

      if (currentText.length > 0) {
        flush(false);
        if (/^\s+$/.test(token)) {
          cursor += token.length;
          currentStart = cursor;
          continue;
        }
      }

      // Single token exceeds maxInnerWidth: wrap at grapheme boundaries unless breakWords is false
      const tokenW = measureCandidateWidth(token, cursor);
      if (!breakWords || tokenW <= maxInnerWidth || /^\s+$/.test(token)) {
        currentStart = cursor;
        currentText = token;
        cursor += token.length;
        continue;
      }

      const graphemes = segmentGraphemes(token);
      let gOffset = cursor;
      currentStart = gOffset;
      currentText = '';
      for (const seg of graphemes) {
        const gCand = currentText + seg;
        const gStart = currentText.length === 0 ? gOffset : currentStart;
        if (currentText.length > 0 && measureCandidateWidth(gCand, gStart) > maxInnerWidth) {
          flush(false);
          currentStart = gOffset;
          currentText = seg;
        } else {
          if (currentText.length === 0) currentStart = gOffset;
          currentText = gCand;
        }
        gOffset += seg.length;
      }
      cursor += token.length;
    }

    if (currentText.length > 0 || tokens.length === 0) {
      flush(true);
    } else if (out.length > 0) {
      out[out.length - 1].isParagraphEnd = true;
    }

    lineStartOffset += rawLine.length + 1;
  }

  return out;
}

export interface WarpVerticalMetrics {
  amp: number;
  extraTop: number;
  extraBottom: number;
  totalHeight: number;
  centerShiftY: number;
}

/** Idempotent vertical envelope metrics for slice-warped text relative to unwarped baseHeight. */
export function computeWarpVerticalMetrics(
  baseHeight: number,
  warpType: Exclude<NonNullable<TextLayer['warpType']>, 'none'>,
  intensity: number
): WarpVerticalMetrics {
  const a = Math.max(-1, Math.min(1, intensity / 100));
  const amp = baseHeight * 0.28 * a;
  switch (warpType) {
    case 'arch': {
      const extra = Math.abs(amp);
      return {
        amp,
        extraTop: extra / 2,
        extraBottom: extra / 2,
        totalHeight: Math.ceil(baseHeight + extra),
        centerShiftY: amp / 2,
      };
    }
    case 'wave': {
      const extra = Math.abs(amp);
      return {
        amp,
        extraTop: extra,
        extraBottom: extra,
        totalHeight: Math.ceil(baseHeight + extra * 2),
        centerShiftY: 0,
      };
    }
    case 'bulge': {
      const scale = Math.max(1, 1 + 0.65 * a);
      const extra = baseHeight * (scale - 1);
      return {
        amp,
        extraTop: extra / 2,
        extraBottom: extra / 2,
        totalHeight: Math.ceil(baseHeight + extra),
        centerShiftY: 0,
      };
    }
    case 'perspective': {
      const scale = Math.max(1, 1 + 0.6 * Math.abs(a));
      const extra = baseHeight * (scale - 1);
      return {
        amp,
        extraTop: extra / 2,
        extraBottom: extra / 2,
        totalHeight: Math.ceil(baseHeight + extra),
        centerShiftY: 0,
      };
    }
  }
}

function measureFlatBaseBounds(
  ctx: CanvasRenderingContext2D,
  layer: TextLayer,
  maxInnerWidth?: number
): { width: number; height: number; contentHeight: number; lines: WrappedTextLine[] } {
  const strokePad = layer.strokeWidth || 0;
  const bgPad = layer.backgroundColor ? (layer.backgroundPadding ?? 10) : 0;
  const extraPadX = TEXT_BOX_PAD_X + strokePad + bgPad;
  const extraPadY = TEXT_BOX_PAD_Y + strokePad + bgPad;
  const lineHeightPx = layer.fontSize * (layer.lineHeight || 1.15);

  const lines = layoutFlatTextLines(ctx, layer, maxInnerWidth);
  const transformed = applyTextTransform(layer.content || '', layer.textTransform);
  const spacing = isRtlText(transformed) ? 0 : layer.letterSpacing || 0;
  ctx.font = buildFontString(layer, getStyleAtIndex(layer, 0));
  setLetterSpacing(ctx, spacing);

  const hasRuns = !!(layer.styleRuns && layer.styleRuns.length > 0);
  let maxLineInkW = 0;
  let maxAscent = 0;
  let maxDescent = 0;
  let maxLineFontSize = layer.fontSize;

  for (const line of lines) {
    if (!line.text) continue;
    if (hasRuns) {
      const segs = splitLineIntoSegments(ctx, line.text, line.startOffset, layer);
      let segSumW = 0;
      for (const seg of segs) {
        ctx.font = buildFontString(layer, seg.style);
        const m = ctx.measureText(seg.text);
        const segSize = Math.max(8, layer.fontSize * seg.style.fontScale);
        if (segSize > maxLineFontSize) maxLineFontSize = segSize;
        segSumW += seg.width;
        if (typeof m.actualBoundingBoxAscent === 'number' && m.actualBoundingBoxAscent > maxAscent) {
          maxAscent = m.actualBoundingBoxAscent;
        }
        if (typeof m.actualBoundingBoxDescent === 'number' && m.actualBoundingBoxDescent > maxDescent) {
          maxDescent = m.actualBoundingBoxDescent;
        }
      }
      const inkW = Math.max(line.width, segSumW);
      if (inkW > maxLineInkW) maxLineInkW = inkW;
    } else {
      const m = ctx.measureText(line.text);
      const bboxW =
        typeof m.actualBoundingBoxLeft === 'number' && typeof m.actualBoundingBoxRight === 'number'
          ? Math.max(0, m.actualBoundingBoxLeft) + Math.max(0, m.actualBoundingBoxRight)
          : 0;
      const inkW = Math.max(line.width, m.width, bboxW);
      if (inkW > maxLineInkW) maxLineInkW = inkW;
      if (typeof m.actualBoundingBoxAscent === 'number' && m.actualBoundingBoxAscent > maxAscent) {
        maxAscent = m.actualBoundingBoxAscent;
      }
      if (typeof m.actualBoundingBoxDescent === 'number' && m.actualBoundingBoxDescent > maxDescent) {
        maxDescent = m.actualBoundingBoxDescent;
      }
    }
  }

  if (layer.fontStyle === 'italic' && maxLineInkW > 0) {
    maxLineInkW += Math.ceil(maxLineFontSize * 0.12);
  }

  // Add horizontal DOM-vs-Canvas kerning safety margin for Point Text
  const isFixedWidth = typeof maxInnerWidth === 'number' && Number.isFinite(maxInnerWidth);
  if (!isFixedWidth && maxLineInkW > 0) {
    maxLineInkW += Math.ceil(maxLineFontSize * 0.14);
  }

  const effectiveLineHeightPx = Math.max(lineHeightPx, maxLineFontSize * (layer.lineHeight || 1.15));
  const singleLineInkH = Math.max(maxLineFontSize, effectiveLineHeightPx, maxAscent + maxDescent);
  const stackH =
    lines.length <= 1
      ? singleLineInkH
      : Math.max(
          lines.length * effectiveLineHeightPx,
          singleLineInkH + (lines.length - 1) * effectiveLineHeightPx
        );

  const minW = Math.max(96, Math.ceil(layer.fontSize * 1.2) + extraPadX * 2);
  const minH = Math.max(48, Math.ceil(lineHeightPx) + extraPadY * 2);

  const width = isFixedWidth
    ? Math.max(minW, Math.round(layer.transform.width))
    : Math.max(minW, Math.ceil(maxLineInkW) + extraPadX * 2);
  const height = Math.max(minH, Math.ceil(stackH) + extraPadY * 2);

  return { width, height, contentHeight: stackH, lines };
}

/**
 * Computes exact tight width & height for a TextLayer (flat, area-wrapped, curved, or warped)
 * including TextMetrics actualBoundingBox overhang and outer stroke thickness.
 */
export function measureTextLayerBounds(
  ctx: CanvasRenderingContext2D,
  layer: TextLayer
): { width: number; height: number } {
  const strokePad = layer.strokeWidth || 0;
  const bgPad = layer.backgroundColor ? (layer.backgroundPadding ?? 10) : 0;
  const extraPadX = TEXT_BOX_PAD_X + strokePad + bgPad;
  const extraPadY = TEXT_BOX_PAD_Y + strokePad + bgPad;
  const minW = Math.max(96, Math.ceil(layer.fontSize * 1.2) + extraPadX * 2);
  const minH = Math.max(48, Math.ceil(layer.fontSize * (layer.lineHeight || 1.15)) + extraPadY * 2);

  const warpType = layer.warpType ?? 'none';
  const curve = layer.curve ?? 0;
  const rtl = isRtlText(layer.content || '') || layer.textDirection === 'rtl';

  ctx.save();
  try {
    // Case A: Circular-arc curved text
    if (curve !== 0 && warpType === 'none' && !rtl) {
      const transformed = applyTextTransform(layer.content || '', layer.textTransform);
      const singleLine = transformed.replace(/\n+/g, ' ');
      const hasRuns = !!(layer.styleRuns && layer.styleRuns.length > 0);
      const fontBuilder = hasRuns
        ? (charIdx: number) => buildFontString(layer, getStyleAtIndex(layer, charIdx))
        : undefined;
      ctx.textAlign = 'center';
      ctx.textBaseline = 'middle';
      ctx.font = buildFontString(layer, getStyleAtIndex(layer, 0));
      const layout = computeCurvedGlyphLayout(
        ctx,
        singleLine,
        layer.fontSize,
        curve,
        layer.letterSpacing || 0,
        0,
        0,
        fontBuilder,
        strokePad
      );
      const width = Math.max(
        minW,
        Math.ceil(layout.bounds.maxX - layout.bounds.minX) + (TEXT_BOX_PAD_X + bgPad) * 2
      );
      const height = Math.max(
        minH,
        Math.ceil(layout.bounds.maxY - layout.bounds.minY) + (TEXT_BOX_PAD_Y + bgPad) * 2
      );
      return { width, height };
    }

    // Case B: Flat or Warped text
    const isFixedWidthFlat = layer.autoWidth === false && warpType === 'none' && curve === 0;
    const maxInnerWidth = isFixedWidthFlat
      ? Math.max(24, layer.transform.width - extraPadX * 2)
      : undefined;
    const base = measureFlatBaseBounds(ctx, layer, maxInnerWidth);

    const activeWarp = warpType !== 'none' ? warpType : (curve !== 0 && rtl ? 'arch' : 'none');
    if (activeWarp !== 'none') {
      const intensity = layer.warpIntensity ?? (curve !== 0 ? curve : 50);
      const warpMetrics = computeWarpVerticalMetrics(base.height, activeWarp, intensity);
      return {
        width: base.width,
        height: Math.max(minH, warpMetrics.totalHeight),
      };
    }

    return { width: base.width, height: base.height };
  } finally {
    ctx.restore();
  }
}

/**
 * Re-fits a TextLayer's transform box to its measured ink bounds while preserving its anchor
 * (left edge for left-aligned flat text, right edge for right-aligned, center otherwise).
 * Safely returns layer.transform unchanged when no 2D canvas context is available (e.g. jsdom).
 */
export function fitTextLayerTransform(
  layer: TextLayer,
  externalCtx?: CanvasRenderingContext2D | null
): LayerTransform {
  const ctx = externalCtx ?? getMeasureContext();
  if (!ctx) return layer.transform;

  const { width, height } = measureTextLayerBounds(ctx, layer);
  const prev = layer.transform;
  const isCurvedOrWarped = (layer.curve ?? 0) !== 0 || (layer.warpType ?? 'none') !== 'none';

  let x = prev.x + (prev.width - width) / 2;
  const y = prev.y + (prev.height - height) / 2;

  if (!isCurvedOrWarped && layer.autoWidth !== false) {
    if (layer.textAlign === 'left') {
      x = prev.x;
    } else if (layer.textAlign === 'right') {
      x = prev.x + prev.width - width;
    }
  } else if (!isCurvedOrWarped && layer.autoWidth === false) {
    x = prev.x;
  }

  return {
    ...prev,
    x: Math.round(x),
    y: Math.round(y),
    width,
    height,
  };
}

export interface TextRenderOptions {
  /** Override horizontal padding inside the layer box (e.g. Quick Edit DOM parity). */
  padX?: number;
  /** Override vertical padding inside the layer box (e.g. Quick Edit DOM parity). */
  padY?: number;
}

function renderFlatTextInternal(
  ctx: CanvasRenderingContext2D,
  layer: TextLayer,
  boxWidth: number,
  boxHeight: number,
  renderOpts?: TextRenderOptions
): void {
  const transformed = applyTextTransform(layer.content || '', layer.textTransform);
  const strokePad = layer.strokeWidth || 0;
  const bgPad = layer.backgroundColor ? (layer.backgroundPadding ?? 10) : 0;
  const padX = renderOpts?.padX ?? (TEXT_BOX_PAD_X + strokePad + bgPad);
  const padY = renderOpts?.padY ?? (TEXT_BOX_PAD_Y + strokePad + bgPad);
  const isFlat = (layer.warpType ?? 'none') === 'none' && (layer.curve ?? 0) === 0;
  const availInnerW = isFlat ? Math.max(24, boxWidth - padX * 2) : undefined;
  const isPointHeadline = isFlat && availInnerW !== undefined && layer.autoWidth !== false;
  let wrappedLines = layoutFlatTextLines(
    ctx,
    layer,
    layer.autoWidth === false ? availInnerW : undefined
  );
  // Headline parity guard: for Point/server-fitted headlines (autoWidth !== false),
  // wrap multi-word lines only if scale would drop below 0.55; otherwise scale uniformly
  // down to fit strictly inside availInnerW without ever spilling out of boxWidth.
  if (isPointHeadline && availInnerW !== undefined) {
    const initialMaxW = wrappedLines.reduce((m, wl) => Math.max(m, wl.width), 0);
    if (
      initialMaxW > 0 &&
      availInnerW / initialMaxW < 0.55 &&
      wrappedLines.some((wl) => /\s+/.test(wl.text.trim()))
    ) {
      wrappedLines = layoutFlatTextLines(ctx, layer, availInnerW, false);
    }
  }
  const lineHeightPx = layer.fontSize * (layer.lineHeight || 1.15);
  const totalTextHeight =
    wrappedLines.length <= 1
      ? layer.fontSize
      : layer.fontSize + (wrappedLines.length - 1) * lineHeightPx;

  let vertOffset: number;
  if (layer.verticalAlign === 'top') {
    vertOffset = Math.max(0, padY);
  } else if (layer.verticalAlign === 'bottom') {
    vertOffset = Math.max(padY, boxHeight - padY - totalTextHeight);
  } else {
    vertOffset = Math.max(0, (boxHeight - totalTextHeight) / 2);
  }

  ctx.save();
  ctx.lineJoin = 'round';
  ctx.lineCap = 'round';
  ctx.miterLimit = 2;
  ctx.textAlign = 'left';
  ctx.textBaseline = 'top';
  if (layer.textDirection) {
    ctx.direction = layer.textDirection;
  }
  const isRtl = isRtlText(transformed) || layer.textDirection === 'rtl';
  const spacing = isRtl ? 0 : layer.letterSpacing || 0;
  setLetterSpacing(ctx, spacing);

  const lineLayouts: Array<{
    y: number;
    startX: number;
    totalW: number;
    placed: Array<{ seg: FlatRunSegment; x: number }>;
  }> = [];

  for (let i = 0; i < wrappedLines.length; i++) {
    const wl = wrappedLines[i];
    let segments = splitLineIntoSegments(ctx, wl.text, wl.startOffset, layer);
    let totalW = segments.reduce((sum, s) => sum + s.width, 0);

    // For justified multi-word non-final lines, split on whitespace runs so gaps expand cleanly
    const shouldTryJustify =
      layer.textAlign === 'justify' &&
      !wl.isParagraphEnd &&
      availInnerW !== undefined &&
      availInnerW > totalW &&
      /\s+/.test(wl.text.trim());

    let extraPerGap = 0;
    if (shouldTryJustify) {
      const tokenSegs: FlatRunSegment[] = [];
      const pieces = wl.text.match(/(\s+|\S+)/g) ?? [];
      let localOffset = wl.startOffset;
      for (const piece of pieces) {
        tokenSegs.push(...splitLineIntoSegments(ctx, piece, localOffset, layer));
        localOffset += piece.length;
      }
      const gapCount = tokenSegs.filter((s, idx) => idx > 0 && idx < tokenSegs.length - 1 && /^\s+$/.test(s.text)).length;
      totalW = tokenSegs.reduce((sum, s) => sum + s.width, 0);
      if (gapCount > 0) {
        const candidateGap = (availInnerW - totalW) / gapCount;
        if (candidateGap > 0 && candidateGap <= layer.fontSize * 1.5) {
          segments = tokenSegs;
          extraPerGap = candidateGap;
        }
      }
    }

    const startX =
      layer.textAlign === 'center'
        ? (boxWidth - totalW) / 2
        : layer.textAlign === 'right' || (layer.textAlign === 'justify' && isRtl && extraPerGap === 0)
          ? boxWidth - padX - totalW
          : padX;

    let cursorX = startX;
    const placed: Array<{ seg: FlatRunSegment; x: number }> = [];
    for (let sIdx = 0; sIdx < segments.length; sIdx++) {
      const seg = segments[sIdx];
      placed.push({ seg, x: cursorX });
      const isInnerGap =
        extraPerGap > 0 &&
        sIdx > 0 &&
        sIdx < segments.length - 1 &&
        /^\s+$/.test(seg.text);
      cursorX += seg.width + (isInnerGap ? extraPerGap : 0);
    }

    lineLayouts.push({
      y: vertOffset + i * lineHeightPx,
      startX,
      totalW: Math.max(totalW, cursorX - startX),
      placed,
    });
  }

  // Uniform scale-to-fit for Point/server-fitted headlines (matching resvg fitScale)
  if (isFlat && availInnerW !== undefined && layer.autoWidth !== false && lineLayouts.length > 0) {
    const maxRenderedW = lineLayouts.reduce((m, ll) => Math.max(m, ll.totalW), 0);
    const italicPad = layer.fontStyle === 'italic' ? Math.ceil(layer.fontSize * 0.08) : 0;
    const effectiveMaxW = maxRenderedW + italicPad;
    if (effectiveMaxW > availInnerW) {
      const overflowScale = Math.max(0.05, availInnerW / effectiveMaxW);
      const anchorX =
        layer.textAlign === 'center'
          ? boxWidth / 2
          : layer.textAlign === 'right'
            ? boxWidth - padX
            : padX;
      const anchorY = boxHeight / 2;
      ctx.translate(anchorX, anchorY);
      ctx.scale(overflowScale, overflowScale);
      ctx.translate(-anchorX, -anchorY);
    }
  }

  const useOuterStroke = layer.outerStroke !== false;
  const rawStrokeW = layer.strokeWidth || 0;
  const strokeDrawWidth = rawStrokeW > 0 ? (useOuterStroke ? rawStrokeW * 2 : rawStrokeW) : 0;

  // Pass 1A: Layer-level background banner
  // Pass 0: Optional dark rounded editorial backing card snugly hugging laid-out headline
  if (layer.backingCard && lineLayouts.length > 0) {
    let minX = Infinity;
    let maxX = -Infinity;
    let minY = Infinity;
    let maxY = -Infinity;
    for (const ll of lineLayouts) {
      minX = Math.min(minX, ll.startX);
      maxX = Math.max(maxX, ll.startX + ll.totalW);
      minY = Math.min(minY, ll.y);
      maxY = Math.max(maxY, ll.y + layer.fontSize);
    }
    if (Number.isFinite(minX) && Number.isFinite(maxX)) {
      const padX = 24;
      const padY = 18;
      ctx.save();
      ctx.shadowColor = 'rgba(0,0,0,0.72)';
      ctx.shadowBlur = 18;
      ctx.shadowOffsetY = 6;
      ctx.globalAlpha = layer.backingCard.opacity ?? 0.92;
      ctx.fillStyle = layer.backingCard.color || '#05070B';
      drawRoundedRectPath(
        ctx,
        minX - padX,
        minY - padY,
        maxX - minX + padX * 2,
        maxY - minY + padY * 2,
        layer.backingCard.radius ?? 24
      );
      ctx.fill();
      ctx.shadowColor = 'transparent';
      ctx.strokeStyle = layer.backingCard.borderColor || 'rgba(255,255,255,0.14)';
      ctx.lineWidth = 1.5;
      ctx.stroke();
      ctx.restore();
    }
  }

  if (layer.backgroundColor) {
    const pad = layer.backgroundPadding ?? 10;
    ctx.save();
    ctx.fillStyle = layer.backgroundColor;
    for (const ll of lineLayouts) {
      drawRoundedRectPath(
        ctx,
        ll.startX - pad,
        ll.y - pad / 2,
        ll.totalW + pad * 2,
        layer.fontSize + pad,
        6
      );
      ctx.fill();
    }
    ctx.restore();
  }

  // Pass 1B: Per-word highlight pills (StyledRun.highlightBg)
  for (const ll of lineLayouts) {
    for (const { seg, x } of ll.placed) {
      if (seg.style.highlightBg) {
        const px = seg.style.highlightPadX;
        const py = seg.style.highlightPadY;
        const h = layer.fontSize * seg.style.fontScale;
        ctx.save();
        ctx.fillStyle = seg.style.highlightBg;
        drawRoundedRectPath(ctx, x - px, ll.y - py, seg.width + px * 2, h + py * 2, seg.style.highlightRadius);
        ctx.fill();
        ctx.restore();
      }
    }
  }

  // Pass 2A: Canva-style soft ambient Lift glow
  if (layer.liftShadow) {
    ctx.save();
    ctx.shadowColor = 'rgba(0,0,0,0.88)';
    ctx.shadowBlur = Math.max(14, Math.round(layer.fontSize * 0.28));
    ctx.shadowOffsetX = 0;
    ctx.shadowOffsetY = Math.round(layer.fontSize * 0.05);
    for (const ll of lineLayouts) {
      for (const { seg, x } of ll.placed) {
        ctx.font = buildFontString(layer, seg.style);
        ctx.fillStyle = seg.style.fill;
        ctx.fillText(seg.text, x, ll.y);
      }
    }
    ctx.restore();
  }

  // Pass 2B: Hard sticker offset shadow (blur = 0)
  if (layer.hardShadow) {
    ctx.save();
    ctx.shadowColor = layer.hardShadow.color || '#000000';
    ctx.shadowBlur = 0;
    ctx.shadowOffsetX = layer.hardShadow.offsetX;
    ctx.shadowOffsetY = layer.hardShadow.offsetY;
    for (const ll of lineLayouts) {
      for (const { seg, x } of ll.placed) {
        ctx.font = buildFontString(layer, seg.style);
        const sColor = seg.style.stroke || layer.stroke;
        if (sColor && strokeDrawWidth > 0 && !seg.isEmoji) {
          ctx.strokeStyle = sColor;
          ctx.lineWidth = strokeDrawWidth;
          ctx.strokeText(seg.text, x, ll.y);
        } else {
          ctx.fillStyle = layer.hardShadow.color || '#000000';
          ctx.fillText(seg.text, x, ll.y);
        }
      }
    }
    ctx.restore();
  }

  // Pass 2C: Legacy CSS textShadow fallback (only if neither liftShadow nor hardShadow nor layer effects)
  const hasEffectShadow = (layer.effects || []).some(
    (e) => e.enabled && (e.type === 'shadow' || e.type === 'glow')
  );
  const legacyShadow =
    !hasEffectShadow && !layer.liftShadow && !layer.hardShadow && layer.textShadow
      ? parseTextShadow(layer.textShadow)
      : null;

  if (legacyShadow) {
    ctx.shadowOffsetX = legacyShadow.offsetX;
    ctx.shadowOffsetY = legacyShadow.offsetY;
    ctx.shadowBlur = legacyShadow.blur;
    ctx.shadowColor = legacyShadow.color;
  }

  // Pass 2C-ext: Smooth font-proportional 3D stacked extrusion (zero stroke bloat, sharp 90° bevel)
  if (layer.extrude3d && layer.extrude3d.depth > 0) {
    const depth = Math.max(1, Math.min(24, Math.round(layer.extrude3d.depth)));
    const dx = layer.extrude3d.dx ?? 0.45;
    const dy = layer.extrude3d.dy ?? 0.85;
    resetShadow(ctx);
    for (const ll of lineLayouts) {
      for (const { seg, x } of ll.placed) {
        const segSize = Math.max(8, layer.fontSize * seg.style.fontScale);
        const sizeScale = Math.max(0.45, Math.min(1.25, segSize / 150));
        const baseFor3d = seg.style.fillGradient?.bottom ?? seg.style.fill;
        ctx.font = buildFontString(layer, seg.style);
        for (let step = depth; step >= 1; step -= 1) {
          ctx.fillStyle = extrudeStepColor(
            baseFor3d,
            step,
            depth,
            layer.extrude3d.color
          );
          ctx.fillText(
            seg.text,
            x + step * dx * sizeScale,
            ll.y + step * dy * sizeScale
          );
        }
      }
    }
  }

  // Pass 2D: ALL outer strokes across ALL segments (never overlaps neighbor fills!)
  if (strokeDrawWidth > 0) {
    for (const ll of lineLayouts) {
      for (const { seg, x } of ll.placed) {
        const sColor = seg.style.stroke || layer.stroke;
        if (sColor && !seg.isEmoji) {
          ctx.font = buildFontString(layer, seg.style);
          ctx.strokeStyle = sColor;
          ctx.lineWidth = strokeDrawWidth;
          ctx.strokeText(seg.text, x, ll.y);
        }
      }
    }
  }

  // Pass 3: ALL clean fills (shadow disabled so it never bleeds into stroke)
  if (!legacyShadow || strokeDrawWidth > 0) {
    resetShadow(ctx);
  }
  for (const ll of lineLayouts) {
    for (const { seg, x } of ll.placed) {
      ctx.font = buildFontString(layer, seg.style);
      const segSize = Math.max(8, layer.fontSize * seg.style.fontScale);
      const activeGrad =
        seg.style.fillGradient ??
        (!seg.style.highlightBg && segSize >= 56
          ? subtleSurfaceGradient(seg.style.fill)
          : null);
      if (activeGrad) {
        const grad = ctx.createLinearGradient(0, ll.y + segSize * 0.06, 0, ll.y + segSize * 0.96);
        grad.addColorStop(0, activeGrad.top);
        grad.addColorStop(1, activeGrad.bottom);
        ctx.fillStyle = grad;
      } else {
        ctx.fillStyle = seg.style.fill;
      }
      const texPat = layer.fillTexture
        ? createScaledTexturePattern(ctx, layer.fillTexture)
        : null;
      if (texPat && layer.fillTexture?.kind === 'builtin') {
        // Opaque built-in tiles draw in a single pass so layer opacity (< 100%) never double-blends
        ctx.fillStyle = texPat;
        ctx.fillText(seg.text, x, ll.y);
      } else {
        ctx.fillText(seg.text, x, ll.y);
        if (texPat) {
          ctx.fillStyle = texPat;
          ctx.fillText(seg.text, x, ll.y);
        }
      }
    }
  }
  // Pass 3B: Safari-safe crisp top inner bevel catch-light on giant display text (1 scratch slot)
  if (
    layer.fontSize >= 64 &&
    !layer.backgroundColor &&
    (layer.extrude3d || layer.liftShadow) &&
    boxWidth > 0 &&
    boxHeight > 0
  ) {
    const bevelScratch = acquireScratchCanvas(Math.ceil(boxWidth), Math.ceil(boxHeight));
    try {
      const bCtx = getSrgbContext(bevelScratch);
      if (bCtx) {
        bCtx.lineJoin = 'round';
        bCtx.lineCap = 'round';
        bCtx.textAlign = 'left';
        bCtx.textBaseline = 'top';
        if (layer.textDirection) bCtx.direction = layer.textDirection;
        setLetterSpacing(bCtx, spacing);
        bCtx.fillStyle = '#FFFFFF';
        for (const ll of lineLayouts) {
          for (const { seg, x } of ll.placed) {
            if (seg.isEmoji || seg.style.highlightBg) continue;
            bCtx.font = buildFontString(layer, seg.style);
            bCtx.fillText(seg.text, x, ll.y);
          }
        }
        bCtx.globalCompositeOperation = 'destination-out';
        for (const ll of lineLayouts) {
          for (const { seg, x } of ll.placed) {
            if (seg.isEmoji || seg.style.highlightBg) continue;
            bCtx.font = buildFontString(layer, seg.style);
            bCtx.fillText(seg.text, x, ll.y + 2.5);
          }
        }
        bCtx.globalCompositeOperation = 'source-over';
        ctx.save();
        ctx.globalCompositeOperation = 'source-atop';
        ctx.globalAlpha = 0.42;
        ctx.drawImage(bevelScratch, 0, 0, boxWidth, boxHeight);
        ctx.restore();
      }
    } finally {
      releaseScratchCanvas(bevelScratch);
    }
  }
  resetShadow(ctx);

  // Pass 4: textDecoration (underline / line-through) + organic tapered brush underline swoop
  if (layer.textDecoration === 'underline' || layer.textDecoration === 'line-through') {
    const lineW = Math.max(2, Math.round(layer.fontSize * 0.06));
    ctx.lineWidth = lineW;
    for (const ll of lineLayouts) {
      const decY =
        layer.textDecoration === 'underline'
          ? ll.y + layer.fontSize * 1.02
          : ll.y + layer.fontSize * 0.52;
      ctx.strokeStyle = layer.fill;
      ctx.beginPath();
      ctx.moveTo(ll.startX, decY);
      ctx.lineTo(ll.startX + ll.totalW, decY);
      ctx.stroke();
    }
  }
  if (layer.accentDecoration === 'brush-underline' && lineLayouts.length > 0) {
    const lastLine = lineLayouts[lineLayouts.length - 1]!;
    const sx1 = lastLine.startX - 6;
    const sx2 = lastLine.startX + lastLine.totalW + 10;
    const sy = lastLine.y + layer.fontSize * 1.06;
    const midX = sx1 + Math.max(40, sx2 - sx1) * 0.48;
    const midY = sy - 7;
    const swoopCol = layer.accentDecorationColor || '#10B981';
    ctx.save();
    const grad = ctx.createLinearGradient(sx1, sy, sx2, sy);
    grad.addColorStop(0, swoopCol);
    grad.addColorStop(0.75, swoopCol);
    grad.addColorStop(1, colorWithAlpha(swoopCol, 0.5, 'rgba(16,185,129,0.5)'));
    ctx.fillStyle = grad;
    ctx.beginPath();
    ctx.moveTo(sx1, sy - 5);
    ctx.quadraticCurveTo(midX, midY - 7, sx2, sy - 11);
    ctx.quadraticCurveTo(sx2 + 4, sy - 8, sx2 + 1, sy - 5);
    ctx.quadraticCurveTo(midX, midY + 6, sx1 + 2, sy + 11);
    ctx.quadraticCurveTo(sx1 - 6, sy + 4, sx1, sy - 5);
    ctx.closePath();
    ctx.fill();
    ctx.restore();
  }

  ctx.restore();
}

function renderCurvedTextInternal(
  ctx: CanvasRenderingContext2D,
  layer: TextLayer,
  boxWidth: number,
  boxHeight: number
): void {
  const hasRuns = !!(layer.styleRuns && layer.styleRuns.length > 0);

  ctx.save();
  ctx.lineJoin = 'round';
  ctx.lineCap = 'round';
  ctx.miterLimit = 2;
  ctx.textAlign = 'center';
  ctx.textBaseline = 'middle';
  ctx.font = buildFontString(layer, getStyleAtIndex(layer, 0));

  const { layout } = computeCenteredCurvedLayout(ctx, layer, boxWidth, boxHeight);

  const useOuterStroke = layer.outerStroke !== false;
  const rawStrokeW = layer.strokeWidth || 0;
  const strokeDrawWidth = rawStrokeW > 0 ? (useOuterStroke ? rawStrokeW * 2 : rawStrokeW) : 0;

  // Pass 1A: Highlight annular sectors behind styled runs
  if (hasRuns && Number.isFinite(layout.radius)) {
    const circleX = layout.apexX;
    const circleY = layout.apexY + layout.sign * layout.radius;
    for (const g of layout.glyphs) {
      const st = getStyleAtIndex(layer, g.startIndex);
      if (!st.highlightBg) continue;
      const halfSpan = (g.width / 2 + st.highlightPadX) / layout.radius;
      const centerAngle =
        layout.sign > 0 ? -Math.PI / 2 + g.angle : Math.PI / 2 - g.angle;
      const halfH = (layer.fontSize * st.fontScale) * 0.55 + st.highlightPadY;
      ctx.save();
      ctx.fillStyle = st.highlightBg;
      ctx.beginPath();
      ctx.arc(circleX, circleY, layout.radius + halfH, centerAngle - halfSpan, centerAngle + halfSpan, false);
      ctx.arc(circleX, circleY, Math.max(2, layout.radius - halfH), centerAngle + halfSpan, centerAngle - halfSpan, true);
      ctx.closePath();
      ctx.fill();
      ctx.restore();
    }
  }

  // Pass 1B: Lift / Hard Shadow across ALL glyphs
  if (layer.liftShadow || layer.hardShadow || layer.textShadow) {
    ctx.save();
    if (layer.liftShadow) {
      ctx.shadowColor = 'rgba(0,0,0,0.88)';
      ctx.shadowBlur = Math.max(14, Math.round(layer.fontSize * 0.28));
      ctx.shadowOffsetX = 0;
      ctx.shadowOffsetY = Math.round(layer.fontSize * 0.05);
    } else if (layer.hardShadow) {
      ctx.shadowColor = layer.hardShadow.color || '#000000';
      ctx.shadowBlur = 0;
      ctx.shadowOffsetX = layer.hardShadow.offsetX;
      ctx.shadowOffsetY = layer.hardShadow.offsetY;
    } else if (layer.textShadow) {
      const s = parseTextShadow(layer.textShadow);
      if (s) {
        ctx.shadowColor = s.color;
        ctx.shadowBlur = s.blur;
        ctx.shadowOffsetX = s.offsetX;
        ctx.shadowOffsetY = s.offsetY;
      }
    }
    for (const g of layout.glyphs) {
      const st = getStyleAtIndex(layer, g.startIndex);
      ctx.save();
      ctx.translate(g.x, g.y);
      ctx.rotate(g.rotation);
      ctx.font = buildFontString(layer, st);
      const sColor = st.stroke || layer.stroke;
      if (sColor && strokeDrawWidth > 0 && !g.isEmoji) {
        ctx.strokeStyle = sColor;
        ctx.lineWidth = strokeDrawWidth;
        ctx.strokeText(g.seg, 0, 0);
      } else {
        ctx.fillStyle = st.fill;
        ctx.fillText(g.seg, 0, 0);
      }
      ctx.restore();
    }
    ctx.restore();
  }

  // Pass 1C: Smooth font-proportional 3D stacked extrusion on curved glyphs
  if (layer.extrude3d && layer.extrude3d.depth > 0) {
    const depth = Math.max(1, Math.min(24, Math.round(layer.extrude3d.depth)));
    const dx = layer.extrude3d.dx ?? 0.45;
    const dy = layer.extrude3d.dy ?? 0.85;
    resetShadow(ctx);
    for (const g of layout.glyphs) {
      const st = getStyleAtIndex(layer, g.startIndex);
      const segSize = Math.max(8, layer.fontSize * st.fontScale);
      const sizeScale = Math.max(0.45, Math.min(1.25, segSize / 150));
      const baseFor3d = st.fillGradient?.bottom ?? st.fill;
      ctx.save();
      ctx.translate(g.x, g.y);
      ctx.rotate(g.rotation);
      ctx.font = buildFontString(layer, st);
      for (let step = depth; step >= 1; step -= 1) {
        ctx.fillStyle = extrudeStepColor(
          baseFor3d,
          step,
          depth,
          layer.extrude3d.color
        );
        ctx.fillText(g.seg, step * dx * sizeScale, step * dy * sizeScale);
      }
      ctx.restore();
    }
  }

  // Pass 2: ALL outer strokes across ALL glyphs (zero adjacent-letter seam overlap)
  if (strokeDrawWidth > 0) {
    resetShadow(ctx);
    for (const g of layout.glyphs) {
      if (g.isEmoji) continue;
      const st = getStyleAtIndex(layer, g.startIndex);
      const sColor = st.stroke || layer.stroke;
      if (!sColor) continue;
      ctx.save();
      ctx.translate(g.x, g.y);
      ctx.rotate(g.rotation);
      ctx.font = buildFontString(layer, st);
      ctx.strokeStyle = sColor;
      ctx.lineWidth = strokeDrawWidth;
      ctx.strokeText(g.seg, 0, 0);
      ctx.restore();
    }
  }

  // Pass 3: ALL clean fills across ALL glyphs
  resetShadow(ctx);
  for (const g of layout.glyphs) {
    const st = getStyleAtIndex(layer, g.startIndex);
    ctx.save();
    ctx.translate(g.x, g.y);
    ctx.rotate(g.rotation);
    ctx.font = buildFontString(layer, st);
    const segSize = Math.max(8, layer.fontSize * st.fontScale);
    const activeGrad =
      st.fillGradient ??
      (!st.highlightBg && segSize >= 56
        ? subtleSurfaceGradient(st.fill)
        : null);
    if (activeGrad) {
      const grad = ctx.createLinearGradient(0, -segSize * 0.45, 0, segSize * 0.45);
      grad.addColorStop(0, activeGrad.top);
      grad.addColorStop(1, activeGrad.bottom);
      ctx.fillStyle = grad;
    } else {
      ctx.fillStyle = st.fill;
    }
    const texPat = layer.fillTexture
      ? createScaledTexturePattern(ctx, layer.fillTexture, undefined, {
          x: g.x,
          y: g.y,
          rotationRad: g.rotation,
        })
      : null;
    if (texPat && layer.fillTexture?.kind === 'builtin') {
      ctx.fillStyle = texPat;
      ctx.fillText(g.seg, 0, 0);
    } else {
      ctx.fillText(g.seg, 0, 0);
      if (texPat) {
        ctx.fillStyle = texPat;
        ctx.fillText(g.seg, 0, 0);
      }
    }
    ctx.restore();
  }

  ctx.restore();
}

/**
 * Renders non-arc warps (arch, wave, bulge, perspective) via 2x supersampled
 * offscreen scratch canvas sliced into 2px vertical strips with 0.5px overlap.
 */
function renderSliceWarpedText(
  ctx: CanvasRenderingContext2D,
  layer: TextLayer,
  boxWidth: number,
  boxHeight: number,
  warpType: Exclude<NonNullable<TextLayer['warpType']>, 'none'>,
  intensity: number
): void {
  const scale = 2;
  const pad = Math.max(24, (layer.strokeWidth || 0) * 2 + 20);
  const baseBounds = measureFlatBaseBounds(ctx, layer);
  const baseHeight = baseBounds.height;
  const warpMetrics = computeWarpVerticalMetrics(baseHeight, warpType, intensity);

  const srcW = Math.ceil((boxWidth + pad * 2) * scale);
  const srcH = Math.ceil((baseHeight + pad * 2) * scale);
  const scratch = acquireScratchCanvas(srcW, srcH);

  try {
    const sCtx = getSrgbContext(scratch);
    if (!sCtx) return;
    sCtx.save();
    sCtx.scale(scale, scale);
    sCtx.translate(pad, pad);
    renderFlatTextInternal(sCtx, layer, boxWidth, baseHeight);
    sCtx.restore();

    const a = Math.max(-1, Math.min(1, intensity / 100));
    const drawW = boxWidth + pad * 2;
    const drawH = baseHeight + pad * 2;
    const amp = warpMetrics.amp;
    const baseTop = (boxHeight - baseHeight) / 2 + warpMetrics.centerShiftY;
    const slicePx = 2;
    const numSlices = Math.ceil(drawW / slicePx);

    ctx.save();
    ctx.imageSmoothingEnabled = true;
    ctx.imageSmoothingQuality = 'high';

    for (let i = 0; i < numSlices; i++) {
      const dx = -pad + i * slicePx;
      const sx = i * slicePx * scale;
      const sSlice = Math.min(slicePx * scale, srcW - sx);
      if (sSlice <= 0) break;

      const t = (i + 0.5) / numSlices; // 0..1
      const u = 2 * t - 1; // -1..1
      let dy = baseTop - pad;
      let dh = drawH;

      switch (warpType) {
        case 'arch':
          dy = baseTop - pad - amp * (1 - u * u);
          break;
        case 'wave':
          dy = baseTop - pad + amp * Math.sin(Math.PI * 2 * t);
          break;
        case 'bulge': {
          const factor = Math.max(0.35, 1 + 0.65 * a * (1 - u * u));
          dh = drawH * factor;
          dy = boxHeight / 2 - dh / 2;
          break;
        }
        case 'perspective': {
          const factor = Math.max(0.35, 1 + 0.6 * a * u);
          dh = drawH * factor;
          dy = boxHeight / 2 - dh / 2;
          break;
        }
      }

      ctx.drawImage(scratch, sx, 0, sSlice, srcH, dx, dy, slicePx + 0.5, dh);
    }

    ctx.restore();
  } finally {
    releaseScratchCanvas(scratch);
  }
}

/**
 * Public entry point: renders any TextLayer (flat, curved, or warped) with
 * outer-only strokes, Lift/hard shadows, StyledRun[] word highlights, emoji & RTL guards.
 */
export function renderEnhancedTextLayer(
  ctx: CanvasRenderingContext2D,
  layer: TextLayer,
  renderOpts?: TextRenderOptions
): void {
  const { width: boxWidth, height: boxHeight } = layer.transform;
  const warpType = layer.warpType ?? 'none';
  const curve = layer.curve ?? 0;
  const warpIntensity = layer.warpIntensity ?? (curve !== 0 ? curve : 50);

  // If layer is translucent and has outer stroke, composite on scratch buffer at alpha=1
  // so the inner half of the stroke never bleeds through translucent fill.
  const needsOpacityBuffer = layer.opacity < 100 && (layer.strokeWidth ?? 0) > 0;

  const drawInto = (target: CanvasRenderingContext2D) => {
    if (warpType !== 'none') {
      renderSliceWarpedText(target, layer, boxWidth, boxHeight, warpType, warpIntensity);
    } else if (curve !== 0) {
      // Preserve Arabic/RTL contextual ligatures via 2x flat-slice arch warp
      if (isRtlText(layer.content || '') || layer.textDirection === 'rtl') {
        renderSliceWarpedText(target, layer, boxWidth, boxHeight, 'arch', curve);
      } else {
        renderCurvedTextInternal(target, layer, boxWidth, boxHeight);
      }
    } else {
      renderFlatTextInternal(target, layer, boxWidth, boxHeight, renderOpts);
    }
  };

  if (needsOpacityBuffer) {
    const pad = Math.max(40, (layer.strokeWidth || 0) * 2 + 24);
    const scratch = acquireScratchCanvas(boxWidth + pad * 2, boxHeight + pad * 2);
    try {
      const sCtx = getSrgbContext(scratch);
      if (sCtx) {
        sCtx.translate(pad, pad);
        drawInto(sCtx);
        ctx.drawImage(scratch, -pad, -pad, boxWidth + pad * 2, boxHeight + pad * 2);
      }
    } finally {
      releaseScratchCanvas(scratch);
    }
    return;
  }

  drawInto(ctx);
}
