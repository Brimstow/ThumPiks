/**
 * Shared Layer Effect & Parent Transform Helpers
 * Used identically by both live CanvasEngine rendering and offscreen sRGB export
 * so exported thumbnails match on-screen artwork 1:1.
 */

import type { Layer, LayerEffect } from '../types/editor.types';

/** Convert hex color + opacity (0-100) to rgba string. */
export function hexToRgba(hex: string, opacity: number): string {
  const h = (hex || '#000000').replace('#', '');
  const full = h.length === 3 ? h.split('').map((c) => c + c).join('') : h;
  const r = parseInt(full.substring(0, 2), 16) || 0;
  const g = parseInt(full.substring(2, 4), 16) || 0;
  const b = parseInt(full.substring(4, 6), 16) || 0;
  return `rgba(${r}, ${g}, ${b}, ${opacity / 100})`;
}

/**
 * Apply pre-draw effects (shadow, glow, blur, bevel) to context before content render.
 * Per WHATWG Canvas 2D spec, shadowOffsetX/Y and shadowBlur are NOT scaled by ctx.scale(),
 * so renderScale MUST be passed on supersampled exports.
 */
export function applyPreDrawEffects(
  ctx: CanvasRenderingContext2D,
  effects: LayerEffect[],
  renderScale = 1
): void {
  const sFactor = Number.isFinite(renderScale) && renderScale > 0 ? renderScale : 1;
  for (const effect of effects) {
    if (!effect.enabled) continue;
    const s = effect.settings;

    switch (effect.type) {
      case 'shadow': {
        const color = (s.color as string) || '#000000';
        const opacity = (s.opacity as number) ?? 80;
        ctx.shadowColor = hexToRgba(color, opacity);
        ctx.shadowOffsetX = ((s.offsetX as number) ?? 4) * sFactor;
        ctx.shadowOffsetY = ((s.offsetY as number) ?? 4) * sFactor;
        ctx.shadowBlur = ((s.blur as number) ?? 8) * sFactor;
        break;
      }
      case 'glow': {
        const color = (s.color as string) || '#FFFF00';
        const opacity = (s.opacity as number) ?? 90;
        ctx.shadowColor = hexToRgba(color, opacity);
        ctx.shadowOffsetX = ((s.offsetX as number) ?? 0) * sFactor;
        ctx.shadowOffsetY = ((s.offsetY as number) ?? 0) * sFactor;
        ctx.shadowBlur = ((s.blur as number) ?? 15) * sFactor;
        break;
      }
      case 'blur': {
        const radius = ((s.radius as number) ?? 4) * sFactor;
        ctx.filter = `blur(${radius}px)`;
        break;
      }
      case 'bevel': {
        const lightColor = (s.lightColor as string) || '#FFFFFF';
        const opacity = (s.opacity as number) ?? 70;
        const depth = (s.depth as number) ?? 3;
        const angle = (s.angle as number) ?? 135;
        const rad = (angle * Math.PI) / 180;
        ctx.shadowColor = hexToRgba(lightColor, opacity);
        ctx.shadowOffsetX = Math.cos(rad) * depth * sFactor;
        ctx.shadowOffsetY = Math.sin(rad) * depth * sFactor;
        ctx.shadowBlur = depth * sFactor;
        break;
      }
    }
  }
}

/** Apply post-draw effects (stroke outline) after content render. */
export function applyPostDrawEffects(
  ctx: CanvasRenderingContext2D,
  layer: Layer,
  effects: LayerEffect[]
): void {
  for (const effect of effects) {
    if (!effect.enabled || effect.type !== 'stroke') continue;
    const s = effect.settings;
    const color = (s.color as string) || '#000000';
    const opacity = (s.opacity as number) ?? 100;
    const width = (s.width as number) ?? 3;
    const { width: lw, height: lh } = layer.transform;

    ctx.strokeStyle = hexToRgba(color, opacity);
    ctx.lineWidth = width;
    ctx.strokeRect(0, 0, lw, lh);
  }
}

/** Reset all effect-related ctx state. */
export function resetEffectState(ctx: CanvasRenderingContext2D): void {
  ctx.shadowColor = 'transparent';
  ctx.shadowOffsetX = 0;
  ctx.shadowOffsetY = 0;
  ctx.shadowBlur = 0;
  ctx.filter = 'none';
}

/**
 * Walks parentId group ancestors (with cycle detection) and applies their transforms
 * top-down before applying the child layer's own transform.
 */
export function applyParentTransformChain(
  ctx: CanvasRenderingContext2D,
  layer: Layer,
  layers: Layer[]
): void {
  const ancestors: Layer[] = [];
  const visited = new Set<string>([layer.id]);
  let currParentId = layer.parentId;
  while (currParentId && !visited.has(currParentId)) {
    visited.add(currParentId);
    const parent = layers.find((l) => l.id === currParentId);
    if (!parent || parent.type !== 'group') break;
    ancestors.unshift(parent);
    currParentId = parent.parentId;
  }
  for (const parent of ancestors) {
    const pt = parent.transform;
    ctx.translate(pt.x + pt.width / 2, pt.y + pt.height / 2);
    ctx.rotate((pt.rotation * Math.PI) / 180);
    ctx.scale(pt.scaleX, pt.scaleY);
    ctx.translate(-pt.width / 2, -pt.height / 2);
  }
}
