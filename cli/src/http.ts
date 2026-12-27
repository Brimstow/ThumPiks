import {
  DEFAULT_TIMEOUT_MS,
  EXIT_CODES,
  EXPORT_TIMEOUT_MS,
  MAX_PNG_BYTES,
} from './constants.js';
import { CliError } from './errors.js';
import { normalizeApiOrigin, parseRetryAfterMs } from './url.js';

export interface HttpClientOptions {
  apiOrigin: string;
  token?: string;
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
  maxPngBytes?: number;
}

export interface JsonRequestOptions {
  method?: 'GET' | 'POST' | 'PUT' | 'DELETE';
  body?: unknown;
  headers?: Record<string, string>;
  timeoutMs?: number;
  idempotencyKey?: string;
  /** When true, return parsed JSON even on non-2xx JSON responses (for RFC 8628 polling). */
  allowErrorStatus?: boolean;
}

export interface JsonResponse<T> {
  status: number;
  headers: Headers;
  data: T;
}

export class ThumPiksHttpClient {
  readonly apiOrigin: string;
  private readonly token?: string;
  private readonly fetchImpl: typeof fetch;
  private readonly timeoutMs: number;
  private readonly maxPngBytes: number;

  constructor(options: HttpClientOptions) {
    this.apiOrigin = normalizeApiOrigin(options.apiOrigin);
    this.token = options.token;
    this.fetchImpl = options.fetchImpl ?? globalThis.fetch;
    this.timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    this.maxPngBytes = options.maxPngBytes ?? MAX_PNG_BYTES;
  }

  private buildHeaders(extra?: Record<string, string>, hasBody?: boolean): Record<string, string> {
    const headers: Record<string, string> = {
      Accept: 'application/json',
      ...extra,
    };
    if (hasBody && !Object.keys(headers).some(k => k.toLowerCase() === 'content-type')) {
      headers['Content-Type'] = 'application/json';
    }
    if (this.token) {
      headers.Authorization = `Bearer ${this.token}`;
    }
    return headers;
  }

  private resolveUrl(apiPath: string): string {
    const normalizedPath = apiPath.startsWith('/') ? apiPath : `/${apiPath}`;
    return `${this.apiOrigin}${normalizedPath}`;
  }

  private throwForHttpStatus(
    status: number,
    headers: Headers,
    body: unknown,
    idempotencyKey?: string
  ): never {
    const obj =
      body && typeof body === 'object' && !Array.isArray(body)
        ? (body as Record<string, unknown>)
        : undefined;
    const message =
      (typeof obj?.error === 'string' && obj.error) ||
      (typeof obj?.error_description === 'string' && obj.error_description) ||
      `HTTP ${status}`;
    const code = typeof obj?.code === 'string' ? obj.code : undefined;

    if (status === 401 || status === 403) {
      throw new CliError(message, {
        code: code ?? (status === 401 ? 'UNAUTHORIZED' : 'FORBIDDEN'),
        exitCode: EXIT_CODES.AUTH,
        statusCode: status,
      });
    }
    if (status === 402) {
      throw new CliError(message, {
        code: code ?? 'INSUFFICIENT_CREDITS',
        exitCode: EXIT_CODES.QUOTA,
        statusCode: status,
        details: obj
          ? {
              ...(obj.required !== undefined ? { required: obj.required } : {}),
              ...(obj.available !== undefined ? { available: obj.available } : {}),
            }
          : undefined,
      });
    }
    if (status === 429) {
      const retryMs = parseRetryAfterMs(headers.get('retry-after'));
      const retryAfterSeconds =
        retryMs !== undefined ? Math.ceil(retryMs / 1000) : undefined;
      throw new CliError(message, {
        code: code ?? 'RATE_LIMITED',
        exitCode: EXIT_CODES.RATE_LIMIT,
        statusCode: status,
        retryable: true,
        retryAfterSeconds,
      });
    }
    if (status === 400 || status === 404 || status === 409) {
      throw new CliError(message, {
        code: code ?? `HTTP_${status}`,
        exitCode: status === 400 ? EXIT_CODES.USAGE : EXIT_CODES.ERROR,
        statusCode: status,
      });
    }
    if (idempotencyKey && status >= 500) {
      throw new CliError(
        `${message} (outcome may be indeterminate; do NOT retry with a new key — inspect projects or reuse the same Idempotency-Key)`,
        {
          code: code ?? `HTTP_${status}`,
          exitCode: EXIT_CODES.INDETERMINATE,
          statusCode: status,
          retryable: false,
          details: { idempotencyKey },
        }
      );
    }
    throw new CliError(message, {
      code: code ?? `HTTP_${status}`,
      exitCode: EXIT_CODES.ERROR,
      statusCode: status,
      retryable: status >= 500,
    });
  }

