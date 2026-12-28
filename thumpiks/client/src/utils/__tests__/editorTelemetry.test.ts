import {
  recordBreadcrumb,
  getBreadcrumbsForTest,
  reportClientEvent,
  reportLayoutSwitched,
  setStudioSnapshotProvider,
  initGlobalClientTelemetry,
  __resetTelemetryForTests,
} from '../editorTelemetry';

describe('editorTelemetry', () => {
  const originalFetch = global.fetch;

  beforeEach(() => {
    __resetTelemetryForTests();
    global.fetch = jest.fn().mockResolvedValue({ ok: true }) as unknown as typeof fetch;
  });

  afterEach(() => {
    __resetTelemetryForTests();
    global.fetch = originalFetch;
  });

  it('maintains a 25-entry FIFO breadcrumb ring buffer and redacts data URIs', () => {
    for (let i = 0; i < 30; i += 1) {
      recordBreadcrumb({
        kind: 'layer_op',
        action: `op-${i}`,
        meta: {
          img: 'data:image/png;base64,iVBORw0KGgo=',
          idx: i,
        },
      });
    }

    const crumbs = getBreadcrumbsForTest();
    expect(crumbs).toHaveLength(25);
    expect(crumbs[0].action).toBe('op-5');
    expect(crumbs[24].action).toBe('op-29');
    expect(crumbs[24].meta?.img).toBe('[REDACTED_DATA_URI]');
  });

  it('applies power-of-two sampling per fingerprint and caps total emissions at 25 per session', () => {
    const fetchMock = global.fetch as jest.Mock;

    // 16 identical events -> emits on 1, 2, 3, 4, 8, 16 (6 times)
    for (let i = 0; i < 16; i += 1) {
      reportClientEvent({
        kind: 'window_error',
        message: 'Repeated render failure',
        immediate: true,
      });
    }
    expect(fetchMock).toHaveBeenCalledTimes(6);

    // Distinct events hit the hard 25/session cap
    for (let i = 0; i < 40; i += 1) {
      reportClientEvent({
        kind: 'tool_error',
        action: `tool-${i}`,
        message: `Unique failure ${i}`,
        immediate: true,
      });
    }
    expect(fetchMock).toHaveBeenCalledTimes(25);
  });

  it('flushes queued events on visibilitychange(hidden) and pagehide with keepalive and never registers unload', () => {
    const addWindowSpy = jest.spyOn(window, 'addEventListener');
    initGlobalClientTelemetry();

    expect(addWindowSpy.mock.calls.some(([evt]) => evt === 'unload')).toBe(false);
    expect(addWindowSpy.mock.calls.some(([evt]) => evt === 'pagehide')).toBe(true);

    reportClientEvent({
      kind: 'hydration_anomaly',
      message: 'Delayed flush test',
      immediate: false,
    });
    const fetchMock = global.fetch as jest.Mock;
    expect(fetchMock).not.toHaveBeenCalled();

    Object.defineProperty(document, 'visibilityState', {
      value: 'hidden',
      configurable: true,
    });
    document.dispatchEvent(new Event('visibilitychange'));
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(fetchMock.mock.calls[0][1]).toMatchObject({
      method: 'POST',
      keepalive: true,
      credentials: 'same-origin',
    });

    reportClientEvent({
      kind: 'hydration_anomaly',
      message: 'Pagehide flush test',
      immediate: false,
    });
    window.dispatchEvent(new Event('pagehide'));
    expect(fetchMock).toHaveBeenCalledTimes(2);
    addWindowSpy.mockRestore();
  });

  it('falls back to sendBeacon on fetch rejection and re-queues up to max retries when beacon fails', async () => {
    const sendBeaconMock = jest.fn().mockReturnValueOnce(true).mockReturnValueOnce(false);
    Object.defineProperty(navigator, 'sendBeacon', {
      value: sendBeaconMock,
      configurable: true,
    });
    const fetchMock = jest.fn().mockRejectedValue(new TypeError('offline'));
    global.fetch = fetchMock as unknown as typeof fetch;

    reportClientEvent({
      kind: 'react_crash',
      message: 'offline crash 1',
      immediate: true,
    });
    await Promise.resolve();
    await Promise.resolve();
    expect(sendBeaconMock).toHaveBeenCalledTimes(1);

    reportClientEvent({
      kind: 'react_crash',
      message: 'offline crash 2',
      immediate: true,
    });
    await Promise.resolve();
    await Promise.resolve();
    expect(sendBeaconMock).toHaveBeenCalledTimes(2);

    // Next flush retries the re-queued event
    fetchMock.mockResolvedValueOnce({ ok: true });
    window.dispatchEvent(new Event('pagehide'));
    reportClientEvent({
      kind: 'window_error',
      message: 'triggers queued flush',
      immediate: true,
    });
    expect(fetchMock).toHaveBeenCalledTimes(3);
  });

  it('isolates layout_switched UX budget from crash budget and merges fresh mode overrides', () => {
    const fetchMock = global.fetch as jest.Mock;
    setStudioSnapshotProvider(() => ({
      editorMode: 'pro',
      railMode: 'adaptive',
      chatMode: 'floating',
    }));

    // 15 layout toggles cap at separate UX limit (10)
    for (let i = 0; i < 15; i += 1) {
      reportLayoutSwitched('rail', 'adaptive', 'classic', { railMode: 'classic' });
    }
    expect(fetchMock).toHaveBeenCalledTimes(10);
    const firstBody = JSON.parse(fetchMock.mock.calls[0][1].body);
    expect(firstBody.events[0].stateSnapshot.railMode).toBe('classic');

    // Real crash still emits because it uses its own 25-event fault budget
    reportClientEvent({
      kind: 'react_crash',
      message: 'Crash after toggles',
      immediate: true,
    });
    expect(fetchMock).toHaveBeenCalledTimes(11);
  });
});
