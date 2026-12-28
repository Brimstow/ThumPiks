import { Response } from 'express';
import { AuthRequest } from '../../types/auth';
import { requireUser } from '../../middleware/auth.middleware';
import { logger } from '../../utils/logger';
import {
  openRouterService,
  replicateService,
  falService,
  ensureBase64,
  ensureUrl,
} from './thumbnail.shared';
import {
  smartDecomposeService,
  ImageInputError,
} from './smart-decompose.service';
import { getFaceSwapService } from './replicate-face-swap.service';
import {
  resolveModelFromTier,
  getCreditCostForTier,
  getFlatToolCreditCost,
  getTierCapability,
  validateModelTier,
} from './model-tiers.config';
import { deductCreditsWithReceipt } from '../credit/credit.service';
import {
  safeRefundCredits,
  safeRefundPartialCredits,
} from '../credit/credit-refund.util';
import { getAIPriorityQueue } from './ai-priority-queue.service';
import type { AIJobParams } from './ai-priority-queue.service';
import { getCurrentSubscription } from '../subscription/subscription.service';
import { emitAnalyticsEvent } from '../../events/event-emitter';
import { watermarkImageUrls } from './watermark.service';
import { SafeUrlError } from '../../utils/safe-fetch.util';

function respondAiError(
  res: Response,
  error: unknown,
  fallbackMessage: string,
  refundPending = false
): Response {
  const extra = refundPending ? { refundPending: true } : {};
  if (error instanceof SafeUrlError || error instanceof ImageInputError) {
    return res
      .status(error.statusCode)
      .json({ error: error.message, ...extra });
  }
  return res.status(500).json({
    error: error instanceof Error ? error.message : fallbackMessage,
    ...extra,
  });
}

/**
 * Inpaint - edit specific areas of an image with mask + prompt
 * Model: google/gemini-nano-banana-3 (configurable via OPENROUTER_MODEL_INPAINT)
 */
export const aiInpaint = async (req: AuthRequest, res: Response) => {
  try {
    const user = requireUser(req, res);
    if (!user) return;

    const { image, mask, prompt, tier } = req.body;

    if (!image || !prompt) {
      return res.status(400).json({
        error: 'Image and prompt are required',
      });
    }

    if (!openRouterService.isConfigured()) {
      return res.status(503).json({
        error: 'AI service not configured. Please set OPENROUTER_API_KEY.',
      });
    }

    // Resolve model strictly from validated tier (never trust client modelOverride)
    const tierCheck = validateModelTier(tier, 'inpaint');
    if (!tierCheck.ok) {
      return res.status(400).json({
        error: tierCheck.error,
        code: tierCheck.code,
      });
    }
    const effectiveTier = tierCheck.tier;
    const resolvedModel = resolveModelFromTier(effectiveTier, 'inpaint');
    const model = resolvedModel || openRouterService.getModelForTool('inpaint');
    logger.info('AI Inpaint using model', {
      model,
      tier: effectiveTier,
    });

    // Credit check & atomic deduction (before API call)
    const creditCost = getCreditCostForTier(effectiveTier, 'inpaint');
    const receipt = await deductCreditsWithReceipt(
      user.id,
      creditCost,
      `AI inpaint - ${tier || 'default'} tier`
    );
    if (!receipt) {
      return res.status(402).json({
        error: 'Insufficient credits',
        required: creditCost,
      });
    }

    try {
      // Ensure image is base64 — frontend may send HTTP URLs (YouTube fallback, Cloudinary, etc.)
      const imageBase64 = await ensureBase64(image);

      // Build the direct executor
      const directExecutor = async () => {
        const urls = await openRouterService.inpaintImage(
          imageBase64,
          mask || '',
          prompt,
          resolvedModel || undefined
        );
        return { images: urls };
      };

      let imageUrls: string[];

      // Route through priority queue (Ultra Pro users dequeue first)
      const aiQueue = getAIPriorityQueue();
      if (aiQueue.isReady()) {
        const subscription = await getCurrentSubscription(user.id);
        const planType = subscription?.planType || 'free';
        const jobParams: AIJobParams = {
          operationType: 'inpaint',
          userId: user.id,
          planType,
          provider: 'openrouter',
          model,
          tier: tier || 'default',
          payload: {
            image: imageBase64,
            mask: mask || '',
            prompt,
            model: resolvedModel,
          },
          toolTimeout: 60000,
        };
        const result = await aiQueue.executeViaQueue(jobParams, directExecutor);
        imageUrls = result.images as string[];
      } else {
        const result = await directExecutor();
        imageUrls = result.images;
      }

      // Emit analytics event
      emitAnalyticsEvent(user.id, 'ai-tool', 'inpaint', 'ai-inpaint', {
        model,
        promptLength: prompt.length,
      });

      // Watermark free-tier outputs
      const wmResult = await watermarkImageUrls(user.id, imageUrls);

      return res.status(200).json({
        success: true,
        images: wmResult.displayUrls,
        ...(wmResult.watermarked ? {} : { originals: wmResult.originalUrls }),
        model,
      });
    } catch (apiError) {
      // Refund credits on API failure
      const refundOutcome = await safeRefundCredits(
        user.id,
        creditCost,
        `AI inpaint failed`,
        receipt,
        { route: 'aiInpaint', tier: effectiveTier }
      );
      logger.error(
        'Error in AI inpaint',
        apiError instanceof Error ? apiError : new Error(String(apiError))
      );
      return respondAiError(
        res,
        apiError,
        'AI inpaint failed',
        refundOutcome.refundPending
      );
    }
  } catch (error) {
    logger.error(
      'Error in AI inpaint',
      error instanceof Error ? error : new Error(String(error))
    );
    return respondAiError(res, error, 'AI inpaint failed');
  }
};

