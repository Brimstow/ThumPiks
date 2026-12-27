import type { Response } from 'express';
import type { AuthRequest } from '../../types/auth';
import { requireUser } from '../../middleware/auth.middleware';
import { logger } from '../../utils/logger';
import {
  generateThumbnailVariants,
  type GenerateVariantsInput,
} from './thumbnail-variant-generation.service';

export async function generateVariantsHandler(
  req: AuthRequest,
  res: Response
): Promise<Response | void> {
  const user = requireUser(req, res);
  if (!user) return;

  try {
    const hasIdempotencyHeader = Object.prototype.hasOwnProperty.call(
      req.headers,
      'idempotency-key'
    );
    const rawHeader = req.headers['idempotency-key'];
    const idempotencyDeps = hasIdempotencyHeader
      ? {
          idempotencyKeyPresent: true,
          idempotencyKey:
            typeof rawHeader === 'string'
              ? rawHeader
              : Array.isArray(rawHeader) && rawHeader.length === 1
                ? (rawHeader[0] ?? '')
                : '',
        }
      : {};

    const result = await generateThumbnailVariants(
      user.id,
      (req.body ?? {}) as GenerateVariantsInput,
      idempotencyDeps
    );

    if (result.headers) {
      for (const [headerName, headerValue] of Object.entries(result.headers)) {
        res.set(headerName, headerValue);
      }
    }

    return res.status(result.statusCode).json(result.body);
  } catch (error: unknown) {
    logger.error(
      'Error generating thumbnail variants',
      error instanceof Error ? error : new Error(String(error)),
      { userId: user.id }
    );
    return res.status(500).json({
      error: 'Failed to generate thumbnail variants',
    });
  }
}
