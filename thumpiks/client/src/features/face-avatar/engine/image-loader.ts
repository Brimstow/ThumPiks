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
 * Fetches an avatar photo via CORS-safe mode (`credentials: 'omit'`) to avoid
 * WebGL tainting under `COEP: credentialless`, decodes respecting EXIF without
 * `flipY` (matching MediaPipe top-left origin), and caps working dimensions to
 * stay within iOS Safari memory budgets.
 */
export async function loadCorsSafeImage(
  url: string,
  options: LoadBeautySourceOptions = {}
): Promise<LoadedBeautySource> {
  const maxWorkingDim = resolveWorkingMaxDim(options.maxWorkingDim);
  const maxLandmarkDim = options.maxLandmarkDim ?? DEFAULT_MAX_LANDMARK_DIM;

  const isLocalUri = url.startsWith('data:') || url.startsWith('blob:');
  const response = await fetch(
    url,
    isLocalUri
      ? { signal: options.signal }
      : {
          mode: 'cors',
          credentials: 'omit',
          signal: options.signal,
        }
  );
  if (!response.ok) {
    throw new Error(`Failed to fetch photo (${response.status})`);
  }
  const sourceBlob = await response.blob();
  const decoded = await decodeBlobToBitmap(sourceBlob);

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
