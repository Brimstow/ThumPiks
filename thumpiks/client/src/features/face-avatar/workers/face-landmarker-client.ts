import type { NormalizedPoint } from '../pure/uniforms';
import type { WorkerLandmarkResponse } from './face-landmarker.worker';

export interface FaceLandmarkerWorkerLike {
  postMessage: (message: unknown, transfer: Transferable[]) => void;
  terminate: () => void;
  onmessage: ((event: MessageEvent<WorkerLandmarkResponse>) => void) | null;
  onerror: ((event: ErrorEvent) => void) | null;
}

export interface ExtractFaceLandmarksOptions {
  timeoutMs?: number;
  createWorker?: () => FaceLandmarkerWorkerLike;
}

const DEFAULT_TIMEOUT_MS = 15_000;

function defaultCreateWorker(): FaceLandmarkerWorkerLike {
  return new Worker(new URL('./face-landmarker.worker.ts', import.meta.url), {
    type: 'module',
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
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const createWorker = options.createWorker ?? defaultCreateWorker;
  const worker = createWorker();

  return new Promise<NormalizedPoint[]>((resolve, reject) => {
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

    const finishResolve = (landmarks: NormalizedPoint[]) => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve(landmarks);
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
      finishResolve(payload.landmarks ?? []);
    };

    worker.onerror = (event: ErrorEvent) => {
      finishReject(new Error(event.message || 'Face landmark worker crashed'));
    };

    try {
      worker.postMessage({ bitmap }, [bitmap]);
    } catch (err) {
      finishReject(
        err instanceof Error
          ? err
          : new Error('Failed to post image to face landmark worker')
      );
    }
  });
}
