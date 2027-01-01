import type { NormalizedCropRect } from '../types';

export const ALLOWED_RASTER_MIMES = [
  'image/jpeg',
  'image/png',
  'image/webp',
] as const;

export type AllowedRasterMime = (typeof ALLOWED_RASTER_MIMES)[number];

export const MAX_AVATAR_UPLOAD_BYTES = 7 * 1024 * 1024; // 7 MiB (matches backend direct base64 upload cap inside Express's 10 MiB JSON limit)

export const UNSUPPORTED_RASTER_MESSAGE =
  'Please upload a JPG, PNG, or WebP image. HEIC and SVG files are not supported.';
export const SVG_CLIPBOARD_MESSAGE =
  'SVG images are not supported. Paste a JPG, PNG, or WebP image.';
export const FILE_TOO_LARGE_MESSAGE = 'Image must be 7 MB or smaller.';

const ALLOWED_RASTER_MIME_SET: ReadonlySet<string> = new Set(ALLOWED_RASTER_MIMES);
const BLOCKED_RASTER_EXTENSION_RE = /\.(heic|heif|avif|svg|gif)$/i;
const SVG_EXTENSION_RE = /\.svg$/i;
const EDITABLE_ANCESTOR_SELECTOR =
  'input, textarea, select, [contenteditable="true"], [contenteditable=""], [contenteditable="plaintext-only"]';

export type YouTubeCropPresetId = 'full' | 'center' | 'left' | 'right';

export interface YouTubeCropPresetOption {
  id: YouTubeCropPresetId;
  label: string;
  description: string;
  crop?: NormalizedCropRect;
}

export const YOUTUBE_CROP_PRESETS: readonly YouTubeCropPresetOption[] = [
  {
    id: 'full',
    label: 'Full Frame',
    description: 'Use the entire thumbnail frame',
  },
  {
    id: 'center',
    label: 'Center Face Crop',
    description: 'Focus on a centered subject and trim side text',
    crop: { x: 0.25, y: 0.05, width: 0.5, height: 0.9 },
  },
  {
    id: 'left',
    label: 'Left Subject',
    description: 'Crop the left half of the thumbnail',
    crop: { x: 0.02, y: 0.05, width: 0.5, height: 0.9 },
  },
  {
    id: 'right',
    label: 'Right Subject',
    description: 'Crop the right half of the thumbnail',
    crop: { x: 0.48, y: 0.05, width: 0.5, height: 0.9 },
  },
];

export function getErrorMessage(err: unknown, fallback: string): string {
  if (err instanceof Error && err.message.trim().length > 0) {
    return err.message.trim();
  }
  return fallback;
}

export function isAbortError(err: unknown): boolean {
  if (typeof DOMException !== 'undefined' && err instanceof DOMException) {
    return err.name === 'AbortError';
  }
  return err instanceof Error && err.name === 'AbortError';
}

export function detectAllowedRasterMagicBytes(
  bytes: Uint8Array
): AllowedRasterMime | null {
  // JPEG: FF D8 FF
  if (
    bytes.length >= 3 &&
    bytes[0] === 0xff &&
    bytes[1] === 0xd8 &&
    bytes[2] === 0xff
  ) {
    return 'image/jpeg';
  }

  // PNG: 89 50 4E 47 0D 0A 1A 0A
  if (
    bytes.length >= 8 &&
    bytes[0] === 0x89 &&
    bytes[1] === 0x50 &&
    bytes[2] === 0x4e &&
    bytes[3] === 0x47 &&
    bytes[4] === 0x0d &&
    bytes[5] === 0x0a &&
    bytes[6] === 0x1a &&
    bytes[7] === 0x0a
  ) {
    return 'image/png';
  }

  // WebP: RIFF????WEBP (explicitly rejects RIFF????WAVE, etc.)
  if (
    bytes.length >= 12 &&
    bytes[0] === 0x52 &&
    bytes[1] === 0x49 &&
    bytes[2] === 0x46 &&
    bytes[3] === 0x46 &&
    bytes[8] === 0x57 &&
    bytes[9] === 0x45 &&
    bytes[10] === 0x42 &&
    bytes[11] === 0x50
  ) {
    return 'image/webp';
  }

  return null;
}

