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
  LayerEffect,
  ShapeLayer,
  TextLayer,
} from '../types/editor.types';
import { getSrgbContext, acquireScratchCanvas, releaseScratchCanvas } from './scratchCanvasPool';
import { ensureFontsLoaded, renderEnhancedTextLayer } from './textRenderEngine';
import { preloadLayerTextures } from './textTextureCache';
import { preloadCustomFontsForLayers } from './customFontCache';
import {
  renderEnhancedImageLayer,
  renderCalloutShape,
  renderFrameBorderLayer,
  renderHeaderBarLayer,
  renderSocialCardLayer,
  resolveSyncedForegroundLayer,
} from './cutoutCompositor';
import { renderScrimLayer } from './scrimContrast';
import {
  applyParentTransformChain,
  applyPostDrawEffects,
  applyPreDrawEffects,
  resetEffectState,
} from './layerEffects';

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
      ctx.moveTo(0, 0);
      ctx.lineTo(width, height);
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

  // Await actual caption text fonts, custom uploaded fonts, and custom textures before painting
  const [, customFontPreload, texturePreload] = await Promise.all([
    ensureFontsLoaded(layers),
    preloadCustomFontsForLayers(layers),
    preloadLayerTextures(layers),
  ]);
  if (customFontPreload.failedAliases.length > 0) {
    throw new Error(
      `Cannot export: failed to load custom font(s): ${customFontPreload.failedAliases.join(', ')}`
    );
  }
  if (texturePreload.failedAssetIds.length > 0) {
    throw new Error(
      `Cannot export: failed to load custom texture(s): ${texturePreload.failedAssetIds.join(', ')}`
    );
  }

  // Preload all unique visible image sources in parallel (CORS-safe, report failures)
  const imageMap = new Map<string, HTMLImageElement>();
  const visibleImages = layers.filter(
    (l): l is ImageLayer => l.type === 'image' && l.visible && !!l.src
  );
  const srcs = Array.from(new Set(visibleImages.map((l) => l.src)));
  await Promise.allSettled(
    srcs.map(async (src) => {
      const loaded = await loadImageCors(src);
      if (loaded) imageMap.set(src, loaded);
    })
  );

  const failedLayers = visibleImages
    .filter((l) => !imageMap.has(l.src))
    .map((l) => l.name?.trim() || l.id);
  if (failedLayers.length > 0) {
    throw new Error(
      `Cannot export: failed to load image layer(s): ${failedLayers.join(', ')}`
    );
  }

  // Clamp supersampled backing store to both WebKit 4096px dim limit and 16.7 MP area cap
  const MAX_DIM = 4096;
  const MAX_AREA = 16_777_216;
  const targetW = Math.max(1, Math.round(width));
  const targetH = Math.max(1, Math.round(height));
  const rawScale = Math.min(
    supersample,
    MAX_DIM / Math.max(targetW, targetH),
    Math.sqrt(MAX_AREA / (targetW * targetH))
  );
  const backingW = Math.max(1, Math.min(MAX_DIM, Math.round(targetW * rawScale)));
  const backingH = Math.max(1, Math.min(MAX_DIM, Math.round(targetH * rawScale)));
  const scaleX = backingW / targetW;
  const scaleY = backingH / targetH;
  const scale = Math.min(scaleX, scaleY);

  const hiCanvas = acquireScratchCanvas(backingW, backingH);
  const finalCanvas = document.createElement('canvas');
  finalCanvas.width = targetW;
  finalCanvas.height = targetH;

  try {
    const hiCtx = getSrgbContext(hiCanvas);
    if (!hiCtx) return finalCanvas;

    hiCtx.save();
    hiCtx.setTransform(scaleX, 0, 0, scaleY, 0, 0);
    hiCtx.fillStyle = backgroundColor || '#1a1a2e';
    hiCtx.fillRect(0, 0, targetW, targetH);

    const drawSingleWithEffects = (ctx: CanvasRenderingContext2D, layer: Layer) => {
      const layerEffects: LayerEffect[] = layer.effects || [];
      const enabledPreEffects = layerEffects.filter((e) => e.enabled && e.type !== 'stroke');
      const enabledPostEffects = layerEffects.filter((e) => e.enabled && e.type === 'stroke');

      if (enabledPreEffects.length > 0) {
        applyPreDrawEffects(ctx, enabledPreEffects, scale);
      }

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
          else if (sl.frameBorderConfig) renderFrameBorderLayer(ctx, sl);
          else if (sl.headerBarConfig) renderHeaderBarLayer(ctx, sl);
          else if (sl.socialCardConfig) renderSocialCardLayer(ctx, sl);
          else if (sl.calloutStyle) renderCalloutShape(ctx, sl);
          else drawShapeFallback(ctx, sl);
          break;
        }
        case 'drawing':
          drawDrawingFallback(ctx, layer as DrawingLayer);
          break;
      }

      if (enabledPostEffects.length > 0) {
        resetEffectState(ctx);
        applyPostDrawEffects(ctx, layer, enabledPostEffects);
      }
      if (enabledPreEffects.length > 0) {
        resetEffectState(ctx);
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
          const effectiveChild: Layer =
            child.type === 'image'
              ? resolveSyncedForegroundLayer(child as ImageLayer, layers)
              : child;
          hiCtx.save();
          hiCtx.globalAlpha = effectiveChild.opacity / 100;
          hiCtx.globalCompositeOperation = effectiveChild.blendMode as GlobalCompositeOperation;
          hiCtx.translate(effectiveChild.transform.x + effectiveChild.transform.width / 2, effectiveChild.transform.y + effectiveChild.transform.height / 2);
          hiCtx.rotate((effectiveChild.transform.rotation * Math.PI) / 180);
          hiCtx.scale(effectiveChild.transform.scaleX, effectiveChild.transform.scaleY);
          hiCtx.translate(-effectiveChild.transform.width / 2, -effectiveChild.transform.height / 2);
          drawSingleWithEffects(hiCtx, effectiveChild);
          hiCtx.restore();
        }
        hiCtx.restore();
        continue;
      }

      const effectiveLayer: Layer =
        layer.type === 'image'
          ? resolveSyncedForegroundLayer(layer as ImageLayer, layers)
          : layer;
      hiCtx.save();
      hiCtx.globalAlpha = effectiveLayer.opacity / 100;
      hiCtx.globalCompositeOperation = effectiveLayer.blendMode as GlobalCompositeOperation;
      if (effectiveLayer.parentId) {
        applyParentTransformChain(hiCtx, effectiveLayer, layers);
      }
      hiCtx.translate(effectiveLayer.transform.x + effectiveLayer.transform.width / 2, effectiveLayer.transform.y + effectiveLayer.transform.height / 2);
      hiCtx.rotate((effectiveLayer.transform.rotation * Math.PI) / 180);
      hiCtx.scale(effectiveLayer.transform.scaleX, effectiveLayer.transform.scaleY);
      hiCtx.translate(-effectiveLayer.transform.width / 2, -effectiveLayer.transform.height / 2);
      drawSingleWithEffects(hiCtx, effectiveLayer);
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
