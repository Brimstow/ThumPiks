import { Request, Response } from 'express';
import { AuthRequest } from '../../types/auth';
import { requireUser } from '../../middleware/auth.middleware';
import { isZodError } from '../../utils/json-validation';
import { logger } from '../../utils/logger';
import * as crypto from 'crypto';
import {
  consumeWatermarkFreeExport,
  refundWatermarkFreeExport,
  isCleanOriginalExpired,
} from './watermark.service';
import { getCurrentSubscription } from '../subscription/subscription.service';
import { isPaidSubscriptionActive } from '../subscription/subscription.config';
import {
  getThumbnailService,
  getPrisma,
  getImageProcessingService,
} from './thumbnail.shared';
import {
  normalizeThumbnailImageUrl,
  isAllowedRedirectImageUrl,
  isDataUri,
  parseAndValidateInlineImage,
} from './thumbnail-image.util';
import { sanitizeThumbnailForPlan } from './thumbnail-sanitizer.util';
import { CanvasDocumentSchema, stripNulBytes } from './types';

// Apply edits to thumbnail endpoint
export const applyEdits = async (req: AuthRequest, res: Response) => {
  try {
    const user = requireUser(req, res);
    if (!user) return;

    const id = req.params.id as string;
    const { edits, canvasDocument, watermarkFree } = req.body as {
      edits?: Record<string, unknown>;
      canvasDocument?: unknown;
      watermarkFree?: boolean;
    };

    if (!id) {
      return res.status(400).json({ error: 'Thumbnail ID is required' });
    }

    let validatedCanvasDoc:
      | ReturnType<
          typeof stripNulBytes<ReturnType<typeof CanvasDocumentSchema.parse>>
        >
      | undefined;
    if (canvasDocument !== undefined) {
      const parsed = CanvasDocumentSchema.safeParse(canvasDocument);
      if (!parsed.success) {
        return res.status(400).json({
          error: 'Invalid canvasDocument payload',
          details: parsed.error.issues.map(i => ({
            path: i.path.join('.'),
            message: i.message,
          })),
        });
      }
      validatedCanvasDoc = stripNulBytes(parsed.data);
    }

    const thumbnail = await getThumbnailService().getThumbnailById(id);

    if (!thumbnail) {
      return res.status(404).json({ error: 'Thumbnail not found' });
    }

    // Check if user owns this thumbnail
    if (thumbnail.userId !== user.id) {
      return res.status(403).json({ error: 'Forbidden' });
    }

    // Process the image with the edits
    let processedImageUrl = thumbnail.imageUrl;
    let consumedWatermarkFree = false;
    const subscription = await getCurrentSubscription(user.id);
    const isFreeTier = !isPaidSubscriptionActive(subscription);
    let renderedCleanImage = false;
    let didApplyEdits = false;
    try {
      // Only process if there are actual edits
      if (edits && Object.keys(edits).length > 0) {
        didApplyEdits = true;
        // Check if free-tier watermark should be baked into the processed image
        let needsWatermark = isFreeTier;

        // If user requests watermark-free and has quota, skip the watermark
        if (needsWatermark && watermarkFree) {
          const wmResult = await consumeWatermarkFreeExport(user.id);
          if (wmResult.success) {
            consumedWatermarkFree = true;
            needsWatermark = false;
          } else {
            return res.status(403).json({
              error: 'No watermark-free exports remaining this month',
              remaining: wmResult.remaining,
            });
          }
        }

        // Use clean original as source if available and user is getting watermark-free
        const sourceImageUrl =
          !needsWatermark &&
          thumbnail.originalImageUrl &&
          !isCleanOriginalExpired(thumbnail.createdAt)
            ? thumbnail.originalImageUrl
            : thumbnail.imageUrl;

        const processedImagePath =
          await getImageProcessingService().applyEditsToImage(
            sourceImageUrl,
            edits,
            id,
            { applyFreemiumWatermark: needsWatermark }
          );
        processedImageUrl =
          getImageProcessingService().getProcessedImageUrl(processedImagePath);
        renderedCleanImage = !needsWatermark;
      }
    } catch (processingError) {
      logger.error(
        'Error processing image',
        processingError instanceof Error
          ? processingError
          : new Error(String(processingError))
      );
      if (consumedWatermarkFree) {
        try {
          await refundWatermarkFreeExport(user.id);
        } catch (refundError) {
          logger.error(
            'Failed to refund watermark-free export quota',
            refundError instanceof Error
              ? refundError
              : new Error(String(refundError)),
            { userId: user.id, thumbnailId: id }
          );
        }
      }
      return res.status(503).json({
        error: 'Failed to process thumbnail image. Please try again.',
      });
    }

    // Store the edits and optional layered canvasDocument in the parameters field
    const existingParams =
      thumbnail.parameters && typeof thumbnail.parameters === 'object'
        ? (thumbnail.parameters as Record<string, unknown>)
        : {};

    const updatedParameters: Record<string, unknown> = {
      ...existingParams,
      edits: edits !== undefined ? edits : (existingParams.edits ?? {}),
      processedImageUrl, // Store the processed image URL
    };
    if (didApplyEdits) {
      delete updatedParameters.surgicalEditWatermarked;
      delete updatedParameters.surgicalEditWatermarkedEditCount;
      if (renderedCleanImage) {
        delete updatedParameters.plateWatermarked;
      }
    }
    if (validatedCanvasDoc !== undefined) {
      updatedParameters.canvasDocument = validatedCanvasDoc;
    }

    const updatedThumbnail = await getThumbnailService().updateThumbnail(id, {
      parameters: updatedParameters,
      // Update the imageUrl to point to the processed image
      imageUrl: processedImageUrl,
    });

    return res.status(200).json({
      message: 'Edits applied successfully',
      thumbnail: sanitizeThumbnailForPlan(updatedThumbnail, isFreeTier),
    });
  } catch (error) {
    if (isZodError(error)) {
      return res.status(400).json({
        error: 'Invalid thumbnail parameters',
        details: error.issues.map(i => ({
          path: i.path.join('.'),
          message: i.message,
        })),
      });
    }
    logger.error(
      'Error applying edits to thumbnail',
      error instanceof Error ? error : new Error(String(error))
    );
    return res.status(500).json({ error: 'Internal server error' });
  }
};

