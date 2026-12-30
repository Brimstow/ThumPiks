/**
 * Safari-safe Real-Asset Compositing Engine for Canvas 2D.
 * Uses the fixed 3-slot sRGB scratchCanvasPool so WebKit never exceeds memory limits,
 * and avoids relying unconditionally on ctx.filter (disabled in Safari stable).
 *
 * Includes:
 * - Iterative 50% step-down scaling for pixel-sharp 4K/Retina UI screenshots
 * - WHATWG 3-pass roundRect() UI/Screenshot Card Frame (unclipped shadow -> clip -> border)
 * - Cutout Sticker Outline (16-angle solid alpha silhouette stamp)
 * - Cutout Outer Glow
 * - Directional Inner Rim Light (inverted-alpha destination-out + source-atop shadow)
 * - Grounded Contact Shadow
 * - Ambient Color-Cast Match (source-atop + destination-in alpha preservation)
 * - Zoom Callout Loupe (cropped from full-res HTMLImageElement)
 * - Vignette & Dark-Mode Edge Lift (prevents dark thumbnails vanishing into YouTube #0F0F0F)
 * - Bold YouTube Callout Shapes (arrow-bold, circle-highlight, strikethrough, marker-box)
 */

import type { ImageLayer, Layer, ShapeLayer } from '../types/editor.types';
import {
  acquireScratchCanvas,
  getSrgbContext,
  releaseScratchCanvas,
  supportsCanvasFilter,
} from './scratchCanvasPool';

/**
 * Locate the primary background photo layer (preferring explicit `'bg-plate'`,
 * otherwise the first image layer that is not `'foreground-subject'`).
 */
export function findBackgroundPlateLayer(layers: Layer[]): ImageLayer | undefined {
  return (layers.find((l) => l.id === 'bg-plate') ||
    layers.find((l) => l.type === 'image' && l.id !== 'foreground-subject')) as
    | ImageLayer
    | undefined;
}

/**
 * Derive affine transform and tonal color filters for `'foreground-subject'`
 * from the active background plate so moving, scaling, rotating, or grading
 * the photo never causes subject cutout drift. Background depth-blur is
 * excluded (`blur: 0`) so the subject remains crisp.
 */
export function resolveSyncedForegroundLayer(
  layer: ImageLayer,
  layers: Layer[]
): ImageLayer {
  if (layer.id !== 'foreground-subject') return layer;
  const bgPlate = findBackgroundPlateLayer(layers);
  if (!bgPlate) return layer;
  return {
    ...layer,
    transform: { ...bgPlate.transform },
    filters: {
      ...bgPlate.filters,
      blur: 0,
    },
  };
}

/**
 * Prepare a background plate source for the stateless `/api/thumbnails/depth-matte`
 * endpoint without ever asking the server to read raw local `/uploads/` paths.
 *
 * - Inline `data:image/*` URIs and allowlisted `https://res.cloudinary.com/*` URLs pass through unchanged.
 * - Same-origin `/uploads/...`, `/api/thumbnails/...`, and `blob:` sources are rasterized in the
 *   browser to a bounded JPEG data URI (max 1280px long edge, aspect ratio preserved).
 */
export async function serializePlateForMatte(src: string): Promise<string> {
  const trimmed = src.trim();
  if (!trimmed) return trimmed;
  if (
    /^data:image\//i.test(trimmed) ||
    /^https:\/\/res\.cloudinary\.com\//i.test(trimmed)
  ) {
    return trimmed;
  }

  return new Promise<string>((resolve) => {
    const img = new Image();
    if (/^https?:\/\//i.test(trimmed)) {
      img.crossOrigin = 'anonymous';
    }
    img.onload = () => {
      try {
        const natW = img.naturalWidth || img.width;
        const natH = img.naturalHeight || img.height;
        if (!natW || !natH) {
          resolve(trimmed);
          return;
        }
        const scale = Math.min(1, 1280 / Math.max(natW, natH));
        const outW = Math.max(1, Math.round(natW * scale));
        const outH = Math.max(1, Math.round(natH * scale));
        const canvas = document.createElement('canvas');
        canvas.width = outW;
        canvas.height = outH;
        const ctx = getSrgbContext(canvas);
        if (!ctx) {
          resolve(trimmed);
          return;
        }
        ctx.drawImage(img, 0, 0, outW, outH);
        const dataUrl = canvas.toDataURL('image/jpeg', 0.92);
        canvas.width = 0;
        canvas.height = 0;
        resolve(dataUrl);
      } catch {
        resolve(trimmed);
      }
    };
    img.onerror = () => resolve(trimmed);
    img.src = trimmed;
  });
}

