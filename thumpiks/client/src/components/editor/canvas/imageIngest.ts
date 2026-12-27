/**
 * Safe image ingest helpers for clipboard paste, drag-drop, and SVG logo placement.
 * - Extracts clipboardData File handles synchronously (Safari clears items across await)
 * - Normalizes SVGs (strips scripts/event handlers, injects pixel width/height from viewBox)
 * - Converts Display-P3 -> sRGB and honors EXIF orientation ('from-image')
 * - Caps bitmaps at maxEdge (2560px) to stay within iOS Safari 16.7 MP canvas limit
 */

import { acquireScratchCanvas, getSrgbContext, releaseScratchCanvas } from './scratchCanvasPool';

export interface IngestedImage {
  dataUrl: string;
  width: number;
  height: number;
  isSvg: boolean;
}

/**
 * Synchronously extracts image Files from a ClipboardEvent before any await.
 * Safari invalidates `clipboardData.items` as soon as the event handler yields.
 */
export function extractClipboardImageFiles(e: ClipboardEvent): File[] {
  const files: File[] = [];
  const items = e.clipboardData?.items;
  if (items) {
    for (let i = 0; i < items.length; i++) {
      const item = items[i];
      if (item.kind === 'file' && item.type.startsWith('image/')) {
        const f = item.getAsFile();
        if (f) files.push(f);
      }
    }
  }
  if (files.length === 0 && e.clipboardData?.files) {
    for (let i = 0; i < e.clipboardData.files.length; i++) {
      const f = e.clipboardData.files[i];
      if (f.type.startsWith('image/') || /\.(png|jpe?g|webp|gif|svg|heic|heif)$/i.test(f.name)) {
        files.push(f);
      }
    }
  }
  return files;
}

/** Checks for HEIC/HEIF by MIME type, extension, or ISO-BMFF ftyp magic bytes. */
export async function isHeicBlob(blob: Blob): Promise<boolean> {
  if (/heic|heif/i.test(blob.type)) return true;
  if (blob instanceof File && /\.(heic|heif)$/i.test(blob.name)) return true;
  try {
    const header = new Uint8Array(await blob.slice(0, 12).arrayBuffer());
    if (header.length >= 12) {
      const brand = String.fromCharCode(header[4], header[5], header[6], header[7]);
      const major = String.fromCharCode(header[8], header[9], header[10], header[11]);
      if (brand === 'ftyp' && /^(heic|heix|hevc|hevx|mif1|msf1)$/i.test(major)) {
        return true;
      }
    }
  } catch {
    // Ignore slice read failures
  }
  return false;
}

/**
 * Strips executable SVG scripts/event handlers and ensures explicit pixel width/height
 * derived from viewBox (scaled up for crisp rasterization; avoids Firefox/Safari blank SVGs).
 */
