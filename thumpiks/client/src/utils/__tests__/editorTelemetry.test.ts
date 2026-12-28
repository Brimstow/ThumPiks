import {
  recordBreadcrumb,
  getBreadcrumbsForTest,
  getQueueSizesForTest,
  mergeUxRequeue,
  reportClientEvent,
  reportLayoutSwitched,
  setStudioSnapshotProvider,
  initGlobalClientTelemetry,
  flushTelemetry,
  __resetTelemetryForTests,
} from '../editorTelemetry';

describe('editorTelemetry', () => {
  const originalFetch = global.fetch;
  const originalSendBeaconDescriptor = Object.getOwnPropertyDescriptor(navigator, 'sendBeacon');

  beforeEach(() => {
    __resetTelemetryForTests();
    global.fetch = jest.fn().mockResolvedValue({ ok: true }) as unknown as typeof fetch;
    Object.defineProperty(navigator, 'sendBeacon', {
      value: undefined,
      configurable: true,
    });
  });

  afterEach(() => {
    __resetTelemetryForTests();
    global.fetch = originalFetch;
    if (originalSendBeaconDescriptor) {
      Object.defineProperty(navigator, 'sendBeacon', originalSendBeaconDescriptor);
    } else {
      delete (navigator as { sendBeacon?: unknown }).sendBeacon;
    }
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

  it('redacts SVG data URIs, generic data URIs, blob URLs, URL creds, Bearer, JWT, tpk_, provider keys, KV/query params, emails, and stateSnapshot strings', () => {
    const fetchMock = global.fetch as jest.Mock;
    setStudioSnapshotProvider(() => ({
      documentId: 'doc-tpk_live_DocSecret12345',
      activeTool: 'tool-alice@example.com',
      buildSha: 'sha-sk_live_BuildSecret123',
      editorMode: 'pro',
      railMode: 'adaptive',
      chatMode: 'floating',
    }));

    const hugeRaw = `Bearer ${'a'.repeat(50_000)}`;
    const start = performance.now();
    reportClientEvent({
      kind: 'tool_error',
      action: 'op-tpk_test_ActionKey12345',
      message: [
        'data:image/svg+xml;utf8,%3Csvg%3Esvgsecret%3C%2Fsvg%3E',
        'data:image/png;base64,iVBORw0KGgo=',
        'blob:https://app.thumpiks.com/11111111-2222-3333-4444-555555555555',
        'https://user:pass99@api.example.com/cb?code=oauth99&state=csrf99',
        'error code=INVALID_TIER',
        'Bearer bearer-secret-12345',
        'eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxIn0.jwtSig123',
        'tpk_live_MsgKey12345',
        'fal_sk_123:falSecret',
        'r8_repSecret gsk_groqSecret hf_hfSecret',
        'token=kvTokenSecret',
        'bob@example.com',
        hugeRaw,
      ].join(' | '),
      immediate: true,
    });
    expect(performance.now() - start).toBeLessThan(100);
    expect(fetchMock).toHaveBeenCalledTimes(1);

    const payload = JSON.parse(fetchMock.mock.calls[0][1].body).events[0];
    const serialized = JSON.stringify(payload);
    for (const secret of [
      'svgsecret',
      'iVBORw0KGgo',
      '11111111-2222-3333-4444-555555555555',
      'pass99',
      'oauth99',
      'csrf99',
      'bearer-secret-12345',
      'jwtSig123',
      'tpk_live_MsgKey12345',
      'falSecret',
      'repSecret',
      'groqSecret',
      'hfSecret',
      'kvTokenSecret',
      'bob@example.com',
      'DocSecret12345',
      'alice@example.com',
      'BuildSecret123',
      'ActionKey12345',
    ]) {
      expect(serialized).not.toContain(secret);
    }
    expect(payload.stateSnapshot.documentId).toContain('[REDACTED_API_KEY]');
    expect(payload.stateSnapshot.activeTool).toContain('[REDACTED_EMAIL]');
    expect(payload.message).toContain('[REDACTED_DATA_URI]');
    expect(payload.message).toContain('[REDACTED_BLOB_URL]');
    expect(payload.message).toContain('[REDACTED_JWT]');
    expect(payload.message).toContain('code=INVALID_TIER');
  });

  it('isolates offline faultQueue and uxQueue with priority eviction on faults and FIFO on UX', async () => {
    const fetchMock = jest.fn().mockRejectedValue(new TypeError('offline'));
    global.fetch = fetchMock as unknown as typeof fetch;

    // Queue 1 tool_error (priority 1) while offline and immediate: false
    reportClientEvent({
      kind: 'tool_error',
      message: 'low-priority-tool-error',
      immediate: false,
    });
    expect(getQueueSizesForTest()).toEqual({ fault: 1, ux: 0 });

    // Trigger 10 offline layout_switched toggles -> MUST NOT flush or burn retries on faultQueue!
    for (let i = 0; i < 10; i += 1) {
      reportLayoutSwitched('rail', 'adaptive', `classic-${i}`);
      await Promise.resolve();
      await Promise.resolve();
    }
    // Every toggle only attempted to send its own UX event (1 event per fetch call)
    for (const call of fetchMock.mock.calls) {
      const parsed = JSON.parse(call[1].body);
      expect(parsed.events.every((e: { kind: string }) => e.kind === 'layout_switched')).toBe(true);
    }
    // The queued fault event is still untouched in faultQueue
    expect(getQueueSizesForTest().fault).toBe(1);

    // Fill faultQueue to capacity (10) with tool_errors and window_errors, then add a react_crash
    for (let i = 0; i < 9; i += 1) {
      reportClientEvent({
        kind: i < 4 ? 'tool_error' : 'window_error',
        message: `queued-fault-${i}`,
        immediate: false,
      });
    }
    // 10th item triggers auto-flush; wait for offline rejection to re-queue all 10 items
    await Promise.resolve();
    await Promise.resolve();
    expect(getQueueSizesForTest().fault).toBe(10);

    // Adding a high-priority react_crash evicts a low-priority tool_error
    reportClientEvent({
      kind: 'react_crash',
      message: 'critical-react-crash',
      immediate: false,
    });
    await Promise.resolve();
    await Promise.resolve();
    expect(getQueueSizesForTest().fault).toBe(10);

    // Flush online and verify react_crash survived while low-priority-tool-error was evicted
    fetchMock.mockReset();
    fetchMock.mockResolvedValue({ ok: true });
    flushTelemetry('async');
    expect(fetchMock).toHaveBeenCalled();
    const faultBatch = JSON.parse(fetchMock.mock.calls[0][1].body).events;
    expect(faultBatch.some((e: { message: string }) => e.message === 'critical-react-crash')).toBe(true);
    expect(faultBatch.some((e: { message: string }) => e.message === 'low-priority-tool-error')).toBe(false);
    expect(getQueueSizesForTest()).toEqual({ fault: 0, ux: 0 });
  });

  it('on pagehide uses synchronous sendBeacon FIRST draining faultQueue before uxQueue, falling back to fetch only if beacon fails', () => {
    const sentBodies: string[] = [];
    const sendBeaconMock = jest.fn((_url: string, data: Blob) => {
      // Capture Blob text synchronously via mock inspection
      sentBodies.push(String(data.size));
      return true;
    });
    Object.defineProperty(navigator, 'sendBeacon', {
      value: sendBeaconMock,
      configurable: true,
    });
    const fetchMock = jest.fn().mockResolvedValue({ ok: true });
    global.fetch = fetchMock as unknown as typeof fetch;

    const beaconPayloads: Array<{ events: Array<{ kind: string; message: string }> }> = [];
    const OriginalBlob = global.Blob;
    class CapturingBlob extends OriginalBlob {
      constructor(parts: BlobPart[], options?: BlobPropertyBag) {
        super(parts, options);
        beaconPayloads.push(JSON.parse(String(parts[0])));
      }
    }
    global.Blob = CapturingBlob as typeof Blob;

    try {
      initGlobalClientTelemetry();
      reportClientEvent({ kind: 'layout_switched', severity: 'info', message: 'ux-1', immediate: false });
      reportClientEvent({ kind: 'react_crash', message: 'fault-1', immediate: false });

      window.dispatchEvent(new Event('pagehide'));

      expect(sendBeaconMock).toHaveBeenCalledTimes(2);
      expect(fetchMock).not.toHaveBeenCalled();
      expect(beaconPayloads[0].events[0].kind).toBe('react_crash');
      expect(beaconPayloads[1].events[0].kind).toBe('layout_switched');
      expect(getQueueSizesForTest()).toEqual({ fault: 0, ux: 0 });

      // When sendBeacon returns false, pagehide falls back to fetch keepalive
      sendBeaconMock.mockReturnValue(false);
      reportClientEvent({ kind: 'window_error', message: 'fallback-fault', immediate: false });
      window.dispatchEvent(new Event('pagehide'));
      expect(fetchMock).toHaveBeenCalledTimes(1);
      expect(fetchMock.mock.calls[0][1]).toMatchObject({ keepalive: true });
    } finally {
      global.Blob = OriginalBlob;
    }
  });

  it('uses linear SVG data URI scanner for percent-encoded spaces/quotes, pre-truncated SVGs, base64, and preserves trailing text', () => {
    const fetchMock = global.fetch as jest.Mock;
    const cases = [
      {
        input: 'bg=data:image/svg+xml;utf8,%3Csvg width="100"%3Esecret%3C/svg%3E after',
        expected: 'bg=[REDACTED_DATA_URI] after',
      },
      {
        input: 'bg=data:image/svg+xml;utf8,%3Csvg width="100"%3Esecret',
        expected: 'bg=[REDACTED_DATA_URI]',
      },
      {
        input: 'img=data:image/svg+xml;utf8,<svg width="100"><text>raw</text></svg> after',
        expected: 'img=[REDACTED_DATA_URI] after',
      },
      {
        input: 'img=data:image/svg+xml;utf8,<svg width="100"><text>unclosed',
        expected: 'img=[REDACTED_DATA_URI]',
      },
      {
        input: 'icon=data:image/svg+xml;base64,PHN2ZyB3aWR0aD0iMTAwIj48L3N2Zz4= after',
        expected: 'icon=[REDACTED_DATA_URI] after',
      },
    ];

    cases.forEach(({ input, expected }, idx) => {
      reportClientEvent({
        kind: 'tool_error',
        action: `svg-case-${idx}`,
        message: input,
        immediate: true,
      });
      const body = JSON.parse(fetchMock.mock.calls[idx][1].body);
      expect(body.events[0].message).toBe(expected);
    });

    // Large unclosed SVG stays linear (< 50ms)
    const start = performance.now();
    reportClientEvent({
      kind: 'tool_error',
      action: 'svg-redos',
      message: `data:image/svg+xml;utf8,%3Csvg width="100"%3E${'x'.repeat(16_384)}`,
      immediate: true,
    });
    expect(performance.now() - start).toBeLessThan(50);
    const lastBody = JSON.parse(fetchMock.mock.calls[cases.length][1].body);
    expect(lastBody.events[0].message).toBe('[REDACTED_DATA_URI]');

    // 2,000 repeated quoted data URIs with no blank lines stay O(n) (< 50ms)
    const startMany = performance.now();
    reportClientEvent({
      kind: 'tool_error',
      action: 'many-quoted-uris',
      message: '"data:a/b,x\n'.repeat(2000),
      immediate: true,
    });
    expect(performance.now() - startMany).toBeLessThan(50);
    const manyBody = JSON.parse(fetchMock.mock.calls[cases.length + 1][1].body);
    expect(manyBody.events[0].message).not.toContain('data:a/b,x');
    expect(manyBody.events[0].message).toContain('"[REDACTED_DATA_URI]');
  });

  it('client eliminates O(n^2) scans for unclosed url(), SVG closers, missing commas, and repeated unclosed quotes', () => {
    const fetchMock = global.fetch as jest.Mock;
    const inputs = [
      {
        action: 'unclosed-url',
        message: 'url(data:a/b,x\n'.repeat(2000),
        expectedSub: 'url([REDACTED_DATA_URI]\n',
        forbidden: 'data:a/b,x',
      },
      {
        action: 'unclosed-svg',
        message: 'data:image/svg+xml;utf8,x\n'.repeat(2000),
        expectedSub: '[REDACTED_DATA_URI]\n',
        forbidden: 'data:image/svg+xml;utf8,x',
      },
      {
        action: 'no-comma',
        message: 'data:foo '.repeat(5000),
        expectedSub: 'data:foo ',
        forbidden: null as string | null,
      },
      {
        action: 'unclosed-quote',
        message: `'data:a/b,x\n` + "\\'data:a/b,x\n".repeat(2000),
        expectedSub: '[REDACTED_DATA_URI]',
        forbidden: 'data:a/b,x',
      },
    ];

    inputs.forEach(({ action, message, expectedSub, forbidden }, idx) => {
      const start = performance.now();
      reportClientEvent({
        kind: 'tool_error',
        action,
        message,
        immediate: true,
      });
      expect(performance.now() - start).toBeLessThan(50);
      const body = JSON.parse(fetchMock.mock.calls[idx][1].body);
      expect(body.events[0].message).toContain(expectedSub);
      if (forbidden) {
        expect(body.events[0].message).not.toContain(forbidden);
      }
    });
  });

  it('client redactDataUris matches server delimiter-aware base64 bridging, quoted/url(), and unclosed SVG line boundaries', () => {
    const fetchMock = global.fetch as jest.Mock;
    const parityCases = [
      { input: 'data:image/png;base64,AAAA BBBB', expected: '[REDACTED_DATA_URI]' },
      { input: 'data:image/png;base64,AAAA== after', expected: '[REDACTED_DATA_URI] after' },
      { input: 'data:image/png;base64,AAAA key=val', expected: '[REDACTED_DATA_URI] key=val' },
      {
        input: 'url("data:image/png;base64,AAAA BBBB") trailing',
        expected: 'url("[REDACTED_DATA_URI]") trailing',
      },
      {
        input: 'err=data:image/svg+xml;utf8,<svg>unclosed\n    at render (app.ts:42:1)',
        expected: 'err=[REDACTED_DATA_URI]\n    at render (app.ts:42:1)',
      },
    ];

    parityCases.forEach(({ input, expected }, idx) => {
      reportClientEvent({
        kind: 'tool_error',
        action: `parity-${idx}`,
        message: input,
        immediate: true,
      });
      const body = JSON.parse(fetchMock.mock.calls[idx][1].body);
      expect(body.events[0].message).toBe(expected);
    });
  });

  it('client handles JSON escaped quotes, leading newlines, multiline quoted URIs, plain English words after base64, and head+tail truncation', () => {
    const fetchMock = global.fetch as jest.Mock;
    const adversarialCases = [
      {
        input:
          '{"src":"data:image/svg+xml;utf8,<svg width=\\"100\\"><text>SECRET</text></svg>"}',
        expected: '{"src":"[REDACTED_DATA_URI]"}',
      },
      {
        input: 'data:image/png;base64,\niVBORw0KGgoAAAANSUhEUgAA',
        expected: '[REDACTED_DATA_URI]',
      },
      {
        input: 'data:image/svg+xml;utf8,\n<svg>SECRET_TOKEN',
        expected: '[REDACTED_DATA_URI]',
      },
      {
        input: 'msg="data:image/png;base64,AAAA\nBBBB"',
        expected: 'msg="[REDACTED_DATA_URI]"',
      },
      {
        input: 'msg="data:image/png;base64,AAAA\n\nunrelated log line',
        expected: 'msg="[REDACTED_DATA_URI]\n\nunrelated log line',
      },
      {
        input: 'img=data:image/png;base64,iVBORw0KGgo Failed to decode',
        expected: 'img=[REDACTED_DATA_URI] Failed to decode',
      },
      {
        input: 'img=data:image/png;base64,iVBORw0KGgo\nSomething went wrong',
        expected: 'img=[REDACTED_DATA_URI]\nSomething went wrong',
      },
      {
        input: 'data:image/png;base64,iVBORw0KGgo AAAANSUhEUgAA',
        expected: '[REDACTED_DATA_URI]',
      },
    ];

    adversarialCases.forEach(({ input, expected }, idx) => {
      reportClientEvent({
        kind: 'tool_error',
        action: `adv-${idx}`,
        message: input,
        immediate: true,
      });
      const body = JSON.parse(fetchMock.mock.calls[idx][1].body);
      expect(body.events[0].message).toBe(expected);
    });

    // Head+tail truncation preserves tail stack frames and includes [TRUNCATED marker
    const longMsg = `HEAD_MSG ${'x'.repeat(2500)} TAIL_MSG_END`;
    const longStack = `Error: boom\n${'    at filler (a.ts:1:1)\n'.repeat(400)}    at finalCrashFrame (editor.ts:77:9)`;
    reportClientEvent({
      kind: 'react_crash',
      action: 'head-tail-test',
      message: longMsg,
      stack: longStack,
      immediate: true,
    });
    const truncEvent = JSON.parse(
      fetchMock.mock.calls[adversarialCases.length][1].body
    ).events[0];
    expect(truncEvent.message.length).toBeLessThanOrEqual(2000);
    expect(truncEvent.message).toContain('[TRUNCATED ');
    expect(truncEvent.message).toContain('HEAD_MSG');
    expect(truncEvent.message).toContain('TAIL_MSG_END');
    expect(truncEvent.stack.length).toBeLessThanOrEqual(8000);
    expect(truncEvent.stack).toContain('[TRUNCATED ');
    expect(truncEvent.stack).toContain('finalCrashFrame (editor.ts:77:9)');
  });

  it('uxQueue preserves retryable failed events at the front on overflow and expires them cleanly after MAX_RETRY_ATTEMPTS (2)', async () => {
    // 1. Direct overflow verification: tail-drop preserves failed retryable items at the front
    const retryable = [
      { payload: { kind: 'layout_switched' as const, severity: 'info' as const, message: 'retry-0' }, retries: 1 },
      { payload: { kind: 'layout_switched' as const, severity: 'info' as const, message: 'retry-1' }, retries: 1 },
    ];
    const newer = Array.from({ length: 10 }, (_, i) => ({
      payload: { kind: 'layout_switched' as const, severity: 'info' as const, message: `newer-${i}` },
      retries: 0,
    }));
    const merged = mergeUxRequeue(retryable, newer, 10);
    expect(merged).toHaveLength(10);
    expect(merged[0].payload.message).toBe('retry-0');
    expect(merged[1].payload.message).toBe('retry-1');
    expect(merged[9].payload.message).toBe('newer-7');

    // 2. End-to-end: in-flight UX failure stays at front ahead of newer events queued during flight
    let rejectInFlight!: (err: Error) => void;
    const deferredFetch = jest.fn().mockImplementationOnce(
      () => new Promise((_resolve, reject) => { rejectInFlight = reject; })
    );
    global.fetch = deferredFetch as unknown as typeof fetch;

    reportClientEvent({
      kind: 'layout_switched',
      severity: 'info',
      action: 'ux-first',
      message: 'first-failed-ux',
      immediate: false,
    });
    flushTelemetry('async');
    expect(deferredFetch).toHaveBeenCalledTimes(1);

    // Queue 9 newer UX events (total 10 = MAX_SESSION_UX_EVENTS) while first batch is in flight
    for (let i = 0; i < 9; i += 1) {
      reportClientEvent({
        kind: 'layout_switched',
        severity: 'info',
        action: `ux-newer-${i}`,
        message: `newer-${i}`,
        immediate: false,
      });
    }
    rejectInFlight(new TypeError('offline'));
    await Promise.resolve();
    await Promise.resolve();
    expect(getQueueSizesForTest().ux).toBe(10);

    // Next flush drains failed event FIRST at index 0
    deferredFetch.mockResolvedValueOnce({ ok: true });
    flushTelemetry('async');
    const retryBatch = JSON.parse(deferredFetch.mock.calls[1][1].body).events;
    expect(retryBatch).toHaveLength(10);
    expect(retryBatch[0].message).toBe('first-failed-ux');

    // 3. Poison-pill UX event expires cleanly after initial + 2 retries = 3 attempts; newer event flushes normally
    __resetTelemetryForTests();
    const fetchMock = jest.fn().mockRejectedValue(new TypeError('offline'));
    global.fetch = fetchMock as unknown as typeof fetch;

    reportClientEvent({
      kind: 'layout_switched',
      severity: 'info',
      action: 'poison-pill',
      message: 'stuck-ux-event',
      immediate: false,
    });
    expect(getQueueSizesForTest().ux).toBe(1);

    // Attempt 1 (retries 0 -> re-queued with retries=1)
    flushTelemetry('async');
    await Promise.resolve();
    await Promise.resolve();
    expect(getQueueSizesForTest().ux).toBe(1);

    // Attempt 2 (retries 1 -> re-queued with retries=2)
    flushTelemetry('async');
    await Promise.resolve();
    await Promise.resolve();
    expect(getQueueSizesForTest().ux).toBe(1);

    // Attempt 3 (retries 2 === MAX_RETRY_ATTEMPTS -> dropped cleanly!)
    flushTelemetry('async');
    await Promise.resolve();
    await Promise.resolve();
    expect(getQueueSizesForTest().ux).toBe(0);
    expect(fetchMock).toHaveBeenCalledTimes(3);

    // Subsequent newer event flushes cleanly without being blocked by the expired poison pill
    fetchMock.mockResolvedValueOnce({ ok: true });
    reportClientEvent({
      kind: 'layout_switched',
      severity: 'info',
      action: 'healthy-after-drop',
      message: 'fresh-ux-event',
      immediate: false,
    });
    flushTelemetry('async');
    expect(getQueueSizesForTest().ux).toBe(0);
    const healthyBatch = JSON.parse(fetchMock.mock.calls[3][1].body).events;
    expect(healthyBatch).toHaveLength(1);
    expect(healthyBatch[0].message).toBe('fresh-ux-event');
  });
});
