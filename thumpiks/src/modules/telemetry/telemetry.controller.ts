import type { Request, Response } from 'express';
import type { AuthRequest } from '../../types/auth';
import { verifyCanaryProbeToken } from '../../utils/canary-token.util';
import { logger } from '../../utils/logger';
import { MAX_PAYLOAD_BYTES } from './telemetry-redactor.util';
import {
  adminTelemetryQuerySchema,
  clientTelemetryBatchSchema,
  telemetrySummaryQuerySchema,
} from './telemetry.schema';
import {
  getAdminClientTelemetry,
  getTelemetrySummary,
  ingestClientEvents,
} from './telemetry.service';

export const telemetryController = {
  async ingestEvents(req: Request, res: Response): Promise<Response> {
    try {
      const rawBody = (req as Request & { rawBody?: Buffer }).rawBody;
      const byteLength = rawBody
        ? rawBody.byteLength
        : Buffer.byteLength(JSON.stringify(req.body ?? {}), 'utf8');

      if (byteLength > MAX_PAYLOAD_BYTES) {
        return res.status(413).json({
          success: false,
          error: 'Telemetry payload exceeds 32 KiB limit',
        });
      }

      const parsed = clientTelemetryBatchSchema.safeParse(req.body);
      if (!parsed.success) {
        return res.status(400).json({
          success: false,
          error: 'Invalid telemetry payload',
        });
      }

      const userId = (req as AuthRequest).user?.id ?? null;
      const userAgentHeader = req.headers['user-agent'];
      const userAgent =
        typeof userAgentHeader === 'string' ? userAgentHeader : null;

      const result = await ingestClientEvents(parsed.data.events, {
        userId,
        userAgent,
      });

      return res.status(202).json({
        success: true,
        accepted: result.accepted,
      });
    } catch (error) {
      logger.error(
        'Failed to ingest client telemetry events',
        error instanceof Error ? error : undefined
      );
      return res.status(500).json({
        success: false,
        error: 'Failed to record telemetry events',
      });
    }
  },

  async getSummary(req: Request, res: Response): Promise<Response> {
    res.set('Cache-Control', 'private, no-store');

    const authorized = verifyCanaryProbeToken(
      req.headers['x-canary-token'],
      process.env.CANARY_PROBE_TOKEN
    );
    if (!authorized) {
      return res.status(401).json({
        success: false,
        error: 'Unauthorized',
      });
    }

    const parsed = telemetrySummaryQuerySchema.safeParse(req.query);
    if (!parsed.success) {
      return res.status(400).json({
        success: false,
        error: 'Invalid summary query parameters',
      });
    }

    try {
      const summary = await getTelemetrySummary(parsed.data);
      return res.status(200).json(summary);
    } catch (error) {
      logger.error(
        'Failed to compute client telemetry summary',
        error instanceof Error ? error : undefined
      );
      return res.status(500).json({
        success: false,
        error: 'Failed to compute telemetry summary',
      });
    }
  },

  async getAdminTelemetry(req: Request, res: Response): Promise<Response> {
    const parsed = adminTelemetryQuerySchema.safeParse(req.query);
    if (!parsed.success) {
      return res.status(400).json({
        success: false,
        error: 'Invalid telemetry query parameters',
      });
    }

    try {
      const data = await getAdminClientTelemetry(parsed.data);
      return res.status(200).json({ success: true, data });
    } catch (error) {
      logger.error(
        'Failed to load admin client telemetry',
        error instanceof Error ? error : undefined
      );
      return res.status(500).json({
        success: false,
        error: 'Failed to load client telemetry',
      });
    }
  },
};
