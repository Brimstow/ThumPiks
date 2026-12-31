import { SCHEMA_VERSION } from './constants.js';
import { CliError, redactSecrets } from './errors.js';

export interface JsonEnvelope<T = unknown> {
  ok: boolean;
  schemaVersion: string;
  command: string;
  data?: T;
  warnings?: string[];
  error?: {
    code: string;
    message: string;
    retryable: boolean;
    statusCode?: number;
    retryAfterSeconds?: number;
    details?: Record<string, unknown>;
  };
}

export interface OutputWriter {
  readonly jsonMode: boolean;
  readonly quiet: boolean;
  writeStdout(text: string): void;
  writeStderr(text: string): void;
  emitSuccess<T>(
    command: string,
    data: T,
    options?: { warnings?: string[]; humanText?: string }
  ): void;
  emitError(command: string, error: CliError): void;
  info(message: string): void;
  warn(message: string): void;
}

export function stringifySafeJson(value: unknown): string {
  const raw: string | undefined = JSON.stringify(value, null, 2);
  return (raw ?? 'null').replace(
    /[\u0080-\u009f]/g,
    ch => `\\u${ch.charCodeAt(0).toString(16).padStart(4, '0')}`
  );
}

export function createOutputWriter(opts: {
  jsonMode: boolean;
  quiet: boolean;
  stdout: (chunk: string) => void;
  stderr: (chunk: string) => void;
}): OutputWriter {
  const writeStdout = (text: string) => {
    opts.stdout(redactSecrets(text));
  };
  const writeStderr = (text: string) => {
    opts.stderr(redactSecrets(text));
  };

  return {
    jsonMode: opts.jsonMode,
    quiet: opts.quiet,
    writeStdout,
    writeStderr,
    info(message: string) {
      if (!opts.quiet) {
        writeStderr(message + '\n');
      }
    },
    warn(message: string) {
      writeStderr(`Warning: ${message}\n`);
    },
    emitSuccess<T>(
      command: string,
      data: T,
      options: { warnings?: string[]; humanText?: string } = {}
    ) {
      const warnings = options.warnings?.filter(Boolean) ?? [];
      for (const w of warnings) {
        if (!opts.quiet) {
          writeStderr(`Warning: ${w}\n`);
        }
      }

      if (opts.jsonMode) {
        const envelope: JsonEnvelope<T> = {
          ok: true,
          schemaVersion: SCHEMA_VERSION,
          command,
          data,
          ...(warnings.length > 0 ? { warnings } : {}),
        };
        writeStdout(stringifySafeJson(envelope) + '\n');
        return;
      }

      if (options.humanText !== undefined) {
        writeStdout(options.humanText + '\n');
      } else {
        writeStdout(stringifySafeJson(data) + '\n');
      }
    },
    emitError(command: string, error: CliError) {
      if (opts.jsonMode) {
        const envelope: JsonEnvelope = {
          ok: false,
          schemaVersion: SCHEMA_VERSION,
          command,
          error: {
            code: error.code,
            message: redactSecrets(error.message),
            retryable: error.retryable,
            ...(error.statusCode !== undefined
              ? { statusCode: error.statusCode }
              : {}),
            ...(error.retryAfterSeconds !== undefined
              ? { retryAfterSeconds: error.retryAfterSeconds }
              : {}),
            ...(error.details !== undefined ? { details: error.details } : {}),
          },
        };
        writeStdout(stringifySafeJson(envelope) + '\n');
        return;
      }

      const idemNote =
        typeof error.details?.idempotencyKey === 'string'
          ? ` (idempotencyKey: ${error.details.idempotencyKey})`
          : '';
      writeStderr(
        `Error [${error.code}]: ${redactSecrets(error.message)}${idemNote}\n`
      );
    },
  };
}
