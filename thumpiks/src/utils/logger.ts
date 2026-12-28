import winston from 'winston';
import DailyRotateFile from 'winston-daily-rotate-file';
import path from 'path';
import { getRequestId } from './request-context';
import { isProductionLike, isDevelopmentEnv } from './env';
import {
  DEFAULT_LOG_REDACT_MAX_LEN,
  redactSecretString,
  redactSecretsInValue,
  type RedactSecretOptions,
} from './secret-redactor.util';

interface LogContext {
  userId?: string;
  requestId?: string;
  url?: string;
  method?: string;
  [key: string]: unknown;
}

const isTestEnv = (): boolean =>
  process.env.NODE_ENV === 'test' || Boolean(process.env.JEST_WORKER_ID);

const LOGGER_REDACT_OPTIONS: Readonly<RedactSecretOptions> = Object.freeze({
  maxLen: DEFAULT_LOG_REDACT_MAX_LEN,
  preserveNewlines: true,
  stripControl: false,
  redactEmails: false,
});

/**
 * Redact ThumPiks personal API keys (`tpk_...`) and other secrets from free-form log strings.
 * Preserves email addresses for operational debugging.
 */
export function redactApiKeys(input: string): string {
  return redactSecretString(input, LOGGER_REDACT_OPTIONS);
}

function redactLogValue(value: unknown): unknown {
  return redactSecretsInValue(value, LOGGER_REDACT_OPTIONS);
}

// Create logs directory path
const logsDir = path.join(process.cwd(), 'logs');

const transports: winston.transport[] = [];

if (!isTestEnv() && !isProductionLike()) {
  transports.push(
    // Application logs
    new DailyRotateFile({
      filename: path.join(logsDir, 'app-%DATE%.log'),
      datePattern: 'YYYY-MM-DD',
      zippedArchive: true,
      maxSize: '20m',
      maxFiles: '14d',
    }),
    // Error logs
    new DailyRotateFile({
      filename: path.join(logsDir, 'error-%DATE%.log'),
      datePattern: 'YYYY-MM-DD',
      zippedArchive: true,
      maxSize: '20m',
      maxFiles: '30d',
      level: 'error',
    }),
    // Security logs
    new DailyRotateFile({
      filename: path.join(logsDir, 'security-%DATE%.log'),
      datePattern: 'YYYY-MM-DD',
      zippedArchive: true,
      maxSize: '20m',
      maxFiles: '90d',
      level: 'warn',
    })
  );
}

// Winston logger setup for production
const winstonLogger = winston.createLogger({
  level: process.env.LOG_LEVEL || 'info',
  format: winston.format.combine(
    winston.format.timestamp(),
    winston.format.errors({ stack: true }),
    winston.format.json()
  ),
  defaultMeta: {
    service: 'thumbnail-maker-studio',
    environment: process.env.NODE_ENV || 'development',
  },
  transports,
});

winstonLogger.on?.('error', err => {
  console.error(
    'Winston logger error:',
    err instanceof Error ? err.message : String(err)
  );
});

// Add console transport for development
if (!isTestEnv() && isDevelopmentEnv()) {
  winstonLogger.add(
    new winston.transports.Console({
      format: winston.format.combine(
        winston.format.colorize(),
        winston.format.simple()
      ),
    })
  );
}

// Production-like: JSON console transport for Railway stdout capture
if (!isTestEnv() && isProductionLike()) {
  winstonLogger.add(
    new winston.transports.Console({
      format: winston.format.combine(
        winston.format.timestamp(),
        winston.format.json()
      ),
    })
  );
}

// Axiom: centralized log aggregation (when configured)
let axiomTransport: winston.transport | null = null;

