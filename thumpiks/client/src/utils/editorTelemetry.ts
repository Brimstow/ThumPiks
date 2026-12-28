/**
 * Deterministic Client Telemetry SDK for Thumbnail Studio.
 *
 * - 25-entry FIFO breadcrumb ring buffer (no data URIs, blobs, prompts, or PII)
 * - Studio state snapshot provider (structural scalars only)
 * - Power-of-two per-fingerprint storm breaker + 25 events/session hard cap
 * - bfcache-safe flush on visibilitychange(hidden) + pagehide (NEVER unload)
 * - fetch(..., { keepalive: true }) with sendBeacon fallback <= 32 KiB
 */

export type TelemetryKind =
  | 'react_crash'
  | 'window_error'
  | 'unhandled_rejection'
  | 'tool_error'
  | 'hydration_anomaly'
  | 'layout_switched';

export type TelemetrySeverity = 'error' | 'warn' | 'info';

export type BreadcrumbKind =
  | 'tool_start'
  | 'tool_success'
  | 'tool_error'
  | 'hydrate_doc'
  | 'save_doc'
  | 'layer_op'
  | 'zoom_pan'
  | 'route_nav'
  | 'layout_switch';

export interface TelemetryBreadcrumb {
  ts: number;
  kind: BreadcrumbKind;
  action: string;
  status?: number;
  durationMs?: number;
  meta?: Record<string, string | number | boolean>;
}

export interface StudioStateSnapshot {
  documentId?: string | null;
  layerCount?: number;
  layerTypes?: Record<string, number>;
  selectedCount?: number;
  zoom?: number;
  canvasWidth?: number;
  canvasHeight?: number;
  isModified?: boolean;
  activeTool?: string;
  editorMode?: 'simple' | 'pro';
  railMode?: 'adaptive' | 'classic';
  chatMode?: 'floating' | 'docked';
  viewportW?: number;
  viewportH?: number;
  buildSha?: string | null;
}

export interface ClientTelemetryEventPayload {
  kind: TelemetryKind;
  severity: TelemetrySeverity;
  action?: string;
  httpStatus?: number;
  message: string;
  stack?: string;
  breadcrumbs?: TelemetryBreadcrumb[];
  stateSnapshot?: StudioStateSnapshot;
  sessionId?: string;
  documentId?: string;
  route?: string;
  buildSha?: string;
}

const TELEMETRY_ENDPOINT = '/api/telemetry/client-events';
const MAX_BREADCRUMBS = 25;
const MAX_QUEUE_SIZE = 10;
const MAX_SESSION_EVENTS = 25;
const MAX_SESSION_UX_EVENTS = 10;
const MAX_PAYLOAD_BYTES = 32_768;
const MAX_SEND_RETRIES = 2;
const MAX_STRING_LEN = 200;

interface QueuedTelemetryItem {
  payload: ClientTelemetryEventPayload;
  retries: number;
}
const MAX_MESSAGE_LEN = 2000;
const MAX_STACK_LEN = 8000;

const DATA_URI_RE =
  /data:[a-z0-9.+-]+\/[a-z0-9.+-]+(?:;[a-z0-9.=+-]+)*,[A-Za-z0-9+/=_\s-]+/gi;

const NOISE_ERROR_RE = /ResizeObserver loop|Script error\.?$/i;

function createSessionId(): string {
  try {
    if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
      return crypto.randomUUID();
    }
  } catch {
    // Fallback below
  }
  return `s_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 10)}`;
}

let sessionId = createSessionId();
let breadcrumbs: TelemetryBreadcrumb[] = [];
let eventQueue: QueuedTelemetryItem[] = [];
let fingerprintCounts = new Map<string, number>();
let sessionEmittedCount = 0;
let sessionUxEmittedCount = 0;
let snapshotProvider: (() => StudioStateSnapshot | null) | null = null;
let globalListenersInstalled = false;
let cleanupListeners: (() => void) | null = null;

