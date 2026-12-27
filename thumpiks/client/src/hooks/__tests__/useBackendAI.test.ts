import { renderHook, act } from '@testing-library/react';
import { useBackendAI } from '../useBackendAI';

const mockAuthPost = jest.fn();
const mockReportToolError = jest.fn();
const mockRecordBreadcrumb = jest.fn();
const mockRecordToolStart = jest.fn();
const mockRecordToolSuccess = jest.fn();

jest.mock('../../utils/api', () => ({
  authPost: (...args: unknown[]) => mockAuthPost(...args),
  createAIToolAbortController: () => {
    const controller = new AbortController();
    const timeoutId = setTimeout(() => {}, 60_000);
    return {
      controller,
      timeoutId,
      didTimeout: () => false,
    };
  },
}));

jest.mock('../../utils/editorTelemetry', () => ({
  recordBreadcrumb: (...args: unknown[]) => mockRecordBreadcrumb(...args),
  recordToolStart: (...args: unknown[]) => mockRecordToolStart(...args),
  recordToolSuccess: (...args: unknown[]) => mockRecordToolSuccess(...args),
  reportToolError: (...args: unknown[]) => mockReportToolError(...args),
}));

describe('useBackendAI telemetry classification', () => {
  beforeEach(() => {
    jest.clearAllMocks();
  });

  it('records 401 and 402 as breadcrumbs only without calling reportToolError', async () => {
    mockAuthPost.mockResolvedValueOnce({
      ok: false,
      status: 402,
      headers: { get: () => null },
      json: async () => ({ error: 'Insufficient credits' }),
    });

    const { result } = renderHook(() => useBackendAI());
    let caught: unknown = null;
    await act(async () => {
      try {
        await result.current.callBackendAI('remove-background', { image: 'x' });
      } catch (e) {
        caught = e;
      }
    });

    expect((caught as Error)?.message).toBe('Insufficient credits');
    expect(mockReportToolError).not.toHaveBeenCalled();
    expect(mockRecordBreadcrumb).toHaveBeenCalledWith(
      expect.objectContaining({ kind: 'tool_error', action: 'remove-background', status: 402 })
    );
  });

  it('reports 500 server failures and TimeoutError timeouts to reportToolError', async () => {
    mockAuthPost.mockResolvedValueOnce({
      ok: false,
      status: 500,
      headers: { get: (h: string) => (h === 'x-request-id' ? 'req-500' : null) },
      json: async () => ({ error: 'Internal failure' }),
    });

    const { result } = renderHook(() => useBackendAI());
    let caught500: unknown = null;
    await act(async () => {
      try {
        await result.current.callBackendAI('enhance', { image: 'x' });
      } catch (e) {
        caught500 = e;
      }
    });

    expect((caught500 as Error)?.message).toBe('Internal failure');
    expect(mockReportToolError).toHaveBeenCalledWith(
      expect.objectContaining({ action: 'enhance', httpStatus: 500, requestId: 'req-500' })
    );

    mockReportToolError.mockClear();
    const timeoutErr = Object.assign(new Error('timed out'), { name: 'TimeoutError' });
    mockAuthPost.mockRejectedValueOnce(timeoutErr);

    let caughtTimeout: unknown = null;
    await act(async () => {
      try {
        await result.current.callBackendAI('upscale', { image: 'x' });
      } catch (e) {
        caughtTimeout = e;
      }
    });

    expect((caughtTimeout as Error)?.message).toBe('timed out');
    expect(mockReportToolError).toHaveBeenCalledWith(
      expect.objectContaining({ action: 'upscale' })
    );
  });

  it('treats user AbortError cancel as breadcrumb only', async () => {
    const abortErr = Object.assign(new Error('cancelled'), { name: 'AbortError' });
    mockAuthPost.mockRejectedValueOnce(abortErr);

    const { result } = renderHook(() => useBackendAI());
    let caughtAbort: unknown = null;
    await act(async () => {
      try {
        await result.current.callBackendAI('decompose', { image: 'x' });
      } catch (e) {
        caughtAbort = e;
      }
    });

    expect((caughtAbort as Error)?.message).toBe('cancelled');
    expect(mockReportToolError).not.toHaveBeenCalled();
    expect(mockRecordBreadcrumb).toHaveBeenCalledWith(
      expect.objectContaining({ kind: 'tool_error', action: 'decompose:cancelled' })
    );
  });
});