// Apply AI style transfer to thumbnail endpoint
export const applyStyleTransfer = async (req: AuthRequest, res: Response) => {
  try {
    const user = requireUser(req, res);
    if (!user) return;

    const id = req.params.id as string;
    if (!id) {
      return res.status(400).json({ error: 'Thumbnail ID is required' });
    }

    const thumbnail = await getThumbnailService().getThumbnailById(id);

    if (!thumbnail) {
      return res.status(404).json({ error: 'Thumbnail not found' });
    }

    // Check if user owns this thumbnail
    if (thumbnail.userId !== user.id) {
      return res.status(403).json({ error: 'Forbidden' });
    }

    // Style transfer logic here
    const updatedThumbnail = await getThumbnailService().updateThumbnail(id, {
      parameters: {
        ...(typeof thumbnail.parameters === 'object'
          ? thumbnail.parameters
          : {}),
        styleTransfer: true,
      },
    });

    const subscription = await getCurrentSubscription(user.id);
    return res.status(200).json({
      thumbnail: sanitizeThumbnailForPlan(
        updatedThumbnail,
        !isPaidSubscriptionActive(subscription)
      ),
    });
  } catch (error) {
    logger.error(
      'Error applying style transfer',
      error instanceof Error ? error : new Error(String(error))
    );
    return res.status(500).json({ error: 'Internal server error' });
  }
};

// Apply AI image enhancement to thumbnail endpoint
export const applyImageEnhancement = async (
  req: AuthRequest,
  res: Response
) => {
  try {
    const user = requireUser(req, res);
    if (!user) return;

    const id = req.params.id as string;
    if (!id) {
      return res.status(400).json({ error: 'Thumbnail ID is required' });
    }

    const thumbnail = await getThumbnailService().getThumbnailById(id);

    if (!thumbnail) {
      return res.status(404).json({ error: 'Thumbnail not found' });
    }

    // Check if user owns this thumbnail
    if (thumbnail.userId !== user.id) {
      return res.status(403).json({ error: 'Forbidden' });
    }

    // Image enhancement logic here
    const updatedThumbnail = await getThumbnailService().updateThumbnail(id, {
      parameters: {
        ...(typeof thumbnail.parameters === 'object'
          ? thumbnail.parameters
          : {}),
        imageEnhancement: true,
      },
    });

    const subscription = await getCurrentSubscription(user.id);
    return res.status(200).json({
      thumbnail: sanitizeThumbnailForPlan(
        updatedThumbnail,
        !isPaidSubscriptionActive(subscription)
      ),
    });
  } catch (error) {
    logger.error(
      'Error applying image enhancement',
      error instanceof Error ? error : new Error(String(error))
    );
    return res.status(500).json({ error: 'Internal server error' });
  }
};

