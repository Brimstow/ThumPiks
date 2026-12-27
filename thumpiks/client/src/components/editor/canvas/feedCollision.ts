/**
 * Real-scale YouTube feed geometry & AABB collision detection.
 * YouTube renders duration badges at FIXED CSS pixel dimensions, so the 168x94
 * Up Next / mobile sidebar card is the worst-case occlusion (~18% W x 15-18% H).
 */

import type { Layer, TextLayer } from '../types/editor.types';

export interface DangerZoneRect {
  x: number;
  y: number;
  width: number;
  height: number;
  label: string;
  severity: 'high' | 'medium' | 'low';
}

export interface FeedCollisionWarning {
  layerId: string;
  layerName: string;
  zoneLabel: string;
  severity: 'high' | 'medium' | 'low';
  overlapRatio: number;
}

/**
 * Returns YouTube danger zones mapped onto canonical canvas coordinates (e.g. 1280x720)
 * matching worst-case occlusion at 168x94 sidebar/mobile card scale.
 */
export function getYouTubeDangerZonesScaled(
  canvasWidth: number,
  canvasHeight: number,
  durationText = '12:34'
): DangerZoneRect[] {
  const isHourPlus = durationText.split(':').length >= 3 || durationText.length >= 7;
  // Fixed badge at 168x94: ~38px (12:34) or ~46px (1:23:45) wide + 6px margin, ~18px tall + 6px margin
  const badgeFracW = isHourPlus ? 52 / 168 : 44 / 168;
  const badgeFracH = 24 / 94;

  const badgeW = Math.round(canvasWidth * badgeFracW);
  const badgeH = Math.round(canvasHeight * badgeFracH);
  const hoverW = Math.round(canvasWidth * 0.08);
  const hoverH = Math.round(canvasHeight * 0.11);

  return [
    {
      x: canvasWidth - badgeW,
      y: canvasHeight - badgeH,
      width: badgeW,
      height: badgeH,
      label: `Duration Badge (${durationText})`,
      severity: 'high',
    },
    {
      x: canvasWidth - hoverW,
      y: 0,
      width: hoverW,
      height: hoverH,
      label: 'Watch Later / Queue (hover)',
      severity: 'low',
    },
  ];
}

function getLayerAabb(layer: Layer): { x: number; y: number; width: number; height: number } {
  const { x, y, width, height, scaleX = 1, scaleY = 1, rotation = 0 } = layer.transform;
  const cx = x + width / 2;
  const cy = y + height / 2;
  let pad = 0;
  if (layer.type === 'text') {
    const tl = layer as TextLayer;
    pad =
      (tl.strokeWidth ?? 0) +
      (tl.hardShadow
        ? Math.max(Math.abs(tl.hardShadow.offsetX), Math.abs(tl.hardShadow.offsetY))
        : 0);
  }
  const ex = Math.abs(width * scaleX) / 2 + pad;
  const ey = Math.abs(height * scaleY) / 2 + pad;
  const rad = (rotation * Math.PI) / 180;
  const cos = Math.abs(Math.cos(rad));
  const sin = Math.abs(Math.sin(rad));
  const hx = ex * cos + ey * sin;
  const hy = ex * sin + ey * cos;
  return {
    x: cx - hx,
    y: cy - hy,
    width: hx * 2,
    height: hy * 2,
  };
}

function aabbOverlapArea(
  a: { x: number; y: number; width: number; height: number },
  b: { x: number; y: number; width: number; height: number }
): number {
  const ox = Math.max(0, Math.min(a.x + a.width, b.x + b.width) - Math.max(a.x, b.x));
  const oy = Math.max(0, Math.min(a.y + a.height, b.y + b.height) - Math.max(a.y, b.y));
  return ox * oy;
}

/**
 * Checks visible text layers and non-full-bleed foreground layers against YouTube's
 * 168x94 worst-case duration badge and top-right hover buttons.
 */
export function detectFeedCollisions(
  layers: Layer[],
  canvasWidth: number,
  canvasHeight: number,
  durationText = '12:34'
): FeedCollisionWarning[] {
  const zones = getYouTubeDangerZonesScaled(canvasWidth, canvasHeight, durationText);
  const warnings: FeedCollisionWarning[] = [];
  const canvasArea = Math.max(1, canvasWidth * canvasHeight);

  for (const layer of layers) {
    if (!layer.visible) continue;
    // Skip full-bleed backgrounds, scrims, and empty drawings
    if (layer.type === 'shape' && 'scrimConfig' in layer && layer.scrimConfig) continue;
    if (layer.type === 'drawing') continue;
    if (layer.type === 'image') {
      const area = Math.abs(layer.transform.width * layer.transform.height);
      if (area >= canvasArea * 0.85) continue;
    }

    const box = getLayerAabb(layer);
    const layerArea = Math.max(1, box.width * box.height);

    for (const zone of zones) {
      const overlap = aabbOverlapArea(box, zone);
      if (overlap > 0) {
        warnings.push({
          layerId: layer.id,
          layerName:
            layer.name?.trim() ||
            (layer.type === 'text'
              ? (layer as TextLayer).content.slice(0, 24) || 'Text layer'
              : layer.type),
          zoneLabel: zone.label,
          severity: zone.severity,
          overlapRatio: Math.round((overlap / layerArea) * 100) / 100,
        });
      }
    }
  }

  return warnings;
}

/** Evaluates YouTube title truncation risk for mobile/sidebar (50 chars) and desktop (70 chars). */
export function evaluateTitleTruncation(title: string): {
  length: number;
  level: 'ok' | 'sidebar-warning' | 'desktop-truncated';
  message: string;
} {
  const len = title.trim().length;
  if (len > 70) {
    return {
      length: len,
      level: 'desktop-truncated',
      message: `${len}/70 chars — likely truncated on both desktop and mobile`,
    };
  }
  if (len > 50) {
    return {
      length: len,
      level: 'sidebar-warning',
      message: `${len}/50 chars — may truncate on mobile and sidebar cards`,
    };
  }
  return {
    length: len,
    level: 'ok',
    message: `${len}/50 chars — fits cleanly across feeds`,
  };
}
