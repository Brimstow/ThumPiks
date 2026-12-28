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

  const result = await performSurgicalEdit(
    user.id,
    id,
    (req.body ?? {}) as SurgicalEditInput
  );
  return res.status(result.statusCode).json(result.body);
}
