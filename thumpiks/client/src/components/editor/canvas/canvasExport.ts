/**
 * Decoupled 2x supersampled sRGB offscreen export renderer.
 * Ensures exported thumbnails match YouTube sRGB color space and stay crisp
 * regardless of viewport zoom, DPR, or visible selection handles.
 */

import type {
  AdjustmentState,
  DrawingLayer,
  GroupLayer,
  ImageLayer,
  Layer,
  ShapeLayer,
  TextLayer,
} from '../types/editor.types';
import { getSrgbContext, acquireScratchCanvas, releaseScratchCanvas } from './scratchCanvasPool';
import { ensureFontsLoaded, renderEnhancedTextLayer } from './textRenderEngine';
import { renderEnhancedImageLayer, renderCalloutShape } from './cutoutCompositor';
import { renderScrimLayer } from './scrimContrast';

function loadImageCors(src: string): Promise<HTMLImageElement | null> {
  return new Promise((resolve) => {
    const img = new Image();
    img.crossOrigin = 'anonymous'; // MUST be set BEFORE src (Safari WebKit #291793)
    img.onload = () => resolve(img);
    img.onerror = () => resolve(null);
    img.src = src;
  });
}

function drawShapeFallback(ctx: CanvasRenderingContext2D, layer: ShapeLayer): void {
  const { width, height } = layer.transform;
  ctx.fillStyle = layer.fill;
  ctx.strokeStyle = layer.stroke;
  ctx.lineWidth = layer.strokeWidth;
  switch (layer.shapeType) {
    case 'rectangle':
      ctx.beginPath();
      if (typeof ctx.roundRect === 'function' && layer.cornerRadius) {
        ctx.roundRect(0, 0, width, height, layer.cornerRadius);
      } else {
        ctx.rect(0, 0, width, height);
      }
      ctx.fill();
      if (layer.strokeWidth > 0) ctx.stroke();
      break;
    case 'ellipse':
      ctx.beginPath();
      ctx.ellipse(width / 2, height / 2, Math.abs(width) / 2, Math.abs(height) / 2, 0, 0, Math.PI * 2);
      ctx.fill();
      if (layer.strokeWidth > 0) ctx.stroke();
      break;
    case 'line':
    case 'arrow':
      ctx.beginPath();
      ctx.moveTo(0, height / 2);
      ctx.lineTo(width, height / 2);
      ctx.stroke();
      break;
    default:
      ctx.fillRect(0, 0, width, height);
  }
}

function drawDrawingFallback(ctx: CanvasRenderingContext2D, layer: DrawingLayer): void {
  for (const path of layer.paths) {
    if (path.points.length < 2) continue;
    ctx.save();
    ctx.beginPath();
    ctx.strokeStyle = path.color;
    ctx.lineWidth = path.lineWidth;
    ctx.lineCap = 'round';
    ctx.lineJoin = 'round';
    ctx.globalAlpha = path.opacity / 100;
    ctx.moveTo(path.points[0].x, path.points[0].y);
    for (let i = 1; i < path.points.length; i++) {
      ctx.lineTo(path.points[i].x, path.points[i].y);
    }
    ctx.stroke();
    ctx.restore();
  }
}