function parseExplicitFaceIndex(raw: unknown): number | null {
  if (raw === undefined || raw === null) {
    return null;
  }
  if (typeof raw === 'number') {
    return Number.isSafeInteger(raw) && raw >= 0 ? raw : null;
  }
  if (typeof raw === 'string') {
    const trimmed = raw.trim();
    if (!trimmed || !/^\d+$/.test(trimmed)) {
      return null;
    }
    const parsed = Number(trimmed);
    return Number.isSafeInteger(parsed) && parsed >= 0 ? parsed : null;
  }
  return null;
}

/**
 * Face swap — replace face in target image with face from source image.
 * Flash tier: Replicate InsightFace pixel swap (when REPLICATE_API_KEY is set).
 * Standard / Pro tiers (default): OpenRouter multi-reference transfer
 *   (Seedream 5.5 / Nano Banana 3) for natural expressions and rim lighting.
 */
export const aiFaceSwap = async (req: AuthRequest, res: Response) => {
  try {
    const user = requireUser(req, res);
    if (!user) return;

    const { sourceImage, targetImage, targetFaceIndex, tier } = req.body;
    const explicitFaceIndex = parseExplicitFaceIndex(targetFaceIndex);

    if (!sourceImage || !targetImage) {
      return res.status(400).json({
        error: 'Source image and target image are required',
      });
    }

    const tierCheck = validateModelTier(tier, 'face-swap');
    if (!tierCheck.ok) {
      return res.status(400).json({
        error: tierCheck.error,
        code: tierCheck.code,
      });
    }
    const effectiveTier = tierCheck.tier;
    const faceSwapService = getFaceSwapService();
    const useReplicateInsightFace =
      effectiveTier === 'flash' && faceSwapService.isConfigured();

    if (effectiveTier === 'flash' && !faceSwapService.isConfigured()) {
      return res.status(503).json({
        error:
          'Flash face swap requires REPLICATE_API_KEY. Please select Standard or Pro tier.',
      });
    }

    if (!useReplicateInsightFace && !openRouterService.isConfigured()) {
      return res.status(503).json({
        error:
          'Face swap service not configured. Please set OPENROUTER_API_KEY (or REPLICATE_API_KEY for Flash pixel swap).',
      });
    }

    // Credit check & atomic deduction (before API call)
    const creditCost = getCreditCostForTier(effectiveTier, 'face-swap');
    const receipt = await deductCreditsWithReceipt(
      user.id,
      creditCost,
      `AI face-swap - ${effectiveTier} tier`
    );
    if (!receipt) {
      return res.status(402).json({
        error: 'Insufficient credits',
        required: creditCost,
      });
    }

    try {
      let imageUrls: string[];
      let pipeline: string;

      if (useReplicateInsightFace) {
        // Ensure source and target are HTTP URLs (upload base64 to Cloudinary if needed)
        const sourceUrl = await ensureUrl(sourceImage);
        const targetUrl = await ensureUrl(targetImage);

        const result = await faceSwapService.swapFace(sourceUrl, targetUrl, {
          targetFaceIndex: explicitFaceIndex ?? 0,
          tier: 'standard',
        });
        imageUrls = [result.url];
        pipeline = result.pipeline;
      } else {
        const sourceBase64 = await ensureBase64(sourceImage);
        const targetBase64 = await ensureBase64(targetImage);
        const resolvedModel =
          resolveModelFromTier(effectiveTier, 'face-swap') ||
          openRouterService.getModelForTool('faceSwap');
        const faceSelectionPrompt =
          explicitFaceIndex !== null
            ? `Target face #${explicitFaceIndex + 1} (ordered left to right) in the second image and preserve all other people unchanged.`
            : '';

        imageUrls = await openRouterService.faceSwapImage(
          sourceBase64,
          targetBase64,
          faceSelectionPrompt,
          resolvedModel
        );
        pipeline = `openrouter:${resolvedModel}`;
      }

      logger.info('Face swap pipeline complete', {
        pipeline,
        tier: effectiveTier,
        userId: user.id,
      });

      // Emit analytics event
      emitAnalyticsEvent(user.id, 'ai-tool', 'face-swap', 'ai-face-swap', {
        pipeline,
        tier: effectiveTier,
      });

      // Watermark free-tier outputs (download-time only — see watermark.service)
      const wmResult = await watermarkImageUrls(user.id, imageUrls);

      return res.status(200).json({
        success: true,
        images: wmResult.displayUrls,
        ...(wmResult.watermarked ? {} : { originals: wmResult.originalUrls }),
        pipeline,
      });
    } catch (apiError) {
      // Refund credits on API failure
      const refundOutcome = await safeRefundCredits(
        user.id,
        creditCost,
        `AI face-swap failed`,
        receipt,
        { route: 'aiFaceSwap', tier: effectiveTier }
      );
      logger.error(
        'Error in AI face swap',
        apiError instanceof Error ? apiError : new Error(String(apiError))
      );
      return respondAiError(
        res,
        apiError,
        'AI face swap failed',
        refundOutcome.refundPending
      );
    }
  } catch (error) {
    logger.error(
      'Error in AI face swap',
      error instanceof Error ? error : new Error(String(error))
    );
    return respondAiError(res, error, 'AI face swap failed');
  }
};

