import winston from 'winston';
import DailyRotateFile from 'winston-daily-rotate-file';
import path from 'path';
import { getRequestId } from './request-context';
import { isProductionLike, isDevelopmentEnv } from './env';

interface LogContext {
  userId?: string;
  requestId?: string;
  url?: string;
  method?: string;
  [key: string]: unknown;
}

const isTestEnv = (): boolean =>
  process.env.NODE_ENV === 'test' || Boolean(process.env.JEST_WORKER_ID);

const API_KEY_LOG_PATTERN = /\btpk_[A-Za-z0-9_-]{8,}\b/g;

/**
 * Redact ThumPiks personal API keys (`tpk_...`) from free-form log strings.
 */
export function redactApiKeys(input: string): string {
  return input.replace(API_KEY_LOG_PATTERN, '[REDACTED_API_KEY]');
}

function redactLogValue(
  value: unknown,
  seen: WeakSet<object> = new WeakSet()
): unknown {
  if (typeof value === 'string') {
    return redactApiKeys(value);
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
    return value.map(item => redactLogValue(item, seen));
  }
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
    out[k] = redactLogValue(v, seen);
  }
  return out;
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
    message: string,
    context?: LogContext
  ): string {
    const timestamp = this.getTimestamp();
    const safeMessage = redactApiKeys(message);
    const contextStr = context
      ? ` | Context: ${JSON.stringify(redactLogValue(context))}`
      : '';
    return `[${timestamp}] ${level.toUpperCase()}: ${safeMessage}${contextStr}`;
  }

  private logToWinston(
    level: string,
    message: string,
    context?: LogContext,
    error?: Error
  ) {
    if (isProductionLike() || process.env.AXIOM_TOKEN) {
      const safeContext = context
        ? (redactLogValue(context) as LogContext)
        : undefined;
      const {
        message: contextMessage,
        level: ignoredLevel,
        ...restContext
      } = safeContext ?? {};
      void ignoredLevel;
      winstonLogger.log({
        ...restContext,
        ...(contextMessage !== undefined ? { contextMessage } : {}),
        ...(error && {
          error: {
            message: redactApiKeys(error.message),
            stack: error.stack ? redactApiKeys(error.stack) : undefined,
          },
        }),
        level,
        message: redactApiKeys(message),
      });
    }
  }

  info(message: string, context?: LogContext): void {
    const enriched = this.enrichContext(context);
    if (!isProductionLike()) {
      console.log(this.formatMessage('info', message, enriched));
    }
    this.logToWinston('info', message, enriched);
  }

  warn(
    message: string,
    errorOrContext?: Error | LogContext,
    context?: LogContext
  ): void {
    const isErrorObj = errorOrContext instanceof Error;
    const enriched = this.enrichContext(
      isErrorObj ? context : (errorOrContext as LogContext | undefined)
    );
    if (!isProductionLike()) {
      const warnInfo = isErrorObj
        ? {
            message: (errorOrContext as Error).message,
            stack: (errorOrContext as Error).stack,
            ...enriched,
          }
        : enriched;
      console.warn(this.formatMessage('warn', message, warnInfo));
    }
    this.logToWinston(
      'warn',
      message,
      enriched,
      isErrorObj ? (errorOrContext as Error) : undefined
    );
  }

  error(message: string, error?: Error, context?: LogContext): void {
    const enriched = this.enrichContext(context);
    if (!isProductionLike()) {
      const errorInfo = error
        ? {
            message: error.message,
            stack: error.stack,
            ...enriched,
          }
        : enriched;
      console.error(this.formatMessage('error', message, errorInfo));
    }
    this.logToWinston('error', message, enriched, error);
  }

  debug(message: string, context?: LogContext): void {
    const enriched = this.enrichContext(context);
    if (!isProductionLike() && isDevelopmentEnv()) {
      console.debug(this.formatMessage('debug', message, enriched));
    }
    this.logToWinston('debug', message, enriched);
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
