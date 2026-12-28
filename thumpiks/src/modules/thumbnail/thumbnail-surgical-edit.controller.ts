import type { Response } from 'express';
import type { AuthRequest } from '../../types/auth';
import { requireUser } from '../../middleware/auth.middleware';
import {
  performSurgicalEdit,
  type SurgicalEditInput,
} from './thumbnail-surgical-edit.service';

export async function surgicalEditHandler(
  req: AuthRequest,
  res: Response
): Promise<Response | void> {
  const user = requireUser(req, res);
  if (!user) return;

  const id = req.params.id;
  if (!id || typeof id !== 'string') {
    return res.status(400).json({ error: 'Thumbnail ID is required' });
  }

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

  const result = await performSurgicalEdit(
    user.id,
    id,
    (req.body ?? {}) as SurgicalEditInput,
    idempotencyDeps
  );
  if (result.headers) {
    for (const [headerName, headerValue] of Object.entries(result.headers)) {
      res.set(headerName, headerValue);
    }
  }
  return res.status(result.statusCode).json(result.body);
}
