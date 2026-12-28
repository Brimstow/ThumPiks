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
const MAX_FAULT_QUEUE_SIZE = 10;
const MAX_UX_QUEUE_SIZE = 10;
const MAX_SESSION_EVENTS = 25;
const MAX_SESSION_UX_EVENTS = 10;
const MAX_PAYLOAD_BYTES = 32_768;
const MAX_SEND_RETRIES = 2;
const MAX_STRING_LEN = 200;

type TelemetryQueueKind = 'fault' | 'ux';

interface QueuedTelemetryItem {
  payload: ClientTelemetryEventPayload;
  retries: number;
}
const MAX_MESSAGE_LEN = 2000;
const MAX_STACK_LEN = 8000;

// Cross-package DRY exception: browser bundle cannot import backend
// `src/utils/secret-redactor.util.ts` directly. Keep these patterns & scanner aligned.
const SVG_HEADER_PREFIX = 'data:image/svg+xml';
const SVG_HEADER_WINDOW = 128;
const SVG_DATA_HEADER_RE =
  /^data:image\/svg\+xml(?:;[a-z0-9.+-]+(?:=[a-z0-9.+-]+)?){0,4}$/i;

function isBase64PayloadChar(code: number): boolean {
  return (
    (code >= 65 && code <= 90) ||
    (code >= 97 && code <= 122) ||
    (code >= 48 && code <= 57) ||
    code === 43 || // +
    code === 47 || // /
    code === 61 || // =
    code === 95 || // _
    code === 37 || // %
    code === 46 || // .
    code === 44 || // ,
    code === 58 || // :
    code === 126 || // ~
    code === 45 // -
  );
}

function findEarliestSvgClose(
  lower: string,
  from: number,
  closers: readonly string[]
): { idx: number; len: number } | null {
  let bestIdx = -1;
  let bestLen = 0;
  for (let i = 0; i < closers.length; i += 1) {
    const token = closers[i];
    const idx = lower.indexOf(token, from);
    if (idx !== -1 && (bestIdx === -1 || idx < bestIdx)) {
      bestIdx = idx;
      bestLen = token.length;
    }
  }
  return bestIdx === -1 ? null : { idx: bestIdx, len: bestLen };
}

function redactSvgDataUris(input: string): string {
  const lower = input.toLowerCase();
  let pos = 0;
  let matchIdx = lower.indexOf(SVG_HEADER_PREFIX, pos);
  if (matchIdx === -1) {
    return input;
  }

  let out = '';
  while (matchIdx !== -1) {
    const commaIdx = lower.indexOf(',', matchIdx);
    if (commaIdx === -1) {
      break;
    }
    if (commaIdx - matchIdx > SVG_HEADER_WINDOW) {
      out += input.slice(pos, matchIdx + SVG_HEADER_PREFIX.length);
      pos = matchIdx + SVG_HEADER_PREFIX.length;
      matchIdx = lower.indexOf(SVG_HEADER_PREFIX, pos);
      continue;
    }

    const header = lower.slice(matchIdx, commaIdx);
    if (!SVG_DATA_HEADER_RE.test(header)) {
      out += input.slice(pos, matchIdx + SVG_HEADER_PREFIX.length);
      pos = matchIdx + SVG_HEADER_PREFIX.length;
      matchIdx = lower.indexOf(SVG_HEADER_PREFIX, pos);
      continue;
    }

    out += input.slice(pos, matchIdx);
    let cursor = commaIdx + 1;

    while (
      cursor < input.length &&
      (input.charCodeAt(cursor) === 32 ||
        input.charCodeAt(cursor) === 9 ||
        input.charCodeAt(cursor) === 10 ||
        input.charCodeAt(cursor) === 13)
    ) {
      cursor += 1;
    }

    let end = cursor;
    if (header.includes(';base64')) {
      while (end < input.length && isBase64PayloadChar(input.charCodeAt(end))) {
        end += 1;
      }
    } else if (lower.startsWith('<svg', cursor)) {
      const closeIdx = lower.indexOf('</svg>', cursor);
      end = closeIdx === -1 ? input.length : closeIdx + '</svg>'.length;
    } else if (lower.startsWith('%3csvg', cursor)) {
      const close = findEarliestSvgClose(lower, cursor, [
        '%3c%2fsvg%3e',
        '%3c/svg%3e',
      ]);
      end = close ? close.idx + close.len : input.length;
    } else {
      const nlIdx = lower.indexOf('\n', cursor);
      const svgIdx = lower.indexOf('<svg', cursor);
      if (svgIdx !== -1 && (nlIdx === -1 || svgIdx < nlIdx)) {
        const closeIdx = lower.indexOf('</svg>', cursor);
        end = closeIdx === -1 ? input.length : closeIdx + '</svg>'.length;
      } else {
        const close = findEarliestSvgClose(lower, cursor, [
          '</svg>',
          '%3c%2fsvg%3e',
          '%3c/svg%3e',
        ]);
        if (close) {
          end = close.idx + close.len;
        } else if (
          lower.startsWith('<', cursor) ||
          lower.startsWith('%3c', cursor)
        ) {
          end = nlIdx === -1 ? input.length : nlIdx;
        } else {
          while (
            end < input.length &&
            isBase64PayloadChar(input.charCodeAt(end))
          ) {
            end += 1;
          }
        }
      }
    }

    out += '[REDACTED_DATA_URI]';
    pos = end;
    matchIdx = lower.indexOf(SVG_HEADER_PREFIX, pos);
  }

  out += input.slice(pos);
  return out;
}

