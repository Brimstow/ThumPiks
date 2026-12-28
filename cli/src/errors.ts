import { EXIT_CODES, type ExitCode } from './constants.js';

const BEARER_PATTERN = /\bBearer\s+[A-Za-z0-9._~+/=-]+/gi;
// Preserve non-secret 16-char display keyPrefix (`tpk_live_XXXXXXX`) while redacting full or long tokens
const TPK_PATTERN = /\btpk_[A-Za-z0-9_-]{20,}/g;
const SK_PATTERN = /\bsk-(?:proj-)?[A-Za-z0-9_-]{16,}/g;
const SK_PREFIX_PATTERN = /\bsk_(?:live|test)_[A-Za-z0-9_-]{12,}/g;
const GOOGLE_KEY_PATTERN = /\bAIza[A-Za-z0-9_-]{20,}/g;
const GH_TOKEN_PATTERN = /\b(?:gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,})/g;
const AWS_KEY_PATTERN = /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/g;
const JWT_PATTERN = /\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}/g;

export function redactSecrets(input: string): string {
  return input
    .replace(BEARER_PATTERN, 'Bearer [REDACTED]')
    .replace(TPK_PATTERN, '[REDACTED]')
    .replace(SK_PATTERN, '[REDACTED]')
    .replace(SK_PREFIX_PATTERN, '[REDACTED]')
    .replace(GOOGLE_KEY_PATTERN, '[REDACTED]')
    .replace(GH_TOKEN_PATTERN, '[REDACTED]')
    .replace(AWS_KEY_PATTERN, '[REDACTED]')
    .replace(JWT_PATTERN, '[REDACTED]');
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