if (!isTestEnv() && process.env.AXIOM_TOKEN) {
  try {
    // Dynamic require for graceful degradation if package is not installed
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    const { WinstonTransport: AxiomTransport } = require('@axiomhq/winston');
    axiomTransport = new AxiomTransport({
      dataset: process.env.AXIOM_DATASET || 'thumbnail-maker',
      token: process.env.AXIOM_TOKEN,
      orgId: process.env.AXIOM_ORG_ID || undefined,
      onError: (err: Error) =>
        console.warn('Axiom transport error:', err.message),
    });
    winstonLogger.add(axiomTransport!);
    winstonLogger.exceptions.handle(axiomTransport!);
    winstonLogger.rejections.handle(axiomTransport!);
  } catch (err) {
    console.warn(
      'Axiom transport failed to initialize:',
      err instanceof Error ? err.message : err
    );
  }
}

class Logger {
  private getTimestamp(): string {
    return new Date().toISOString();
  }

  /** Merge the requestId from AsyncLocalStorage into the log context (if available). */
  private enrichContext(context?: LogContext): LogContext | undefined {
    const requestId = getRequestId();
    if (!requestId && !context) return context;
    if (!requestId) return context;
    // Only set requestId if the caller didn't provide one explicitly
    if (context?.requestId) return context;
    return { ...context, requestId };
  }

  private formatMessage(
    level: string,
    safeMessage: string,
    safeContext?: LogContext
  ): string {
    const timestamp = this.getTimestamp();
    const contextStr = safeContext
      ? ` | Context: ${JSON.stringify(safeContext)}`
      : '';
    return `[${timestamp}] ${level.toUpperCase()}: ${safeMessage}${contextStr}`;
  }

  private logToWinston(
    level: string,
    safeMessage: string,
    safeContext?: LogContext,
    safeError?: { message: string; stack?: string | undefined }
  ) {
    const {
      message: contextMessage,
      level: ignoredLevel,
      ...restContext
    } = safeContext ?? {};
    void ignoredLevel;
    winstonLogger.log({
      ...restContext,
      ...(contextMessage !== undefined ? { contextMessage } : {}),
      ...(safeError && { error: safeError }),
      level,
      message: safeMessage,
    });
  }

  private emit(
    level: 'info' | 'warn' | 'error' | 'debug',
    message: string,
    context?: LogContext,
    error?: Error,
    consoleFn?: (formatted: string) => void
  ): void {
    const shouldWinston =
      isProductionLike() || Boolean(process.env.AXIOM_TOKEN);
    const shouldConsole = Boolean(consoleFn);
    if (!shouldConsole && !shouldWinston) {
      return;
    }

    const enriched = this.enrichContext(context);
    const safeMessage = redactApiKeys(message);
    const safeContext = enriched
      ? (redactLogValue(enriched) as LogContext)
      : undefined;
    const safeError = error
      ? {
          message: redactApiKeys(error.message),
          stack: error.stack ? redactApiKeys(error.stack) : undefined,
        }
      : undefined;

    if (shouldConsole && consoleFn) {
      const consoleContext = safeError
        ? {
            message: safeError.message,
            stack: safeError.stack,
            ...safeContext,
          }
        : safeContext;
      consoleFn(this.formatMessage(level, safeMessage, consoleContext));
    }
    if (shouldWinston) {
      this.logToWinston(level, safeMessage, safeContext, safeError);
    }
  }

  info(message: string, context?: LogContext): void {
    this.emit(
      'info',
      message,
      context,
      undefined,
      !isProductionLike() ? console.log : undefined
    );
  }

  warn(
    message: string,
    errorOrContext?: Error | LogContext,
    context?: LogContext
  ): void {
    const isErrorObj = errorOrContext instanceof Error;
    this.emit(
      'warn',
      message,
      isErrorObj ? context : (errorOrContext as LogContext | undefined),
      isErrorObj ? (errorOrContext as Error) : undefined,
      !isProductionLike() ? console.warn : undefined
    );
  }

  error(message: string, error?: Error, context?: LogContext): void {
    this.emit(
      'error',
      message,
      context,
      error,
      !isProductionLike() ? console.error : undefined
    );
  }

