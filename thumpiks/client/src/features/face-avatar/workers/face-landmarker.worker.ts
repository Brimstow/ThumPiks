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

interface FaceBoxStats {
  minX: number;
  minY: number;
  maxX: number;
  maxY: number;
  width: number;
  height: number;
  area: number;
  cx: number;
  cy: number;
}

function computeFaceBox(face: readonly WorkerLandmarkPoint[]): FaceBoxStats {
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
  if (!Number.isFinite(minX)) {
    return {
      minX: 0,
      minY: 0,
      maxX: 0,
      maxY: 0,
      width: 0,
      height: 0,
      area: 0,
      cx: 0,
      cy: 0,
    };
  }
  const width = Math.max(0, maxX - minX);
  const height = Math.max(0, maxY - minY);
  return {
    minX,
    minY,
    maxX,
    maxY,
    width,
    height,
    area: width * height,
    cx: (minX + maxX) * 0.5,
    cy: (minY + maxY) * 0.5,
  };
}

function computeIoU(a: FaceBoxStats, b: FaceBoxStats): number {
  const ix1 = Math.max(a.minX, b.minX);
  const iy1 = Math.max(a.minY, b.minY);
  const ix2 = Math.min(a.maxX, b.maxX);
  const iy2 = Math.min(a.maxY, b.maxY);
  const iw = Math.max(0, ix2 - ix1);
  const ih = Math.max(0, iy2 - iy1);
  const inter = iw * ih;
  const union = a.area + b.area - inter;
  return union > 0 ? inter / union : 0;
}

function dedupeFaces(
  candidates: WorkerLandmarkPoint[][]
): WorkerLandmarkPoint[][] {
  const sorted = candidates
    .map(face => ({ face, box: computeFaceBox(face) }))
    .filter(item => item.box.area > 0)
    .sort((a, b) => b.box.area - a.box.area);

  const accepted: Array<{ face: WorkerLandmarkPoint[]; box: FaceBoxStats }> = [];
  for (const item of sorted) {
    const isDup = accepted.some(existing => {
      if (computeIoU(item.box, existing.box) >= 0.35) {
        return true;
      }
      const minW = Math.min(item.box.width, existing.box.width);
      const centerDist = Math.hypot(
        item.box.cx - existing.box.cx,
        item.box.cy - existing.box.cy
      );
      return centerDist < Math.max(0.015, minW * 0.45);
    });
    if (!isDup) {
      accepted.push(item);
    }
  }
  return accepted.map(a => a.face);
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

    // Tiled 1:1 rescue pass for small faces on wide 16:9 thumbnails whenever slots remain.
    // Never pass imageProcessingOptions.regionOfInterest — @mediapipe/tasks-vision@1.5.0 throws on it.
    if (
      isThumbnail &&
      faces.length < numFaces &&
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
        // dedupeFaces sorts largest-area-first BEFORE slicing to numFaces
        faces = dedupeFaces([...faces, ...rescued]).slice(0, numFaces);
      }
    } else {
      faces = dedupeFaces(faces).slice(0, numFaces);
    }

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