// Generate shareable link for thumbnail
export const generateShareLink = async (req: AuthRequest, res: Response) => {
  try {
    const user = requireUser(req, res);
    if (!user) return;

    const id = req.params.id as string;
    if (!id) {
      return res.status(400).json({ error: 'Thumbnail ID is required' });
    }

    const thumbnail = await getThumbnailService().getThumbnailById(id);

    if (!thumbnail) {
      return res.status(404).json({ error: 'Thumbnail not found' });
    }

    // Check if user owns this thumbnail
    if (thumbnail.userId !== user.id) {
      return res.status(403).json({ error: 'Forbidden' });
    }

    // Generate a unique share token
    const shareToken = crypto.randomBytes(32).toString('hex');

    // Store the share token in the thumbnail parameters
    const updatedParameters = {
      ...(typeof thumbnail.parameters === 'object' ? thumbnail.parameters : {}),
      shareToken,
      shareExpiresAt: new Date(Date.now() + 30 * 24 * 60 * 60 * 1000), // Expires in 30 days
    };

    await getThumbnailService().updateThumbnail(id, {
      parameters: updatedParameters,
    });

    // Generate the shareable URL
    const shareUrl = `${req.protocol}://${req.get('host')}/api/thumbnails/share/${shareToken}`;

    return res.status(200).json({
      message: 'Share link generated successfully',
      shareUrl,
      shareToken,
      expiresAt: updatedParameters.shareExpiresAt,
    });
  } catch (error) {
    logger.error(
      'Error generating share link',
      error instanceof Error ? error : new Error(String(error))
    );
    return res.status(500).json({ error: 'Internal server error' });
  }
};

// Access shared thumbnail
export const accessSharedThumbnail = async (req: Request, res: Response) => {
  try {
    const token = req.params.token as string;

    if (!token) {
      return res.status(400).json({ error: 'Share token is required' });
    }

    // Find thumbnail by share token using JSON path filter with strict allowlist projection
    const thumbnail = await getPrisma().thumbnail.findFirst({
      where: {
        parameters: {
          path: ['shareToken'],
          equals: token,
        },
        deletedAt: null,
      },
      select: {
        id: true,
        title: true,
        imageUrl: true,
        displayImageUrl: true,
        editCount: true,
        prompt: true,
        createdAt: true,
        parameters: true,
        User: {
          select: { name: true },
        },
      },
    });

    if (!thumbnail) {
      return res.status(404).json({ error: 'Shared thumbnail not found' });
    }

    // Check if share link has expired
    const shareExpiresAt =
      thumbnail.parameters &&
      typeof thumbnail.parameters === 'object' &&
      'shareExpiresAt' in thumbnail.parameters
        ? thumbnail.parameters.shareExpiresAt
        : null;

    if (shareExpiresAt && new Date(String(shareExpiresAt)) < new Date()) {
      return res.status(410).json({ error: 'Share link has expired' });
    }

    const normalizedUrl = normalizeThumbnailImageUrl(
      thumbnail.id,
      thumbnail.displayImageUrl,
      thumbnail.imageUrl,
      thumbnail.editCount
    );
    const versionSuffix =
      typeof thumbnail.editCount === 'number' && thumbnail.editCount > 0
        ? `?v=${thumbnail.editCount}`
        : '';
    const sharedImageUrl = normalizedUrl.startsWith('/api/thumbnails/')
      ? `/api/thumbnails/share/${encodeURIComponent(token)}/image${versionSuffix}`
      : normalizedUrl;

    return res.status(200).json({
      thumbnail: {
        id: thumbnail.id,
        title: thumbnail.title,
        imageUrl: sharedImageUrl,
        prompt: thumbnail.prompt,
        createdAt: thumbnail.createdAt,
        user: {
          name: thumbnail.User?.name ?? null,
        },
      },
    });
  } catch (error) {
    logger.error(
      'Error accessing shared thumbnail',
      error instanceof Error ? error : new Error(String(error))
    );
    return res.status(500).json({ error: 'Internal server error' });
  }
};