/**
 * Upscale - increase image resolution with AI enhancement
 * Provider: Replicate (Real-ESRGAN) with OpenRouter fallback
 */
export const aiUpscale = async (req: AuthRequest, res: Response) => {
  try {
    const user = requireUser(req, res);
    if (!user) return;

    const { image, scale = '2x', tier } = req.body;

    if (!image) {
      return res.status(400).json({
        error: 'Image is required',
      });
    }

    // Validate scale
    if (scale !== '2x' && scale !== '4x') {
      return res.status(400).json({
        error: 'Scale must be "2x" or "4x"',
      });
    }

    // Validate tier strictly (rejects unknown tiers and 'flash' on upscale)
    const tierCheck = validateModelTier(tier, 'upscale');
    if (!tierCheck.ok) {
      return res.status(400).json({
        error: tierCheck.error,
        code: tierCheck.code,
      });
    }
    const effectiveTier = tierCheck.tier;

    // Validate scale-tier compatibility (fail-closed: 4K requires Pro tier)
    const maxScale = getTierCapability(effectiveTier, 'upscale', 'maxScale');
    if (scale === '4x' && maxScale !== '4x') {
      return res.status(400).json({
        error:
          '4x upscale requires the Pro tier. Please select ThumPiks Pro for 4K output.',
        code: 'SCALE_TIER_MISMATCH',
      });
    }

    // Prefer Replicate for upscale (purpose-built Real-ESRGAN model)
    // Never accept client modelOverride to prevent credit arbitrage.
    const useReplicate =
      replicateService.isConfigured() && !tierCheck.wasExplicit;
    const useOpenRouter = openRouterService.isConfigured();

    if (!useReplicate && !useOpenRouter) {
      return res.status(503).json({
        error:
          'AI service not configured. Please set REPLICATE_API_KEY or OPENROUTER_API_KEY.',
      });
    }

    const provider = useReplicate ? 'replicate' : 'openrouter';
    let model: string;
    let resolvedOpenRouterModel: string | undefined;

    if (useReplicate) {
      model = replicateService.getModelForTool('upscale');
    } else {
      resolvedOpenRouterModel = resolveModelFromTier(effectiveTier, 'upscale');
      model =
        resolvedOpenRouterModel || openRouterService.getModelForTool('upscale');
    }

    logger.info('AI Upscale using provider', { provider, model, scale });

    // Credit check & atomic deduction
    const creditCost = useReplicate
      ? getCreditCostForTier('standard', 'upscale')
      : getCreditCostForTier(effectiveTier, 'upscale');
    const receipt = await deductCreditsWithReceipt(
      user.id,
      creditCost,
      `AI upscale - ${provider}`
    );
    if (!receipt) {
      return res.status(402).json({
        error: 'Insufficient credits',
        required: creditCost,
      });
    }

    try {
      // Ensure image is base64 — frontend may send HTTP URLs
      const imageBase64 = await ensureBase64(image);
      let imageUrls: string[];

      if (useReplicate) {
        const scaleNum = scale === '4x' ? 4 : 2;
        const resultUrl = await replicateService.upscale(imageBase64, scaleNum);
        imageUrls = [resultUrl];
      } else {
        imageUrls = await openRouterService.upscaleImage(
          imageBase64,
          scale,
          resolvedOpenRouterModel || undefined
        );
      }

      // Emit analytics event
      emitAnalyticsEvent(user.id, 'ai-tool', 'upscale', 'ai-upscale', {
        model,
        scale,
        provider,
      });

      // Watermark free-tier outputs
      const wmResult = await watermarkImageUrls(user.id, imageUrls);

      return res.status(200).json({
        success: true,
        images: wmResult.displayUrls,
        ...(wmResult.watermarked ? {} : { originals: wmResult.originalUrls }),
        model,
        scale,
        provider,
      });
    } catch (apiError) {
      // Refund credits on API failure
      const refundOutcome = await safeRefundCredits(
        user.id,
        creditCost,
        `AI upscale failed`,
        receipt,
        { route: 'aiUpscale', tier: effectiveTier, scale }
      );
      logger.error(
        'Error in AI upscale',
        apiError instanceof Error ? apiError : new Error(String(apiError))
      );
      return respondAiError(
        res,
        apiError,
        'AI upscale failed',
        refundOutcome.refundPending
      );
    }
  } catch (error) {
    logger.error(
      'Error in AI upscale',
      error instanceof Error ? error : new Error(String(error))
    );
    return respondAiError(res, error, 'AI upscale failed');
  }
};

/**
 * Remove background - extract subject from background
 * Provider: Replicate (RMBG 2.0) with OpenRouter fallback
 */
