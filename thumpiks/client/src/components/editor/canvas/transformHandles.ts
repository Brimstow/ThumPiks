/**
 * Pure geometry helpers for interactive rotated bounding-box selection handles
 * (8 resize handles + top rotation handle) and proportional TextLayer corner scaling.
 */

import type { Layer, LayerTransform, TextLayer } from '../types/editor.types';

export type HandleId = 'nw' | 'n' | 'ne' | 'e' | 'se' | 's' | 'sw' | 'w' | 'rotate';

export interface HandlePosition {
  id: HandleId;
  x: number; // canvas coordinates
  y: number;
}

export const ROTATE_HANDLE_OFFSET = 28;
const MIN_LAYER_SIZE = 16;

function degToRad(deg: number): number {
  return (deg * Math.PI) / 180;
}

/** Transforms a local point relative to layer center into canvas coordinates. */
export function localToCanvas(
  cx: number,
  cy: number,
  lx: number,
  ly: number,
  rotationDeg: number
): { x: number; y: number } {
  const rad = degToRad(rotationDeg);
  const cos = Math.cos(rad);
  const sin = Math.sin(rad);
  return {
    x: cx + lx * cos - ly * sin,
    y: cy + lx * sin + ly * cos,
  };
}

/** Transforms a canvas point into layer-local coordinates relative to center. */
export function canvasToLocal(
  cx: number,
  cy: number,
  px: number,
  py: number,
  rotationDeg: number
): { x: number; y: number } {
  const rad = degToRad(-rotationDeg);
  const cos = Math.cos(rad);
  const sin = Math.sin(rad);
  const dx = px - cx;
  const dy = py - cy;
  return {
    x: dx * cos - dy * sin,
    y: dx * sin + dy * cos,
  };
}

/** Returns true when side resize handles (n/s/e/w) should be hidden (Canva rule for curved text). */
export function shouldHideSideHandles(layer: Layer): boolean {
  if (layer.type !== 'text') return false;
  const tl = layer as TextLayer;
  return (tl.curve ?? 0) !== 0 && (tl.warpType ?? 'none') === 'none';
}

/** Returns canvas positions for resize handles + top rotation handle (hiding n/e/s/w when hideSideHandles is true). */
export function getHandlePositions(
  transform: LayerTransform,
  rotateOffset = ROTATE_HANDLE_OFFSET,
  hideSideHandles = false
): HandlePosition[] {
  const cx = transform.x + transform.width / 2;
  const cy = transform.y + transform.height / 2;
  const hw = transform.width / 2;
  const hh = transform.height / 2;
  const rot = transform.rotation || 0;

  const locals: Array<{ id: HandleId; lx: number; ly: number }> = [
    { id: 'nw', lx: -hw, ly: -hh },
    { id: 'n', lx: 0, ly: -hh },
    { id: 'ne', lx: hw, ly: -hh },
    { id: 'e', lx: hw, ly: 0 },
    { id: 'se', lx: hw, ly: hh },
    { id: 's', lx: 0, ly: hh },
    { id: 'sw', lx: -hw, ly: hh },
    { id: 'w', lx: -hw, ly: 0 },
    { id: 'rotate', lx: 0, ly: -hh - rotateOffset },
  ];

  const filtered = hideSideHandles
    ? locals.filter((h) => h.id.length === 2 || h.id === 'rotate')
    : locals;

  return filtered.map(({ id, lx, ly }) => {
    const pt = localToCanvas(cx, cy, lx, ly, rot);
    return { id, x: pt.x, y: pt.y };
  });
}

/** Returns the hit handle id if pointer is within hitRadius (in canvas coords), else null. */
export function hitTestHandles(
  px: number,
  py: number,
  transform: LayerTransform,
  hitRadius = 10,
  rotateOffset = ROTATE_HANDLE_OFFSET,
  hideSideHandles = false
): HandleId | null {
  const handles = getHandlePositions(transform, rotateOffset, hideSideHandles);
  // Check rotate handle first so it doesn't collide with 'n'
  for (let i = handles.length - 1; i >= 0; i--) {
    const h = handles[i];
    const dist = Math.hypot(px - h.x, py - h.y);
    if (dist <= hitRadius) {
      return h.id;
    }
  }
  return null;
}

export function getHandleCursor(handle: HandleId): string {
  switch (handle) {
    case 'nw':
    case 'se':
      return 'nwse-resize';
    case 'ne':
    case 'sw':
      return 'nesw-resize';
    case 'n':
    case 's':
      return 'ns-resize';
    case 'e':
    case 'w':
      return 'ew-resize';
    case 'rotate':
      return 'grab';
  }
}

