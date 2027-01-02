/**
 * Deterministic Layered `canvasDocument` Builder & Server Preview Compositor
 * (Editor PR 3).
 *
 * Uses @resvg/resvg-js with bundled OFL TTF fonts (`loadSystemFonts: false`)
 * + stacked double-`<text>` outer strokes (never relying on `paint-order`) so
 * preview PNGs are pixel-identical on Windows dev, macOS, and Railway Linux
 * containers without OS `fontconfig` dependencies.
 */

import { fork } from 'child_process';
import fs from 'fs';
import os from 'os';
import path from 'path';
import sharp from 'sharp';
import { Resvg } from '@resvg/resvg-js';
import type { Prisma } from '@prisma/client';
import {
  BUILTIN_TEXTURE_SIZE,
  getBuiltinTexturePngBase64,
  TEXTURE_SCALE_MAX,
  TEXTURE_SCALE_MIN,
  TextFillTextureSchema,
} from './text-texture.util';
import { getTypographyFeatureFlags } from '../../config/feature-flags.config';
import type {
  AssetSlot,
  GraphicFrameStyle,
  HeadlineAccentDecoration,
  HeadlineFillStyle,
  HeadlineFontChoice,
  HeadlineTextDepth,
  HeadlineTilt,
  PlannedBet,
  ScaleBoostLevel,
  SubBadgeStyle,
  TextLane,
  TextPresetId,
  ThumbnailThemeMode,
  TypographyDna,
} from './thumbnail-planner.service';
import type { CanvasDocument } from './types';
import { logger } from '../../utils/logger';

if (typeof sharp.cache === 'function') {
  sharp.cache(false);
}
if (typeof sharp.concurrency === 'function') {
  sharp.concurrency(1);
}

export const CANVAS_WIDTH = 1280;
export const CANVAS_HEIGHT = 720;

// YouTube bottom-right duration stamp safe zone (12:34 pill)
export const SAFE_ZONE_DURATION_X = 1060;
export const SAFE_ZONE_DURATION_Y = 620;

export const MIN_SIBLING_GAP = 16;
export const STACKED_COLUMN_GAP = 20;
export const CANVAS_MARGIN = 24;

const FONT_DIR = path.resolve(__dirname, '../../../assets/fonts');
export const BUNDLED_FONT_FILES = [
  path.join(FONT_DIR, 'Anton-Regular.ttf'),
  path.join(FONT_DIR, 'BebasNeue-Regular.ttf'),
  path.join(FONT_DIR, 'Montserrat-Regular.ttf'),
  path.join(FONT_DIR, 'Montserrat-Bold.ttf'),
  path.join(FONT_DIR, 'Montserrat-Black.ttf'),
  path.join(FONT_DIR, 'Bangers-Regular.ttf'),
  path.join(FONT_DIR, 'PlayfairDisplay-Bold.ttf'),
  path.join(FONT_DIR, 'PlayfairDisplay-Black.ttf'),
  path.join(FONT_DIR, 'BlackOpsOne-Regular.ttf'),
  path.join(FONT_DIR, 'ChakraPetch-Bold.ttf'),
  path.join(FONT_DIR, 'JetBrainsMono-ExtraBold.ttf'),
  path.join(FONT_DIR, 'PermanentMarker-Regular.ttf'),
];

export type BundledFontFamily =
  | 'Anton'
  | 'Bebas Neue'
  | 'Montserrat'
  | 'Bangers'
  | 'Playfair Display'
  | 'Black Ops One'
  | 'Chakra Petch'
  | 'JetBrains Mono'
  | 'Permanent Marker';

export interface FrameBorderConfig {
  color: string;
  thickness: number;
  radius: number;
}

export interface HeaderBarConfig {
  color: string;
  height: number;
  accentLineColor?: string | undefined;
}

export interface BackingCardConfig {
  color: string;
  opacity?: number | undefined;
  radius?: number | undefined;
  borderColor?: string | undefined;
}

export interface SocialCardConfig {
  author: string;
  handle?: string | undefined;
  quote: string;
  theme: 'light' | 'dark';
  badgeLabel?: string | undefined;
  verified?: boolean | undefined;
  accentColor?: string | undefined;
}

export interface TextPresetStyle {
  fontFamily: BundledFontFamily;
  fill: string;
  stroke: string;
  strokeWidth: number;
  highlightBg?: string;
  hardShadow: { offsetX: number; offsetY: number; color: string };
}

export interface TextFillGradient {
  top: string;
  bottom: string;
}

export interface TextExtrude3d {
  depth: number;
  dx: number;
  dy: number;
  color?: string | undefined;
}

export function darkenHexColor(hex: string, factor = 0.42): string {
  const trimmed = hex.trim();
  if (!HEX_COLOR_RE.test(trimmed)) return '#1F2937';
  const f = Math.max(0, Math.min(1, factor));
  if (hexRelativeLuminance(trimmed) > 0.9) {
    const v = Math.max(0, Math.min(255, Math.round(55 + f * 190)))
      .toString(16)
      .padStart(2, '0');
    return `#${v}${v}${v}`;
  }
  const toHex = (v: number): string =>
    Math.max(0, Math.min(255, Math.round(v)))
      .toString(16)
      .padStart(2, '0');
  const r = parseInt(trimmed.slice(1, 3), 16);
  const g = parseInt(trimmed.slice(3, 5), 16);
  const b = parseInt(trimmed.slice(5, 7), 16);
  // Warm yellows/golds decay G & B faster so shadows turn rich golden-bronze instead of olive mud
  if (r > 180 && g > 140 && b < 110) {
    return `#${toHex(r * f)}${toHex(g * f ** 1.38)}${toHex(b * f ** 1.85)}`;
  }
  return `#${toHex(r * f)}${toHex(g * f ** 1.12)}${toHex(b * f ** 1.12)}`;
}

export function extrudeStepColor(
  baseHex: string,
  step: number,
  depth: number,
  overrideColor?: string
): string {
  const t = depth <= 1 ? 1 : (step - 1) / (depth - 1);
  if (overrideColor && HEX_COLOR_RE.test(overrideColor.trim())) {
    return darkenHexColor(overrideColor.trim(), 1 - t * 0.45);
  }
  return darkenHexColor(baseHex, 0.54 - t * 0.36);
}

export function subtleSurfaceGradient(hex: string): TextFillGradient | null {
  const trimmed = hex.trim();
  if (!HEX_COLOR_RE.test(trimmed)) return null;
  const lum = hexRelativeLuminance(trimmed);
  if (Number.isNaN(lum) || lum < 0.12) return null;
  if (lum > 0.9) return { top: '#FFFFFF', bottom: '#E2E8F0' };
  const lift = (v: number): string =>
    Math.max(0, Math.min(255, Math.round(v + (255 - v) * 0.16)))
      .toString(16)
      .padStart(2, '0');
  const r = parseInt(trimmed.slice(1, 3), 16);
  const g = parseInt(trimmed.slice(3, 5), 16);
  const b = parseInt(trimmed.slice(5, 7), 16);
  return {
    top: `#${lift(r)}${lift(g)}${lift(b)}`,
    bottom: darkenHexColor(trimmed, 0.85),
  };
}

export const FILL_GRADIENT_PRESETS: Record<
  Exclude<HeadlineFillStyle, 'solid'>,
  TextFillGradient
> = {
  'gold-gradient': { top: '#FFF380', bottom: '#F59E0B' },
  'fire-gradient': { top: '#FF6B4A', bottom: '#DC2626' },
  'ice-gradient': { top: '#E0F2FE', bottom: '#38BDF8' },
};

export interface TextStyleRunSpec {
  start: number;
  end: number;
  fill?: string | undefined;
  fillGradient?: TextFillGradient | undefined;
  strokeColor?: string | undefined;
  highlightBg?: string | undefined;
  highlightPadX?: number | undefined;
  highlightPadY?: number | undefined;
  highlightRadius?: number | undefined;
  fontWeight?: number | undefined;
  fontStyle?: 'normal' | 'italic' | undefined;
  fontScale?: number | undefined;
}

interface ParsedTtfMetrics {
  unitsPerEm: number;
  advanceWidths: number[];
  cmap: Map<number, number>;
}

const ttfMetricsCache = new Map<string, ParsedTtfMetrics | null>();

function resolveBundledFontPath(
  fontFamily: string,
  fontWeight: number
): string {
  const fam = fontFamily.toLowerCase();
  if (fam.includes('bebas')) {
    return path.join(FONT_DIR, 'BebasNeue-Regular.ttf');
  }
  if (fam.includes('bangers')) {
    return path.join(FONT_DIR, 'Bangers-Regular.ttf');
  }
  if (fam.includes('black ops')) {
    return path.join(FONT_DIR, 'BlackOpsOne-Regular.ttf');
  }
  if (fam.includes('chakra')) {
    return path.join(FONT_DIR, 'ChakraPetch-Bold.ttf');
  }
  if (fam.includes('jetbrains')) {
    return path.join(FONT_DIR, 'JetBrainsMono-ExtraBold.ttf');
  }
  if (fam.includes('permanent marker')) {
    return path.join(FONT_DIR, 'PermanentMarker-Regular.ttf');
  }
  if (fam.includes('playfair')) {
    if (fontWeight >= 800) {
      return path.join(FONT_DIR, 'PlayfairDisplay-Black.ttf');
    }
    return path.join(FONT_DIR, 'PlayfairDisplay-Bold.ttf');
  }
  if (fam.includes('montserrat')) {
    if (fontWeight >= 800) return path.join(FONT_DIR, 'Montserrat-Black.ttf');
    if (fontWeight >= 600) return path.join(FONT_DIR, 'Montserrat-Bold.ttf');
    return path.join(FONT_DIR, 'Montserrat-Regular.ttf');
  }
  return path.join(FONT_DIR, 'Anton-Regular.ttf');
}

function parseTtfMetricsFromBuffer(buf: Buffer): ParsedTtfMetrics | null {
  if (buf.length < 12) return null;
  const numTables = buf.readUInt16BE(4);
  const tables = new Map<string, { offset: number; length: number }>();
  for (let i = 0; i < numTables; i += 1) {
    const rec = 12 + i * 16;
    if (rec + 16 > buf.length) return null;
    const tag = buf.slice(rec, rec + 4).toString('ascii');
    tables.set(tag, {
      offset: buf.readUInt32BE(rec + 8),
      length: buf.readUInt32BE(rec + 12),
    });
  }
  const head = tables.get('head');
  const hhea = tables.get('hhea');
  const hmtx = tables.get('hmtx');
  const maxp = tables.get('maxp');
  const cmapTable = tables.get('cmap');
  if (!head || !hhea || !hmtx || !maxp || !cmapTable) return null;
  if (head.offset + 20 > buf.length || hhea.offset + 36 > buf.length) {
    return null;
  }
  if (maxp.offset + 6 > buf.length || cmapTable.offset + 4 > buf.length) {
    return null;
  }

  const unitsPerEm = buf.readUInt16BE(head.offset + 18);
  const numGlyphs = buf.readUInt16BE(maxp.offset + 4);
  const numberOfHMetrics = buf.readUInt16BE(hhea.offset + 34);
  if (!unitsPerEm || !numGlyphs || !numberOfHMetrics) return null;

  const advanceWidths: number[] = [];
  let lastAdvance = 0;
  for (let g = 0; g < numGlyphs; g += 1) {
    if (g < numberOfHMetrics) {
      const pos = hmtx.offset + g * 4;
      if (pos + 2 > buf.length) break;
      lastAdvance = buf.readUInt16BE(pos);
    }
    advanceWidths.push(lastAdvance);
  }

  const numSubtables = buf.readUInt16BE(cmapTable.offset + 2);
  let fmt12Offset: number | null = null;
  let fmt4Offset: number | null = null;
  for (let i = 0; i < numSubtables; i += 1) {
    const rec = cmapTable.offset + 4 + i * 8;
    if (rec + 8 > buf.length) break;
    const platformId = buf.readUInt16BE(rec);
    const encodingId = buf.readUInt16BE(rec + 2);
    const subOffset = cmapTable.offset + buf.readUInt32BE(rec + 4);
    if (subOffset + 4 > buf.length) continue;
    const format = buf.readUInt16BE(subOffset);
    if (
      format === 12 &&
      (platformId === 0 || (platformId === 3 && encodingId === 10))
    ) {
      fmt12Offset = subOffset;
    } else if (
      format === 4 &&
      (platformId === 0 || (platformId === 3 && encodingId === 1))
    ) {
      fmt4Offset = subOffset;
    }
  }

  const cmap = new Map<number, number>();
  if (fmt12Offset !== null && fmt12Offset + 16 <= buf.length) {
    const numGroups = buf.readUInt32BE(fmt12Offset + 12);
    for (let i = 0; i < numGroups; i += 1) {
      const g = fmt12Offset + 16 + i * 12;
      if (g + 12 > buf.length) break;
      const startChar = buf.readUInt32BE(g);
      const endChar = buf.readUInt32BE(g + 4);
      const startGlyph = buf.readUInt32BE(g + 8);
      if (endChar - startChar > 0x10000) continue;
      for (let cp = startChar; cp <= endChar; cp += 1) {
        if (cp <= 0xffff) cmap.set(cp, startGlyph + (cp - startChar));
      }
    }
  } else if (fmt4Offset !== null && fmt4Offset + 14 <= buf.length) {
    const segCountX2 = buf.readUInt16BE(fmt4Offset + 6);
    const segCount = segCountX2 / 2;
    const endCodeStart = fmt4Offset + 14;
    const startCodeStart = endCodeStart + segCountX2 + 2;
    const idDeltaStart = startCodeStart + segCountX2;
    const idRangeOffsetStart = idDeltaStart + segCountX2;
    if (idRangeOffsetStart + segCountX2 <= buf.length) {
      for (let i = 0; i < segCount; i += 1) {
        const endCode = buf.readUInt16BE(endCodeStart + i * 2);
        const startCode = buf.readUInt16BE(startCodeStart + i * 2);
        if (startCode === 0xffff) break;
        const idDelta = buf.readInt16BE(idDeltaStart + i * 2);
        const idRangePos = idRangeOffsetStart + i * 2;
        const idRangeOffset = buf.readUInt16BE(idRangePos);
        for (let cp = startCode; cp <= endCode; cp += 1) {
          let gid = 0;
          if (idRangeOffset === 0) {
            gid = (cp + idDelta) & 0xffff;
          } else {
            const gPos = idRangePos + idRangeOffset + (cp - startCode) * 2;
            if (gPos + 2 <= buf.length) {
              const rawGid = buf.readUInt16BE(gPos);
              if (rawGid !== 0) gid = (rawGid + idDelta) & 0xffff;
            }
          }
          if (gid !== 0) cmap.set(cp, gid);
        }
      }
    }
  }

  return { unitsPerEm, advanceWidths, cmap };
}

function getBundledTtfMetrics(
  fontFamily: string,
  fontWeight: number
): ParsedTtfMetrics | null {
  const fontPath = resolveBundledFontPath(fontFamily, fontWeight);
  const cached = ttfMetricsCache.get(fontPath);
  if (cached !== undefined) return cached;
  try {
    const parsed = parseTtfMetricsFromBuffer(fs.readFileSync(fontPath));
    ttfMetricsCache.set(fontPath, parsed);
    return parsed;
  } catch {
    ttfMetricsCache.set(fontPath, null);
    return null;
  }
}

function getCustomTtfMetrics(
  fontPath: string,
  cache?: Map<string, ParsedTtfMetrics | null>
): ParsedTtfMetrics | null {
  if (cache?.has(fontPath)) {
    return cache.get(fontPath) ?? null;
  }
  try {
    const parsed = parseTtfMetricsFromBuffer(fs.readFileSync(fontPath));
    cache?.set(fontPath, parsed);
    return parsed;
  } catch {
    cache?.set(fontPath, null);
    return null;
  }
}

/**
 * Measure exact rendered horizontal advance width (px) for text using the
 * bundled static TTF `cmap` + `hmtx` tables (matching Resvg & Canvas 2D),
 * or an owner-verified custom font binary path when provided.
 */
export function measureBundledTextWidth(
  text: string,
  fontFamily: string,
  fontWeight: number,
  fontSize: number,
  letterSpacing = 0,
  customFontPathsByAlias?: Record<string, string>,
  customMetricsCache?: Map<string, ParsedTtfMetrics | null>
): number {
  if (!text) return 0;
  const customPath = customFontPathsByAlias?.[fontFamily];
  const metrics = customPath
    ? getCustomTtfMetrics(customPath, customMetricsCache)
    : getBundledTtfMetrics(fontFamily, fontWeight);
  const chars = Array.from(text);
  if (!metrics) {
    return (
      chars.length * fontSize * 0.58 +
      Math.max(0, chars.length - 1) * letterSpacing
    );
  }
  const scale = fontSize / metrics.unitsPerEm;
  const fallbackAdv = metrics.advanceWidths[0] ?? metrics.unitsPerEm * 0.55;
  let totalUnits = 0;
  for (const ch of chars) {
    const cp = ch.codePointAt(0) ?? 32;
    const gid = metrics.cmap.get(cp);
    const adv =
      gid !== undefined && metrics.advanceWidths[gid] !== undefined
        ? metrics.advanceWidths[gid]!
        : fallbackAdv;
    totalUnits += adv;
  }
  return totalUnits * scale + Math.max(0, chars.length - 1) * letterSpacing;
}

export const TEXT_PRESET_STYLES: Record<TextPresetId, TextPresetStyle> = {
  beast: {
    fontFamily: 'Anton',
    fill: '#FACC15',
    stroke: '#0A0A0A',
    strokeWidth: 10,
    hardShadow: { offsetX: 6, offsetY: 6, color: '#000000' },
  },
  fire: {
    fontFamily: 'Anton',
    fill: '#FFFFFF',
    stroke: '#7C2D12',
    strokeWidth: 10,
    hardShadow: { offsetX: 6, offsetY: 6, color: '#EA580C' },
  },
  neon: {
    fontFamily: 'Bebas Neue',
    fill: '#A3E635',
    stroke: '#052E16',
    strokeWidth: 9,
    hardShadow: { offsetX: 5, offsetY: 5, color: '#0EA5E9' },
  },
  clean: {
    fontFamily: 'Montserrat',
    fill: '#FFFFFF',
    stroke: '#0F172A',
    strokeWidth: 8,
    hardShadow: { offsetX: 4, offsetY: 5, color: '#000000' },
  },
  marker: {
    fontFamily: 'Montserrat',
    fill: '#FFFFFF',
    stroke: '#0A0A0A',
    strokeWidth: 6,
    highlightBg: '#E11D48',
    hardShadow: { offsetX: 4, offsetY: 4, color: '#000000' },
  },
};

export interface BuildLayeredCanvasDocumentParams {
  bet: PlannedBet;
  basePlateUrl: string;
  screenshotUrl?: string;
  logoUrl?: string;
  logoAspectRatio?: number;
  screenshotAspectRatio?: number;
  faceBoxes?: BoxRect[];
  foregroundSubjectUrl?: string;
  foregroundPlateHash?: string;
  textDepthOverride?: HeadlineTextDepth;
}

interface ScrimSpec {
  direction: 'left' | 'right' | 'top' | 'bottom';
  color: string;
  opacity: number;
  coverage: number;
  targetContrast: number;
}

