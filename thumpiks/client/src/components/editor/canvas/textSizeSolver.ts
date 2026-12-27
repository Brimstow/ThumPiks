/**
 * Deterministic Grab Text -> native PR #38 TextLayer solver.
 * Computes exact fontSize via Canvas 2D ctx.measureText() width-anchored +
 * height-verified sizing (with pure metric fallback when document is absent in Jest).
 */

import type { LayerTransform, TextLayer } from '../types/editor.types';
import {
  localBboxToCanvasTransform,
  type PixelBounds,
  type Size2D,
} from './layerCoordinateMap';

export interface GrabbedTextBlockInput {
  text: string;
  bounds: PixelBounds;
  fontFamily:
    | 'Anton'
    | 'Bebas Neue'
    | 'Oswald'
    | 'Archivo Black'
    | 'Montserrat'
    | 'Inter'
    | 'Bangers'
    | 'Impact';
  fontWeight: number;
  fontStyle: 'normal' | 'italic';
  textAlign: 'left' | 'center' | 'right';
  isUppercase: boolean;
  rotationDeg: number;
  fill: string;
  stroke: string | null;
  strokeWidth: number;
  hasShadow: boolean;
  confidence: number;
}

const PROBE_SIZE = 100;

function getMeasureCtx(): CanvasRenderingContext2D | null {
  if (typeof document === 'undefined') return null;
  try {
    const c = document.createElement('canvas');
    c.width = 1;
    c.height = 1;
    return c.getContext('2d');
  } catch {
    return null;
  }
}

export function estimateFontSizeForBox(
  text: string,
  fontFamily: string,
  fontWeight: number,
  fontStyle: 'normal' | 'italic',
  boxWidth: number,
  boxHeight: number,
  strokeWidth = 0,
  lineHeight = 0.96
): number {
  const lines = text
    .split('\n')
    .map(l => l.trim())
    .filter(l => l.length > 0);
  const lineCount = Math.max(1, lines.length);
  const longestLine = lines.reduce(
    (a, b) => (b.length > a.length ? b : a),
    text || 'A'
  );

  const availW = Math.max(8, boxWidth - strokeWidth * 2);
  const availH = Math.max(8, boxHeight - strokeWidth * 2);
  const perLineH = availH / (lineCount > 1 ? 1 + (lineCount - 1) * lineHeight : 1);

  const ctx = getMeasureCtx();
  if (ctx) {
    ctx.font = `${fontStyle} ${fontWeight} ${PROBE_SIZE}px "${fontFamily}", Impact, sans-serif`;
    const m = ctx.measureText(longestLine);
    const probeAscent = m.actualBoundingBoxAscent || PROBE_SIZE * 0.72;
    const probeDescent = m.actualBoundingBoxDescent || PROBE_SIZE * 0.08;
    const probeH = Math.max(10, probeAscent + probeDescent);
    const probeW = Math.max(10, m.width);

    const sizeH = (perLineH / probeH) * PROBE_SIZE;
    const sizeW = (availW / probeW) * PROBE_SIZE;

    const relDiff = Math.abs(sizeW - sizeH) / Math.max(1, sizeW);
    const chosen = relDiff <= 0.18 ? (sizeW + sizeH) / 2 : Math.min(sizeW, sizeH);
    return Math.max(12, Math.min(420, Math.round(chosen)));
  }

  // Deterministic non-DOM fallback (node/Jest environment)
  const isCondensed =
    fontFamily === 'Anton' ||
    fontFamily === 'Bebas Neue' ||
    fontFamily === 'Oswald' ||
    fontFamily === 'Impact';
  const avgGlyphRatio = isCondensed ? 0.46 : 0.62;
  const sizeH = perLineH / 0.78;
  const sizeW = availW / Math.max(1, longestLine.length * avgGlyphRatio);
  const chosen = Math.min(sizeH, sizeW * 1.15);
  return Math.max(12, Math.min(420, Math.round(chosen)));
}

export function solveGrabbedTextLayer(
  block: GrabbedTextBlockInput,
  sourceLayerTransform: LayerTransform,
  sourceSize: Size2D
): Omit<TextLayer, 'id'> {
  const mapped = localBboxToCanvasTransform(
    block.bounds,
    sourceLayerTransform,
    sourceSize
  );

  const scaleFactor =
    sourceSize.width > 0 ? sourceLayerTransform.width / sourceSize.width : 1;
  const displayStrokeWidth = block.stroke
    ? Math.max(2, Math.round(block.strokeWidth * scaleFactor))
    : 0;

  const content = block.isUppercase ? block.text.toUpperCase() : block.text;
  const lineCount = Math.max(1, content.split('\n').length);
  const lineHeight = lineCount > 1 ? 0.94 : 1.0;

  const fontSize = estimateFontSizeForBox(
    content,
    block.fontFamily,
    block.fontWeight,
    block.fontStyle,
    mapped.width,
    mapped.height,
    displayStrokeWidth,
    lineHeight
  );

  const totalRotation =
    (sourceLayerTransform.rotation || 0) + (block.rotationDeg || 0);

  return {
    name: `Text: ${content.replace(/\n/g, ' ').slice(0, 24)}`,
    type: 'text',
    visible: true,
    locked: false,
    opacity: 100,
    blendMode: 'normal',
    transform: {
      ...mapped,
      rotation: Math.round(totalRotation * 100) / 100,
    },
    effects: [],
    content,
    fontFamily: block.fontFamily,
    fontSize,
    fontWeight: block.fontWeight || 900,
    fontStyle: block.fontStyle || 'normal',
    textAlign: block.textAlign || 'center',
    verticalAlign: 'middle',
    fill: block.fill || '#ffffff',
    ...(block.stroke ? { stroke: block.stroke, strokeWidth: displayStrokeWidth } : {}),
    outerStroke: true,
    letterSpacing: -1,
    lineHeight,
    textDecoration: 'none',
    textTransform: block.isUppercase ? 'uppercase' : 'none',
    hardShadow: block.hasShadow
      ? {
          offsetX: Math.max(3, Math.round(fontSize * 0.04)),
          offsetY: Math.max(4, Math.round(fontSize * 0.05)),
          color: 'rgba(0,0,0,0.9)',
        }
      : null,
    autoWidth: true,
  };
}