export function normalizeSvgMarkup(
  rawSvg: string,
  targetMaxEdge = 1024
): { markup: string; width: number; height: number } {
  // Strip script tags, foreignObject, and inline event handlers
  let cleaned = rawSvg
    .replace(/<script[\s\S]*?<\/script>/gi, '')
    .replace(/<foreignObject[\s\S]*?<\/foreignObject>/gi, '')
    .replace(/\son[a-z]+\s*=\s*("[^"]*"|'[^']*'|[^\s>]+)/gi, '')
    .replace(/(href|xlink:href)\s*=\s*(['"])\s*javascript:[^'"]*\2/gi, '');

  const svgOpenMatch = cleaned.match(/<svg\b[^>]*>/i);
  if (!svgOpenMatch) {
    return { markup: cleaned, width: 512, height: 512 };
  }

  let openTag = svgOpenMatch[0];
  const vbMatch = openTag.match(/viewBox\s*=\s*["']\s*[-\d.]+\s+[-\d.]+\s+([\d.]+)\s+([\d.]+)\s*["']/i);
  const wMatch = openTag.match(/\bwidth\s*=\s*["']([\d.]+)(?:px)?["']/i);
  const hMatch = openTag.match(/\bheight\s*=\s*["']([\d.]+)(?:px)?["']/i);

  let baseW = vbMatch ? parseFloat(vbMatch[1]) : wMatch ? parseFloat(wMatch[1]) : 512;
  let baseH = vbMatch ? parseFloat(vbMatch[2]) : hMatch ? parseFloat(hMatch[1]) : 512;
  if (!Number.isFinite(baseW) || baseW <= 0) baseW = 512;
  if (!Number.isFinite(baseH) || baseH <= 0) baseH = 512;

  const maxDim = Math.max(baseW, baseH);
  const scale = targetMaxEdge / maxDim;
  const outW = Math.round(baseW * scale);
  const outH = Math.round(baseH * scale);

  if (!/\bxmlns\s*=/i.test(openTag)) {
    openTag = openTag.replace('<svg', '<svg xmlns="http://www.w3.org/2000/svg"');
  }
  if (!vbMatch) {
    openTag = openTag.replace('<svg', `<svg viewBox="0 0 ${baseW} ${baseH}"`);
  }
  openTag = openTag.replace(/\s+width\s*=\s*["'][^"']*["']/gi, '');
  openTag = openTag.replace(/\s+height\s*=\s*["'][^"']*["']/gi, '');
  openTag = openTag.replace('<svg', `<svg width="${outW}" height="${outH}"`);

  cleaned = cleaned.replace(svgOpenMatch[0], openTag);
  return { markup: cleaned, width: outW, height: outH };
}

/**
 * Ingests a pasted/dropped/uploaded image Blob into a CORS-safe, sRGB,
 * EXIF-oriented, bounded (<= maxEdge) data URL.
 */
export async function ingestImageBlob(
  blob: Blob,
  maxEdge = 2560
): Promise<IngestedImage> {
  if (await isHeicBlob(blob)) {
    throw new Error(
      'HEIC/HEIF photos are not supported in this browser. Please export as PNG or JPG first.'
    );
  }

  // Handle SVG via normalized Blob URL + Image.decode() (never createImageBitmap on SVG)
  const isSvg =
    blob.type.toLowerCase().startsWith('image/svg+xml') ||
    (blob instanceof File && /\.svg$/i.test(blob.name));

  if (isSvg) {
    const raw = await blob.text();
    const normalized = normalizeSvgMarkup(raw, Math.min(1024, maxEdge));
    const svgBlob = new Blob([normalized.markup], { type: 'image/svg+xml;charset=utf-8' });
    const dataUrl = `data:image/svg+xml;charset=utf-8,${encodeURIComponent(normalized.markup)}`;

    // Verify it decodes cleanly
    const objectUrl = URL.createObjectURL(svgBlob);
    try {
      const img = new Image();
      img.crossOrigin = 'anonymous';
      img.src = objectUrl;
      if (typeof img.decode === 'function') {
        await img.decode();
      } else {
        await new Promise<void>((resolve, reject) => {
          img.onload = () => resolve();
          img.onerror = () => reject(new Error('Failed to decode SVG'));
        });
      }
    } finally {
      URL.revokeObjectURL(objectUrl);
    }

    return {
      dataUrl,
      width: normalized.width,
      height: normalized.height,
      isSvg: true,
    };
  }

  // Raster path: EXIF from-image + sRGB conversion + bounded resize
  if (typeof createImageBitmap === 'function') {
    const initialBitmap = await createImageBitmap(blob, {
      imageOrientation: 'from-image',
      colorSpaceConversion: 'default',
    });

    const origW = initialBitmap.width;
    const origH = initialBitmap.height;
    const longest = Math.max(origW, origH);
    let drawSource: ImageBitmap = initialBitmap;
    let outW = origW;
    let outH = origH;

    if (longest > maxEdge) {
      const ratio = maxEdge / longest;
      outW = Math.max(1, Math.round(origW * ratio));
      outH = Math.max(1, Math.round(origH * ratio));
      try {
        const resized = await createImageBitmap(blob, {
          imageOrientation: 'from-image',
          colorSpaceConversion: 'default',
          resizeWidth: origW >= origH ? outW : undefined,
          resizeHeight: origH > origW ? outH : undefined,
          resizeQuality: 'high',
        });
        initialBitmap.close();
        drawSource = resized;
      } catch {
        // Fallback: downsample via scratch canvas
      }
    }

    const scratch = acquireScratchCanvas(outW, outH);
    try {
      const ctx = getSrgbContext(scratch);
      if (!ctx) throw new Error('Could not acquire 2D canvas context');
      ctx.imageSmoothingEnabled = true;
      ctx.imageSmoothingQuality = 'high';
      ctx.drawImage(drawSource, 0, 0, outW, outH);
      const mime = blob.type === 'image/jpeg' ? 'image/jpeg' : 'image/png';
      const dataUrl =
        mime === 'image/jpeg'
          ? scratch.toDataURL('image/jpeg', 0.92)
          : scratch.toDataURL('image/png');
      return { dataUrl, width: outW, height: outH, isSvg: false };
    } finally {
      drawSource.close();
      releaseScratchCanvas(scratch);
    }
  }

  // Fallback for environments without createImageBitmap
  const objectUrl = URL.createObjectURL(blob);
  try {
    const img = new Image();
    img.crossOrigin = 'anonymous';
    img.src = objectUrl;
    await new Promise<void>((resolve, reject) => {
      img.onload = () => resolve();
      img.onerror = () => reject(new Error('Failed to load image'));
    });
    const ratio = Math.min(1, maxEdge / Math.max(img.naturalWidth || 1, img.naturalHeight || 1));
    const outW = Math.max(1, Math.round((img.naturalWidth || 1) * ratio));
    const outH = Math.max(1, Math.round((img.naturalHeight || 1) * ratio));
    const scratch = acquireScratchCanvas(outW, outH);
    try {
      const ctx = getSrgbContext(scratch);
      if (!ctx) throw new Error('Could not acquire 2D canvas context');
      ctx.drawImage(img, 0, 0, outW, outH);
      return { dataUrl: scratch.toDataURL('image/png'), width: outW, height: outH, isSvg: false };
    } finally {
      releaseScratchCanvas(scratch);
    }
  } finally {
    URL.revokeObjectURL(objectUrl);
  }
}

/** Curated crisp built-in vector logos (zero external network fetches, safe for sRGB export). */
export interface BuiltinLogo {
  id: string;
  label: string;
  svg: string;
  defaultSize: number;
}

export const BUILTIN_LOGOS: BuiltinLogo[] = [
  {
    id: 'youtube',
    label: 'YouTube',
    defaultSize: 180,
    svg: '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 128 90" width="512" height="360"><rect width="128" height="90" rx="20" fill="#FF0000"/><polygon points="51,24 51,66 86,45" fill="#FFFFFF"/></svg>',
  },
  {
    id: 'github',
    label: 'GitHub',
    defaultSize: 160,
    svg: '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 98 96" width="512" height="502"><path fill-rule="evenodd" clip-rule="evenodd" d="M48.854 0C21.839 0 0 22 0 49.217c0 21.756 13.993 40.172 33.405 46.69 2.427.49 3.316-1.059 3.316-2.362 0-1.141-.08-5.052-.08-9.127-13.59 2.934-16.42-5.867-16.42-5.867-2.184-5.704-5.42-7.17-5.42-7.17-4.448-3.015.324-3.015.324-3.015 4.934.326 7.523 5.052 7.523 5.052 4.367 7.496 11.404 5.378 14.235 4.074.404-3.178 1.699-5.378 3.074-6.6-10.839-1.141-22.243-5.378-22.243-24.283 0-5.378 1.94-9.778 5.014-13.2-.485-1.222-2.184-6.275.486-13.038 0 0 4.125-1.304 13.426 5.052a46.97 46.97 0 0 1 12.214-1.63c4.125 0 8.33.571 12.213 1.63 9.302-6.356 13.427-5.052 13.427-5.052 2.67 6.763.97 11.816.485 13.038 3.155 3.422 5.015 7.822 5.015 13.2 0 18.905-11.404 23.06-22.324 24.283 1.78 1.548 3.316 4.481 3.316 9.126 0 6.6-.08 11.897-.08 13.526 0 1.304.89 2.853 3.316 2.364 19.412-6.52 33.405-24.935 33.405-46.691C97.707 22 75.788 0 48.854 0z" fill="#FFFFFF"/></svg>',
  },
  {
    id: 'react',
    label: 'React',
    defaultSize: 160,
    svg: '<svg xmlns="http://www.w3.org/2000/svg" viewBox="-11.5 -10.23174 23 20.46348" width="512" height="456"><circle r="2.05" fill="#61DAFB"/><g stroke="#61DAFB" stroke-width="1" fill="none"><ellipse rx="11" ry="4.2"/><ellipse rx="11" ry="4.2" transform="rotate(60)"/><ellipse rx="11" ry="4.2" transform="rotate(120)"/></g></svg>',
  },
  {
    id: 'typescript',
    label: 'TS',
    defaultSize: 150,
    svg: '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 128 128" width="512" height="512"><rect width="128" height="128" rx="16" fill="#3178C6"/><text x="64" y="96" font-family="Arial,sans-serif" font-size="64" font-weight="900" fill="#FFFFFF" text-anchor="middle">TS</text></svg>',
  },
  {
    id: 'ai-spark',
    label: 'AI Spark',
    defaultSize: 160,
    svg: '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 128 128" width="512" height="512"><path d="M64 8 L78 50 L120 64 L78 78 L64 120 L50 78 L8 64 L50 50 Z" fill="#FFD600" stroke="#000000" stroke-width="6" stroke-linejoin="round"/></svg>',
  },
];
