import { EXIT_CODES, type ExitCode } from './constants.js';

const BEARER_PATTERN = /\bBearer\s+[A-Za-z0-9._~+/=-]+/gi;
// Preserve non-secret 16-char display keyPrefix (`tpk_live_XXXXXXX`) while redacting full or long tokens
const TPK_PATTERN = /\btpk_[A-Za-z0-9_-]{20,}/g;

export function redactSecrets(input: string): string {
  return input
    .replace(BEARER_PATTERN, 'Bearer [REDACTED]')
    .replace(TPK_PATTERN, '[REDACTED]');
}

export interface CliErrorOptions {
  code: string;
  exitCode?: ExitCode;
  statusCode?: number;
  retryable?: boolean;
  retryAfterSeconds?: number;
  details?: Record<string, unknown>;
  cause?: unknown;
}

export class CliError extends Error {
  readonly code: string;
  readonly exitCode: ExitCode;
  readonly statusCode?: number;
  readonly retryable: boolean;
  readonly retryAfterSeconds?: number;
  readonly details?: Record<string, unknown>;

  constructor(message: string, options: CliErrorOptions) {
    super(redactSecrets(message), { cause: options.cause });
    this.name = 'CliError';
    this.code = options.code;
    this.exitCode = options.exitCode ?? EXIT_CODES.ERROR;
    this.statusCode = options.statusCode;
    this.retryable = options.retryable ?? false;
    this.retryAfterSeconds = options.retryAfterSeconds;
    this.details = options.details;
  }
}

export function isCliError(err: unknown): err is CliError {
  return err instanceof CliError;
}
