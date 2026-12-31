jest.unmock('sharp');

import { deflateSync } from 'zlib';
import sharp from 'sharp';
import {
  createFifoSemaphore,
  detectAllowedRasterFormat,
  resolveMaxDimension,
  sanitizeRasterImageBuffer,
  sharedSharpSemaphore,
} from '../sharp-semaphore.util';

interface Deferred<T = void> {
  promise: Promise<T>;
  resolve: (value: T | PromiseLike<T>) => void;
  reject: (reason?: unknown) => void;
}

function createDeferred<T = void>(): Deferred<T> {
  let resolve!: (value: T | PromiseLike<T>) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

async function flushMicrotasks(): Promise<void> {
  await Promise.resolve();
  await Promise.resolve();
  await Promise.resolve();
}

/**
 * Compute standard IEEE 802.3 CRC-32 for PNG chunk integrity without allocating image pixels.
 */
function crc32(bytes: Buffer): number {
  let crc = 0xffffffff;
  for (const byte of bytes) {
    crc ^= byte;
    for (let bit = 0; bit < 8; bit += 1) {
      crc = (crc & 1) !== 0 ? (crc >>> 1) ^ 0xedb88320 : crc >>> 1;
    }
  }
  return (crc ^ 0xffffffff) >>> 0;
}

function buildPngChunk(type: string, data: Buffer): Buffer {
  const typeBytes = Buffer.from(type, 'ascii');
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length, 0);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(Buffer.concat([typeBytes, data])), 0);
  return Buffer.concat([len, typeBytes, data, crc]);
}

/**
 * Build a minimal valid PNG header+IDAT+IEND declaring arbitrary dimensions (zero RAM bomb).
 */
function buildPngHeaderBomb(width: number, height: number): Buffer {
  const signature = Buffer.from('89504e470d0a1a0a', 'hex');
  const ihdrData = Buffer.alloc(13);
  ihdrData.writeUInt32BE(width, 0);
  ihdrData.writeUInt32BE(height, 4);
  ihdrData[8] = 8; // bit depth
  ihdrData[9] = 2; // RGB
  ihdrData[10] = 0; // deflate compression
  ihdrData[11] = 0; // default filter
  ihdrData[12] = 0; // no interlace

  const ihdr = buildPngChunk('IHDR', ihdrData);
  const idat = buildPngChunk('IDAT', deflateSync(Buffer.alloc(4)));
  const iend = buildPngChunk('IEND', Buffer.alloc(0));
  return Buffer.concat([signature, ihdr, idat, iend]);
}