export function isEditableEventTarget(target: EventTarget | null): boolean {
  if (!target) return false;

  let element: Element | null = null;
  if (target instanceof Element) {
    element = target;
  } else if (typeof Node !== 'undefined' && target instanceof Node) {
    element = target.parentElement;
  }

  if (!element) return false;

  const tag = element.tagName.toLowerCase();
  if (tag === 'input' || tag === 'textarea' || tag === 'select') {
    return true;
  }

  if (element instanceof HTMLElement && element.isContentEditable) {
    return true;
  }

  const contentEditableAttr = element.getAttribute('contenteditable');
  if (contentEditableAttr !== null) {
    const normalizedAttr = contentEditableAttr.trim().toLowerCase();
    if (
      normalizedAttr === 'true' ||
      normalizedAttr === '' ||
      normalizedAttr === 'plaintext-only'
    ) {
      return true;
    }
  }

  return (
    typeof element.closest === 'function' &&
    element.closest(EDITABLE_ANCESTOR_SELECTOR) !== null
  );
}

function normalizeMime(rawMime: string | undefined | null): string {
  return (rawMime ?? '').trim().toLowerCase();
}

type ClipboardCandidateDecision =
  | { kind: 'file'; file: File }
  | { kind: 'error'; error: string }
  | { kind: 'deferred_error'; error: string }
  | { kind: 'ignore' };

function evaluateClipboardCandidate(
  declaredType: string,
  file: File | null
): ClipboardCandidateDecision {
  const effectiveType = normalizeMime(declaredType) || normalizeMime(file?.type);
  const fileName = file?.name ?? '';

  if (effectiveType === 'image/svg+xml' || SVG_EXTENSION_RE.test(fileName)) {
    return { kind: 'error', error: SVG_CLIPBOARD_MESSAGE };
  }

  if (BLOCKED_RASTER_EXTENSION_RE.test(fileName)) {
    return { kind: 'deferred_error', error: UNSUPPORTED_RASTER_MESSAGE };
  }

  if (ALLOWED_RASTER_MIME_SET.has(effectiveType)) {
    if (!file) {
      return { kind: 'ignore' };
    }
    if (file.size > MAX_AVATAR_UPLOAD_BYTES) {
      return { kind: 'error', error: FILE_TOO_LARGE_MESSAGE };
    }
    return { kind: 'file', file };
  }

  if (effectiveType.startsWith('image/')) {
    return { kind: 'deferred_error', error: UNSUPPORTED_RASTER_MESSAGE };
  }

  return { kind: 'ignore' };
}

export function extractSafeClipboardImageFile(
  clipboardData: DataTransfer | null
): { file: File | null; error: string | null } {
  if (!clipboardData) {
    return { file: null, error: null };
  }

  let deferredError: string | null = null;

  const items = clipboardData.items;
  if (items && items.length > 0) {
    for (let i = 0; i < items.length; i += 1) {
      const item = items[i];
      if (!item) continue;

      const itemType = normalizeMime(item.type);
      if (itemType === 'image/svg+xml') {
        return { file: null, error: SVG_CLIPBOARD_MESSAGE };
      }

      if (item.kind !== 'file') {
        continue;
      }

      const file = typeof item.getAsFile === 'function' ? item.getAsFile() : null;
      const decision = evaluateClipboardCandidate(itemType, file);
      if (decision.kind === 'file') {
        return { file: decision.file, error: null };
      }
      if (decision.kind === 'error') {
        return { file: null, error: decision.error };
      }
      if (decision.kind === 'deferred_error') {
        deferredError = decision.error;
      }
    }

    return { file: null, error: deferredError };
  }

  const files = clipboardData.files;
  if (files && files.length > 0) {
    for (let i = 0; i < files.length; i += 1) {
      const file = files[i];
      if (!file) continue;

      const decision = evaluateClipboardCandidate(file.type, file);
      if (decision.kind === 'file') {
        return { file: decision.file, error: null };
      }
      if (decision.kind === 'error') {
        return { file: null, error: decision.error };
      }
      if (decision.kind === 'deferred_error') {
        deferredError = decision.error;
      }
    }
  }

  return { file: null, error: deferredError };
}

