/**
 * Client-side typed image asset preparation helper (Editor PR 3).
 *
 * - Enforces raw file size <= 10 MiB and allowed MIME types before upload.
 * - OWASP SVG safety: rasterizes `.svg` logo uploads to clean transparent PNG
 *   via <img> -> <canvas> so raw executable SVG XML is never sent or rendered inline.
 * - EXIF-safe downscaling via createImageBitmap({ imageOrientation: 'from-image' })
 *   to <= 1536px so 10 MB phone photos shrink to ~200 KB before POST.
 * - Always calls bitmap.close() and URL.revokeObjectURL() in finally blocks.
 */

export type ClientAssetRole = 'face' | 'logo' | 'screenshot' | 'inspire';

export interface PreparedImageAsset {
  dataUri: string;
  name: string;
  mimeType: string;
  width: number;
  height: number;
  wasRasterizedSvg: boolean;
}

const MAX_RAW_BYTES = 10 * 1024 * 1024;
const MAX_RASTER_DIM = 1536;
const MAX_SVG_DIM = 1024;

const ALLOWED_RASTER_MIMES = new Set(['image/png', 'image/jpeg', 'image/webp']);
const YOUTUBE_URL_RE =
  /^https?:\/\/(?:www\.|m\.)?(?:youtube\.com\/(?:watch\?[^\s]*v=|shorts\/|embed\/|live\/)|youtu\.be\/)[A-Za-z0-9_-]{11}/i;

export function isYouTubeUrl(value: string): boolean {
  return YOUTUBE_URL_RE.test(value.trim());
}

export function extractFirstYouTubeUrl(text: string): string | null {
  const match = text.match(
    /https?:\/\/(?:www\.|m\.)?(?:youtube\.com\/(?:watch\?[^\s]*v=[A-Za-z0-9_-]{11}[^\s]*|shorts\/[A-Za-z0-9_-]{11}|embed\/[A-Za-z0-9_-]{11}|live\/[A-Za-z0-9_-]{11})|youtu\.be\/[A-Za-z0-9_-]{11})/i
  );
  return match ? match[0] : null;
}

function readFileAsDataUri(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => {
      if (typeof reader.result === 'string') resolve(reader.result);
      else reject(new Error('Failed to read image file'));
    };
    reader.onerror = () => reject(new Error('Failed to read image file'));
    reader.readAsDataURL(file);
  });
}

function blobToDataUri(blob: Blob): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => {
      if (typeof reader.result === 'string') resolve(reader.result);
      else reject(new Error('Failed to encode prepared image'));
    };
    reader.onerror = () => reject(new Error('Failed to encode prepared image'));
    reader.readAsDataURL(blob);
  });
}

async function rasterizeSvgFileToPng(file: File): Promise<PreparedImageAsset> {
  const objectUrl = URL.createObjectURL(file);
  try {
    const img = await new Promise<HTMLImageElement>((resolve, reject) => {
      const image = new Image();
      image.onload = () => resolve(image);
      image.onerror = () => reject(new Error('Invalid or unreadable SVG logo'));
      image.src = objectUrl;
    });

    const natW = img.naturalWidth || 512;
    const natH = img.naturalHeight || 512;
    const scale = Math.min(1, MAX_SVG_DIM / Math.max(natW, natH));
    const width = Math.max(16, Math.round(natW * scale));
    const height = Math.max(16, Math.round(natH * scale));

    const canvas = document.createElement('canvas');
    canvas.width = width;
    canvas.height = height;
    const ctx = canvas.getContext('2d');
    if (!ctx) throw new Error('Canvas 2D context unavailable for SVG conversion');
    ctx.clearRect(0, 0, width, height);
    ctx.drawImage(img, 0, 0, width, height);

    const dataUri = canvas.toDataURL('image/png');
    return {
      dataUri,
      name: file.name,
      mimeType: 'image/png',
      width,
      height,
      wasRasterizedSvg: true,
    };
  } finally {
    URL.revokeObjectURL(objectUrl);
  }
}

export async function prepareImageAsset(
  file: File,
  role: ClientAssetRole
): Promise<PreparedImageAsset> {
  if (file.size === 0) {
    throw new Error('Selected file is empty.');
  }
  if (file.size > MAX_RAW_BYTES) {
    throw new Error('File exceeds the 10 MB upload limit.');
  }

  const mime = (file.type || '').toLowerCase();
  const isSvg = mime === 'image/svg+xml' || /\.svg$/i.test(file.name);

  if (isSvg) {
    if (role !== 'logo') {
      throw new Error('SVG files are only supported for the Logo slot.');
    }
    return rasterizeSvgFileToPng(file);
  }

  if (!ALLOWED_RASTER_MIMES.has(mime)) {
    throw new Error(
      role === 'logo'
        ? 'Unsupported format. Use PNG, JPEG, WebP, or SVG.'
        : 'Unsupported format. Use PNG, JPEG, or WebP.'
    );
  }

  if (typeof createImageBitmap !== 'function') {
    const dataUri = await readFileAsDataUri(file);
    return {
      dataUri,
      name: file.name,
      mimeType: mime,
      width: 0,
      height: 0,
      wasRasterizedSvg: false,
    };
  }

  let bitmap: ImageBitmap | null = null;
  try {
    bitmap = await createImageBitmap(file, { imageOrientation: 'from-image' });
    const srcW = bitmap.width;
    const srcH = bitmap.height;
    const maxDim = Math.max(srcW, srcH);
    const scale = maxDim > MAX_RASTER_DIM ? MAX_RASTER_DIM / maxDim : 1;
    const targetW = Math.max(16, Math.round(srcW * scale));
    const targetH = Math.max(16, Math.round(srcH * scale));
    const outMime = role === 'logo' ? 'image/png' : 'image/webp';

    const canvas = document.createElement('canvas');
    canvas.width = targetW;
    canvas.height = targetH;
    const ctx = canvas.getContext('2d');
    if (!ctx) {
      const dataUri = await readFileAsDataUri(file);
      return {
        dataUri,
        name: file.name,
        mimeType: mime,
        width: srcW,
        height: srcH,
        wasRasterizedSvg: false,
      };
    }

    ctx.drawImage(bitmap, 0, 0, targetW, targetH);

    const blob = await new Promise<Blob | null>(resolve =>
      canvas.toBlob(resolve, outMime, outMime === 'image/png' ? undefined : 0.9)
    );
    const dataUri = blob
      ? await blobToDataUri(blob)
      : canvas.toDataURL(outMime === 'image/png' ? 'image/png' : 'image/jpeg', 0.9);

    return {
      dataUri,
      name: file.name,
      mimeType: blob?.type || outMime,
      width: targetW,
      height: targetH,
      wasRasterizedSvg: false,
    };
  } finally {
    bitmap?.close();
  }
}
