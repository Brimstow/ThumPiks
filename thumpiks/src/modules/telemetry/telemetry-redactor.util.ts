import crypto from 'crypto';

export const MAX_MESSAGE_LEN = 2000;
export const MAX_STACK_LEN = 8000;
export const MAX_STACK_SUMMARY_LEN = 1200;
export const MAX_BREADCRUMB_STR_LEN = 240;
export const MAX_PAYLOAD_BYTES = 32_768;

const SKIP_FRAME_RE =
  /node_modules|chrome-extension:\/\/|moz-extension:\/\/|safari-extension:\/\/|webpack-internal|<anonymous>/i;

function stripControlChars(input: string, preserveNewlines: boolean): string {
  let out = '';
  for (let i = 0; i < input.length; i += 1) {
    const code = input.charCodeAt(i);
    if (preserveNewlines && (code === 10 || code === 13)) {
      if (code === 13 && input.charCodeAt(i + 1) === 10) {
        continue;
      }
      out += '\n';
      continue;
    }
    if (code === 9 || code === 10 || code === 13) {
      out += ' ';
      continue;
    }
    if (code < 32 || code === 127) {
      continue;
    }
    out += input[i];
  }
  return out;
}

/**
 * Truncates BEFORE running regexes so adversarial inputs can never trigger ReDoS.
 * Strips control characters, data URIs, credentials, tokens, cookies, API keys, and emails.
 */
export function redactTelemetryString(
  input: unknown,
  maxLen: number = MAX_MESSAGE_LEN,
  options: { preserveNewlines?: boolean } = {}
): string {
  if (input === null || input === undefined) {
    return '';
  }

  const limit =
    Number.isFinite(maxLen) && maxLen > 0
      ? Math.floor(maxLen)
      : MAX_MESSAGE_LEN;

  // Truncate raw input FIRST (ReDoS guard)
  let text = String(input);
  if (text.length > limit) {
    text = text.slice(0, limit);
  }

  // Strip ASCII control characters without control-regex lint suppressions
  text = stripControlChars(text, Boolean(options.preserveNewlines));

  // Inline base64 / data URIs (never persist image blobs)
  text = text.replace(
    /data:[a-z0-9.+-]+\/[a-z0-9.+-]+(?:;[a-z0-9.=+-]+)*,[A-Za-z0-9+/=_\s-]+/gi,
    '[REDACTED_DATA_URI]'
  );

  // URL credentials (https://user:pass@host)
  text = text.replace(
    /(https?:\/\/)([^/\s:@]+):([^/\s@]+)@/gi,
    '$1[REDACTED]@'
  );

  // Escaped JSON secrets (e.g. {\"cookie\":\"sid=SECRET\"}, {\"password\":\"SECRET\"})
  text = text.replace(
    /(\\"[A-Za-z0-9_.-]*(?:cookie|password|passwd|pwd|secret|token|api[_-]?key|authorization|session(?:id)?)\\"\s*:\s*\\")(?!\[REDACTED\])(?:[^"\\\r\n]|\\[^"])*(\\")/gi,
    '$1[REDACTED]$2'
  );

  // Double-quoted JSON secrets (e.g. {"cookie":"sid=SECRET"}, {"password":"SECRET"})
  text = text.replace(
    /("[A-Za-z0-9_.-]*(?:cookie|password|passwd|pwd|secret|token|api[_-]?key|authorization|session(?:id)?)"\s*:\s*")(?!\[REDACTED\])(?:[^"\\\r\n]|\\.)*(")/gi,
    '$1[REDACTED]$2'
  );

  // Single-quoted JS object secrets (e.g. {'password':'SECRET'})
  text = text.replace(
    /('[A-Za-z0-9_.-]*(?:cookie|password|passwd|pwd|secret|token|api[_-]?key|authorization|session(?:id)?)'\s*:\s*')(?!\[REDACTED\])(?:[^'\\\r\n]|\\.)*(')/gi,
    '$1[REDACTED]$2'
  );

  // Sensitive HTTP header values (quoted or unquoted)
  text = text.replace(
    /\b(authorization|proxy-authorization|x-canary-token|x-api-key|x-proxy-secret)\s*:\s*"(?:[^"\\\r\n]|\\.)*"/gi,
    '$1: "[REDACTED]"'
  );
  text = text.replace(
    /\b(authorization|proxy-authorization|x-canary-token|x-api-key|x-proxy-secret)\s*:\s*[^|;,\n]+/gi,
    '$1: [REDACTED]'
  );
  text = text.replace(
    /\b(set-cookie|cookie)\s*:\s*"(?:[^"\\\r\n]|\\.)*"/gi,
    '$1: "[REDACTED]"'
  );
  text = text.replace(
    /\b(set-cookie|cookie)\s*:\s*[^|\n]+/gi,
    '$1: [REDACTED]'
  );

  // Bearer tokens (require >=8 chars so prose like "missing Bearer token" is preserved)
  text = text.replace(
    /\bBearer\s+[A-Za-z0-9._~+/=-]{8,}/gi,
    'Bearer [REDACTED]'
  );

  // JWTs (header.payload.signature)
  text = text.replace(
    /\beyJ[A-Za-z0-9_-]*\.[A-Za-z0-9_-]*\.[A-Za-z0-9_-]*/g,
    '[REDACTED_JWT]'
  );

  // Known API key prefixes (including fal_sk_)
  text = text.replace(
    /\b(sk_live|sk_test|pk_live|pk_test|rk_live|rk_test|whsec|ghp|gho|ghu|ghs|ghr|github_pat|polar_oat|fal_sk|re)_[A-Za-z0-9_:-]+/g,
    '$1_[REDACTED]'
  );
  text = text.replace(/\bsk-[A-Za-z0-9_-]{8,}/g, 'sk-[REDACTED]');
  text = text.replace(/\bAKIA[0-9A-Z]{16}\b/g, 'AKIA[REDACTED]');

  // Email addresses
  text = text.replace(
    /[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g,
    '[REDACTED_EMAIL]'
  );

  // Generic token=/secret=/password=/api_key= params
  text = text.replace(
    /\b(token|access_token|refresh_token|secret|password|api_key|apikey)=([^&\s|;\n]+)/gi,
    '$1=[REDACTED]'
  );

  if (text.length > limit) {
    return text.slice(0, limit);
  }
  return text;
}