describe('sharp-semaphore.util', () => {
  describe('createFifoSemaphore', () => {
    it('bounds concurrency deterministically and hands off slots in strict FIFO order without latecomer preemption', async () => {
      const semaphore = createFifoSemaphore(2);
      const gates = [
        createDeferred<void>(),
        createDeferred<void>(),
        createDeferred<void>(),
        createDeferred<void>(),
        createDeferred<void>(),
      ];
      let active = 0;
      let peak = 0;
      const started: number[] = [];

      const enqueue = (id: number, gate: Deferred<void>): Promise<number> =>
        semaphore.run(async () => {
          active += 1;
          peak = Math.max(peak, active);
          started.push(id);
          try {
            await gate.promise;
            return id;
          } finally {
            active -= 1;
          }
        });

      const p1 = enqueue(1, gates[0]!);
      const p2 = enqueue(2, gates[1]!);
      const p3 = enqueue(3, gates[2]!);
      const p4 = enqueue(4, gates[3]!);

      await flushMicrotasks();
      expect(started).toEqual([1, 2]);
      expect(active).toBe(2);
      expect(peak).toBe(2);

      // Finish task 2 first and immediately submit latecomer task 5 in the same turn;
      // FIFO waiter task 3 must receive the slot before task 4 and before latecomer task 5.
      gates[1]!.resolve();
      const p5 = enqueue(5, gates[4]!);

      await flushMicrotasks();
      expect(started).toEqual([1, 2, 3]);
      expect(active).toBe(2);
      expect(peak).toBe(2);

      gates[0]!.resolve();
      await flushMicrotasks();
      expect(started).toEqual([1, 2, 3, 4]);
      expect(active).toBe(2);

      gates[2]!.resolve();
      await flushMicrotasks();
      expect(started).toEqual([1, 2, 3, 4, 5]);
      expect(active).toBe(2);

      gates[3]!.resolve();
      gates[4]!.resolve();
      const results = await Promise.all([p1, p2, p3, p4, p5]);

      expect(results).toEqual([1, 2, 3, 4, 5]);
      expect(active).toBe(0);
      expect(peak).toBe(2);
    });

    it('releases its slot deterministically when a task rejects or throws synchronously', async () => {
      const semaphore = createFifoSemaphore(1);
      const gate1 = createDeferred<void>();
      const started: number[] = [];

      const failingAsync = semaphore.run(async () => {
        started.push(1);
        await gate1.promise;
        throw new Error('boom-async');
      });

      const failingSync = semaphore.run(() => {
        started.push(2);
        throw new Error('boom-sync');
      });

      const succeeding = semaphore.run(async () => {
        started.push(3);
        return 'ok';
      });

      await flushMicrotasks();
      expect(started).toEqual([1]);

      gate1.resolve();
      await expect(failingAsync).rejects.toThrow('boom-async');
      await expect(failingSync).rejects.toThrow('boom-sync');
      await expect(succeeding).resolves.toBe('ok');
      expect(started).toEqual([1, 2, 3]);
    });

    it.each([0, -1, Number.NaN, Number.POSITIVE_INFINITY])(
      'clamps invalid maxConcurrency (%s) to 1',
      async invalidLimit => {
        const semaphore = createFifoSemaphore(invalidLimit);
        const gate1 = createDeferred<void>();
        const gate2 = createDeferred<void>();
        let active = 0;
        let peak = 0;
        const started: number[] = [];

        const p1 = semaphore.run(async () => {
          active += 1;
          peak = Math.max(peak, active);
          started.push(1);
          await gate1.promise;
          active -= 1;
        });

        const p2 = semaphore.run(async () => {
          active += 1;
          peak = Math.max(peak, active);
          started.push(2);
          await gate2.promise;
          active -= 1;
        });

        await flushMicrotasks();
        expect(started).toEqual([1]);
        expect(peak).toBe(1);

        gate1.resolve();
        await flushMicrotasks();
        expect(started).toEqual([1, 2]);
        expect(peak).toBe(1);

        gate2.resolve();
        await Promise.all([p1, p2]);
        expect(active).toBe(0);
        expect(peak).toBe(1);
      }
    );

    it('exports sharedSharpSemaphore bounded to concurrency 2', async () => {
      const g1 = createDeferred<void>();
      const g2 = createDeferred<void>();
      const g3 = createDeferred<void>();
      let active = 0;
      let peak = 0;
      const started: number[] = [];

      const run = (id: number, gate: Deferred<void>): Promise<void> =>
        sharedSharpSemaphore.run(async () => {
          active += 1;
          peak = Math.max(peak, active);
          started.push(id);
          await gate.promise;
          active -= 1;
        });

      const p1 = run(1, g1);
      const p2 = run(2, g2);
      const p3 = run(3, g3);

      await flushMicrotasks();
      expect(started).toEqual([1, 2]);
      expect(peak).toBe(2);

      g1.resolve();
      await flushMicrotasks();
      expect(started).toEqual([1, 2, 3]);
      expect(peak).toBe(2);

      g2.resolve();
      g3.resolve();
      await Promise.all([p1, p2, p3]);
      expect(active).toBe(0);
    });
  });

  describe('detectAllowedRasterFormat', () => {
    it('accepts valid JPEG, PNG, and WebP magic bytes', () => {
      const jpegHeader = Buffer.from([
        0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00, 0x01,
      ]);
      const pngHeader = Buffer.from([
        0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d,
      ]);
      const webpHeader = Buffer.concat([
        Buffer.from('RIFF', 'ascii'),
        Buffer.from([0x24, 0x00, 0x00, 0x00]),
        Buffer.from('WEBP', 'ascii'),
      ]);

      expect(detectAllowedRasterFormat(jpegHeader)).toBe('jpeg');
      expect(detectAllowedRasterFormat(pngHeader)).toBe('png');
      expect(detectAllowedRasterFormat(webpHeader)).toBe('webp');
    });

    it('rejects HEIC, AVIF, SVG, GIF, non-WebP RIFF, and short buffers', () => {
      const heicHeader = Buffer.concat([
        Buffer.from([0x00, 0x00, 0x00, 0x18]),
        Buffer.from('ftypheic', 'ascii'),
        Buffer.from([0x00, 0x00, 0x00, 0x00]),
      ]);
      const avifHeader = Buffer.concat([
        Buffer.from([0x00, 0x00, 0x00, 0x1c]),
        Buffer.from('ftypavif', 'ascii'),
        Buffer.from([0x00, 0x00, 0x00, 0x00]),
      ]);
      const svgPayload = Buffer.from(
        '<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>',
        'utf8'
      );
      const gifHeader = Buffer.from('GIF89a\x01\x00\x01\x00\x00\x00', 'binary');
      const riffWaveHeader = Buffer.concat([
        Buffer.from('RIFF', 'ascii'),
        Buffer.from([0x24, 0x00, 0x00, 0x00]),
        Buffer.from('WAVE', 'ascii'),
      ]);
      const shortJpeg = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00]);
      const emptyBuffer = Buffer.alloc(0);

      expect(detectAllowedRasterFormat(heicHeader)).toBeNull();
      expect(detectAllowedRasterFormat(avifHeader)).toBeNull();
      expect(detectAllowedRasterFormat(svgPayload)).toBeNull();
      expect(detectAllowedRasterFormat(gifHeader)).toBeNull();
      expect(detectAllowedRasterFormat(riffWaveHeader)).toBeNull();
      expect(detectAllowedRasterFormat(shortJpeg)).toBeNull();
      expect(detectAllowedRasterFormat(emptyBuffer)).toBeNull();
    });
  });

  describe('resolveMaxDimension', () => {
    it('falls back to 2048 for invalid values, floors fractions, and clamps to [1, 16383]', () => {
      expect(resolveMaxDimension(undefined)).toBe(2048);
      expect(resolveMaxDimension(0)).toBe(2048);
      expect(resolveMaxDimension(-50)).toBe(2048);
      expect(resolveMaxDimension(Number.NaN)).toBe(2048);
      expect(resolveMaxDimension(Number.POSITIVE_INFINITY)).toBe(2048);
      expect(resolveMaxDimension(Number.NEGATIVE_INFINITY)).toBe(2048);
      expect(resolveMaxDimension(100.9)).toBe(100);
      expect(resolveMaxDimension(1)).toBe(1);
      expect(resolveMaxDimension(16_383)).toBe(16_383);
      expect(resolveMaxDimension(50_000)).toBe(16_383);
    });
  });

  describe('sanitizeRasterImageBuffer', () => {
    it('strips EXIF metadata and clamps dimensions preserving aspect ratio', async () => {
      const inputWithExif = await sharp({
        create: {
          width: 200,
          height: 100,
          channels: 3,
          background: { r: 180, g: 90, b: 40 },
        },
      })
        .jpeg({ quality: 90 })
        .withExif({
          IFD0: {
            Make: 'SecretCamera',
            ImageDescription: 'GPS 37.7749 N, 122.4194 W',
          },
        })
        .toBuffer();

      const preMeta = await sharp(inputWithExif).metadata();
      expect(preMeta.exif).toBeDefined();

      const sanitized = await sanitizeRasterImageBuffer(inputWithExif, {
        maxDimension: 100,
      });

      expect(sanitized.format).toBe('jpeg');
      expect(sanitized.mimeType).toBe('image/jpeg');
      expect(sanitized.width).toBe(100);
      expect(sanitized.height).toBe(50);

      const postMeta = await sharp(sanitized.buffer).metadata();
      expect(postMeta.width).toBe(100);
      expect(postMeta.height).toBe(50);
      expect(postMeta.exif).toBeUndefined();
    });

    it('auto-orients EXIF Orientation 6 (90deg CW) and strips EXIF metadata', async () => {
      const rotatedInput = await sharp({
        create: {
          width: 200,
          height: 100,
          channels: 3,
          background: { r: 30, g: 140, b: 220 },
        },
      })
        .jpeg({ quality: 90 })
        .withMetadata({ orientation: 6 })
        .toBuffer();

      const preMeta = await sharp(rotatedInput).metadata();
      expect(preMeta.width).toBe(200);
      expect(preMeta.height).toBe(100);
      expect(preMeta.orientation).toBe(6);

      const sanitized = await sanitizeRasterImageBuffer(rotatedInput, {
        maxDimension: 100,
      });

      expect(sanitized.width).toBe(50);
      expect(sanitized.height).toBe(100);

      const postMeta = await sharp(sanitized.buffer).metadata();
      expect(postMeta.width).toBe(50);
      expect(postMeta.height).toBe(100);
      expect(postMeta.exif).toBeUndefined();
      expect(postMeta.orientation).toBeUndefined();
    });

    it('handles invalid, fractional, and huge maxDimension values safely', async () => {
      const widePng = await sharp({
        create: {
          width: 2400,
          height: 100,
          channels: 3,
          background: { r: 40, g: 80, b: 120 },
        },
      })
        .png()
        .toBuffer();

      for (const invalidMaxDim of [
        0,
        -100,
        Number.NaN,
        Number.POSITIVE_INFINITY,
      ]) {
        const res = await sanitizeRasterImageBuffer(widePng, {
          maxDimension: invalidMaxDim,
        });
        expect(res.width).toBe(2048);
        expect(res.height).toBeLessThanOrEqual(2048);
      }

      const fractional = await sanitizeRasterImageBuffer(widePng, {
        maxDimension: 100.9,
      });
      expect(fractional.width).toBe(100);

      const huge = await sanitizeRasterImageBuffer(widePng, {
        maxDimension: 100_000,
      });
      expect(huge.width).toBe(2400);
      expect(huge.height).toBe(100);
    });

    it('preserves PNG and WebP formats without enlarging small images', async () => {
      const smallPng = await sharp({
        create: {
          width: 64,
          height: 48,
          channels: 4,
          background: { r: 10, g: 20, b: 30, alpha: 1 },
        },
      })
        .png()
        .toBuffer();

      const sanitizedPng = await sanitizeRasterImageBuffer(smallPng);
      expect(sanitizedPng.format).toBe('png');
      expect(sanitizedPng.mimeType).toBe('image/png');
      expect(sanitizedPng.width).toBe(64);
      expect(sanitizedPng.height).toBe(48);

      const smallWebp = await sharp({
        create: {
          width: 80,
          height: 40,
          channels: 3,
          background: { r: 50, g: 100, b: 150 },
        },
      })
        .webp()
        .toBuffer();

      const customSem = createFifoSemaphore(1);
      const runSpy = jest.spyOn(customSem, 'run');

      const sanitizedWebp = await sanitizeRasterImageBuffer(smallWebp, {
        semaphore: customSem,
      });
      expect(sanitizedWebp.format).toBe('webp');
      expect(sanitizedWebp.mimeType).toBe('image/webp');
      expect(sanitizedWebp.width).toBe(80);
      expect(sanitizedWebp.height).toBe(40);
      expect(runSpy).toHaveBeenCalledTimes(1);
    });

    it('rejects a zero-RAM decompression bomb exceeding the 64MP input pixel cap', async () => {
      const pngBomb100MP = buildPngHeaderBomb(10_000, 10_000);
      expect(detectAllowedRasterFormat(pngBomb100MP)).toBe('png');

      await expect(sanitizeRasterImageBuffer(pngBomb100MP)).rejects.toThrow(
        /pixel limit/i
      );
    });

    it('rejects a corrupt JPEG payload and releases the semaphore slot cleanly', async () => {
      const singleSlot = createFifoSemaphore(1);
      const corruptJpeg = Buffer.from([
        0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0xde, 0xad, 0xbe, 0xef, 0x00, 0x00,
      ]);
      expect(detectAllowedRasterFormat(corruptJpeg)).toBe('jpeg');

      await expect(
        sanitizeRasterImageBuffer(corruptJpeg, { semaphore: singleSlot })
      ).rejects.toThrow();

      const validPng = await sharp({
        create: {
          width: 32,
          height: 32,
          channels: 3,
          background: { r: 10, g: 200, b: 50 },
        },
      })
        .png()
        .toBuffer();

      const recovered = await sanitizeRasterImageBuffer(validPng, {
        semaphore: singleSlot,
      });
      expect(recovered.width).toBe(32);
      expect(recovered.height).toBe(32);
      expect(recovered.format).toBe('png');
    });

    it('rejects unsupported formats before invoking sharp', async () => {
      const heicPayload = Buffer.concat([
        Buffer.from([0x00, 0x00, 0x00, 0x18]),
        Buffer.from('ftypheic', 'ascii'),
        Buffer.from([0x00, 0x00, 0x00, 0x00]),
      ]);
      const svgPayload = Buffer.from(
        '<svg xmlns="http://www.w3.org/2000/svg"></svg>',
        'utf8'
      );

      await expect(sanitizeRasterImageBuffer(heicPayload)).rejects.toThrow(
        'Unsupported image format. Please upload a JPG, PNG, or WebP image.'
      );
      await expect(sanitizeRasterImageBuffer(svgPayload)).rejects.toThrow(
        'Unsupported image format. Please upload a JPG, PNG, or WebP image.'
      );
    });
  });
});