/** Returns true if canvas point lies inside the rotated layer bounding box. */
export function hitTestRotatedBox(
  px: number,
  py: number,
  transform: LayerTransform
): boolean {
  const cx = transform.x + transform.width / 2;
  const cy = transform.y + transform.height / 2;
  const local = canvasToLocal(cx, cy, px, py, transform.rotation || 0);
  return (
    Math.abs(local.x) <= Math.abs(transform.width) / 2 &&
    Math.abs(local.y) <= Math.abs(transform.height) / 2
  );
}

/** Computes snapped rotation angle from pointer position relative to layer center. */
export function computeRotatedAngle(
  transform: LayerTransform,
  px: number,
  py: number,
  snapTo15 = false
): number {
  const cx = transform.x + transform.width / 2;
  const cy = transform.y + transform.height / 2;
  let deg = (Math.atan2(py - cy, px - cx) * 180) / Math.PI + 90;
  // Normalize to (-180, 180]
  while (deg > 180) deg -= 360;
  while (deg <= -180) deg += 360;
  if (snapTo15) {
    deg = Math.round(deg / 15) * 15;
  }
  return Math.round(deg * 10) / 10;
}

/**
 * Computes updated layer transform (and proportional fontSize for corner-dragged TextLayers)
 * when dragging a resize handle.
 */
export function computeResizedLayerUpdates(
  layer: Layer,
  startTransform: LayerTransform,
  startFontSize: number | undefined,
  handle: Exclude<HandleId, 'rotate'>,
  px: number,
  py: number,
  preserveAspect = false
): Partial<Layer> {
  const cx = startTransform.x + startTransform.width / 2;
  const cy = startTransform.y + startTransform.height / 2;
  const rot = startTransform.rotation || 0;
  const local = canvasToLocal(cx, cy, px, py, rot);

  const halfW = startTransform.width / 2;
  const halfH = startTransform.height / 2;
  let left = -halfW;
  let right = halfW;
  let top = -halfH;
  let bottom = halfH;

  if (handle.includes('w')) left = Math.min(right - MIN_LAYER_SIZE, local.x);
  if (handle.includes('e')) right = Math.max(left + MIN_LAYER_SIZE, local.x);
  if (handle.includes('n')) top = Math.min(bottom - MIN_LAYER_SIZE, local.y);
  if (handle.includes('s')) bottom = Math.max(top + MIN_LAYER_SIZE, local.y);

  let newW = right - left;
  let newH = bottom - top;

  const isCorner = handle.length === 2;
  const shouldLock = isCorner && (preserveAspect || layer.type === 'text');
  if (shouldLock && startTransform.height > 0 && startTransform.width > 0) {
    const aspect = startTransform.width / startTransform.height;
    const scaleW = newW / startTransform.width;
    const scaleH = newH / startTransform.height;
    const scale = Math.max(scaleW, scaleH);
    newW = Math.max(MIN_LAYER_SIZE, startTransform.width * scale);
    newH = Math.max(MIN_LAYER_SIZE, newW / aspect);

    if (handle.includes('w')) left = right - newW;
    else right = left + newW;
    if (handle.includes('n')) top = bottom - newH;
    else bottom = top + newH;
  }

  const localMidX = (left + right) / 2;
  const localMidY = (top + bottom) / 2;
  const newCenter = localToCanvas(cx, cy, localMidX, localMidY, rot);

  const nextTransform: LayerTransform = {
    ...startTransform,
    x: newCenter.x - newW / 2,
    y: newCenter.y - newH / 2,
    width: newW,
    height: newH,
    scaleX: 1,
    scaleY: 1,
  };

  if (layer.type === 'text' && isCorner && startFontSize && startTransform.height > 0) {
    const ratio = newH / startTransform.height;
    const nextFontSize = Math.max(8, Math.min(260, Math.round(startFontSize * ratio)));
    return {
      transform: nextTransform,
      fontSize: nextFontSize,
    } as Partial<TextLayer>;
  }

  // Dragging left/right side handle on flat TextLayer switches Point Text -> fixed-width Area Text
  if (layer.type === 'text' && (handle === 'e' || handle === 'w')) {
    return {
      transform: nextTransform,
      autoWidth: false,
    } as Partial<TextLayer>;
  }

  return { transform: nextTransform };
}