  async requestJson<T>(
    apiPath: string,
    opts: JsonRequestOptions = {}
  ): Promise<JsonResponse<T>> {
    const method = opts.method ?? 'GET';
    const hasBody = opts.body !== undefined;
    const extraHeaders: Record<string, string> = { ...opts.headers };
    if (opts.idempotencyKey) {
      extraHeaders['Idempotency-Key'] = opts.idempotencyKey;
    }

    const url = this.resolveUrl(apiPath);
    let res: Response;
    try {
      res = await this.fetchImpl(url, {
        method,
        headers: this.buildHeaders(extraHeaders, hasBody),
        ...(hasBody ? { body: JSON.stringify(opts.body) } : {}),
        redirect: 'manual',
        signal: AbortSignal.timeout(opts.timeoutMs ?? this.timeoutMs),
      });
    } catch (err) {
      if (opts.idempotencyKey) {
        throw new CliError(
          `Request outcome is indeterminate after network/timeout error. Do NOT retry with a new key; inspect projects or retry strictly with the same Idempotency-Key.`,
          {
            code: 'INDETERMINATE_OUTCOME',
            exitCode: EXIT_CODES.INDETERMINATE,
            retryable: false,
            details: { idempotencyKey: opts.idempotencyKey },
            cause: err,
          }
        );
      }
      throw new CliError(
        `Network request failed for ${method} ${apiPath}: ${err instanceof Error ? err.message : String(err)}`,
        {
          code: 'NETWORK_ERROR',
          exitCode: EXIT_CODES.ERROR,
          retryable: true,
          cause: err,
        }
      );
    }

    if (res.status >= 300 && res.status < 400) {
      await res.body?.cancel().catch(() => {});
      if (opts.idempotencyKey) {
        throw new CliError(
          `Received unexpected HTTP ${res.status} redirect from ${this.apiOrigin} on an idempotent request. Do NOT retry with a new key; inspect projects or reuse the same Idempotency-Key.`,
          {
            code: 'INDETERMINATE_OUTCOME',
            exitCode: EXIT_CODES.INDETERMINATE,
            statusCode: res.status,
            retryable: false,
            details: { idempotencyKey: opts.idempotencyKey },
          }
        );
      }
      throw new CliError(
        `Refused unexpected HTTP ${res.status} redirect from ${this.apiOrigin} to protect credentials.`,
        {
          code: 'UNEXPECTED_REDIRECT',
          exitCode: EXIT_CODES.ERROR,
          statusCode: res.status,
        }
      );
    }

    const contentType = res.headers.get('content-type')?.toLowerCase() ?? '';
    if (!contentType.includes('application/json')) {
      await res.body?.cancel().catch(() => {});
      if (opts.idempotencyKey) {
        throw new CliError(
          `Received non-JSON response (HTTP ${res.status}, content-type: "${contentType || 'none'}") on an idempotent request. Outcome may be indeterminate; do NOT retry with a new key — inspect projects or reuse the same Idempotency-Key. Also verify THUMPIKS_API_URL points directly to the Railway API origin.`,
          {
            code: 'INDETERMINATE_OUTCOME',
            exitCode: EXIT_CODES.INDETERMINATE,
            statusCode: res.status,
            retryable: false,
            details: { idempotencyKey: opts.idempotencyKey },
          }
        );
      }
      throw new CliError(
        `Received non-JSON response (HTTP ${res.status}, content-type: "${contentType || 'none'}"). Check THUMPIKS_API_URL — point directly to the Railway API origin, not the frontend SPA host.`,
        {
          code: 'NON_JSON_RESPONSE',
          exitCode: EXIT_CODES.ERROR,
          statusCode: res.status,
        }
      );
    }

    let parsed: unknown;
    try {
      parsed = await res.json();
    } catch (err) {
      if (opts.idempotencyKey) {
        throw new CliError(
          `Failed to parse JSON response (HTTP ${res.status}) on an idempotent request. Outcome may be indeterminate; do NOT retry with a new key — inspect projects or reuse the same Idempotency-Key.`,
          {
            code: 'INDETERMINATE_OUTCOME',
            exitCode: EXIT_CODES.INDETERMINATE,
            statusCode: res.status,
            retryable: false,
            details: { idempotencyKey: opts.idempotencyKey },
            cause: err,
          }
        );
      }
      throw new CliError(
        `Failed to parse JSON response (HTTP ${res.status}).`,
        {
          code: 'INVALID_JSON_RESPONSE',
          exitCode: EXIT_CODES.ERROR,
          statusCode: res.status,
          cause: err,
        }
      );
    }

    if (!res.ok && !opts.allowErrorStatus) {
      this.throwForHttpStatus(res.status, res.headers, parsed, opts.idempotencyKey);
    }

    return {
      status: res.status,
      headers: res.headers,
      data: parsed as T,
    };
  }

