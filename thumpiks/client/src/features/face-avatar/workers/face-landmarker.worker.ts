import { FaceLandmarker, FilesetResolver } from '@mediapipe/tasks-vision';

export interface WorkerLandmarkRequest {
  bitmap: ImageBitmap;
  mode?: 'portrait' | 'thumbnail';
  maxFaces?: number;
  minFaceDetectionConfidence?: number;
}

export interface WorkerLandmarkPoint {
  x: number;
  y: number;
}

export type WorkerLandmarkResponse =
  | {
      ok: true;
      landmarks: WorkerLandmarkPoint[];
      faces?: WorkerLandmarkPoint[][];
    }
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

async function ensureLandmarker(options: {
  numFaces: number;
  minFaceDetectionConfidence: number;
}): Promise<FaceLandmarker> {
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
    numFaces: options.numFaces,
    minFaceDetectionConfidence: options.minFaceDetectionConfidence,
    minFacePresenceConfidence: options.minFaceDetectionConfidence,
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

function computeArea(face: readonly WorkerLandmarkPoint[]): number {
  let minX = Infinity;
  let maxX = -Infinity;
  let minY = Infinity;
  let maxY = -Infinity;
  for (const pt of face) {
    if (pt.x < minX) minX = pt.x;
    if (pt.x > maxX) maxX = pt.x;
    if (pt.y < minY) minY = pt.y;
    if (pt.y > maxY) maxY = pt.y;
  }
  if (!Number.isFinite(minX)) return 0;
  return Math.max(0, maxX - minX) * Math.max(0, maxY - minY);
}

function dedupeFaces(
  candidates: WorkerLandmarkPoint[][]
): WorkerLandmarkPoint[][] {
  const accepted: WorkerLandmarkPoint[][] = [];
  for (const face of candidates) {
    const anchor = face[1] ?? face[0];
    if (!anchor) continue;
    const isDup = accepted.some(existing => {
      const other = existing[1] ?? existing[0];
      if (!other) return false;
      return Math.hypot(anchor.x - other.x, anchor.y - other.y) < 0.08;
    });
    if (!isDup) {
      accepted.push(face);
    }
  }
  return accepted;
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

  const isThumbnail = event.data?.mode === 'thumbnail';
  const numFaces = isThumbnail
    ? Math.min(Math.max(event.data?.maxFaces ?? 4, 1), 4)
    : 1;
  const minConf = isThumbnail
    ? Math.min(Math.max(event.data?.minFaceDetectionConfidence ?? 0.35, 0.1), 0.95)
    : 0.5;

  try {
    const landmarker = await ensureLandmarker({
      numFaces,
      minFaceDetectionConfidence: minConf,
    });
    const result = landmarker.detect(bitmap);
    let faces: WorkerLandmarkPoint[][] = (result.faceLandmarks ?? []).map(
      face => face.map(point => ({ x: point.x, y: point.y }))
    );

    // Tiled 1:1 rescue pass for small faces on wide 16:9 thumbnails.
    // Never pass imageProcessingOptions.regionOfInterest — @mediapipe/tasks-vision@1.5.0 throws on it.
    if (
      isThumbnail &&
      faces.length === 0 &&
      bitmap.width > bitmap.height * 1.2 &&
      typeof OffscreenCanvas !== 'undefined'
    ) {
      const tileSize = Math.max(1, bitmap.height);
      const tileOffsets = Array.from(
        new Set([
          0,
          Math.round((bitmap.width - tileSize) / 2),
          Math.max(0, bitmap.width - tileSize),
        ])
      );
      const tileCanvas = new OffscreenCanvas(tileSize, tileSize);
      const tileCtx = tileCanvas.getContext('2d');
      if (tileCtx) {
        const rescued: WorkerLandmarkPoint[][] = [];
        for (const tileX of tileOffsets) {
          tileCtx.clearRect(0, 0, tileSize, tileSize);
          tileCtx.drawImage(
            bitmap,
            tileX,
            0,
            tileSize,
            tileSize,
            0,
            0,
            tileSize,
            tileSize
          );
          const tileResult = landmarker.detect(tileCanvas);
          for (const tileFace of tileResult.faceLandmarks ?? []) {
            rescued.push(
              tileFace.map(pt => ({
                x: (tileX + pt.x * tileSize) / bitmap.width,
                y: pt.y,
              }))
            );
          }
        }
        faces = dedupeFaces(rescued).slice(0, numFaces);
      }
    }

    faces.sort((a, b) => computeArea(b) - computeArea(a));
    const firstFace = faces[0] ?? [];
    workerScope.postMessage({ ok: true, landmarks: firstFace, faces });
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