/**
 * Extracts and normalizes up to 5 app stack frames:
 * - drops node_modules, browser extensions, webpack-internal, <anonymous>
 * - strips origin/host, Vite chunk hashes, and :line:col jitter
 */
export function normalizeStackSummary(rawStack?: string | null): string | null {
  if (!rawStack || typeof rawStack !== 'string') {
    return null;
  }

  const bounded =
    rawStack.length > MAX_STACK_LEN
      ? rawStack.slice(0, MAX_STACK_LEN)
      : rawStack;
  const lines = bounded.split(/\r?\n/);
  const kept: string[] = [];

  for (const rawLine of lines) {
    const trimmed = rawLine.trim();
    if (!trimmed) continue;

    // Skip stack header lines like "TypeError: ..." when looking for frame entries
    const isFrameLine =
      trimmed.startsWith('at ') ||
      trimmed.includes('@') ||
      /\.(?:m?js|tsx?|jsx?)(?::\d+|$)/i.test(trimmed);
    if (!isFrameLine) continue;

    if (SKIP_FRAME_RE.test(trimmed)) continue;

    let normalized = redactTelemetryString(trimmed, 240);
    // Strip scheme + host
    normalized = normalized.replace(/https?:\/\/[^/\s)]+/gi, '');
    // Strip Vite/Rollup content hash in bundle filenames (e.g. main-CioJFSTC.js -> main.js)
    normalized = normalized.replace(
      /-([A-Za-z0-9_-]{8,})\.(m?js|ts|tsx|jsx)\b/g,
      '.$2'
    );
    // Strip :line:col suffixes
    normalized = normalized.replace(/:\d+(?::\d+)?\b/g, '');
    // Collapse whitespace
    normalized = normalized.replace(/\s+/g, ' ').trim();

    if (normalized) {
      kept.push(normalized);
      if (kept.length >= 5) break;
    }
  }

  if (kept.length === 0) {
    return null;
  }

  const joined = kept.join('\n');
  return joined.length > MAX_STACK_SUMMARY_LEN
    ? joined.slice(0, MAX_STACK_SUMMARY_LEN)
    : joined;
}

/**
 * Canonicalizes a redacted error message for fallback fingerprinting:
 * replaces UUIDs, long hex IDs, and 4+ digit numbers while preserving
 * 3-digit HTTP status codes (e.g., 401, 403, 429, 500, 502, 504).
 */
export function canonicalizeMessageForFingerprint(redactedMsg: string): string {
  return redactedMsg
    .toLowerCase()
    .replace(
      /\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/g,
      '<uuid>'
    )
    .replace(/\b[0-9a-f]{12,}\b/g, '<hex>')
    .replace(/\b\d{4,}\b/g, '<num>')
    .replace(/\s+/g, ' ')
    .trim();
}

/**
 * Computes a deterministic 16-char lowercase SHA-256 hex fingerprint.
 */
