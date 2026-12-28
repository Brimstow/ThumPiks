/**
 * Pure Functional Core for secret, credential, data URI, blob URL, and PII redaction.
 * Zero imports from logger or feature modules to prevent circular dependencies.
 */

export const DEFAULT_LOG_REDACT_MAX_LEN = 16_384;

const DATA_URI_HEADER_WINDOW = 128;
const DATA_URI_FAST_RE = /data:/i;
const DATA_URI_HEADER_RE =
  /^data:([a-z0-9!#$&^_.+-]+\/[a-z0-9!#$&^_.+-]+)(?:;[a-z0-9.+-]+(?:=[a-z0-9.+-]+)?){0,4}$/i;
const BASE64_CONTINUATION_RE = /^[A-Za-z0-9+/]+={0,2}$/;

const BLOB_URL_FAST_RE = /blob:/i;
const BEARER_FAST_RE = /bearer/i;
const SECRET_TOKEN_FAST_RE =
  /tpk_|_live_|_test_|whsec_|gh[pousr]_|github_pat_|polar_oat_|fal_sk_|re_|r8_|gsk_|hf_|sk-|AKIA|AIza/;

function isAsciiWhitespace(code: number): boolean {
  return code === 32 || code === 9 || code === 10 || code === 13;
}

function isBase64Char(code: number): boolean {
  return (
    (code >= 65 && code <= 90) ||
    (code >= 97 && code <= 122) ||
    (code >= 48 && code <= 57) ||
    code === 43 || // +
    code === 47 || // /
    code === 61 // =
  );
}

function isUnquotedDataUriChar(code: number): boolean {
  return (
    isBase64Char(code) ||
    code === 95 || // _
    code === 37 || // %
    code === 46 || // .
    code === 44 || // ,
    code === 58 || // :
    code === 126 || // ~
    code === 45 // -
  );
}

function findNextNewline(input: string, from: number): number {
  for (let i = from; i < input.length; i += 1) {
    const code = input.charCodeAt(i);
    if (code === 10 || code === 13) {
      return i;
    }
  }
  return -1;
}

function findBlankLine(input: string, from: number): number {
  for (let i = from; i < input.length; i += 1) {
    const code = input.charCodeAt(i);
    if (code === 10 || code === 13) {
      let j = i + 1;
      if (code === 13 && input.charCodeAt(j) === 10) {
        j += 1;
      }
      while (
        j < input.length &&
        (input.charCodeAt(j) === 32 || input.charCodeAt(j) === 9)
      ) {
        j += 1;
      }
      if (
        j < input.length &&
        (input.charCodeAt(j) === 10 || input.charCodeAt(j) === 13)
      ) {
        return i;
      }
    }
  }
  return -1;
}

function createMonotonicFinder(
  haystack: string
): (needle: string, from: number) => number {
  const cache = new Map<string, number>();
  return (needle: string, from: number): number => {
    const cached = cache.get(needle);
    if (cached === -1) {
      return -1;
    }
    if (cached !== undefined && cached >= from) {
      return cached;
    }
    const found = haystack.indexOf(needle, from);
    cache.set(needle, found);
    return found;
  };
}

function findUnescapedChar(
  input: string,
  targetCode: number,
  start: number,
  limit: number = input.length
): number {
  let backslashes = 0;
  for (let i = start; i < limit; i += 1) {
    const code = input.charCodeAt(i);
    if (code === 92 /* '\\' */) {
      backslashes += 1;
      continue;
    }
    if (code === targetCode && backslashes % 2 === 0) {
      return i;
    }
    backslashes = 0;
  }
  return -1;
}

function findJsonEscapedCloser(
  input: string,
  targetCode: number,
  start: number,
  limit: number = input.length
): number {
  let backslashes = 0;
  for (let i = start; i < limit; i += 1) {
    const code = input.charCodeAt(i);
    if (code === 92 /* '\\' */) {
      backslashes += 1;
      continue;
    }
    if (code === targetCode && backslashes === 1) {
      return i - 1;
    }
    backslashes = 0;
  }
  return -1;
}

function isEscapedIndex(input: string, idx: number): boolean {
  let backslashes = 0;
  for (let i = idx - 1; i >= 0 && input.charCodeAt(i) === 92; i -= 1) {
    backslashes += 1;
  }
  return backslashes % 2 === 1;
}

function looksLikeBase64Continuation(token: string): boolean {
  if (!BASE64_CONTINUATION_RE.test(token)) {
    return false;
  }
  if (token.endsWith('=')) {
    return true;
  }
  if (token.length < 4) {
    return false;
  }
  if (token.length >= 24) {
    return true;
  }

  let hasDigitOrSymbol = false;
  let hasUpper = false;
  let hasLower = false;
  let internalUpper = false;

  for (let i = 0; i < token.length; i += 1) {
    const code = token.charCodeAt(i);
    if ((code >= 48 && code <= 57) || code === 43 || code === 47) {
      hasDigitOrSymbol = true;
      break;
    }
    if (code >= 65 && code <= 90) {
      hasUpper = true;
      if (i > 0) {
        internalUpper = true;
      }
    } else if (code >= 97 && code <= 122) {
      hasLower = true;
    }
  }

  if (hasDigitOrSymbol) {
    return true;
  }
  // Mixed case with internal uppercase (e.g. iVBORw0KGgo, AAAANSUhEUgAA)
  // rejects Titlecase English words ("Failed", "Something", "Error", "Invalid")
  if (hasUpper && hasLower && internalUpper) {
    return true;
  }
  // All-uppercase base64 quanta (e.g. AAAA, BBBB, PHN2) — rejects words like ERROR/FAILED
  return hasUpper && !hasLower && token.length % 4 === 0;
}

function consumeForgivingBase64(input: string, start: number): number {
  let end = start;
  while (end < input.length) {
    const chunkStart = end;
    while (end < input.length && isBase64Char(input.charCodeAt(end))) {
      end += 1;
    }
    if (end === chunkStart) {
      break;
    }
    // Padding '=' terminates a base64 stream — never bridge past it
    if (input.charCodeAt(end - 1) === 61) {
      break;
    }

    // Bridge single horizontal whitespace run or single \r?\n (never \n\n)
    let wsEnd = end;
    let sawNewline = false;
    while (wsEnd < input.length) {
      const code = input.charCodeAt(wsEnd);
      if (code === 32 || code === 9) {
        wsEnd += 1;
        continue;
      }
      if (code === 10 || code === 13) {
        if (sawNewline) {
          wsEnd = end;
          break;
        }
        sawNewline = true;
        wsEnd += 1;
        if (code === 13 && input.charCodeAt(wsEnd) === 10) {
          wsEnd += 1;
        }
        continue;
      }
      break;
    }
    if (wsEnd === end) {
      break;
    }

    let tokEnd = wsEnd;
    while (
      tokEnd < input.length &&
      !isAsciiWhitespace(input.charCodeAt(tokEnd))
    ) {
      tokEnd += 1;
    }
    if (tokEnd === wsEnd) {
      break;
    }

    const nextToken = input.slice(wsEnd, tokEnd);
    if (!looksLikeBase64Continuation(nextToken)) {
      break;
    }

    end = wsEnd;
  }
  return end;
}

const SVG_CLOSERS: readonly string[] = ['</svg>', '%3c%2fsvg%3e', '%3c/svg%3e'];

/**
 * Unified linear O(n) delimiter-aware scanner for all `data:` URIs.
 * Handles quoted/`url(...)` contexts (including JSON-escaped `\"` quotes),
 * WHATWG forgiving-base64 wrapping, raw & percent-encoded SVGs, leading
 * newlines after `,`, and unclosed inputs without erasing diagnostics.
 */
export function redactDataUris(input: string): string {
  if (!DATA_URI_FAST_RE.test(input)) {
    return input;
  }

  const lower = input.toLowerCase();
  let pos = 0;
  let matchIdx = lower.indexOf('data:', pos);
  if (matchIdx === -1) {
    return input;
  }

  let out = '';
  const findLower = createMonotonicFinder(lower);
  const findInput = createMonotonicFinder(input);
  let cachedBlankIdx = -1;
  const getNextBlankBound = (from: number): number => {
    if (cachedBlankIdx === input.length) {
      return input.length;
    }
    if (cachedBlankIdx < from) {
      const found = findBlankLine(input, from);
      cachedBlankIdx = found === -1 ? input.length : found;
    }
    return cachedBlankIdx;
  };
  let cachedNewlineIdx = -2;
  const getNextNewline = (from: number): number => {
    if (cachedNewlineIdx === -1) {
      return -1;
    }
    if (cachedNewlineIdx >= from) {
      return cachedNewlineIdx;
    }
    cachedNewlineIdx = findNextNewline(input, from);
    return cachedNewlineIdx;
  };
  const findEarliestCachedSvgClose = (
    from: number
  ): { idx: number; len: number } | null => {
    let bestIdx = -1;
    let bestLen = 0;
    for (let i = 0; i < SVG_CLOSERS.length; i += 1) {
      const token = SVG_CLOSERS[i]!;
      const idx = findLower(token, from);
      if (idx !== -1 && (bestIdx === -1 || idx < bestIdx)) {
        bestIdx = idx;
        bestLen = token.length;
      }
    }
    return bestIdx === -1 ? null : { idx: bestIdx, len: bestLen };
  };
  const quoteCloserCache = new Map<
    string,
    { idx: number; scannedTo: number }
  >();
  const findCachedQuotedCloser = (
    closerCode: number,
    escaped: boolean,
    from: number,
    bound: number
  ): number => {
    const key = `${closerCode}:${escaped ? 'e' : 'u'}`;
    const entry = quoteCloserCache.get(key);
    if (entry) {
      if (entry.idx >= from && entry.idx < bound) {
        return entry.idx;
      }
      if (entry.idx !== -1 && entry.idx >= bound) {
        return -1;
      }
      if (entry.idx === -1 && entry.scannedTo >= bound) {
        return -1;
      }
    }
    const found = escaped
      ? findJsonEscapedCloser(input, closerCode, from, bound)
      : findUnescapedChar(input, closerCode, from, bound);
    quoteCloserCache.set(
      key,
      found !== -1
        ? { idx: found, scannedTo: found + 1 }
        : { idx: -1, scannedTo: Math.max(entry?.scannedTo ?? 0, bound) }
    );
    return found;
  };
  while (matchIdx !== -1) {
    const commaIdx = findLower(',', matchIdx);
    if (commaIdx === -1) {
      break;
    }
    if (commaIdx - matchIdx > DATA_URI_HEADER_WINDOW) {
      out += input.slice(pos, matchIdx + 5);
      pos = matchIdx + 5;
      matchIdx = lower.indexOf('data:', pos);
      continue;
    }

    const header = lower.slice(matchIdx, commaIdx);
    const headerMatch = DATA_URI_HEADER_RE.exec(header);
    if (!headerMatch) {
      out += input.slice(pos, matchIdx + 5);
      pos = matchIdx + 5;
      matchIdx = lower.indexOf('data:', pos);
      continue;
    }

    const mime = headerMatch[1] ?? '';
    const isSvg = mime === 'image/svg+xml';
    const isBase64 = header.includes(';base64');
    const prevChar = matchIdx > 0 ? input.charAt(matchIdx - 1) : '';
    const isQuotedOrUrl =
      prevChar === '"' || prevChar === "'" || prevChar === '(';

    out += input.slice(pos, matchIdx);
    const payloadStart = commaIdx + 1;
    let end = payloadStart;

    if (isQuotedOrUrl) {
      const bound = getNextBlankBound(payloadStart);
      const closer = prevChar === '(' ? ')' : prevChar;
      const closerCode = closer.charCodeAt(0);
      const closeIdx =
        closer === ')'
          ? (() => {
              const idx = findInput(')', payloadStart);
              return idx !== -1 && idx < bound ? idx : -1;
            })()
          : findCachedQuotedCloser(
              closerCode,
              isEscapedIndex(input, matchIdx - 1),
              payloadStart,
              bound
            );

      if (closeIdx !== -1) {
        end = closeIdx;
      } else {
        const nlIdx = getNextNewline(payloadStart);
        if (isSvg) {
          const svgClose = findEarliestCachedSvgClose(payloadStart);
          if (svgClose && svgClose.idx < bound) {
            end = svgClose.idx + svgClose.len;
          } else {
            end = nlIdx === -1 ? input.length : nlIdx;
          }
        } else {
          end = nlIdx === -1 ? input.length : nlIdx;
        }
      }
    } else if (isBase64) {
      let cursor = payloadStart;
      while (
        cursor < input.length &&
        isAsciiWhitespace(input.charCodeAt(cursor))
      ) {
        cursor += 1;
      }
      end = consumeForgivingBase64(input, cursor);
    } else if (isSvg) {
      let cursor = payloadStart;
      while (
        cursor < input.length &&
        isAsciiWhitespace(input.charCodeAt(cursor))
      ) {
        cursor += 1;
      }
      const blankBound = getNextBlankBound(cursor);
      const svgClose = findEarliestCachedSvgClose(cursor);
      if (svgClose && svgClose.idx < blankBound) {
        end = svgClose.idx + svgClose.len;
      } else {
        const nlIdx = getNextNewline(cursor);
        end = nlIdx === -1 ? input.length : nlIdx;
      }
    } else {
      while (
        end < input.length &&
        isUnquotedDataUriChar(input.charCodeAt(end))
      ) {
        end += 1;
      }
    }

    out += '[REDACTED_DATA_URI]';
    pos = end;
    matchIdx = lower.indexOf('data:', pos);
  }

  out += input.slice(pos);
  return out;
}

/**
 * Head+tail truncation preserving ~75% head and ~25% tail with an explicit marker.
 * Guarantees returned string length is strictly <= maxLen.
 */
export function truncateHeadTail(input: string, maxLen: number): string {
  if (input.length <= maxLen) {
    return input;
  }
  const makeMarker = (omitted: number) =>
    `\n...[TRUNCATED ${omitted} chars]...\n`;
  let omitted = input.length - maxLen;
  let marker = makeMarker(omitted);
  if (marker.length >= maxLen) {
    return input.slice(0, maxLen);
  }

  let available = maxLen - marker.length;
  let headLen = Math.floor(available * 0.75);
  let tailLen = available - headLen;
  omitted = input.length - headLen - tailLen;
  marker = makeMarker(omitted);

  // Re-adjust once if marker digit count grew
  while (headLen + marker.length + tailLen > maxLen && available > 0) {
    available = maxLen - marker.length;
    if (available <= 0) {
      return input.slice(0, maxLen);
    }
    headLen = Math.floor(available * 0.75);
    tailLen = available - headLen;
    omitted = input.length - headLen - tailLen;
    marker = makeMarker(omitted);
  }

  return `${input.slice(0, headLen)}${marker}${tailLen > 0 ? input.slice(input.length - tailLen) : ''}`;
}

export const TPK_API_KEY_RE = /\btpk_[A-Za-z0-9_-]{8,}\b/g;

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
 * Linear-time secret redactor:
 * 1. Runs `redactDataUris()` BEFORE head+tail truncation so large data URIs never leak tail bytes.
 * 2. Applies head+tail truncation with an explicit marker before running regexes (ReDoS guard).
 * 3. Uses cheap fast-path guards so routine log strings bypass unused regex passes.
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

  let text = String(input);
  if (text.length < 8 && !text.includes('@') && !text.includes('=')) {
    const clean = options.stripControl
      ? stripControlChars(text, Boolean(options.preserveNewlines))
      : text;
    return clean.length > limit ? truncateHeadTail(clean, limit) : clean;
  }

  // Run unified data URI scanner BEFORE truncation so 50 KiB base64 URIs cannot leak tail bytes
  if (DATA_URI_FAST_RE.test(text)) {
    text = redactDataUris(text);
  }

  // Head+tail truncation BEFORE regex passes (ReDoS guard, preserves tail stack frames)
  if (text.length > limit) {
    text = truncateHeadTail(text, limit);
  }

  if (options.stripControl) {
    text = stripControlChars(text, Boolean(options.preserveNewlines));
  }

  if (BLOB_URL_FAST_RE.test(text)) {
    text = text.replace(BLOB_URL_RE, '[REDACTED_BLOB_URL]');
  }

  if (text.includes('://')) {
    text = text.replace(URL_CREDS_RE, '$1[REDACTED]@');
  }

  // Known API keys & JWTs run BEFORE generic Bearer/header scrubbers so
  // specific placeholders like [REDACTED_API_KEY] and [REDACTED_JWT] are preserved.
  if (SECRET_TOKEN_FAST_RE.test(text)) {
    text = text.replace(TPK_API_KEY_RE, '[REDACTED_API_KEY]');
    text = text.replace(PROVIDER_PREFIX_KEY_RE, '$1_[REDACTED]');
    text = text.replace(SK_DASH_KEY_RE, 'sk-[REDACTED]');
    text = text.replace(AWS_KEY_RE, 'AKIA[REDACTED]');
    text = text.replace(GOOGLE_API_KEY_RE, 'AIza[REDACTED]');
  }
  if (text.includes('eyJ')) {
    text = text.replace(JWT_RE, '[REDACTED_JWT]');
  }

  if (text.includes(':')) {
    if (text.includes('\\"')) {
      text = text.replace(ESCAPED_JSON_SECRET_RE, '$1[REDACTED]$2');
    }
    if (text.includes('"')) {
      text = text.replace(DOUBLE_QUOTED_JSON_SECRET_RE, '$1[REDACTED]$2');
      text = text.replace(QUOTED_SENSITIVE_HEADER_RE, '$1: "[REDACTED]"');
      text = text.replace(QUOTED_COOKIE_HEADER_RE, '$1: "[REDACTED]"');
    }
    if (text.includes("'")) {
      text = text.replace(SINGLE_QUOTED_OBJ_SECRET_RE, '$1[REDACTED]$2');
    }
    text = text.replace(UNQUOTED_SENSITIVE_HEADER_RE, '$1: [REDACTED]');
    text = text.replace(UNQUOTED_COOKIE_HEADER_RE, '$1: [REDACTED]');
  }

  if (BEARER_FAST_RE.test(text)) {
    text = text.replace(BEARER_TOKEN_RE, 'Bearer [REDACTED]');
  }

  if (text.includes('=')) {
    text = text.replace(ALWAYS_SENSITIVE_KV_RE, '$1=[REDACTED]');
    if (text.includes('?') || text.includes('&')) {
      text = text.replace(QUERY_ONLY_SENSITIVE_PARAM_RE, '$1[REDACTED]');
    }
  }

  if (options.redactEmails !== false && text.includes('@')) {
    text = text.replace(EMAIL_RE, '[REDACTED_EMAIL]');
  }

  if (text.length > limit) {
    return truncateHeadTail(text, limit);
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