export const aiRemoveBackground = async (req: AuthRequest, res: Response) => {
  try {
    const user = requireUser(req, res);
    if (!user) return;

    const { image, backgroundColor = 'transparent' } = req.body;

    if (!image) {
      return res.status(400).json({
        error: 'Image is required',
      });
    }

    // Prefer Replicate for remove-bg (purpose-built RMBG 2.0 model)
    const useReplicate = replicateService.isConfigured();
    const useOpenRouter = openRouterService.isConfigured();

    if (!useReplicate && !useOpenRouter) {
      return res.status(503).json({
        error:
          'AI service not configured. Please set REPLICATE_API_KEY or OPENROUTER_API_KEY.',
      });
    }

    const provider = useReplicate ? 'replicate' : 'openrouter';
    const model = useReplicate
      ? replicateService.getModelForTool('removeBg')
      : openRouterService.getModelForTool('inpaint');
    logger.info('AI Remove Background using provider', { provider, model });

    // Credit check & atomic deduction - flat credit cost from model-tiers.config
    const creditCost = getFlatToolCreditCost('remove-bg');
    const receipt = await deductCreditsWithReceipt(
      user.id,
      creditCost,
      'AI remove-background'
    );
    if (!receipt) {
      return res.status(402).json({
        error: 'Insufficient credits',
        required: creditCost,
      });
    }

    try {
      // Ensure image is base64 — frontend may send HTTP URLs
      const imageBase64 = await ensureBase64(image);
      let imageUrls: string[];

      if (useReplicate) {
        // Replicate returns a single URL to transparent PNG
        const resultUrl = await replicateService.removeBackground(imageBase64);
        imageUrls = [resultUrl];
      } else {
        // Fallback to OpenRouter prompt-based removal
        imageUrls = await openRouterService.removeBackground(
          imageBase64,
          backgroundColor
        );
      }

      // Emit analytics event
      emitAnalyticsEvent(
        user.id,
        'ai-tool',
        'remove-background',
        'ai-remove-background',
        { model, backgroundColor, provider }
      );

      // Watermark free-tier outputs
      const wmResult = await watermarkImageUrls(user.id, imageUrls);

      return res.status(200).json({
        success: true,
        images: wmResult.displayUrls,
        ...(wmResult.watermarked ? {} : { originals: wmResult.originalUrls }),
        model,
        provider,
      });
    } catch (apiError) {
      // Refund credits on API failure
      const refundOutcome = await safeRefundCredits(
        user.id,
        creditCost,
        'AI remove-background failed',
        receipt,
        { route: 'aiRemoveBackground' }
      );
      logger.error(
        'Error in AI remove background',
        apiError instanceof Error ? apiError : new Error(String(apiError))
      );
      return respondAiError(
        res,
        apiError,
        'AI remove background failed',
        refundOutcome.refundPending
      );
    }
  } catch (error) {
    logger.error(
      'Error in AI remove background',
      error instanceof Error ? error : new Error(String(error))
    );
    return respondAiError(res, error, 'AI remove background failed');
  }
};

/**
 * Enhance - improve image quality (color, sharpness, noise reduction)
 * Model: microsoft/mai-image-2.7-flash (configurable via OPENROUTER_MODEL_ENHANCE)
 */
export const aiEnhance = async (req: AuthRequest, res: Response) => {
  try {
    const user = requireUser(req, res);
    if (!user) return;

    const { image, enhancementType = 'auto' } = req.body;

    if (!image) {
      return res.status(400).json({
        error: 'Image is required',
      });
    }

    // Validate enhancement type
    const validTypes = ['auto', 'color', 'sharpen', 'denoise', 'hdr'];
    if (!validTypes.includes(enhancementType)) {
      return res.status(400).json({
        error: `Enhancement type must be one of: ${validTypes.join(', ')}`,
      });
    }

    if (!openRouterService.isConfigured()) {
      return res.status(503).json({
        error: 'AI service not configured. Please set OPENROUTER_API_KEY.',
      });
    }

    const model = openRouterService.getModelForTool('enhance');
    logger.info('AI Enhance using model', { model, enhancementType });

    // Credit check & atomic deduction - flat credit cost from model-tiers.config
    const creditCost = getFlatToolCreditCost('enhance');
    const receipt = await deductCreditsWithReceipt(
      user.id,
      creditCost,
      'AI enhance'
    );
    if (!receipt) {
      return res.status(402).json({
        error: 'Insufficient credits',
        required: creditCost,
      });
    }

    try {
      // Ensure image is base64 — frontend may send HTTP URLs
      const imageBase64 = await ensureBase64(image);

      const imageUrls = await openRouterService.enhanceImage(
        imageBase64,
        enhancementType
      );

      // Emit analytics event
      emitAnalyticsEvent(user.id, 'ai-tool', 'enhance', 'ai-enhance', {
        model,
        enhancementType,
      });

      // Watermark free-tier outputs
      const wmResult = await watermarkImageUrls(user.id, imageUrls);

      return res.status(200).json({
        success: true,
        images: wmResult.displayUrls,
        ...(wmResult.watermarked ? {} : { originals: wmResult.originalUrls }),
        model,
        enhancementType,
      });
    } catch (apiError) {
      // Refund credits on API failure
      const refundOutcome = await safeRefundCredits(
        user.id,
        creditCost,
        'AI enhance failed',
        receipt,
        { route: 'aiEnhance' }
      );
      logger.error(
        'Error in AI enhance',
        apiError instanceof Error ? apiError : new Error(String(apiError))
      );
      return respondAiError(
        res,
        apiError,
        'AI enhance failed',
        refundOutcome.refundPending
      );
    }
  } catch (error) {
    logger.error(
      'Error in AI enhance',
      error instanceof Error ? error : new Error(String(error))
    );
    return respondAiError(res, error, 'AI enhance failed');
  }
};

