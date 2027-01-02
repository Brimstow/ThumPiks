import {
  extractFaceLandmarks,
  extractMultiFaceLandmarks,
  type FaceLandmarkerWorkerLike,
} from '../face-landmarker-client';
import type { WorkerLandmarkResponse } from '../face-landmarker.worker';

function makeFakeBitmap(): ImageBitmap {
  return {
    width: 512,
    height: 512,
    close: jest.fn(),
  } as unknown as ImageBitmap;
}

class MockWorker implements FaceLandmarkerWorkerLike {
  onmessage: ((event: MessageEvent<WorkerLandmarkResponse>) => void) | null =
    null;
  onerror: ((event: ErrorEvent) => void) | null = null;
  postMessage = jest.fn();
  terminate = jest.fn();
}

describe('extractFaceLandmarks', () => {
  afterEach(() => {
    jest.useRealTimers();
  });

  it('returns landmarks and terminates the worker on success', async () => {
    const mockWorker = new MockWorker();
    const bitmap = makeFakeBitmap();
    mockWorker.postMessage.mockImplementation(() => {
      queueMicrotask(() => {
        mockWorker.onmessage?.({
          data: { ok: true, landmarks: [{ x: 0.5, y: 0.4 }] },
        } as MessageEvent<WorkerLandmarkResponse>);
      });
    });

    const result = await extractFaceLandmarks(bitmap, {
      createWorker: () => mockWorker,
    });
    expect(result).toEqual([{ x: 0.5, y: 0.4 }]);
    expect(mockWorker.postMessage).toHaveBeenCalledWith({ bitmap }, [bitmap]);
    expect(mockWorker.terminate).toHaveBeenCalledTimes(1);
  });

  it('returns empty array when zero faces are detected and terminates worker', async () => {
    const mockWorker = new MockWorker();
    mockWorker.postMessage.mockImplementation(() => {
      queueMicrotask(() => {
        mockWorker.onmessage?.({
          data: { ok: true, landmarks: [] },
        } as MessageEvent<WorkerLandmarkResponse>);
      });
    });

    const result = await extractFaceLandmarks(makeFakeBitmap(), {
      createWorker: () => mockWorker,
    });
    expect(result).toEqual([]);
    expect(mockWorker.terminate).toHaveBeenCalledTimes(1);
  });

  it('rejects and terminates worker when worker reports error', async () => {
    const mockWorker = new MockWorker();
    mockWorker.postMessage.mockImplementation(() => {
      queueMicrotask(() => {
        mockWorker.onmessage?.({
          data: { ok: false, error: 'WASM init failed' },
        } as MessageEvent<WorkerLandmarkResponse>);
      });
    });

    await expect(
      extractFaceLandmarks(makeFakeBitmap(), {
        createWorker: () => mockWorker,
      })
    ).rejects.toThrow('WASM init failed');
    expect(mockWorker.terminate).toHaveBeenCalledTimes(1);
  });

  it('rejects and terminates worker on worker crash', async () => {
    const mockWorker = new MockWorker();
    mockWorker.postMessage.mockImplementation(() => {
      queueMicrotask(() => {
        mockWorker.onerror?.({ message: 'Script error' } as ErrorEvent);
      });
    });

    await expect(
      extractFaceLandmarks(makeFakeBitmap(), {
        createWorker: () => mockWorker,
      })
    ).rejects.toThrow('Script error');
    expect(mockWorker.terminate).toHaveBeenCalledTimes(1);
  });

  it('rejects and terminates worker on timeout', async () => {
    jest.useFakeTimers();
    const mockWorker = new MockWorker();

    const promise = extractFaceLandmarks(makeFakeBitmap(), {
      timeoutMs: 250,
      createWorker: () => mockWorker,
    });
    jest.advanceTimersByTime(300);

    await expect(promise).rejects.toThrow('timed out');
    expect(mockWorker.terminate).toHaveBeenCalledTimes(1);
  });

  it('extractMultiFaceLandmarks sorts faces largest-area-first and terminates worker', async () => {
    const mockWorker = new MockWorker();
    const smallFace = [
      { x: 0.7, y: 0.3 },
      { x: 0.75, y: 0.4 },
    ];
    const largeFace = [
      { x: 0.1, y: 0.1 },
      { x: 0.4, y: 0.6 },
    ];
    mockWorker.postMessage.mockImplementation(() => {
      queueMicrotask(() => {
        mockWorker.onmessage?.({
          data: {
            ok: true,
            landmarks: largeFace,
            faces: [smallFace, largeFace],
          },
        } as MessageEvent<WorkerLandmarkResponse>);
      });
    });

    const detected = await extractMultiFaceLandmarks(makeFakeBitmap(), {
      createWorker: () => mockWorker,
    });
    expect(detected).toHaveLength(2);
    expect(detected[0].bbox.area).toBeGreaterThan(detected[1].bbox.area);
    expect(detected[0].landmarks).toEqual(largeFace);
    expect(mockWorker.terminate).toHaveBeenCalledTimes(1);
  });
});
