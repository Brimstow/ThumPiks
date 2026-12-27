/**
 * Pure 2D affine coordinate mapping between Canvas space and unrotated native
 * source-layer pixel space. Used by Tier 1 Quick Decompose, Tier 2 Targeted /
 * Recursive Sub-Grab (including rotated/scaled layers), and Tier 3 Grab Text.
 */

import type { LayerTransform } from '../types/editor.types';

export interface PixelBounds {
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface Point2D {
  x: number;
  y: number;
}

export interface Size2D {
  width: number;
  height: number;
}

const DEG_TO_RAD = Math.PI / 180;

function safeRatio(num: number, den: number): number {
  if (!Number.isFinite(den) || den <= 0) return 1;
  return num / den;
}

/**
 * Forward-map a point from native unrotated source pixel space into canvas space,
 * respecting layer translation, display size, scaleX/scaleY, and center-pivot rotation.
 */
export function layerLocalToCanvasPoint(
  localPt: Point2D,
  layerTransform: LayerTransform,
  sourceSize: Size2D
): Point2D {
  const scaleX = layerTransform.scaleX || 1;
  const scaleY = layerTransform.scaleY || 1;
  const dispScaleX = safeRatio(layerTransform.width, sourceSize.width) * scaleX;
  const dispScaleY = safeRatio(layerTransform.height, sourceSize.height) * scaleY;

  const cx = layerTransform.x + (layerTransform.width * scaleX) / 2;
  const cy = layerTransform.y + (layerTransform.height * scaleY) / 2;

  const dx = (localPt.x - sourceSize.width / 2) * dispScaleX;
  const dy = (localPt.y - sourceSize.height / 2) * dispScaleY;

  const rad = (layerTransform.rotation || 0) * DEG_TO_RAD;
  const cos = Math.cos(rad);
  const sin = Math.sin(rad);

  return {
    x: cx + dx * cos - dy * sin,
    y: cy + dx * sin + dy * cos,
  };
}

/**
 * Inverse-map a point from canvas space into unrotated native source-layer pixel space.
 * Clamped to `[0, sourceSize.width - 1]` / `[0, sourceSize.height - 1]`.
 */
export function canvasPointToLayerLocal(
  canvasPt: Point2D,
  layerTransform: LayerTransform,
  sourceSize: Size2D
): Point2D {
  const scaleX = layerTransform.scaleX || 1;
  const scaleY = layerTransform.scaleY || 1;
  const dispScaleX = safeRatio(layerTransform.width, sourceSize.width) * scaleX;
  const dispScaleY = safeRatio(layerTransform.height, sourceSize.height) * scaleY;

  const cx = layerTransform.x + (layerTransform.width * scaleX) / 2;
  const cy = layerTransform.y + (layerTransform.height * scaleY) / 2;

  const tx = canvasPt.x - cx;
  const ty = canvasPt.y - cy;

  const rad = -(layerTransform.rotation || 0) * DEG_TO_RAD;
  const cos = Math.cos(rad);
  const sin = Math.sin(rad);

  const rx = tx * cos - ty * sin;
  const ry = tx * sin + ty * cos;

  const localX = rx / (dispScaleX || 1) + sourceSize.width / 2;
  const localY = ry / (dispScaleY || 1) + sourceSize.height / 2;

  return {
    x: Math.max(0, Math.min(Math.max(0, sourceSize.width - 1), localX)),
    y: Math.max(0, Math.min(Math.max(0, sourceSize.height - 1), localY)),
  };
}

/**
 * Map a tight-cropped child bbox (in unrotated source-layer pixel space) back
 * to an exact Canvas `LayerTransform` matching the parent layer's scale & rotation.
 */
export function localBboxToCanvasTransform(
  bounds: PixelBounds,
  sourceLayerTransform: LayerTransform,
  sourceSize: Size2D
): LayerTransform {
  const parentScaleX = sourceLayerTransform.scaleX || 1;
  const parentScaleY = sourceLayerTransform.scaleY || 1;
  const childWidth = Math.max(
    1,
    bounds.width * safeRatio(sourceLayerTransform.width, sourceSize.width)
  );
  const childHeight = Math.max(
    1,
    bounds.height * safeRatio(sourceLayerTransform.height, sourceSize.height)
  );

  const localCenter: Point2D = {
    x: bounds.x + bounds.width / 2,
    y: bounds.y + bounds.height / 2,
  };
  const canvasCenter = layerLocalToCanvasPoint(
    localCenter,
    sourceLayerTransform,
    sourceSize
  );

  return {
    x: Math.round((canvasCenter.x - (childWidth * parentScaleX) / 2) * 100) / 100,
    y: Math.round((canvasCenter.y - (childHeight * parentScaleY) / 2) * 100) / 100,
    width: Math.round(childWidth * 100) / 100,
    height: Math.round(childHeight * 100) / 100,
    rotation: sourceLayerTransform.rotation || 0,
    scaleX: parentScaleX,
    scaleY: parentScaleY,
    skewX: sourceLayerTransform.skewX || 0,
    skewY: sourceLayerTransform.skewY || 0,
  };
}
