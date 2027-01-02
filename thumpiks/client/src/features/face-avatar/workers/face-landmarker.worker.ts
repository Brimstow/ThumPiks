import { FaceLandmarker, FilesetResolver } from '@mediapipe/tasks-vision';

export interface WorkerLandmarkRequest {
  bitmap: ImageBitmap;
}

export interface WorkerLandmarkPoint {
  x: number;
  y: number;
}

export type WorkerLandmarkResponse =
  | { ok: true; landmarks: WorkerLandmarkPoint[] }
  | { ok: false; error: string };

interface MediaPipeWorkerGlobal {
  import?: (url: string) => Promise<void>;
  ModuleFactory?: unknown;
  location: Location;
  postMessage: (message: WorkerLandmarkResponse) => void;
  onmessage: ((event: MessageEvent<WorkerLandmarkRequest>) => void) | null;
}

const workerScope = self as unknown as MediaPipeWorkerGlobal;

// @mediapipe/tasks-vision@1.5.0 loads vision_wasm_module_internal.js via self.import()
// when importScripts() is unavailable in ES module workers, then reads self.ModuleFactory.
if (typeof workerScope.import !== 'function') {
  workerScope.import = async (url: string) => {
    const mod = (await import(/* @vite-ignore */ url)) as {
      default?: unknown;
    };
    if (mod.default && !workerScope.ModuleFactory) {
      workerScope.ModuleFactory = mod.default;
    }
  };
}

let landmarkerInstance: FaceLandmarker | null = null;
let isClosed = false;

async function ensureLandmarker(): Promise<FaceLandmarker> {
  if (landmarkerInstance) {
    return landmarkerInstance;
  }
  const origin = workerScope.location.origin;
  const wasmBaseUrl = new URL('/mediapipe/wasm', origin).href;
  const modelUrl = new URL(
    '/mediapipe/models/face_landmarker.task',
    origin
  ).href;

  const fileset = await FilesetResolver.forVisionTasks(wasmBaseUrl, true);
  landmarkerInstance = await FaceLandmarker.createFromOptions(fileset, {
    baseOptions: {
      modelAssetPath: modelUrl,
      delegate: 'CPU',
    },
    runningMode: 'IMAGE',
    numFaces: 1,
    outputFaceBlendshapes: false,
    outputFacialTransformationMatrixes: false,
  });
  return landmarkerInstance;
}

function safeCloseLandmarker(): void {
  if (isClosed || !landmarkerInstance) return;
  isClosed = true;
  const target = landmarkerInstance;
  landmarkerInstance = null;
  try {
    target.close();
  } catch {
    // Guard against Safari 17.6 WebAssembly.RuntimeError inside _closeGraph()
  }
}

workerScope.onmessage = async (event: MessageEvent<WorkerLandmarkRequest>) => {
  const bitmap = event.data?.bitmap;
  if (!bitmap) {
    workerScope.postMessage({
      ok: false,
      error: 'Missing ImageBitmap for face landmark extraction',
    });
    return;
  }

  try {
    const landmarker = await ensureLandmarker();
    const result = landmarker.detect(bitmap);
    const firstFace = result.faceLandmarks?.[0] ?? [];
    const landmarks: WorkerLandmarkPoint[] = firstFace.map(point => ({
      x: point.x,
      y: point.y,
    }));
    workerScope.postMessage({ ok: true, landmarks });
  } catch (err) {
    const message =
      err instanceof Error ? err.message : 'Face landmark detection failed';
    workerScope.postMessage({ ok: false, error: message });
  } finally {
    try {
      bitmap.close();
    } catch {
      // ignore already-closed bitmap
    }
    safeCloseLandmarker();
  }
};