const DATA_URI_RE =
  /data:[a-z0-9.+-]+\/[a-z0-9.+-]+(?:;[a-z0-9.=+-]+)*,[A-Za-z0-9+/=_%.,:~-]+/gi;
const BLOB_URL_RE = /blob:(?:https?:\/\/|null\/)[^\s"'<>)]+/gi;
const URL_CREDS_RE = /(https?:\/\/)([^/\s:@]+):([^/\s@]+)@/gi;
const TPK_API_KEY_RE = /\btpk_[A-Za-z0-9_-]{8,}\b/g;
const PROVIDER_PREFIX_KEY_RE =
  /\b(sk_live|sk_test|pk_live|pk_test|rk_live|rk_test|whsec|ghp|gho|ghu|ghs|ghr|github_pat|polar_oat|fal_sk|re|r8|gsk|hf)_[A-Za-z0-9_:-]+/g;
const SK_DASH_KEY_RE = /\bsk-[A-Za-z0-9_-]{8,}/g;
const AWS_KEY_RE = /\bAKIA[0-9A-Z]{16}\b/g;
const GOOGLE_API_KEY_RE = /\bAIza[0-9A-Za-z_-]{35}\b/g;
const JWT_RE = /\beyJ[A-Za-z0-9_-]*\.[A-Za-z0-9_-]*\.[A-Za-z0-9_-]*/g;
const ESCAPED_JSON_SECRET_RE =
  /(\\"[A-Za-z0-9_.-]*(?:cookie|password|passwd|pwd|secret|token|api[_-]?key|authorization|session(?:id)?)\\"\s*:\s*\\")(?!\[REDACTED(?:_[A-Z_]+)?\]\\")(?:[^"\\\r\n]|\\[^"])*(\\")/gi;
const DOUBLE_QUOTED_JSON_SECRET_RE =
  /("[A-Za-z0-9_.-]*(?:cookie|password|passwd|pwd|secret|token|api[_-]?key|authorization|session(?:id)?)"\s*:\s*")(?!\[REDACTED(?:_[A-Z_]+)?\]")(?:[^"\\\r\n]|\\.)*(")/gi;
const SINGLE_QUOTED_OBJ_SECRET_RE =
  /('[A-Za-z0-9_.-]*(?:cookie|password|passwd|pwd|secret|token|api[_-]?key|authorization|session(?:id)?)'\s*:\s*')(?!\[REDACTED(?:_[A-Z_]+)?\]')(?:[^'\\\r\n]|\\.)*(')/gi;
const QUOTED_SENSITIVE_HEADER_RE =
  /\b(authorization|proxy-authorization|x-canary-token|x-api-key|x-proxy-secret)\s*:\s*"(?!(?:Bearer\s+)?\[REDACTED(?:_[A-Z_]+)?\]")(?:[^"\\\r\n]|\\.)*"/gi;
const UNQUOTED_SENSITIVE_HEADER_RE =
  /\b(authorization|proxy-authorization|x-canary-token|x-api-key|x-proxy-secret)\s*:\s*(?!"|(?:Bearer\s+)?\[REDACTED(?:_[A-Z_]+)?\]\s*(?=$|[|;,\n]))[^\s|;,\n][^|;,\n]*/gi;
const QUOTED_COOKIE_HEADER_RE =
  /\b(set-cookie|cookie)\s*:\s*"(?!\[REDACTED(?:_[A-Z_]+)?\]")(?:[^"\\\r\n]|\\.)*"/gi;
const UNQUOTED_COOKIE_HEADER_RE =
  /\b(set-cookie|cookie)\s*:\s*(?!"|\[REDACTED(?:_[A-Z_]+)?\]\s*(?=$|[|\n]))[^\s|\n][^|\n]*/gi;
const BEARER_TOKEN_RE = /\bBearer\s+[A-Za-z0-9._~+/=-]{8,}/gi;
const ALWAYS_SENSITIVE_KV_RE =
  /\b(token|access_token|refresh_token|id_token|client_secret|api_secret|secret|password|passwd|pwd|api_key|apikey|x-api-key|x-canary-token|x-proxy-secret)=(?!\[REDACTED(?:_[A-Z_]+)?\](?=$|[&\s|;\n]))([^&\s|;\n]+)/gi;
const QUERY_ONLY_SENSITIVE_PARAM_RE =
  /([?&](?:code|state|sig|signature|auth|key|session|sessionid|jwt)=)(?!\[REDACTED(?:_[A-Z_]+)?\](?=$|[&\s|;\n#]))([^&\s|;\n#]+)/gi;
const EMAIL_RE = /\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b/g;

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
let faultQueue: QueuedTelemetryItem[] = [];
let uxQueue: QueuedTelemetryItem[] = [];
let fingerprintCounts = new Map<string, number>();
let sessionEmittedCount = 0;
let sessionUxEmittedCount = 0;
let snapshotProvider: (() => StudioStateSnapshot | null) | null = null;
let globalListenersInstalled = false;
let cleanupListeners: (() => void) | null = null;

function sanitizeClientString(raw: unknown, maxLen: number = MAX_STRING_LEN): string {
  if (raw === null || raw === undefined) return '';
  // Truncate raw input FIRST (ReDoS guard)
  let text = String(raw);
  if (text.length > maxLen) {
    text = text.slice(0, maxLen);
  }
  text = redactSvgDataUris(text);
  text = text.replace(DATA_URI_RE, '[REDACTED_DATA_URI]');
  text = text.replace(BLOB_URL_RE, '[REDACTED_BLOB_URL]');
  text = text.replace(URL_CREDS_RE, '$1[REDACTED]@');
  text = text.replace(TPK_API_KEY_RE, '[REDACTED_API_KEY]');
  text = text.replace(PROVIDER_PREFIX_KEY_RE, '$1_[REDACTED]');
  text = text.replace(SK_DASH_KEY_RE, 'sk-[REDACTED]');
  text = text.replace(AWS_KEY_RE, 'AKIA[REDACTED]');
  text = text.replace(GOOGLE_API_KEY_RE, 'AIza[REDACTED]');
  text = text.replace(JWT_RE, '[REDACTED_JWT]');
  text = text.replace(ESCAPED_JSON_SECRET_RE, '$1[REDACTED]$2');
  text = text.replace(DOUBLE_QUOTED_JSON_SECRET_RE, '$1[REDACTED]$2');
  text = text.replace(SINGLE_QUOTED_OBJ_SECRET_RE, '$1[REDACTED]$2');
  text = text.replace(QUOTED_SENSITIVE_HEADER_RE, '$1: "[REDACTED]"');
  text = text.replace(UNQUOTED_SENSITIVE_HEADER_RE, '$1: [REDACTED]');
  text = text.replace(QUOTED_COOKIE_HEADER_RE, '$1: "[REDACTED]"');
  text = text.replace(UNQUOTED_COOKIE_HEADER_RE, '$1: [REDACTED]');
  text = text.replace(BEARER_TOKEN_RE, 'Bearer [REDACTED]');
  text = text.replace(ALWAYS_SENSITIVE_KV_RE, '$1=[REDACTED]');
  text = text.replace(QUERY_ONLY_SENSITIVE_PARAM_RE, '$1[REDACTED]');
  if (text.includes('@')) {
    text = text.replace(EMAIL_RE, '[REDACTED_EMAIL]');
  }
  return text.length > maxLen ? text.slice(0, maxLen) : text;
}

function sanitizeStateSnapshot(
  snapshot?: StudioStateSnapshot
): StudioStateSnapshot | undefined {
  if (!snapshot) return undefined;
  const sanitized: StudioStateSnapshot = { ...snapshot };
  if (typeof sanitized.documentId === 'string') {
    sanitized.documentId = sanitizeClientString(sanitized.documentId, 128);
  }
  if (typeof sanitized.activeTool === 'string') {
    sanitized.activeTool = sanitizeClientString(sanitized.activeTool, 64);
  }
  if (typeof sanitized.buildSha === 'string') {
    sanitized.buildSha = sanitizeClientString(sanitized.buildSha, 64);
  }
  return sanitized;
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

function faultPriority(kind: TelemetryKind): number {
  if (kind === 'react_crash') return 3;
  if (kind === 'window_error' || kind === 'unhandled_rejection') return 2;
  return 1;
}

function enqueueItem(
  queueKind: TelemetryQueueKind,
  item: QueuedTelemetryItem
): void {
  if (queueKind === 'ux') {
    uxQueue.push(item);
    if (uxQueue.length > MAX_UX_QUEUE_SIZE) {
      uxQueue.shift();
    }
    return;
  }

  if (faultQueue.length < MAX_FAULT_QUEUE_SIZE) {
    faultQueue.push(item);
    return;
  }

  const incomingRank = faultPriority(item.payload.kind);
  let lowestIdx = 0;
  let lowestRank = faultPriority(faultQueue[0].payload.kind);
  for (let i = 1; i < faultQueue.length; i += 1) {
    const rank = faultPriority(faultQueue[i].payload.kind);
    if (rank < lowestRank) {
      lowestRank = rank;
      lowestIdx = i;
    }
  }
  if (incomingRank >= lowestRank) {
    faultQueue.splice(lowestIdx, 1);
    faultQueue.push(item);
  }
}

function requeueItems(
  queueKind: TelemetryQueueKind,
  items: QueuedTelemetryItem[]
): void {
  const retryable = items
    .filter(item => item.retries < MAX_SEND_RETRIES)
    .map(item => ({ payload: item.payload, retries: item.retries + 1 }));
  if (retryable.length === 0) return;

  if (queueKind === 'ux') {
    const merged = [...retryable, ...uxQueue];
    uxQueue =
      merged.length > MAX_UX_QUEUE_SIZE
        ? merged.slice(merged.length - MAX_UX_QUEUE_SIZE)
        : merged;
    return;
  }

  const combined = [...retryable, ...faultQueue];
  while (combined.length > MAX_FAULT_QUEUE_SIZE) {
    let lowestIdx = 0;
    let lowestRank = faultPriority(combined[0].payload.kind);
    for (let i = 1; i < combined.length; i += 1) {
      const rank = faultPriority(combined[i].payload.kind);
      if (rank < lowestRank) {
        lowestRank = rank;
        lowestIdx = i;
      }
    }
    combined.splice(lowestIdx, 1);
  }
  faultQueue = combined;
}

function serializeQueueBatch(batch: ClientTelemetryEventPayload[]): string | null {
  let body: string;
  try {
    body = JSON.stringify({ events: batch });
  } catch {
    return null;
  }

  if (utf8ByteLength(body) > MAX_PAYLOAD_BYTES) {
    // Drop optional breadcrumbs/stack to fit within 32 KiB limit
    const compact = batch.map(({ breadcrumbs: _b, stack: _s, ...rest }) => rest);
    try {
      body = JSON.stringify({ events: compact });
    } catch {
      return null;
    }
    if (utf8ByteLength(body) > MAX_PAYLOAD_BYTES) {
      return null;
    }
  }
  return body;
}

function flushSingleQueue(
  queueKind: TelemetryQueueKind,
  mode: 'async' | 'beacon' = 'async'
): void {
  const queue = queueKind === 'ux' ? uxQueue : faultQueue;
  if (queue.length === 0) return;

  const limit = queueKind === 'ux' ? MAX_UX_QUEUE_SIZE : MAX_FAULT_QUEUE_SIZE;
  const batchItems = queue.splice(0, limit);
  const body = serializeQueueBatch(batchItems.map(item => item.payload));
  if (!body) return;

  if (mode === 'beacon') {
    if (trySendBeacon(body)) {
      return;
    }
    // Preserve fetch keepalive fallback when sendBeacon is unavailable or returns false (e.g. jsdom)
    try {
      if (typeof fetch === 'function') {
        void fetch(TELEMETRY_ENDPOINT, {
          method: 'POST',
          keepalive: true,
          credentials: 'same-origin',
          headers: { 'Content-Type': 'application/json' },
          body,
        }).catch(() => {
          requeueItems(queueKind, batchItems);
        });
        return;
      }
    } catch {
      // Fall through to bounded retry
    }
    requeueItems(queueKind, batchItems);
    return;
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
        // otherwise re-queue into its own queue with bounded retry count.
        if (!trySendBeacon(body)) {
          requeueItems(queueKind, batchItems);
        }
      });
      return;
    }
  } catch {
    // Fall through to sendBeacon / bounded retry
  }

  if (!trySendBeacon(body)) {
    requeueItems(queueKind, batchItems);
  }
}

export function flushTelemetry(mode: 'async' | 'beacon' = 'async'): void {
  // Always drain faultQueue FIRST so critical crashes are never starved by UX toggles
  flushSingleQueue('fault', mode);
  flushSingleQueue('ux', mode);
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
    const queueKind: TelemetryQueueKind = isUxEvent ? 'ux' : 'fault';
    const dedupeKey = `${input.kind}|${action ?? ''}|${message.slice(0, 120)}`;
    if (!shouldEmitForKey(dedupeKey, isUxEvent)) {
      return;
    }

    const baseSnapshot = readSnapshot();
    const stateSnapshot = sanitizeStateSnapshot(
      baseSnapshot || input.stateSnapshotOverrides
        ? { ...baseSnapshot, ...input.stateSnapshotOverrides }
        : undefined
    );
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

    enqueueItem(queueKind, { payload: event, retries: 0 });
    const currentQueueLen = queueKind === 'ux' ? uxQueue.length : faultQueue.length;
    const maxLen = queueKind === 'ux' ? MAX_UX_QUEUE_SIZE : MAX_FAULT_QUEUE_SIZE;
    if (currentQueueLen >= maxLen || input.immediate !== false) {
      flushSingleQueue(queueKind, 'async');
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
      flushTelemetry('async');
    }
  };

  const onPageHide = () => {
    flushTelemetry('beacon');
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

export function getQueueSizesForTest(): { fault: number; ux: number } {
  return { fault: faultQueue.length, ux: uxQueue.length };
}

export function __resetTelemetryForTests(): void {
  cleanupListeners?.();
  sessionId = createSessionId();
  breadcrumbs = [];
  faultQueue = [];
  uxQueue = [];
  fingerprintCounts = new Map();
  sessionEmittedCount = 0;
  sessionUxEmittedCount = 0;
  snapshotProvider = null;
  globalListenersInstalled = false;
}
