import sharp from 'sharp';

/**
 * Bound libvips cache and per-operation thread count at module load to protect
 * Node's libuv threadpool (UV_THREADPOOL_SIZE=4 default) and container RSS.
 * Guarded so test suites that mock `sharp` without static methods remain safe.
 */
if (sharp && typeof sharp.cache === 'function') {
  sharp.cache(false);
}
if (sharp && typeof sharp.concurrency === 'function') {
  sharp.concurrency(1);
}

const DEFAULT_MAX_DIMENSION = 2048;
const MAX_ALLOWED_DIMENSION = 16_383;
const MAX_INPUT_PIXELS = 64_000_000;
const MIN_MAGIC_HEADER_BYTES = 12;
const SHARED_SHARP_CONCURRENCY = 2;
const PNG_COMPRESSION_LEVEL = 9;
const LOSSY_OUTPUT_QUALITY = 92;

const JPEG_MAGIC = Buffer.from('ffd8ff', 'hex');
const PNG_MAGIC = Buffer.from('89504e470d0a1a0a', 'hex');
const WEBP_RIFF_MAGIC = Buffer.from('RIFF', 'ascii');
const WEBP_FOURCC_MAGIC = Buffer.from('WEBP', 'ascii');
const WEBP_FOURCC_OFFSET = 8;

export type AllowedRasterFormat = 'jpeg' | 'png' | 'webp';

export type AllowedRasterMimeType = 'image/jpeg' | 'image/png' | 'image/webp';

export interface FifoSemaphore {
  run<T>(fn: () => Promise<T>): Promise<T>;
}

export interface SanitizedRasterImage {
  buffer: Buffer;
  format: AllowedRasterFormat;
  mimeType: AllowedRasterMimeType;
  width: number;
  height: number;
}

export interface SanitizeRasterImageOptions {
  maxDimension?: number | undefined;
  semaphore?: FifoSemaphore | undefined;
}

const FORMAT_TO_MIME: Record<AllowedRasterFormat, AllowedRasterMimeType> = {
  jpeg: 'image/jpeg',
  png: 'image/png',
  webp: 'image/webp',
};

/**
 * Create a strict FIFO in-process concurrency semaphore.
 * Always releases its slot in `finally`, even when the task rejects or throws.
 */
export function createFifoSemaphore(maxConcurrency: number): FifoSemaphore {
  const limit = Number.isFinite(maxConcurrency)
    ? Math.max(1, Math.floor(maxConcurrency))
    : 1;
  let active = 0;
  const waitQueue: Array<() => void> = [];

  const acquire = (): Promise<void> => {
    if (active < limit) {
      active += 1;
      return Promise.resolve();
    }
    return new Promise<void>(resolve => {
      waitQueue.push(resolve);
    });
  };

  const release = (): void => {
    const next = waitQueue.shift();
    if (next) {
      // Hand the slot directly to the next FIFO waiter so latecomers cannot jump the queue.
      next();
    } else {
      active = Math.max(0, active - 1);
    }
  };

  return {
    async run<T>(fn: () => Promise<T>): Promise<T> {
      await acquire();
      try {
        return await fn();
      } finally {
        release();
      }
    },
  };
}

export const sharedSharpSemaphore: FifoSemaphore = createFifoSemaphore(
  SHARED_SHARP_CONCURRENCY
);

function matchesMagicAt(buffer: Buffer, magic: Buffer, offset = 0): boolean {
  return buffer.subarray(offset, offset + magic.length).equals(magic);
}

/**
 * Inspect binary magic bytes and accept ONLY JPEG, PNG, or WebP rasters.
 * Rejects HEIC/HEIF/AVIF (`ftyp`), SVG/XML, GIF, short buffers (< 12 bytes),
 * and any unrecognized container to keep risky decoders (e.g., libheif) unreachable.
 */
export function detectAllowedRasterFormat(
  buffer: Buffer
): AllowedRasterFormat | null {
  if (!Buffer.isBuffer(buffer) || buffer.length < MIN_MAGIC_HEADER_BYTES) {
    return null;
  }

  if (matchesMagicAt(buffer, JPEG_MAGIC)) {
    return 'jpeg';
  }

  if (matchesMagicAt(buffer, PNG_MAGIC)) {
    return 'png';
  }

  if (
    matchesMagicAt(buffer, WEBP_RIFF_MAGIC) &&
    matchesMagicAt(buffer, WEBP_FOURCC_MAGIC, WEBP_FOURCC_OFFSET)
  ) {
    return 'webp';
  }

  return null;
}

/**
 * Resolve and clamp output max dimension to Sharp/WebP safe bounds `[1, 16_383]`,
 * falling back to `2048` when omitted or invalid (`<= 0`, `NaN`, non-finite).
 */
export function resolveMaxDimension(maxDimension?: number): number {
  const candidate = maxDimension ?? DEFAULT_MAX_DIMENSION;
  if (!Number.isFinite(candidate) || candidate < 1) {
    return DEFAULT_MAX_DIMENSION;
  }
  return Math.min(MAX_ALLOWED_DIMENSION, Math.floor(candidate));
}

function encodeSanitizedPipeline(
  pipeline: sharp.Sharp,
  format: AllowedRasterFormat
): sharp.Sharp {
  switch (format) {
    case 'png':
      return pipeline.png({ compressionLevel: PNG_COMPRESSION_LEVEL });
    case 'webp':
      return pipeline.webp({ quality: LOSSY_OUTPUT_QUALITY });
    case 'jpeg':
      return pipeline.jpeg({ quality: LOSSY_OUTPUT_QUALITY, mozjpeg: true });
  }
}

/**
 * Validate raster magic bytes, run bounded `sharp` decode with 64MP pixel cap,
 * auto-orient and strip all EXIF/GPS/IPTC/XMP metadata, clamp dimensions, and
 * re-encode into a clean JPEG/PNG/WebP buffer.
 */
export async function sanitizeRasterImageBuffer(
  input: Buffer,
  options?: SanitizeRasterImageOptions
): Promise<SanitizedRasterImage> {
  const format = detectAllowedRasterFormat(input);
  if (!format) {
    throw new Error(
      'Unsupported image format. Please upload a JPG, PNG, or WebP image.'
    );
  }

  const maxDim = resolveMaxDimension(options?.maxDimension);
  const semaphore = options?.semaphore ?? sharedSharpSemaphore;

  return semaphore.run(async () => {
    const resized = sharp(input, {
      limitInputPixels: MAX_INPUT_PIXELS,
      failOn: 'error',
    })
      .rotate()
      .resize({
        width: maxDim,
        height: maxDim,
        fit: 'inside',
        withoutEnlargement: true,
      });

    const { data, info } = await encodeSanitizedPipeline(
      resized,
      format
    ).toBuffer({ resolveWithObject: true });

    return {
      buffer: data,
      format,
      mimeType: FORMAT_TO_MIME[format],
      width: info.width,
      height: info.height,
    };
  });
}