function sanitizeClientString(raw: unknown, maxLen: number = MAX_STRING_LEN): string {
  if (raw === null || raw === undefined) return '';
  let text = String(raw);
  if (text.length > maxLen) {
    text = text.slice(0, maxLen);
  }
  text = text.replace(DATA_URI_RE, '[REDACTED_DATA_URI]');
  return text;
}

function sanitizeMeta(
  meta?: Record<string, unknown>
): Record<string, string | number | boolean> | undefined {
  if (!meta || typeof meta !== 'object') return undefined;
  const out: Record<string, string | number | boolean> = {};
  for (const [k, v] of Object.entries(meta).slice(0, 12)) {
    const key = sanitizeClientString(k, 32);
    if (!key) continue;
    if (typeof v === 'string') {
      out[key] = sanitizeClientString(v, MAX_STRING_LEN);
    } else if (typeof v === 'number' && Number.isFinite(v)) {
      out[key] = v;
    } else if (typeof v === 'boolean') {
      out[key] = v;
    }
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

function shouldEmitForKey(key: string, isUxEvent = false): boolean {
  if (isUxEvent) {
    if (sessionUxEmittedCount >= MAX_SESSION_UX_EVENTS) {
      return false;
    }
    sessionUxEmittedCount += 1;
    return true;
  }
  if (sessionEmittedCount >= MAX_SESSION_EVENTS) {
    return false;
  }
  const nextCount = (fingerprintCounts.get(key) ?? 0) + 1;
  fingerprintCounts.set(key, nextCount);
  // Emit on occurrences 1, 2, 3, 4, 8, 16...
  const allowed = nextCount <= 4 || (nextCount & (nextCount - 1)) === 0;
  if (allowed) {
    sessionEmittedCount += 1;
  }
  return allowed;
}

function utf8ByteLength(text: string): number {
  try {
    return new TextEncoder().encode(text).byteLength;
  } catch {
    return text.length;
  }
}

function safeCurrentRoute(): string | undefined {
  try {
    if (typeof window === 'undefined') return undefined;
    return sanitizeClientString(window.location.pathname, 256);
  } catch {
    return undefined;
  }
}

function readSnapshot(): StudioStateSnapshot | undefined {
  if (!snapshotProvider) return undefined;
  try {
    const snap = snapshotProvider();
    if (!snap || typeof snap !== 'object') return undefined;
    return snap;
  } catch {
    return undefined;
  }
}

export function setStudioSnapshotProvider(
  provider: (() => StudioStateSnapshot | null) | null
): void {
  snapshotProvider = provider;
}

export function recordBreadcrumb(input: {
  kind: BreadcrumbKind;
  action: string;
  status?: number;
  durationMs?: number;
  meta?: Record<string, unknown>;
}): void {
  const entry: TelemetryBreadcrumb = {
    ts: Date.now(),
    kind: input.kind,
    action: sanitizeClientString(input.action, 64) || 'unknown',
  };
  if (typeof input.status === 'number' && Number.isFinite(input.status)) {
    entry.status = Math.trunc(input.status);
  }
  if (typeof input.durationMs === 'number' && Number.isFinite(input.durationMs)) {
    entry.durationMs = Math.max(0, Math.round(input.durationMs));
  }
  const meta = sanitizeMeta(input.meta);
  if (meta) {
    entry.meta = meta;
  }

  breadcrumbs.push(entry);
  if (breadcrumbs.length > MAX_BREADCRUMBS) {
    breadcrumbs = breadcrumbs.slice(breadcrumbs.length - MAX_BREADCRUMBS);
  }
}

export function recordToolStart(action: string): void {
  recordBreadcrumb({ kind: 'tool_start', action });
}

export function recordToolSuccess(action: string, durationMs?: number): void {
  recordBreadcrumb({ kind: 'tool_success', action, status: 200, durationMs });
}

export function reportLayoutSwitched(
  target: 'rail' | 'chat',
  from: string,
  to: string,
  snapshotOverrides?: Partial<StudioStateSnapshot>
): void {
  const action = `${target}:${from}_to_${to}`;
  recordBreadcrumb({ kind: 'layout_switch', action });
  reportClientEvent({
    kind: 'layout_switched',
    severity: 'info',
    action,
    message: `Switched ${target} layout from ${from} to ${to}`,
    stateSnapshotOverrides: snapshotOverrides,
    immediate: true,
  });
}

function trySendBeacon(body: string): boolean {
  try {
    if (
      typeof navigator !== 'undefined' &&
      typeof navigator.sendBeacon === 'function' &&
      utf8ByteLength(body) <= MAX_PAYLOAD_BYTES
    ) {
      const blob = new Blob([body], { type: 'application/json' });
      return navigator.sendBeacon(TELEMETRY_ENDPOINT, blob);
    }
  } catch {
    // Ignore sendBeacon errors
  }
  return false;
}

function requeueItems(items: QueuedTelemetryItem[]): void {
  const retryable = items
    .filter(item => item.retries < MAX_SEND_RETRIES)
    .map(item => ({ payload: item.payload, retries: item.retries + 1 }));
  if (retryable.length === 0) return;
  eventQueue = [...retryable, ...eventQueue].slice(0, MAX_QUEUE_SIZE);
}

export function flushTelemetry(): void {
  if (eventQueue.length === 0) return;

  const batchItems = eventQueue.splice(0, MAX_QUEUE_SIZE);
  const batch = batchItems.map(item => item.payload);
  let body: string;
  try {
    body = JSON.stringify({ events: batch });
  } catch {
    return;
  }

  if (utf8ByteLength(body) > MAX_PAYLOAD_BYTES) {
    // Drop optional breadcrumbs/stack to fit within 32 KiB limit
    const compact = batch.map(({ breadcrumbs: _b, stack: _s, ...rest }) => rest);
    try {
      body = JSON.stringify({ events: compact });
    } catch {
      return;
    }
    if (utf8ByteLength(body) > MAX_PAYLOAD_BYTES) {
      return;
    }
  }

  try {
    if (typeof fetch === 'function') {
      void fetch(TELEMETRY_ENDPOINT, {
        method: 'POST',
        keepalive: true,
        credentials: 'same-origin',
        headers: { 'Content-Type': 'application/json' },
        body,
      }).catch(() => {
        // Transport rejection ONLY (never HTTP 4xx/5xx): fall back to sendBeacon,
        // otherwise re-queue with bounded retry count.
        if (!trySendBeacon(body)) {
          requeueItems(batchItems);
        }
      });
      return;
    }
  } catch {
    // Fall through to sendBeacon / bounded retry
  }

  if (!trySendBeacon(body)) {
    requeueItems(batchItems);
  }
}

export function reportClientEvent(input: {
  kind: TelemetryKind;
  severity?: TelemetrySeverity;
  action?: string;
  httpStatus?: number;
  message: string;
  stack?: string;
  stateSnapshotOverrides?: Partial<StudioStateSnapshot>;
  immediate?: boolean;
}): void {
  try {
    const message = sanitizeClientString(input.message, MAX_MESSAGE_LEN).trim();
    if (!message) return;

    const action = input.action ? sanitizeClientString(input.action, 64) : undefined;
    const isUxEvent = input.kind === 'layout_switched';
    const dedupeKey = `${input.kind}|${action ?? ''}|${message.slice(0, 120)}`;
    if (!shouldEmitForKey(dedupeKey, isUxEvent)) {
      return;
    }

    const baseSnapshot = readSnapshot();
    const stateSnapshot =
      baseSnapshot || input.stateSnapshotOverrides
        ? { ...baseSnapshot, ...input.stateSnapshotOverrides }
        : undefined;
    const route = safeCurrentRoute();
    const event: ClientTelemetryEventPayload = {
      kind: input.kind,
      severity: input.severity ?? 'error',
      message,
      sessionId,
      ...(action ? { action } : {}),
      ...(typeof input.httpStatus === 'number' && input.httpStatus >= 100 && input.httpStatus <= 599
        ? { httpStatus: Math.trunc(input.httpStatus) }
        : {}),
      ...(input.stack ? { stack: sanitizeClientString(input.stack, MAX_STACK_LEN) } : {}),
      ...(breadcrumbs.length > 0 ? { breadcrumbs: [...breadcrumbs] } : {}),
      ...(stateSnapshot ? { stateSnapshot } : {}),
      ...(stateSnapshot?.documentId ? { documentId: sanitizeClientString(stateSnapshot.documentId, 128) } : {}),
      ...(route ? { route } : {}),
    };

    eventQueue.push({ payload: event, retries: 0 });
    if (eventQueue.length >= MAX_QUEUE_SIZE || input.immediate !== false) {
      flushTelemetry();
    }
  } catch {
    // Telemetry must never break the app
  }
}

export function reportReactCrash(
  error: Error,
  componentStack?: string | null,
  scope?: string
): void {
  const stackParts = [error.stack, componentStack].filter(Boolean).join('\n');
  reportClientEvent({
    kind: 'react_crash',
    severity: 'error',
    action: scope ? `boundary:${scope}` : 'boundary',
    message: error.message || error.name || 'React render crash',
    stack: stackParts || undefined,
    immediate: true,
  });
}

export function reportToolError(input: {
  action: string;
  httpStatus?: number;
  requestId?: string;
  durationMs?: number;
  message: string;
}): void {
  recordBreadcrumb({
    kind: 'tool_error',
    action: input.action,
    status: input.httpStatus,
    durationMs: input.durationMs,
    meta: input.requestId ? { requestId: input.requestId } : undefined,
  });
  reportClientEvent({
    kind: 'tool_error',
    severity: 'error',
    action: input.action,
    httpStatus: input.httpStatus,
    message: input.message,
    immediate: true,
  });
}

export function initGlobalClientTelemetry(): () => void {
  if (globalListenersInstalled || typeof window === 'undefined') {
    return cleanupListeners ?? (() => {});
  }
  globalListenersInstalled = true;

  const onWindowError = (event: ErrorEvent) => {
    const msg = event.message || event.error?.message || '';
    if (!msg || NOISE_ERROR_RE.test(msg)) return;
    reportClientEvent({
      kind: 'window_error',
      severity: 'error',
      message: msg,
      stack: event.error instanceof Error ? event.error.stack : undefined,
      immediate: true,
    });
  };

  const onUnhandledRejection = (event: PromiseRejectionEvent) => {
    const reason = event.reason;
    const msg =
      reason instanceof Error
        ? reason.message || reason.name
        : typeof reason === 'string'
          ? reason
          : 'Unhandled promise rejection';
    if (!msg || NOISE_ERROR_RE.test(msg)) return;
    reportClientEvent({
      kind: 'unhandled_rejection',
      severity: 'error',
      message: msg,
      stack: reason instanceof Error ? reason.stack : undefined,
      immediate: true,
    });
  };

  const onVisibilityChange = () => {
    if (document.visibilityState === 'hidden') {
      flushTelemetry();
    }
  };

  const onPageHide = () => {
    flushTelemetry();
  };

  window.addEventListener('error', onWindowError);
  window.addEventListener('unhandledrejection', onUnhandledRejection);
  document.addEventListener('visibilitychange', onVisibilityChange);
  window.addEventListener('pagehide', onPageHide);

  cleanupListeners = () => {
    window.removeEventListener('error', onWindowError);
    window.removeEventListener('unhandledrejection', onUnhandledRejection);
    document.removeEventListener('visibilitychange', onVisibilityChange);
    window.removeEventListener('pagehide', onPageHide);
    globalListenersInstalled = false;
    cleanupListeners = null;
  };

  return cleanupListeners;
}

export function getBreadcrumbsForTest(): TelemetryBreadcrumb[] {
  return [...breadcrumbs];
}

export function __resetTelemetryForTests(): void {
  cleanupListeners?.();
  sessionId = createSessionId();
  breadcrumbs = [];
  eventQueue = [];
  fingerprintCounts = new Map();
  sessionEmittedCount = 0;
  sessionUxEmittedCount = 0;
  snapshotProvider = null;
  globalListenersInstalled = false;
}