function hexToRgba(hex: string, alpha01: number): string {
  const h = hex.replace(/^#/, '');
  const r = parseInt(h.substring(0, 2), 16) || 0;
  const g = parseInt(h.substring(2, 4), 16) || 0;
  const b = parseInt(h.substring(4, 6), 16) || 0;
  return `rgba(${r}, ${g}, ${b}, ${Math.max(0, Math.min(1, alpha01))})`;
}

function roundRectPath(
  ctx: CanvasRenderingContext2D,
  x: number,
  y: number,
  w: number,
  h: number,
  r: number
): void {
  const rad = Math.max(0, Math.min(r, w / 2, h / 2));
  if (typeof ctx.roundRect === 'function') {
    ctx.beginPath();
    ctx.roundRect(x, y, w, h, rad);
    return;
  }
  ctx.beginPath();
  ctx.moveTo(x + rad, y);
  ctx.lineTo(x + w - rad, y);
  ctx.quadraticCurveTo(x + w, y, x + w, y + rad);
  ctx.lineTo(x + w, y + h - rad);
  ctx.quadraticCurveTo(x + w, y + h, x + w - rad, y + h);
  ctx.lineTo(x + rad, y + h);
  ctx.quadraticCurveTo(x, y + h, x, y + h - rad);
  ctx.lineTo(x, y + rad);
  ctx.quadraticCurveTo(x, y, x + rad, y);
  ctx.closePath();
}

/**
 * Draws an image with iterative 50% step-down scaling whenever scale ratio < 0.5
 * so downscaled 4K/Retina UI screenshots stay razor-sharp in Chrome & Firefox.
 */
function drawSharpImage(
  ctx: CanvasRenderingContext2D,
  img: HTMLImageElement,
  dx: number,
  dy: number,
  dw: number,
  dh: number
): void {
  const srcW = img.naturalWidth || img.width || dw;
  const srcH = img.naturalHeight || img.height || dh;

  if (dw > 0 && dh > 0 && (dw < srcW * 0.5 || dh < srcH * 0.5)) {
    let curW = Math.max(1, Math.round(srcW * 0.5));
    let curH = Math.max(1, Math.round(srcH * 0.5));
    const scratchA = acquireScratchCanvas(curW, curH);
    const scratchB = acquireScratchCanvas(curW, curH);
    try {
      const ctxA = getSrgbContext(scratchA);
      const ctxB = getSrgbContext(scratchB);
      if (!ctxA || !ctxB) {
        ctx.drawImage(img, dx, dy, dw, dh);
        return;
      }
      ctxA.imageSmoothingEnabled = true;
      ctxA.imageSmoothingQuality = 'high';
      ctxA.drawImage(img, 0, 0, curW, curH);

      let activeCanvas = scratchA;
      let nextCanvas = scratchB;
      let nextCtx = ctxB;

      while (curW * 0.5 > dw && curH * 0.5 > dh) {
        const nw = Math.max(1, Math.round(curW * 0.5));
        const nh = Math.max(1, Math.round(curH * 0.5));
        nextCtx.clearRect(0, 0, nextCanvas.width, nextCanvas.height);
        nextCtx.imageSmoothingEnabled = true;
        nextCtx.imageSmoothingQuality = 'high';
        nextCtx.drawImage(activeCanvas, 0, 0, curW, curH, 0, 0, nw, nh);

        curW = nw;
        curH = nh;
        const swap = activeCanvas;
        activeCanvas = nextCanvas;
        nextCanvas = swap;
        nextCtx = activeCanvas === scratchA ? ctxB : ctxA;
      }

      ctx.imageSmoothingEnabled = true;
      ctx.imageSmoothingQuality = 'high';
      ctx.drawImage(activeCanvas, 0, 0, curW, curH, dx, dy, dw, dh);
    } finally {
      releaseScratchCanvas(scratchA);
      releaseScratchCanvas(scratchB);
    }
    return;
  }

  ctx.imageSmoothingEnabled = true;
  ctx.imageSmoothingQuality = 'high';
  ctx.drawImage(img, dx, dy, dw, dh);
}

/** Builds a solid-color silhouette matching the image's alpha mask on a scratch canvas. */
function buildSilhouette(
  source: HTMLImageElement | HTMLCanvasElement,
  w: number,
  h: number,
  color: string,
  pad = 0
): HTMLCanvasElement {
  const s = acquireScratchCanvas(w + pad * 2, h + pad * 2);
  const sCtx = getSrgbContext(s);
  if (sCtx) {
    sCtx.drawImage(source, pad, pad, w, h);
    sCtx.globalCompositeOperation = 'source-in';
    sCtx.fillStyle = color;
    sCtx.fillRect(0, 0, w + pad * 2, h + pad * 2);
    sCtx.globalCompositeOperation = 'source-over';
  }
  return s;
}

export function renderEnhancedImageLayer(
  ctx: CanvasRenderingContext2D,
  img: HTMLImageElement,
  layer: ImageLayer
): void {
  const w = Math.max(1, layer.transform.width);
  const h = Math.max(1, layer.transform.height);

  // 1. Grounded Contact Shadow (behind cutout/card)
  if (layer.contactShadow?.enabled) {
    const cs = layer.contactShadow;
    const radX = w * 0.42;
    const radY = Math.max(10, h * 0.06);
    const cy = h + (cs.offsetY ?? 6);
    ctx.save();
    ctx.fillStyle = hexToRgba('#000000', (cs.opacity ?? 55) / 100);
    ctx.shadowColor = hexToRgba('#000000', (cs.opacity ?? 55) / 100);
    ctx.shadowBlur = cs.blur ?? 22;
    ctx.beginPath();
    ctx.ellipse(w / 2, cy, radX, radY, 0, 0, Math.PI * 2);
    ctx.fill();
    ctx.restore();
  }

  // 2. Cutout Outer Glow (Safari-safe source-in silhouette + shadowBlur)
  if (layer.cutoutGlow?.enabled) {
    const glow = layer.cutoutGlow;
    const sil = buildSilhouette(img, w, h, glow.color || '#FFD600', 0);
    try {
      ctx.save();
      ctx.shadowColor = hexToRgba(glow.color || '#FFD600', (glow.opacity ?? 80) / 100);
      ctx.shadowBlur = glow.blur ?? 24;
      ctx.shadowOffsetX = 0;
      ctx.shadowOffsetY = 0;
      ctx.drawImage(sil, 0, 0, w, h);
      ctx.restore();
    } finally {
      releaseScratchCanvas(sil);
    }
  }

  // 3. Cutout Sticker Outline (16-angle circular silhouette stamp behind subject)
  if (layer.cutoutOutline?.enabled && layer.cutoutOutline.width > 0) {
    const ow = layer.cutoutOutline.width;
    const sil = buildSilhouette(img, w, h, layer.cutoutOutline.color || '#FFFFFF', 0);
    try {
      ctx.save();
      const steps = 16;
      for (let i = 0; i < steps; i++) {
        const angle = (i / steps) * Math.PI * 2;
        ctx.drawImage(sil, Math.cos(angle) * ow, Math.sin(angle) * ow, w, h);
      }
      ctx.restore();
    } finally {
      releaseScratchCanvas(sil);
    }
  }

  // 4. Prepare subject bitmap with filters, Color-Cast & Directional Rim Light
  const needsSubjectScratch =
    !!layer.colorCast?.enabled || !!layer.rimLight?.enabled;

  const drawMainContent = (target: CanvasRenderingContext2D) => {
    const f = layer.filters;
    const filterActive =
      f &&
      (f.brightness !== 100 ||
        f.contrast !== 100 ||
        f.saturation !== 100 ||
        f.blur > 0 ||
        f.grayscale > 0 ||
        f.sepia > 0 ||
        (f.hue ?? 0) !== 0);

    if (filterActive && supportsCanvasFilter(target)) {
      target.filter = `brightness(${f.brightness}%) contrast(${f.contrast}%) saturate(${f.saturation}%) hue-rotate(${f.hue ?? 0}deg) blur(${f.blur}px) grayscale(${f.grayscale}%) sepia(${f.sepia}%)`;
    }
    drawSharpImage(target, img, 0, 0, w, h);
    if (filterActive && supportsCanvasFilter(target)) {
      target.filter = 'none';
    }
  };

  const paintImageOrCard = (source: HTMLImageElement | HTMLCanvasElement) => {
    const drawFn = (target: CanvasRenderingContext2D) => {
      if (source === img) {
        drawMainContent(target);
      } else {
        target.drawImage(source, 0, 0, w, h);
      }
    };

    if (layer.cardFrame?.enabled) {
      const cf = layer.cardFrame;
      // WHATWG 3-pass sequence so drop shadow is NOT clipped away
      if (cf.shadow) {
        ctx.save();
        ctx.shadowColor = 'rgba(0,0,0,0.65)';
        ctx.shadowBlur = 24;
        ctx.shadowOffsetX = 0;
        ctx.shadowOffsetY = 12;
        roundRectPath(ctx, 0, 0, w, h, cf.cornerRadius);
        ctx.fillStyle = '#000000';
        ctx.fill();
        ctx.restore();
      }
      ctx.save();
      roundRectPath(ctx, 0, 0, w, h, cf.cornerRadius);
      ctx.clip();
      drawFn(ctx);
      ctx.restore();

      if (cf.borderWidth > 0) {
        ctx.save();
        roundRectPath(ctx, 0, 0, w, h, cf.cornerRadius);
        ctx.strokeStyle = cf.borderColor || '#FFFFFF';
        ctx.lineWidth = cf.borderWidth;
        ctx.stroke();
        ctx.restore();
      }
    } else {
      drawFn(ctx);
    }
  };

  if (needsSubjectScratch) {
    const scratchB = acquireScratchCanvas(w, h);
    try {
      const ctxB = getSrgbContext(scratchB);
      if (ctxB) {
        drawMainContent(ctxB);

        // Non-destructive ambient Color-Cast tint (source-atop + destination-in alpha preserve)
        if (layer.colorCast?.enabled && layer.colorCast.intensity > 0) {
          ctxB.save();
          ctxB.globalCompositeOperation = 'source-atop';
          ctxB.fillStyle = hexToRgba(
            layer.colorCast.color || '#FF9900',
            (layer.colorCast.intensity / 100) * 0.45
          );
          ctxB.fillRect(0, 0, w, h);
          ctxB.restore();
        }

        // Directional inner Rim Light via inverted alpha mask (destination-out -> source-atop shadow)
        if (layer.rimLight?.enabled && layer.rimLight.intensity > 0) {
          const rl = layer.rimLight;
          const pad = Math.max(12, (rl.blur ?? 14) + 12);
          const scratchA = acquireScratchCanvas(w + pad * 2, h + pad * 2);
          try {
            const ctxA = getSrgbContext(scratchA);
            if (ctxA) {
              ctxA.fillStyle = rl.color || '#38BDF8';
              ctxA.fillRect(0, 0, w + pad * 2, h + pad * 2);
              ctxA.globalCompositeOperation = 'destination-out';
              ctxA.drawImage(img, pad, pad, w, h);
              ctxA.globalCompositeOperation = 'source-over';

              const rad = ((rl.angle ?? 45) * Math.PI) / 180;
              const dist = Math.max(3, Math.round(((rl.intensity ?? 70) / 100) * 10));
              ctxB.save();
              ctxB.globalCompositeOperation = 'source-atop';
              ctxB.shadowColor = hexToRgba(
                rl.color || '#38BDF8',
                Math.min(1, (rl.intensity ?? 70) / 85)
              );
              ctxB.shadowBlur = rl.blur ?? 12;
              ctxB.shadowOffsetX = Math.cos(rad) * dist;
              ctxB.shadowOffsetY = Math.sin(rad) * dist;
              ctxB.drawImage(scratchA, -pad, -pad);
              ctxB.restore();
            }
          } finally {
            releaseScratchCanvas(scratchA);
          }
        }

        // Guarantee pristine original cutout alpha silhouette
        ctxB.save();
        ctxB.globalCompositeOperation = 'destination-in';
        ctxB.drawImage(img, 0, 0, w, h);
        ctxB.restore();

        paintImageOrCard(scratchB);
      } else {
        paintImageOrCard(img);
      }
    } finally {
      releaseScratchCanvas(scratchB);
    }
  } else {
    paintImageOrCard(img);
  }

  // 5. Optional Radial Vignette
  if (layer.vignette?.enabled && layer.vignette.intensity > 0) {
    const rad = Math.hypot(w, h) * 0.52;
    const grad = ctx.createRadialGradient(w / 2, h / 2, rad * 0.35, w / 2, h / 2, rad);
    grad.addColorStop(0, 'rgba(0,0,0,0)');
    grad.addColorStop(1, `rgba(0,0,0,${Math.min(0.92, layer.vignette.intensity / 100)})`);
    ctx.save();
    ctx.fillStyle = grad;
    ctx.fillRect(0, 0, w, h);
    ctx.restore();
  }

  // 6. Optional Dark-Mode Edge Lift (keeps dark thumbnails distinct on YouTube #0F0F0F feed)
  if (layer.darkModeEdgeLift) {
    ctx.save();
    ctx.strokeStyle = 'rgba(255,255,255,0.22)';
    ctx.lineWidth = 4;
    ctx.strokeRect(2, 2, w - 4, h - 4);
    ctx.restore();
  }

  // 7. Optional Zoom Callout Loupe (cropped from ORIGINAL full-res HTMLImageElement)
  if (layer.zoomCallout?.enabled) {
    const zc = layer.zoomCallout;
    const natW = img.naturalWidth || w;
    const natH = img.naturalHeight || h;
    const radius = Math.max(24, zc.radius || 75);
    const cropSize = Math.max(16, (radius * 2) / Math.max(1.2, zc.zoom || 2.5));
    const scaleX = natW / w;
    const scaleY = natH / h;
    const sw = cropSize * scaleX;
    const sh = cropSize * scaleY;
    const sx = Math.max(0, Math.min(natW - sw, zc.srcX * natW - sw / 2));
    const sy = Math.max(0, Math.min(natH - sh, zc.srcY * natH - sh / 2));
    const dx = zc.destX;
    const dy = zc.destY;

    // Shadow pass (unclipped)
    ctx.save();
    ctx.shadowColor = 'rgba(0,0,0,0.75)';
    ctx.shadowBlur = 18;
    ctx.shadowOffsetY = 8;
    ctx.fillStyle = '#000000';
    ctx.beginPath();
    ctx.arc(dx, dy, radius, 0, Math.PI * 2);
    ctx.fill();
    ctx.restore();

    // Clipped magnified crop
    ctx.save();
    ctx.beginPath();
    ctx.arc(dx, dy, radius, 0, Math.PI * 2);
    ctx.clip();
    ctx.imageSmoothingEnabled = true;
    ctx.imageSmoothingQuality = 'high';
    ctx.drawImage(img, sx, sy, sw, sh, dx - radius, dy - radius, radius * 2, radius * 2);
    ctx.restore();

    // Crisp outer ring
    ctx.save();
    ctx.strokeStyle = zc.borderColor || '#FFD600';
    ctx.lineWidth = zc.borderWidth || 5;
    ctx.beginPath();
    ctx.arc(dx, dy, radius, 0, Math.PI * 2);
    ctx.stroke();
    ctx.restore();
  }
}

/** Renders a trademark-safe social quote callout card (monogram + circular check, NO X/Twitter marks). */
export function renderSocialCardLayer(
  ctx: CanvasRenderingContext2D,
  layer: ShapeLayer
): void {
  const cfg = layer.socialCardConfig;
  if (!cfg) return;
  const { width: w, height: h } = layer.transform;
  const isDark = cfg.theme === 'dark';
  const bg = isDark ? '#0F1419' : '#FFFFFF';
  const border = isDark ? '#2F3336' : '#E2E8F0';
  const textCol = isDark ? '#F8FAFC' : '#111827';
  const mutedCol = isDark ? '#94A3B8' : '#64748B';
  const accent = cfg.accentColor || '#0EA5E9';
  const radius = Math.min(20, w / 2, h / 2);
  const padX = Math.max(14, Math.round(28 * Math.min(1, w / 520)));
  const hScale = Math.min(1, h / 230);
  const padY = Math.max(12, Math.round(24 * hScale));
  const authorRaw = typeof cfg.author === 'string' ? cfg.author : 'Creator';
  const author = (authorRaw.trim() || 'Creator').slice(0, 28);
  const initials =
    author
      .split(/\s+/)
      .filter(Boolean)
      .slice(0, 2)
      .map((s) => s[0]!.toUpperCase())
      .join('') || 'C';
  const handle =
    typeof cfg.handle === 'string' && cfg.handle.trim()
      ? cfg.handle.trim().slice(0, 28)
      : undefined;
  const badge =
    typeof cfg.badgeLabel === 'string' && cfg.badgeLabel.trim()
      ? cfg.badgeLabel.trim().slice(0, 16)
      : undefined;
  const quoteRaw =
    typeof cfg.quote === 'string' ? cfg.quote.trim().slice(0, 90) : '';
  if (!quoteRaw) return;
  let qSize = quoteRaw.length > 48 ? 30 : quoteRaw.length > 28 ? 36 : 42;
  if (hScale < 1) {
    qSize = Math.max(18, Math.round(qSize * hScale));
  }

  // Dual shadow pass (unclipped)
  ctx.save();
  ctx.shadowColor = 'rgba(0,0,0,0.48)';
  ctx.shadowBlur = 32;
  ctx.shadowOffsetX = 0;
  ctx.shadowOffsetY = 16;
  roundRectPath(ctx, 0, 0, w, h, radius);
  ctx.fillStyle = bg;
  ctx.fill();
  ctx.restore();

  // Clipped interior content
  ctx.save();
  roundRectPath(ctx, 0, 0, w, h, radius);
  ctx.clip();
  ctx.fillStyle = bg;
  ctx.fillRect(0, 0, w, h);

  const avatarR = Math.max(16, Math.round(24 * hScale));
  const avatarCx = padX + avatarR;
  const avatarCy = padY + avatarR;
  ctx.fillStyle = accent;
  ctx.beginPath();
  ctx.arc(avatarCx, avatarCy, avatarR, 0, Math.PI * 2);
  ctx.fill();

  // Exact WCAG sRGB relative luminance + contrast ratio matching server hexContrastRatio('#FFFFFF', accent) >= 3.0
  const srgbToLinear = (channel: number): number => {
    const s = channel / 255;
    return s <= 0.03928 ? s / 12.92 : Math.pow((s + 0.055) / 1.055, 2.4);
  };
  const hex = accent.replace(/^#/, '');
  const ar = parseInt(hex.slice(0, 2), 16);
  const ag = parseInt(hex.slice(2, 4), 16);
  const ab = parseInt(hex.slice(4, 6), 16);
  const rVal = Number.isFinite(ar) ? ar : 14;
  const gVal = Number.isFinite(ag) ? ag : 165;
  const bVal = Number.isFinite(ab) ? ab : 233;
  const relLum =
    0.2126 * srgbToLinear(rVal) +
    0.7152 * srgbToLinear(gVal) +
    0.0722 * srgbToLinear(bVal);
  const whiteContrast = 1.05 / (relLum + 0.05);
  const badgeInk = whiteContrast >= 3.0 ? '#FFFFFF' : '#0A0A0A';

  ctx.fillStyle = badgeInk;
  ctx.font = `900 ${Math.max(14, Math.round(20 * hScale))}px "Montserrat", sans-serif`;
  ctx.textAlign = 'center';
  ctx.textBaseline = 'middle';
  ctx.fillText(initials, avatarCx, avatarCy + 1);

  const authorX = avatarCx + avatarR + 14;
  const authorY = avatarCy - (handle ? 3 : -7);
  const authorSize = Math.max(16, Math.round(22 * hScale));
  ctx.textAlign = 'left';
  ctx.textBaseline = 'alphabetic';
  ctx.font = `700 ${authorSize}px "Montserrat", sans-serif`;
  ctx.fillStyle = textCol;
  ctx.fillText(author, authorX, authorY);

  if (cfg.verified) {
    const authorW = ctx.measureText(author).width;
    const checkCx = authorX + authorW + 14;
    const checkCy = authorY - Math.round(authorSize * 0.32);
    ctx.fillStyle = accent;
    ctx.beginPath();
    ctx.arc(checkCx, checkCy, 9, 0, Math.PI * 2);
    ctx.fill();
    ctx.strokeStyle = badgeInk;
    ctx.lineWidth = 2.2;
    ctx.lineCap = 'round';
    ctx.lineJoin = 'round';
    ctx.beginPath();
    ctx.moveTo(checkCx - 4, checkCy);
    ctx.lineTo(checkCx - 1, checkCy + 3);
    ctx.lineTo(checkCx + 4.5, checkCy - 3);
    ctx.stroke();
  }

  if (handle) {
    ctx.font = `400 ${Math.max(12, Math.round(16 * hScale))}px "Montserrat", sans-serif`;
    ctx.fillStyle = mutedCol;
    ctx.fillText(handle, authorX, authorY + Math.max(16, Math.round(22 * hScale)));
  }

  if (badge) {
    const up = badge.toUpperCase();
    ctx.font = '700 14px "Montserrat", sans-serif';
    const bW = Math.max(76, ctx.measureText(up).width + 24);
    const bH = Math.max(22, Math.round(28 * hScale));
    const bX = w - padX - bW;
    const bY = padY + 4;
    roundRectPath(ctx, bX, bY, bW, bH, bH / 2);
    ctx.fillStyle = accent;
    ctx.fill();
    ctx.fillStyle = badgeInk;
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    ctx.fillText(up, bX + bW / 2, bY + bH / 2 + 1);
  }

  // Wrapped quote body with unbroken-word splitting & adaptive height budget
  const quoteTop = padY + avatarR * 2 + Math.max(12, Math.round(24 * hScale));
  const availH = Math.max(24, h - padY - quoteTop);
  let lineStep = Math.round(qSize * 1.18);
  while (qSize > 18 && availH < lineStep) {
    qSize = Math.max(18, qSize - 2);
    lineStep = Math.round(qSize * 1.18);
  }
  const maxLines = Math.max(1, Math.min(3, Math.floor(availH / lineStep)));
  const maxQuoteW = Math.max(60, w - padX * 2);

  ctx.font = `900 ${qSize}px "Montserrat", sans-serif`;
  ctx.fillStyle = textCol;
  ctx.textAlign = 'left';
  ctx.textBaseline = 'alphabetic';

  const fitEllipsis = (str: string): string => {
    if (ctx.measureText(str).width <= maxQuoteW) return str;
    const chars = Array.from(str);
    let lo = 0;
    let hi = chars.length;
    while (lo < hi) {
      const mid = Math.ceil((lo + hi) / 2);
      const candidate = `${chars.slice(0, mid).join('').trimEnd().replace(/[,;:\-–—]+$/, '')}…`;
      if (ctx.measureText(candidate).width <= maxQuoteW) {
        lo = mid;
      } else {
        hi = mid - 1;
      }
    }
    if (lo <= 0) return ctx.measureText('…').width <= maxQuoteW ? '…' : '';
    const prefix = chars
      .slice(0, lo)
      .join('')
      .trimEnd()
      .replace(/[,;:\-–—]+$/, '');
    return prefix.length > 0 ? `${prefix}…` : '…';
  };

  const splitLongToken = (token: string): string[] => {
    if (ctx.measureText(token).width <= maxQuoteW) return [token];
    const chunks: string[] = [];
    let part = '';
    for (const ch of token) {
      const next = part + ch;
      if (part && ctx.measureText(next).width > maxQuoteW) {
        chunks.push(part);
        part = ch;
      } else {
        part = next;
      }
    }
    if (part) chunks.push(part);
    return chunks;
  };

  const rawWords = quoteRaw.split(/\s+/).filter(Boolean);
  const tokens: string[] = [];
  for (const rw of rawWords) {
    tokens.push(...splitLongToken(rw));
  }

  const allLines: string[] = [];
  if (tokens.length > 0) {
    let cur = tokens[0]!;
    for (let i = 1; i < tokens.length; i += 1) {
      const next = `${cur} ${tokens[i]}`;
      if (ctx.measureText(next).width <= maxQuoteW) {
        cur = next;
      } else {
        allLines.push(cur);
        cur = tokens[i]!;
      }
    }
    allLines.push(cur);
  }
  const lines =
    allLines.length <= maxLines
      ? allLines
      : [
          ...allLines.slice(0, maxLines - 1),
          fitEllipsis(allLines.slice(maxLines - 1).join(' ')),
        ];

  const quoteStartY = quoteTop + Math.round(qSize * 0.85);
  lines.forEach((line, idx) => {
    ctx.fillText(line, padX, quoteStartY + idx * lineStep);
  });
  ctx.restore();

  // Crisp border OUTSIDE clip
  ctx.save();
  roundRectPath(ctx, 0, 0, w, h, radius);
  ctx.strokeStyle = border;
  ctx.lineWidth = 2;
  ctx.stroke();
  ctx.restore();
}

/** Renders bold YouTube-native callout shapes (arrow, circle highlight, strikethrough, marker box). */
export function renderCalloutShape(
  ctx: CanvasRenderingContext2D,
  layer: ShapeLayer
): void {
  const { width: w, height: h } = layer.transform;
  const fill = layer.fill || '#FF2E2E';
  const stroke = layer.stroke || '#FFFFFF';
  const sw = Math.max(2, layer.strokeWidth || 6);

  ctx.save();
  ctx.lineJoin = 'round';
  ctx.lineCap = 'round';
  ctx.shadowColor = 'rgba(0,0,0,0.75)';
  ctx.shadowBlur = 12;
  ctx.shadowOffsetX = 4;
  ctx.shadowOffsetY = 4;

  switch (layer.calloutStyle) {
    case 'arrow-bold': {
      // Bold curved/chunky right-pointing YouTube arrow
      const shaftTop = h * 0.3;
      const shaftBot = h * 0.7;
      const headStart = w * 0.56;
      ctx.beginPath();
      ctx.moveTo(0, shaftTop);
      ctx.lineTo(headStart, shaftTop);
      ctx.lineTo(headStart, h * 0.08);
      ctx.lineTo(w, h * 0.5);
      ctx.lineTo(headStart, h * 0.92);
      ctx.lineTo(headStart, shaftBot);
      ctx.lineTo(0, shaftBot);
      ctx.closePath();
      ctx.fillStyle = fill;
      ctx.strokeStyle = stroke;
      ctx.lineWidth = sw;
      ctx.stroke();
      ctx.fill();
      break;
    }
    case 'arrow-curved':
    case 'arrow-hand-drawn': {
      // Exact analytical Bézier geometry parity with server `computeCurvedArrowGeometry`
      const isHandDrawn = layer.calloutStyle === 'arrow-hand-drawn';
      const minDim = Math.min(Math.max(40, w), Math.max(32, h));
      const rawBend =
        typeof layer.curveBend === 'number' && Number.isFinite(layer.curveBend)
          ? layer.curveBend
          : 0.36;
      const bend = Math.max(-0.55, Math.min(0.55, rawBend));
      const dir = layer.calloutDirection === 'right-to-left' ? 'right-to-left' : 'left-to-right';
      const shaftWidth = isHandDrawn
        ? Math.max(12, Math.min(18, minDim * 0.11))
        : Math.max(14, Math.min(22, minDim * 0.14));
      const outlineWidth = Math.max(3, Math.round(shaftWidth * 0.3));
      const pad = Math.max(12, Math.round(shaftWidth * 1.1));
      const flipX = (x: number) => (dir === 'right-to-left' ? w - x : x);
      const p0 = { x: flipX(pad), y: bend >= 0 ? h * 0.72 : h * 0.28 };
      const p1 = { x: flipX(w - pad), y: bend >= 0 ? h * 0.56 : h * 0.44 };
      const chordLen = Math.hypot(p1.x - p0.x, p1.y - p0.y);
      const outlineCol = layer.stroke || '#0A0A0A';

      if (isHandDrawn) {
        const c1 = {
          x: p0.x + (p1.x - p0.x) * 0.32,
          y: p0.y - bend * chordLen * 1.15,
        };
        const c2 = {
          x: p0.x + (p1.x - p0.x) * 0.72,
          y: p1.y - bend * chordLen * 0.55,
        };
        const dx = p1.x - c2.x;
        const dy = p1.y - c2.y;
        const theta =
          Math.hypot(dx, dy) > 1e-4 ? Math.atan2(dy, dx) : Math.atan2(p1.y - p0.y, p1.x - p0.x);
        const headLen = Math.max(28, Math.min(48, minDim * 0.36));
        const wingAngle = 0.52;
        const w1 = {
          x: p1.x - headLen * Math.cos(theta - wingAngle),
          y: p1.y - headLen * Math.sin(theta - wingAngle),
        };
        const w2 = {
          x: p1.x - headLen * Math.cos(theta + wingAngle),
          y: p1.y - headLen * Math.sin(theta + wingAngle),
        };
        const drawStroke = (col: string, lw: number) => {
          ctx.strokeStyle = col;
          ctx.lineWidth = lw;
          ctx.beginPath();
          ctx.moveTo(p0.x, p0.y);
          ctx.bezierCurveTo(c1.x, c1.y, c2.x, c2.y, p1.x, p1.y);
          ctx.stroke();
          ctx.beginPath();
          ctx.moveTo(w1.x, w1.y);
          ctx.lineTo(p1.x, p1.y);
          ctx.lineTo(w2.x, w2.y);
          ctx.stroke();
        };
        drawStroke(outlineCol, shaftWidth + outlineWidth * 2);
        ctx.shadowColor = 'transparent';
        ctx.shadowBlur = 0;
        ctx.shadowOffsetX = 0;
        ctx.shadowOffsetY = 0;
        drawStroke(fill, shaftWidth);
      } else {
        const c1 = { x: (p0.x + p1.x) / 2, y: (p0.y + p1.y) / 2 - bend * chordLen };
        const dx = p1.x - c1.x;
        const dy = p1.y - c1.y;
        const theta =
          Math.hypot(dx, dy) > 1e-4 ? Math.atan2(dy, dx) : Math.atan2(p1.y - p0.y, p1.x - p0.x);
        const headLen = Math.max(30, Math.min(54, minDim * 0.42));
        const wingAngle = 0.45;
        const shaftEnd = {
          x: p1.x - Math.cos(theta) * headLen * 0.55,
          y: p1.y - Math.sin(theta) * headLen * 0.55,
        };
        const w1 = {
          x: p1.x - headLen * Math.cos(theta - wingAngle),
          y: p1.y - headLen * Math.sin(theta - wingAngle),
        };
        const w2 = {
          x: p1.x - headLen * Math.cos(theta + wingAngle),
          y: p1.y - headLen * Math.sin(theta + wingAngle),
        };
        ctx.strokeStyle = outlineCol;
        ctx.lineWidth = shaftWidth + outlineWidth * 2;
        ctx.beginPath();
        ctx.moveTo(p0.x, p0.y);
        ctx.quadraticCurveTo(c1.x, c1.y, shaftEnd.x, shaftEnd.y);
        ctx.stroke();
        ctx.fillStyle = outlineCol;
        ctx.lineWidth = outlineWidth * 2;
        ctx.beginPath();
        ctx.moveTo(p1.x, p1.y);
        ctx.lineTo(w1.x, w1.y);
        ctx.lineTo(w2.x, w2.y);
        ctx.closePath();
        ctx.stroke();
        ctx.fill();

        ctx.shadowColor = 'transparent';
        ctx.shadowBlur = 0;
        ctx.shadowOffsetX = 0;
        ctx.shadowOffsetY = 0;
        ctx.strokeStyle = fill;
        ctx.lineWidth = shaftWidth;
        ctx.beginPath();
        ctx.moveTo(p0.x, p0.y);
        ctx.quadraticCurveTo(c1.x, c1.y, shaftEnd.x, shaftEnd.y);
        ctx.stroke();
        ctx.fillStyle = fill;
        ctx.lineWidth = 1;
        ctx.beginPath();
        ctx.moveTo(p1.x, p1.y);
        ctx.lineTo(w1.x, w1.y);
        ctx.lineTo(w2.x, w2.y);
        ctx.closePath();
        ctx.stroke();
        ctx.fill();
      }
      break;
    }
    case 'circle-highlight': {
      ctx.strokeStyle = fill;
      ctx.lineWidth = Math.max(6, sw * 1.6);
      ctx.beginPath();
      ctx.ellipse(w / 2, h / 2, Math.max(4, w / 2 - sw), Math.max(4, h / 2 - sw), 0, 0, Math.PI * 2);
      ctx.stroke();
      break;
    }
    case 'strikethrough': {
      ctx.strokeStyle = fill;
      ctx.lineWidth = Math.max(10, Math.min(w, h) * 0.16);
      ctx.beginPath();
      ctx.moveTo(w * 0.06, h * 0.84);
      ctx.lineTo(w * 0.94, h * 0.16);
      ctx.stroke();
      break;
    }
    case 'marker-box': {
      roundRectPath(ctx, 0, 0, w, h, 8);
      ctx.fillStyle = fill;
      ctx.fill();
      if (layer.stroke && layer.strokeWidth > 0) {
        ctx.strokeStyle = stroke;
        ctx.lineWidth = sw;
        ctx.stroke();
      }
      break;
    }
  }

  ctx.restore();
}

/**
 * Full-bleed outer colored frame border with rounded inner cutout (`evenodd`).
 */
export function renderFrameBorderLayer(
  ctx: CanvasRenderingContext2D,
  layer: ShapeLayer
): void {
  const cfg = layer.frameBorderConfig;
  if (!cfg) return;
  const w = layer.transform.width;
  const h = layer.transform.height;
  const t = Math.max(4, Math.min(64, cfg.thickness || 18));
  const r = Math.max(0, Math.min(64, cfg.radius || 20));
  ctx.save();
  ctx.beginPath();
  ctx.rect(0, 0, w, h);
  ctx.moveTo(t + r, t);
  ctx.lineTo(w - t - r, t);
  ctx.quadraticCurveTo(w - t, t, w - t, t + r);
  ctx.lineTo(w - t, h - t - r);
  ctx.quadraticCurveTo(w - t, h - t, w - t - r, h - t);
  ctx.lineTo(t + r, h - t);
  ctx.quadraticCurveTo(t, h - t, t, h - t - r);
  ctx.lineTo(t, t + r);
  ctx.quadraticCurveTo(t, t, t + r, t);
  ctx.closePath();
  ctx.fillStyle = cfg.color || '#F97316';
  ctx.fill('evenodd');

  // Subtle 1.5px inner specular hairline highlight
  ctx.beginPath();
  ctx.moveTo(t + r, t);
  ctx.lineTo(w - t - r, t);
  ctx.quadraticCurveTo(w - t, t, w - t, t + r);
  ctx.lineTo(w - t, h - t - r);
  ctx.quadraticCurveTo(w - t, h - t, w - t - r, h - t);
  ctx.lineTo(t + r, h - t);
  ctx.quadraticCurveTo(t, h - t, t, h - t - r);
  ctx.lineTo(t, t + r);
  ctx.quadraticCurveTo(t, t, t + r, t);
  ctx.closePath();
  ctx.strokeStyle = 'rgba(255,255,255,0.22)';
  ctx.lineWidth = 1.5;
  ctx.stroke();
  ctx.restore();
}

/**
 * Solid top header banner with soft bottom shadow and optional 4px accent divider.
 */
export function renderHeaderBarLayer(
  ctx: CanvasRenderingContext2D,
  layer: ShapeLayer
): void {
  const cfg = layer.headerBarConfig;
  if (!cfg) return;
  const w = layer.transform.width;
  const h = Math.max(80, Math.min(360, cfg.height || layer.transform.height || 224));
  ctx.save();
  ctx.fillStyle = cfg.color || '#090D16';
  ctx.fillRect(0, 0, w, h);

  const grad = ctx.createLinearGradient(0, h, 0, h + 28);
  grad.addColorStop(0, 'rgba(0,0,0,0.55)');
  grad.addColorStop(1, 'rgba(0,0,0,0)');
  ctx.fillStyle = grad;
  ctx.fillRect(0, h, w, 28);

  if (cfg.accentLineColor) {
    ctx.fillStyle = cfg.accentLineColor;
    ctx.fillRect(0, h - 4, w, 4);
  }
  ctx.restore();
}
