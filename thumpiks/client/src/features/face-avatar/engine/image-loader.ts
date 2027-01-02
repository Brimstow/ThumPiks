export interface LoadedBeautySource {
  workingBitmap: ImageBitmap;
  landmarkBitmap: ImageBitmap;
  workingWidth: number;
  workingHeight: number;
  aspect: number;
  sourceBlob: Blob;
  dispose: () => void;
}

export interface LoadBeautySourceOptions {
  maxWorkingDim?: number;
  maxLandmarkDim?: number;
  signal?: AbortSignal;
}

const DEFAULT_MAX_WORKING_DIM = 2048;
const MOBILE_MAX_WORKING_DIM = 1024;
const DEFAULT_MAX_LANDMARK_DIM = 1024;

function isLikelyMobileViewport(): boolean {
  if (typeof window === 'undefined') return false;
  return window.innerWidth <= 768 || (navigator.maxTouchPoints ?? 0) > 1;
}

export function fitDimensions(
  width: number,
  height: number,
  maxDim: number
): { width: number; height: number } {
  const safeW = Math.max(1, Math.round(width));
  const safeH = Math.max(1, Math.round(height));
  const longest = Math.max(safeW, safeH);
  if (longest <= maxDim) {
    return { width: safeW, height: safeH };
  }
  const scale = maxDim / longest;
  return {
    width: Math.max(1, Math.round(safeW * scale)),
    height: Math.max(1, Math.round(safeH * scale)),
  };
}

async function decodeWithImageElementFallback(
  blob: Blob
): Promise<HTMLImageElement> {
  const objectUrl = URL.createObjectURL(blob);
  try {
    const img = new Image();
    img.decoding = 'async';
    img.src = objectUrl;
    if (typeof img.decode === 'function') {
      await img.decode();
    } else {
      await new Promise<void>((resolve, reject) => {
        img.onload = () => resolve();
        img.onerror = () => reject(new Error('Failed to decode image'));
      });
    }
    return img;
  } finally {
    URL.revokeObjectURL(objectUrl);
  }
}

async function decodeBlobToBitmap(blob: Blob): Promise<ImageBitmap> {
  if (typeof createImageBitmap === 'function') {
    try {
      return await createImageBitmap(blob, {
        imageOrientation: 'from-image',
      });
    } catch {
      try {
        return await createImageBitmap(blob);
      } catch {
        // Fall through to HTMLImageElement decode
      }
    }
  }

  const img = await decodeWithImageElementFallback(blob);
  const canvas = document.createElement('canvas');
  canvas.width = img.naturalWidth || img.width || 1;
  canvas.height = img.naturalHeight || img.height || 1;
  const ctx = canvas.getContext('2d');
  if (!ctx) {
    canvas.width = 0;
    canvas.height = 0;
    throw new Error('Could not acquire 2D canvas context for image decode');
  }
  ctx.drawImage(img, 0, 0);
  try {
    return await createImageBitmap(canvas);
  } finally {
    canvas.width = 0;
    canvas.height = 0;
  }
}

async function resizeBitmap(
  source: ImageBitmap,
  targetWidth: number,
  targetHeight: number
): Promise<ImageBitmap> {
  const canvas = document.createElement('canvas');
  canvas.width = targetWidth;
  canvas.height = targetHeight;
  const ctx = canvas.getContext('2d');
  if (!ctx) {
    canvas.width = 0;
    canvas.height = 0;
    throw new Error('Could not acquire 2D canvas context for image resize');
  }
  ctx.imageSmoothingEnabled = true;
  ctx.imageSmoothingQuality = 'high';
  ctx.drawImage(source, 0, 0, targetWidth, targetHeight);
  try {
    return await createImageBitmap(canvas);
  } finally {
    canvas.width = 0;
    canvas.height = 0;
  }
}

export function resolveWorkingMaxDim(requested?: number): number {
  if (typeof requested === 'number' && Number.isFinite(requested) && requested > 0) {
    return Math.min(Math.round(requested), DEFAULT_MAX_WORKING_DIM);
  }
  return isLikelyMobileViewport()
    ? MOBILE_MAX_WORKING_DIM
    : DEFAULT_MAX_WORKING_DIM;
}

/**
 * Pure-JS conversion of a `data:image/...` URI to a Blob without calling `fetch()`
 * (avoids CSP `connect-src` blocks in deployed strict-CSP environments).
 */
export function dataUrlToBlob(dataUrl: string): Blob {
  const commaIdx = dataUrl.indexOf(',');
  if (commaIdx === -1) {
    throw new Error('Invalid data URI image');
  }
  const header = dataUrl.slice(5, commaIdx);
  const payload = dataUrl.slice(commaIdx + 1);
  const semiParts = header.split(';').map(p => p.trim());
  const mime = (semiParts[0] || '').toLowerCase();
  if (!mime.startsWith('image/')) {
    throw new Error('Data URI must contain an image MIME type');
  }
  const isBase64 = semiParts.some(p => p.toLowerCase() === 'base64');
  if (isBase64) {
    const binary = atob(payload);
    const bytes = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i += 1) {
      bytes[i] = binary.charCodeAt(i);
    }
    return new Blob([bytes], { type: mime });
  }
  const decoded = decodeURIComponent(payload);
  const bytes = new Uint8Array(decoded.length);
  for (let i = 0; i < decoded.length; i += 1) {
    bytes[i] = decoded.charCodeAt(i);
  }
  return new Blob([bytes], { type: mime });
}