// Public shared thumbnail image serving endpoint (no auth; gated by shareToken)
export const accessSharedThumbnailImage = async (
  req: Request,
  res: Response
) => {
  try {
    const token = req.params.token as string;

    if (!token) {
      return res.status(400).json({ error: 'Share token is required' });
    }

    const thumbnail = await getPrisma().thumbnail.findFirst({
      where: {
        parameters: {
          path: ['shareToken'],
          equals: token,
        },
        deletedAt: null,
      },
      select: {
        id: true,
        imageUrl: true,
        displayImageUrl: true,
        editCount: true,
        parameters: true,
      },
    });

    if (!thumbnail) {
      return res.status(404).json({ error: 'Shared thumbnail not found' });
    }

    const shareExpiresAt =
      thumbnail.parameters &&
      typeof thumbnail.parameters === 'object' &&
      'shareExpiresAt' in thumbnail.parameters
        ? thumbnail.parameters.shareExpiresAt
        : null;

    if (shareExpiresAt && new Date(String(shareExpiresAt)) < new Date()) {
      return res.status(410).json({ error: 'Share link has expired' });
    }

    res.set({
      'Cache-Control': 'private, no-store',
      'Referrer-Policy': 'no-referrer',
      'X-Content-Type-Options': 'nosniff',
      'Content-Security-Policy': "default-src 'none'; sandbox",
      'Cross-Origin-Resource-Policy': 'cross-origin',
      'Content-Disposition': 'inline',
    });

    if (
      thumbnail.displayImageUrl &&
      !thumbnail.displayImageUrl.startsWith('/api/thumbnails/') &&
      !isDataUri(thumbnail.displayImageUrl)
    ) {
      if (isAllowedRedirectImageUrl(thumbnail.displayImageUrl)) {
        return res.redirect(302, thumbnail.displayImageUrl);
      }
      return res.status(404).json({ error: 'Image not available' });
    }

    if (!thumbnail.imageUrl) {
      return res.status(404).json({ error: 'Image not found' });
    }

    if (isAllowedRedirectImageUrl(thumbnail.imageUrl)) {
      return res.redirect(302, thumbnail.imageUrl);
    }

    if (!isDataUri(thumbnail.imageUrl)) {
      return res.status(404).json({ error: 'Image not available' });
    }

    const parsed = parseAndValidateInlineImage(thumbnail.imageUrl);
    if (!parsed) {
      return res.status(415).json({ error: 'Unsupported image format' });
    }

    res.set('Content-Type', parsed.mimeType);
    return res.status(200).send(parsed.buffer);
  } catch (error) {
    logger.error(
      'Error serving shared thumbnail image',
      error instanceof Error ? error : new Error(String(error))
    );
    return res.status(500).json({ error: 'Internal server error' });
  }
};

// Revoke share link
export const revokeShareLink = async (req: AuthRequest, res: Response) => {
  try {
    const user = requireUser(req, res);
    if (!user) return;

    const id = req.params.id as string;
    if (!id) {
      return res.status(400).json({ error: 'Thumbnail ID is required' });
    }

    const thumbnail = await getThumbnailService().getThumbnailById(id);

    if (!thumbnail) {
      return res.status(404).json({ error: 'Thumbnail not found' });
    }

    // Check if user owns this thumbnail
    if (thumbnail.userId !== user.id) {
      return res.status(403).json({ error: 'Forbidden' });
    }

    // Remove share token from parameters
    const updatedParameters: Record<string, unknown> = {
      ...(typeof thumbnail.parameters === 'object' ? thumbnail.parameters : {}),
    };
    delete updatedParameters.shareToken;
    delete updatedParameters.shareExpiresAt;

    const updatedThumbnail = await getThumbnailService().updateThumbnail(id, {
      parameters: updatedParameters,
    });

    const subscription = await getCurrentSubscription(user.id);
    return res.status(200).json({
      message: 'Share link revoked successfully',
      thumbnail: sanitizeThumbnailForPlan(
        updatedThumbnail,
        !isPaidSubscriptionActive(subscription)
      ),
    });
  } catch (error) {
    logger.error(
      'Error revoking share link',
      error instanceof Error ? error : new Error(String(error))
    );
    return res.status(500).json({ error: 'Internal server error' });
  }
};