async function readFileHeaderBytes(file: File): Promise<Uint8Array | null> {
  if (typeof file.slice === 'function') {
    const slice = file.slice(0, 64);
    if (typeof slice.arrayBuffer === 'function') {
      return new Uint8Array(await slice.arrayBuffer());
    }
  }
  if (typeof file.arrayBuffer === 'function') {
    return new Uint8Array(await file.arrayBuffer()).subarray(0, 64);
  }
  return null;
}

function decodeDataUrlHeaderBytes(
  dataUrl: string,
  maxBytes = 64
): Uint8Array | null {
  const commaIndex = dataUrl.indexOf(',');
  if (commaIndex === -1) return null;

  const base64 = dataUrl.slice(commaIndex + 1).trim();
  if (!base64) return null;

  const charCount = Math.min(base64.length, Math.ceil(maxBytes / 3) * 4);
  const usableLen = charCount - (charCount % 4);
  if (usableLen === 0) return null;

  try {
    const binary = atob(base64.slice(0, usableLen));
    const bytes = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i += 1) {
      bytes[i] = binary.charCodeAt(i);
    }
    return bytes;
  } catch {
    return null;
  }
}

function normalizeDataUrlMime(
  dataUrl: string,
  detectedMime: AllowedRasterMime
): string {
  const commaIndex = dataUrl.indexOf(',');
  if (commaIndex === -1) {
    return dataUrl;
  }
  return `data:${detectedMime};base64,${dataUrl.slice(commaIndex + 1)}`;
}

function readFileAsDataUrl(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => {
      if (typeof reader.result === 'string') {
        resolve(reader.result);
      } else {
        reject(new Error('Failed to read image file.'));
      }
    };
    reader.onerror = () => reject(new Error('Failed to read image file.'));
    reader.onabort = () => reject(new Error('Image file read was aborted.'));
    reader.readAsDataURL(file);
  });
}

export async function readAndValidateRasterFile(
  file: File
): Promise<{ dataUri: string; mimeType: AllowedRasterMime }> {
  if (file.size > MAX_AVATAR_UPLOAD_BYTES) {
    throw new Error(FILE_TOO_LARGE_MESSAGE);
  }

  const normalizedType = normalizeMime(file.type);
  if (
    normalizedType === 'image/svg+xml' ||
    BLOCKED_RASTER_EXTENSION_RE.test(file.name)
  ) {
    throw new Error(UNSUPPORTED_RASTER_MESSAGE);
  }

  const headerBytes = await readFileHeaderBytes(file);
  if (headerBytes) {
    const detected = detectAllowedRasterMagicBytes(headerBytes);
    if (!detected) {
      throw new Error(UNSUPPORTED_RASTER_MESSAGE);
    }
    const rawDataUri = await readFileAsDataUrl(file);
    return {
      dataUri: normalizeDataUrlMime(rawDataUri, detected),
      mimeType: detected,
    };
  }

  const rawDataUri = await readFileAsDataUrl(file);
  const decodedHeader = decodeDataUrlHeaderBytes(rawDataUri);
  const detected = decodedHeader
    ? detectAllowedRasterMagicBytes(decodedHeader)
    : null;
  if (!detected) {
    throw new Error(UNSUPPORTED_RASTER_MESSAGE);
  }

  return {
    dataUri: normalizeDataUrlMime(rawDataUri, detected),
    mimeType: detected,
  };
}
