/**
 * Pure Functional Core for secret, credential, data URI, blob URL, and PII redaction.
 * Zero imports from logger or feature modules to prevent circular dependencies.
 */

export const DEFAULT_LOG_REDACT_MAX_LEN = 16_384;

export const TPK_API_KEY_RE = /\btpk_[A-Za-z0-9_-]{8,}\b/g;

export const DATA_SVG_URI_RE =
  /data:image\/svg\+xml(?:;[a-z0-9.=+-]+)*,(?:\s*<svg[\s\S]*?(?:<\/svg>|$)|\s*%3[cC]svg[\s\S]*?(?:%3[cC](?:%2[fF]|\/)svg%3[eE]|["')\s]|$)|[A-Za-z0-9+/=_%.,:~-]+)/gi;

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
    const token = closers[i]!;
    const idx = lower.indexOf(token, from);
    if (idx !== -1 && (bestIdx === -1 || idx < bestIdx)) {
      bestIdx = idx;
      bestLen = token.length;
    }
  }
  return bestIdx === -1 ? null : { idx: bestIdx, len: bestLen };
}

/**
 * Deterministic linear O(n) scanner for `data:image/svg+xml` URIs.
 * Handles raw `<svg>`, percent-encoded `%3Csvg` (including literal spaces/quotes),
 * XML prologs, base64 payloads, and pre-truncated inputs without backtracking.
 */
export function redactSvgDataUris(input: string): string {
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

export const DATA_URI_RE =
  /data:[a-z0-9.+-]+\/[a-z0-9.+-]+(?:;[a-z0-9.=+-]+)*,[A-Za-z0-9+/=_%.,:~-]+/gi;

export const BLOB_URL_RE = /blob:(?:https?:\/\/|null\/)[^\s"'<>)]+/gi;

export const URL_CREDS_RE = /(https?:\/\/)([^/\s:@]+):([^/\s@]+)@/gi;

export const BEARER_TOKEN_RE = /\bBearer\s+[A-Za-z0-9._~+/=-]{8,}/gi;

export const JWT_RE = /\beyJ[A-Za-z0-9_-]*\.[A-Za-z0-9_-]*\.[A-Za-z0-9_-]*/g;

export const PROVIDER_PREFIX_KEY_RE =
  /\b(sk_live|sk_test|pk_live|pk_test|rk_live|rk_test|whsec|ghp|gho|ghu|ghs|ghr|github_pat|polar_oat|fal_sk|re|r8|gsk|hf)_[A-Za-z0-9_:-]+/g;

export const SK_DASH_KEY_RE = /\bsk-[A-Za-z0-9_-]{8,}/g;

export const AWS_KEY_RE = /\bAKIA[0-9A-Z]{16}\b/g;

export const GOOGLE_API_KEY_RE = /\bAIza[0-9A-Za-z_-]{35}\b/g;

export const ALWAYS_SENSITIVE_KV_RE =
  /\b(token|access_token|refresh_token|id_token|client_secret|api_secret|secret|password|passwd|pwd|api_key|apikey|x-api-key|x-canary-token|x-proxy-secret)=(?!\[REDACTED(?:_[A-Z_]+)?\](?=$|[&\s|;\n]))([^&\s|;\n]+)/gi;

// Query-only params scoped strictly to ? / & so prose like `code=INVALID_TIER` is untouched
export const QUERY_ONLY_SENSITIVE_PARAM_RE =
  /([?&](?:code|state|sig|signature|auth|key|session|sessionid|jwt)=)(?!\[REDACTED(?:_[A-Z_]+)?\](?=$|[&\s|;\n#]))([^&\s|;\n#]+)/gi;

export const EMAIL_RE = /\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b/g;

// Quoted & escaped JSON / JS object secrets (lifted from telemetry-redactor.util.ts)
export const ESCAPED_JSON_SECRET_RE =
  /(\\"[A-Za-z0-9_.-]*(?:cookie|password|passwd|pwd|secret|token|api[_-]?key|authorization|session(?:id)?)\\"\s*:\s*\\")(?!\[REDACTED(?:_[A-Z_]+)?\]\\")(?:[^"\\\r\n]|\\[^"])*(\\")/gi;

export const DOUBLE_QUOTED_JSON_SECRET_RE =
  /("[A-Za-z0-9_.-]*(?:cookie|password|passwd|pwd|secret|token|api[_-]?key|authorization|session(?:id)?)"\s*:\s*")(?!\[REDACTED(?:_[A-Z_]+)?\]")(?:[^"\\\r\n]|\\.)*(")/gi;

export const SINGLE_QUOTED_OBJ_SECRET_RE =
  /('[A-Za-z0-9_.-]*(?:cookie|password|passwd|pwd|secret|token|api[_-]?key|authorization|session(?:id)?)'\s*:\s*')(?!\[REDACTED(?:_[A-Z_]+)?\]')(?:[^'\\\r\n]|\\.)*(')/gi;

// Sensitive HTTP header values (quoted or unquoted)
export const QUOTED_SENSITIVE_HEADER_RE =
  /\b(authorization|proxy-authorization|x-canary-token|x-api-key|x-proxy-secret)\s*:\s*"(?!(?:Bearer\s+)?\[REDACTED(?:_[A-Z_]+)?\]")(?:[^"\\\r\n]|\\.)*"/gi;

export const UNQUOTED_SENSITIVE_HEADER_RE =
  /\b(authorization|proxy-authorization|x-canary-token|x-api-key|x-proxy-secret)\s*:\s*(?!"|(?:Bearer\s+)?\[REDACTED(?:_[A-Z_]+)?\]\s*(?=$|[|;,\n]))[^\s|;,\n][^|;,\n]*/gi;

export const QUOTED_COOKIE_HEADER_RE =
  /\b(set-cookie|cookie)\s*:\s*"(?!\[REDACTED(?:_[A-Z_]+)?\]")(?:[^"\\\r\n]|\\.)*"/gi;

export const UNQUOTED_COOKIE_HEADER_RE =
  /\b(set-cookie|cookie)\s*:\s*(?!"|\[REDACTED(?:_[A-Z_]+)?\]\s*(?=$|[|\n]))[^\s|\n][^|\n]*/gi;

export interface RedactSecretOptions {
  maxLen?: number;
  preserveNewlines?: boolean;
  stripControl?: boolean;
  redactEmails?: boolean;
}

/**
 * Strips ASCII control characters without control-regex lint suppressions.
 */
export function stripControlChars(
  input: string,
  preserveNewlines: boolean = false
): string {
  let out = '';
  for (let i = 0; i < input.length; i += 1) {
    const code = input.charCodeAt(i);
    if (code === 13 && input.charCodeAt(i + 1) === 10) {
      continue;
    }
    if (preserveNewlines && (code === 10 || code === 13)) {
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
 * Truncates raw input BEFORE running any regex so adversarial inputs cannot trigger ReDoS.
 */
export function redactSecretString(
  input: unknown,
  options: RedactSecretOptions = {}
): string {
  if (input === null || input === undefined) {
    return '';
  }

  const limit =
    typeof options.maxLen === 'number' &&
    Number.isFinite(options.maxLen) &&
    options.maxLen > 0
      ? Math.floor(options.maxLen)
      : DEFAULT_LOG_REDACT_MAX_LEN;

  // Truncate raw input FIRST (ReDoS guard)
  let text = String(input);
  if (text.length > limit) {
    text = text.slice(0, limit);
  }

  if (options.stripControl) {
    text = stripControlChars(text, Boolean(options.preserveNewlines));
  }

  // Inline SVG / generic data URIs and blob URLs
  text = redactSvgDataUris(text);
  text = text.replace(DATA_URI_RE, '[REDACTED_DATA_URI]');
  text = text.replace(BLOB_URL_RE, '[REDACTED_BLOB_URL]');

  // URL credentials (https://user:pass@host)
  text = text.replace(URL_CREDS_RE, '$1[REDACTED]@');

  // Known API keys & JWTs run BEFORE generic Bearer/header scrubbers so
  // specific placeholders like [REDACTED_API_KEY] and [REDACTED_JWT] are preserved.
  text = text.replace(TPK_API_KEY_RE, '[REDACTED_API_KEY]');
  text = text.replace(PROVIDER_PREFIX_KEY_RE, '$1_[REDACTED]');
  text = text.replace(SK_DASH_KEY_RE, 'sk-[REDACTED]');
  text = text.replace(AWS_KEY_RE, 'AKIA[REDACTED]');
  text = text.replace(GOOGLE_API_KEY_RE, 'AIza[REDACTED]');
  text = text.replace(JWT_RE, '[REDACTED_JWT]');

  // Escaped JSON, double-quoted JSON, and single-quoted object secrets
  text = text.replace(ESCAPED_JSON_SECRET_RE, '$1[REDACTED]$2');
  text = text.replace(DOUBLE_QUOTED_JSON_SECRET_RE, '$1[REDACTED]$2');
  text = text.replace(SINGLE_QUOTED_OBJ_SECRET_RE, '$1[REDACTED]$2');

  // Sensitive HTTP header values (quoted or unquoted)
  text = text.replace(QUOTED_SENSITIVE_HEADER_RE, '$1: "[REDACTED]"');
  text = text.replace(UNQUOTED_SENSITIVE_HEADER_RE, '$1: [REDACTED]');
  text = text.replace(QUOTED_COOKIE_HEADER_RE, '$1: "[REDACTED]"');
  text = text.replace(UNQUOTED_COOKIE_HEADER_RE, '$1: [REDACTED]');

  // Remaining opaque Bearer tokens (require >=8 chars so prose is preserved)
  text = text.replace(BEARER_TOKEN_RE, 'Bearer [REDACTED]');

  // Sensitive key=value pairs and ? / & scoped query parameters
  text = text.replace(ALWAYS_SENSITIVE_KV_RE, '$1=[REDACTED]');
  text = text.replace(QUERY_ONLY_SENSITIVE_PARAM_RE, '$1[REDACTED]');

  // Optional email scrubbing (fast '@' pre-check prevents unnecessary scans)
  if (options.redactEmails !== false && text.includes('@')) {
    text = text.replace(EMAIL_RE, '[REDACTED_EMAIL]');
  }

  if (text.length > limit) {
    return text.slice(0, limit);
  }
  return text;
}

/**
 * Recursively redacts secrets across arbitrary JS values while guarding against cycles.
 */
export function redactSecretsInValue(
  value: unknown,
  options: RedactSecretOptions = {},
  seen: WeakSet<object> = new WeakSet()
): unknown {
  if (typeof value === 'string') {
    return redactSecretString(value, options);
  }
  if (value === null || typeof value !== 'object') {
    return value;
  }
  if (
    value instanceof Date ||
    value instanceof RegExp ||
    Buffer.isBuffer(value)
  ) {
    return value;
  }
  if (seen.has(value)) {
    return '[Circular]';
  }
  seen.add(value);
  if (Array.isArray(value)) {
    return value.map(item => redactSecretsInValue(item, options, seen));
  }
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
    out[k] = redactSecretsInValue(v, options, seen);
  }
  return out;
}