/**
 * Segment objects in an image using SAM 2 (Segment Anything Model)
 * Provider: Replicate
 *
 * Supports two modes:
 * - 'auto': Auto-segmentation with grid (meta/sam-2) - returns all detected objects
 * - 'interactive': Click-to-select (meta/sam-2-video) - returns mask for clicked object
 */
export const aiSegment = async (req: AuthRequest, res: Response) => {
  try {
    const user = requireUser(req, res);
    if (!user) return;

    const { image, mode = 'auto', clicks, options } = req.body;

    if (!image) {
      return res.status(400).json({
        error: 'Image is required',
      });
    }

    // Validate mode
    if (mode !== 'auto' && mode !== 'interactive') {
      return res.status(400).json({
        error: 'Invalid mode. Must be "auto" or "interactive"',
      });
    }

    // Interactive mode requires clicks
    if (mode === 'interactive' && (!clicks || clicks.length === 0)) {
      return res.status(400).json({
        error: 'Interactive mode requires at least one click point',
      });
    }

    if (!replicateService.isConfigured()) {
      return res.status(503).json({
        error:
          'Replicate AI service not configured. Please set REPLICATE_API_KEY.',
      });
    }

    const modelType = mode === 'interactive' ? 'segmentInteractive' : 'segment';
    const model = replicateService.getModelForTool(modelType);
    logger.info('AI Segment', { mode, model, clickCount: clicks?.length || 0 });

    // Credit check & atomic deduction - flat credit cost from model-tiers.config
    const creditCost = getFlatToolCreditCost('segment');
    const receipt = await deductCreditsWithReceipt(
      user.id,
      creditCost,
      `AI segment (SAM ${mode})`
    );
    if (!receipt) {
      return res.status(402).json({
        error: 'Insufficient credits',
        required: creditCost,
      });
    }

    try {
      const imageBase64 = await ensureBase64(image);

      if (mode === 'interactive') {
        // Interactive mode: click-to-select
        const result = await replicateService.segmentInteractive(
          imageBase64,
          clicks
        );

        // Emit analytics event
        emitAnalyticsEvent(
          user.id,
          'ai-tool',
          'segment',
          'ai-segment-interactive',
          {
            model,
            clickCount: clicks.length,
            maskCount: result.masks.length,
          }
        );

        return res.status(200).json({
          success: true,
          mode: 'interactive',
          masks: result.masks,
          model,
          predictionId: result.predictionId,
        });
      } else {
        // Auto mode: grid-based detection of all objects
        const result = await replicateService.segment(imageBase64, options);

        // Emit analytics event
        emitAnalyticsEvent(user.id, 'ai-tool', 'segment', 'ai-segment-auto', {
          model,
          maskCount: result.masks.length,
          pointsPerSide: options?.pointsPerSide || 32,
        });

        return res.status(200).json({
          success: true,
          mode: 'auto',
          masks: result.masks,
          combinedMask: result.combinedMask,
          model,
          predictionId: result.predictionId,
        });
      }
    } catch (apiError) {
      // Refund credits on API failure
      const refundOutcome = await safeRefundCredits(
        user.id,
        creditCost,
        'AI segment failed',
        receipt,
        { route: 'aiSegment' }
      );
      logger.error(
        'Error in AI segment',
        apiError instanceof Error ? apiError : new Error(String(apiError))
      );
      return respondAiError(
        res,
        apiError,
        'AI segment failed',
        refundOutcome.refundPending
      );
    }
  } catch (error) {
    logger.error(
      'Error in AI segment',
      error instanceof Error ? error : new Error(String(error))
    );
    return respondAiError(res, error, 'AI segment failed');
  }
};

/**
 * Tier 1 / Tier 1+ Smart Decompose:
 * - 'quick' (default): soft foreground matting + connected components + clean-plate erasure (14 cr; 16 cr w/ includeText)
 * - 'multi-object': optional VLM-guided multi-object pass + soft matting + exclusive ownership + 1 shared clean-plate (16 cr; 18 cr w/ includeText)
 * - 'legacy': original SAM 2 / hybrid pipeline for backward compatibility (14 cr)
 */