  debug(message: string, context?: LogContext): void {
    this.emit(
      'debug',
      message,
      context,
      undefined,
      !isProductionLike() && isDevelopmentEnv() ? console.debug : undefined
    );
  }

  // Security-specific logging methods
  security(
    level: 'info' | 'warn' | 'error',
    event: string,
    context?: LogContext
  ): void {
    const securityContext = {
      ...context,
      category: 'security',
      timestamp: this.getTimestamp(),
    };

    const message = `[SECURITY] ${event}`;

    switch (level) {
      case 'info':
        this.info(message, securityContext);
        break;
      case 'warn':
        this.warn(message, securityContext);
        break;
      case 'error':
        this.error(message, undefined, securityContext);
        break;
    }
  }

  // Performance logging
  performance(operation: string, duration: number, context?: LogContext): void {
    const performanceContext = {
      ...context,
      category: 'performance',
      operation,
      duration,
      timestamp: this.getTimestamp(),
    };

    const level = duration > 1000 ? 'warn' : 'info';
    const message = `Performance: ${operation} took ${duration}ms`;

    if (level === 'warn') {
      this.warn(message, performanceContext);
    } else {
      this.info(message, performanceContext);
    }
  }
}

export const logger = new Logger();
export type { LogContext };

let flushLoggerPromise: Promise<void> | null = null;

function raceWithTimeout(
  promise: Promise<void>,
  timeoutMs: number
): Promise<void> {
  let timer: NodeJS.Timeout | undefined;
  return Promise.race([
    promise,
    new Promise<void>(resolve => {
      timer = setTimeout(resolve, timeoutMs);
      timer.unref?.();
    }),
  ]).finally(() => {
    if (timer) {
      clearTimeout(timer);
    }
  });
}

/** Flush all Winston transports idempotently (call before process exit). */
export function flushLogger(timeoutMs = 2000): Promise<void> {
  if (flushLoggerPromise) {
    return flushLoggerPromise;
  }

  flushLoggerPromise = (async () => {
    // Explicitly flush Axiom's internal batch buffer (it doesn't implement Winston's close hook)
    const axiom = axiomTransport as unknown as {
      batch?: unknown[];
      flush?: (cb: (err: Error | null) => void) => void;
    } | null;
    if (axiom && typeof axiom.flush === 'function') {
      const hasPendingBatch =
        !Array.isArray(axiom.batch) || axiom.batch.length > 0;
      if (hasPendingBatch) {
        const axiomFlushPromise = new Promise<void>(resolve => {
          try {
            axiom.flush!((err: Error | null) => {
              if (err) console.warn('Axiom flush error:', err.message);
              resolve();
            });
          } catch (err) {
            console.warn(
              'Axiom flush threw:',
              err instanceof Error ? err.message : String(err)
            );
            resolve();
          }
        });
        await raceWithTimeout(axiomFlushPromise, timeoutMs);
      }
    }

    // Then close Winston transports (bounded by timeoutMs), checking both
    // standard Node stream getters and readable-stream@3.6.2 _writableState
    const streamState = winstonLogger as unknown as {
      writableFinished?: boolean;
      writableEnded?: boolean;
      _writableState?: {
        finished?: boolean;
        ending?: boolean;
        ended?: boolean;
      };
    };
    const isFinished = Boolean(
      streamState.writableFinished || streamState._writableState?.finished
    );
    if (!isFinished) {
      const alreadyEnding = Boolean(
        streamState.writableEnded ||
          streamState._writableState?.ending ||
          streamState._writableState?.ended
      );
      const loggerFinishPromise = new Promise<void>(resolve => {
        const onFinish = () => resolve();
        if (typeof winstonLogger.once === 'function') {
          winstonLogger.once('finish', onFinish);
        } else {
          winstonLogger.on('finish', onFinish);
        }
        if (!alreadyEnding) {
          winstonLogger.end();
        }
      });
      await raceWithTimeout(loggerFinishPromise, timeoutMs);
    }
  })();

  return flushLoggerPromise;
}
