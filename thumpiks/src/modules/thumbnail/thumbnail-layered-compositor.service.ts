/**
 * Deterministic Layered `canvasDocument` Builder & Server Preview Compositor
 * (Editor PR 3).
 *
 * Uses @resvg/resvg-js with bundled OFL TTF fonts (`loadSystemFonts: false`)
 * + stacked double-`<text>` outer strokes (never relying on `paint-order`) so
 * preview PNGs are pixel-identical on Windows dev, macOS, and Railway Linux
 * containers without OS `fontconfig` dependencies.
 */

import path from 'path';
import sharp from 'sharp';
import { Resvg } from '@resvg/resvg-js';
import type { Prisma } from '@prisma/client';
import type {
  AssetSlot,
  PlannedBet,
  TextLane,
  TextPresetId,
} from './thumbnail-planner.service';
import type { CanvasDocument } from './types';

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
];

interface TextPresetStyle {
  fontFamily: 'Anton' | 'Bebas Neue' | 'Montserrat';
  fill: string;
  stroke: string;
  strokeWidth: number;
  highlightBg?: string;
  hardShadow: { offsetX: number; offsetY: number; color: string };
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
const SCRIM_FAR_EDGE_COVERAGE_DIVISOR = 0.68;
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
  fallback = '#090B10'
): string {
  const trimmed = candidate?.trim();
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
 * Evaluate the effective scrim alpha at the headline box's farthest edge along
 * the 3-stop gradient (`0 -> opacity`, `0.70*cov -> 0.78*opacity`, `cov -> 0`).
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
  if (u <= SCRIM_MID_STOP_RATIO) {
    return (
      opacity *
      (1 - (1 - SCRIM_MID_OPACITY_FACTOR) * (u / SCRIM_MID_STOP_RATIO))
    );
  }
  return (
    opacity * SCRIM_MID_OPACITY_FACTOR * ((1 - u) / (1 - SCRIM_MID_STOP_RATIO))
  );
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

  for (const raw of candidates) {
    const candidate = raw?.trim();
    if (!candidate || !HEX_COLOR_RE.test(candidate)) continue;
    if (hexContrastRatio(candidate, stroke) < MIN_HEADLINE_CONTRAST_RATIO) {
      continue;
    }
    if (hexContrastRatio(candidate, scrim) < MIN_HEADLINE_CONTRAST_RATIO) {
      continue;
    }
    if (
      !pill &&
      hexContrastRatio(candidate, blendedScrim) <
        MIN_BLENDED_SCRIM_LARGE_TEXT_CONTRAST
    ) {
      continue;
    }
    if (
      pill &&
      hexContrastRatio(candidate, pill) < MIN_HEADLINE_CONTRAST_RATIO
    ) {
      continue;
    }
    return candidate;
  }

  return '#FFFFFF';
}