export function computeEventFingerprint(params: {
  kind: string;
  action?: string | null;
  message: string;
  stackSummary?: string | null;
}): string {
  const material = params.stackSummary
    ? `stack|${params.kind}|${params.stackSummary}`
    : `msg|${params.kind}|${params.action ?? 'none'}|${canonicalizeMessageForFingerprint(params.message)}`;

  return crypto
    .createHash('sha256')
    .update(material)
    .digest('hex')
    .slice(0, 16);
}

export interface SanitizedBreadcrumb {
  ts: number;
  kind: string;
  action: string;
  status?: number;
  durationMs?: number;
  meta?: Record<string, string | number | boolean>;
}

export function sanitizeBreadcrumbs(
  breadcrumbs: unknown
): SanitizedBreadcrumb[] | undefined {
  if (!Array.isArray(breadcrumbs) || breadcrumbs.length === 0) {
    return undefined;
  }

  return breadcrumbs.slice(0, 25).map(entry => {
    const item = (entry ?? {}) as Record<string, unknown>;
    const sanitized: SanitizedBreadcrumb = {
      ts: typeof item.ts === 'number' && Number.isFinite(item.ts) ? item.ts : 0,
      kind: redactTelemetryString(item.kind, 32),
      action: redactTelemetryString(item.action, 64),
    };
    if (typeof item.status === 'number' && Number.isFinite(item.status)) {
      sanitized.status = Math.trunc(item.status);
    }
    if (
      typeof item.durationMs === 'number' &&
      Number.isFinite(item.durationMs)
    ) {
      sanitized.durationMs = Math.max(0, Math.round(item.durationMs));
    }
    if (
      item.meta &&
      typeof item.meta === 'object' &&
      !Array.isArray(item.meta)
    ) {
      const safeMeta: Record<string, string | number | boolean> = {};
      for (const [k, v] of Object.entries(
        item.meta as Record<string, unknown>
      ).slice(0, 12)) {
        const safeKey = redactTelemetryString(k, 32);
        if (!safeKey) continue;
        if (typeof v === 'string') {
          safeMeta[safeKey] = redactTelemetryString(v, MAX_BREADCRUMB_STR_LEN);
        } else if (typeof v === 'number' && Number.isFinite(v)) {
          safeMeta[safeKey] = v;
        } else if (typeof v === 'boolean') {
          safeMeta[safeKey] = v;
        }
      }
      if (Object.keys(safeMeta).length > 0) {
        sanitized.meta = safeMeta;
      }
    }
    return sanitized;
  });
}

export function sanitizeStateSnapshot(
  snapshot: unknown
): Record<string, unknown> | undefined {
  if (!snapshot || typeof snapshot !== 'object' || Array.isArray(snapshot)) {
    return undefined;
  }
  const s = snapshot as Record<string, unknown>;
  const out: Record<string, unknown> = {};

  if (s.documentId !== undefined) {
    out.documentId =
      s.documentId === null ? null : redactTelemetryString(s.documentId, 128);
  }
  for (const numKey of [
    'layerCount',
    'selectedCount',
    'zoom',
    'canvasWidth',
    'canvasHeight',
    'viewportW',
    'viewportH',
  ]) {
    const val = s[numKey];
    if (typeof val === 'number' && Number.isFinite(val)) {
      out[numKey] = val;
    }
  }
  if (typeof s.isModified === 'boolean') {
    out.isModified = s.isModified;
  }
  if (typeof s.activeTool === 'string') {
    out.activeTool = redactTelemetryString(s.activeTool, 64);
  }
  if (s.editorMode === 'simple' || s.editorMode === 'pro') {
    out.editorMode = s.editorMode;
  }
  if (s.railMode === 'adaptive' || s.railMode === 'classic') {
    out.railMode = s.railMode;
  }
  if (s.chatMode === 'floating' || s.chatMode === 'docked') {
    out.chatMode = s.chatMode;
  }
  if (s.buildSha !== undefined) {
    out.buildSha =
      s.buildSha === null ? null : redactTelemetryString(s.buildSha, 64);
  }
  if (
    s.layerTypes &&
    typeof s.layerTypes === 'object' &&
    !Array.isArray(s.layerTypes)
  ) {
    const safeTypes: Record<string, number> = {};
    for (const [k, v] of Object.entries(
      s.layerTypes as Record<string, unknown>
    ).slice(0, 16)) {
      if (typeof v === 'number' && Number.isFinite(v) && v >= 0) {
        safeTypes[redactTelemetryString(k, 32)] = Math.trunc(v);
      }
    }
    if (Object.keys(safeTypes).length > 0) {
      out.layerTypes = safeTypes;
    }
  }

  return Object.keys(out).length > 0 ? out : undefined;
}
