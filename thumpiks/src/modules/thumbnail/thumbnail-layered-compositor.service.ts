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

const FONT_DIR = path.resolve(__dirname, '../../../assets/fonts');
export const BUNDLED_FONT_FILES = [
  path.join(FONT_DIR, 'Anton-Regular.ttf'),
  path.join(FONT_DIR, 'BebasNeue-Regular.ttf'),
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
}

interface ScrimSpec {
  direction: 'left' | 'right' | 'top' | 'bottom';
  color: string;
  opacity: number;
  coverage: number;
  targetContrast: number;
}

interface BoxRect {
  x: number;
  y: number;
  width: number;
  height: number;
}

export function escapeXml(raw: string): string {
  return raw
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

export function scrimSpecForLane(bet: PlannedBet): ScrimSpec {
  const color = bet.palette.scrimColor || '#090B10';
  switch (bet.textLane) {
    case 'left-third':
      return {
        direction: 'left',
        color,
        opacity: 0.72,
        coverage: 0.52,
        targetContrast: 7.0,
      };
    case 'right-third':
      return {
        direction: 'right',
        color,
        opacity: 0.72,
        coverage: 0.52,
        targetContrast: 7.0,
      };
    case 'top-band':
      return {
        direction: 'top',
        color,
        opacity: 0.7,
        coverage: 0.44,
        targetContrast: 7.0,
      };
    case 'bottom-band':
      return {
        direction: 'bottom',
        color,
        opacity: 0.76,
        coverage: 0.46,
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

export function clampRectOutOfDurationCorner(rect: BoxRect): BoxRect {
  const right = rect.x + rect.width;
  const bottom = rect.y + rect.height;
  if (right > SAFE_ZONE_DURATION_X && bottom > SAFE_ZONE_DURATION_Y) {
    const newY = Math.max(24, SAFE_ZONE_DURATION_Y - rect.height - 16);
    return {
      ...rect,
      y: newY,
    };
  }
  return rect;
}

export function computeScreenshotBox(
  bet: PlannedBet,
  aspectRatio = 16 / 10
): BoxRect {
  const safeAspect = Math.max(0.5, Math.min(3.0, aspectRatio));
  const slot = bet.assetSlot;
  const maxW = slot
    ? Math.max(260, Math.min(540, Math.round(slot.width * CANVAS_WIDTH)))
    : 450;
  const maxH = slot
    ? Math.max(160, Math.min(400, Math.round(slot.height * CANVAS_HEIGHT)))
    : 340;

  let w = maxW;
  let h = Math.round(w / safeAspect);
  if (h > maxH) {
    h = maxH;
    w = Math.round(h * safeAspect);
  }
  w = Math.max(120, w);
  h = Math.max(80, h);

  if (slot) {
    return clampRectOutOfDurationCorner({
      x: Math.round(slot.x * CANVAS_WIDTH),
      y: Math.round(slot.y * CANVAS_HEIGHT),
      width: w,
      height: h,
    });
  }
  if (bet.textLane === 'left-third') {
    return clampRectOutOfDurationCorner({
      x: 750,
      y: 120,
      width: w,
      height: h,
    });
  }
  if (bet.textLane === 'right-third') {
    return clampRectOutOfDurationCorner({ x: 72, y: 120, width: w, height: h });
  }
  return clampRectOutOfDurationCorner({ x: 720, y: 270, width: w, height: h });
}

export function computeLogoBox(bet: PlannedBet, aspectRatio = 1): BoxRect {
  const safeAspect = Math.max(0.4, Math.min(4, aspectRatio));
  const maxDim = 128;
  const width = safeAspect >= 1 ? maxDim : Math.round(maxDim * safeAspect);
  const height = safeAspect >= 1 ? Math.round(maxDim / safeAspect) : maxDim;
  // Place logo clear of headline lane, default screenshot slot, and bottom-right 12:34 pill
  if (bet.textLane === 'left-third' || bet.textLane === 'bottom-band') {
    return { x: CANVAS_WIDTH - width - 44, y: 36, width, height };
  }
  return { x: 44, y: CANVAS_HEIGHT - height - 36, width, height };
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
  const scrim = scrimSpecForLane(bet);
  const { rect: rawTextRect, align } = textBoxForLane(bet.textLane);
  const textRect = clampRectOutOfDurationCorner(rawTextRect);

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
  if (screenshotUrl) {
    const shotRect = computeScreenshotBox(bet, params.screenshotAspectRatio);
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
  if (logoUrl) {
    const logoRect = computeLogoBox(bet, params.logoAspectRatio);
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
  const maxChars =
    bet.textLane === 'top-band' || bet.textLane === 'bottom-band' ? 18 : 11;
  const lineCount = wrapHeadlineLines(headline, maxChars).length;
  const fontSize =
    bet.textLane === 'top-band' || bet.textLane === 'bottom-band'
      ? lineCount === 1
        ? 108
        : 88
      : lineCount === 1
        ? 104
        : lineCount === 2
          ? 92
          : 74;

  layers.push({
    ...makeBaseLayerFields('headline-text', 'Headline Text', 'text', textRect),
    content: headline,
    fontFamily: preset.fontFamily,
    fontSize,
    fontWeight: preset.fontFamily === 'Montserrat' ? 900 : 400,
    fontStyle: 'normal',
    textAlign: align,
    verticalAlign: 'middle',
    fill: bet.palette.primary || preset.fill,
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
    parts.push(
      `<defs><linearGradient id="scrim" ${coords}>` +
        `<stop offset="0%" stop-color="${safeColor}" stop-opacity="${safeOpacity.toFixed(2)}" />` +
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
          `<rect x="${Math.max(12, tx - pad)}" y="${boxY}" width="${Math.min(CANVAS_WIDTH - 24, tw + pad * 2)}" height="${boxH}" rx="12" fill="${textLayer.backgroundColor}" fill-opacity="0.92" />`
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