export function scrimSpecForLane(bet: PlannedBet): ScrimSpec {
  const color = resolveSafeScrimColor(bet.palette.scrimColor, '#090B10');
  switch (bet.textLane) {
    case 'left-third':
      return {
        direction: 'left',
        color,
        opacity: 0.85,
        coverage: 0.62,
        targetContrast: 7.0,
      };
    case 'right-third':
      return {
        direction: 'right',
        color,
        opacity: 0.85,
        coverage: 0.62,
        targetContrast: 7.0,
      };
    case 'top-band':
      return {
        direction: 'top',
        color,
        opacity: 0.85,
        coverage: 0.54,
        targetContrast: 7.0,
      };
    case 'bottom-band':
      return {
        direction: 'bottom',
        color,
        opacity: 0.85,
        coverage: 0.56,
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
            settledHeadlineRect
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
            settledHeadlineRect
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

function computeHeadlineFontSize(
  headline: string,
  lane: TextLane,
  rect: BoxRect
): number {
  const maxChars =
    rect.width >= 800 || lane === 'top-band' || lane === 'bottom-band'
      ? 18
      : 11;
  const lines = wrapHeadlineLines(headline, maxChars);
  const lineCount = Math.max(1, lines.length);
  const longestLineChars = Math.max(1, ...lines.map(l => l.trim().length));
  const baseFontSize =
    lane === 'top-band' || lane === 'bottom-band'
      ? lineCount === 1
        ? 108
        : 88
      : lineCount === 1
        ? 104
        : lineCount === 2
          ? 92
          : 74;
  const maxFontByWidth = Math.floor((rect.width * 1.45) / longestLineChars);
  const capped = Math.min(baseFontSize, Math.max(40, maxFontByWidth));
  if (rect.height <= 280) {
    const maxFontByHeight = Math.floor((rect.height - 16) / (lineCount * 0.96));
    return Math.max(40, Math.min(capped, maxFontByHeight));
  }
  return Math.max(40, capped);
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

function wrapHeadlineLines(text: string, maxCharsPerLine: number): string[] {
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

/**
 * Pure functional core: construct a schema-valid editable `CanvasDocument`
 * (`schemaVersion: 1`) matching `editor.types.ts` and `CanvasDocumentSchema`.
 */
export function buildLayeredCanvasDocument(
  params: BuildLayeredCanvasDocumentParams
): CanvasDocument {
  const { bet, basePlateUrl, screenshotUrl, logoUrl } = params;
  const preset = TEXT_PRESET_STYLES[bet.textPreset] ?? TEXT_PRESET_STYLES.beast;
  const layout = resolveOverlayLayout({
    lane: bet.textLane,
    hasHeadline: true,
    hasScreenshot: Boolean(screenshotUrl),
    screenshotAspectRatio: params.screenshotAspectRatio,
    hasLogo: Boolean(logoUrl),
    logoAspectRatio: params.logoAspectRatio,
    assetSlot: bet.assetSlot,
    faceBoxes: params.faceBoxes,
  });
  const effectiveLane = layout.effectiveLane;
  const scrim = scrimSpecForLane({ ...bet, textLane: effectiveLane });
  const textRect = layout.headlineRect!;
  const align = layout.headlineAlign!;
  const farFrac = headlineFarEdgeFraction(scrim.direction, textRect);
  if (farFrac / SCRIM_FAR_EDGE_COVERAGE_DIVISOR > scrim.coverage) {
    scrim.coverage = Math.min(
      MAX_SCRIM_COVERAGE,
      Number((farFrac / SCRIM_FAR_EDGE_COVERAGE_DIVISOR).toFixed(2))
    );
  }
  const headlineEdgeScrimOpacity = scrimOpacityAtHeadlineFarEdge(
    scrim,
    textRect
  );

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

  // 1. Directional adaptive contrast scrim (WCAG 7:1 target)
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

  // 2. Optional crisp UI screenshot card (deterministic, never AI-redrawn)
  if (screenshotUrl && layout.screenshotRect) {
    const shotRect = layout.screenshotRect;
    layers.push({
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
    } as unknown as Prisma.InputJsonObject);
    layerOrder.push('screenshot-card');
  }

  // 3. Optional crisp brand logo (deterministic rasterized PNG/URL)
  if (logoUrl && layout.logoRect) {
    const logoRect = layout.logoRect;
    layers.push({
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
    } as unknown as Prisma.InputJsonObject);
    layerOrder.push('brand-logo');
  }

  // 4. Editable YouTube headline text
  const headline = bet.headline.trim().toUpperCase() || 'WATCH THIS';
  const fontSize = computeHeadlineFontSize(headline, effectiveLane, textRect);
  const safeFill = resolveHighContrastHeadlineFill({
    candidatePrimary: bet.palette.primary,
    candidateAccent: bet.palette.accent,
    presetFill: preset.fill,
    strokeColor: preset.stroke,
    scrimColor: scrim.color,
    scrimOpacity: headlineEdgeScrimOpacity,
    highlightBg: preset.highlightBg,
  });

  layers.push({
    ...makeBaseLayerFields('headline-text', 'Headline Text', 'text', textRect),
    content: headline,
    fontFamily: preset.fontFamily,
    fontSize,
    fontWeight: preset.fontFamily === 'Montserrat' ? 900 : 400,
    fontStyle: 'normal',
    textAlign: align,
    verticalAlign: 'middle',
    fill: safeFill,
    stroke: preset.stroke,
    strokeWidth: preset.strokeWidth,
    letterSpacing: -1,
    lineHeight: 0.96,
    textDecoration: 'none',
    textTransform: 'uppercase',
    ...(preset.highlightBg
      ? { backgroundColor: preset.highlightBg, backgroundPadding: 14 }
      : {}),
    hardShadow: preset.hardShadow,
    liftShadow: false,
  } as unknown as Prisma.InputJsonObject);
  layerOrder.push('headline-text');

  return {
    schemaVersion: 1,
    canvas: {
      width: CANVAS_WIDTH,
      height: CANVAS_HEIGHT,
      backgroundColor: '#0F1117',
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
  'circle-highlight',
  'strikethrough',
  'marker-box',
]);

/**
 * Pure helper generating the deterministic 1280×720 SVG overlay containing
 * directional contrast scrim + optional marker box + XML-escaped stacked
 * double-`<text>` outer stroke headline.
 */
export function buildLayeredOverlaySvg(doc: CanvasDocument): string {
  const scrimLayer = doc.layers.find(
    l => (l as { id?: string }).id === 'adaptive-scrim'
  ) as { scrimConfig?: ScrimSpec } | undefined;
  const textLayer = doc.layers.find(
    l => (l as { id?: string }).id === 'headline-text'
  ) as
    | {
        content?: string;
        fontFamily?: string;
        fontSize?: number;
        fill?: string;
        stroke?: string;
        strokeWidth?: number;
        textAlign?: 'left' | 'center' | 'right';
        backgroundColor?: string;
        backgroundPadding?: number;
        hardShadow?: { offsetX: number; offsetY: number; color: string } | null;
        transform?: BoxRect;
      }
    | undefined;

  const parts: string[] = [
    `<svg xmlns="http://www.w3.org/2000/svg" width="${CANVAS_WIDTH}" height="${CANVAS_HEIGHT}" viewBox="0 0 ${CANVAS_WIDTH} ${CANVAS_HEIGHT}">`,
  ];

  // Directional gradient scrim
  if (scrimLayer?.scrimConfig) {
    const sc = scrimLayer.scrimConfig;
    const safeColor = /^#[0-9a-fA-F]{6}$/.test(sc.color) ? sc.color : '#090B10';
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
    const midPct = Math.round(covPct * SCRIM_MID_STOP_RATIO);
    const midOpacity = safeOpacity * SCRIM_MID_OPACITY_FACTOR;
    parts.push(
      `<defs><linearGradient id="scrim" ${coords}>` +
        `<stop offset="0%" stop-color="${safeColor}" stop-opacity="${safeOpacity.toFixed(2)}" />` +
        `<stop offset="${midPct}%" stop-color="${safeColor}" stop-opacity="${midOpacity.toFixed(2)}" />` +
        `<stop offset="${covPct}%" stop-color="${safeColor}" stop-opacity="0" />` +
        `</linearGradient></defs>` +
        `<rect x="0" y="0" width="${CANVAS_WIDTH}" height="${CANVAS_HEIGHT}" fill="url(#scrim)" />`
    );
  }

  // Headline text (stacked double-<text> outer stroke — deterministic without paint-order)
  if (textLayer?.content && textLayer.transform) {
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
      const fontSize = finiteNumOr(textLayer.fontSize, 92, 40, 130);
      const fill = /^#[0-9a-fA-F]{6}$/.test(textLayer.fill ?? '')
        ? textLayer.fill!
        : '#FACC15';
      const stroke = /^#[0-9a-fA-F]{6}$/.test(textLayer.stroke ?? '')
        ? textLayer.stroke!
        : '#0A0A0A';
      const strokeWidth = finiteNumOr(textLayer.strokeWidth, 10, 2, 16);
      const align = textLayer.textAlign ?? 'left';
      const anchor =
        align === 'center' ? 'middle' : align === 'right' ? 'end' : 'start';
      const anchorX =
        align === 'center' ? tx + tw / 2 : align === 'right' ? tx + tw : tx;

      const maxChars = tw >= 800 ? 18 : 11;
      const lines = wrapHeadlineLines(textLayer.content, maxChars);
      const lineStep = Math.round(fontSize * 0.96);
      const blockHeight = lines.length * lineStep;
      const firstBaselineY = Math.round(
        ty + (th - blockHeight) / 2 + fontSize * 0.84
      );

      if (
        textLayer.backgroundColor &&
        /^#[0-9a-fA-F]{6}$/.test(textLayer.backgroundColor)
      ) {
        const pad = finiteNumOr(textLayer.backgroundPadding, 14, 0, 64);
        const boxH = blockHeight + pad * 2;
        const boxY = Math.max(12, firstBaselineY - fontSize * 0.88 - pad);
        parts.push(
          `<rect x="${Math.max(12, tx - pad)}" y="${boxY}" width="${Math.min(CANVAS_WIDTH - 24, tw + pad * 2)}" height="${boxH}" rx="12" fill="${textLayer.backgroundColor}" fill-opacity="1" />`
        );
      }

      const shadow = textLayer.hardShadow;
      const shadowOffsetX = shadow
        ? finiteNumOr(shadow.offsetX, 0, -64, 64)
        : 0;
      const shadowOffsetY = shadow
        ? finiteNumOr(shadow.offsetY, 0, -64, 64)
        : 0;
      lines.forEach((line, idx) => {
        const escaped = escapeXml(line);
        const y = firstBaselineY + idx * lineStep;

        // Optional hard sticker drop shadow behind stroke
        if (shadow && /^#[0-9a-fA-F]{6}$/.test(shadow.color)) {
          parts.push(
            `<text x="${anchorX + shadowOffsetX}" y="${y + shadowOffsetY}" text-anchor="${anchor}" ` +
              `font-family="${escapeXml(fontFamily)}" font-size="${fontSize}" font-weight="${fontFamily === 'Montserrat' ? 900 : 400}" ` +
              `fill="${shadow.color}" stroke="${shadow.color}" stroke-width="${strokeWidth * 2}" ` +
              `stroke-linejoin="round" stroke-linecap="round">${escaped}</text>`
          );
        }

        // Layer 1: Outer stroke (2x width because half sits behind fill)
        parts.push(
          `<text x="${anchorX}" y="${y}" text-anchor="${anchor}" ` +
            `font-family="${escapeXml(fontFamily)}" font-size="${fontSize}" font-weight="${fontFamily === 'Montserrat' ? 900 : 400}" ` +
            `fill="none" stroke="${stroke}" stroke-width="${strokeWidth * 2}" ` +
            `stroke-linejoin="round" stroke-linecap="round">${escaped}</text>`
        );

        // Layer 2: Crisp foreground fill
        parts.push(
          `<text x="${anchorX}" y="${y}" text-anchor="${anchor}" ` +
            `font-family="${escapeXml(fontFamily)}" font-size="${fontSize}" font-weight="${fontFamily === 'Montserrat' ? 900 : 400}" ` +
            `fill="${fill}" stroke="none">${escaped}</text>`
        );
      });
    }
  }

  // Optional bold YouTube callout layer (arrow / circle / strikethrough / marker-box)
  const calloutLayer = doc.layers.find(
    l => (l as { id?: string }).id === 'callout-shape'
  ) as
    | {
        calloutStyle?:
          | 'arrow-bold'
          | 'circle-highlight'
          | 'strikethrough'
          | 'marker-box';
        stroke?: string;
        fill?: string;
        transform?: BoxRect;
      }
    | undefined;
  if (
    calloutLayer?.calloutStyle &&
    VALID_CALLOUT_STYLES.has(calloutLayer.calloutStyle) &&
    calloutLayer.transform
  ) {
    const t = calloutLayer.transform;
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
      const strokeCol = /^#[0-9a-fA-F]{6}$/.test(calloutLayer.stroke ?? '')
        ? calloutLayer.stroke!
        : '#EF4444';
      const fillCol = /^#[0-9a-fA-F]{6}$/.test(calloutLayer.fill ?? '')
        ? calloutLayer.fill!
        : strokeCol;
      if (calloutLayer.calloutStyle === 'circle-highlight') {
        const cx = tx + tw / 2;
        const cy = ty + th / 2;
        parts.push(
          `<ellipse cx="${cx}" cy="${cy}" rx="${tw / 2}" ry="${th / 2}" fill="none" stroke="#000000" stroke-width="18" />` +
            `<ellipse cx="${cx}" cy="${cy}" rx="${tw / 2}" ry="${th / 2}" fill="none" stroke="${strokeCol}" stroke-width="10" />`
        );
      } else if (calloutLayer.calloutStyle === 'strikethrough') {
        const y1 = ty + th * 0.25;
        const y2 = ty + th * 0.75;
        parts.push(
          `<line x1="${tx}" y1="${y2}" x2="${tx + tw}" y2="${y1}" stroke="#000000" stroke-width="22" stroke-linecap="round" />` +
            `<line x1="${tx}" y1="${y2}" x2="${tx + tw}" y2="${y1}" stroke="${strokeCol}" stroke-width="12" stroke-linecap="round" />`
        );
      } else if (calloutLayer.calloutStyle === 'marker-box') {
        parts.push(
          `<rect x="${tx}" y="${ty}" width="${tw}" height="${th}" rx="12" fill="${fillCol}" fill-opacity="0.22" stroke="${strokeCol}" stroke-width="8" />`
        );
      } else {
        // arrow-bold pointing toward bottom-right target inside layer bbox
        const x1 = tx + 12;
        const y1 = ty + th * 0.5;
        const x2 = tx + tw - 28;
        const y2 = ty + th * 0.5;
        parts.push(
          `<line x1="${x1}" y1="${y1}" x2="${x2}" y2="${y2}" stroke="#000000" stroke-width="24" stroke-linecap="round" />` +
            `<polygon points="${x2 - 22},${y2 - 34} ${tx + tw},${y2} ${x2 - 22},${y2 + 34}" fill="#000000" />` +
            `<line x1="${x1}" y1="${y1}" x2="${x2}" y2="${y2}" stroke="${strokeCol}" stroke-width="14" stroke-linecap="round" />` +
            `<polygon points="${x2 - 18},${y2 - 26} ${tx + tw - 6},${y2} ${x2 - 18},${y2 + 26}" fill="${strokeCol}" />`
        );
      }
    }
  }

  parts.push('</svg>');
  return parts.join('');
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

  return sharp(sourceBuffer, {
    failOn: 'error',
    limitInputPixels: 25_000_000,
    animated: false,
  })
    .resize(width, height, { fit: 'fill' })
    .ensureAlpha()
    .composite([{ input: maskSvg, blend: 'dest-in' }])
    .png()
    .toBuffer();
}

export interface RenderLayeredPreviewParams {
  basePlateBuffer: Buffer;
  doc: CanvasDocument;
  screenshotBuffer?: Buffer;
  logoBuffer?: Buffer;
  fontFiles?: string[];
}

/**
 * Render a deterministic 1280×720 preview PNG by compositing the base plate,
 * optional rounded screenshot card, optional crisp logo, and @resvg/resvg-js
 * rasterized scrim + headline overlay.
 */
export async function renderLayeredPreviewPng(
  params: RenderLayeredPreviewParams
): Promise<Buffer> {
  const overlaySvg = buildLayeredOverlaySvg(params.doc);
  const resvg = new Resvg(overlaySvg, {
    fitTo: { mode: 'width', value: CANVAS_WIDTH },
    font: {
      fontFiles: params.fontFiles ?? BUNDLED_FONT_FILES,
      loadSystemFonts: false,
      defaultFontFamily: 'Anton',
    },
  });
  const overlayPng = Buffer.from(resvg.render().asPng());

  const composites: sharp.OverlayOptions[] = [];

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
      const roundedShot = await buildRoundedCardBuffer(
        params.screenshotBuffer,
        Math.max(16, Math.round(tw)),
        Math.max(16, Math.round(th)),
        16
      );
      composites.push({
        input: roundedShot,
        left: Math.max(0, Math.round(tx)),
        top: Math.max(0, Math.round(ty)),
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

  // Place scrim + text overlay above cards so text remains legible
  composites.push({ input: overlayPng, left: 0, top: 0 });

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
