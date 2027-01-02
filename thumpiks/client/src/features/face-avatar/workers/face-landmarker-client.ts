import type { NormalizedPoint } from '../pure/uniforms';
import type { WorkerLandmarkResponse } from './face-landmarker.worker';

export interface FaceLandmarkerWorkerLike {
  postMessage: (message: unknown, transfer: Transferable[]) => void;
  terminate: () => void;
  onmessage: ((event: MessageEvent<WorkerLandmarkResponse>) => void) | null;
  onerror: ((event: ErrorEvent) => void) | null;
}

export interface FaceBoundingBox {
  x: number;
  y: number;
  width: number;
  height: number;
  area: number;
}

export interface DetectedFace {
  landmarks: NormalizedPoint[];
  bbox: FaceBoundingBox;
}

export interface ExtractFaceLandmarksOptions {
  timeoutMs?: number;
  createWorker?: () => FaceLandmarkerWorkerLike;
  mode?: 'portrait' | 'thumbnail';
  maxFaces?: number;
  minFaceDetectionConfidence?: number;
}

export function computeFaceBoundingBox(
  landmarks: readonly NormalizedPoint[]
): FaceBoundingBox {
  let minX = Infinity;
  let maxX = -Infinity;
  let minY = Infinity;
  let maxY = -Infinity;
  for (const pt of landmarks) {
    if (!Number.isFinite(pt.x) || !Number.isFinite(pt.y)) continue;
    if (pt.x < minX) minX = pt.x;
    if (pt.x > maxX) maxX = pt.x;
    if (pt.y < minY) minY = pt.y;
    if (pt.y > maxY) maxY = pt.y;
  }
  if (!Number.isFinite(minX)) {
    return { x: 0, y: 0, width: 0, height: 0, area: 0 };
  }
  const x = Math.max(0, Math.min(1, minX));
  const y = Math.max(0, Math.min(1, minY));
  const width = Math.max(0, Math.min(1, maxX) - x);
  const height = Math.max(0, Math.min(1, maxY) - y);
  return { x, y, width, height, area: width * height };
}

const DEFAULT_TIMEOUT_MS = 15_000;

function defaultCreateWorker(): FaceLandmarkerWorkerLike {
  return new Worker(new URL('./face-landmarker.worker.ts', import.meta.url), {
    type: 'module',
  });
}

function runWorker(
  bitmap: ImageBitmap,
  options: ExtractFaceLandmarksOptions
): Promise<NormalizedPoint[][]> {
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const createWorker = options.createWorker ?? defaultCreateWorker;
  const worker = createWorker();

  return new Promise<NormalizedPoint[][]>((resolve, reject) => {
    let settled = false;
    let timerId: ReturnType<typeof setTimeout> | null = null;

    const cleanup = () => {
      if (timerId !== null) {
        clearTimeout(timerId);
        timerId = null;
      }
      worker.onmessage = null;
      worker.onerror = null;
      try {
        worker.terminate();
      } catch {
        // ignore termination errors
      }
    };

    const finishResolve = (faces: NormalizedPoint[][]) => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve(faces);
    };

    const finishReject = (err: Error) => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(err);
    };

    timerId = setTimeout(() => {
      finishReject(new Error('Face landmark detection timed out'));
    }, timeoutMs);

    worker.onmessage = (event: MessageEvent<WorkerLandmarkResponse>) => {
      const payload = event.data;
      if (!payload || typeof payload !== 'object') {
        finishReject(new Error('Invalid response from face landmark worker'));
        return;
      }
      if (!payload.ok) {
        finishReject(new Error(payload.error || 'Face landmark detection failed'));
        return;
      }
      if (Array.isArray(payload.faces)) {
        finishResolve(payload.faces.filter(f => f.length > 0));
        return;
      }
      finishResolve(payload.landmarks?.length ? [payload.landmarks] : []);
    };

    worker.onerror = (event: ErrorEvent) => {
      finishReject(new Error(event.message || 'Face landmark worker crashed'));
    };

    try {
      worker.postMessage(
        {
          bitmap,
          ...(options.mode ? { mode: options.mode } : {}),
          ...(options.maxFaces !== undefined ? { maxFaces: options.maxFaces } : {}),
          ...(options.minFaceDetectionConfidence !== undefined
            ? { minFaceDetectionConfidence: options.minFaceDetectionConfidence }
            : {}),
        },
        [bitmap]
      );
    } catch (err) {
      finishReject(
        err instanceof Error
          ? err
          : new Error('Failed to post image to face landmark worker')
      );
    }
  });
}

/**
 * Runs MediaPipe FaceLandmarker in a disposable CPU WASM Web Worker.
 * Always calls worker.terminate() before returning so 100% of WASM heap
 * (~15-50 MB) is reclaimed before WebGL2 allocates FBOs on mobile/Safari.
 */
export async function extractFaceLandmarks(
  bitmap: ImageBitmap,
  options: ExtractFaceLandmarksOptions = {}
): Promise<NormalizedPoint[]> {
  const faces = await runWorker(bitmap, options);
  return faces[0] ?? [];
}

/**
 * Detects up to `maxFaces` faces (sorted largest-area-first) with bounding boxes,
 * enabling multi-face selector pills and tiled small-face rescue on 16:9 thumbnails.
 */
export async function extractMultiFaceLandmarks(
  bitmap: ImageBitmap,
  options: ExtractFaceLandmarksOptions = {}
): Promise<DetectedFace[]> {
  const faces = await runWorker(bitmap, {
    ...options,
    mode: options.mode ?? 'thumbnail',
    maxFaces: options.maxFaces ?? 4,
    minFaceDetectionConfidence: options.minFaceDetectionConfidence ?? 0.35,
  });
  return faces
    .map(landmarks => ({
      landmarks,
      bbox: computeFaceBoundingBox(landmarks),
    }))
    .sort((a, b) => b.bbox.area - a.bbox.area);
}