export const aiDecompose = async (req: AuthRequest, res: Response) => {
  try {
    const user = requireUser(req, res);
    if (!user) return;

    const {
      image,
      maxLayers = 8,
      mode = 'quick',
      includeText = false,
    } = req.body;

    if (!image) {
      return res.status(400).json({
        error: 'Image is required',
      });
    }

    if (mode !== 'quick' && mode !== 'multi-object' && mode !== 'legacy') {
      return res.status(400).json({
        error: 'Invalid mode. Must be "quick", "multi-object", or "legacy"',
      });
    }

    const useLegacy = mode === 'legacy';
    if (useLegacy && !replicateService.isConfigured()) {
      return res.status(503).json({
        error:
          'Replicate AI service not configured. Please set REPLICATE_API_KEY.',
      });
    }
    if (
      !useLegacy &&
      !falService.isConfigured() &&
      !replicateService.isConfigured()
    ) {
      return res.status(503).json({
        error:
          'AI service not configured. Please set FAL_KEY or REPLICATE_API_KEY.',
      });
    }
    if (
      !useLegacy &&
      (mode === 'multi-object' || Boolean(includeText)) &&
      !openRouterService.isConfigured()
    ) {
      return res.status(503).json({
        error:
          'Multi-object decomposition and Grab Text require OPENROUTER_API_KEY.',
      });
    }

    const toolId = useLegacy
      ? 'decompose'
      : mode === 'multi-object'
        ? includeText
          ? 'decompose-full'
          : 'decompose-multi'
        : includeText
          ? 'decompose-multi'
          : 'decompose';

    const creditCost = getFlatToolCreditCost(toolId);
    const receipt = await deductCreditsWithReceipt(
      user.id,
      creditCost,
      'AI decompose (auto-layer extraction)'
    );
    if (!receipt) {
      return res.status(402).json({
        error: 'Insufficient credits',
        required: creditCost,
      });
    }

    try {
      const imageBase64 = await ensureBase64(image);

      if (useLegacy) {
        const result = await replicateService.decompose(
          imageBase64,
          maxLayers,
          openRouterService
        );

        emitAnalyticsEvent(user.id, 'ai-tool', 'decompose', 'ai-decompose', {
          layerCount: result.layers.length,
          maxLayers,
          pipeline: result.pipeline,
        });

        return res.status(200).json({
          success: true,
          mode: 'legacy',
          layers: result.layers,
          predictionId: result.predictionId,
          pipeline: result.pipeline,
        });
      }

      const safeMaxObjects = Math.min(8, Math.max(1, Number(maxLayers) || 8));
      const result = await smartDecomposeService.quickDecompose(imageBase64, {
        mode,
        maxObjects: safeMaxObjects,
        includeText: Boolean(includeText),
        userId: user.id,
      });

      const eraseSucceeded = result.background.cleanPlateStatus === 'clean';
      const multiSucceeded = result.mode === 'multi-object';
      const textSucceeded =
        Boolean(includeText) && result.textStatus !== 'failed';
      let actualCost = eraseSucceeded
        ? getFlatToolCreditCost('decompose')
        : getFlatToolCreditCost('remove-bg');
      if (multiSucceeded) actualCost += 2;
      if (textSucceeded) actualCost += 2;
      actualCost = Math.min(creditCost, actualCost);
      const pendingRefund = creditCost - actualCost;
      let creditsRefunded = 0;
      let refundPending = false;
      if (pendingRefund > 0) {
        const outcome = await safeRefundPartialCredits(
          user.id,
          pendingRefund,
          'AI decompose partial degradation refund',
          receipt,
          { route: 'aiDecompose' }
        );
        creditsRefunded = outcome.creditsRefunded;
        refundPending = outcome.refundPending;
      }

      emitAnalyticsEvent(user.id, 'ai-tool', 'decompose', 'ai-decompose', {
        mode: result.mode,
        provider: result.provider,
        layerCount: result.layers.length,
        includeText: Boolean(includeText),
        cleanPlateStatus: result.background.cleanPlateStatus,
        creditsRefunded,
        pipeline: result.pipeline,
      });

      return res.status(200).json({
        success: true,
        ...result,
        creditsCharged: creditCost - creditsRefunded,
        creditsRefunded,
        ...(refundPending ? { refundPending: true } : {}),
      });
    } catch (apiError) {
      // Refund credits on API failure
      const refundOutcome = await safeRefundCredits(
        user.id,
        creditCost,
        'AI decompose failed',
        receipt,
        { route: 'aiDecompose' }
      );
      logger.error(
        'Error in AI decompose',
        apiError instanceof Error ? apiError : new Error(String(apiError))
      );
      return respondAiError(
        res,
        apiError,
        'AI decompose failed',
        refundOutcome.refundPending
      );
    }
  } catch (error) {
    logger.error(
      'Error in AI decompose',
      error instanceof Error ? error : new Error(String(error))
    );
    return respondAiError(res, error, 'AI decompose failed');
  }
};

/**
 * Tier 2: Magic Grab — Targeted / Recursive Sub-Grab from full image or cutout layer.
 * Accepts clicks, box, or text prompt; optionally erases grabbed object from source layer.
 */
