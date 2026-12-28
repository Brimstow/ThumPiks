import type { Response } from 'express';
import type { AuthRequest } from '../../types/auth';
import { requireUser } from '../../middleware/auth.middleware';
import { logger } from '../../utils/logger';
import { emitAnalyticsEvent } from '../../events/event-emitter';
import {
  ExportError,
  exportThumbnailForUser,
} from './thumbnail-export.service';
import { exportFeedMockForUser } from './thumbnail-feed-mock.service';

function formatAttachmentDisposition(filename: string): string {
  const safe =
    filename.replace(/[^a-zA-Z0-9._-]/g, '').slice(0, 80) ||
    'thumbnail-export.png';
  return `attachment; filename="${safe}"`;
}

export async function exportThumbnail(
  req: AuthRequest,
  res: Response
): Promise<Response | void> {
  const user = requireUser(req, res);
  if (!user) return;

  const id = req.params.id;
  if (!id || typeof id !== 'string') {
    return res.status(400).json({ error: 'Thumbnail ID is required' });
  }

  try {
    const exported = await exportThumbnailForUser(user.id, id, {
      width: req.query.width,
      height: req.query.height,
      format: req.query.format,
    });

    // Explicitly set Content-Type AFTER Content-Disposition to avoid extension sniffing
    res.set({
      'Content-Type': 'image/png',
      'Content-Disposition': formatAttachmentDisposition(exported.filename),
      'Content-Length': String(exported.buffer.length),
      'Cache-Control': 'private, no-store',
      Vary: 'Authorization, Cookie',
      'X-Content-Type-Options': 'nosniff',
      'Content-Security-Policy': "default-src 'none'; sandbox",
    });

    res.status(200).send(exported.buffer);

    try {
      emitAnalyticsEvent(user.id, 'download', 'thumbnail', id, {
        downloadType: 'cli_export',
        width: exported.width,
        height: exported.height,
      });
    } catch {
      // Analytics is strictly non-fatal after binary response has been sent
    }
    return;
  } catch (error: unknown) {
    if (error instanceof ExportError) {
      return res.status(error.statusCode).json({
        error: error.message,
        code: error.code,
      });
    }
    logger.error(
      'Error exporting thumbnail',
      error instanceof Error ? error : new Error(String(error)),
      { userId: user.id, thumbnailId: id }
    );
    return res.status(500).json({ error: 'Failed to export thumbnail' });
  }
}

export async function exportFeedMock(
  req: AuthRequest,
  res: Response
): Promise<Response | void> {
  const user = requireUser(req, res);
  if (!user) return;

  const id = req.params.id;
  if (!id || typeof id !== 'string') {
    return res.status(400).json({ error: 'Thumbnail ID is required' });
  }

  try {
    const title =
      typeof req.query.title === 'string' ? req.query.title : undefined;
    const duration =
      typeof req.query.duration === 'string' ? req.query.duration : undefined;

    const mock = await exportFeedMockForUser(user.id, id, { title, duration });

    res.set({
      'Content-Type': 'image/png',
      'Content-Disposition': formatAttachmentDisposition(mock.filename),
      'Content-Length': String(mock.buffer.length),
      'Cache-Control': 'private, no-store',
      Vary: 'Authorization, Cookie',
      'X-Content-Type-Options': 'nosniff',
      'Content-Security-Policy': "default-src 'none'; sandbox",
    });

    return res.status(200).send(mock.buffer);
  } catch (error: unknown) {
    if (error instanceof ExportError) {
      return res.status(error.statusCode).json({
        error: error.message,
        code: error.code,
      });
    }
    logger.error(
      'Error rendering YouTube feed mock',
      error instanceof Error ? error : new Error(String(error)),
      { userId: user.id, thumbnailId: id }
    );
    return res.status(500).json({ error: 'Failed to render feed mock' });
  }
}
