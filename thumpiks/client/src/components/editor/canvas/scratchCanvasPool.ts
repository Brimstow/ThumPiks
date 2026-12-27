/**
 * Fixed 3-slot reusable sRGB offscreen scratch canvas pool.
 * Prevents Safari/iOS WebKit canvas memory exhaustion (~384 MB hard cap, WebKit #195325)
 * by reusing backing stores and shrinking canvases to 1x1 on disposal.
 */

const MAX_POOL_SIZE = 3;

interface PoolEntry {
  canvas: HTMLCanvasElement;
  inUse: boolean;
}

const pool: PoolEntry[] = [];

export function getSrgbContext(
  canvas: HTMLCanvasElement
): CanvasRenderingContext2D | null {
  try {
    return canvas.getContext('2d', { colorSpace: 'srgb' });
  } catch {
    return canvas.getContext('2d');
  }
}

export function acquireScratchCanvas(
  width: number,
  height: number
): HTMLCanvasElement {
  const safeW = Math.max(1, Math.min(4096, Math.ceil(width)));
  const safeH = Math.max(1, Math.min(4096, Math.ceil(height)));

  let entry = pool.find((e) => !e.inUse);
  if (!entry) {
    if (pool.length < MAX_POOL_SIZE) {
      entry = { canvas: document.createElement('canvas'), inUse: false };
      pool.push(entry);
    } else {
      // Fallback: recycle least recently appended entry
      const temp = document.createElement('canvas');
      temp.width = safeW;
      temp.height = safeH;
      return temp;
    }
  }

  entry.inUse = true;
  if (entry.canvas.width !== safeW) entry.canvas.width = safeW;
  if (entry.canvas.height !== safeH) entry.canvas.height = safeH;
  const ctx = getSrgbContext(entry.canvas);
  ctx?.setTransform(1, 0, 0, 1, 0, 0);
  ctx?.clearRect(0, 0, safeW, safeH);
  return entry.canvas;
}

export function releaseScratchCanvas(canvas: HTMLCanvasElement): void {
  const entry = pool.find((e) => e.canvas === canvas);
  if (entry) {
    entry.inUse = false;
    return;
  }
  // Ephemeral overflow canvas: force WebKit buffer reclamation
  canvas.width = 1;
  canvas.height = 1;
}

export function disposeScratchPool(): void {
  while (pool.length > 0) {
    const entry = pool.pop();
    if (entry) {
      entry.canvas.width = 1;
      entry.canvas.height = 1;
      entry.inUse = false;
    }
  }
}

/** Safe feature-detect for CanvasRenderingContext2D.filter (disabled in Safari stable). */
let cachedFilterSupport: boolean | null = null;

export function supportsCanvasFilter(ctx: CanvasRenderingContext2D): boolean {
  if (cachedFilterSupport !== null) return cachedFilterSupport;
  try {
    const prev = ctx.filter;
    ctx.filter = 'blur(1px)';
    cachedFilterSupport = ctx.filter === 'blur(1px)';
    ctx.filter = prev ?? 'none';
  } catch {
    cachedFilterSupport = false;
  }
  return cachedFilterSupport;
}