export const aiMagicGrab = async (req: AuthRequest, res: Response) => {
  try {
    const user = requireUser(req, res);
    if (!user) return;

    const { image, clicks, box, prompt, eraseFromSource = true } = req.body;

    if (!image) {
      return res.status(400).json({ error: 'Image is required' });
    }

    const hasClicks = Array.isArray(clicks) && clicks.length > 0;
    const hasBox =
      box &&
      typeof box === 'object' &&
      Number(box.width) > 0 &&
      Number(box.height) > 0;
    const cleanPrompt =
      typeof prompt === 'string' ? prompt.trim().slice(0, 200) : '';

    if (!hasClicks && !hasBox && !cleanPrompt) {
      return res.status(400).json({
        error: 'Provide at least one click point, bounding box, or text prompt',
      });
    }

    if (!falService.isConfigured() && !replicateService.isConfigured()) {
      return res.status(503).json({
        error:
          'AI service not configured. Please set FAL_KEY or REPLICATE_API_KEY.',
      });
    }

    const shouldErase = eraseFromSource !== false;
    const creditCost = getFlatToolCreditCost(
      shouldErase ? 'magic-grab' : 'magic-grab-cutout'
    );
    const receipt = await deductCreditsWithReceipt(
      user.id,
      creditCost,
      shouldErase ? 'AI magic-grab (with erase)' : 'AI magic-grab (cutout only)'
    );
    if (!receipt) {
      return res.status(402).json({
        error: 'Insufficient credits',
        required: creditCost,
      });
    }

    try {
      const imageBase64 = await ensureBase64(image);
      const safeClicks = hasClicks
        ? clicks
            .slice(0, 20)
            .map((c: { x: unknown; y: unknown; label: unknown }) => ({
              x: Number(c.x) || 0,
              y: Number(c.y) || 0,
              label: (Number(c.label) === 0 ? 0 : 1) as 0 | 1,
            }))
        : undefined;
      const safeBox = hasBox
        ? {
            x: Math.max(0, Number(box.x) || 0),
            y: Math.max(0, Number(box.y) || 0),
            width: Math.max(1, Number(box.width) || 1),
            height: Math.max(1, Number(box.height) || 1),
          }
        : undefined;

      const result = await smartDecomposeService.magicGrab(imageBase64, {
        ...(safeClicks ? { clicks: safeClicks } : {}),
        ...(safeBox ? { box: safeBox } : {}),
        ...(cleanPrompt ? { prompt: cleanPrompt } : {}),
        eraseFromSource: shouldErase,
        userId: user.id,
      });

      let creditsRefunded = 0;
      let refundPending = false;
      if (shouldErase && result.cleanPlateStatus !== 'clean') {
        const cutoutCost = getFlatToolCreditCost('magic-grab-cutout');
        const pendingRefund = Math.max(0, creditCost - cutoutCost);
        if (pendingRefund > 0) {
          const outcome = await safeRefundPartialCredits(
            user.id,
            pendingRefund,
            'AI magic-grab erase fallback refund',
            receipt,
            { route: 'aiMagicGrab' }
          );
          creditsRefunded = outcome.creditsRefunded;
          refundPending = outcome.refundPending;
        }
      }

      emitAnalyticsEvent(user.id, 'ai-tool', 'magic-grab', 'ai-magic-grab', {
        provider: result.provider,
        eraseFromSource: shouldErase,
        cleanPlateStatus: result.cleanPlateStatus,
        creditsRefunded,
        hasPrompt: Boolean(cleanPrompt),
      });

      return res.status(200).json({
        success: true,
        ...result,
        creditsCharged: creditCost - creditsRefunded,
        creditsRefunded,
        ...(refundPending ? { refundPending: true } : {}),
      });
    } catch (apiError) {
      const refundOutcome = await safeRefundCredits(
        user.id,
        creditCost,
        'AI magic-grab failed',
        receipt,
        { route: 'aiMagicGrab' }
      );
      logger.error(
        'Error in AI magic-grab',
        apiError instanceof Error ? apiError : new Error(String(apiError))
      );
      return respondAiError(
        res,
        apiError,
        'AI magic-grab failed',
        refundOutcome.refundPending
      );
    }
  } catch (error) {
    logger.error(
      'Error in AI magic-grab',
      error instanceof Error ? error : new Error(String(error))
    );
    return respondAiError(res, error, 'AI magic-grab failed');
  }
};

/**
 * Tier 3: Grab Text — Structured OCR + deterministic pixel color/stroke sampling
 * -> editable Canvas 2D TextLayer + optional clean-plate text erasure.
 */