function throwIfAborted(signal?: AbortSignal): void {
  if (signal?.aborted) {
    throw new DOMException('Image load aborted', 'AbortError');
  }
}

async function decodeBlobUrlViaImage(
  blobUrl: string,
  signal?: AbortSignal
): Promise<{ decoded: ImageBitmap; sourceBlob: Blob }> {
  throwIfAborted(signal);
  // Same-origin blob: URLs are origin-clean under img-src and must NOT set crossOrigin
  const img = new Image();
  img.decoding = 'async';
  img.src = blobUrl;
  if (typeof img.decode === 'function') {
    await img.decode();
  } else {
    await new Promise<void>((resolve, reject) => {
      img.onload = () => resolve();
      img.onerror = () => reject(new Error('Failed to decode blob image'));
    });
  }
  throwIfAborted(signal);

  const width = img.naturalWidth || img.width || 1;
  const height = img.naturalHeight || img.height || 1;
  const canvas = document.createElement('canvas');
  canvas.width = width;
  canvas.height = height;
  const ctx = canvas.getContext('2d', { colorSpace: 'srgb' });
  if (!ctx) {
    canvas.width = 0;
    canvas.height = 0;
    throw new Error('Could not acquire 2D canvas context for blob image decode');
  }
  try {
    ctx.drawImage(img, 0, 0, width, height);
    const decoded = await createImageBitmap(canvas);
    const sourceBlob = await new Promise<Blob>((resolve, reject) => {
      canvas.toBlob(blob => {
        if (blob) {
          resolve(blob);
        } else {
          reject(new Error('Failed to serialize blob image snapshot'));
        }
      }, 'image/png');
    });
    return { decoded, sourceBlob };
  } finally {
    canvas.width = 0;
    canvas.height = 0;
  }
}

/**
 * Fetches an avatar photo via CORS-safe mode (`credentials: 'omit'`) to avoid
 * WebGL tainting under `COEP: credentialless`, decodes respecting EXIF without
 * `flipY` (matching MediaPipe top-left origin), and caps working dimensions to
 * stay within iOS Safari memory budgets.
 * Decodes `data:` and `blob:` URIs without `fetch()` so strict `connect-src` CSP passes.
 */
export async function loadCorsSafeImage(
  url: string,
  options: LoadBeautySourceOptions = {}
): Promise<LoadedBeautySource> {
  const maxWorkingDim = resolveWorkingMaxDim(options.maxWorkingDim);
  const maxLandmarkDim = options.maxLandmarkDim ?? DEFAULT_MAX_LANDMARK_DIM;

  let sourceBlob: Blob;
  let decoded: ImageBitmap;
  if (url.startsWith('data:')) {
    throwIfAborted(options.signal);
    sourceBlob = dataUrlToBlob(url);
    decoded = await decodeBlobToBitmap(sourceBlob);
  } else if (url.startsWith('blob:')) {
    const localResult = await decodeBlobUrlViaImage(url, options.signal);
    decoded = localResult.decoded;
    sourceBlob = localResult.sourceBlob;
  } else {
    const response = await fetch(url, {
      mode: 'cors',
      credentials: 'omit',
      signal: options.signal,
    });
    if (!response.ok) {
      throw new Error(`Failed to fetch photo (${response.status})`);
    }
    sourceBlob = await response.blob();
    decoded = await decodeBlobToBitmap(sourceBlob);
  }

  const workSize = fitDimensions(decoded.width, decoded.height, maxWorkingDim);
  const landmarkSize = fitDimensions(
    decoded.width,
    decoded.height,
    maxLandmarkDim
  );

  let workingBitmap: ImageBitmap | null = null;
  let landmarkBitmap: ImageBitmap | null = null;
  try {
    workingBitmap =
      workSize.width === decoded.width && workSize.height === decoded.height
        ? decoded
        : await resizeBitmap(decoded, workSize.width, workSize.height);
    if (workingBitmap !== decoded) {
      try {
        decoded.close();
      } catch {
        // ignore already closed
      }
    }
    landmarkBitmap = await resizeBitmap(
      workingBitmap,
      landmarkSize.width,
      landmarkSize.height
    );
  } catch (err) {
    try {
      workingBitmap?.close();
    } catch {
      // ignore already closed
    }
    if (workingBitmap !== decoded) {
      try {
        decoded.close();
      } catch {
        // ignore already closed
      }
    }
    try {
      landmarkBitmap?.close();
    } catch {
      // ignore already closed
    }
    throw err;
  }

  return {
    workingBitmap,
    landmarkBitmap,
    workingWidth: workingBitmap.width,
    workingHeight: workingBitmap.height,
    aspect:
      workingBitmap.height > 0 ? workingBitmap.width / workingBitmap.height : 1,
    sourceBlob,
    dispose: () => {
      try {
        workingBitmap.close();
      } catch {
        // ignore
      }
      try {
        landmarkBitmap.close();
      } catch {
        // ignore
      }
    },
  };
}