  async downloadPng(
    apiPath: string,
    opts: { timeoutMs?: number } = {}
  ): Promise<Buffer> {
    const url = this.resolveUrl(apiPath);
    let res: Response;
    try {
      res = await this.fetchImpl(url, {
        method: 'GET',
        headers: this.buildHeaders({ Accept: 'image/png' }, false),
        redirect: 'manual',
        signal: AbortSignal.timeout(opts.timeoutMs ?? EXPORT_TIMEOUT_MS),
      });
    } catch (err) {
      throw new CliError(
        `PNG download failed for ${apiPath}: ${err instanceof Error ? err.message : String(err)}`,
        {
          code: 'NETWORK_ERROR',
          exitCode: EXIT_CODES.ERROR,
          retryable: true,
          cause: err,
        }
      );
    }

    if (res.status >= 300 && res.status < 400) {
      await res.body?.cancel().catch(() => {});
      throw new CliError(
        `Refused unexpected HTTP ${res.status} redirect while downloading PNG.`,
        {
          code: 'UNEXPECTED_REDIRECT',
          exitCode: EXIT_CODES.ERROR,
          statusCode: res.status,
        }
      );
    }

    const contentType = res.headers.get('content-type')?.toLowerCase() ?? '';
    if (!res.ok) {
      if (contentType.includes('application/json')) {
        const errBody = await res.json().catch(() => undefined);
        this.throwForHttpStatus(res.status, res.headers, errBody);
      }
      await res.body?.cancel().catch(() => {});
      this.throwForHttpStatus(res.status, res.headers, undefined);
    }

    if (!contentType.startsWith('image/png')) {
      await res.body?.cancel().catch(() => {});
      throw new CliError(
        `Expected image/png response from ${apiPath}, got "${contentType || 'none'}".`,
        {
          code: 'INVALID_IMAGE_RESPONSE',
          exitCode: EXIT_CODES.ERROR,
          statusCode: res.status,
        }
      );
    }

    const rawLength = res.headers.get('content-length');
    if (rawLength && /^\d+$/.test(rawLength)) {
      const expectedBytes = Number(rawLength);
      if (expectedBytes > this.maxPngBytes) {
        await res.body?.cancel().catch(() => {});
        throw new CliError(
          `PNG download exceeds maximum allowed size (${this.maxPngBytes} bytes).`,
          {
            code: 'IMAGE_TOO_LARGE',
            exitCode: EXIT_CODES.ERROR,
          }
        );
      }
    }

    if (!res.body) {
      throw new CliError('PNG response contained no body.', {
        code: 'EMPTY_IMAGE_RESPONSE',
        exitCode: EXIT_CODES.ERROR,
      });
    }

    const chunks: Buffer[] = [];
    let total = 0;
    for await (const chunk of res.body) {
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      total += buf.length;
      if (total > this.maxPngBytes) {
        await res.body.cancel().catch(() => {});
        throw new CliError(
          `PNG download exceeded maximum allowed size (${this.maxPngBytes} bytes).`,
          {
            code: 'IMAGE_TOO_LARGE',
            exitCode: EXIT_CODES.ERROR,
          }
        );
      }
      chunks.push(buf);
    }

    if (total === 0) {
      throw new CliError('PNG response was empty (0 bytes).', {
        code: 'EMPTY_IMAGE_RESPONSE',
        exitCode: EXIT_CODES.ERROR,
      });
    }

    return Buffer.concat(chunks, total);
  }
}