export const aiGrabText = async (req: AuthRequest, res: Response) => {
  try {
    const user = requireUser(req, res);
    if (!user) return;

    const { image, eraseFromSource = true, maxBlocks = 12 } = req.body;

    if (!image) {
      return res.status(400).json({ error: 'Image is required' });
    }

    if (!openRouterService.isConfigured()) {
      return res.status(503).json({
        error:
          'Vision OCR service not configured. Please set OPENROUTER_API_KEY.',
      });
    }

    const shouldErase = eraseFromSource !== false;
    if (
      shouldErase &&
      !falService.isConfigured() &&
      !replicateService.isConfigured()
    ) {
      return res.status(503).json({
        error:
          'Text erasure requires FAL_KEY or REPLICATE_API_KEY. Set eraseFromSource=false for OCR only.',
      });
    }

    const creditCost = getFlatToolCreditCost(
      shouldErase ? 'grab-text' : 'grab-text-ocr'
    );
    const receipt = await deductCreditsWithReceipt(
      user.id,
      creditCost,
      shouldErase ? 'AI grab-text (with erase)' : 'AI grab-text (OCR only)'
    );
    if (!receipt) {
      return res.status(402).json({
        error: 'Insufficient credits',
        required: creditCost,
      });
    }

    try {
      const imageBase64 = await ensureBase64(image);
      const safeMaxBlocks = Math.min(20, Math.max(1, Number(maxBlocks) || 12));
      const result = await smartDecomposeService.grabText(imageBase64, {
        eraseFromSource: shouldErase,
        maxBlocks: safeMaxBlocks,
        userId: user.id,
      });

      let creditsRefunded = 0;
      let refundPending = false;
      if (shouldErase && result.cleanPlateStatus !== 'clean') {
        const ocrCost = getFlatToolCreditCost('grab-text-ocr');
        const pendingRefund = Math.max(0, creditCost - ocrCost);
        if (pendingRefund > 0) {
          const outcome = await safeRefundPartialCredits(
            user.id,
            pendingRefund,
            'AI grab-text erase skipped/fallback refund',
            receipt,
            { route: 'aiGrabText' }
          );
          creditsRefunded = outcome.creditsRefunded;
          refundPending = outcome.refundPending;
        }
      }

      emitAnalyticsEvent(user.id, 'ai-tool', 'grab-text', 'ai-grab-text', {
        provider: result.provider,
        blockCount: result.textBlocks.length,
        eraseFromSource: shouldErase,
        cleanPlateStatus: result.cleanPlateStatus,
        creditsRefunded,
      });

      return res.status(200).json({
        success: true,
        ...result,
        creditsCharged: creditCost - creditsRefunded,
        creditsRefunded,
        ...(refundPending ? { refundPending: true } : {}),
      });
    } catch (apiError) {
      const refundOutcome = await safeRefundCredits(
        user.id,
        creditCost,
        'AI grab-text failed',
        receipt,
        { route: 'aiGrabText' }
      );
      logger.error(
        'Error in AI grab-text',
        apiError instanceof Error ? apiError : new Error(String(apiError))
      );
      return respondAiError(
        res,
        apiError,
        'AI grab-text failed',
        refundOutcome.refundPending
      );
    }
  } catch (error) {
    logger.error(
      'Error in AI grab-text',
      error instanceof Error ? error : new Error(String(error))
    );
    return respondAiError(res, error, 'AI grab-text failed');
  }
};

/**
 * Expand/Outpaint - Extend canvas in any direction with AI-generated content
 * Provider: Replicate (purpose-built outpainting model)
 */
export const aiExpand = async (req: AuthRequest, res: Response) => {
  try {
    const user = requireUser(req, res);
    if (!user) return;

    const {
      image,
      prompt = '',
      direction = 'all',
      expandPixels = 256,
    } = req.body;

    if (!image) {
      return res.status(400).json({
        error: 'Image is required',
      });
    }

    // Validate direction
    const validDirections = ['left', 'right', 'top', 'bottom', 'all'] as const;
    if (!validDirections.includes(direction)) {
      return res.status(400).json({
        error: `Direction must be one of: ${validDirections.join(', ')}`,
      });
    }

    // Validate expandPixels range
    const pixels = Math.min(512, Math.max(64, Number(expandPixels) || 256));

    // Expand uses Replicate exclusively (purpose-built outpainting model)
    if (!replicateService.isConfigured()) {
      return res.status(503).json({
        error:
          'Replicate AI service not configured. Please set REPLICATE_API_KEY.',
      });
    }

    const model = replicateService.getModelForTool('expand');

    logger.info('AI Expand', { direction, pixels, model });

    // Credit check & atomic deduction - flat credit cost from model-tiers.config
    const creditCost = getFlatToolCreditCost('expand');
    const receipt = await deductCreditsWithReceipt(
      user.id,
      creditCost,
      `AI expand - ${direction}`
    );
    if (!receipt) {
      return res.status(402).json({
        error: 'Insufficient credits',
        required: creditCost,
      });
    }

    try {
      // Ensure image is base64 — frontend may send HTTP URLs
      const imageBase64 = await ensureBase64(image);

      const resultUrl = await replicateService.expand(
        imageBase64,
        prompt,
        direction as 'left' | 'right' | 'top' | 'bottom' | 'all',
        pixels
      );

      // Emit analytics event
      emitAnalyticsEvent(user.id, 'ai-tool', 'expand', 'ai-expand', {
        model,
        direction,
        expandPixels: pixels,
        hasPrompt: !!prompt,
      });

      const wmResult = await watermarkImageUrls(user.id, [resultUrl]);

      return res.status(200).json({
        success: true,
        images: wmResult.displayUrls,
        ...(wmResult.watermarked ? {} : { originals: wmResult.originalUrls }),
        model,
        direction,
        expandPixels: pixels,
        provider: 'replicate',
      });
    } catch (apiError) {
      // Refund credits on API failure
      const refundOutcome = await safeRefundCredits(
        user.id,
        creditCost,
        'AI expand failed',
        receipt,
        { route: 'aiExpand' }
      );
      logger.error(
        'Error in AI expand',
        apiError instanceof Error ? apiError : new Error(String(apiError))
      );
      return respondAiError(
        res,
        apiError,
        'AI expand failed',
        refundOutcome.refundPending
      );
    }
  } catch (error) {
    logger.error(
      'Error in AI expand',
      error instanceof Error ? error : new Error(String(error))
    );
    return respondAiError(res, error, 'AI expand failed');
  }
};