// Set thumbnail as featured for its project
export const setAsFeatured = async (req: AuthRequest, res: Response) => {
  try {
    const user = requireUser(req, res);
    if (!user) return;

    const id = req.params.id as string;
    if (!id) {
      return res.status(400).json({ error: 'Thumbnail ID is required' });
    }

    const thumbnail = await getThumbnailService().getThumbnailById(id);

    if (!thumbnail) {
      return res.status(404).json({ error: 'Thumbnail not found' });
    }

    // Check if user owns this thumbnail
    if (thumbnail.userId !== user.id) {
      return res.status(403).json({ error: 'Forbidden' });
    }

    // Set this thumbnail as featured for its project
    const updatedThumbnail = await getThumbnailService().setThumbnailAsFeatured(
      id,
      thumbnail.projectId
    );

    return res.status(200).json({
      message: 'Thumbnail set as featured successfully',
      thumbnail: updatedThumbnail,
    });
  } catch (error: unknown) {
    const errMsg = error instanceof Error ? error.message : '';
    if (errMsg === 'Thumbnail does not belong to this project') {
      return res.status(400).json({ error: errMsg });
    }

    logger.error(
      'Error setting thumbnail as featured',
      error instanceof Error ? error : new Error(String(error))
    );
    return res.status(500).json({ error: 'Internal server error' });
  }
};

// Recategorize thumbnail platform
export const recategorizeThumbnail = async (
  req: AuthRequest,
  res: Response
) => {
  try {
    const user = requireUser(req, res);
    if (!user) return;

    const id = req.params.id as string;
    if (!id) {
      return res.status(400).json({ error: 'Thumbnail ID is required' });
    }

    const { platform } = req.body;
    const validPlatforms = ['youtube', 'tiktok', 'instagram', 'twitter'];
    if (!platform || !validPlatforms.includes(platform)) {
      return res.status(400).json({
        error: `Invalid platform. Must be one of: ${validPlatforms.join(', ')}`,
      });
    }

    const thumbnail = await getThumbnailService().recategorizeThumbnail(
      id,
      platform,
      user.id
    );

    const subscription = await getCurrentSubscription(user.id);
    return res.status(200).json({
      thumbnail: sanitizeThumbnailForPlan(
        thumbnail,
        !isPaidSubscriptionActive(subscription)
      ),
    });
  } catch (error: unknown) {
    const errMsg = error instanceof Error ? error.message : '';
    if (errMsg === 'Thumbnail not found') {
      return res.status(404).json({ error: 'Thumbnail not found' });
    }
    if (errMsg === 'Not authorized') {
      return res.status(403).json({ error: 'Forbidden' });
    }
    logger.error(
      'Error recategorizing thumbnail',
      error instanceof Error ? error : new Error(String(error))
    );
    return res.status(500).json({ error: 'Failed to recategorize thumbnail' });
  }
};

// Get available AI styles
export const getAvailableStyles = async (_req: Request, res: Response) => {
  try {
    const styles = [
      { id: 'bold', name: 'Bold', description: 'Bold and impactful style' },
      {
        id: 'minimal',
        name: 'Minimal',
        description: 'Clean and minimal design',
      },
      { id: 'colorful', name: 'Colorful', description: 'Vibrant and colorful' },
      {
        id: 'professional',
        name: 'Professional',
        description: 'Business-ready style',
      },
    ];

    return res.status(200).json({ styles });
  } catch (error) {
    logger.error(
      'Error fetching available styles',
      error instanceof Error ? error : new Error(String(error))
    );
    return res.status(500).json({ error: 'Internal server error' });
  }
};

// Get available AI enhancements
export const getAvailableEnhancements = async (
  _req: Request,
  res: Response
) => {
  try {
    const enhancements = [
      {
        id: 'upscale',
        name: 'Upscale',
        description: 'Increase image resolution',
      },
      { id: 'enhance', name: 'Enhance', description: 'Improve image quality' },
      { id: 'colorize', name: 'Colorize', description: 'Add vibrant colors' },
      { id: 'stylize', name: 'Stylize', description: 'Apply artistic styles' },
    ];

    return res.status(200).json({ enhancements });
  } catch (error) {
    logger.error(
      'Error fetching available enhancements',
      error instanceof Error ? error : new Error(String(error))
    );
    return res.status(500).json({ error: 'Internal server error' });
  }
};
