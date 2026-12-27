import express, {
  Router,
  type NextFunction,
  type Request,
  type Response,
} from 'express';
import { optionalAuth } from '../../middleware/auth.middleware';
import {
  createLimiter,
  getTrustedClientIp,
} from '../../middleware/security.middleware';
import { MAX_PAYLOAD_BYTES } from './telemetry-redactor.util';
import { telemetryController } from './telemetry.controller';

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

function handleJsonSizeError(
  err: { type?: string; status?: number } | undefined,
  _req: Request,
  res: Response,
  next: NextFunction
): void {
  if (err && (err.type === 'entity.too.large' || err.status === 413)) {
    res.status(413).json({
      success: false,
      error: 'Telemetry payload exceeds 32 KiB limit',
    });
    return;
  }
  next(err);
}

export interface TelemetryGuardOptions {
  rateLimitPoints?: number;
  rateLimitDurationSec?: number;
  keyPrefix?: string;
}

export function createTelemetryIngestGuards(options?: TelemetryGuardOptions) {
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
    limit: '32kb',
    strict: true,
    verify: (req: Request & { rawBody?: Buffer }, _res, buf: Buffer) => {
      req.rawBody = buf;
    },
  });

  return [
    enforceTelemetryContentLength,
    telemetryRateLimit,
    json32kb,
    handleJsonSizeError,
  ] as const;
}

export const defaultTelemetryIngestGuards = createTelemetryIngestGuards();

export function createTelemetryRoutes(
  options?: TelemetryGuardOptions & { includeIngestGuards?: boolean }
): Router {
  const router = Router();
  const includeGuards = options?.includeIngestGuards ?? true;
  const guards = includeGuards ? createTelemetryIngestGuards(options) : [];

  router.post(
    '/client-events',
    ...guards,
    optionalAuth,
    (req: Request, res: Response) => {
      void telemetryController.ingestEvents(req, res);
    }
  );

  router.get('/summary', (req, res) => {
    void telemetryController.getSummary(req, res);
  });

  return router;
}

export const telemetryRoutesWithPreParser = createTelemetryRoutes({
  includeIngestGuards: false,
});

const telemetryRoutes = createTelemetryRoutes();
export default telemetryRoutes;