export async function renderSceneToSrgbCanvas(opts: {
  layers: Layer[];
  layerOrder: string[];
  width: number;
  height: number;
  backgroundColor: string;
  adjustments?: AdjustmentState;
  supersample?: number;
}): Promise<HTMLCanvasElement> {
  const { layers, layerOrder, width, height, backgroundColor, supersample = 2 } = opts;

  // Await actual caption text fonts before painting
  await ensureFontsLoaded(layers);

  // Preload all unique image sources in parallel (CORS-safe, graceful failure)
  const imageMap = new Map<string, HTMLImageElement>();
  const srcs = Array.from(
    new Set(
      layers
        .filter((l): l is ImageLayer => l.type === 'image' && l.visible && !!l.src)
        .map((l) => l.src)
    )
  );
  await Promise.allSettled(
    srcs.map(async (src) => {
      const loaded = await loadImageCors(src);
      if (loaded) imageMap.set(src, loaded);
    })
  );

  // Cap supersampled backing store to stay well under WebKit 16.7 MP cap
  const effectiveScale = Math.min(
    supersample,
    2560 / Math.max(1, width),
    2560 / Math.max(1, height),
    2
  );
  const scale = Math.max(1, effectiveScale);
  const hiCanvas = acquireScratchCanvas(Math.round(width * scale), Math.round(height * scale));
  const finalCanvas = document.createElement('canvas');
  finalCanvas.width = Math.max(1, Math.round(width));
  finalCanvas.height = Math.max(1, Math.round(height));

  try {
    const hiCtx = getSrgbContext(hiCanvas);
    if (!hiCtx) return finalCanvas;

    hiCtx.save();
    hiCtx.scale(scale, scale);
    hiCtx.fillStyle = backgroundColor || '#1a1a2e';
    hiCtx.fillRect(0, 0, width, height);

    const drawSingle = (ctx: CanvasRenderingContext2D, layer: Layer) => {
      switch (layer.type) {
        case 'image': {
          const img = imageMap.get((layer as ImageLayer).src);
          if (img) renderEnhancedImageLayer(ctx, img, layer as ImageLayer);
          break;
        }
        case 'text':
          renderEnhancedTextLayer(ctx, layer as TextLayer);
          break;
        case 'shape': {
          const sl = layer as ShapeLayer;
          if (sl.scrimConfig) renderScrimLayer(ctx, sl);
          else if (sl.calloutStyle) renderCalloutShape(ctx, sl);
          else drawShapeFallback(ctx, sl);
          break;
        }
        case 'drawing':
          drawDrawingFallback(ctx, layer as DrawingLayer);
          break;
      }
    };

    for (const layerId of layerOrder) {
      const layer = layers.find((l) => l.id === layerId);
      if (!layer || !layer.visible) continue;
      if (layer.type === 'group') {
        const gl = layer as GroupLayer;
        hiCtx.save();
        hiCtx.globalAlpha = gl.opacity / 100;
        hiCtx.globalCompositeOperation = gl.blendMode as GlobalCompositeOperation;
        hiCtx.translate(gl.transform.x + gl.transform.width / 2, gl.transform.y + gl.transform.height / 2);
        hiCtx.rotate((gl.transform.rotation * Math.PI) / 180);
        hiCtx.scale(gl.transform.scaleX, gl.transform.scaleY);
        hiCtx.translate(-gl.transform.width / 2, -gl.transform.height / 2);
        for (const childId of gl.children) {
          const child = layers.find((l) => l.id === childId);
          if (!child || !child.visible || child.type === 'group') continue;
          hiCtx.save();
          hiCtx.globalAlpha = child.opacity / 100;
          hiCtx.globalCompositeOperation = child.blendMode as GlobalCompositeOperation;
          hiCtx.translate(child.transform.x + child.transform.width / 2, child.transform.y + child.transform.height / 2);
          hiCtx.rotate((child.transform.rotation * Math.PI) / 180);
          hiCtx.scale(child.transform.scaleX, child.transform.scaleY);
          hiCtx.translate(-child.transform.width / 2, -child.transform.height / 2);
          drawSingle(hiCtx, child);
          hiCtx.restore();
        }
        hiCtx.restore();
        continue;
      }

      hiCtx.save();
      hiCtx.globalAlpha = layer.opacity / 100;
      hiCtx.globalCompositeOperation = layer.blendMode as GlobalCompositeOperation;
      hiCtx.translate(layer.transform.x + layer.transform.width / 2, layer.transform.y + layer.transform.height / 2);
      hiCtx.rotate((layer.transform.rotation * Math.PI) / 180);
      hiCtx.scale(layer.transform.scaleX, layer.transform.scaleY);
      hiCtx.translate(-layer.transform.width / 2, -layer.transform.height / 2);
      drawSingle(hiCtx, layer);
      hiCtx.restore();
    }

    hiCtx.restore();

    const finalCtx = getSrgbContext(finalCanvas);
    if (finalCtx) {
      finalCtx.imageSmoothingEnabled = true;
      finalCtx.imageSmoothingQuality = 'high';
      finalCtx.drawImage(hiCanvas, 0, 0, hiCanvas.width, hiCanvas.height, 0, 0, finalCanvas.width, finalCanvas.height);
    }
    return finalCanvas;
  } finally {
    releaseScratchCanvas(hiCanvas);
  }
}
