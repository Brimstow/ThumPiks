import express, {
  Router,
  type ErrorRequestHandler,
  type NextFunction,
  type Request,
  type RequestHandler,
  type Response,
} from 'express';
import { optionalAuth } from '../../middleware/auth.middleware';
import {
  createLimiter,
  getTrustedClientIp,
} from '../../middleware/security.middleware';
import { MAX_PAYLOAD_BYTES } from './telemetry-redactor.util';
import { telemetryController } from './telemetry.controller';

function enforceTelemetryJsonContentType(
  req: Request,
  res: Response,
  next: NextFunction
): void {
  const raw = req.headers['content-type'];
  const header = typeof raw === 'string' ? raw : '';
  const essence = (header.split(';')[0] ?? '').trim().toLowerCase();
  if (essence !== 'application/json') {
    res.status(415).json({
      success: false,
      error: 'Content-Type must be application/json',
    });
    return;
  }
  next();
}

function enforceTelemetryContentLength(
  req: Request,
  res: Response,
  next: NextFunction
): void {
  const header = req.headers['content-length'];
  if (typeof header === 'string') {
    const len = Number(header);
    if (Number.isFinite(len) && len > MAX_PAYLOAD_BYTES) {
      res.status(413).json({
        success: false,
        error: 'Telemetry payload exceeds 32 KiB limit',
      });
      return;
    }
  }
  next();
}

interface TelemetryBodyParserError {
  type?: string;
  status?: number;
  statusCode?: number;
}

function handleTelemetryBodyParserError(
  err: TelemetryBodyParserError | undefined,
  _req: Request,
  res: Response,
  next: NextFunction
): void {
  if (!err) {
    next();
    return;
  }
  const status = err.status ?? err.statusCode;
  if (err.type === 'entity.too.large' || status === 413) {
    res.status(413).json({
      success: false,
      error: 'Telemetry payload exceeds 32 KiB limit',
    });
    return;
  }
  if (
    err.type === 'charset.unsupported' ||
    err.type === 'encoding.unsupported' ||
    status === 415
  ) {
    res.status(415).json({
      success: false,
      error: 'Unsupported Content-Type encoding or charset',
    });
    return;
  }
  if (
    err.type === 'entity.parse.failed' ||
    err.type === 'request.aborted' ||
    status === 400
  ) {
    res.status(400).json({
      success: false,
      error: 'Malformed JSON telemetry payload',
    });
    return;
  }
  next(err);
}

export interface TelemetryGuardOptions {
  rateLimitPoints?: number;
  rateLimitDurationSec?: number;
  keyPrefix?: string;
  summaryKeyPrefix?: string;
}

export type TelemetryIngestGuards = readonly [
  RequestHandler,
  RequestHandler,
  RequestHandler,
  RequestHandler,
  ErrorRequestHandler,
];

export function createTelemetryIngestGuards(
  options?: TelemetryGuardOptions
): TelemetryIngestGuards {
  const telemetryRateLimit = createLimiter({
    points: options?.rateLimitPoints ?? 30,
    duration: options?.rateLimitDurationSec ?? 60,
    keyPrefix: options?.keyPrefix ?? 'client-telemetry',
    message: 'Too many telemetry requests. Please slow down.',
    keyGenerator: req => getTrustedClientIp(req),
    logLabel: 'client-telemetry',
    failOpen: true,
  });

  const json32kb = express.json({
    limit: MAX_PAYLOAD_BYTES,
    type: 'application/json',
    strict: true,
    verify: (req: Request & { rawBody?: Buffer }, _res, buf: Buffer) => {
      req.rawBody = buf;
    },
  });

  return [
    enforceTelemetryJsonContentType,
    enforceTelemetryContentLength,
    telemetryRateLimit,
    json32kb,
    handleTelemetryBodyParserError,
  ] as const;
}

export const defaultTelemetryIngestGuards: TelemetryIngestGuards =
  createTelemetryIngestGuards();

export function createTelemetryRoutes(
  options?: TelemetryGuardOptions & { includeIngestGuards?: boolean }
): Router {
  const router = Router();
  const includeGuards = options?.includeIngestGuards ?? true;
  const guards = includeGuards ? createTelemetryIngestGuards(options) : [];

  const telemetrySummaryRateLimit = createLimiter({
    points: 60,
    duration: 60,
    keyPrefix: options?.summaryKeyPrefix ?? 'rl:telemetry:summary:',
    message: 'Too many telemetry summary requests. Please slow down.',
    keyGenerator: req => getTrustedClientIp(req),
    logLabel: 'client-telemetry-summary',
    failOpen: true,
  });

  router.post(
    '/client-events',
    ...guards,
    optionalAuth,
    (req: Request, res: Response) => {
      void telemetryController.ingestEvents(req, res);
    }
  );

  router.get('/summary', telemetrySummaryRateLimit, (req, res) => {
    void telemetryController.getSummary(req, res);
  });

  return router;
}

export const telemetryRoutesWithPreParser = createTelemetryRoutes({
  includeIngestGuards: false,
});

const telemetryRoutes = createTelemetryRoutes();
export default telemetryRoutes;
