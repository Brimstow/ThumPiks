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
 * matching CanvasEngine's exact transform order:
 *   translate(x + width/2, y + height/2) -> rotate(rad) -> scale(scaleX, scaleY) -> translate(-width/2, -height/2)
 */
export function layerLocalToCanvasPoint(
  localPt: Point2D,
  layerTransform: LayerTransform,
  sourceSize: Size2D
): Point2D {
  const scaleX = layerTransform.scaleX || 1;
  const scaleY = layerTransform.scaleY || 1;
  const cx = layerTransform.x + layerTransform.width / 2;
  const cy = layerTransform.y + layerTransform.height / 2;

  const ux =
    localPt.x * safeRatio(layerTransform.width, sourceSize.width) -
    layerTransform.width / 2;
  const uy =
    localPt.y * safeRatio(layerTransform.height, sourceSize.height) -
    layerTransform.height / 2;

  const sx = ux * scaleX;
  const sy = uy * scaleY;

  const rad = (layerTransform.rotation || 0) * DEG_TO_RAD;
  const cos = Math.cos(rad);
  const sin = Math.sin(rad);

  return {
    x: cx + sx * cos - sy * sin,
    y: cy + sx * sin + sy * cos,
  };
}

/**
 * Inverse-map a point from canvas space into unrotated native source-layer pixel space.
 * Exact MDN inverse of T(cx, cy) · R(r) · S(sx, sy) · T(-w/2, -h/2):
 *   un-translate -> un-rotate (-r) -> un-scale (1/sx, 1/sy) -> restore (+w/2, +h/2) -> source px
 * Clamped to `[0, sourceSize.width - 1]` / `[0, sourceSize.height - 1]`.
 */
export function canvasPointToLayerLocal(
  canvasPt: Point2D,
  layerTransform: LayerTransform,
  sourceSize: Size2D
): Point2D {
  const scaleX = layerTransform.scaleX || 1;
  const scaleY = layerTransform.scaleY || 1;
  const cx = layerTransform.x + layerTransform.width / 2;
  const cy = layerTransform.y + layerTransform.height / 2;

  const dx = canvasPt.x - cx;
  const dy = canvasPt.y - cy;

  const rad = (layerTransform.rotation || 0) * DEG_TO_RAD;
  const cos = Math.cos(rad);
  const sin = Math.sin(rad);

  // Counter-clockwise rotation by -rad (MUST precede un-scale when sx !== sy)
  const rx = dx * cos + dy * sin;
  const ry = -dx * sin + dy * cos;

  const ux = rx / scaleX + layerTransform.width / 2;
  const uy = ry / scaleY + layerTransform.height / 2;

  const localX = ux * safeRatio(sourceSize.width, layerTransform.width);
  const localY = uy * safeRatio(sourceSize.height, layerTransform.height);

  return {
    x: Math.max(0, Math.min(Math.max(0, sourceSize.width - 1), localX)),
    y: Math.max(0, Math.min(Math.max(0, sourceSize.height - 1), localY)),
  };
}

/**
 * Map a tight-cropped child bbox (in unrotated source-layer pixel space) back
 * to an exact Canvas `LayerTransform` matching CanvasEngine's center-pivot convention
 * (pivots at `child.x + childWidth/2, child.y + childHeight/2` BEFORE applying scaleX/scaleY).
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
    x: Math.round((canvasCenter.x - childWidth / 2) * 100) / 100,
    y: Math.round((canvasCenter.y - childHeight / 2) * 100) / 100,
    width: Math.round(childWidth * 100) / 100,
    height: Math.round(childHeight * 100) / 100,
    rotation: sourceLayerTransform.rotation || 0,
    scaleX: parentScaleX,
    scaleY: parentScaleY,
    skewX: sourceLayerTransform.skewX || 0,
    skewY: sourceLayerTransform.skewY || 0,
  };
}