export interface BoxRect {
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface ResolveOverlayLayoutParams {
  lane: TextLane;
  hasHeadline: boolean;
  hasScreenshot: boolean;
  screenshotAspectRatio?: number | undefined;
  hasLogo: boolean;
  logoAspectRatio?: number | undefined;
  assetSlot?: AssetSlot | undefined;
  faceBoxes?: BoxRect[] | undefined;
  pinnedHeadlineRect?: BoxRect | undefined;
  pinnedHeadlineAlign?: 'left' | 'center' | 'right' | undefined;
}

export interface ResolvedOverlayLayout {
  effectiveLane: TextLane;
  headlineRect?: BoxRect | undefined;
  headlineAlign?: 'left' | 'center' | 'right' | undefined;
  screenshotRect?: BoxRect | undefined;
  logoRect?: BoxRect | undefined;
}

export function escapeXml(raw: string): string {
  return raw
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

const HEX_COLOR_RE = /^#[0-9a-fA-F]{6}$/;
const MAX_DARK_SCRIM_LUMINANCE = 0.06;
const MIN_HEADLINE_CONTRAST_RATIO = 4.5;
const MIN_BLENDED_SCRIM_LARGE_TEXT_CONTRAST = 3.0;
const DEFAULT_SCRIM_OPACITY = 0.85;
export const SCRIM_MID_STOP_RATIO = 0.7;
export const SCRIM_MID_OPACITY_FACTOR = 0.78;
/**
 * 11-stop hybrid eased scrim alpha ramp (Andreas Larsen easing-gradient pattern):
 * holds strong contrast beneath headline text (`0..0.45`), then feathers smoothly
 * (`d(alpha)/du -> 0`) across `0.45..1.0` to eliminate visible Mach banding.
 */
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
const SCRIM_FAR_EDGE_COVERAGE_DIVISOR = 0.52;
const MAX_SCRIM_COVERAGE = 0.95;

/**
 * W3C WCAG 2.1 (errata) / 2.2 relative luminance for a 6-digit `#RRGGBB` color.
 * Returns `NaN` for invalid hex strings so callers never treat them as black.
 */
export function hexRelativeLuminance(hex: string): number {
  const trimmed = hex.trim();
  if (!HEX_COLOR_RE.test(trimmed)) return Number.NaN;
  const r = parseInt(trimmed.slice(1, 3), 16) / 255;
  const g = parseInt(trimmed.slice(3, 5), 16) / 255;
  const b = parseInt(trimmed.slice(5, 7), 16) / 255;
  const linearize = (c: number): number =>
    c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
  return 0.2126 * linearize(r) + 0.7152 * linearize(g) + 0.0722 * linearize(b);
}

/**
 * W3C WCAG 2.1 / 2.2 contrast ratio `(L1 + 0.05) / (L2 + 0.05)` in `[1, 21]`.
 * Returns `0` when either input is not a valid `#RRGGBB` hex string.
 */
export function hexContrastRatio(hexA: string, hexB: string): number {
  const lA = hexRelativeLuminance(hexA);
  const lB = hexRelativeLuminance(hexB);
  if (Number.isNaN(lA) || Number.isNaN(lB)) return 0;
  const lighter = Math.max(lA, lB);
  const darker = Math.min(lA, lB);
  return (lighter + 0.05) / (darker + 0.05);
}

/**
 * Ensure directional scrims stay dark (`L <= 0.06`). Rejects light/pastel LLM
 * outputs so headline text never loses contrast against a washed-out scrim.
 */
export function resolveSafeScrimColor(
  candidate?: string | undefined,
  fallback = '#090B10',
  theme: ThumbnailThemeMode = 'dark'
): string {
  const trimmed = candidate?.trim();
  if (theme === 'light') {
    if (
      trimmed &&
      HEX_COLOR_RE.test(trimmed) &&
      hexRelativeLuminance(trimmed) >= 0.78
    ) {
      return trimmed;
    }
    return fallback &&
      HEX_COLOR_RE.test(fallback) &&
      hexRelativeLuminance(fallback) >= 0.78
      ? fallback
      : '#FFFFFF';
  }
  if (
    trimmed &&
    HEX_COLOR_RE.test(trimmed) &&
    hexRelativeLuminance(trimmed) <= MAX_DARK_SCRIM_LUMINANCE
  ) {
    return trimmed;
  }
  return fallback;
}

export interface ResolveHeadlineFillOptions {
  candidatePrimary?: string | undefined;
  candidateAccent?: string | undefined;
  presetFill: string;
  strokeColor: string;
  scrimColor: string;
  scrimOpacity?: number | undefined;
  highlightBg?: string | undefined;
  theme?: ThumbnailThemeMode | undefined;
}

/**
 * Blend a translucent `#RRGGBB` scrim over pure white (`#FFFFFF`) to model
 * worst-case bright photographic backgrounds beneath the headline.
 */
function blendScrimOverWhite(scrimHex: string, opacity: number): string {
  const alpha = Math.max(0, Math.min(1, opacity));
  const blend = (channel: number): string =>
    Math.round(channel * alpha + 255 * (1 - alpha))
      .toString(16)
      .padStart(2, '0');
  const r = parseInt(scrimHex.slice(1, 3), 16);
  const g = parseInt(scrimHex.slice(3, 5), 16);
  const b = parseInt(scrimHex.slice(5, 7), 16);
  return `#${blend(r)}${blend(g)}${blend(b)}`;
}

/**
 * Blend a translucent light scrim over pure black (`#000000`) to model
 * worst-case dark photographic backgrounds beneath light-mode ink.
 */
function blendScrimOverBlack(scrimHex: string, opacity: number): string {
  const alpha = Math.max(0, Math.min(1, opacity));
  const blend = (channel: number): string =>
    Math.round(channel * alpha)
      .toString(16)
      .padStart(2, '0');
  const r = parseInt(scrimHex.slice(1, 3), 16);
  const g = parseInt(scrimHex.slice(3, 5), 16);
  const b = parseInt(scrimHex.slice(5, 7), 16);
  return `#${blend(r)}${blend(g)}${blend(b)}`;
}

/**
 * Compute the normalized distance `[0, 1]` from the scrim's origin edge to the
 * headline bounding box's farthest edge along the gradient axis.
 */
function headlineFarEdgeFraction(
  direction: ScrimSpec['direction'],
  rect: BoxRect
): number {
  let frac = 0;
  switch (direction) {
    case 'left':
      frac = (rect.x + rect.width) / CANVAS_WIDTH;
      break;
    case 'right':
      frac = (CANVAS_WIDTH - rect.x) / CANVAS_WIDTH;
      break;
    case 'top':
      frac = (rect.y + rect.height) / CANVAS_HEIGHT;
      break;
    case 'bottom':
      frac = (CANVAS_HEIGHT - rect.y) / CANVAS_HEIGHT;
      break;
  }
  return Math.max(0, Math.min(1, frac));
}

/**
 * Evaluate the effective scrim alpha at the headline box's farthest edge by
 * piecewise-linearly interpolating `SCRIM_EASING_STOPS` (matching rendered SVG).
 */
export function scrimOpacityAtHeadlineFarEdge(
  scrim: ScrimSpec,
  rect: BoxRect
): number {
  const cov = Math.max(0.2, Math.min(1, scrim.coverage));
  const opacity = Math.max(0, Math.min(1, scrim.opacity));
  const farFrac = headlineFarEdgeFraction(scrim.direction, rect);
  const u = farFrac / cov;
  if (u <= 0) return opacity;
  if (u >= 1) return 0;
  for (let i = 1; i < SCRIM_EASING_STOPS.length; i += 1) {
    const [u0, a0] = SCRIM_EASING_STOPS[i - 1]!;
    const [u1, a1] = SCRIM_EASING_STOPS[i]!;
    if (u <= u1) {
      const t = u1 === u0 ? 0 : (u - u0) / (u1 - u0);
      return opacity * (a0 + (a1 - a0) * t);
    }
  }
  return 0;
}

/**
 * Deterministically select a readable headline text fill achieving >= 4.5:1
 * WCAG contrast against the outer stroke, dark scrim, and optional highlight
 * pill, plus >= 3.0:1 (WCAG large-text AA) against a worst-case white photo
 * blended beneath `scrimOpacity` (which callers should evaluate at the
 * headline box's fading edge via `scrimOpacityAtHeadlineFarEdge`).
 */
export function resolveHighContrastHeadlineFill(
  options: ResolveHeadlineFillOptions
): string {
  const theme: ThumbnailThemeMode = options.theme ?? 'dark';
  if (theme === 'light') {
    const scrim = resolveSafeScrimColor(options.scrimColor, '#FFFFFF', 'light');
    const blendedScrim = blendScrimOverBlack(
      scrim,
      options.scrimOpacity ?? DEFAULT_SCRIM_OPACITY
    );
    const lightCandidates = [
      options.candidatePrimary,
      '#0A0A0A',
      '#111827',
      '#1E293B',
    ];
    let bestLightFallback = '#0A0A0A';
    let bestLightScore = -1;
    let bestLightMatchesScrim = false;
    for (const raw of lightCandidates) {
      const candidate = raw?.trim();
      if (!candidate || !HEX_COLOR_RE.test(candidate)) continue;
      const passesScrim =
        hexContrastRatio(candidate, scrim) >= MIN_HEADLINE_CONTRAST_RATIO;
      const blendedContrast = hexContrastRatio(candidate, blendedScrim);
      if (
        (passesScrim && !bestLightMatchesScrim) ||
        (passesScrim === bestLightMatchesScrim &&
          blendedContrast > bestLightScore)
      ) {
        bestLightMatchesScrim = passesScrim;
        bestLightScore = blendedContrast;
        bestLightFallback = candidate;
      }
      if (!passesScrim) continue;
      if (blendedContrast < MIN_BLENDED_SCRIM_LARGE_TEXT_CONTRAST) {
        continue;
      }
      return candidate;
    }
    logger.warn('Light headline fill fell back to highest-contrast candidate', {
      scrim,
      scrimOpacity: options.scrimOpacity ?? DEFAULT_SCRIM_OPACITY,
      fallback: bestLightFallback,
      blendedContrast: Number(bestLightScore.toFixed(2)),
    });
    return bestLightFallback;
  }

  const stroke = HEX_COLOR_RE.test(options.strokeColor.trim())
    ? options.strokeColor.trim()
    : '#0A0A0A';
  const scrim = resolveSafeScrimColor(options.scrimColor);
  const blendedScrim = blendScrimOverWhite(
    scrim,
    options.scrimOpacity ?? DEFAULT_SCRIM_OPACITY
  );
  const pill =
    options.highlightBg && HEX_COLOR_RE.test(options.highlightBg.trim())
      ? options.highlightBg.trim()
      : undefined;

  const candidates = [
    options.candidatePrimary,
    options.candidateAccent,
    options.presetFill,
    '#FFFFFF',
    '#FACC15',
  ];

  let bestFallback = '#FFFFFF';
  let bestFallbackScore = -1;
  let bestFallbackPassesBase = false;
  for (const raw of candidates) {
    const candidate = raw?.trim();
    if (!candidate || !HEX_COLOR_RE.test(candidate)) continue;
    const passesBase =
      hexContrastRatio(candidate, stroke) >= MIN_HEADLINE_CONTRAST_RATIO &&
      hexContrastRatio(candidate, scrim) >= MIN_HEADLINE_CONTRAST_RATIO &&
      (!pill ||
        hexContrastRatio(candidate, pill) >= MIN_HEADLINE_CONTRAST_RATIO);
    const blendedContrast = hexContrastRatio(candidate, blendedScrim);
    if (
      (passesBase && !bestFallbackPassesBase) ||
      (passesBase === bestFallbackPassesBase &&
        blendedContrast > bestFallbackScore)
    ) {
      bestFallbackPassesBase = passesBase;
      bestFallbackScore = blendedContrast;
      bestFallback = candidate;
    }
    if (!passesBase) continue;
    if (!pill && blendedContrast < MIN_BLENDED_SCRIM_LARGE_TEXT_CONTRAST) {
      continue;
    }
    return candidate;
  }

  logger.warn('Headline fill fell back to highest-contrast candidate', {
    scrim,
    scrimOpacity: options.scrimOpacity ?? DEFAULT_SCRIM_OPACITY,
    fallback: bestFallback,
    blendedContrast: Number(bestFallbackScore.toFixed(2)),
  });
  return bestFallback;
}

function resolveLightModeAccentFill(
  candidate: string | undefined,
  scrimColor: string
): string {
  const safeScrim = resolveSafeScrimColor(scrimColor, '#FFFFFF', 'light');
  const pool = [
    candidate,
    '#059669',
    '#DC2626',
    '#2563EB',
    '#D97706',
    '#7C3AED',
  ];
  for (const raw of pool) {
    const c = raw?.trim();
    if (!c || !HEX_COLOR_RE.test(c)) continue;
    if (hexContrastRatio(c, safeScrim) >= 3.2) return c;
  }
  return '#DC2626';
}

export function scrimSpecForLane(bet: PlannedBet): ScrimSpec {
  const theme: ThumbnailThemeMode = bet.typographyDna?.theme ?? 'dark';
  const color =
    theme === 'light'
      ? resolveSafeScrimColor(bet.palette.scrimColor, '#FFFFFF', 'light')
      : resolveSafeScrimColor(bet.palette.scrimColor, '#05070B');
  const baseOpacity = theme === 'light' ? 0.92 : 0.85;
  switch (bet.textLane) {
    case 'left-third':
      return {
        direction: 'left',
        color,
        opacity: baseOpacity,
        coverage: 0.78,
        targetContrast: 7.0,
      };
    case 'right-third':
      return {
        direction: 'right',
        color,
        opacity: baseOpacity,
        coverage: 0.78,
        targetContrast: 7.0,
      };
    case 'top-band':
      return {
        direction: 'top',
        color,
        opacity: baseOpacity,
        coverage: 0.68,
        targetContrast: 7.0,
      };
    case 'bottom-band':
      return {
        direction: 'bottom',
        color,
        opacity: baseOpacity,
        coverage: 0.7,
        targetContrast: 7.0,
      };
  }
}

export function textBoxForLane(lane: TextLane): {
  rect: BoxRect;
  align: 'left' | 'center' | 'right';
} {
  switch (lane) {
    case 'left-third':
      return {
        rect: { x: 56, y: 120, width: 470, height: 480 },
        align: 'left',
      };
    case 'right-third':
      return {
        rect: { x: 754, y: 100, width: 470, height: 460 },
        align: 'right',
      };
    case 'top-band':
      return {
        rect: { x: 80, y: 42, width: 1120, height: 210 },
        align: 'center',
      };
    case 'bottom-band':
      // Strictly stop right edge before SAFE_ZONE_DURATION_X so 12:34 pill never collides
      return {
        rect: { x: 64, y: 455, width: 960, height: 205 },
        align: 'left',
      };
  }
}

export function rectsOverlap(a: BoxRect, b: BoxRect, gap = 0): boolean {
  return (
    a.x - gap < b.x + b.width &&
    a.x + a.width + gap > b.x &&
    a.y - gap < b.y + b.height &&
    a.y + a.height + gap > b.y
  );
}

export function intersectionArea(a: BoxRect, b: BoxRect): number {
  const x1 = Math.max(a.x, b.x);
  const y1 = Math.max(a.y, b.y);
  const x2 = Math.min(a.x + a.width, b.x + b.width);
  const y2 = Math.min(a.y + a.height, b.y + b.height);
  if (x2 <= x1 || y2 <= y1) return 0;
  return (x2 - x1) * (y2 - y1);
}

export function overlapsDurationSafeZone(rect: BoxRect): boolean {
  return (
    rect.x + rect.width > SAFE_ZONE_DURATION_X &&
    rect.y + rect.height > SAFE_ZONE_DURATION_Y
  );
}

export function clampRectToCanvas(
  rect: BoxRect,
  margin = CANVAS_MARGIN
): BoxRect {
  const w = Math.max(
    1,
    Math.min(CANVAS_WIDTH - margin * 2, Math.round(rect.width))
  );
  const h = Math.max(
    1,
    Math.min(CANVAS_HEIGHT - margin * 2, Math.round(rect.height))
  );
  const x = Math.max(
    margin,
    Math.min(CANVAS_WIDTH - margin - w, Math.round(rect.x))
  );
  const y = Math.max(
    margin,
    Math.min(CANVAS_HEIGHT - margin - h, Math.round(rect.y))
  );
  return { x, y, width: w, height: h };
}

export function clampRectOutOfDurationCorner(rect: BoxRect): BoxRect {
  const clamped = clampRectToCanvas(rect, 0);
  if (overlapsDurationSafeZone(clamped)) {
    const newY = Math.max(
      CANVAS_MARGIN,
      SAFE_ZONE_DURATION_Y - clamped.height - 16
    );
    const upCandidate = { ...clamped, y: newY };
    if (!overlapsDurationSafeZone(upCandidate)) {
      return upCandidate;
    }
    const newX = Math.max(
      CANVAS_MARGIN,
      SAFE_ZONE_DURATION_X - clamped.width - 16
    );
    const leftCandidate = { ...clamped, x: newX };
    if (!overlapsDurationSafeZone(leftCandidate)) {
      return leftCandidate;
    }
    const safeZone: BoxRect = {
      x: SAFE_ZONE_DURATION_X,
      y: SAFE_ZONE_DURATION_Y,
      width: CANVAS_WIDTH - SAFE_ZONE_DURATION_X,
      height: CANVAS_HEIGHT - SAFE_ZONE_DURATION_Y,
    };
    return intersectionArea(upCandidate, safeZone) <=
      intersectionArea(leftCandidate, safeZone)
      ? upCandidate
      : leftCandidate;
  }
  return clamped;
}

export function computeDefaultSocialCardRect(
  doc: CanvasDocument,
  width = 520,
  height = 230,
  faceBoxes?: BoxRect[]
): BoxRect {
  const w = Math.max(240, Math.min(CANVAS_WIDTH - 32, Math.round(width)));
  const h = Math.max(140, Math.min(CANVAS_HEIGHT - 32, Math.round(height)));

  interface Obstacle {
    rect: BoxRect;
    weight: number;
  }

  const layers = Array.isArray(doc.layers) ? doc.layers : [];
  let headlineRect: BoxRect | null = null;
  const obstacles: Obstacle[] = [];

  for (const fb of faceBoxes ?? []) {
    if (
      Number.isFinite(fb.x) &&
      Number.isFinite(fb.y) &&
      Number.isFinite(fb.width) &&
      Number.isFinite(fb.height) &&
      fb.width > 0 &&
      fb.height > 0
    ) {
      obstacles.push({ rect: padFaceBox(fb), weight: 3.0 });
    }
  }

  for (const raw of layers) {
    const layer = raw as {
      id?: string;
      type?: string;
      visible?: boolean;
      transform?: Partial<BoxRect>;
    };
    if (layer.visible === false || !layer.transform) continue;
    const x = Number(layer.transform.x);
    const y = Number(layer.transform.y);
    const lw = Number(layer.transform.width);
    const lh = Number(layer.transform.height);
    if (
      !Number.isFinite(x) ||
      !Number.isFinite(y) ||
      !Number.isFinite(lw) ||
      !Number.isFinite(lh) ||
      lw <= 0 ||
      lh <= 0
    ) {
      continue;
    }
    const rect: BoxRect = { x, y, width: lw, height: lh };
    if (layer.id === 'headline-text') {
      headlineRect = rect;
      obstacles.push({ rect, weight: 2.0 });
    } else if (layer.id === 'sub-badge') {
      obstacles.push({ rect, weight: 1.5 });
    } else if (
      layer.id === 'callout-shape' ||
      layer.id === 'screenshot-card' ||
      layer.id === 'brand-logo'
    ) {
      obstacles.push({ rect, weight: 1.5 });
    } else if (
      !headlineRect &&
      layer.type === 'text' &&
      layer.id !== 'sub-badge'
    ) {
      headlineRect = rect;
      obstacles.push({ rect, weight: 2.0 });
    }
  }

  let candidates: Array<{ x: number; y: number }>;
  if (headlineRect) {
    const hlCenterX = headlineRect.x + headlineRect.width / 2;
    const hlCenterY = headlineRect.y + headlineRect.height / 2;
    if (headlineRect.width > CANVAS_WIDTH * 0.55) {
      if (hlCenterY < CANVAS_HEIGHT / 2) {
        // top-band headline
        candidates = [
          { x: 48, y: CANVAS_HEIGHT - h - 64 },
          { x: Math.round((CANVAS_WIDTH - w) / 2), y: CANVAS_HEIGHT - h - 64 },
          { x: CANVAS_WIDTH - w - 48, y: Math.round((CANVAS_HEIGHT - h) / 2) },
        ];
      } else {
        // bottom-band headline
        candidates = [
          { x: 48, y: 56 },
          { x: Math.round((CANVAS_WIDTH - w) / 2), y: 56 },
          { x: CANVAS_WIDTH - w - 48, y: 56 },
        ];
      }
    } else if (hlCenterX < CANVAS_WIDTH / 2) {
      // left-third headline
      candidates = [
        { x: CANVAS_WIDTH - w - 48, y: 64 },
        { x: CANVAS_WIDTH - w - 48, y: Math.round((CANVAS_HEIGHT - h) / 2) },
        { x: Math.round((CANVAS_WIDTH - w) / 2), y: 56 },
        { x: Math.round((CANVAS_WIDTH - w) / 2), y: CANVAS_HEIGHT - h - 64 },
        { x: 48, y: CANVAS_HEIGHT - h - 56 },
        { x: 48, y: 64 },
      ];
    } else {
      // right-third headline
      candidates = [
        { x: 48, y: CANVAS_HEIGHT - h - 64 },
        { x: 48, y: 64 },
        { x: 48, y: Math.round((CANVAS_HEIGHT - h) / 2) },
        { x: Math.round((CANVAS_WIDTH - w) / 2), y: CANVAS_HEIGHT - h - 64 },
        { x: Math.round((CANVAS_WIDTH - w) / 2), y: 56 },
      ];
    }
  } else {
    candidates = [
      {
        x: Math.round((CANVAS_WIDTH - w) / 2),
        y: Math.round((CANVAS_HEIGHT - h) / 2),
      },
    ];
  }

  let bestRect: BoxRect | null = null;
  let bestScore = Infinity;

  candidates.forEach((cand, idx) => {
    const clampedX = Math.max(16, Math.min(CANVAS_WIDTH - w - 16, cand.x));
    const clampedY = Math.max(16, Math.min(CANVAS_HEIGHT - h - 16, cand.y));
    const safe = clampRectOutOfDurationCorner({
      x: clampedX,
      y: clampedY,
      width: w,
      height: h,
    });
    let score = idx * 0.01;
    for (const obs of obstacles) {
      score += intersectionArea(safe, obs.rect) * obs.weight;
    }
    if (score < bestScore) {
      bestScore = score;
      bestRect = safe;
    }
  });

  return (
    bestRect ??
    clampRectOutOfDurationCorner({
      x: Math.round((CANVAS_WIDTH - w) / 2),
      y: Math.round((CANVAS_HEIGHT - h) / 2),
      width: w,
      height: h,
    })
  );
}

export function padFaceBox(face: BoxRect): BoxRect {
  const topPad = Math.round(face.height * 0.22);
  const sidePad = Math.round(face.width * 0.1);
  const bottomPad = Math.round(face.height * 0.1);
  const x = Math.max(0, Math.round(face.x - sidePad));
  const y = Math.max(0, Math.round(face.y - topPad));
  const right = Math.min(
    CANVAS_WIDTH,
    Math.round(face.x + face.width + sidePad)
  );
  const bottom = Math.min(
    CANVAS_HEIGHT,
    Math.round(face.y + face.height + bottomPad)
  );
  return {
    x,
    y,
    width: Math.max(1, right - x),
    height: Math.max(1, bottom - y),
  };
}

export function sanitizeFaceBoxList(raw: unknown): BoxRect[] {
  if (!Array.isArray(raw)) return [];
  const valid: BoxRect[] = [];
  for (const item of raw) {
    if (!item || typeof item !== 'object') continue;
    const box = item as Partial<BoxRect>;
    if (
      typeof box.x !== 'number' ||
      typeof box.y !== 'number' ||
      typeof box.width !== 'number' ||
      typeof box.height !== 'number' ||
      !Number.isFinite(box.x) ||
      !Number.isFinite(box.y) ||
      !Number.isFinite(box.width) ||
      !Number.isFinite(box.height) ||
      box.width <= 0 ||
      box.height <= 0
    ) {
      continue;
    }
    const x = Math.max(0, Math.min(CANVAS_WIDTH - 1, box.x));
    const y = Math.max(0, Math.min(CANVAS_HEIGHT - 1, box.y));
    const w = Math.min(CANVAS_WIDTH - x, box.width);
    const h = Math.min(CANVAS_HEIGHT - y, box.height);
    if (w > 1 && h > 1) {
      valid.push({
        x: Math.round(x),
        y: Math.round(y),
        width: Math.round(w),
        height: Math.round(h),
      });
    }
  }
  return valid.slice(0, 4);
}

function sanitizeFaceBoxes(raw: BoxRect[] | undefined): BoxRect[] {
  return sanitizeFaceBoxList(raw);
}

function totalIntersection(rect: BoxRect, targets: BoxRect[]): number {
  let sum = 0;
  for (const t of targets) {
    sum += intersectionArea(rect, t);
  }
  return sum;
}

function facePenalty(
  rect: BoxRect,
  coreFaces: BoxRect[],
  paddedFaces: BoxRect[]
): number {
  return (
    totalIntersection(rect, coreFaces) * 100 +
    totalIntersection(rect, paddedFaces)
  );
}

function compactTextBoxForLane(
  lane: TextLane,
  hasScreenshot: boolean
): { rect: BoxRect; align: 'left' | 'center' | 'right' } {
  if (hasScreenshot && lane === 'left-third') {
    return {
      rect: { x: 56, y: 48, width: 470, height: 268 },
      align: 'left',
    };
  }
  if (hasScreenshot && lane === 'right-third') {
    return {
      rect: { x: 754, y: 48, width: 470, height: 256 },
      align: 'right',
    };
  }
  return textBoxForLane(lane);
}

function fitRectInsideContainer(
  container: BoxRect,
  aspectRatio: number,
  scale = 1,
  minW?: number,
  minH = 72
): BoxRect | null {
  const effectiveMinW = minW ?? (aspectRatio < 0.7 ? 84 : 140);
  const availW = Math.floor(container.width * scale);
  const availH = Math.floor(container.height * scale);
  if (availW < effectiveMinW || availH < minH) return null;
  let w = availW;
  let h = Math.round(w / aspectRatio);
  if (h > availH) {
    h = availH;
    w = Math.round(h * aspectRatio);
  }
  if (w < effectiveMinW) {
    w = effectiveMinW;
    h = Math.round(w / aspectRatio);
  }
  if (h < minH) {
    h = minH;
    w = Math.round(h * aspectRatio);
  }
  if (w > container.width || h > container.height) {
    return null;
  }
  return clampRectOutOfDurationCorner(
    clampRectToCanvas({ x: container.x, y: container.y, width: w, height: h })
  );
}

function buildScreenshotContainers(
  effectiveLane: TextLane,
  headlineRect: BoxRect | undefined,
  assetSlot: AssetSlot | undefined
): BoxRect[] {
  const containers: BoxRect[] = [];

  // 1. Stacked directly below headline in side lanes
  if (
    headlineRect &&
    (effectiveLane === 'left-third' || effectiveLane === 'right-third')
  ) {
    const bottomLimit =
      effectiveLane === 'right-third'
        ? SAFE_ZONE_DURATION_Y - 16
        : CANVAS_HEIGHT - CANVAS_MARGIN;
    const stackY = headlineRect.y + headlineRect.height + STACKED_COLUMN_GAP;
    const stackH = bottomLimit - stackY;
    if (stackH >= 96) {
      containers.push({
        x: headlineRect.x,
        y: stackY,
        width: headlineRect.width,
        height: stackH,
      });
    }
  }

  // 2. Normalized assetSlot if provided
  if (assetSlot) {
    containers.push({
      x: Math.round(assetSlot.x * CANVAS_WIDTH),
      y: Math.round(assetSlot.y * CANVAS_HEIGHT),
      width: Math.max(
        160,
        Math.min(540, Math.round(assetSlot.width * CANVAS_WIDTH))
      ),
      height: Math.max(
        100,
        Math.min(400, Math.round(assetSlot.height * CANVAS_HEIGHT))
      ),
    });
  }

  // 3. Opposite-column and corner free zones
  if (headlineRect && headlineRect.y > 220) {
    containers.push({
      x: headlineRect.x,
      y: CANVAS_MARGIN,
      width: Math.min(520, headlineRect.width),
      height: headlineRect.y - CANVAS_MARGIN - STACKED_COLUMN_GAP,
    });
  }
  containers.push(
    { x: 48, y: 360, width: 460, height: 320 }, // bottom-left
    { x: 760, y: 44, width: 470, height: 310 }, // top-right
    { x: 48, y: 44, width: 460, height: 310 }, // top-left
    { x: 754, y: 270, width: 470, height: 334 }, // right-upper above duration
    { x: 56, y: 280, width: 470, height: 340 }, // left-mid
    { x: 390, y: 46, width: 460, height: 220 }, // top-center
    { x: 390, y: 430, width: 460, height: 240 } // bottom-center
  );

  return containers;
}

function buildLogoCandidates(
  effectiveLane: TextLane,
  width: number,
  height: number
): BoxRect[] {
  const topRight = { x: CANVAS_WIDTH - width - 44, y: 36, width, height };
  const bottomLeft = { x: 44, y: CANVAS_HEIGHT - height - 36, width, height };
  const topLeft = { x: 44, y: 36, width, height };
  const aboveDurationRight = {
    x: CANVAS_WIDTH - width - 44,
    y: SAFE_ZONE_DURATION_Y - height - 20,
    width,
    height,
  };
  const midTopRight = {
    x: CANVAS_WIDTH - width - 44,
    y: 268,
    width,
    height,
  };
  const bottomCenterLeft = {
    x: 220,
    y: CANVAS_HEIGHT - height - 36,
    width,
    height,
  };
  const topCenterRight = {
    x: CANVAS_WIDTH - width - 220,
    y: 36,
    width,
    height,
  };
  const topCenterLeft = { x: 220, y: 36, width, height };

  const ordered =
    effectiveLane === 'left-third' || effectiveLane === 'bottom-band'
      ? [
          topRight,
          aboveDurationRight,
          midTopRight,
          bottomLeft,
          topLeft,
          topCenterRight,
          bottomCenterLeft,
          topCenterLeft,
        ]
      : [
          bottomLeft,
          topLeft,
          bottomCenterLeft,
          topCenterLeft,
          topRight,
          aboveDurationRight,
          midTopRight,
          topCenterRight,
        ];
  return ordered.map(r =>
    clampRectOutOfDurationCorner(clampRectToCanvas(r, 16))
  );
}

function buildFaceFreeStrips(faces: BoxRect[]): Array<{
  lane: TextLane;
  align: 'left' | 'center' | 'right';
  rect: BoxRect;
}> {
  if (faces.length === 0) return [];
  const minX = Math.min(...faces.map(f => f.x));
  const minY = Math.min(...faces.map(f => f.y));
  const maxRight = Math.max(...faces.map(f => f.x + f.width));
  const maxBottom = Math.max(...faces.map(f => f.y + f.height));
  const gap = 12;
  const strips: Array<{
    lane: TextLane;
    align: 'left' | 'center' | 'right';
    rect: BoxRect;
  }> = [];

  const topH = minY - CANVAS_MARGIN - gap;
  if (topH >= 96) {
    strips.push({
      lane: 'top-band',
      align: 'center',
      rect: { x: 48, y: CANVAS_MARGIN, width: CANVAS_WIDTH - 96, height: topH },
    });
  }
  const bottomY = maxBottom + gap;
  const bottomH = CANVAS_HEIGHT - CANVAS_MARGIN - bottomY;
  if (bottomH >= 96) {
    strips.push({
      lane: 'bottom-band',
      align: 'left',
      rect: {
        x: 48,
        y: bottomY,
        width: SAFE_ZONE_DURATION_X - 64,
        height: bottomH,
      },
    });
  }
  const leftW = minX - CANVAS_MARGIN - gap;
  if (leftW >= 220) {
    strips.push({
      lane: 'left-third',
      align: 'left',
      rect: {
        x: CANVAS_MARGIN,
        y: 40,
        width: leftW,
        height: CANVAS_HEIGHT - 80,
      },
    });
  }
  const rightX = maxRight + gap;
  const rightW = CANVAS_WIDTH - CANVAS_MARGIN - rightX;
  if (rightW >= 220) {
    strips.push({
      lane: 'right-third',
      align: 'right',
      rect: {
        x: rightX,
        y: 40,
        width: rightW,
        height: SAFE_ZONE_DURATION_Y - 56,
      },
    });
  }
  return strips;
}

function buildLogoStripCandidates(
  strips: Array<{ rect: BoxRect }>,
  width: number,
  height: number
): BoxRect[] {
  const out: BoxRect[] = [];
  for (const s of strips) {
    const r = s.rect;
    if (r.width < width || r.height < height) continue;
    out.push(
      { x: r.x, y: r.y, width, height },
      { x: r.x, y: r.y + r.height - height, width, height },
      { x: r.x + r.width - width, y: r.y, width, height }
    );
  }
  return out.map(r => clampRectOutOfDurationCorner(clampRectToCanvas(r, 16)));
}

/**
 * Pure deterministic 2D layout & sibling collision solver.
 * Priority: paddedFaceBoxes > headline-text > screenshot-card > brand-logo.
 * Guarantees zero pairwise overlap (>= 16px gap) and zero bottom-right
 * duration safe-zone overlap.
 */
export function resolveOverlayLayout(
  params: ResolveOverlayLayoutParams
): ResolvedOverlayLayout {
  const coreFaces = sanitizeFaceBoxes(params.faceBoxes);
  const paddedFaces = coreFaces.map(padFaceBox);

  let effectiveLane: TextLane = params.lane;
  let headlineRect: BoxRect | undefined;
  let headlineAlign: 'left' | 'center' | 'right' | undefined;

  if (params.pinnedHeadlineRect) {
    headlineRect = clampRectOutOfDurationCorner(
      clampRectToCanvas(params.pinnedHeadlineRect)
    );
    headlineAlign =
      params.pinnedHeadlineAlign ?? textBoxForLane(effectiveLane).align;
  } else if (params.hasHeadline) {
    const initial = compactTextBoxForLane(effectiveLane, params.hasScreenshot);
    headlineRect = clampRectOutOfDurationCorner(initial.rect);
    headlineAlign = initial.align;

    if (paddedFaces.length > 0) {
      const initialPenalty = facePenalty(headlineRect, coreFaces, paddedFaces);
      if (initialPenalty > 0) {
        if (effectiveLane === 'top-band') {
          const tightTop: BoxRect = { x: 80, y: 24, width: 1120, height: 156 };
          if (facePenalty(tightTop, coreFaces, paddedFaces) === 0) {
            headlineRect = tightTop;
          } else {
            const minFaceX = Math.min(...paddedFaces.map(f => f.x));
            const maxFaceRight = Math.max(
              ...paddedFaces.map(f => f.x + f.width)
            );
            const leftClear = minFaceX;
            const rightClear = CANVAS_WIDTH - maxFaceRight;
            const preferredSide: TextLane =
              rightClear >= leftClear ? 'right-third' : 'left-third';
            const sideCandidate = compactTextBoxForLane(
              preferredSide,
              params.hasScreenshot
            );
            const sideRect = clampRectOutOfDurationCorner(sideCandidate.rect);
            if (
              facePenalty(sideRect, coreFaces, paddedFaces) < initialPenalty
            ) {
              effectiveLane = preferredSide;
              headlineRect = sideRect;
              headlineAlign = sideCandidate.align;
            }
          }
        }

        // Evaluate all 4 lanes if current choice still touches any padded face
        if (facePenalty(headlineRect, coreFaces, paddedFaces) > 0) {
          const candidateLanes: TextLane[] = [
            effectiveLane,
            'left-third',
            'right-third',
            'bottom-band',
            'top-band',
          ];
          let bestLane = effectiveLane;
          let bestRect = headlineRect;
          let bestAlign = headlineAlign;
          let bestScore = facePenalty(headlineRect, coreFaces, paddedFaces);

          for (const candidateLane of candidateLanes) {
            const box = compactTextBoxForLane(
              candidateLane,
              params.hasScreenshot
            );
            const rect = clampRectOutOfDurationCorner(box.rect);
            if (overlapsDurationSafeZone(rect)) continue;
            const score = facePenalty(rect, coreFaces, paddedFaces);
            if (score < bestScore) {
              bestScore = score;
              bestLane = candidateLane;
              bestRect = rect;
              bestAlign = box.align;
            }
          }
          effectiveLane = bestLane;
          headlineRect = bestRect;
          headlineAlign = bestAlign;
        }

        // Dynamic face-derived free-strip fallback for close-up / multi-face plates
        if (facePenalty(headlineRect, coreFaces, paddedFaces) > 0) {
          const stripGroups = [
            buildFaceFreeStrips(paddedFaces),
            buildFaceFreeStrips(coreFaces),
          ];
          let foundCleanStrip = false;
          for (const strips of stripGroups) {
            let bestStrip: {
              lane: TextLane;
              align: 'left' | 'center' | 'right';
              rect: BoxRect;
              score: number;
              area: number;
            } | null = null;
            for (const s of strips) {
              const rect = clampRectOutOfDurationCorner(s.rect);
              if (overlapsDurationSafeZone(rect)) continue;
              const score = facePenalty(rect, coreFaces, paddedFaces);
              const coreOv = totalIntersection(rect, coreFaces);
              if (coreOv > 0) continue;
              const area = rect.width * rect.height;
              if (
                !bestStrip ||
                score < bestStrip.score ||
                (score === bestStrip.score && area > bestStrip.area)
              ) {
                bestStrip = {
                  lane: s.lane,
                  align: s.align,
                  rect,
                  score,
                  area,
                };
              }
            }
            if (bestStrip) {
              effectiveLane = bestStrip.lane;
              headlineRect = bestStrip.rect;
              headlineAlign = bestStrip.align;
              foundCleanStrip = true;
              break;
            }
          }
          if (!foundCleanStrip && paddedFaces.length > 0) {
            // Keep whichever lane had the smallest core-face overlap
            // (handled above via bestLane/bestRect).
          }
        }
      }
    }
  }

  // Place screenshot-card strictly clear of headlineRect and duration safe zone
  let screenshotRect: BoxRect | undefined;
  if (params.hasScreenshot) {
    const safeAspect = Math.max(
      0.4,
      Math.min(3.5, params.screenshotAspectRatio ?? 16 / 10)
    );
    const paddedStrips =
      paddedFaces.length > 0 ? buildFaceFreeStrips(paddedFaces) : [];
    const coreStrips =
      coreFaces.length > 0 ? buildFaceFreeStrips(coreFaces) : [];
    const containers = [
      ...buildScreenshotContainers(
        effectiveLane,
        headlineRect,
        params.assetSlot
      ),
      ...paddedStrips.map(s => s.rect),
      ...coreStrips.map(s => s.rect),
    ];
    const scales =
      paddedFaces.length > 0
        ? [1.0, 0.85, 0.72, 0.6, 0.5, 0.4]
        : [1.0, 0.85, 0.72, 0.6, 0.5];
    const minW = paddedFaces.length > 0 ? 112 : undefined;
    const minH = paddedFaces.length > 0 ? 64 : 72;

    let bestCandidate: {
      rect: BoxRect;
      penalty: number;
      containerIdx: number;
      area: number;
    } | null = null;

    for (let ci = 0; ci < containers.length; ci += 1) {
      const container = containers[ci]!;
      for (const scale of scales) {
        const fitted = fitRectInsideContainer(
          container,
          safeAspect,
          scale,
          minW,
          minH
        );
        if (!fitted) continue;
        if (overlapsDurationSafeZone(fitted)) continue;
        if (
          headlineRect &&
          rectsOverlap(fitted, headlineRect, MIN_SIBLING_GAP)
        ) {
          continue;
        }
        const penalty =
          paddedFaces.length > 0
            ? facePenalty(fitted, coreFaces, paddedFaces)
            : 0;
        const area = fitted.width * fitted.height;
        const isBetter =
          !bestCandidate ||
          penalty < bestCandidate.penalty ||
          (penalty === bestCandidate.penalty &&
            ci < bestCandidate.containerIdx) ||
          (penalty === bestCandidate.penalty &&
            ci === bestCandidate.containerIdx &&
            area > bestCandidate.area);
        if (isBetter) {
          bestCandidate = { rect: fitted, penalty, containerIdx: ci, area };
          if (penalty === 0 && ci === 0 && scale === 1.0) {
            break;
          }
        }
      }
      if (bestCandidate?.penalty === 0 && ci === 0) {
        break;
      }
    }

    if (bestCandidate) {
      screenshotRect = bestCandidate.rect;
    } else if (headlineRect) {
      // Pathological safety net: shrink headline upward or carve non-overlapping strip
      const belowSpace =
        SAFE_ZONE_DURATION_Y -
        16 -
        (headlineRect.y + headlineRect.height + STACKED_COLUMN_GAP);
      if (belowSpace >= 72) {
        const h = Math.min(200, belowSpace);
        const w = Math.max(120, Math.min(460, Math.round(h * safeAspect)));
        screenshotRect = clampRectOutOfDurationCorner(
          clampRectToCanvas({
            x: headlineRect.x,
            y: headlineRect.y + headlineRect.height + STACKED_COLUMN_GAP,
            width: w,
            height: h,
          })
        );
      } else {
        const rightGap =
          CANVAS_WIDTH -
          CANVAS_MARGIN -
          (headlineRect.x + headlineRect.width + MIN_SIBLING_GAP);
        const leftGap = headlineRect.x - MIN_SIBLING_GAP - CANVAS_MARGIN;
        if (rightGap >= leftGap && rightGap >= 120) {
          const w = Math.min(360, rightGap);
          const h = Math.max(72, Math.min(220, Math.round(w / safeAspect)));
          screenshotRect = clampRectOutOfDurationCorner({
            x: headlineRect.x + headlineRect.width + MIN_SIBLING_GAP,
            y: CANVAS_MARGIN,
            width: w,
            height: h,
          });
        } else {
          const w = Math.max(120, Math.min(360, Math.max(120, leftGap)));
          const h = Math.max(72, Math.min(220, Math.round(w / safeAspect)));
          screenshotRect = clampRectOutOfDurationCorner({
            x: CANVAS_MARGIN,
            y: CANVAS_MARGIN,
            width: w,
            height: h,
          });
        }
      }
    } else {
      screenshotRect = clampRectOutOfDurationCorner({
        x: 48,
        y: 360,
        width: 420,
        height: Math.max(72, Math.round(420 / safeAspect)),
      });
    }
  }

  // Place brand-logo strictly clear of headlineRect, screenshotRect, and duration safe zone
  let logoRect: BoxRect | undefined;
  if (params.hasLogo) {
    const safeAspect = Math.max(0.4, Math.min(4, params.logoAspectRatio ?? 1));
    const logoFreeStrips =
      paddedFaces.length > 0
        ? [
            ...buildFaceFreeStrips(paddedFaces),
            ...buildFaceFreeStrips(coreFaces),
          ]
        : [];
    let bestLogo: { rect: BoxRect; penalty: number; idx: number } | null = null;

    for (const scale of [1.0, 0.8, 0.65]) {
      const maxDim = Math.round(128 * scale);
      const width = safeAspect >= 1 ? maxDim : Math.round(maxDim * safeAspect);
      const height = safeAspect >= 1 ? Math.round(maxDim / safeAspect) : maxDim;
      const candidates = [
        ...buildLogoCandidates(effectiveLane, width, height),
        ...buildLogoStripCandidates(logoFreeStrips, width, height),
      ];

      for (let i = 0; i < candidates.length; i += 1) {
        const cand = candidates[i]!;
        if (overlapsDurationSafeZone(cand)) continue;
        if (headlineRect && rectsOverlap(cand, headlineRect, MIN_SIBLING_GAP)) {
          continue;
        }
        if (
          screenshotRect &&
          rectsOverlap(cand, screenshotRect, MIN_SIBLING_GAP)
        ) {
          continue;
        }
        const penalty =
          paddedFaces.length > 0
            ? facePenalty(cand, coreFaces, paddedFaces)
            : 0;
        if (
          !bestLogo ||
          penalty < bestLogo.penalty ||
          (penalty === bestLogo.penalty && i < bestLogo.idx)
        ) {
          bestLogo = { rect: cand, penalty, idx: i };
          if (penalty === 0 && i === 0) break;
        }
      }
      if (bestLogo?.penalty === 0) break;
    }

    logoRect = bestLogo
      ? bestLogo.rect
      : (() => {
          const fallbacks = buildLogoCandidates(
            effectiveLane,
            safeAspect >= 1 ? 80 : Math.round(80 * safeAspect),
            safeAspect >= 1 ? Math.round(80 / safeAspect) : 80
          );
          let bestFb = fallbacks[0]!;
          let bestOverlap = Infinity;
          for (const fb of fallbacks) {
            const ov =
              (headlineRect ? intersectionArea(fb, headlineRect) : 0) +
              (screenshotRect ? intersectionArea(fb, screenshotRect) : 0) +
              (paddedFaces.length > 0
                ? facePenalty(fb, coreFaces, paddedFaces)
                : 0);
            if (ov < bestOverlap) {
              bestOverlap = ov;
              bestFb = fb;
            }
          }
          return clampRectOutOfDurationCorner(bestFb);
        })();
  }

  return {
    effectiveLane,
    ...(headlineRect ? { headlineRect, headlineAlign } : {}),
    ...(screenshotRect ? { screenshotRect } : {}),
    ...(logoRect ? { logoRect } : {}),
  };
}

export function computeScreenshotBox(
  bet: PlannedBet,
  aspectRatio = 16 / 10
): BoxRect {
  const layout = resolveOverlayLayout({
    lane: bet.textLane,
    hasHeadline: true,
    hasScreenshot: true,
    screenshotAspectRatio: aspectRatio,
    hasLogo: false,
    assetSlot: bet.assetSlot,
  });
  return layout.screenshotRect!;
}

export function computeLogoBox(bet: PlannedBet, aspectRatio = 1): BoxRect {
  const layout = resolveOverlayLayout({
    lane: bet.textLane,
    hasHeadline: true,
    hasScreenshot: false,
    hasLogo: true,
    logoAspectRatio: aspectRatio,
  });
  return layout.logoRect!;
}

function readLayerRect(
  layer: Record<string, unknown> | undefined
): BoxRect | undefined {
  const t = layer?.transform as Partial<BoxRect> | undefined;
  if (
    !t ||
    typeof t.x !== 'number' ||
    typeof t.y !== 'number' ||
    typeof t.width !== 'number' ||
    typeof t.height !== 'number' ||
    !Number.isFinite(t.x) ||
    !Number.isFinite(t.y) ||
    !Number.isFinite(t.width) ||
    !Number.isFinite(t.height) ||
    t.width <= 0 ||
    t.height <= 0
  ) {
    return undefined;
  }
  return { x: t.x, y: t.y, width: t.width, height: t.height };
}

function applyRectToLayer(layer: Record<string, unknown>, rect: BoxRect): void {
  const prevTransform =
    layer.transform && typeof layer.transform === 'object'
      ? (layer.transform as Record<string, unknown>)
      : {};
  layer.transform = {
    ...prevTransform,
    x: Math.round(rect.x),
    y: Math.round(rect.y),
    width: Math.round(rect.width),
    height: Math.round(rect.height),
  };
}

export interface ReflowOverlaySiblingsOptions {
  pinnedLayerId:
    | 'headline-text'
    | 'screenshot-card'
    | 'brand-logo'
    | 'bg-plate';
  lane: TextLane;
  faceBoxes?: BoxRect[] | undefined;
  assetSlot?: AssetSlot | undefined;
  screenshotAspectRatio?: number | undefined;
  logoAspectRatio?: number | undefined;
  allowFaceReflow?: boolean | undefined;
}

/**
 * Deterministically reflow sibling foreground layers (`headline-text`,
 * `screenshot-card`, `brand-logo`) during surgical edits so edited layers
 * never overwrite siblings, faces, or the bottom-right YouTube duration pill.
 */
export function reflowOverlaySiblings(
  doc: CanvasDocument,
  opts: ReflowOverlaySiblingsOptions
): { effectiveLane: TextLane } {
  const headlineLayer = doc.layers.find(
    l => (l as { id?: string }).id === 'headline-text'
  ) as Record<string, unknown> | undefined;
  const shotLayer = doc.layers.find(
    l => (l as { id?: string }).id === 'screenshot-card'
  ) as Record<string, unknown> | undefined;
  const logoLayer = doc.layers.find(
    l => (l as { id?: string }).id === 'brand-logo'
  ) as Record<string, unknown> | undefined;
  const scrimLayer = doc.layers.find(
    l => (l as { id?: string }).id === 'adaptive-scrim'
  ) as { scrimConfig?: ScrimSpec } | undefined;

  const existingShotRect = readLayerRect(shotLayer);
  const existingLogoRect = readLayerRect(logoLayer);
  const existingHeadlineRect = readLayerRect(headlineLayer);

  const shotAspect =
    opts.screenshotAspectRatio ??
    (existingShotRect && existingShotRect.height > 0
      ? existingShotRect.width / existingShotRect.height
      : 16 / 10);
  const logoAspect =
    opts.logoAspectRatio ??
    (existingLogoRect && existingLogoRect.height > 0
      ? existingLogoRect.width / existingLogoRect.height
      : 1);

  const coreFaces = sanitizeFaceBoxList(opts.faceBoxes);
  const paddedFaces = coreFaces.map(padFaceBox);
  const hasConflict = (rect: BoxRect, obstacles: BoxRect[]): boolean =>
    overlapsDurationSafeZone(rect) ||
    obstacles.some(o => rectsOverlap(rect, o, MIN_SIBLING_GAP)) ||
    paddedFaces.some(f => rectsOverlap(rect, f));

  let effectiveLane: TextLane = paramsOrFallbackLane(opts.lane);
  const obstacles: BoxRect[] = [];
  let settledHeadlineRect: BoxRect | undefined;
  let settledHeadlineAlign: 'left' | 'center' | 'right' | undefined;
  let headlineMoved = false;

  // 1. Headline (stay put on unrelated edits or non-colliding bg-plate refreshes)
  if (headlineLayer) {
    if (opts.pinnedLayerId === 'headline-text') {
      const shouldAvoidFaces = opts.allowFaceReflow === true;
      const pinHeadline = shouldAvoidFaces
        ? undefined
        : compactTextBoxForLane(opts.lane, Boolean(shotLayer));
      const resolvedHeadline = resolveOverlayLayout({
        lane: opts.lane,
        hasHeadline: true,
        hasScreenshot: Boolean(shotLayer),
        screenshotAspectRatio: shotAspect,
        hasLogo: false,
        faceBoxes: coreFaces,
        ...(pinHeadline
          ? {
              pinnedHeadlineRect: pinHeadline.rect,
              pinnedHeadlineAlign: pinHeadline.align,
            }
          : {}),
      });
      effectiveLane = resolvedHeadline.effectiveLane;
      settledHeadlineRect = resolvedHeadline.headlineRect;
      settledHeadlineAlign = resolvedHeadline.headlineAlign;
      if (settledHeadlineRect) {
        headlineMoved =
          !existingHeadlineRect ||
          Math.round(existingHeadlineRect.x) !==
            Math.round(settledHeadlineRect.x) ||
          Math.round(existingHeadlineRect.y) !==
            Math.round(settledHeadlineRect.y) ||
          Math.round(existingHeadlineRect.width) !==
            Math.round(settledHeadlineRect.width) ||
          Math.round(existingHeadlineRect.height) !==
            Math.round(settledHeadlineRect.height);
        applyRectToLayer(headlineLayer, settledHeadlineRect);
        if (settledHeadlineAlign) {
          headlineLayer.textAlign = settledHeadlineAlign;
        }
        const content = String(headlineLayer.content ?? '');
        if (content) {
          headlineLayer.fontSize = computeHeadlineFontSize(
            content,
            effectiveLane,
            settledHeadlineRect,
            typeof headlineLayer.fontFamily === 'string'
              ? headlineLayer.fontFamily
              : 'Anton',
            typeof headlineLayer.fontWeight === 'number'
              ? headlineLayer.fontWeight
              : 400,
            typeof headlineLayer.letterSpacing === 'number'
              ? headlineLayer.letterSpacing
              : -1
          );
        }
      }
    } else if (
      opts.pinnedLayerId === 'bg-plate' &&
      (!existingHeadlineRect || hasConflict(existingHeadlineRect, []))
    ) {
      const resolvedHeadline = resolveOverlayLayout({
        lane: opts.lane,
        hasHeadline: true,
        hasScreenshot: Boolean(shotLayer),
        screenshotAspectRatio: shotAspect,
        hasLogo: false,
        faceBoxes: coreFaces,
      });
      effectiveLane = resolvedHeadline.effectiveLane;
      settledHeadlineRect = resolvedHeadline.headlineRect;
      settledHeadlineAlign = resolvedHeadline.headlineAlign;
      if (settledHeadlineRect) {
        headlineMoved = true;
        applyRectToLayer(headlineLayer, settledHeadlineRect);
        if (settledHeadlineAlign) {
          headlineLayer.textAlign = settledHeadlineAlign;
        }
        const content = String(headlineLayer.content ?? '');
        if (content) {
          headlineLayer.fontSize = computeHeadlineFontSize(
            content,
            effectiveLane,
            settledHeadlineRect,
            typeof headlineLayer.fontFamily === 'string'
              ? headlineLayer.fontFamily
              : 'Anton',
            typeof headlineLayer.fontWeight === 'number'
              ? headlineLayer.fontWeight
              : 400,
            typeof headlineLayer.letterSpacing === 'number'
              ? headlineLayer.letterSpacing
              : -1
          );
        }
      }
    } else if (existingHeadlineRect) {
      settledHeadlineRect = existingHeadlineRect;
      settledHeadlineAlign =
        (headlineLayer.textAlign as 'left' | 'center' | 'right') ??
        textBoxForLane(opts.lane).align;
    }

    if (settledHeadlineRect) {
      obstacles.push(settledHeadlineRect);
    }
  }

  // 2. Screenshot card — stay put if unedited and collision-free
  if (shotLayer) {
    if (
      opts.pinnedLayerId !== 'screenshot-card' &&
      existingShotRect &&
      !hasConflict(existingShotRect, obstacles)
    ) {
      obstacles.push(existingShotRect);
    } else {
      const resolvedShot = resolveOverlayLayout({
        lane: effectiveLane,
        hasHeadline: Boolean(settledHeadlineRect),
        hasScreenshot: true,
        screenshotAspectRatio: shotAspect,
        hasLogo: false,
        faceBoxes: coreFaces,
        ...(opts.assetSlot ? { assetSlot: opts.assetSlot } : {}),
        ...(settledHeadlineRect
          ? {
              pinnedHeadlineRect: settledHeadlineRect,
              pinnedHeadlineAlign: settledHeadlineAlign,
            }
          : {}),
      });
      if (resolvedShot.screenshotRect) {
        applyRectToLayer(shotLayer, resolvedShot.screenshotRect);
        obstacles.push(resolvedShot.screenshotRect);
      }
    }
  }

  // 3. Brand logo — stay put if unedited and collision-free
  if (logoLayer) {
    if (
      opts.pinnedLayerId !== 'brand-logo' &&
      existingLogoRect &&
      !hasConflict(existingLogoRect, obstacles)
    ) {
      obstacles.push(existingLogoRect);
    } else {
      const safeLogoAspect = Math.max(0.4, Math.min(4, logoAspect));
      let bestLogo: { rect: BoxRect; penalty: number; idx: number } | null =
        null;
      for (const scale of [1.0, 0.8]) {
        const maxDim = Math.round(128 * scale);
        const width =
          safeLogoAspect >= 1 ? maxDim : Math.round(maxDim * safeLogoAspect);
        const height =
          safeLogoAspect >= 1 ? Math.round(maxDim / safeLogoAspect) : maxDim;
        const candidates = buildLogoCandidates(effectiveLane, width, height);
        for (let i = 0; i < candidates.length; i += 1) {
          const cand = candidates[i]!;
          if (overlapsDurationSafeZone(cand)) continue;
          if (obstacles.some(o => rectsOverlap(cand, o, MIN_SIBLING_GAP))) {
            continue;
          }
          const penalty =
            paddedFaces.length > 0
              ? facePenalty(cand, coreFaces, paddedFaces)
              : 0;
          if (
            !bestLogo ||
            penalty < bestLogo.penalty ||
            (penalty === bestLogo.penalty && i < bestLogo.idx)
          ) {
            bestLogo = { rect: cand, penalty, idx: i };
            if (penalty === 0 && i === 0) break;
          }
        }
        if (bestLogo?.penalty === 0) break;
      }

      const nextLogoRect = bestLogo
        ? bestLogo.rect
        : (() => {
            const fallbacks = buildLogoCandidates(
              effectiveLane,
              safeLogoAspect >= 1 ? 80 : Math.round(80 * safeLogoAspect),
              safeLogoAspect >= 1 ? Math.round(80 / safeLogoAspect) : 80
            );
            let bestFb = fallbacks[0]!;
            let bestOv = Infinity;
            for (const fb of fallbacks) {
              const ov =
                obstacles.reduce((acc, o) => acc + intersectionArea(fb, o), 0) +
                (paddedFaces.length > 0
                  ? facePenalty(fb, coreFaces, paddedFaces)
                  : 0);
              if (ov < bestOv) {
                bestOv = ov;
                bestFb = fb;
              }
            }
            return clampRectOutOfDurationCorner(bestFb);
          })();
      applyRectToLayer(logoLayer, nextLogoRect);
    }
  }

  if (
    scrimLayer?.scrimConfig &&
    (opts.pinnedLayerId === 'headline-text' ||
      (opts.pinnedLayerId === 'bg-plate' && headlineMoved))
  ) {
    const dirMap: Record<TextLane, 'left' | 'right' | 'top' | 'bottom'> = {
      'left-third': 'left',
      'right-third': 'right',
      'top-band': 'top',
      'bottom-band': 'bottom',
    };
    scrimLayer.scrimConfig = {
      ...scrimLayer.scrimConfig,
      direction: dirMap[effectiveLane],
    };
  }

  return { effectiveLane };
}

function paramsOrFallbackLane(lane: TextLane): TextLane {
  return lane;
}

export function resolveHeadlineMaxChars(
  rectWidth: number,
  lane?: TextLane
): number {
  if (rectWidth >= 900 || lane === 'top-band') return 24;
  if (rectWidth >= 780 || lane === 'bottom-band') return 18;
  return 11;
}

export function computeHeadlineFontSize(
  headline: string,
  lane: TextLane,
  rect: BoxRect,
  fontFamily = 'Anton',
  fontWeight = 400,
  letterSpacing = -1
): number {
  const maxChars = resolveHeadlineMaxChars(rect.width, lane);
  const lines = wrapHeadlineLines(headline, maxChars);
  const lineCount = Math.max(1, lines.length);
  const widestAt100 = Math.max(
    1,
    ...lines.map(l =>
      measureBundledTextWidth(
        l.trim(),
        fontFamily,
        fontWeight,
        100,
        letterSpacing
      )
    )
  );
  const maxCap =
    lineCount === 1 && (lane === 'top-band' || lane === 'bottom-band')
      ? 188
      : lane === 'top-band'
        ? 168
        : 164;
  const targetByWidth = Math.floor((rect.width * 0.94) / (widestAt100 / 100));
  const targetByHeight = Math.floor((rect.height - 12) / (lineCount * 0.9));
  const fitted = Math.min(maxCap, targetByWidth, targetByHeight);
  return Math.max(
    40,
    Math.min(
      maxCap,
      fitted < 48 && targetByWidth >= 48 && targetByHeight >= 48 ? 48 : fitted
    )
  );
}

export function makeBaseLayerFields(
  id: string,
  name: string,
  type: 'image' | 'shape' | 'text',
  rect: BoxRect
) {
  return {
    id,
    name,
    type,
    visible: true,
    locked: false,
    // Studio CanvasEngine & canvasExport divide opacity by 100
    opacity: 100,
    blendMode: 'normal',
    transform: {
      x: Math.round(rect.x),
      y: Math.round(rect.y),
      width: Math.round(rect.width),
      height: Math.round(rect.height),
      rotation: 0,
      scaleX: 1,
      scaleY: 1,
      skewX: 0,
      skewY: 0,
    },
    effects: [],
  };
}

export function wrapHeadlineLines(
  text: string,
  maxCharsPerLine: number
): string[] {
  const words = text.trim().split(/\s+/).filter(Boolean);
  if (words.length === 0) return [''];
  const lines: string[] = [];
  let current = '';

  for (const word of words) {
    if (!current) {
      current = word;
    } else if ((current + ' ' + word).length <= maxCharsPerLine) {
      current = `${current} ${word}`;
    } else {
      lines.push(current);
      current = word;
    }
    if (lines.length === 2 && current.length > maxCharsPerLine) {
      break;
    }
  }
  if (current) lines.push(current);
  return lines.slice(0, 3);
}

const TILT_TO_DEGREES: Record<HeadlineTilt, number> = {
  none: 0,
  'subtle-ccw': -3,
  'subtle-cw': 3,
  'dynamic-ccw': -5,
  'dynamic-cw': 5,
};

const EMPHASIS_STOPWORDS = new Set([
  'THE',
  'A',
  'AN',
  'TO',
  'OF',
  'IN',
  'ON',
  'AT',
  'BY',
  'FOR',
  'IS',
  'IT',
  'SO',
  'NO',
  'MY',
  'I',
  'WE',
  'US',
  'YOU',
  'NOT',
  'AND',
  'OR',
  'VS',
]);

export interface BuildHeadlineTypographySpecOptions {
  headline: string;
  preset: TextPresetStyle;
  dna?: TypographyDna | undefined;
  wrappedLines?: string[] | undefined;
  textAlign?: 'left' | 'center' | 'right' | undefined;
  palettePrimary?: string | undefined;
  paletteAccent?: string | undefined;
  scrimColor: string;
  scrimOpacity: number;
  isMarkerPreset?: boolean | undefined;
}

export interface HeadlineTypographySpec {
  fill: string;
  fillGradient?: TextFillGradient | undefined;
  stroke: string;
  strokeWidth: number;
  rotation: number;
  fontStyle: 'normal' | 'italic';
  liftShadow: boolean;
  hardShadow: { offsetX: number; offsetY: number; color: string } | null;
  extrude3d?: TextExtrude3d | null | undefined;
  slabFit?: boolean | undefined;
  fontFamilyOverride?: BundledFontFamily | undefined;
  fontWeightOverride?: number | undefined;
  textTransform?: 'uppercase' | 'none' | undefined;
  accentDecoration?: HeadlineAccentDecoration | undefined;
  accentDecorationColor?: string | undefined;
  backingCard?: BackingCardConfig | null | undefined;
  backgroundColor?: string | undefined;
  backgroundPadding?: number | undefined;
  styleRuns: TextStyleRunSpec[];
}

function findWordRange(
  headline: string,
  targetWord?: string | undefined
): { start: number; end: number } | null {
  const tokens: Array<{
    word: string;
    bare: string;
    start: number;
    end: number;
  }> = [];
  const wordRe = /\S+/g;
  let m: RegExpExecArray | null = wordRe.exec(headline);
  while (m !== null) {
    const word = m[0];
    tokens.push({
      word,
      bare: word.replace(/[^A-Za-z0-9]/g, '').toUpperCase(),
      start: m.index,
      end: m.index + word.length,
    });
    m = wordRe.exec(headline);
  }
  if (tokens.length === 0) return null;

  const cleanedTarget = targetWord?.trim().toUpperCase();
  if (cleanedTarget) {
    const bareTarget = cleanedTarget.replace(/[^A-Za-z0-9]/g, '');
    const exact = tokens.find(
      t =>
        t.word.toUpperCase() === cleanedTarget ||
        (bareTarget && t.bare === bareTarget)
    );
    if (exact) return { start: exact.start, end: exact.end };
  }

  // Prefer words with punctuation/digits (e.g. "REPLACED?", "10X"), else last non-stopword
  const punchy = [...tokens]
    .reverse()
    .find(t => /[!?$%\d]/.test(t.word) && !EMPHASIS_STOPWORDS.has(t.bare));
  if (punchy) return { start: punchy.start, end: punchy.end };

  const lastContent = [...tokens]
    .reverse()
    .find(t => t.bare.length > 0 && !EMPHASIS_STOPWORDS.has(t.bare));
  if (lastContent) return { start: lastContent.start, end: lastContent.end };

  const fallback = tokens[tokens.length - 1]!;
  return { start: fallback.start, end: fallback.end };
}

function resolveDistinctAccentFill(
  baseFill: string,
  paletteAccent: string | undefined,
  strokeColor: string,
  scrimColor: string,
  scrimOpacity: number
): string {
  const candidates = [
    paletteAccent,
    '#FACC15',
    '#FFFFFF',
    '#38BDF8',
    '#A3E635',
    '#FB923C',
  ];
  const baseUpper = baseFill.toUpperCase();
  for (const raw of candidates) {
    const c = raw?.trim();
    if (!c || !HEX_COLOR_RE.test(c)) continue;
    if (c.toUpperCase() === baseUpper) continue;
    const checked = resolveHighContrastHeadlineFill({
      candidatePrimary: c,
      presetFill: c,
      strokeColor,
      scrimColor,
      scrimOpacity,
    });
    if (checked.toUpperCase() === c.toUpperCase()) return c;
  }
  return baseUpper === '#FFFFFF' ? '#FACC15' : '#FFFFFF';
}

function resolveBestPillInk(pillBg: string): string {
  // Prefer crisp white ink on saturated coral/red/blue tech pills (WCAG >= 3.0 large bold text)
  return hexContrastRatio('#FFFFFF', pillBg) >= 3.0 ? '#FFFFFF' : '#0A0A0A';
}

function resolveVividPillBg(candidate?: string | undefined): string {
  const trimmed = candidate?.trim();
  if (trimmed && HEX_COLOR_RE.test(trimmed)) {
    const lum = hexRelativeLuminance(trimmed);
    // Avoid near-black or near-white pills that lose badge punch
    if (lum >= 0.08 && lum <= 0.72) {
      return trimmed;
    }
  }
  return '#E11D48';
}

/**
 * Pure mapper converting `TypographyDna` + palette/preset into native
 * editable `TextLayer` styling (`styleRuns`, rotation, fontStyle, stroke,
 * hard/lift shadows, and tight word-hugging pills).
 */
export function buildHeadlineTypographySpec(
  options: BuildHeadlineTypographySpecOptions
): HeadlineTypographySpec {
  const { headline, preset, dna, scrimColor, scrimOpacity } = options;
  const theme: ThumbnailThemeMode = dna?.theme ?? 'dark';
  const isLightTheme = theme === 'light';
  let stroke = HEX_COLOR_RE.test(preset.stroke.trim())
    ? preset.stroke.trim()
    : '#0A0A0A';
  const baseFill = resolveHighContrastHeadlineFill({
    candidatePrimary: options.palettePrimary,
    candidateAccent: options.paletteAccent,
    presetFill: preset.fill,
    strokeColor: stroke,
    scrimColor,
    scrimOpacity,
    theme,
    // Only constrain base fill against pill bg when using legacy full-banner marker mode
    highlightBg:
      !dna && options.isMarkerPreset ? preset.highlightBg : undefined,
  });

  if (!dna) {
    return {
      fill: baseFill,
      stroke,
      strokeWidth: preset.strokeWidth,
      rotation: 0,
      fontStyle: 'normal',
      liftShadow: false,
      hardShadow: preset.hardShadow,
      ...(preset.highlightBg
        ? { backgroundColor: preset.highlightBg, backgroundPadding: 14 }
        : {}),
      styleRuns: [],
    };
  }

  const isWhiteSticker = dna.strokeStyle === 'white-sticker';
  const isExtrude3d = dna.shadowStyle === 'extrude-3d';
  let strokeWidth =
    dna.strokeWeight === 'none'
      ? 0
      : dna.strokeWeight === 'hairline'
        ? 2
        : dna.strokeWeight === 'thin'
          ? 5
          : dna.strokeWeight === 'bold'
            ? 8
            : dna.strokeWeight === 'heavy'
              ? 11
              : preset.strokeWidth;
  if (isWhiteSticker) {
    stroke = '#FFFFFF';
    strokeWidth = Math.max(8, strokeWidth);
  } else if (isExtrude3d) {
    // Eliminate black stroke moat between bright 3D front face and extruded side
    strokeWidth = 0;
  } else if (isLightTheme) {
    strokeWidth = 0;
  }
  const rawTilt = TILT_TO_DEGREES[dna.tilt] ?? 0;
  const isStacked = Boolean(
    options.wrappedLines && options.wrappedLines.length >= 2
  );
  const rotation =
    dna.frameStyle === 'editorial-card' && dna.tilt === 'none'
      ? 0
      : dna.tilt === 'none' && isExtrude3d && isStacked
        ? -3
        : Math.max(-5, Math.min(5, rawTilt));
  let fontStyle: 'normal' | 'italic' = dna.italic ? 'italic' : 'normal';
  const liftShadow = isLightTheme
    ? false
    : isWhiteSticker ||
      isExtrude3d ||
      dna.shadowStyle === 'soft-lift' ||
      dna.shadowStyle === 'dual';
  const hardShadow =
    !isExtrude3d &&
    (!isLightTheme
      ? dna.shadowStyle === 'hard-sticker' || dna.shadowStyle === 'dual'
      : dna.shadowStyle === 'hard-sticker')
      ? isLightTheme
        ? { offsetX: 5, offsetY: 5, color: '#CBD5E1' }
        : preset.hardShadow
      : null;
  const extrudeDx =
    options.textAlign === 'right'
      ? -0.45
      : options.textAlign === 'left'
        ? 0.45
        : 0.25;
  const extrudeDy =
    options.textAlign === 'center' || !options.textAlign ? 0.9 : 0.85;
  const extrude3d: TextExtrude3d | null = isExtrude3d
    ? {
        depth: 18,
        dx: extrudeDx,
        dy: extrudeDy,
        ...(isLightTheme ? { color: '#94A3B8' } : {}),
      }
    : null;
  const slabFit = Boolean(
    isStacked &&
      dna.emphasisStrategy !== 'weight-hierarchy' &&
      (dna.emphasisStrategy === 'multi-line-rhythm' ||
        dna.emphasisStrategy === 'line-split' ||
        isExtrude3d)
  );
  const textTransform: 'uppercase' | 'none' =
    dna.caseStyle === 'mixed' ? 'none' : 'uppercase';

  const scaleFactor = resolveHeadlineScaleFactor(dna.scaleBoost);

  const activeGradient =
    dna.fillStyle &&
    dna.fillStyle !== 'solid' &&
    (!isWhiteSticker || dna.fillStyle === 'fire-gradient')
      ? FILL_GRADIENT_PRESETS[dna.fillStyle]
      : undefined;

  const wordRange = findWordRange(headline, dna.emphasisWord);
  const styleRuns: TextStyleRunSpec[] = [];
  let effectiveBaseFill = baseFill;
  let layerFillGradient: TextFillGradient | undefined;
  let fontFamilyOverride: BundledFontFamily | undefined;
  let fontWeightOverride: number | undefined;
  const requestedFont: HeadlineFontChoice = dna.fontFamily ?? 'auto';
  if (requestedFont !== 'auto') {
    fontFamilyOverride = requestedFont;
    fontWeightOverride =
      requestedFont === 'Playfair Display'
        ? 900
        : requestedFont === 'Montserrat'
          ? 900
          : requestedFont === 'JetBrains Mono'
            ? 800
            : requestedFont === 'Chakra Petch'
              ? 700
              : 400;
  } else if (
    isExtrude3d &&
    preset.fontFamily === 'Montserrat' &&
    dna.emphasisStrategy !== 'weight-hierarchy' &&
    dna.caseStyle !== 'mixed'
  ) {
    fontFamilyOverride = 'Anton';
    fontWeightOverride = 400;
  }

  if (isWhiteSticker) {
    const stickerCandidates = [
      options.palettePrimary,
      options.paletteAccent,
      '#DC2626',
      '#B91C1C',
      '#1D4ED8',
      '#0A0A0A',
    ];
    effectiveBaseFill =
      stickerCandidates
        .find(
          c =>
            c &&
            HEX_COLOR_RE.test(c.trim()) &&
            hexContrastRatio(c.trim(), '#FFFFFF') >= 4.0
        )
        ?.trim() ?? '#DC2626';
  }

  const resolveLineRanges = (): Array<{ start: number; end: number }> => {
    if (options.wrappedLines && options.wrappedLines.length >= 2) {
      const ranges: Array<{ start: number; end: number }> = [];
      let cursor = 0;
      for (const rawLine of options.wrappedLines) {
        const trimmedLine = rawLine.trim();
        if (!trimmedLine) continue;
        const firstWord = trimmedLine.split(/\s+/)[0]!;
        const idx = headline.indexOf(firstWord, cursor);
        const start = idx >= 0 ? idx : cursor;
        const end = Math.min(headline.length, start + trimmedLine.length);
        ranges.push({ start, end });
        cursor = end;
      }
      if (ranges.length >= 2) return ranges;
    }
    const wordTokens: Array<{ start: number; end: number }> = [];
    const wordRe = /\S+/g;
    let m: RegExpExecArray | null = wordRe.exec(headline);
    while (m !== null) {
      wordTokens.push({ start: m.index, end: m.index + m[0].length });
      m = wordRe.exec(headline);
    }
    return wordTokens;
  };

  if (dna.emphasisStrategy === 'weight-hierarchy') {
    fontFamilyOverride =
      requestedFont !== 'auto' ? requestedFont : 'Montserrat';
    fontWeightOverride = requestedFont === 'Bangers' ? 400 : 400;
    if (requestedFont === 'Playfair Display') {
      fontWeightOverride = 700;
    }
    fontStyle = 'italic';
    const ranges = resolveLineRanges();
    let heroRange: { start: number; end: number } | null = null;
    if (ranges.length >= 3) {
      heroRange = ranges[1]!;
    } else if (ranges.length === 2) {
      heroRange = ranges[1]!;
    } else {
      heroRange = wordRange;
    }
    if (heroRange) {
      if (isLightTheme) {
        effectiveBaseFill = '#334155';
      }
      const heroFill = isLightTheme
        ? activeGradient
          ? resolveLightModeAccentFill(options.paletteAccent, scrimColor)
          : '#0A0A0A'
        : activeGradient
          ? activeGradient.top
          : isWhiteSticker
            ? effectiveBaseFill
            : '#FFFFFF';
      styleRuns.push({
        start: heroRange.start,
        end: heroRange.end,
        fill: heroFill,
        ...(!isLightTheme && activeGradient
          ? { fillGradient: activeGradient }
          : {}),
        fontWeight: 900,
        fontStyle: 'normal',
        fontScale: 1.22,
      });
    }
  } else if (dna.emphasisStrategy === 'multi-line-rhythm') {
    const ranges = resolveLineRanges();
    const rhythmPalette = [
      options.paletteAccent,
      '#FFFFFF',
      '#FACC15',
      '#4ADE80',
    ].map((c, idx) => {
      if (idx === 0) {
        return c &&
          HEX_COLOR_RE.test(c) &&
          hexContrastRatio(c, scrimColor) >= 3.0
          ? c
          : '#FF2E2E';
      }
      return c!;
    });
    ranges.forEach((range, idx) => {
      const col = isWhiteSticker
        ? idx % 2 === 0
          ? '#DC2626'
          : '#1D4ED8'
        : rhythmPalette[idx % rhythmPalette.length]!;
      const applyGrad = activeGradient && (idx === 0 || idx === 2);
      styleRuns.push({
        start: range.start,
        end: range.end,
        fill: applyGrad ? activeGradient.top : col,
        ...(applyGrad ? { fillGradient: activeGradient } : {}),
        ...(idx % 2 === 1 && !isExtrude3d ? { fontStyle: 'italic' } : {}),
      });
    });
  } else if (dna.emphasisStrategy === 'line-split') {
    if (!isWhiteSticker) {
      effectiveBaseFill = isLightTheme ? '#0A0A0A' : '#FFFFFF';
    }
    const tokens: Array<{ start: number; end: number }> = [];
    const wordRe = /\S+/g;
    let m: RegExpExecArray | null = wordRe.exec(headline);
    while (m !== null) {
      tokens.push({ start: m.index, end: m.index + m[0].length });
      m = wordRe.exec(headline);
    }
    let splitStart = -1;
    if (options.wrappedLines && options.wrappedLines.length >= 2) {
      const line1FirstWord = options.wrappedLines[0]!.trim().split(/\s+/)[0];
      const line2FirstWord = options.wrappedLines[1]!.trim().split(/\s+/)[0];
      if (line1FirstWord && line2FirstWord) {
        const line1Len = options.wrappedLines[0]!.trim().length;
        const foundIdx = headline.indexOf(
          line2FirstWord,
          Math.max(0, line1Len - 1)
        );
        if (foundIdx > 0) splitStart = foundIdx;
      }
    }
    if (splitStart < 0 && tokens.length >= 2) {
      splitStart = tokens[Math.floor(tokens.length / 2)]!.start;
    }
    if (splitStart > 0 && splitStart < headline.length) {
      const accentFill = isLightTheme
        ? resolveLightModeAccentFill(options.paletteAccent, scrimColor)
        : activeGradient
          ? activeGradient.top
          : isWhiteSticker
            ? '#1D4ED8'
            : resolveDistinctAccentFill(
                effectiveBaseFill,
                options.paletteAccent,
                stroke,
                scrimColor,
                scrimOpacity
              );
      styleRuns.push({
        start: splitStart,
        end: headline.length,
        fill: accentFill,
        ...(!isLightTheme && activeGradient
          ? { fillGradient: activeGradient }
          : {}),
        ...(dna.scaleBoost === 'hero-word'
          ? { fontScale: 1.12 }
          : dna.scaleBoost === 'punch-boost'
            ? { fontScale: 1.06 }
            : {}),
      });
    } else if (activeGradient) {
      layerFillGradient = activeGradient;
      effectiveBaseFill = activeGradient.top;
    }
  } else if (wordRange && dna.emphasisStrategy !== 'clean-impact') {
    if (dna.emphasisStrategy === 'accent-word-pill') {
      const pillBg = resolveVividPillBg(
        options.paletteAccent || preset.highlightBg || '#E11D48'
      );
      const pillInk = resolveBestPillInk(pillBg);
      styleRuns.push({
        start: wordRange.start,
        end: wordRange.end,
        fill: pillInk,
        strokeColor:
          strokeWidth <= 2 || pillInk === '#FFFFFF' ? pillBg : '#0A0A0A',
        highlightBg: pillBg,
        highlightPadX: 16,
        highlightPadY: 8,
        highlightRadius: 12,
        ...(scaleFactor > 1 ? { fontScale: scaleFactor } : {}),
      });
    } else if (dna.emphasisStrategy === 'accent-word-color') {
      const accentFill = activeGradient
        ? activeGradient.top
        : resolveDistinctAccentFill(
            baseFill,
            options.paletteAccent,
            stroke,
            scrimColor,
            scrimOpacity
          );
      styleRuns.push({
        start: wordRange.start,
        end: wordRange.end,
        fill: accentFill,
        ...(activeGradient ? { fillGradient: activeGradient } : {}),
        ...(scaleFactor > 1 ? { fontScale: scaleFactor } : {}),
      });
    } else if (dna.emphasisStrategy === 'scale-hierarchy') {
      const accentFill = activeGradient
        ? activeGradient.top
        : resolveDistinctAccentFill(
            baseFill,
            options.paletteAccent,
            stroke,
            scrimColor,
            scrimOpacity
          );
      styleRuns.push({
        start: wordRange.start,
        end: wordRange.end,
        fill: accentFill,
        ...(activeGradient ? { fillGradient: activeGradient } : {}),
        fontScale: Math.max(1.22, scaleFactor),
      });
    }
  } else {
    if (activeGradient) {
      layerFillGradient = activeGradient;
      effectiveBaseFill = activeGradient.top;
    }
    if (wordRange && dna.scaleBoost !== 'uniform') {
      styleRuns.push({
        start: wordRange.start,
        end: wordRange.end,
        fontScale: scaleFactor,
      });
    }
  }

  const accentDecoration: HeadlineAccentDecoration | undefined =
    dna.accentDecoration === 'brush-underline' ? 'brush-underline' : undefined;
  const accentDecorationColor = accentDecoration
    ? options.paletteAccent && HEX_COLOR_RE.test(options.paletteAccent.trim())
      ? options.paletteAccent.trim()
      : '#10B981'
    : undefined;
  const backingCard: BackingCardConfig | null =
    dna.frameStyle === 'editorial-card'
      ? isLightTheme
        ? {
            color: '#FFFFFF',
            opacity: 0.96,
            radius: 24,
            borderColor: 'rgba(15,23,42,0.14)',
          }
        : {
            color: '#05070B',
            opacity: 0.92,
            radius: 24,
            borderColor: 'rgba(255,255,255,0.14)',
          }
      : null;

  return {
    fill: effectiveBaseFill,
    ...(layerFillGradient ? { fillGradient: layerFillGradient } : {}),
    stroke,
    strokeWidth,
    rotation,
    fontStyle,
    liftShadow,
    hardShadow,
    extrude3d,
    slabFit,
    ...(fontFamilyOverride ? { fontFamilyOverride } : {}),
    ...(fontWeightOverride !== undefined ? { fontWeightOverride } : {}),
    textTransform,
    ...(accentDecoration ? { accentDecoration, accentDecorationColor } : {}),
    ...(backingCard ? { backingCard } : {}),
    styleRuns,
  };
}

export function resolveHeadlineScaleFactor(
  scaleBoost?: ScaleBoostLevel | undefined
): number {
  if (scaleBoost === 'hero-word') return 1.28;
  if (scaleBoost === 'punch-boost') return 1.16;
  return 1.0;
}

export interface BuildSubBadgeLayerOptions {
  badgeText: string;
  headlineRect: BoxRect;
  headlineLineCount: number;
  headlineFontSize: number;
  headlineLineHeight: number;
  headlineScaleFactor?: number | undefined;
  headlineSlabFit?: boolean | undefined;
  align: 'left' | 'center' | 'right';
  accentColor?: string | undefined;
  badgeStyle?: SubBadgeStyle | undefined;
  obstacles: BoxRect[];
  faceBoxes?: BoxRect[] | undefined;
}

/**
 * Pure helper placing an optional compact proof/stat sub-badge directly beneath
 * the rendered headline block (matching YouTube tech-creator proof pills like
 * "78 of 100 words wrong"), returning null when no collision-free slot exists.
 */
export function buildSubBadgeLayer(
  options: BuildSubBadgeLayerOptions
): { layer: Prisma.InputJsonObject; rect: BoxRect } | null {
  const cleaned = options.badgeText.trim().slice(0, 36);
  if (!cleaned) return null;

  const padX = 18;
  const padY = 10;
  let badgeFontSize = 28;
  let textW = measureBundledTextWidth(
    cleaned,
    'Montserrat',
    700,
    badgeFontSize,
    0
  );
  while (badgeFontSize > 22 && textW + padX * 2 > options.headlineRect.width) {
    badgeFontSize -= 2;
    textW = measureBundledTextWidth(
      cleaned,
      'Montserrat',
      700,
      badgeFontSize,
      0
    );
  }

  const badgeW = Math.min(
    CANVAS_WIDTH - CANVAS_MARGIN * 2,
    Math.round(textW + padX * 2)
  );
  const badgeH = Math.round(badgeFontSize * 1.15 + padY * 2);
  const badgeX =
    options.align === 'center'
      ? Math.round(
          options.headlineRect.x + (options.headlineRect.width - badgeW) / 2
        )
      : options.align === 'right'
        ? Math.round(
            options.headlineRect.x + options.headlineRect.width - badgeW
          )
        : Math.round(options.headlineRect.x);

  const lineStep = Math.round(
    options.headlineFontSize * options.headlineLineHeight
  );
  const scaleFactor = Math.max(1, options.headlineScaleFactor ?? 1);
  const boostedExtraH = Math.round(
    options.headlineFontSize * (scaleFactor - 1)
  );
  const strokeDescenderMargin = Math.round(options.headlineFontSize * 0.12);
  let headlineBlockH = Math.max(
    options.headlineFontSize,
    options.headlineLineCount * lineStep + boostedExtraH + strokeDescenderMargin
  );
  if (options.headlineSlabFit && options.headlineLineCount >= 2) {
    headlineBlockH = Math.max(
      headlineBlockH,
      Math.round(options.headlineRect.height * 0.96)
    );
  }
  const headlineBlockTop = Math.round(
    options.headlineRect.y + (options.headlineRect.height - headlineBlockH) / 2
  );
  const headlineBlockBottom = headlineBlockTop + headlineBlockH;
  const preferredY = Math.max(
    headlineBlockBottom + 16,
    options.headlineRect.y +
      Math.round((options.headlineRect.height + headlineBlockH) / 2) +
      16
  );

  const paddedFaces = (options.faceBoxes ?? []).map(padFaceBox);
  const isClear = (rect: BoxRect): boolean =>
    !overlapsDurationSafeZone(rect) &&
    !options.obstacles.some(o => rectsOverlap(rect, o, 8)) &&
    !paddedFaces.some(f => rectsOverlap(rect, f, 4));

  let candRect = clampRectOutOfDurationCorner(
    clampRectToCanvas(
      { x: badgeX, y: preferredY, width: badgeW, height: badgeH },
      CANVAS_MARGIN
    )
  );

  const clearsBelow =
    candRect.y >= headlineBlockBottom + 10 && isClear(candRect);
  if (!clearsBelow) {
    const aboveCandidate = clampRectOutOfDurationCorner(
      clampRectToCanvas(
        {
          x: badgeX,
          y: headlineBlockTop - badgeH - 16,
          width: badgeW,
          height: badgeH,
        },
        CANVAS_MARGIN
      )
    );
    const clearsAbove =
      aboveCandidate.y >= CANVAS_MARGIN &&
      aboveCandidate.y + aboveCandidate.height <= headlineBlockTop - 10 &&
      isClear(aboveCandidate);
    if (!clearsAbove) return null;
    candRect = aboveCandidate;
  }

  const effectiveBadgeStyle: SubBadgeStyle = options.badgeStyle ?? 'pill';
  const accentHex = resolveVividPillBg(options.accentColor || '#F43F5E');
  const badgeBg =
    effectiveBadgeStyle === 'editorial-card' ? '#0A0D14' : accentHex;
  const badgeInk =
    effectiveBadgeStyle === 'editorial-card'
      ? '#FFFFFF'
      : resolveBestPillInk(badgeBg);

  const layer = {
    ...makeBaseLayerFields('sub-badge', 'Proof Sub-Badge', 'text', candRect),
    content: cleaned,
    fontFamily: 'Montserrat',
    fontSize: badgeFontSize,
    fontWeight: 700,
    fontStyle: 'normal',
    textAlign: 'center',
    verticalAlign: 'middle',
    fill: badgeInk,
    stroke:
      effectiveBadgeStyle === 'editorial-card' ? accentHex : 'transparent',
    strokeWidth: effectiveBadgeStyle === 'editorial-card' ? 2 : 0,
    outerStroke: false,
    letterSpacing: 0,
    lineHeight: 1.0,
    textDecoration: 'none',
    textTransform: 'none',
    backgroundColor: badgeBg,
    backgroundPadding: padY,
    badgeStyle: effectiveBadgeStyle,
    hardShadow: null,
    liftShadow: true,
  } as unknown as Prisma.InputJsonObject;

  return { layer, rect: candRect };
}

/**
 * Pure functional core: construct a schema-valid editable `CanvasDocument`
 * (`schemaVersion: 1`) matching `editor.types.ts` and `CanvasDocumentSchema`.
 */
export function buildLayeredCanvasDocument(
  params: BuildLayeredCanvasDocumentParams
): CanvasDocument {
  const { bet, basePlateUrl, screenshotUrl, logoUrl } = params;
  const preset = TEXT_PRESET_STYLES[bet.textPreset] ?? TEXT_PRESET_STYLES.beast;
  const isZeroText =
    bet.typographyDna?.textMode === 'none' && !bet.headline.trim();
  const layout = resolveOverlayLayout({
    lane: bet.textLane,
    hasHeadline: !isZeroText,
    hasScreenshot: Boolean(screenshotUrl),
    screenshotAspectRatio: params.screenshotAspectRatio,
    hasLogo: Boolean(logoUrl),
    logoAspectRatio: params.logoAspectRatio,
    assetSlot: bet.assetSlot,
    faceBoxes: params.faceBoxes,
  });
  const effectiveLane = layout.effectiveLane;
  const scrim = scrimSpecForLane({ ...bet, textLane: effectiveLane });
  const textRect = layout.headlineRect ?? textBoxForLane(effectiveLane).rect;
  const align = layout.headlineAlign ?? textBoxForLane(effectiveLane).align;
  const farFrac = headlineFarEdgeFraction(scrim.direction, textRect);
  if (
    !isZeroText &&
    farFrac / SCRIM_FAR_EDGE_COVERAGE_DIVISOR > scrim.coverage
  ) {
    scrim.coverage = Math.min(
      MAX_SCRIM_COVERAGE,
      Number((farFrac / SCRIM_FAR_EDGE_COVERAGE_DIVISOR).toFixed(2))
    );
  }
  let headlineEdgeScrimOpacity = scrimOpacityAtHeadlineFarEdge(scrim, textRect);
  const scrimTheme: ThumbnailThemeMode = bet.typographyDna?.theme ?? 'dark';
  const edgeContrastForBestInk = (opacityAtEdge: number): number =>
    scrimTheme === 'light'
      ? hexContrastRatio(
          '#0A0A0A',
          blendScrimOverBlack(scrim.color, opacityAtEdge)
        )
      : hexContrastRatio(
          '#FFFFFF',
          blendScrimOverWhite(scrim.color, opacityAtEdge)
        );
  if (
    !isZeroText &&
    edgeContrastForBestInk(headlineEdgeScrimOpacity) <
      MIN_BLENDED_SCRIM_LARGE_TEXT_CONTRAST
  ) {
    scrim.coverage = Math.min(
      1.0,
      Math.max(
        scrim.coverage,
        Number((farFrac / SCRIM_FAR_EDGE_COVERAGE_DIVISOR).toFixed(2))
      )
    );
    scrim.opacity = Math.min(0.95, Math.max(scrim.opacity, 0.95));
    headlineEdgeScrimOpacity = scrimOpacityAtHeadlineFarEdge(scrim, textRect);
    if (
      edgeContrastForBestInk(headlineEdgeScrimOpacity) <
      MIN_BLENDED_SCRIM_LARGE_TEXT_CONTRAST
    ) {
      logger.warn(
        'Tall headline strip scrim cannot reach 3:1 contrast at far edge',
        {
          lane: effectiveLane,
          farFrac: Number(farFrac.toFixed(3)),
          coverage: scrim.coverage,
          opacity: scrim.opacity,
          edgeOpacity: Number(headlineEdgeScrimOpacity.toFixed(3)),
        }
      );
    }
  }

  const layers: Prisma.InputJsonObject[] = [];
  const layerOrder: string[] = [];

  // 0. Clean text-free AI base plate
  layers.push({
    ...makeBaseLayerFields('bg-plate', 'Background Plate', 'image', {
      x: 0,
      y: 0,
      width: CANVAS_WIDTH,
      height: CANVAS_HEIGHT,
    }),
    src: basePlateUrl,
    originalWidth: CANVAS_WIDTH,
    originalHeight: CANVAS_HEIGHT,
    filters: {
      brightness: 100,
      contrast: 100,
      saturation: 100,
      hue: 0,
      blur: 0,
      sharpen: 0,
    },
  } as unknown as Prisma.InputJsonObject);
  layerOrder.push('bg-plate');

  // 1. Directional adaptive contrast scrim (omitted in zero-text mode so spectacle stays clean)
  if (!isZeroText) {
    layers.push({
      ...makeBaseLayerFields('adaptive-scrim', 'Contrast Scrim', 'shape', {
        x: 0,
        y: 0,
        width: CANVAS_WIDTH,
        height: CANVAS_HEIGHT,
      }),
      shapeType: 'rectangle',
      fill: scrim.color,
      stroke: 'transparent',
      strokeWidth: 0,
      scrimConfig: scrim,
    } as unknown as Prisma.InputJsonObject);
    layerOrder.push('adaptive-scrim');
  }

  const effectiveTextDepth: HeadlineTextDepth =
    params.textDepthOverride ?? bet.typographyDna?.textDepth ?? 'front';
  const effectiveFrameStyle: GraphicFrameStyle =
    bet.typographyDna?.frameStyle ?? 'none';
  const effectiveTheme: ThumbnailThemeMode = bet.typographyDna?.theme ?? 'dark';

  // 1b. Optional solid top header bar behind top-band headlines only
  if (
    !isZeroText &&
    effectiveFrameStyle === 'header-bar' &&
    effectiveLane === 'top-band'
  ) {
    const barH = 224;
    const barBg = effectiveTheme === 'light' ? '#FFFFFF' : '#090D16';
    const barAccent =
      effectiveTheme === 'light'
        ? resolveLightModeAccentFill(bet.palette.accent, '#FFFFFF')
        : bet.palette.accent;
    layers.push({
      ...makeBaseLayerFields('header-bar', 'Header Bar', 'shape', {
        x: 0,
        y: 0,
        width: CANVAS_WIDTH,
        height: barH,
      }),
      shapeType: 'rectangle',
      fill: barBg,
      stroke: 'transparent',
      strokeWidth: 0,
      headerBarConfig: {
        color: barBg,
        height: barH,
        accentLineColor: barAccent,
      },
    } as unknown as Prisma.InputJsonObject);
    layerOrder.push('header-bar');
  }

  // 2. Optional crisp UI screenshot card (deterministic, never AI-redrawn)
  const deferredOverlayLayers: Array<{
    id: string;
    layer: Prisma.InputJsonObject;
  }> = [];
  if (screenshotUrl && layout.screenshotRect) {
    const shotRect = layout.screenshotRect;
    const shotLayer = {
      ...makeBaseLayerFields(
        'screenshot-card',
        'UI Screenshot',
        'image',
        shotRect
      ),
      src: screenshotUrl,
      originalWidth: shotRect.width,
      originalHeight: shotRect.height,
      filters: {
        brightness: 100,
        contrast: 100,
        saturation: 100,
        hue: 0,
        blur: 0,
        sharpen: 0,
      },
      cardFrame: {
        enabled: true,
        cornerRadius: 16,
        borderColor: 'rgba(255,255,255,0.22)',
        borderWidth: 2,
        shadow: true,
      },
    } as unknown as Prisma.InputJsonObject;
    if (params.foregroundSubjectUrl) {
      deferredOverlayLayers.push({ id: 'screenshot-card', layer: shotLayer });
    } else {
      layers.push(shotLayer);
      layerOrder.push('screenshot-card');
    }
  }

  // 3. Optional crisp brand logo (deterministic rasterized PNG/URL)
  if (logoUrl && layout.logoRect) {
    const logoRect = layout.logoRect;
    const logoLayer = {
      ...makeBaseLayerFields('brand-logo', 'Brand Logo', 'image', logoRect),
      src: logoUrl,
      originalWidth: logoRect.width,
      originalHeight: logoRect.height,
      filters: {
        brightness: 100,
        contrast: 100,
        saturation: 100,
        hue: 0,
        blur: 0,
        sharpen: 0,
      },
    } as unknown as Prisma.InputJsonObject;
    if (params.foregroundSubjectUrl) {
      deferredOverlayLayers.push({ id: 'brand-logo', layer: logoLayer });
    } else {
      layers.push(logoLayer);
      layerOrder.push('brand-logo');
    }
  }

  // 3b. Optional face-safe curved / hand-drawn pointer arrow (strictly BELOW headline-text)
  const calloutArrowChoice = bet.typographyDna?.calloutArrow ?? 'none';
  if (
    !isZeroText &&
    (calloutArrowChoice === 'curved' || calloutArrowChoice === 'hand-drawn')
  ) {
    const arrowW = 240;
    const arrowH = 124;
    const gap = MIN_SIBLING_GAP;
    let direction: 'left-to-right' | 'right-to-left' = 'left-to-right';
    let ax = textRect.x + textRect.width + gap;
    let ay = Math.round(textRect.y + textRect.height * 0.42 - arrowH / 2);

    if (effectiveLane === 'right-third') {
      direction = 'right-to-left';
      ax = textRect.x - gap - arrowW;
    } else if (effectiveLane === 'top-band') {
      ax = Math.round(textRect.x + textRect.width * 0.56);
      ay = textRect.y + textRect.height + gap;
    } else if (effectiveLane === 'bottom-band') {
      ax = Math.round(textRect.x + textRect.width * 0.56);
      ay = textRect.y - gap - arrowH;
    }

    if (layout.screenshotRect) {
      const targetCx =
        layout.screenshotRect.x + layout.screenshotRect.width / 2;
      const headCx = textRect.x + textRect.width / 2;
      direction = targetCx >= headCx ? 'left-to-right' : 'right-to-left';
      ax =
        direction === 'left-to-right'
          ? textRect.x + textRect.width + gap
          : textRect.x - gap - arrowW;
      ay = Math.round(
        (textRect.y +
          textRect.height / 2 +
          layout.screenshotRect.y +
          layout.screenshotRect.height / 2) /
          2 -
          arrowH / 2
      );
    }

    ax = Math.max(
      CANVAS_MARGIN,
      Math.min(CANVAS_WIDTH - CANVAS_MARGIN - arrowW, ax)
    );
    ay = Math.max(
      CANVAS_MARGIN,
      Math.min(CANVAS_HEIGHT - CANVAS_MARGIN - arrowH, ay)
    );
    const clampedArrowRect = clampRectOutOfDurationCorner({
      x: ax,
      y: ay,
      width: arrowW,
      height: arrowH,
    });

    const arrowStyle =
      calloutArrowChoice === 'hand-drawn' ? 'arrow-hand-drawn' : 'arrow-curved';
    const paddedFaces = (params.faceBoxes ?? []).map(fb => padFaceBox(fb));
    const curveHitsFace = (bend: number): boolean => {
      if (paddedFaces.length === 0) return false;
      const geo = computeCurvedArrowGeometry(
        clampedArrowRect.width,
        clampedArrowRect.height,
        arrowStyle,
        direction,
        bend
      );
      for (let i = 0; i <= 24; i += 1) {
        const t = i / 24;
        const u = 1 - t;
        let px: number;
        let py: number;
        if (geo.kind === 'quadratic') {
          px = u * u * geo.p0.x + 2 * u * t * geo.c1.x + t * t * geo.p1.x;
          py = u * u * geo.p0.y + 2 * u * t * geo.c1.y + t * t * geo.p1.y;
        } else {
          px =
            u * u * u * geo.p0.x +
            3 * u * u * t * geo.c1.x +
            3 * u * t * t * geo.c2!.x +
            t * t * t * geo.p1.x;
          py =
            u * u * u * geo.p0.y +
            3 * u * u * t * geo.c1.y +
            3 * u * t * t * geo.c2!.y +
            t * t * t * geo.p1.y;
        }
        const gx = clampedArrowRect.x + px;
        const gy = clampedArrowRect.y + py;
        const arrowPad = Math.max(
          10,
          Math.ceil(geo.shaftWidth * 0.5 + geo.outlineWidth)
        );
        const hit = paddedFaces.some(
          f =>
            gx >= f.x - arrowPad &&
            gx <= f.x + f.width + arrowPad &&
            gy >= f.y - arrowPad &&
            gy <= f.y + f.height + arrowPad
        );
        if (hit) return true;
      }
      // Also test arrowhead vertices (p1 tip, wing1, wing2) with stroke outline pad
      const headPts = [geo.p1, geo.wing1, geo.wing2];
      const headPad = Math.max(6, Math.ceil(geo.outlineWidth));
      for (const pt of headPts) {
        const gx = clampedArrowRect.x + pt.x;
        const gy = clampedArrowRect.y + pt.y;
        const hit = paddedFaces.some(
          f =>
            gx >= f.x - headPad &&
            gx <= f.x + f.width + headPad &&
            gy >= f.y - headPad &&
            gy <= f.y + f.height + headPad
        );
        if (hit) return true;
      }
      return false;
    };

    const chosenBend = !curveHitsFace(0.36)
      ? 0.36
      : !curveHitsFace(-0.36)
        ? -0.36
        : null;
    if (chosenBend !== null) {
      const arrowColor =
        calloutArrowChoice === 'hand-drawn'
          ? HEX_COLOR_RE.test(bet.palette.accent ?? '')
            ? bet.palette.accent
            : '#FFD600'
          : HEX_COLOR_RE.test(bet.palette.accent ?? '')
            ? bet.palette.accent
            : '#FF2E2E';
      layers.push({
        ...makeBaseLayerFields(
          'callout-shape',
          calloutArrowChoice === 'hand-drawn' ? 'Marker Arrow' : 'Curved Arrow',
          'shape',
          clampedArrowRect
        ),
        shapeType: 'arrow',
        fill: arrowColor,
        stroke: '#0A0A0A',
        strokeWidth: 4,
        calloutStyle: arrowStyle,
        calloutDirection: direction,
        curveBend: chosenBend,
      } as unknown as Prisma.InputJsonObject);
      layerOrder.push('callout-shape');
    }
  }

  // 4. Editable YouTube headline text (omitted in zero-text mode)
  const keepMixedCase = bet.typographyDna?.caseStyle === 'mixed';
  const headline =
    (keepMixedCase ? bet.headline.trim() : bet.headline.trim().toUpperCase()) ||
    'WATCH THIS';
  const headlineLineHeight = 0.88;
  const wrappedLines = wrapHeadlineLines(
    headline,
    resolveHeadlineMaxChars(textRect.width, effectiveLane)
  );
  let fontSize = 96;
  if (!isZeroText) {
    const typo = buildHeadlineTypographySpec({
      headline,
      preset,
      dna: bet.typographyDna,
      wrappedLines,
      textAlign: align,
      palettePrimary: bet.palette.primary,
      paletteAccent: bet.palette.accent,
      scrimColor: scrim.color,
      scrimOpacity: headlineEdgeScrimOpacity,
      isMarkerPreset: bet.textPreset === 'marker',
    });
    const headlineFontFamily = typo.fontFamilyOverride ?? preset.fontFamily;
    const headlineFontWeight =
      typo.fontWeightOverride ??
      (headlineFontFamily === 'Montserrat' ? 900 : 400);
    fontSize = computeHeadlineFontSize(
      headline,
      effectiveLane,
      textRect,
      headlineFontFamily,
      headlineFontWeight,
      -1
    );

    layers.push({
      ...makeBaseLayerFields(
        'headline-text',
        'Headline Text',
        'text',
        textRect
      ),
      transform: {
        ...textRect,
        rotation: typo.rotation,
        scaleX: 1,
        scaleY: 1,
        skewX: 0,
        skewY: 0,
      },
      content: headline,
      fontFamily: headlineFontFamily,
      fontSize,
      fontWeight: headlineFontWeight,
      fontStyle: typo.fontStyle,
      textAlign: align,
      verticalAlign: 'middle',
      fill: typo.fill,
      ...(typo.fillGradient ? { fillGradient: typo.fillGradient } : {}),
      stroke: typo.stroke,
      strokeWidth: typo.strokeWidth,
      outerStroke: typo.strokeWidth > 0,
      letterSpacing: -1,
      lineHeight: headlineLineHeight,
      textDecoration: 'none',
      textTransform:
        typo.textTransform ?? (keepMixedCase ? 'none' : 'uppercase'),
      ...(typo.backgroundColor
        ? {
            backgroundColor: typo.backgroundColor,
            backgroundPadding: typo.backgroundPadding ?? 14,
          }
        : {}),
      ...(typo.styleRuns.length > 0 ? { styleRuns: typo.styleRuns } : {}),
      ...(typo.extrude3d ? { extrude3d: typo.extrude3d } : {}),
      ...(typo.slabFit ? { slabFit: true } : {}),
      ...(typo.accentDecoration
        ? {
            accentDecoration: typo.accentDecoration,
            accentDecorationColor: typo.accentDecorationColor,
          }
        : {}),
      ...(typo.backingCard ? { backingCard: typo.backingCard } : {}),
      theme: effectiveTheme,
      textDepth: effectiveTextDepth,
      hardShadow: typo.hardShadow,
      liftShadow: typo.liftShadow,
    } as unknown as Prisma.InputJsonObject);
    layerOrder.push('headline-text');
  }

  // 4b. Optional cached foreground subject cutout placed immediately after headline
  // so Studio CanvasEngine & server compositor sandwich headline behind subject.
  if (params.foregroundSubjectUrl) {
    layers.push({
      ...makeBaseLayerFields(
        'foreground-subject',
        'Subject Foreground',
        'image',
        {
          x: 0,
          y: 0,
          width: CANVAS_WIDTH,
          height: CANVAS_HEIGHT,
        }
      ),
      visible: effectiveTextDepth === 'behind-subject',
      src: params.foregroundSubjectUrl,
      ...(params.foregroundPlateHash
        ? { plateHash: params.foregroundPlateHash }
        : {}),
      originalWidth: CANVAS_WIDTH,
      originalHeight: CANVAS_HEIGHT,
      filters: {
        brightness: 100,
        contrast: 100,
        saturation: 100,
        hue: 0,
        blur: 0,
        sharpen: 0,
      },
    } as unknown as Prisma.InputJsonObject);
    layerOrder.push('foreground-subject');

    for (const deferred of deferredOverlayLayers) {
      layers.push(deferred.layer);
      layerOrder.push(deferred.id);
    }
  }

  // 5. Optional compact proof/stat sub-badge directly beneath headline
  if (!isZeroText && bet.subBadge?.trim()) {
    const obstacles: BoxRect[] = [];
    if (layout.screenshotRect) obstacles.push(layout.screenshotRect);
    if (layout.logoRect) obstacles.push(layout.logoRect);
    const headlineScaleFactor = resolveHeadlineScaleFactor(
      bet.typographyDna?.scaleBoost
    );
    const headlineLayer = layers.find(
      l => (l as { id?: string }).id === 'headline-text'
    ) as { slabFit?: boolean } | undefined;
    const badge = buildSubBadgeLayer({
      badgeText: bet.subBadge,
      headlineRect: textRect,
      headlineLineCount: Math.max(1, wrappedLines.length),
      headlineFontSize: fontSize,
      headlineLineHeight,
      headlineScaleFactor,
      headlineSlabFit: Boolean(headlineLayer?.slabFit),
      align,
      accentColor: bet.palette.accent,
      badgeStyle: bet.typographyDna?.subBadgeStyle ?? 'pill',
      obstacles,
      faceBoxes: params.faceBoxes,
    });
    if (badge) {
      layers.push(badge.layer);
      layerOrder.push('sub-badge');
    }
  }

  // 5b. Optional trademark-safe Social Quote Callout Card (monogram + circular check, NO X/Twitter marks)
  if (bet.socialCard?.quote?.trim()) {
    const cardW = 520;
    const cardH = 230;
    const cardRect = computeDefaultSocialCardRect(
      {
        width: CANVAS_WIDTH,
        height: CANVAS_HEIGHT,
        backgroundColor: '#000000',
        layers,
        layerOrder,
      } as unknown as CanvasDocument,
      cardW,
      cardH,
      params.faceBoxes
    );
    const cardTheme = bet.socialCard.theme === 'dark' ? 'dark' : 'light';
    layers.push({
      ...makeBaseLayerFields(
        'social-card',
        'Social Quote Card',
        'shape',
        cardRect
      ),
      transform: {
        ...cardRect,
        rotation: -2,
        scaleX: 1,
        scaleY: 1,
        skewX: 0,
        skewY: 0,
      },
      shapeType: 'rectangle',
      fill: cardTheme === 'light' ? '#FFFFFF' : '#0F1419',
      stroke: cardTheme === 'light' ? '#E2E8F0' : '#2F3336',
      strokeWidth: 2,
      cornerRadius: 20,
      socialCardConfig: {
        author: bet.socialCard.author.trim().slice(0, 28) || 'Creator',
        ...(bet.socialCard.handle?.trim()
          ? { handle: bet.socialCard.handle.trim().slice(0, 28) }
          : {}),
        quote: bet.socialCard.quote.trim().slice(0, 90),
        theme: cardTheme,
        ...(bet.socialCard.badgeLabel?.trim()
          ? { badgeLabel: bet.socialCard.badgeLabel.trim().slice(0, 16) }
          : {}),
        verified: Boolean(bet.socialCard.verified),
        accentColor:
          bet.socialCard.accentColor &&
          HEX_COLOR_RE.test(bet.socialCard.accentColor)
            ? bet.socialCard.accentColor
            : '#0EA5E9',
      },
    } as unknown as Prisma.InputJsonObject);
    layerOrder.push('social-card');
  }

  // 6. Optional outer colored frame border on top of all layers
  if (effectiveFrameStyle === 'outer-border') {
    layers.push({
      ...makeBaseLayerFields('frame-border', 'Frame Border', 'shape', {
        x: 0,
        y: 0,
        width: CANVAS_WIDTH,
        height: CANVAS_HEIGHT,
      }),
      shapeType: 'rectangle',
      fill: bet.palette.accent,
      stroke: 'transparent',
      strokeWidth: 0,
      frameBorderConfig: {
        color: bet.palette.accent,
        thickness: 18,
        radius: 20,
      },
    } as unknown as Prisma.InputJsonObject);
    layerOrder.push('frame-border');
  }

  return {
    schemaVersion: 1,
    canvas: {
      width: CANVAS_WIDTH,
      height: CANVAS_HEIGHT,
      backgroundColor: effectiveTheme === 'light' ? '#FFFFFF' : '#0F1117',
    },
    layers,
    layerOrder,
    updatedAt: new Date().toISOString(),
  };
}

function finiteNum(val: unknown): number | null {
  return typeof val === 'number' && Number.isFinite(val) ? val : null;
}

function finiteNumOr(
  val: unknown,
  fallback: number,
  min?: number,
  max?: number
): number {
  let n = typeof val === 'number' && Number.isFinite(val) ? val : fallback;
  if (min !== undefined) n = Math.max(min, n);
  if (max !== undefined) n = Math.min(max, n);
  return n;
}

const VALID_CALLOUT_STYLES = new Set([
  'arrow-bold',
  'arrow-curved',
  'arrow-hand-drawn',
  'circle-highlight',
  'strikethrough',
  'marker-box',
]);

export interface CurvedArrowGeometry {
  kind: 'quadratic' | 'cubic';
  p0: { x: number; y: number };
  c1: { x: number; y: number };
  c2?: { x: number; y: number };
  p1: { x: number; y: number };
  shaftEnd: { x: number; y: number };
  wing1: { x: number; y: number };
  wing2: { x: number; y: number };
  shaftWidth: number;
  outlineWidth: number;
  theta: number;
  headStyle: 'filled-triangle' | 'open-chevron';
}

/**
 * Pure analytical Bézier arrow geometry shared identically by server SVG
 * (`buildLayeredOverlaySvg`) and client Canvas 2D (`renderCalloutShape`).
 */
export function computeCurvedArrowGeometry(
  width: number,
  height: number,
  style: 'arrow-curved' | 'arrow-hand-drawn',
  direction: 'left-to-right' | 'right-to-left' = 'left-to-right',
  curveBend = 0.36
): CurvedArrowGeometry {
  const w = Math.max(40, width);
  const h = Math.max(32, height);
  const minDim = Math.min(w, h);
  const bend = Math.max(
    -0.55,
    Math.min(0.55, Number.isFinite(curveBend) ? curveBend : 0.36)
  );
  const isHandDrawn = style === 'arrow-hand-drawn';
  const shaftWidth = isHandDrawn
    ? Math.max(12, Math.min(18, minDim * 0.11))
    : Math.max(14, Math.min(22, minDim * 0.14));
  const outlineWidth = Math.max(3, Math.round(shaftWidth * 0.3));
  const pad = Math.max(12, Math.round(shaftWidth * 1.1));
  const flipX = (x: number) => (direction === 'right-to-left' ? w - x : x);

  const p0 = {
    x: flipX(pad),
    y: bend >= 0 ? h * 0.72 : h * 0.28,
  };
  const p1 = {
    x: flipX(w - pad),
    y: bend >= 0 ? h * 0.56 : h * 0.44,
  };
  const chordLen = Math.hypot(p1.x - p0.x, p1.y - p0.y);

  if (isHandDrawn) {
    const c1 = {
      x: p0.x + (p1.x - p0.x) * 0.32,
      y: p0.y - bend * chordLen * 1.15,
    };
    const c2 = {
      x: p0.x + (p1.x - p0.x) * 0.72,
      y: p1.y - bend * chordLen * 0.55,
    };
    const dx = p1.x - c2.x;
    const dy = p1.y - c2.y;
    const theta =
      Math.hypot(dx, dy) > 1e-4
        ? Math.atan2(dy, dx)
        : Math.atan2(p1.y - p0.y, p1.x - p0.x);
    const headLen = Math.max(28, Math.min(48, minDim * 0.36));
    const wingAngle = 0.52;
    return {
      kind: 'cubic',
      p0,
      c1,
      c2,
      p1,
      shaftEnd: p1,
      wing1: {
        x: p1.x - headLen * Math.cos(theta - wingAngle),
        y: p1.y - headLen * Math.sin(theta - wingAngle),
      },
      wing2: {
        x: p1.x - headLen * Math.cos(theta + wingAngle),
        y: p1.y - headLen * Math.sin(theta + wingAngle),
      },
      shaftWidth,
      outlineWidth,
      theta,
      headStyle: 'open-chevron',
    };
  }

  const mx = (p0.x + p1.x) / 2;
  const my = (p0.y + p1.y) / 2;
  const c1 = { x: mx, y: my - bend * chordLen };
  const dx = p1.x - c1.x;
  const dy = p1.y - c1.y;
  const theta =
    Math.hypot(dx, dy) > 1e-4
      ? Math.atan2(dy, dx)
      : Math.atan2(p1.y - p0.y, p1.x - p0.x);
  const headLen = Math.max(30, Math.min(54, minDim * 0.42));
  const wingAngle = 0.45;
  const shaftEnd = {
    x: p1.x - Math.cos(theta) * headLen * 0.55,
    y: p1.y - Math.sin(theta) * headLen * 0.55,
  };
  return {
    kind: 'quadratic',
    p0,
    c1,
    p1,
    shaftEnd,
    wing1: {
      x: p1.x - headLen * Math.cos(theta - wingAngle),
      y: p1.y - headLen * Math.sin(theta - wingAngle),
    },
    wing2: {
      x: p1.x - headLen * Math.cos(theta + wingAngle),
      y: p1.y - headLen * Math.sin(theta + wingAngle),
    },
    shaftWidth,
    outlineWidth,
    theta,
    headStyle: 'filled-triangle',
  };
}

function buildCalloutSvgParts(doc: CanvasDocument): {
  underHeadline: string[];
  overHeadline: string[];
} {
  const underHeadline: string[] = [];
  const overHeadline: string[] = [];
  const calloutLayer = doc.layers.find(
    l => (l as { id?: string }).id === 'callout-shape'
  ) as
    | {
        calloutStyle?:
          | 'arrow-bold'
          | 'arrow-curved'
          | 'arrow-hand-drawn'
          | 'circle-highlight'
          | 'strikethrough'
          | 'marker-box';
        calloutDirection?: 'left-to-right' | 'right-to-left';
        curveBend?: number;
        stroke?: string;
        fill?: string;
        transform?: BoxRect;
      }
    | undefined;
  if (
    !calloutLayer?.calloutStyle ||
    !VALID_CALLOUT_STYLES.has(calloutLayer.calloutStyle) ||
    !calloutLayer.transform
  ) {
    return { underHeadline, overHeadline };
  }
  const t = calloutLayer.transform;
  const tx = finiteNum(t.x);
  const ty = finiteNum(t.y);
  const tw = finiteNum(t.width);
  const th = finiteNum(t.height);
  if (
    tx === null ||
    ty === null ||
    tw === null ||
    th === null ||
    tw <= 0 ||
    th <= 0
  ) {
    return { underHeadline, overHeadline };
  }
  const strokeCol = /^#[0-9a-fA-F]{6}$/.test(calloutLayer.stroke ?? '')
    ? calloutLayer.stroke!
    : '#0A0A0A';
  const fillCol = /^#[0-9a-fA-F]{6}$/.test(calloutLayer.fill ?? '')
    ? calloutLayer.fill!
    : '#EF4444';

  if (
    calloutLayer.calloutStyle === 'arrow-curved' ||
    calloutLayer.calloutStyle === 'arrow-hand-drawn'
  ) {
    const dir =
      calloutLayer.calloutDirection === 'right-to-left'
        ? 'right-to-left'
        : 'left-to-right';
    const bend = finiteNumOr(calloutLayer.curveBend, 0.36, -0.55, 0.55);
    const g = computeCurvedArrowGeometry(
      tw,
      th,
      calloutLayer.calloutStyle,
      dir,
      bend
    );
    const f = (n: number) => n.toFixed(1);
    const shadowDef =
      `<defs><filter id="arrow-shadow" filterUnits="userSpaceOnUse" x="0" y="0" width="${CANVAS_WIDTH}" height="${CANVAS_HEIGHT}">` +
      `<feGaussianBlur in="SourceAlpha" stdDeviation="6" result="ab" />` +
      `<feOffset in="ab" dx="2" dy="5" result="ao" />` +
      `<feFlood flood-color="#000000" flood-opacity="0.58" result="ac" />` +
      `<feComposite in="ac" in2="ao" operator="in" result="as" />` +
      `<feMerge><feMergeNode in="as" /><feMergeNode in="SourceGraphic" /></feMerge>` +
      `</filter></defs>`;

    if (g.kind === 'cubic' && g.c2) {
      const shaftD = `M ${f(tx + g.p0.x)} ${f(ty + g.p0.y)} C ${f(tx + g.c1.x)} ${f(ty + g.c1.y)} ${f(tx + g.c2.x)} ${f(ty + g.c2.y)} ${f(tx + g.p1.x)} ${f(ty + g.p1.y)}`;
      const chevD = `M ${f(tx + g.wing1.x)} ${f(ty + g.wing1.y)} L ${f(tx + g.p1.x)} ${f(ty + g.p1.y)} L ${f(tx + g.wing2.x)} ${f(ty + g.wing2.y)}`;
      const outerW = f(g.shaftWidth + g.outlineWidth * 2);
      const innerW = f(g.shaftWidth);
      underHeadline.push(
        shadowDef +
          `<g filter="url(#arrow-shadow)" fill="none" stroke-linecap="round" stroke-linejoin="round">` +
          `<path d="${shaftD}" stroke="${strokeCol}" stroke-width="${outerW}" />` +
          `<path d="${chevD}" stroke="${strokeCol}" stroke-width="${outerW}" />` +
          `<path d="${shaftD}" stroke="${fillCol}" stroke-width="${innerW}" />` +
          `<path d="${chevD}" stroke="${fillCol}" stroke-width="${innerW}" />` +
          `</g>`
      );
    } else {
      const shaftD = `M ${f(tx + g.p0.x)} ${f(ty + g.p0.y)} Q ${f(tx + g.c1.x)} ${f(ty + g.c1.y)} ${f(tx + g.shaftEnd.x)} ${f(ty + g.shaftEnd.y)}`;
      const headPts = `${f(tx + g.p1.x)},${f(ty + g.p1.y)} ${f(tx + g.wing1.x)},${f(ty + g.wing1.y)} ${f(tx + g.wing2.x)},${f(ty + g.wing2.y)}`;
      const outerW = f(g.shaftWidth + g.outlineWidth * 2);
      const innerW = f(g.shaftWidth);
      underHeadline.push(
        shadowDef +
          `<g filter="url(#arrow-shadow)" stroke-linecap="round" stroke-linejoin="round">` +
          `<path d="${shaftD}" fill="none" stroke="${strokeCol}" stroke-width="${outerW}" />` +
          `<polygon points="${headPts}" fill="${strokeCol}" stroke="${strokeCol}" stroke-width="${f(g.outlineWidth * 2)}" />` +
          `<path d="${shaftD}" fill="none" stroke="${fillCol}" stroke-width="${innerW}" />` +
          `<polygon points="${headPts}" fill="${fillCol}" stroke="${fillCol}" stroke-width="1" />` +
          `</g>`
      );
    }
    return { underHeadline, overHeadline };
  }

  const legacyStroke = /^#[0-9a-fA-F]{6}$/.test(calloutLayer.stroke ?? '')
    ? calloutLayer.stroke!
    : '#EF4444';
  const legacyFill = /^#[0-9a-fA-F]{6}$/.test(calloutLayer.fill ?? '')
    ? calloutLayer.fill!
    : legacyStroke;
  if (calloutLayer.calloutStyle === 'circle-highlight') {
    const cx = tx + tw / 2;
    const cy = ty + th / 2;
    overHeadline.push(
      `<ellipse cx="${cx}" cy="${cy}" rx="${tw / 2}" ry="${th / 2}" fill="none" stroke="#000000" stroke-width="18" />` +
        `<ellipse cx="${cx}" cy="${cy}" rx="${tw / 2}" ry="${th / 2}" fill="none" stroke="${legacyStroke}" stroke-width="10" />`
    );
  } else if (calloutLayer.calloutStyle === 'strikethrough') {
    const y1 = ty + th * 0.25;
    const y2 = ty + th * 0.75;
    overHeadline.push(
      `<line x1="${tx}" y1="${y2}" x2="${tx + tw}" y2="${y1}" stroke="#000000" stroke-width="22" stroke-linecap="round" />` +
        `<line x1="${tx}" y1="${y2}" x2="${tx + tw}" y2="${y1}" stroke="${legacyStroke}" stroke-width="12" stroke-linecap="round" />`
    );
  } else if (calloutLayer.calloutStyle === 'marker-box') {
    overHeadline.push(
      `<rect x="${tx}" y="${ty}" width="${tw}" height="${th}" rx="12" fill="${legacyFill}" fill-opacity="0.22" stroke="${legacyStroke}" stroke-width="8" />`
    );
  } else {
    const x1 = tx + 12;
    const y1 = ty + th * 0.5;
    const x2 = tx + tw - 28;
    const y2 = ty + th * 0.5;
    overHeadline.push(
      `<line x1="${x1}" y1="${y1}" x2="${x2}" y2="${y2}" stroke="#000000" stroke-width="24" stroke-linecap="round" />` +
        `<polygon points="${x2 - 22},${y2 - 34} ${tx + tw},${y2} ${x2 - 22},${y2 + 34}" fill="#000000" />` +
        `<line x1="${x1}" y1="${y1}" x2="${x2}" y2="${y2}" stroke="${legacyStroke}" stroke-width="14" stroke-linecap="round" />` +
        `<polygon points="${x2 - 18},${y2 - 26} ${tx + tw - 6},${y2} ${x2 - 18},${y2 + 26}" fill="${legacyStroke}" />`
    );
  }
  return { underHeadline, overHeadline };
}

function buildScrimSvgParts(doc: CanvasDocument): string[] {
  const scrimLayer = doc.layers.find(
    l => (l as { id?: string }).id === 'adaptive-scrim'
  ) as { scrimConfig?: ScrimSpec } | undefined;
  if (!scrimLayer?.scrimConfig) return [];

  const sc = scrimLayer.scrimConfig;
  const safeColor = /^#[0-9a-fA-F]{6}$/.test(sc.color) ? sc.color : '#05070B';
  const covPct = Math.round(finiteNumOr(sc.coverage, 0.5, 0.2, 1) * 100);
  const safeOpacity = finiteNumOr(sc.opacity, 0.72, 0, 1);
  const coords =
    sc.direction === 'left'
      ? 'x1="0%" y1="0%" x2="100%" y2="0%"'
      : sc.direction === 'right'
        ? 'x1="100%" y1="0%" x2="0%" y2="0%"'
        : sc.direction === 'top'
          ? 'x1="0%" y1="0%" x2="0%" y2="100%"'
          : 'x1="0%" y1="100%" x2="0%" y2="0%"';
  const stopXml = SCRIM_EASING_STOPS.map(
    ([u, a]) =>
      `<stop offset="${(covPct * u).toFixed(1)}%" stop-color="${safeColor}" stop-opacity="${(safeOpacity * a).toFixed(3)}" />`
  ).join('');
  const parts: string[] = [
    `<defs><linearGradient id="scrim" ${coords}>` +
      stopXml +
      `</linearGradient></defs>` +
      `<rect x="0" y="0" width="${CANVAS_WIDTH}" height="${CANVAS_HEIGHT}" fill="url(#scrim)" />`,
  ];

  // Optional solid top header bar directly above scrim and beneath headline
  const headerLayer = doc.layers.find(
    l =>
      (l as { id?: string; visible?: boolean }).id === 'header-bar' &&
      (l as { visible?: boolean }).visible !== false
  ) as { headerBarConfig?: HeaderBarConfig } | undefined;
  if (headerLayer?.headerBarConfig) {
    const hb = headerLayer.headerBarConfig;
    const hColor = HEX_COLOR_RE.test(hb.color ?? '') ? hb.color : '#090D16';
    const hHeight = Math.round(finiteNumOr(hb.height, 224, 110, 320));
    const accentLine =
      hb.accentLineColor && HEX_COLOR_RE.test(hb.accentLineColor)
        ? hb.accentLineColor
        : null;
    parts.push(
      `<defs><linearGradient id="hb-shadow" x1="0" y1="0" x2="0" y2="1">` +
        `<stop offset="0%" stop-color="#000000" stop-opacity="0.55" />` +
        `<stop offset="100%" stop-color="#000000" stop-opacity="0" />` +
        `</linearGradient></defs>` +
        `<rect x="0" y="0" width="${CANVAS_WIDTH}" height="${hHeight}" fill="${hColor}" />` +
        `<rect x="0" y="${hHeight}" width="${CANVAS_WIDTH}" height="28" fill="url(#hb-shadow)" />` +
        (accentLine
          ? `<rect x="0" y="${hHeight - 4}" width="${CANVAS_WIDTH}" height="4" fill="${accentLine}" />`
          : '')
    );
  }

  return parts;
}

function buildHeadlineSvgParts(
  doc: CanvasDocument,
  textureBase64ByLayerId?: Record<string, string>,
  customFontPathsByAlias?: Record<string, string>
): string[] {
  const customMetricsCache = customFontPathsByAlias
    ? new Map<string, ParsedTtfMetrics | null>()
    : undefined;
  const parts: string[] = [];
  const textLayer = doc.layers.find(
    l => (l as { id?: string }).id === 'headline-text'
  ) as
    | {
        id?: string;
        visible?: boolean;
        content?: string;
        fontFamily?: string;
        fontSize?: number;
        fontWeight?: number;
        fontStyle?: 'normal' | 'italic';
        fill?: string;
        fillGradient?: TextFillGradient;
        fillTexture?: unknown;
        stroke?: string;
        strokeWidth?: number;
        letterSpacing?: number;
        lineHeight?: number;
        textAlign?: 'left' | 'center' | 'right';
        backgroundColor?: string;
        backgroundPadding?: number;
        hardShadow?: { offsetX: number; offsetY: number; color: string } | null;
        extrude3d?: TextExtrude3d | null;
        slabFit?: boolean;
        liftShadow?: boolean;
        theme?: ThumbnailThemeMode;
        accentDecoration?: HeadlineAccentDecoration;
        accentDecorationColor?: string;
        backingCard?: BackingCardConfig | null;
        styleRuns?: TextStyleRunSpec[];
        transform?: BoxRect & { rotation?: number };
      }
    | undefined;

  // Headline text (resvg 0.34-safe word-by-word layout with styleRuns, per-run weight/italic, 3D extrusion, tight word pills, rotation, skewX italic, and lift shadow)
  if (
    textLayer?.visible !== false &&
    textLayer?.content &&
    textLayer.transform
  ) {
    const t = textLayer.transform;
    const tx = finiteNum(t.x);
    const ty = finiteNum(t.y);
    const tw = finiteNum(t.width);
    const th = finiteNum(t.height);
    if (
      tx !== null &&
      ty !== null &&
      tw !== null &&
      th !== null &&
      tw > 0 &&
      th > 0
    ) {
      const fontFamily = textLayer.fontFamily || 'Anton';
      const fontSize = finiteNumOr(textLayer.fontSize, 108, 40, 220);
      const fontWeight = finiteNumOr(
        textLayer.fontWeight,
        fontFamily === 'Montserrat' ? 900 : 400,
        400,
        900
      );
      const baseFill = /^#[0-9a-fA-F]{6}$/.test(textLayer.fill ?? '')
        ? textLayer.fill!
        : '#FACC15';
      const baseGradient =
        textLayer.fillGradient &&
        HEX_COLOR_RE.test(textLayer.fillGradient.top ?? '') &&
        HEX_COLOR_RE.test(textLayer.fillGradient.bottom ?? '')
          ? textLayer.fillGradient
          : undefined;
      const baseStroke = /^#[0-9a-fA-F]{6}$/.test(textLayer.stroke ?? '')
        ? textLayer.stroke!
        : '#0A0A0A';
      const strokeWidth = finiteNumOr(textLayer.strokeWidth, 10, 0, 16);
      const letterSpacing = finiteNumOr(textLayer.letterSpacing, -1, -8, 12);
      const lineHeightRatio = finiteNumOr(
        textLayer.lineHeight,
        0.88,
        0.8,
        1.35
      );
      const align = textLayer.textAlign ?? 'left';
      const rawContent = textLayer.content;
      const runs = Array.isArray(textLayer.styleRuns)
        ? textLayer.styleRuns
        : [];
      const rotation = finiteNumOr(t.rotation, 0, -25, 25);
      const isItalic = textLayer.fontStyle === 'italic';
      const hasLiftShadow = Boolean(textLayer.liftShadow);
      const shadow = textLayer.hardShadow;
      const extrude =
        textLayer.extrude3d &&
        typeof textLayer.extrude3d.depth === 'number' &&
        textLayer.extrude3d.depth > 0
          ? {
              depth: Math.round(
                finiteNumOr(textLayer.extrude3d.depth, 18, 1, 24)
              ),
              dx: finiteNumOr(textLayer.extrude3d.dx, 0.55, -6, 6),
              dy: finiteNumOr(textLayer.extrude3d.dy, 0.85, -6, 6),
              color:
                textLayer.extrude3d.color &&
                HEX_COLOR_RE.test(textLayer.extrude3d.color)
                  ? textLayer.extrude3d.color
                  : undefined,
            }
          : null;
      const shadowOffsetX = shadow
        ? finiteNumOr(shadow.offsetX, 0, -64, 64)
        : 0;
      const shadowOffsetY = shadow
        ? finiteNumOr(shadow.offsetY, 0, -64, 64)
        : 0;

      if (hasLiftShadow) {
        parts.push(
          `<defs><filter id="lift-shadow" filterUnits="userSpaceOnUse" x="0" y="0" width="${CANVAS_WIDTH}" height="${CANVAS_HEIGHT}">` +
            `<feGaussianBlur in="SourceAlpha" stdDeviation="4" result="blurTight" />` +
            `<feOffset in="blurTight" dx="0" dy="4" result="offTight" />` +
            `<feFlood flood-color="#000000" flood-opacity="0.78" result="colTight" />` +
            `<feComposite in="colTight" in2="offTight" operator="in" result="shTight" />` +
            `<feGaussianBlur in="SourceAlpha" stdDeviation="16" result="blurWide" />` +
            `<feOffset in="blurWide" dx="0" dy="10" result="offWide" />` +
            `<feFlood flood-color="#000000" flood-opacity="0.62" result="colWide" />` +
            `<feComposite in="colWide" in2="offWide" operator="in" result="shWide" />` +
            `<feMerge><feMergeNode in="shWide" /><feMergeNode in="shTight" /><feMergeNode in="SourceGraphic" /></feMerge>` +
            `</filter></defs>`
        );
      }

      const maxChars = resolveHeadlineMaxChars(tw);
      const wrappedLines = wrapHeadlineLines(rawContent, maxChars);

      // Map each wrapped word sequentially back to UTF-16 indices inside rawContent
      interface LaidOutWord {
        word: string;
        fill: string;
        fillGradient?: TextFillGradient | undefined;
        stroke: string;
        fontSize: number;
        fontWeight: number;
        isItalic: boolean;
        strokeWidth: number;
        width: number;
        x: number;
        highlightBg?: string | undefined;
        highlightPadX: number;
        highlightPadY: number;
        highlightRadius: number;
      }

      const matchRun = (
        start: number,
        end: number
      ): TextStyleRunSpec | undefined =>
        runs.find(r => r.start <= start && r.end >= end) ??
        runs.find(r => r.start < end && r.end > start);

      let searchCursor = 0;
      const linesTokens = wrappedLines.map(line => {
        const words = line.split(/\s+/).filter(Boolean);
        return words.map(word => {
          const foundIdx = rawContent.indexOf(word, searchCursor);
          const start = foundIdx >= 0 ? foundIdx : searchCursor;
          const end = start + word.length;
          if (foundIdx >= 0) searchCursor = end;
          const run = matchRun(start, end);
          const scale = finiteNumOr(run?.fontScale, 1, 0.7, 1.5);
          const wordFontSize = Math.round(fontSize * scale);
          const wordFontWeight = finiteNumOr(
            run?.fontWeight,
            fontWeight,
            400,
            900
          );
          const wordItalic = run?.fontStyle
            ? run.fontStyle === 'italic'
            : isItalic;
          const wordFill =
            run?.fill && HEX_COLOR_RE.test(run.fill) ? run.fill : baseFill;
          const runGradient =
            run?.fillGradient &&
            HEX_COLOR_RE.test(run.fillGradient.top ?? '') &&
            HEX_COLOR_RE.test(run.fillGradient.bottom ?? '')
              ? run.fillGradient
              : run?.fill
                ? undefined
                : baseGradient;
          const wordStroke =
            run?.strokeColor && HEX_COLOR_RE.test(run.strokeColor)
              ? run.strokeColor
              : baseStroke;
          const hasPill = Boolean(
            run?.highlightBg && HEX_COLOR_RE.test(run.highlightBg)
          );
          const padX = hasPill ? finiteNumOr(run?.highlightPadX, 16, 4, 40) : 0;
          const padY = hasPill ? finiteNumOr(run?.highlightPadY, 8, 2, 24) : 0;
          const radius = hasPill
            ? finiteNumOr(run?.highlightRadius, 12, 0, 32)
            : 0;
          const width = measureBundledTextWidth(
            word,
            fontFamily,
            wordFontWeight,
            wordFontSize,
            letterSpacing,
            customFontPathsByAlias,
            customMetricsCache
          );
          return {
            word,
            fill: wordFill,
            ...(runGradient ? { fillGradient: runGradient } : {}),
            stroke: wordStroke,
            fontSize: wordFontSize,
            fontWeight: wordFontWeight,
            isItalic: wordItalic,
            strokeWidth:
              strokeWidth === 0
                ? 0
                : Math.max(2, Math.round(strokeWidth * Math.min(scale, 1.2))),
            width,
            x: 0,
            ...(hasPill ? { highlightBg: run!.highlightBg } : {}),
            highlightPadX: padX,
            highlightPadY: padY,
            highlightRadius: radius,
          } as LaidOutWord;
        });
      });

      const baseWordGap = Math.round(fontSize * 0.28);
      const useSlabFit = Boolean(textLayer.slabFit && linesTokens.length >= 2);
      const lineWordGaps = linesTokens.map(() => baseWordGap);

      const measureLineWidth = (tokens: LaidOutWord[], gap: number): number => {
        if (tokens.length === 0) return 0;
        let w = 0;
        tokens.forEach((tok, idx) => {
          w += tok.width + tok.highlightPadX * 2;
          if (idx < tokens.length - 1) w += gap;
        });
        return w;
      };

      const lineLetterScales = linesTokens.map(() => 1);
      const scaleLineTokens = (
        tokens: LaidOutWord[],
        factor: number,
        lineIdx: number
      ): void => {
        const nextGap = Math.max(
          1,
          Number((lineWordGaps[lineIdx]! * factor).toFixed(2))
        );
        lineWordGaps[lineIdx] = nextGap;
        lineLetterScales[lineIdx] = lineLetterScales[lineIdx]! * factor;
        tokens.forEach(tok => {
          tok.fontSize = Math.max(
            6,
            Number((tok.fontSize * factor).toFixed(2))
          );
          tok.strokeWidth =
            tok.strokeWidth === 0
              ? 0
              : Math.max(0.5, Number((tok.strokeWidth * factor).toFixed(2)));
          tok.highlightPadX = Math.round(tok.highlightPadX * factor);
          tok.highlightPadY = Math.round(tok.highlightPadY * factor);
          tok.width = measureBundledTextWidth(
            tok.word,
            fontFamily,
            tok.fontWeight,
            tok.fontSize,
            letterSpacing * lineLetterScales[lineIdx]!,
            customFontPathsByAlias,
            customMetricsCache
          );
        });
      };

      let fitScale = 1;
      if (useSlabFit) {
        linesTokens.forEach((tokens, lineIdx) => {
          const rawW = measureLineWidth(tokens, lineWordGaps[lineIdx]!);
          if (rawW <= 0) return;
          const lineScale = Math.min(2.15, Math.max(0.72, (tw * 0.96) / rawW));
          if (Math.abs(lineScale - 1) > 0.02) {
            scaleLineTokens(tokens, lineScale, lineIdx);
          }
        });
        const maxStackH = th * 0.96;
        const estH = linesTokens.reduce((sum, tokens) => {
          const maxTok = Math.max(fontSize, ...tokens.map(tok => tok.fontSize));
          return sum + Math.round(maxTok * lineHeightRatio);
        }, 0);
        if (estH > maxStackH && estH > 0) {
          const vScale = maxStackH / estH;
          linesTokens.forEach((tokens, lineIdx) => {
            scaleLineTokens(tokens, vScale, lineIdx);
          });
        }
      } else {
        const lineWidths = linesTokens.map((tokens, lineIdx) =>
          measureLineWidth(tokens, lineWordGaps[lineIdx]!)
        );
        const widestLine = Math.max(0, ...lineWidths);
        fitScale = widestLine > tw ? Math.max(0.05, tw / widestLine) : 1;
        if (fitScale < 1) {
          linesTokens.forEach((tokens, lineIdx) => {
            scaleLineTokens(tokens, fitScale, lineIdx);
          });
        }
      }

      const finalLineWidths = linesTokens.map((tokens, lineIdx) =>
        measureLineWidth(tokens, lineWordGaps[lineIdx]!)
      );
      const maxFinalLineW = Math.max(0, ...finalLineWidths);

      linesTokens.forEach((tokens, lineIdx) => {
        const lw = finalLineWidths[lineIdx] ?? 0;
        let cursorX =
          align === 'center'
            ? tx + (tw - lw) / 2
            : align === 'right'
              ? tx + tw - lw
              : tx;
        const gap = lineWordGaps[lineIdx]!;
        tokens.forEach(tok => {
          tok.x = cursorX + tok.highlightPadX;
          cursorX += tok.width + tok.highlightPadX * 2 + gap;
        });
      });

      const lineMaxSizes = linesTokens.map(tokens =>
        useSlabFit
          ? Math.max(6, ...tokens.map(tok => tok.fontSize))
          : Math.max(fontSize * fitScale, ...tokens.map(tok => tok.fontSize))
      );
      const lineSteps = lineMaxSizes.map(sz =>
        Math.round(sz * lineHeightRatio)
      );
      const blockHeight = lineSteps.reduce((sum, s) => sum + s, 0);
      const firstLineTop = ty + (th - blockHeight) / 2;
      const lineBaseYs: number[] = [];
      let yCursor = firstLineTop;
      lineMaxSizes.forEach((sz, idx) => {
        lineBaseYs.push(Math.round(yCursor + sz * 0.84));
        yCursor += lineSteps[idx]!;
      });
      const firstBaselineY = lineBaseYs[0] ?? Math.round(ty + fontSize * 0.84);

      // Build vertical linearGradient defs (explicit + subtle surface lighting sheen on display text)
      const gradientDefs: string[] = [];
      const resolvedGradients = new Map<string, TextFillGradient>();
      linesTokens.forEach((tokens, lineIdx) => {
        const baseY = lineBaseYs[lineIdx]!;
        tokens.forEach((tok, tokIdx) => {
          const surfaceGrad =
            !tok.fillGradient && !tok.highlightBg && tok.fontSize >= 56
              ? subtleSurfaceGradient(tok.fill)
              : null;
          const activeTokGrad = tok.fillGradient ?? surfaceGrad;
          if (!activeTokGrad) return;
          const key = `${lineIdx}-${tokIdx}`;
          resolvedGradients.set(key, activeTokGrad);
          const y1 = (baseY - tok.fontSize * 0.84).toFixed(1);
          const y2 = (baseY + tok.fontSize * 0.08).toFixed(1);
          gradientDefs.push(
            `<linearGradient id="tg-${key}" gradientUnits="userSpaceOnUse" x1="0" y1="${y1}" x2="0" y2="${y2}">` +
              `<stop offset="0%" stop-color="${activeTokGrad.top}" />` +
              `<stop offset="100%" stop-color="${activeTokGrad.bottom}" />` +
              `</linearGradient>`
          );
        });
      });
      if (gradientDefs.length > 0) {
        parts.push(`<defs>${gradientDefs.join('')}</defs>`);
      }

      // Optional Wave 3C-2 texture-masked pattern def (inline base64 PNG, userSpaceOnUse)
      const parsedTex = textLayer.fillTexture
        ? TextFillTextureSchema.safeParse(textLayer.fillTexture)
        : null;
      const safeLayerId = (textLayer.id ?? 'headline-text').replace(
        /[^a-zA-Z0-9_-]/g,
        ''
      );
      const texBase64 =
        parsedTex?.success && textureBase64ByLayerId
          ? textureBase64ByLayerId[textLayer.id ?? 'headline-text']
          : undefined;
      const texPatternId = texBase64
        ? `tex-${safeLayerId || 'headline'}`
        : null;
      if (texPatternId && texBase64 && parsedTex?.success) {
        const texScale = finiteNumOr(
          parsedTex.data.scale,
          1,
          TEXTURE_SCALE_MIN,
          TEXTURE_SCALE_MAX
        );
        const tileSize = Math.max(
          32,
          Math.round(BUILTIN_TEXTURE_SIZE * texScale)
        );
        parts.push(
          `<defs><pattern id="${texPatternId}" patternUnits="userSpaceOnUse" patternContentUnits="userSpaceOnUse" ` +
            `x="${tx.toFixed(1)}" y="${ty.toFixed(1)}" width="${tileSize}" height="${tileSize}">` +
            `<image href="data:image/png;base64,${texBase64}" width="${tileSize}" height="${tileSize}" preserveAspectRatio="xMidYMid slice" />` +
            `</pattern></defs>`
        );
      }

      // Photoshop anti-flat inner bevel (crisp top catch-light + subtle bottom inner shadow; resvg 0.34 safe)
      const useBevelSurface =
        fontSize >= 64 &&
        !textLayer.backgroundColor &&
        hexRelativeLuminance(baseFill) >= 0.12;
      if (useBevelSurface) {
        parts.push(
          `<defs><filter id="bevel-surface" filterUnits="userSpaceOnUse" x="0" y="0" width="${CANVAS_WIDTH}" height="${CANVAS_HEIGHT}">` +
            `<feOffset in="SourceAlpha" dx="0" dy="2.5" result="bDown" />` +
            `<feComposite in="SourceAlpha" in2="bDown" operator="out" result="bTopRim" />` +
            `<feGaussianBlur in="bTopRim" stdDeviation="0.6" result="bTopSoft" />` +
            `<feFlood flood-color="#FFFFFF" flood-opacity="0.48" result="bWhite" />` +
            `<feComposite in="bWhite" in2="bTopSoft" operator="in" result="bTopHi" />` +
            `<feComposite in="bTopHi" in2="SourceAlpha" operator="in" result="bTopClip" />` +
            `<feBlend in="bTopClip" in2="SourceGraphic" mode="screen" result="bTopLit" />` +
            `<feOffset in="SourceAlpha" dx="0" dy="-3.5" result="bUp" />` +
            `<feComposite in="SourceAlpha" in2="bUp" operator="out" result="bBotRim" />` +
            `<feGaussianBlur in="bBotRim" stdDeviation="2.5" result="bBotSoft" />` +
            `<feFlood flood-color="#000000" flood-opacity="0.26" result="bDark" />` +
            `<feComposite in="bDark" in2="bBotSoft" operator="in" result="bBotSh" />` +
            `<feComposite in="bBotSh" in2="SourceAlpha" operator="in" result="bBotClip" />` +
            `<feBlend in="bBotClip" in2="bTopLit" mode="multiply" />` +
            `</filter></defs>`
        );
      }

      // Soft ambient backlight bloom behind text (skipped on light mode so white canvas stays crisp)
      if (
        textLayer.theme !== 'light' &&
        (hasLiftShadow || extrude) &&
        !textLayer.backgroundColor &&
        maxFinalLineW > 0
      ) {
        let bloomColor = baseGradient?.bottom ?? baseFill;
        if (hexRelativeLuminance(bloomColor) > 0.85) {
          const accentedTok = linesTokens
            .flat()
            .find(
              tok => !tok.highlightBg && hexRelativeLuminance(tok.fill) <= 0.85
            );
          bloomColor =
            accentedTok?.fillGradient?.bottom ?? accentedTok?.fill ?? '#38BDF8';
        }
        if (HEX_COLOR_RE.test(bloomColor)) {
          const bloomCx =
            align === 'center'
              ? tx + tw / 2
              : align === 'right'
                ? tx + tw - maxFinalLineW / 2
                : tx + maxFinalLineW / 2;
          const bloomCy = firstLineTop + blockHeight / 2;
          const bloomRx = Math.max(180, maxFinalLineW * 0.72);
          const bloomRy = Math.max(110, blockHeight * 0.92);
          parts.push(
            `<defs><radialGradient id="text-bloom" cx="50%" cy="50%" r="50%">` +
              `<stop offset="0%" stop-color="${bloomColor}" stop-opacity="0.20" />` +
              `<stop offset="55%" stop-color="${bloomColor}" stop-opacity="0.08" />` +
              `<stop offset="100%" stop-color="${bloomColor}" stop-opacity="0" />` +
              `</radialGradient></defs>` +
              `<ellipse cx="${bloomCx.toFixed(1)}" cy="${bloomCy.toFixed(1)}" rx="${bloomRx.toFixed(1)}" ry="${bloomRy.toFixed(1)}" fill="url(#text-bloom)" />`
          );
        }
      }

      const cx = tx + tw / 2;
      const cy = ty + th / 2;
      const transforms: string[] = [];
      if (rotation !== 0) {
        transforms.push(
          `rotate(${rotation} ${cx.toFixed(1)} ${cy.toFixed(1)})`
        );
      }
      if (isItalic) {
        transforms.push(
          `translate(${cx.toFixed(1)} ${cy.toFixed(1)}) skewX(-8) translate(${(-cx).toFixed(1)} ${(-cy).toFixed(1)})`
        );
      }
      if (transforms.length > 0) {
        parts.push(`<g transform="${transforms.join(' ')}">`);
      }

      const wordSkewAttr = (tok: LaidOutWord, baseY: number): string => {
        if (tok.isItalic === isItalic) return '';
        const skewDeg = tok.isItalic ? -8 : 8;
        const wcx = tok.x + tok.width / 2;
        const wcy = baseY - tok.fontSize * 0.35;
        return ` transform="translate(${wcx.toFixed(1)} ${wcy.toFixed(1)}) skewX(${skewDeg}) translate(${(-wcx).toFixed(1)} ${(-wcy).toFixed(1)})"`;
      };

      // Pass 0-card: Optional dark editorial rounded backing card snugly hugging laid-out headline
      if (textLayer.backingCard) {
        const bc = textLayer.backingCard;
        const bcColor = HEX_COLOR_RE.test(bc.color ?? '')
          ? bc.color
          : '#05070B';
        const bcOpacity = finiteNumOr(bc.opacity, 0.92, 0.2, 1);
        const bcRadius = Math.round(finiteNumOr(bc.radius, 24, 0, 48));
        const bcBorder = bc.borderColor || 'rgba(255,255,255,0.14)';
        let minX = Infinity;
        let maxX = -Infinity;
        let minY = Infinity;
        let maxY = -Infinity;
        linesTokens.forEach((tokens, lineIdx) => {
          const baseY = lineBaseYs[lineIdx]!;
          tokens.forEach(tok => {
            minX = Math.min(minX, tok.x - tok.highlightPadX);
            maxX = Math.max(maxX, tok.x + tok.width + tok.highlightPadX);
            minY = Math.min(minY, baseY - tok.fontSize * 0.86);
            maxY = Math.max(maxY, baseY + tok.fontSize * 0.14);
          });
        });
        if (Number.isFinite(minX) && Number.isFinite(maxX)) {
          const padX = 24;
          const padY = 16;
          const rxX = Math.max(8, minX - padX);
          const rxY = Math.max(8, minY - padY);
          const rxW = Math.min(CANVAS_WIDTH - 16, maxX + padX - rxX);
          const rxH = Math.min(CANVAS_HEIGHT - 16, maxY + padY - rxY);
          parts.push(
            `<defs><filter id="hl-card-shadow" filterUnits="userSpaceOnUse" x="0" y="0" width="${CANVAS_WIDTH}" height="${CANVAS_HEIGHT}">` +
              `<feGaussianBlur in="SourceAlpha" stdDeviation="12" result="cb" />` +
              `<feOffset in="cb" dx="0" dy="8" result="co" />` +
              `<feFlood flood-color="#000000" flood-opacity="0.72" result="cc" />` +
              `<feComposite in="cc" in2="co" operator="in" result="cs" />` +
              `<feMerge><feMergeNode in="cs" /><feMergeNode in="SourceGraphic" /></feMerge>` +
              `</filter></defs>` +
              `<g filter="url(#hl-card-shadow)">` +
              `<rect x="${rxX.toFixed(1)}" y="${rxY.toFixed(1)}" width="${rxW.toFixed(1)}" height="${rxH.toFixed(1)}" rx="${bcRadius}" fill="${bcColor}" fill-opacity="${bcOpacity.toFixed(2)}" stroke="${escapeXml(bcBorder)}" stroke-width="1.5" />` +
              `</g>`
          );
        }
      }

      // Pass 0a: Optional legacy layer-level banner (tight-hugging measured width, opaque)
      if (
        textLayer.backgroundColor &&
        HEX_COLOR_RE.test(textLayer.backgroundColor) &&
        maxFinalLineW > 0
      ) {
        const pad = finiteNumOr(textLayer.backgroundPadding, 14, 0, 64);
        const boxW = Math.min(CANVAS_WIDTH - 24, maxFinalLineW + pad * 2);
        const boxX =
          align === 'center'
            ? tx + (tw - boxW) / 2
            : align === 'right'
              ? tx + tw - boxW + pad
              : Math.max(12, tx - pad);
        const boxH = blockHeight + pad * 2;
        const boxY = Math.max(
          12,
          firstBaselineY - lineMaxSizes[0]! * 0.88 - pad
        );
        parts.push(
          `<rect x="${Math.max(12, Math.min(CANVAS_WIDTH - 12 - boxW, boxX)).toFixed(1)}" y="${boxY.toFixed(1)}" width="${boxW.toFixed(1)}" height="${boxH.toFixed(1)}" rx="12" fill="${textLayer.backgroundColor}" fill-opacity="1" />`
        );
      }

      // Pass 0b: Tight per-word rounded highlight pills (opaque for WCAG contrast)
      linesTokens.forEach((tokens, lineIdx) => {
        const baseY = lineBaseYs[lineIdx]!;
        tokens.forEach(tok => {
          if (!tok.highlightBg) return;
          const pillX = tok.x - tok.highlightPadX;
          const pillW = tok.width + tok.highlightPadX * 2;
          const pillTop = baseY - tok.fontSize * 0.88 - tok.highlightPadY;
          const pillH = tok.fontSize * 1.04 + tok.highlightPadY * 2;
          parts.push(
            `<rect x="${pillX.toFixed(1)}" y="${pillTop.toFixed(1)}" width="${pillW.toFixed(1)}" height="${pillH.toFixed(1)}" rx="${tok.highlightRadius}" fill="${tok.highlightBg}" fill-opacity="1" />`
          );
        });
      });

      const escFamily = escapeXml(fontFamily);
      const letterAttrForLine = (lineIdx: number): string =>
        letterSpacing !== 0
          ? ` letter-spacing="${(letterSpacing * (lineLetterScales[lineIdx] ?? fitScale)).toFixed(2)}"`
          : '';

      // Pass 1a: Optional soft ambient lift shadow (canvas-sized userSpaceOnUse filter)
      if (hasLiftShadow) {
        parts.push(`<g filter="url(#lift-shadow)">`);
        linesTokens.forEach((tokens, lineIdx) => {
          const baseY = lineBaseYs[lineIdx]!;
          const safeLetterAttr = letterAttrForLine(lineIdx);
          tokens.forEach(tok => {
            const strokeAttrs =
              tok.strokeWidth > 0
                ? `stroke="#000000" stroke-width="${tok.strokeWidth * 2}" stroke-linejoin="round" stroke-linecap="round"`
                : `stroke="none"`;
            const sizeScale = Math.max(
              0.45,
              Math.min(1.25, tok.fontSize / 150)
            );
            const extrudeX = extrude
              ? extrude.depth * extrude.dx * sizeScale
              : 0;
            const extrudeY = extrude
              ? extrude.depth * extrude.dy * sizeScale
              : 0;
            parts.push(
              `<text x="${(tok.x + extrudeX).toFixed(1)}" y="${(baseY + extrudeY).toFixed(1)}"${wordSkewAttr(tok, baseY)} text-anchor="start" ` +
                `font-family="${escFamily}" font-size="${tok.fontSize}" font-weight="${tok.fontWeight}"${safeLetterAttr} ` +
                `fill="#000000" ${strokeAttrs}>${escapeXml(tok.word)}</text>`
            );
          });
        });
        parts.push(`</g>`);
      }

      // Pass 1b: Optional hard sticker drop shadow behind stroke
      if (shadow && HEX_COLOR_RE.test(shadow.color)) {
        linesTokens.forEach((tokens, lineIdx) => {
          const baseY = lineBaseYs[lineIdx]!;
          const safeLetterAttr = letterAttrForLine(lineIdx);
          tokens.forEach(tok => {
            const strokeAttrs =
              tok.strokeWidth > 0
                ? `stroke="${shadow.color}" stroke-width="${tok.strokeWidth * 2}" stroke-linejoin="round" stroke-linecap="round"`
                : `stroke="none"`;
            parts.push(
              `<text x="${(tok.x + shadowOffsetX).toFixed(1)}" y="${baseY + shadowOffsetY}"${wordSkewAttr(tok, baseY)} text-anchor="start" ` +
                `font-family="${escFamily}" font-size="${tok.fontSize}" font-weight="${tok.fontWeight}"${safeLetterAttr} ` +
                `fill="${shadow.color}" ${strokeAttrs}>${escapeXml(tok.word)}</text>`
            );
          });
        });
      }

      // Pass 1c: Smooth font-proportional 3D stacked extrusion (zero stroke bloat, sharp 90° bevel)
      if (extrude) {
        linesTokens.forEach((tokens, lineIdx) => {
          const baseY = lineBaseYs[lineIdx]!;
          const safeLetterAttr = letterAttrForLine(lineIdx);
          tokens.forEach(tok => {
            const sizeScale = Math.max(
              0.45,
              Math.min(1.25, tok.fontSize / 150)
            );
            const baseFor3d = tok.fillGradient?.bottom ?? tok.fill;
            const skew = wordSkewAttr(tok, baseY);
            const totalDx = extrude.depth * extrude.dx * sizeScale;
            const totalDy = extrude.depth * extrude.dy * sizeScale;
            const totalLen = Math.hypot(totalDx, totalDy);
            const renderSteps = Math.max(
              extrude.depth,
              Math.min(72, Math.ceil(totalLen / 0.45))
            );
            for (let step = renderSteps; step >= 1; step -= 1) {
              const frac = step / renderSteps;
              const ex = tok.x + totalDx * frac;
              const ey = baseY + totalDy * frac;
              const stepCol = extrudeStepColor(
                baseFor3d,
                step,
                renderSteps,
                extrude.color
              );
              parts.push(
                `<text x="${ex.toFixed(1)}" y="${ey.toFixed(1)}"${skew} text-anchor="start" ` +
                  `font-family="${escFamily}" font-size="${tok.fontSize}" font-weight="${tok.fontWeight}"${safeLetterAttr} ` +
                  `fill="${stepCol}" stroke="none">${escapeXml(tok.word)}</text>`
              );
            }
          });
        });
      }

      // Pass 2: Outer stroke (skipped entirely when strokeWidth === 0)
      linesTokens.forEach((tokens, lineIdx) => {
        const baseY = lineBaseYs[lineIdx]!;
        const safeLetterAttr = letterAttrForLine(lineIdx);
        tokens.forEach(tok => {
          if (tok.strokeWidth <= 0) return;
          parts.push(
            `<text x="${tok.x.toFixed(1)}" y="${baseY}"${wordSkewAttr(tok, baseY)} text-anchor="start" ` +
              `font-family="${escFamily}" font-size="${tok.fontSize}" font-weight="${tok.fontWeight}"${safeLetterAttr} ` +
              `fill="none" stroke="${tok.stroke}" stroke-width="${tok.strokeWidth * 2}" ` +
              `stroke-linejoin="round" stroke-linecap="round">${escapeXml(tok.word)}</text>`
          );
        });
      });

      // Pass 3: Crisp foreground fill wrapped in anti-flat inner bevel when eligible
      if (useBevelSurface) {
        parts.push(`<g filter="url(#bevel-surface)">`);
      }
      linesTokens.forEach((tokens, lineIdx) => {
        const baseY = lineBaseYs[lineIdx]!;
        const safeLetterAttr = letterAttrForLine(lineIdx);
        tokens.forEach((tok, tokIdx) => {
          const key = `${lineIdx}-${tokIdx}`;
          const fillAttr = resolvedGradients.has(key)
            ? `url(#tg-${key})`
            : tok.fill;
          parts.push(
            `<text x="${tok.x.toFixed(1)}" y="${baseY}"${wordSkewAttr(tok, baseY)} text-anchor="start" ` +
              `font-family="${escFamily}" font-size="${tok.fontSize}" font-weight="${tok.fontWeight}"${safeLetterAttr} ` +
              `fill="${fillAttr}" stroke="none">${escapeXml(tok.word)}</text>`
          );
          // Two-layer defense: overlay texture pattern on top of solid/gradient base ink
          if (texPatternId) {
            parts.push(
              `<text x="${tok.x.toFixed(1)}" y="${baseY}"${wordSkewAttr(tok, baseY)} text-anchor="start" ` +
                `font-family="${escFamily}" font-size="${tok.fontSize}" font-weight="${tok.fontWeight}"${safeLetterAttr} ` +
                `fill="url(#${texPatternId})" stroke="none">${escapeXml(tok.word)}</text>`
            );
          }
        });
      });
      if (useBevelSurface) {
        parts.push(`</g>`);
      }

      // Pass 4: Optional tapered organic brush underline swoop beneath emphasized word or last line
      if (
        textLayer.accentDecoration === 'brush-underline' &&
        linesTokens.length > 0
      ) {
        const swoopColor =
          textLayer.accentDecorationColor &&
          HEX_COLOR_RE.test(textLayer.accentDecorationColor)
            ? textLayer.accentDecorationColor
            : '#10B981';
        const swoopDark = darkenHexColor(swoopColor, 0.7);
        const flatEmph = linesTokens
          .map((tokens, lineIdx) => ({
            lineIdx,
            tokens: tokens.filter(
              tok =>
                !tok.highlightBg &&
                (Boolean(tok.fillGradient) ||
                  tok.fill.toUpperCase() !== baseFill.toUpperCase())
            ),
          }))
          .filter(entry => entry.tokens.length > 0);
        const targetLineIdx =
          flatEmph.length > 0
            ? flatEmph[flatEmph.length - 1]!.lineIdx
            : linesTokens.length - 1;
        const targetTokens =
          flatEmph.length > 0
            ? flatEmph[flatEmph.length - 1]!.tokens
            : linesTokens[targetLineIdx]!;
        if (targetTokens.length > 0) {
          const sx1 = targetTokens[0]!.x - 6;
          const sx2 =
            targetTokens[targetTokens.length - 1]!.x +
            targetTokens[targetTokens.length - 1]!.width +
            10;
          const sy = lineBaseYs[targetLineIdx]! + 16;
          const span = Math.max(40, sx2 - sx1);
          const midX = sx1 + span * 0.48;
          const midY = sy - 7;
          const d = [
            `M ${sx1.toFixed(1)} ${(sy - 5).toFixed(1)}`,
            `Q ${midX.toFixed(1)} ${(midY - 7).toFixed(1)} ${sx2.toFixed(1)} ${(sy - 11).toFixed(1)}`,
            `Q ${(sx2 + 4).toFixed(1)} ${(sy - 8).toFixed(1)} ${(sx2 + 1).toFixed(1)} ${(sy - 5).toFixed(1)}`,
            `Q ${midX.toFixed(1)} ${(midY + 6).toFixed(1)} ${(sx1 + 2).toFixed(1)} ${(sy + 11).toFixed(1)}`,
            `Q ${(sx1 - 6).toFixed(1)} ${(sy + 4).toFixed(1)} ${sx1.toFixed(1)} ${(sy - 5).toFixed(1)}`,
            'Z',
          ].join(' ');
          parts.push(
            `<defs><linearGradient id="brush-swoop-grad" gradientUnits="userSpaceOnUse" x1="${sx1.toFixed(1)}" y1="0" x2="${sx2.toFixed(1)}" y2="0">` +
              `<stop offset="0%" stop-color="${swoopDark}" stop-opacity="0.96" />` +
              `<stop offset="72%" stop-color="${swoopColor}" stop-opacity="0.98" />` +
              `<stop offset="100%" stop-color="${swoopColor}" stop-opacity="0.58" />` +
              `</linearGradient></defs>` +
              `<path d="${d}" fill="url(#brush-swoop-grad)" />`
          );
        }
      }

      if (transforms.length > 0) {
        parts.push(`</g>`);
      }
    }
  }

  return parts;
}

function buildPostSubjectSvgParts(doc: CanvasDocument): string[] {
  const parts: string[] = [];

  // Optional compact proof/stat sub-badge pill directly beneath headline
  const subBadgeLayer = doc.layers.find(
    l =>
      (l as { id?: string; visible?: boolean }).id === 'sub-badge' &&
      (l as { visible?: boolean }).visible !== false
  ) as
    | {
        content?: string;
        fontFamily?: string;
        fontSize?: number;
        fontWeight?: number;
        fill?: string;
        stroke?: string;
        backgroundColor?: string;
        badgeStyle?: SubBadgeStyle;
        transform?: BoxRect;
      }
    | undefined;
  if (subBadgeLayer?.content && subBadgeLayer.transform) {
    const bt = subBadgeLayer.transform;
    const bx = finiteNum(bt.x);
    const by = finiteNum(bt.y);
    const bw = finiteNum(bt.width);
    const bh = finiteNum(bt.height);
    if (
      bx !== null &&
      by !== null &&
      bw !== null &&
      bh !== null &&
      bw > 0 &&
      bh > 0
    ) {
      const bFont = subBadgeLayer.fontFamily || 'Montserrat';
      const bSize = finiteNumOr(subBadgeLayer.fontSize, 28, 16, 48);
      const bWeight = finiteNumOr(subBadgeLayer.fontWeight, 700, 400, 900);
      const bStyle: SubBadgeStyle = subBadgeLayer.badgeStyle ?? 'pill';
      const bBg =
        subBadgeLayer.backgroundColor &&
        HEX_COLOR_RE.test(subBadgeLayer.backgroundColor)
          ? subBadgeLayer.backgroundColor
          : bStyle === 'editorial-card'
            ? '#0A0D14'
            : '#F43F5E';
      const bFill =
        subBadgeLayer.fill && HEX_COLOR_RE.test(subBadgeLayer.fill)
          ? subBadgeLayer.fill
          : '#FFFFFF';
      const bStroke =
        subBadgeLayer.stroke && HEX_COLOR_RE.test(subBadgeLayer.stroke)
          ? subBadgeLayer.stroke
          : '#F43F5E';
      const textCx = bx + bw / 2;
      const textCy = by + bh / 2;
      const textBaseY = Math.round(textCy + bSize * 0.35);
      const shadowDef =
        `<defs><filter id="badge-shadow" filterUnits="userSpaceOnUse" x="0" y="0" width="${CANVAS_WIDTH}" height="${CANVAS_HEIGHT}">` +
        `<feGaussianBlur in="SourceAlpha" stdDeviation="8" result="blur" />` +
        `<feOffset in="blur" dx="0" dy="4" result="off" />` +
        `<feFlood flood-color="#000000" flood-opacity="0.65" result="col" />` +
        `<feComposite in="col" in2="off" operator="in" result="sh" />` +
        `<feMerge><feMergeNode in="sh" /><feMergeNode in="SourceGraphic" /></feMerge>` +
        `</filter></defs>`;
      if (bStyle === 'jagged-brush') {
        const jaggedD = [
          `M ${(bx - 6).toFixed(1)} ${(by + 4).toFixed(1)}`,
          `L ${(bx + bw * 0.25).toFixed(1)} ${(by - 2).toFixed(1)}`,
          `L ${(bx + bw * 0.55).toFixed(1)} ${(by + 2).toFixed(1)}`,
          `L ${(bx + bw * 0.85).toFixed(1)} ${(by - 2).toFixed(1)}`,
          `L ${(bx + bw + 8).toFixed(1)} ${(by + 3).toFixed(1)}`,
          `L ${(bx + bw + 2).toFixed(1)} ${(by + bh * 0.38).toFixed(1)}`,
          `L ${(bx + bw + 9).toFixed(1)} ${(by + bh * 0.68).toFixed(1)}`,
          `L ${(bx + bw + 3).toFixed(1)} ${(by + bh - 1).toFixed(1)}`,
          `L ${(bx + bw * 0.72).toFixed(1)} ${(by + bh + 3).toFixed(1)}`,
          `L ${(bx + bw * 0.4).toFixed(1)} ${(by + bh - 2).toFixed(1)}`,
          `L ${(bx + bw * 0.12).toFixed(1)} ${(by + bh + 2).toFixed(1)}`,
          `L ${(bx - 8).toFixed(1)} ${(by + bh - 2).toFixed(1)}`,
          `L ${(bx - 2).toFixed(1)} ${(by + bh * 0.55).toFixed(1)}`,
          'Z',
        ].join(' ');
        parts.push(
          shadowDef +
            `<g transform="rotate(-1.5 ${textCx.toFixed(1)} ${textCy.toFixed(1)})">` +
            `<g filter="url(#badge-shadow)"><path d="${jaggedD}" fill="${bBg}" /></g>` +
            `<text x="${textCx.toFixed(1)}" y="${textBaseY}" text-anchor="middle" ` +
            `font-family="${escapeXml(bFont)}" font-size="${bSize}" font-weight="${bWeight}" ` +
            `fill="${bFill}" stroke="none">${escapeXml(subBadgeLayer.content)}</text>` +
            `</g>`
        );
      } else if (bStyle === 'editorial-card') {
        parts.push(
          shadowDef +
            `<g filter="url(#badge-shadow)">` +
            `<rect x="${bx.toFixed(1)}" y="${by.toFixed(1)}" width="${bw.toFixed(1)}" height="${bh.toFixed(1)}" rx="12" fill="${bBg}" fill-opacity="0.92" stroke="${bStroke}" stroke-width="2" />` +
            `</g>` +
            `<text x="${textCx.toFixed(1)}" y="${textBaseY}" text-anchor="middle" ` +
            `font-family="${escapeXml(bFont)}" font-size="${bSize}" font-weight="${bWeight}" ` +
            `fill="${bFill}" stroke="none">${escapeXml(subBadgeLayer.content)}</text>`
        );
      } else {
        parts.push(
          shadowDef +
            `<g filter="url(#badge-shadow)">` +
            `<rect x="${bx.toFixed(1)}" y="${by.toFixed(1)}" width="${bw.toFixed(1)}" height="${bh.toFixed(1)}" rx="12" fill="${bBg}" fill-opacity="1" />` +
            `</g>` +
            `<text x="${textCx.toFixed(1)}" y="${textBaseY}" text-anchor="middle" ` +
            `font-family="${escapeXml(bFont)}" font-size="${bSize}" font-weight="${bWeight}" ` +
            `fill="${bFill}" stroke="none">${escapeXml(subBadgeLayer.content)}</text>`
        );
      }
    }
  }

  // Legacy bold YouTube callout layer (arrow-bold / circle / strikethrough / marker-box)
  parts.push(...buildCalloutSvgParts(doc).overHeadline);

  // Optional trademark-safe Social Quote Callout Card (monogram avatar + circular check, NO X/Twitter marks)
  parts.push(...buildSocialCardSvgParts(doc));

  // Optional outer colored frame border (full-bleed square outer edge + rounded inner cutout)
  const frameLayer = doc.layers.find(
    l =>
      (l as { id?: string; visible?: boolean }).id === 'frame-border' &&
      (l as { visible?: boolean }).visible !== false
  ) as { frameBorderConfig?: FrameBorderConfig } | undefined;
  if (frameLayer?.frameBorderConfig) {
    const fb = frameLayer.frameBorderConfig;
    const fCol = HEX_COLOR_RE.test(fb.color ?? '') ? fb.color : '#F97316';
    const t = finiteNumOr(fb.thickness, 18, 6, 48);
    const r = finiteNumOr(fb.radius, 20, 0, 48);
    const w = CANVAS_WIDTH;
    const h = CANVAS_HEIGHT;
    const framePath = [
      `M 0 0 H ${w} V ${h} H 0 Z`,
      `M ${t + r} ${t}`,
      `H ${w - t - r}`,
      `Q ${w - t} ${t} ${w - t} ${t + r}`,
      `V ${h - t - r}`,
      `Q ${w - t} ${h - t} ${w - t - r} ${h - t}`,
      `H ${t + r}`,
      `Q ${t} ${h - t} ${t} ${h - t - r}`,
      `V ${t + r}`,
      `Q ${t} ${t} ${t + r} ${t} Z`,
    ].join(' ');
    parts.push(
      `<path d="${framePath}" fill="${fCol}" fill-rule="evenodd" />` +
        `<rect x="${t}" y="${t}" width="${w - t * 2}" height="${h - t * 2}" rx="${r}" fill="none" stroke="rgba(255,255,255,0.22)" stroke-width="1.5" />`
    );
  }

  return parts;
}

function wrapTextToWidth(
  text: string,
  fontFamily: string,
  fontWeight: number,
  fontSize: number,
  maxWidth: number,
  maxLines = 3
): string[] {
  const measure = (s: string) =>
    measureBundledTextWidth(s, fontFamily, fontWeight, fontSize, 0);
  const fitEllipsis = (str: string): string => {
    if (measure(str) <= maxWidth) return str;
    const chars = Array.from(str);
    let lo = 0;
    let hi = chars.length;
    while (lo < hi) {
      const mid = Math.ceil((lo + hi) / 2);
      const candidate = `${chars
        .slice(0, mid)
        .join('')
        .trimEnd()
        .replace(/[,;:\-–—]+$/, '')}…`;
      if (measure(candidate) <= maxWidth) {
        lo = mid;
      } else {
        hi = mid - 1;
      }
    }
    if (lo <= 0) return measure('…') <= maxWidth ? '…' : '';
    const prefix = chars
      .slice(0, lo)
      .join('')
      .trimEnd()
      .replace(/[,;:\-–—]+$/, '');
    return prefix.length > 0 ? `${prefix}…` : '…';
  };
  const splitLongToken = (token: string): string[] => {
    if (measure(token) <= maxWidth) return [token];
    const chunks: string[] = [];
    let part = '';
    for (const ch of token) {
      const next = part + ch;
      if (part && measure(next) > maxWidth) {
        chunks.push(part);
        part = ch;
      } else {
        part = next;
      }
    }
    if (part) chunks.push(part);
    return chunks;
  };

  const rawWords = text.trim().split(/\s+/).filter(Boolean);
  if (rawWords.length === 0) return [];
  const words: string[] = [];
  for (const rw of rawWords) {
    words.push(...splitLongToken(rw));
  }
  const allLines: string[] = [];
  let cur = words[0]!;
  for (let i = 1; i < words.length; i += 1) {
    const next = `${cur} ${words[i]}`;
    if (measure(next) <= maxWidth) {
      cur = next;
    } else {
      allLines.push(cur);
      cur = words[i]!;
    }
  }
  allLines.push(cur);
  if (allLines.length <= maxLines) return allLines;
  const kept = allLines.slice(0, maxLines - 1);
  const tail = allLines.slice(maxLines - 1).join(' ');
  kept.push(fitEllipsis(tail));
  return kept;
}

function buildSocialCardSvgParts(doc: CanvasDocument): string[] {
  const orderedIds = Array.isArray(doc.layerOrder) ? doc.layerOrder : [];
  const layerMap = new Map<string, unknown>();
  for (const l of doc.layers) {
    const id = (l as { id?: unknown })?.id;
    if (typeof id === 'string') layerMap.set(id, l);
  }
  const orderedLayers: unknown[] = [];
  const seen = new Set<string>();
  for (const id of orderedIds) {
    const l = layerMap.get(id);
    if (l && !seen.has(id)) {
      orderedLayers.push(l);
      seen.add(id);
    }
  }
  for (const l of doc.layers) {
    const id = (l as { id?: unknown })?.id;
    if (typeof id === 'string' && !seen.has(id)) {
      orderedLayers.push(l);
      seen.add(id);
    }
  }

  interface CardLayerShape {
    id?: string;
    visible?: boolean;
    opacity?: unknown;
    socialCardConfig?: Partial<Record<keyof SocialCardConfig, unknown>>;
    transform?: Partial<
      BoxRect & { rotation?: unknown; scaleX?: unknown; scaleY?: unknown }
    >;
  }

  const results: string[] = [];
  let cardIdx = 0;

  for (const rawLayer of orderedLayers) {
    const cardLayer = rawLayer as CardLayerShape;
    if (cardLayer.visible === false) continue;
    if (
      !cardLayer.socialCardConfig ||
      typeof cardLayer.socialCardConfig !== 'object' ||
      !cardLayer.transform ||
      typeof cardLayer.transform !== 'object'
    ) {
      continue;
    }
    const cfg = cardLayer.socialCardConfig;
    const rawQuote = typeof cfg.quote === 'string' ? cfg.quote.trim() : '';
    if (!rawQuote) continue;

    const tx = finiteNum(cardLayer.transform.x);
    const ty = finiteNum(cardLayer.transform.y);
    const tw = finiteNum(cardLayer.transform.width);
    const th = finiteNum(cardLayer.transform.height);
    if (
      tx === null ||
      ty === null ||
      tw === null ||
      th === null ||
      tw < 120 ||
      th < 80
    ) {
      continue;
    }

    const rot = finiteNumOr(cardLayer.transform.rotation, 0, -180, 180);
    const scaleX = finiteNumOr(cardLayer.transform.scaleX, 1, 0.1, 4);
    const scaleY = finiteNumOr(cardLayer.transform.scaleY, 1, 0.1, 4);
    const opacityPct = finiteNumOr(cardLayer.opacity, 100, 0, 100);
    if (opacityPct <= 0) continue;

    const isDark = cfg.theme === 'dark';
    const bg = isDark ? '#0F1419' : '#FFFFFF';
    const border = isDark ? '#2F3336' : '#E2E8F0';
    const textCol = isDark ? '#F8FAFC' : '#111827';
    const mutedCol = isDark ? '#94A3B8' : '#64748B';
    const rawAccent =
      typeof cfg.accentColor === 'string' ? cfg.accentColor : '';
    const accent = HEX_COLOR_RE.test(rawAccent) ? rawAccent : '#0EA5E9';
    const r = Math.min(20, tw / 2, th / 2);
    const padX = Math.max(14, Math.round(28 * Math.min(1, tw / 520)));
    const hScale = Math.min(1, th / 230);
    const padY = Math.max(12, Math.round(24 * hScale));
    const authorRaw = typeof cfg.author === 'string' ? cfg.author : 'Creator';
    const author = (authorRaw.trim() || 'Creator').slice(0, 28);
    const initials =
      author
        .split(/\s+/)
        .filter(Boolean)
        .slice(0, 2)
        .map(s => s[0]!.toUpperCase())
        .join('') || 'C';
    const handle =
      typeof cfg.handle === 'string' && cfg.handle.trim()
        ? cfg.handle.trim().slice(0, 28)
        : undefined;
    const badge =
      typeof cfg.badgeLabel === 'string' && cfg.badgeLabel.trim()
        ? cfg.badgeLabel.trim().slice(0, 16)
        : undefined;
    const quoteRaw = rawQuote.slice(0, 90);
    let qSize = quoteRaw.length > 48 ? 30 : quoteRaw.length > 28 ? 36 : 42;
    if (hScale < 1) {
      qSize = Math.max(18, Math.round(qSize * hScale));
    }
    const avatarR = Math.max(16, Math.round(24 * hScale));
    const quoteTop =
      ty + padY + avatarR * 2 + Math.max(12, Math.round(24 * hScale));
    const availH = Math.max(24, ty + th - padY - quoteTop);
    let lineStep = Math.round(qSize * 1.18);
    while (qSize > 18 && availH < lineStep) {
      qSize = Math.max(18, qSize - 2);
      lineStep = Math.round(qSize * 1.18);
    }
    const maxLines = Math.max(1, Math.min(3, Math.floor(availH / lineStep)));
    const quoteLines = wrapTextToWidth(
      quoteRaw,
      'Montserrat',
      900,
      qSize,
      Math.max(60, tw - padX * 2),
      maxLines
    );
    const f = (n: number) => n.toFixed(1);
    const cx = tx + tw / 2;
    const cy = ty + th / 2;
    const avatarCx = tx + padX + avatarR;
    const avatarCy = ty + padY + avatarR;
    const authorX = avatarCx + avatarR + 14;
    const authorY = avatarCy - (handle ? 3 : -7);
    const authorSize = Math.max(16, Math.round(22 * hScale));
    const authorW = measureBundledTextWidth(
      author,
      'Montserrat',
      700,
      authorSize,
      0
    );
    const checkCx = authorX + authorW + 14;
    const checkCy = authorY - Math.round(authorSize * 0.32);
    const badgeInk =
      hexContrastRatio('#FFFFFF', accent) >= 3.0 ? '#FFFFFF' : '#0A0A0A';

    const shadowId =
      cardIdx === 0 ? 'social-card-shadow' : `social-card-shadow-${cardIdx}`;
    const clipId =
      cardIdx === 0 ? 'social-card-clip' : `social-card-clip-${cardIdx}`;
    cardIdx += 1;

    const defs =
      `<defs>` +
      `<filter id="${shadowId}" filterUnits="userSpaceOnUse" x="0" y="0" width="${CANVAS_WIDTH}" height="${CANVAS_HEIGHT}">` +
      `<feGaussianBlur in="SourceAlpha" stdDeviation="6" result="sb1" />` +
      `<feOffset in="sb1" dx="0" dy="6" result="so1" />` +
      `<feFlood flood-color="#000000" flood-opacity="0.38" result="sc1" />` +
      `<feComposite in="sc1" in2="so1" operator="in" result="sh1" />` +
      `<feGaussianBlur in="SourceAlpha" stdDeviation="20" result="sb2" />` +
      `<feOffset in="sb2" dx="0" dy="18" result="so2" />` +
      `<feFlood flood-color="#000000" flood-opacity="0.52" result="sc2" />` +
      `<feComposite in="sc2" in2="so2" operator="in" result="sh2" />` +
      `<feMerge><feMergeNode in="sh2" /><feMergeNode in="sh1" /><feMergeNode in="SourceGraphic" /></feMerge>` +
      `</filter>` +
      `<clipPath id="${clipId}" clipPathUnits="userSpaceOnUse">` +
      `<rect x="${f(tx)}" y="${f(ty)}" width="${f(tw)}" height="${f(th)}" rx="${f(r)}" ry="${f(r)}" />` +
      `</clipPath>` +
      `</defs>`;

    const contentParts: string[] = [
      `<rect x="${f(tx)}" y="${f(ty)}" width="${f(tw)}" height="${f(th)}" rx="${f(r)}" ry="${f(r)}" fill="${bg}" />`,
      `<circle cx="${f(avatarCx)}" cy="${f(avatarCy)}" r="${avatarR}" fill="${accent}" />`,
      `<text x="${f(avatarCx)}" y="${f(avatarCy + Math.round(avatarR * 0.3))}" text-anchor="middle" font-family="Montserrat" font-size="${Math.max(14, Math.round(20 * hScale))}" font-weight="900" fill="${badgeInk}">${escapeXml(initials)}</text>`,
      `<text x="${f(authorX)}" y="${f(authorY)}" font-family="Montserrat" font-size="${authorSize}" font-weight="700" fill="${textCol}">${escapeXml(author)}</text>`,
    ];
    if (cfg.verified === true) {
      contentParts.push(
        `<circle cx="${f(checkCx)}" cy="${f(checkCy)}" r="9" fill="${accent}" />` +
          `<polyline points="${f(checkCx - 4)},${f(checkCy)} ${f(checkCx - 1)},${f(checkCy + 3)} ${f(checkCx + 4.5)},${f(checkCy - 3)}" fill="none" stroke="${badgeInk}" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" />`
      );
    }
    if (handle) {
      contentParts.push(
        `<text x="${f(authorX)}" y="${f(authorY + Math.max(16, Math.round(22 * hScale)))}" font-family="Montserrat" font-size="${Math.max(12, Math.round(16 * hScale))}" font-weight="400" fill="${mutedCol}">${escapeXml(handle)}</text>`
      );
    }
    if (badge) {
      const bW = Math.max(
        76,
        measureBundledTextWidth(
          badge.toUpperCase(),
          'Montserrat',
          700,
          14,
          0.5
        ) + 24
      );
      const bH = Math.max(22, Math.round(28 * hScale));
      const bX = tx + tw - padX - bW;
      const bY = ty + padY + 4;
      contentParts.push(
        `<rect x="${f(bX)}" y="${f(bY)}" width="${f(bW)}" height="${bH}" rx="${f(bH / 2)}" ry="${f(bH / 2)}" fill="${accent}" />` +
          `<text x="${f(bX + bW / 2)}" y="${f(bY + bH / 2 + 5)}" text-anchor="middle" font-family="Montserrat" font-size="14" font-weight="700" fill="${badgeInk}">${escapeXml(badge.toUpperCase())}</text>`
      );
    }

    const quoteStartY = quoteTop + Math.round(qSize * 0.85);
    quoteLines.forEach((line, idx) => {
      contentParts.push(
        `<text x="${f(tx + padX)}" y="${f(quoteStartY + idx * lineStep)}" font-family="Montserrat" font-size="${qSize}" font-weight="900" fill="${textCol}">${escapeXml(line)}</text>`
      );
    });

    const opacityAttr =
      opacityPct < 100 ? ` opacity="${(opacityPct / 100).toFixed(3)}"` : '';
    const transformParts: string[] = [];
    if (rot !== 0 || scaleX !== 1 || scaleY !== 1) {
      transformParts.push(`translate(${f(cx)} ${f(cy)})`);
      if (rot !== 0) transformParts.push(`rotate(${f(rot)})`);
      if (scaleX !== 1 || scaleY !== 1) {
        transformParts.push(`scale(${scaleX.toFixed(3)} ${scaleY.toFixed(3)})`);
      }
      transformParts.push(`translate(${f(-cx)} ${f(-cy)})`);
    }
    const transformAttr =
      transformParts.length > 0
        ? ` transform="${transformParts.join(' ')}"`
        : '';

    results.push(
      defs +
        `<g${opacityAttr}${transformAttr}>` +
        `<g filter="url(#${shadowId})">` +
        `<rect x="${f(tx)}" y="${f(ty)}" width="${f(tw)}" height="${f(th)}" rx="${f(r)}" ry="${f(r)}" fill="${bg}" />` +
        `</g>` +
        `<g clip-path="url(#${clipId})">${contentParts.join('')}</g>` +
        `<rect x="${f(tx)}" y="${f(ty)}" width="${f(tw)}" height="${f(th)}" rx="${f(r)}" ry="${f(r)}" fill="none" stroke="${border}" stroke-width="2" />` +
        `</g>`
    );
  }

  return results;
}

function buildForegroundSvgParts(
  doc: CanvasDocument,
  textureBase64ByLayerId?: Record<string, string>,
  customFontPathsByAlias?: Record<string, string>
): string[] {
  return [
    ...buildCalloutSvgParts(doc).underHeadline,
    ...buildHeadlineSvgParts(
      doc,
      textureBase64ByLayerId,
      customFontPathsByAlias
    ),
    ...buildPostSubjectSvgParts(doc),
  ];
}

const SVG_OPEN = `<svg xmlns="http://www.w3.org/2000/svg" width="${CANVAS_WIDTH}" height="${CANVAS_HEIGHT}" viewBox="0 0 ${CANVAS_WIDTH} ${CANVAS_HEIGHT}">`;

export function buildScrimOnlySvg(doc: CanvasDocument): string | null {
  const scrimParts = buildScrimSvgParts(doc);
  if (scrimParts.length === 0) return null;
  return `${SVG_OPEN}${scrimParts.join('')}</svg>`;
}

export function buildHeadlineOnlySvg(
  doc: CanvasDocument,
  textureBase64ByLayerId?: Record<string, string>,
  customFontPathsByAlias?: Record<string, string>
): string | null {
  const parts = buildHeadlineSvgParts(
    doc,
    textureBase64ByLayerId,
    customFontPathsByAlias
  );
  if (parts.length === 0) return null;
  return `${SVG_OPEN}${parts.join('')}</svg>`;
}

export function buildPostSubjectOverlaySvg(doc: CanvasDocument): string | null {
  const parts = buildPostSubjectSvgParts(doc);
  if (parts.length === 0) return null;
  return `${SVG_OPEN}${parts.join('')}</svg>`;
}

export function buildForegroundOverlaySvg(
  doc: CanvasDocument,
  textureBase64ByLayerId?: Record<string, string>,
  customFontPathsByAlias?: Record<string, string>
): string {
  return `${SVG_OPEN}${buildForegroundSvgParts(doc, textureBase64ByLayerId, customFontPathsByAlias).join('')}</svg>`;
}

/**
 * Pure helper generating the deterministic 1280×720 SVG overlay containing
 * directional contrast scrim + optional marker box + XML-escaped stacked
 * double-`<text>` outer stroke headline.
 */
export function buildLayeredOverlaySvg(
  doc: CanvasDocument,
  textureBase64ByLayerId?: Record<string, string>,
  customFontPathsByAlias?: Record<string, string>
): string {
  return `${SVG_OPEN}${buildScrimSvgParts(doc).join('')}${buildForegroundSvgParts(doc, textureBase64ByLayerId, customFontPathsByAlias).join('')}</svg>`;
}

async function buildRoundedCardBuffer(
  sourceBuffer: Buffer,
  width: number,
  height: number,
  radius = 16
): Promise<Buffer> {
  const maskSvg = Buffer.from(
    `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}">` +
      `<rect x="0" y="0" width="${width}" height="${height}" rx="${radius}" ry="${radius}" fill="#ffffff"/>` +
      `</svg>`
  );
  const rimSvg = Buffer.from(
    `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}">` +
      `<rect x="1" y="1" width="${Math.max(2, width - 2)}" height="${Math.max(2, height - 2)}" rx="${radius}" ry="${radius}" fill="none" stroke="rgba(255,255,255,0.24)" stroke-width="1.5"/>` +
      `</svg>`
  );

  return sharp(sourceBuffer, {
    failOn: 'error',
    limitInputPixels: 25_000_000,
    animated: false,
  })
    .resize(width, height, { fit: 'fill' })
    .ensureAlpha()
    .composite([
      { input: maskSvg, blend: 'dest-in' },
      { input: rimSvg, blend: 'over' },
    ])
    .png()
    .toBuffer();
}

export interface HeadlineOcclusionMetrics {
  totalOverlapRatio: number;
  subjectCoverageRatio: number;
  headlinePixels: number;
  occludedPixels: number;
}

/**
 * Measure alpha overlap between headline glyphs and a foreground subject matte
 * at 320×180 (<5ms) so auto-depth can downgrade excessive occlusion (>30%) or
 * empty/full-frame mattes safely.
 */
export async function measureHeadlineSubjectOcclusion(
  doc: CanvasDocument,
  foregroundSubjectBuffer: Buffer,
  fontFiles?: string[]
): Promise<HeadlineOcclusionMetrics> {
  const measureW = 320;
  const measureH = 180;
  const headlineSvg = buildHeadlineOnlySvg(doc);
  const fgRaw = await sharp(foregroundSubjectBuffer, {
    failOn: 'error',
    limitInputPixels: 25_000_000,
    animated: false,
  })
    .resize(measureW, measureH, { fit: 'cover', position: 'centre' })
    .ensureAlpha()
    .raw()
    .toBuffer();

  const totalPixels = Math.floor(fgRaw.length / 4);
  let subjectPixels = 0;
  for (let i = 0; i < totalPixels; i += 1) {
    if (fgRaw[i * 4 + 3]! > 128) subjectPixels += 1;
  }
  const subjectCoverageRatio =
    totalPixels > 0 ? subjectPixels / totalPixels : 0;

  if (!headlineSvg) {
    return {
      totalOverlapRatio: 0,
      subjectCoverageRatio,
      headlinePixels: 0,
      occludedPixels: 0,
    };
  }

  const resvg = new Resvg(headlineSvg, {
    fitTo: { mode: 'width', value: measureW },
    font: {
      fontFiles: fontFiles ?? BUNDLED_FONT_FILES,
      loadSystemFonts: false,
      defaultFontFamily: 'Anton',
    },
  });
  const hlPng = Buffer.from(resvg.render().asPng());
  const hlRaw = await sharp(hlPng)
    .resize(measureW, measureH, { fit: 'fill' })
    .ensureAlpha()
    .raw()
    .toBuffer();

  const count = Math.min(totalPixels, Math.floor(hlRaw.length / 4));
  let headlinePixels = 0;
  let occludedPixels = 0;
  for (let i = 0; i < count; i += 1) {
    const hlAlpha = hlRaw[i * 4 + 3]!;
    if (hlAlpha > 180) {
      headlinePixels += 1;
      if (fgRaw[i * 4 + 3]! > 128) {
        occludedPixels += 1;
      }
    }
  }

  return {
    totalOverlapRatio: headlinePixels > 0 ? occludedPixels / headlinePixels : 0,
    subjectCoverageRatio,
    headlinePixels,
    occludedPixels,
  };
}

/**
 * Create a soft offset subject cast shadow (exact 1280×720 RGBA PNG) intended
 * to composite strictly `atop` the headline glyph layer so the subject casts
 * realistic depth shadow onto the letters behind it.
 */
async function buildClippedSubjectCastShadow(
  foregroundSubjectBuffer: Buffer
): Promise<Buffer> {
  const alphaRaw = await sharp(foregroundSubjectBuffer, {
    failOn: 'error',
    limitInputPixels: 25_000_000,
    animated: false,
  })
    .resize(CANVAS_WIDTH, CANVAS_HEIGHT, { fit: 'cover', position: 'centre' })
    .ensureAlpha()
    .extractChannel(3)
    .raw()
    .toBuffer();

  const dx = 6;
  const dy = 8;
  const shifted = Buffer.alloc(CANVAS_WIDTH * CANVAS_HEIGHT);
  for (let y = dy; y < CANVAS_HEIGHT; y += 1) {
    const srcRow = (y - dy) * CANVAS_WIDTH;
    const dstRow = y * CANVAS_WIDTH;
    alphaRaw.copy(shifted, dstRow + dx, srcRow, srcRow + (CANVAS_WIDTH - dx));
  }

  const { data: blurred, info: blurInfo } = await sharp(shifted, {
    raw: { width: CANVAS_WIDTH, height: CANVAS_HEIGHT, channels: 1 },
  })
    .toColourspace('b-w')
    .blur(14)
    .raw()
    .toBuffer({ resolveWithObject: true });

  const blurChannels = Math.max(1, blurInfo.channels);
  const rgba = Buffer.alloc(CANVAS_WIDTH * CANVAS_HEIGHT * 4);
  for (let i = 0; i < CANVAS_WIDTH * CANVAS_HEIGHT; i += 1) {
    rgba[i * 4 + 3] = Math.min(
      255,
      Math.round(blurred[i * blurChannels]! * 0.45)
    );
  }

  return sharp(rgba, {
    raw: { width: CANVAS_WIDTH, height: CANVAS_HEIGHT, channels: 4 },
  })
    .png()
    .toBuffer();
}

export interface RenderLayeredPreviewParams {
  basePlateBuffer: Buffer;
  doc: CanvasDocument;
  screenshotBuffer?: Buffer;
  logoBuffer?: Buffer;
  foregroundSubjectBuffer?: Buffer;
  fontFiles?: string[];
  /** Optional owner-verified local custom font paths keyed by `tp_u_<16hex>` alias for exact glyph-width measurement */
  customFontPathsByAlias?: Record<string, string>;
  /** Optional sanitized PNG base64 textures by layer ID (custom uploads resolved by caller with DB access) */
  textureBase64ByLayerId?: Record<string, string>;
}

/**
 * Render a deterministic 1280×720 preview PNG by compositing the base plate,
 * optional rounded screenshot card, optional crisp logo, optional behind-subject
 * depth sandwiching + clipped cast shadow, and @resvg/resvg-js rasterized
 * scrim + headline overlay.
 */
function resolveSvgRasterWorkerPath(): string {
  const sameDir = path.join(__dirname, 'font-svg-raster.worker.cjs');
  if (fs.existsSync(sameDir)) return sameDir;
  return path.resolve(
    process.cwd(),
    'src/modules/thumbnail/font-svg-raster.worker.cjs'
  );
}

function readWorkerLinuxRssBytes(pid: number): number | null {
  if (process.platform !== 'linux') return null;
  try {
    const statm = fs.readFileSync(`/proc/${pid}/statm`, 'utf8').trim();
    const residentPages = Number(statm.split(/\s+/)[1]);
    if (!Number.isFinite(residentPages) || residentPages < 0) return null;
    return residentPages * 4096;
  } catch {
    return null;
  }
}

async function rasterizeSvgInForkedWorker(
  svg: string,
  width: number,
  fontFiles: string[]
): Promise<Buffer> {
  const workerPath = resolveSvgRasterWorkerPath();
  return new Promise<Buffer>((resolve, reject) => {
    let settled = false;
    const finish = (err?: Error, buf?: Buffer) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (rssTimer) clearInterval(rssTimer);
      if (err) reject(err);
      else resolve(buf!);
    };

    const child = fork(workerPath, [], {
      cwd: os.tmpdir(),
      env: {
        NODE_ENV: 'production',
        RAYON_NUM_THREADS: '1',
        UV_THREADPOOL_SIZE: '1',
      },
      execArgv: ['--max-old-space-size=128'],
      stdio: ['ignore', 'ignore', 'pipe', 'ipc'],
    });

    const timer = setTimeout(() => {
      try {
        child.kill('SIGKILL');
      } catch {
        // Ignore already-exited child
      }
      finish(new Error('Custom font SVG rasterization timed out'));
    }, 8000);

    const rssTimer =
      process.platform === 'linux' && child.pid
        ? setInterval(() => {
            const rss = child.pid ? readWorkerLinuxRssBytes(child.pid) : null;
            if (rss !== null && rss > 256 * 1024 * 1024) {
              try {
                child.kill('SIGKILL');
              } catch {
                // Ignore already-exited child
              }
              finish(
                new Error('Custom font SVG rasterization exceeded memory limit')
              );
            }
          }, 100)
        : null;

    child.on(
      'message',
      (msg: { ok?: boolean; pngBase64?: string; error?: string }) => {
        if (msg?.ok && typeof msg.pngBase64 === 'string') {
          finish(undefined, Buffer.from(msg.pngBase64, 'base64'));
          return;
        }
        finish(new Error(msg?.error || 'Custom font SVG rasterization failed'));
      }
    );

    child.on('error', err => finish(err));
    child.on('exit', (code, signal) => {
      if (!settled) {
        finish(
          new Error(
            `Custom font SVG raster worker exited unexpectedly (code=${code}, signal=${signal})`
          )
        );
      }
    });

    child.send({ svg, width, fontFiles });
  });
}

export async function renderLayeredPreviewPng(
  params: RenderLayeredPreviewParams
): Promise<Buffer> {
  const effectiveFontFiles = params.fontFiles ?? BUNDLED_FONT_FILES;
  const hasCustomFontFiles = Boolean(
    params.customFontPathsByAlias &&
      Object.keys(params.customFontPathsByAlias).length > 0
  );
  // In-process Resvg strictly uses BUNDLED_FONT_FILES — never parse user-uploaded fonts in the API process.
  const rasterizeSvg = (svg: string, width = CANVAS_WIDTH): Buffer => {
    const resvg = new Resvg(svg, {
      fitTo: { mode: 'width', value: width },
      font: {
        fontFiles: BUNDLED_FONT_FILES,
        loadSystemFonts: false,
        defaultFontFamily: 'Anton',
      },
    });
    return Buffer.from(resvg.render().asPng());
  };
  const rasterizeTextSvg = async (
    svg: string,
    width = CANVAS_WIDTH
  ): Promise<Buffer> => {
    if (hasCustomFontFiles) {
      try {
        return await rasterizeSvgInForkedWorker(svg, width, effectiveFontFiles);
      } catch (err) {
        logger.warn(
          '[Compositor] Forked custom font render failed; falling back to bundled fonts',
          {
            error: err instanceof Error ? err.message : String(err),
          }
        );
        return rasterizeSvg(svg, width);
      }
    }
    return rasterizeSvg(svg, width);
  };

  const headlineMeta = params.doc.layers.find(
    l => (l as { id?: string }).id === 'headline-text'
  ) as
    | {
        id?: string;
        textDepth?: HeadlineTextDepth;
        theme?: ThumbnailThemeMode;
        fillTexture?: unknown;
      }
    | undefined;
  const textureFillsEnabled = getTypographyFeatureFlags().textureFills;
  const resolvedTextures: Record<string, string> = textureFillsEnabled
    ? { ...(params.textureBase64ByLayerId ?? {}) }
    : {};
  if (
    textureFillsEnabled &&
    headlineMeta?.fillTexture &&
    !resolvedTextures['headline-text']
  ) {
    const parsedTex = TextFillTextureSchema.safeParse(headlineMeta.fillTexture);
    if (
      parsedTex.success &&
      parsedTex.data.kind === 'builtin' &&
      parsedTex.data.presetId
    ) {
      resolvedTextures['headline-text'] = await getBuiltinTexturePngBase64(
        parsedTex.data.presetId
      );
    }
  }
  const isLightTheme =
    headlineMeta?.theme === 'light' ||
    params.doc.canvas?.backgroundColor?.toUpperCase() === '#FFFFFF';
  const fgMeta = params.doc.layers.find(
    l => (l as { id?: string }).id === 'foreground-subject'
  ) as { visible?: boolean } | undefined;
  const isBehindSubjectActive =
    headlineMeta?.textDepth === 'behind-subject' &&
    Boolean(params.foregroundSubjectBuffer) &&
    fgMeta?.visible !== false;

  const hasCards = Boolean(params.screenshotBuffer || params.logoBuffer);
  const scrimSvg =
    hasCards || isBehindSubjectActive ? buildScrimOnlySvg(params.doc) : null;
  const composites: sharp.OverlayOptions[] = [];

  // Place directional contrast scrim BELOW headline, subject cutout & cards
  if (scrimSvg) {
    composites.push({ input: rasterizeSvg(scrimSvg), left: 0, top: 0 });
  }

  // Depth sandwich: under-headline pointer arrows + headline + clipped subject cast shadow -> foreground subject cutout
  if (isBehindSubjectActive && params.foregroundSubjectBuffer) {
    const underCallouts = buildCalloutSvgParts(params.doc).underHeadline;
    if (underCallouts.length > 0) {
      composites.push({
        input: rasterizeSvg(`${SVG_OPEN}${underCallouts.join('')}</svg>`),
        left: 0,
        top: 0,
      });
    }
    const headlineSvg = buildHeadlineOnlySvg(
      params.doc,
      resolvedTextures,
      params.customFontPathsByAlias
    );
    if (headlineSvg) {
      const headlineBuf = await rasterizeTextSvg(headlineSvg);
      const castShadowBuf = await buildClippedSubjectCastShadow(
        params.foregroundSubjectBuffer
      );
      const headlineWithShadow = await sharp(headlineBuf)
        .composite([{ input: castShadowBuf, blend: 'atop' }])
        .png()
        .toBuffer();
      composites.push({ input: headlineWithShadow, left: 0, top: 0 });
    }
    const fgCutoutPng = await sharp(params.foregroundSubjectBuffer, {
      failOn: 'error',
      limitInputPixels: 25_000_000,
      animated: false,
    })
      .resize(CANVAS_WIDTH, CANVAS_HEIGHT, { fit: 'cover', position: 'centre' })
      .ensureAlpha()
      .png()
      .toBuffer();
    composites.push({ input: fgCutoutPng, left: 0, top: 0 });
  }

  const shotLayer = params.doc.layers.find(
    l => (l as { id?: string }).id === 'screenshot-card'
  ) as { transform?: BoxRect } | undefined;
  if (params.screenshotBuffer && shotLayer?.transform) {
    const t = shotLayer.transform;
    const tx = finiteNum(t.x);
    const ty = finiteNum(t.y);
    const tw = finiteNum(t.width);
    const th = finiteNum(t.height);
    if (
      tx !== null &&
      ty !== null &&
      tw !== null &&
      th !== null &&
      tw > 0 &&
      th > 0
    ) {
      const cardW = Math.max(16, Math.round(tw));
      const cardH = Math.max(16, Math.round(th));
      const cardX = Math.max(0, Math.min(CANVAS_WIDTH - cardW, Math.round(tx)));
      const cardY = Math.max(
        0,
        Math.min(CANVAS_HEIGHT - cardH, Math.round(ty))
      );
      // Soft grounded drop shadow behind screenshot card (clamped cleanly to canvas bounds)
      const shadowPad = 24;
      const shFullW = cardW + shadowPad * 2;
      const shFullH = cardH + shadowPad * 2;
      const shSvg =
        `<svg xmlns="http://www.w3.org/2000/svg" width="${shFullW}" height="${shFullH}" viewBox="0 0 ${shFullW} ${shFullH}">` +
        `<defs><filter id="card-sh" filterUnits="userSpaceOnUse" x="0" y="0" width="${shFullW}" height="${shFullH}">` +
        `<feGaussianBlur stdDeviation="12" /></filter></defs>` +
        `<rect x="${shadowPad}" y="${shadowPad + 8}" width="${cardW}" height="${cardH}" rx="16" fill="#000000" fill-opacity="0.72" filter="url(#card-sh)" />` +
        `</svg>`;
      const shRawBuf = rasterizeSvg(shSvg, shFullW);
      const cropLeft = Math.max(0, shadowPad - cardX);
      const cropTop = Math.max(0, shadowPad - cardY);
      const destLeft = Math.max(0, cardX - shadowPad);
      const destTop = Math.max(0, cardY - shadowPad);
      const shMetaW = Math.min(shFullW - cropLeft, CANVAS_WIDTH - destLeft);
      const shMetaH = Math.min(shFullH - cropTop, CANVAS_HEIGHT - destTop);
      if (shMetaW > 0 && shMetaH > 0) {
        const cardShadowBuf =
          cropLeft === 0 &&
          cropTop === 0 &&
          shMetaW === shFullW &&
          shMetaH === shFullH
            ? shRawBuf
            : await sharp(shRawBuf)
                .extract({
                  left: cropLeft,
                  top: cropTop,
                  width: shMetaW,
                  height: shMetaH,
                })
                .png()
                .toBuffer();
        composites.push({
          input: cardShadowBuf,
          left: destLeft,
          top: destTop,
        });
      }
      const roundedShot = await buildRoundedCardBuffer(
        params.screenshotBuffer,
        cardW,
        cardH,
        16
      );
      composites.push({
        input: roundedShot,
        left: cardX,
        top: cardY,
      });
    }
  }

  const logoLayer = params.doc.layers.find(
    l => (l as { id?: string }).id === 'brand-logo'
  ) as { transform?: BoxRect } | undefined;
  if (params.logoBuffer && logoLayer?.transform) {
    const t = logoLayer.transform;
    const tx = finiteNum(t.x);
    const ty = finiteNum(t.y);
    const tw = finiteNum(t.width);
    const th = finiteNum(t.height);
    if (
      tx !== null &&
      ty !== null &&
      tw !== null &&
      th !== null &&
      tw > 0 &&
      th > 0
    ) {
      const fittedLogo = await sharp(params.logoBuffer, {
        failOn: 'error',
        limitInputPixels: 25_000_000,
      })
        .resize(Math.max(16, Math.round(tw)), Math.max(16, Math.round(th)), {
          fit: 'inside',
          withoutEnlargement: false,
        })
        .png()
        .toBuffer();
      composites.push({
        input: fittedLogo,
        left: Math.max(0, Math.round(tx)),
        top: Math.max(0, Math.round(ty)),
      });
    }
  }

  // Place foreground text/badge/callout above cards; when behind-subject is active only post-subject overlays sit on top
  if (isBehindSubjectActive) {
    const postSvg = buildPostSubjectOverlaySvg(params.doc);
    if (postSvg) {
      composites.push({ input: rasterizeSvg(postSvg), left: 0, top: 0 });
    }
  } else {
    const topSvg = hasCards
      ? buildForegroundOverlaySvg(
          params.doc,
          resolvedTextures,
          params.customFontPathsByAlias
        )
      : buildLayeredOverlaySvg(
          params.doc,
          resolvedTextures,
          params.customFontPathsByAlias
        );
    composites.push({ input: await rasterizeTextSvg(topSvg), left: 0, top: 0 });
  }

  // Global post-composite optical unification (skip dark corner vignette on light mode so white stays pure)
  const grainTileBuf = await getCachedFilmGrainTile();
  if (!isLightTheme) {
    const vignetteBuf = await getCachedVignetteBuffer(rasterizeSvg);
    composites.push({
      input: vignetteBuf,
      left: 0,
      top: 0,
      blend: 'multiply',
    });
  }
  composites.push({
    input: grainTileBuf,
    left: 0,
    top: 0,
    tile: true,
    blend: 'soft-light',
  });

  return sharp(params.basePlateBuffer, {
    failOn: 'error',
    limitInputPixels: 25_000_000,
    animated: false,
  })
    .autoOrient()
    .resize(CANVAS_WIDTH, CANVAS_HEIGHT, { fit: 'cover', position: 'centre' })
    .toColorspace('srgb')
    .composite(composites)
    .png({ compressionLevel: 6, force: true })
    .toBuffer();
}

let cachedGrainTilePromise: Promise<Buffer> | null = null;
function getCachedFilmGrainTile(): Promise<Buffer> {
  if (!cachedGrainTilePromise) {
    const size = 256;
    const raw = Buffer.alloc(size * size * 4);
    let seed = 0x51a7c3d9;
    const nextRand = (): number => {
      seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
      return seed / 0x100000000;
    };
    for (let i = 0; i < size * size; i += 1) {
      // Triangular pseudo-Gaussian noise centered on neutral 128 gray
      const delta = Math.round((nextRand() + nextRand() - 1) * 34);
      const val = Math.max(0, Math.min(255, 128 + delta));
      const p = i * 4;
      raw[p] = val;
      raw[p + 1] = val;
      raw[p + 2] = val;
      raw[p + 3] = 14; // ~5.5% soft-light sensor grain
    }
    cachedGrainTilePromise = sharp(raw, {
      raw: { width: size, height: size, channels: 4 },
    })
      .png()
      .toBuffer();
  }
  return cachedGrainTilePromise;
}

let cachedVignettePromise: Promise<Buffer> | null = null;
function getCachedVignetteBuffer(
  rasterize: (svg: string, width?: number) => Buffer
): Promise<Buffer> {
  if (!cachedVignettePromise) {
    const vigSvg =
      `<svg xmlns="http://www.w3.org/2000/svg" width="${CANVAS_WIDTH}" height="${CANVAS_HEIGHT}" viewBox="0 0 ${CANVAS_WIDTH} ${CANVAS_HEIGHT}">` +
      `<defs><radialGradient id="vig" cx="50%" cy="50%" r="72%">` +
      `<stop offset="0%" stop-color="#000000" stop-opacity="0" />` +
      `<stop offset="62%" stop-color="#000000" stop-opacity="0" />` +
      `<stop offset="100%" stop-color="#000000" stop-opacity="0.22" />` +
      `</radialGradient></defs>` +
      `<rect x="0" y="0" width="${CANVAS_WIDTH}" height="${CANVAS_HEIGHT}" fill="url(#vig)" />` +
      `</svg>`;
    cachedVignettePromise = Promise.resolve(rasterize(vigSvg, CANVAS_WIDTH));
  }
  return cachedVignettePromise;
}
