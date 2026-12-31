import crypto from 'crypto';
import { Response } from 'express';
import { AuthRequest } from '../../types/auth';
import { requireUser } from '../../middleware/auth.middleware';
import { logger } from '../../utils/logger';
import {
  ALLOWED_LEGACY_FONT_ROLES,
  ALLOWED_LEGACY_GRAPHIC_TYPES,
  getBrandKitService,
} from './brand-kit.service';
import {
  extractBrandFromUrl,
  BrandExtractionResult,
} from './brand-extraction.service';
import {
  generateBrandSuggestions,
  BrandGeneratorInput,
} from './ai-brand-generator.service';
import {
  assertSafeExternalUrl,
  safeFetchBuffer,
  SafeUrlError,
} from '../../utils/safe-fetch.util';
import { getTypographyFeatureFlags } from '../../config/feature-flags.config';
import { getCurrentSubscription } from '../subscription/subscription.service';
import {
  getTypographyEntitlements,
  isPaidSubscriptionActive,
} from '../subscription/subscription.config';
import { CreateSavedTypographyStyleSchema } from './saved-typography-style.schema';
import { z } from 'zod';
import {
  BUILTIN_TEXTURE_PRESETS_META,
  CUSTOM_TEXTURE_MAX_BYTES,
  InvalidTextureError,
  MAX_CUSTOM_TEXTURES_PER_USER,
  sanitizeCustomTextTextureBuffer,
  TextFillTextureSchema,
} from '../thumbnail/text-texture.util';
import {
  CUSTOM_FONT_ALIAS_RE,
  CUSTOM_FONT_MAX_BYTES,
  CustomFontError,
} from '../thumbnail/custom-font-sfnt.util';
import {
  FontRateLimitError,
  FontSanitizerBusyError,
  getFontSanitizerClient,
} from '../thumbnail/font-sanitizer.service';
import {
  getFontUploadCooldownSeconds,
  recordFontSecuritySignal,
} from '../thumbnail/font-secops-alert.service';

// ============================================
// AI BRAND GENERATOR
// ============================================

export const generateBrandWithAI = async (req: AuthRequest, res: Response) => {
  try {
    const user = requireUser(req, res);
    if (!user) return;

    const {
      brandName,
      tagline,
      industry,
      stylePreferences,
      colorPreferences,
      brandPersonality,
      targetAudience,
    } = req.body;

    // Validate required fields
    if (
      !brandName ||
      !industry ||
      !stylePreferences?.length ||
      !colorPreferences?.length ||
      !brandPersonality?.length
    ) {
      return res.status(400).json({
        error:
          'Missing required fields: brandName, industry, stylePreferences, colorPreferences, and brandPersonality are required',
      });
    }

    const input: BrandGeneratorInput = {
      brandName,
      tagline,
      industry,
      stylePreferences,
      colorPreferences,
      brandPersonality,
      targetAudience,
    };

    const result = await generateBrandSuggestions(input);

    return res.status(200).json(result);
  } catch (error: unknown) {
    logger.error(
      'Error generating brand with AI',
      error instanceof Error ? error : new Error(String(error))
    );

    const message = error instanceof Error ? error.message : String(error);
    if (message.includes('Ollama')) {
      return res
        .status(503)
        .json({ error: 'AI service unavailable. Using fallback generation.' });
    }

    return res
      .status(500)
      .json({ error: 'Failed to generate brand suggestions' });
  }
};

// ============================================
// BRAND EXTRACTION (URL IMPORT)
// ============================================

export const extractBrandFromWebsite = async (
  req: AuthRequest,
  res: Response
) => {
  try {
    const user = requireUser(req, res);
    if (!user) return;

    const { url } = req.body;

    if (!url) {
      return res.status(400).json({ error: 'URL is required' });
    }

    // Strict URL + SSRF validation
    let safeUrl: URL;
    try {
      safeUrl = await assertSafeExternalUrl(url, { allowHttp: true });
    } catch (err) {
      const message =
        err instanceof SafeUrlError ? err.message : 'Invalid URL format';
      return res.status(400).json({ error: message });
    }

    // Extract brand assets from URL
    const result: BrandExtractionResult = await extractBrandFromUrl(
      safeUrl.toString()
    );

    return res.status(200).json(result);
  } catch (error: unknown) {
    logger.error(
      'Error extracting brand from URL',
      error instanceof Error ? error : new Error(String(error))
    );

    const message = error instanceof Error ? error.message : String(error);
    // Handle common errors
    if (message.includes('timeout')) {
      return res
        .status(408)
        .json({ error: 'Website took too long to load. Please try again.' });
    }
    if (message.includes('net::ERR')) {
      return res
        .status(400)
        .json({ error: 'Could not reach the website. Please check the URL.' });
    }

    return res
      .status(500)
      .json({ error: 'Failed to extract brand from website' });
  }
};

// ============================================
// GET FULL BRAND KIT
// ============================================

export const getBrandKit = async (req: AuthRequest, res: Response) => {
  try {
    const user = requireUser(req, res);
    if (!user) return;

    const brandKit = await getBrandKitService().getBrandKit(user.id);
    return res.status(200).json(brandKit);
  } catch (error) {
    logger.error(
      'Error fetching brand kit',
      error instanceof Error ? error : new Error(String(error))
    );
    return res.status(500).json({ error: 'Failed to fetch brand kit' });
  }
};

// ============================================
// LOGOS
// ============================================

export const addLogo = async (req: AuthRequest, res: Response) => {
  try {
    const user = requireUser(req, res);
    if (!user) return;

    const { name, variant, isPrimary, fileType, imageData, imageUrl } =
      req.body;

    if (!name) {
      return res.status(400).json({ error: 'Name is required' });
    }

    const logo = await getBrandKitService().addLogo({
      userId: user.id,
      name,
      variant: variant || 'full',
      isPrimary: isPrimary || false,
      fileType: fileType || 'png',
      imageData,
      imageUrl,
    });

    return res.status(201).json({ logo });
  } catch (error) {
    if (error instanceof SafeUrlError) {
      return res.status(400).json({ error: error.message });
    }
    logger.error(
      'Error adding logo',
      error instanceof Error ? error : new Error(String(error))
    );
    return res.status(500).json({ error: 'Failed to add logo' });
  }
};

export const updateLogo = async (req: AuthRequest, res: Response) => {
  try {
    const user = requireUser(req, res);
    if (!user) return;

    const id = String(req.params.id);
    const updates = req.body;

    const logo = await getBrandKitService().updateLogo(id, user.id, updates);
    return res.status(200).json({ logo });
  } catch (error: unknown) {
    if (error instanceof Error && error.message === 'Logo not found') {
      return res.status(404).json({ error: 'Logo not found' });
    }
    logger.error(
      'Error updating logo',
      error instanceof Error ? error : new Error(String(error))
    );
    return res.status(500).json({ error: 'Failed to update logo' });
  }
};

export const deleteLogo = async (req: AuthRequest, res: Response) => {
  try {
    const user = requireUser(req, res);
    if (!user) return;

    const id = String(req.params.id);
    await getBrandKitService().deleteLogo(id, user.id);
    return res.status(200).json({ success: true });
  } catch (error: unknown) {
    if (error instanceof Error && error.message === 'Logo not found') {
      return res.status(404).json({ error: 'Logo not found' });
    }
    logger.error(
      'Error deleting logo',
      error instanceof Error ? error : new Error(String(error))
    );
    return res.status(500).json({ error: 'Failed to delete logo' });
  }
};

export const setPrimaryLogo = async (req: AuthRequest, res: Response) => {
  try {
    const user = requireUser(req, res);
    if (!user) return;

    const id = String(req.params.id);
    const logo = await getBrandKitService().setPrimaryLogo(id, user.id);
    return res.status(200).json({ logo });
  } catch (error: unknown) {
    if (error instanceof Error && error.message === 'Logo not found') {
      return res.status(404).json({ error: 'Logo not found' });
    }
    logger.error(
      'Error setting primary logo',
      error instanceof Error ? error : new Error(String(error))
    );
    return res.status(500).json({ error: 'Failed to set primary logo' });
  }
};

// ============================================
// COLOR PALETTES
// ============================================

export const addColorPalette = async (req: AuthRequest, res: Response) => {
  try {
    const user = requireUser(req, res);
    if (!user) return;

    const { name, isPrimary } = req.body;

    if (!name) {
      return res.status(400).json({ error: 'Name is required' });
    }

    const palette = await getBrandKitService().addColorPalette({
      userId: user.id,
      name,
      isPrimary: isPrimary || false,
    });

    return res.status(201).json({ palette });
  } catch (error) {
    logger.error(
      'Error adding color palette',
      error instanceof Error ? error : new Error(String(error))
    );
    return res.status(500).json({ error: 'Failed to add color palette' });
  }
};

export const updateColorPalette = async (req: AuthRequest, res: Response) => {
  try {
    const user = requireUser(req, res);
    if (!user) return;

    const id = String(req.params.id);
    const updates = req.body;

    const palette = await getBrandKitService().updateColorPalette(
      id,
      user.id,
      updates
    );
    return res.status(200).json({ palette });
  } catch (error: unknown) {
    if (error instanceof Error && error.message === 'Palette not found') {
      return res.status(404).json({ error: 'Palette not found' });
    }
    logger.error(
      'Error updating palette',
      error instanceof Error ? error : new Error(String(error))
    );
    return res.status(500).json({ error: 'Failed to update palette' });
  }
};

export const deleteColorPalette = async (req: AuthRequest, res: Response) => {
  try {
    const user = requireUser(req, res);
    if (!user) return;

    const id = String(req.params.id);
    await getBrandKitService().deleteColorPalette(id, user.id);
    return res.status(200).json({ success: true });
  } catch (error: unknown) {
    if (error instanceof Error && error.message === 'Palette not found') {
      return res.status(404).json({ error: 'Palette not found' });
    }
    logger.error(
      'Error deleting palette',
      error instanceof Error ? error : new Error(String(error))
    );
    return res.status(500).json({ error: 'Failed to delete palette' });
  }
};

export const addColorToPalette = async (req: AuthRequest, res: Response) => {
  try {
    const user = requireUser(req, res);
    if (!user) return;

    const paletteId = String(req.params.paletteId);
    const { hex, name, role } = req.body;

    if (!hex || !name) {
      return res.status(400).json({ error: 'Hex and name are required' });
    }

    const color = await getBrandKitService().addColorToPalette(
      paletteId,
      user.id,
      {
        hex,
        name,
        role: role || 'custom',
      }
    );

    return res.status(201).json({ color });
  } catch (error: unknown) {
    if (error instanceof Error && error.message === 'Palette not found') {
      return res.status(404).json({ error: 'Palette not found' });
    }
    logger.error(
      'Error adding color to palette',
      error instanceof Error ? error : new Error(String(error))
    );
    return res.status(500).json({ error: 'Failed to add color' });
  }
};

export const removeColorFromPalette = async (
  req: AuthRequest,
  res: Response
) => {
  try {
    const user = requireUser(req, res);
    if (!user) return;

    const colorId = String(req.params.colorId);
    await getBrandKitService().removeColorFromPalette(colorId, user.id);
    return res.status(200).json({ success: true });
  } catch (error: unknown) {
    if (error instanceof Error && error.message === 'Color not found') {
      return res.status(404).json({ error: 'Color not found' });
    }
    logger.error(
      'Error removing color',
      error instanceof Error ? error : new Error(String(error))
    );
    return res.status(500).json({ error: 'Failed to remove color' });
  }
};

// ============================================
// FONTS
// ============================================

export const addFont = async (req: AuthRequest, res: Response) => {
  try {
    const user = requireUser(req, res);
    if (!user) return;

    const { name, fontFamily, weights, role, previewText } = req.body ?? {};

    if (!name || !fontFamily) {
      return res
        .status(400)
        .json({ error: 'Name and fontFamily are required' });
    }

    const effectiveRole = role === undefined ? 'custom' : role;
    if (
      typeof effectiveRole !== 'string' ||
      !ALLOWED_LEGACY_FONT_ROLES.has(effectiveRole)
    ) {
      return res.status(400).json({
        error:
          'Invalid font role. Allowed roles: heading, subheading, body, custom.',
      });
    }

    const font = await getBrandKitService().addFont({
      userId: user.id,
      name,
      fontFamily,
      weights: weights || [],
      role: effectiveRole,
      previewText,
    });

    return res.status(201).json({ font });
  } catch (error) {
    if (
      error instanceof Error &&
      (error as { code?: string }).code === 'INVALID_FONT_ROLE'
    ) {
      return res.status(400).json({
        error:
          'Invalid font role. Allowed roles: heading, subheading, body, custom.',
      });
    }
    logger.error(
      'Error adding font',
      error instanceof Error ? error : new Error(String(error))
    );
    return res.status(500).json({ error: 'Failed to add font' });
  }
};

export const updateFont = async (req: AuthRequest, res: Response) => {
  try {
    const user = requireUser(req, res);
    if (!user) return;

    const id = String(req.params.id);
    const { name, fontFamily, weights, role } = req.body ?? {};
    const updates: Parameters<
      ReturnType<typeof getBrandKitService>['updateFont']
    >[2] = {};

    if (name !== undefined) updates.name = name;
    if (fontFamily !== undefined) updates.fontFamily = fontFamily;
    if (weights !== undefined) updates.weights = weights;
    if (role !== undefined) {
      if (typeof role !== 'string' || !ALLOWED_LEGACY_FONT_ROLES.has(role)) {
        return res.status(400).json({
          error:
            'Invalid font role. Allowed roles: heading, subheading, body, custom.',
        });
      }
      updates.role = role;
    }

    const font = await getBrandKitService().updateFont(id, user.id, updates);
    return res.status(200).json({ font });
  } catch (error: unknown) {
    if (
      error instanceof Error &&
      (error as { code?: string }).code === 'INVALID_FONT_ROLE'
    ) {
      return res.status(400).json({
        error:
          'Invalid font role. Allowed roles: heading, subheading, body, custom.',
      });
    }
    if (error instanceof Error && error.message === 'Font not found') {
      return res.status(404).json({ error: 'Font not found' });
    }
    logger.error(
      'Error updating font',
      error instanceof Error ? error : new Error(String(error))
    );
    return res.status(500).json({ error: 'Failed to update font' });
  }
};

export const deleteFont = async (req: AuthRequest, res: Response) => {
  try {
    const user = requireUser(req, res);
    if (!user) return;

    const id = String(req.params.id);
    await getBrandKitService().deleteFont(id, user.id);
    return res.status(200).json({ success: true });
  } catch (error: unknown) {
    if (error instanceof Error && error.message === 'Font not found') {
      return res.status(404).json({ error: 'Font not found' });
    }
    logger.error(
      'Error deleting font',
      error instanceof Error ? error : new Error(String(error))
    );
    return res.status(500).json({ error: 'Failed to delete font' });
  }
};

// ============================================
// BRAND VOICE
// ============================================

export const updateBrandVoice = async (req: AuthRequest, res: Response) => {
  try {
    const user = requireUser(req, res);
    if (!user) return;

    const { tone, description, keywords, dos, donts } = req.body;

    const brandVoice = await getBrandKitService().updateBrandVoice(user.id, {
      tone,
      description,
      keywords,
      dos,
      donts,
    });

    return res.status(200).json({ brandVoice });
  } catch (error) {
    logger.error(
      'Error updating brand voice',
      error instanceof Error ? error : new Error(String(error))
    );
    return res.status(500).json({ error: 'Failed to update brand voice' });
  }
};

export const resetBrandVoice = async (req: AuthRequest, res: Response) => {
  try {
    const user = requireUser(req, res);
    if (!user) return;

    await getBrandKitService().resetBrandVoice(user.id);
    return res.status(200).json({ success: true });
  } catch (error) {
    logger.error(
      'Error resetting brand voice',
      error instanceof Error ? error : new Error(String(error))
    );
    return res.status(500).json({ error: 'Failed to reset brand voice' });
  }
};

// ============================================
// PHOTOS
// ============================================

export const addPhoto = async (req: AuthRequest, res: Response) => {
  try {
    const user = requireUser(req, res);
    if (!user) return;

    const { name, category, tags, imageData, imageUrl } = req.body;

    if (!name) {
      return res.status(400).json({ error: 'Name is required' });
    }

    const photo = await getBrandKitService().addPhoto({
      userId: user.id,
      name,
      category: category || 'custom',
      tags,
      imageData,
      imageUrl,
    });

    return res.status(201).json({ photo });
  } catch (error) {
    if (error instanceof SafeUrlError) {
      return res.status(400).json({ error: error.message });
    }
    logger.error(
      'Error adding photo',
      error instanceof Error ? error : new Error(String(error))
    );
    return res.status(500).json({ error: 'Failed to add photo' });
  }
};

export const updatePhoto = async (req: AuthRequest, res: Response) => {
  try {
    const user = requireUser(req, res);
    if (!user) return;

    const id = String(req.params.id);
    const updates = req.body;

    const photo = await getBrandKitService().updatePhoto(id, user.id, updates);
    return res.status(200).json({ photo });
  } catch (error: unknown) {
    if (error instanceof Error && error.message === 'Photo not found') {
      return res.status(404).json({ error: 'Photo not found' });
    }
    logger.error(
      'Error updating photo',
      error instanceof Error ? error : new Error(String(error))
    );
    return res.status(500).json({ error: 'Failed to update photo' });
  }
};

export const deletePhoto = async (req: AuthRequest, res: Response) => {
  try {
    const user = requireUser(req, res);
    if (!user) return;

    const id = String(req.params.id);
    await getBrandKitService().deletePhoto(id, user.id);
    return res.status(200).json({ success: true });
  } catch (error: unknown) {
    if (error instanceof Error && error.message === 'Photo not found') {
      return res.status(404).json({ error: 'Photo not found' });
    }
    logger.error(
      'Error deleting photo',
      error instanceof Error ? error : new Error(String(error))
    );
    return res.status(500).json({ error: 'Failed to delete photo' });
  }
};

// ============================================
// GRAPHICS
// ============================================

export const addGraphic = async (req: AuthRequest, res: Response) => {
  try {
    const user = requireUser(req, res);
    if (!user) return;

    const { name, type, imageData, imageUrl } = req.body ?? {};

    if (typeof name !== 'string' || !name.trim()) {
      return res.status(400).json({ error: 'Name is required' });
    }
    const resolvedType = type === undefined ? 'custom' : type;
    if (
      typeof resolvedType !== 'string' ||
      !ALLOWED_LEGACY_GRAPHIC_TYPES.has(resolvedType)
    ) {
      return res.status(400).json({
        error:
          'Invalid graphic type. Allowed types: overlay, shape, pattern, sticker, badge, custom.',
      });
    }

    const graphic = await getBrandKitService().addGraphic({
      userId: user.id,
      name: name.trim(),
      type: resolvedType,
      imageData,
      imageUrl,
    });

    return res.status(201).json({ graphic });
  } catch (error) {
    if (error instanceof SafeUrlError) {
      return res.status(400).json({ error: error.message });
    }
    logger.error(
      'Error adding graphic',
      error instanceof Error ? error : new Error(String(error))
    );
    return res.status(500).json({ error: 'Failed to add graphic' });
  }
};

export const updateGraphic = async (req: AuthRequest, res: Response) => {
  try {
    const user = requireUser(req, res);
    if (!user) return;

    const id = String(req.params.id);
    const updates: { name?: string; type?: string } = {};
    if (req.body?.name !== undefined) {
      if (typeof req.body.name !== 'string' || !req.body.name.trim()) {
        return res
          .status(400)
          .json({ error: 'Graphic name must be a non-empty string' });
      }
      updates.name = req.body.name.trim();
    }
    if (req.body?.type !== undefined) {
      if (
        typeof req.body.type !== 'string' ||
        !ALLOWED_LEGACY_GRAPHIC_TYPES.has(req.body.type)
      ) {
        return res.status(400).json({
          error:
            'Invalid graphic type. Allowed types: overlay, shape, pattern, sticker, badge, custom.',
        });
      }
      updates.type = req.body.type;
    }

    const graphic = await getBrandKitService().updateGraphic(
      id,
      user.id,
      updates
    );
    return res.status(200).json({ graphic });
  } catch (error: unknown) {
    if (error instanceof SafeUrlError) {
      return res.status(400).json({ error: error.message });
    }
    if (error instanceof Error && error.message === 'Graphic not found') {
      return res.status(404).json({ error: 'Graphic not found' });
    }
    logger.error(
      'Error updating graphic',
      error instanceof Error ? error : new Error(String(error))
    );
    return res.status(500).json({ error: 'Failed to update graphic' });
  }
};

export const deleteGraphic = async (req: AuthRequest, res: Response) => {
  try {
    const user = requireUser(req, res);
    if (!user) return;

    const id = String(req.params.id);
    await getBrandKitService().deleteGraphic(id, user.id);
    return res.status(200).json({ success: true });
  } catch (error: unknown) {
    if (error instanceof Error && error.message === 'Graphic not found') {
      return res.status(404).json({ error: 'Graphic not found' });
    }
    logger.error(
      'Error deleting graphic',
      error instanceof Error ? error : new Error(String(error))
    );
    return res.status(500).json({ error: 'Failed to delete graphic' });
  }
};

// ============================================
// ICONS
// ============================================

export const addIcon = async (req: AuthRequest, res: Response) => {
  try {
    const user = requireUser(req, res);
    if (!user) return;

    const { name, svg, category } = req.body;

    if (!name || !svg) {
      return res.status(400).json({ error: 'Name and SVG are required' });
    }

    const icon = await getBrandKitService().addIcon({
      userId: user.id,
      name,
      svg,
      category: category || 'custom',
    });

    return res.status(201).json({ icon });
  } catch (error) {
    logger.error(
      'Error adding icon',
      error instanceof Error ? error : new Error(String(error))
    );
    return res.status(500).json({ error: 'Failed to add icon' });
  }
};

export const updateIcon = async (req: AuthRequest, res: Response) => {
  try {
    const user = requireUser(req, res);
    if (!user) return;

    const id = String(req.params.id);
    const updates = req.body;

    const icon = await getBrandKitService().updateIcon(id, user.id, updates);
    return res.status(200).json({ icon });
  } catch (error: unknown) {
    if (error instanceof Error && error.message === 'Icon not found') {
      return res.status(404).json({ error: 'Icon not found' });
    }
    logger.error(
      'Error updating icon',
      error instanceof Error ? error : new Error(String(error))
    );
    return res.status(500).json({ error: 'Failed to update icon' });
  }
};

export const deleteIcon = async (req: AuthRequest, res: Response) => {
  try {
    const user = requireUser(req, res);
    if (!user) return;

    const id = String(req.params.id);
    await getBrandKitService().deleteIcon(id, user.id);
    return res.status(200).json({ success: true });
  } catch (error: unknown) {
    if (error instanceof Error && error.message === 'Icon not found') {
      return res.status(404).json({ error: 'Icon not found' });
    }
    logger.error(
      'Error deleting icon',
      error instanceof Error ? error : new Error(String(error))
    );
    return res.status(500).json({ error: 'Failed to delete icon' });
  }
};

// ============================================
// STYLE PRESETS
// ============================================

export const addStyle = async (req: AuthRequest, res: Response) => {
  try {
    const user = requireUser(req, res);
    if (!user) return;

    const {
      name,
      previewUrl,
      textPlacement,
      overlayColor,
      overlayOpacity,
      fontPairing,
      colorScheme,
    } = req.body;

    if (!name) {
      return res.status(400).json({ error: 'Name is required' });
    }

    const style = await getBrandKitService().addStyle({
      userId: user.id,
      name,
      previewUrl,
      textPlacement,
      overlayColor,
      overlayOpacity,
      fontPairing,
      colorScheme,
    });

    return res.status(201).json({ style });
  } catch (error) {
    logger.error(
      'Error adding style',
      error instanceof Error ? error : new Error(String(error))
    );
    return res.status(500).json({ error: 'Failed to add style' });
  }
};

export const updateStyle = async (req: AuthRequest, res: Response) => {
  try {
    const user = requireUser(req, res);
    if (!user) return;

    const id = String(req.params.id);
    const {
      name,
      previewUrl,
      textPlacement,
      overlayColor,
      overlayOpacity,
      fontPairing,
      colorScheme,
    } = req.body ?? {};
    const updates: Parameters<
      ReturnType<typeof getBrandKitService>['updateStyle']
    >[2] = {};
    if (name !== undefined) updates.name = name;
    if (previewUrl !== undefined) updates.previewUrl = previewUrl;
    if (textPlacement !== undefined) updates.textPlacement = textPlacement;
    if (overlayColor !== undefined) updates.overlayColor = overlayColor;
    if (overlayOpacity !== undefined) updates.overlayOpacity = overlayOpacity;
    if (fontPairing !== undefined) updates.fontPairing = fontPairing;
    if (colorScheme !== undefined) updates.colorScheme = colorScheme;

    const style = await getBrandKitService().updateStyle(id, user.id, updates);
    return res.status(200).json({ style });
  } catch (error: unknown) {
    if (error instanceof Error && error.message === 'Style not found') {
      return res.status(404).json({ error: 'Style not found' });
    }
    logger.error(
      'Error updating style',
      error instanceof Error ? error : new Error(String(error))
    );
    return res.status(500).json({ error: 'Failed to update style' });
  }
};

export const deleteStyle = async (req: AuthRequest, res: Response) => {
  try {
    const user = requireUser(req, res);
    if (!user) return;

    const id = String(req.params.id);
    await getBrandKitService().deleteStyle(id, user.id);
    return res.status(200).json({ success: true });
  } catch (error: unknown) {
    if (error instanceof Error && error.message === 'Style not found') {
      return res.status(404).json({ error: 'Style not found' });
    }
    logger.error(
      'Error deleting style',
      error instanceof Error ? error : new Error(String(error))
    );
    return res.status(500).json({ error: 'Failed to delete style' });
  }
};

// ============================================
// WAVE 3C-1: SAVED TYPOGRAPHY DNA STYLES
// ============================================

async function resolveUserTypographyEntitlements(userId: string) {
  const sub = await getCurrentSubscription(userId);
  const paidActive = sub ? isPaidSubscriptionActive(sub) : false;
  return getTypographyEntitlements(sub?.planType, paidActive);
}

export const listTypographyStyles = async (req: AuthRequest, res: Response) => {
  try {
    const user = requireUser(req, res);
    if (!user) return;

    const flags = getTypographyFeatureFlags();
    const entitlements = await resolveUserTypographyEntitlements(user.id);
    if (!flags.savedStyles) {
      return res.status(200).json({
        enabled: false,
        tier: entitlements.tier,
        limit: entitlements.savedTypographyStyles,
        count: 0,
        styles: [],
        upgradeTier:
          entitlements.savedTypographyStyles === 0
            ? 'pro'
            : entitlements.savedTypographyStyles > 0
              ? 'ultra_pro'
              : null,
      });
    }

    const styles = await getBrandKitService().listTypographyStyles(user.id);
    return res.status(200).json({
      enabled: true,
      tier: entitlements.tier,
      limit: entitlements.savedTypographyStyles,
      count: styles.length,
      styles,
      upgradeTier:
        entitlements.savedTypographyStyles === 0
          ? 'pro'
          : entitlements.savedTypographyStyles > 0
            ? 'ultra_pro'
            : null,
    });
  } catch (error: unknown) {
    logger.error(
      'Error listing typography styles',
      error instanceof Error ? error : new Error(String(error))
    );
    return res.status(500).json({ error: 'Failed to load typography styles' });
  }
};

export const createTypographyStyle = async (
  req: AuthRequest,
  res: Response
) => {
  try {
    const user = requireUser(req, res);
    if (!user) return;

    if (!getTypographyFeatureFlags().savedStyles) {
      return res.status(403).json({
        code: 'FEATURE_DISABLED',
        error: 'Saved Typography Styles is not yet enabled.',
      });
    }

    const entitlements = await resolveUserTypographyEntitlements(user.id);
    if (entitlements.savedTypographyStyles === 0) {
      return res.status(403).json({
        code: 'UPGRADE_REQUIRED',
        requiredTier: 'pro',
        error: 'Upgrade to Creator Pro to save custom typography styles.',
      });
    }

    const parsed = CreateSavedTypographyStyleSchema.safeParse(req.body);
    if (!parsed.success) {
      return res.status(400).json({
        code: 'INVALID_STYLE',
        error: parsed.error.issues[0]?.message ?? 'Invalid typography style',
      });
    }

    const styleFontFamily = parsed.data.typographyDna.fontFamily;
    if (CUSTOM_FONT_ALIAS_RE.test(styleFontFamily)) {
      if (!getTypographyFeatureFlags().customFonts) {
        return res.status(403).json({
          code: 'FEATURE_DISABLED',
          error: 'Custom font uploads are not yet enabled.',
        });
      }
      if (entitlements.customFontUploads <= 0) {
        return res.status(403).json({
          code: 'UPGRADE_REQUIRED',
          requiredTier: 'ultra_pro',
          error: 'Upgrade to Ultra Pro to save styles using custom fonts.',
        });
      }
      const ownsFont = await getBrandKitService().verifyUserOwnsCustomFontAlias(
        user.id,
        styleFontFamily
      );
      if (!ownsFont) {
        return res.status(400).json({
          code: 'INVALID_STYLE',
          error: 'Referenced custom font was not found.',
        });
      }
    }

    const fillTexture = parsed.data.typographyDna.fillTexture;
    if (fillTexture) {
      if (!getTypographyFeatureFlags().textureFills) {
        return res.status(403).json({
          code: 'FEATURE_DISABLED',
          error: 'Texture-masked text fills are not yet enabled.',
        });
      }
      if (fillTexture.kind === 'custom') {
        if (entitlements.textureFills !== 'custom') {
          return res.status(403).json({
            code: 'UPGRADE_REQUIRED',
            requiredTier: 'ultra_pro',
            error:
              'Upgrade to Ultra Pro to save custom uploaded text textures.',
          });
        }
        const owns = await getBrandKitService().verifyUserOwnsTextTextures(
          user.id,
          fillTexture.assetId ? [fillTexture.assetId] : []
        );
        if (!owns) {
          return res.status(400).json({
            code: 'INVALID_STYLE',
            error: 'Referenced custom texture asset was not found.',
          });
        }
      }
    }

    const style = await getBrandKitService().createTypographyStyleWithCap(
      user.id,
      parsed.data.name,
      parsed.data.typographyDna as unknown as Record<string, unknown>,
      entitlements.savedTypographyStyles
    );
    return res.status(201).json({ style });
  } catch (error: unknown) {
    if (
      error instanceof Error &&
      (error as { code?: string }).code === 'STYLE_LIMIT_REACHED'
    ) {
      return res.status(403).json({
        code: 'STYLE_LIMIT_REACHED',
        requiredTier: 'ultra_pro',
        error:
          'You reached the Creator Pro limit of 5 saved styles. Upgrade to Ultra Pro for unlimited saved styles.',
      });
    }
    logger.error(
      'Error creating typography style',
      error instanceof Error ? error : new Error(String(error))
    );
    return res.status(500).json({ error: 'Failed to save typography style' });
  }
};

export const deleteTypographyStyle = async (
  req: AuthRequest,
  res: Response
) => {
  try {
    const user = requireUser(req, res);
    if (!user) return;

    if (!getTypographyFeatureFlags().savedStyles) {
      return res.status(403).json({
        code: 'FEATURE_DISABLED',
        error: 'Saved Typography Styles is not yet enabled.',
      });
    }

    const id = String(req.params.id);
    await getBrandKitService().deleteTypographyStyle(id, user.id);
    return res.status(200).json({ success: true });
  } catch (error: unknown) {
    if (error instanceof Error && error.message === 'Style not found') {
      return res.status(404).json({ error: 'Style not found' });
    }
    logger.error(
      'Error deleting typography style',
      error instanceof Error ? error : new Error(String(error))
    );
    return res.status(500).json({ error: 'Failed to delete typography style' });
  }
};

// ============================================
// WAVE 3C-2: TEXTURE-MASKED TEXT FILLS
// ============================================

const CreateTextTextureSchema = z
  .object({
    name: z
      .string()
      .trim()
      .min(1, 'Texture name is required')
      .max(40, 'Texture name must be 40 characters or fewer'),
    imageData: z.string().min(1, 'Texture image data is required'),
  })
  .strict();

const AuthorizeTextureExportSchema = z
  .object({
    textures: z.array(TextFillTextureSchema).max(100),
  })
  .strict();

function decodeTextureDataUri(input: string): Buffer {
  const commaIdx = input.indexOf(',');
  if (commaIdx <= 5 || input.slice(0, 5).toLowerCase() !== 'data:') {
    throw new InvalidTextureError(
      'INVALID_DATA_URI',
      'Texture image must be a base64 data URI.'
    );
  }
  const headerParts = input.slice(5, commaIdx).split(';');
  const encoding = headerParts.pop()?.trim().toLowerCase();
  if (encoding !== 'base64') {
    throw new InvalidTextureError(
      'INVALID_DATA_URI',
      'Texture image data URI must be base64-encoded.'
    );
  }
  const cleaned = input.slice(commaIdx + 1).replace(/\s+/g, '');
  if (
    cleaned.length === 0 ||
    cleaned.length % 4 !== 0 ||
    !/^[A-Za-z0-9+/]+={0,2}$/.test(cleaned)
  ) {
    throw new InvalidTextureError(
      'INVALID_DATA_URI',
      'Texture image base64 payload is invalid.'
    );
  }
  const estimatedBytes = Math.ceil((cleaned.length * 3) / 4);
  if (estimatedBytes > CUSTOM_TEXTURE_MAX_BYTES + 2) {
    throw new InvalidTextureError(
      'TEXTURE_TOO_LARGE',
      'Texture file must be 5 MB or smaller.',
      413
    );
  }
  return Buffer.from(cleaned, 'base64');
}

export const listTextTextures = async (req: AuthRequest, res: Response) => {
  try {
    const user = requireUser(req, res);
    if (!user) return;

    const flags = getTypographyFeatureFlags();
    const entitlements = await resolveUserTypographyEntitlements(user.id);
    if (!flags.textureFills) {
      return res.status(200).json({
        enabled: false,
        tier: entitlements.tier,
        textureMode: entitlements.textureFills,
        customLimit:
          entitlements.textureFills === 'custom'
            ? MAX_CUSTOM_TEXTURES_PER_USER
            : 0,
        presets: [],
        customTextures: [],
      });
    }

    const customTextures =
      entitlements.textureFills === 'custom'
        ? await getBrandKitService().listTextTextures(user.id)
        : [];
    return res.status(200).json({
      enabled: true,
      tier: entitlements.tier,
      textureMode: entitlements.textureFills,
      customLimit:
        entitlements.textureFills === 'custom'
          ? MAX_CUSTOM_TEXTURES_PER_USER
          : 0,
      presets: BUILTIN_TEXTURE_PRESETS_META,
      customTextures,
    });
  } catch (error: unknown) {
    logger.error(
      'Error listing text textures',
      error instanceof Error ? error : new Error(String(error))
    );
    return res.status(500).json({ error: 'Failed to load text textures' });
  }
};

export const uploadTextTexture = async (req: AuthRequest, res: Response) => {
  try {
    const user = requireUser(req, res);
    if (!user) return;

    if (!getTypographyFeatureFlags().textureFills) {
      return res.status(403).json({
        code: 'FEATURE_DISABLED',
        error: 'Texture-masked text fills are not yet enabled.',
      });
    }

    // Enforce Ultra Pro entitlement BEFORE decoding/buffering imageData
    const entitlements = await resolveUserTypographyEntitlements(user.id);
    if (entitlements.textureFills !== 'custom') {
      return res.status(403).json({
        code: 'UPGRADE_REQUIRED',
        requiredTier: 'ultra_pro',
        error: 'Upgrade to Ultra Pro to upload custom text textures.',
      });
    }

    const parsed = CreateTextTextureSchema.safeParse(req.body);
    if (!parsed.success) {
      return res.status(400).json({
        code: 'INVALID_TEXTURE',
        error: parsed.error.issues[0]?.message ?? 'Invalid texture upload',
      });
    }

    const rawBuf = decodeTextureDataUri(parsed.data.imageData);
    const sanitizedPng = await sanitizeCustomTextTextureBuffer(rawBuf);
    const texture = await getBrandKitService().createTextTextureWithCap(
      user.id,
      parsed.data.name,
      sanitizedPng,
      MAX_CUSTOM_TEXTURES_PER_USER
    );
    return res.status(201).json({ texture });
  } catch (error: unknown) {
    if (error instanceof InvalidTextureError) {
      return res.status(error.statusCode).json({
        code: error.code,
        error: error.message,
      });
    }
    if (
      error instanceof Error &&
      (error as { code?: string }).code === 'TEXTURE_LIMIT_REACHED'
    ) {
      return res.status(403).json({
        code: 'TEXTURE_LIMIT_REACHED',
        error: `You reached the Ultra Pro limit of ${MAX_CUSTOM_TEXTURES_PER_USER} custom textures.`,
      });
    }
    logger.error(
      'Error uploading text texture',
      error instanceof Error ? error : new Error(String(error))
    );
    return res.status(500).json({ error: 'Failed to upload text texture' });
  }
};

export const getTextTextureContent = async (
  req: AuthRequest,
  res: Response
) => {
  try {
    const user = requireUser(req, res);
    if (!user) return;

    if (!getTypographyFeatureFlags().textureFills) {
      return res.status(403).json({
        code: 'FEATURE_DISABLED',
        error: 'Texture-masked text fills are not yet enabled.',
      });
    }

    const id = String(req.params.id);
    const record = await getBrandKitService().getTextTextureForUser(
      id,
      user.id
    );
    if (!record?.url) {
      return res.status(404).json({ error: 'Texture not found' });
    }

    const buffer = await safeFetchBuffer(record.url, {
      maxBytes: 2 * 1024 * 1024,
      timeoutMs: 10_000,
    });
    res.setHeader('Content-Type', 'image/png');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Cache-Control', 'private, no-store');
    res.setHeader('Vary', 'Cookie, Authorization');
    return res.status(200).send(buffer);
  } catch (error: unknown) {
    logger.error(
      'Error serving text texture content',
      error instanceof Error ? error : new Error(String(error))
    );
    return res.status(500).json({ error: 'Failed to load texture image' });
  }
};

export const deleteTextTexture = async (req: AuthRequest, res: Response) => {
  try {
    const user = requireUser(req, res);
    if (!user) return;

    if (!getTypographyFeatureFlags().textureFills) {
      return res.status(403).json({
        code: 'FEATURE_DISABLED',
        error: 'Texture-masked text fills are not yet enabled.',
      });
    }

    const id = String(req.params.id);
    await getBrandKitService().deleteTextTexture(id, user.id);
    return res.status(200).json({ success: true });
  } catch (error: unknown) {
    if (error instanceof Error && error.message === 'Texture not found') {
      return res.status(404).json({ error: 'Texture not found' });
    }
    if (
      error instanceof Error &&
      (error as { code?: string }).code === 'TEXTURE_STORAGE_DELETE_FAILED'
    ) {
      return res.status(502).json({
        code: 'STORAGE_DELETE_FAILED',
        error: 'Failed to delete texture from storage; please retry.',
      });
    }
    logger.error(
      'Error deleting text texture',
      error instanceof Error ? error : new Error(String(error))
    );
    return res.status(500).json({ error: 'Failed to delete text texture' });
  }
};

export const authorizeTextureExport = async (
  req: AuthRequest,
  res: Response
) => {
  try {
    const user = requireUser(req, res);
    if (!user) return;

    if (!getTypographyFeatureFlags().textureFills) {
      return res.status(403).json({
        code: 'FEATURE_DISABLED',
        error: 'Texture-masked text fills are not yet enabled.',
      });
    }

    const parsed = AuthorizeTextureExportSchema.safeParse(req.body);
    if (!parsed.success) {
      return res.status(400).json({
        code: 'INVALID_TEXTURE',
        error: parsed.error.issues[0]?.message ?? 'Invalid texture list',
      });
    }

    const entitlements = await resolveUserTypographyEntitlements(user.id);
    const hasBuiltin = parsed.data.textures.some(t => t.kind === 'builtin');
    const customIds = parsed.data.textures
      .filter(t => t.kind === 'custom' && t.assetId)
      .map(t => t.assetId!);

    if (customIds.length > 0) {
      if (entitlements.textureFills !== 'custom') {
        return res.status(403).json({
          code: 'UPGRADE_REQUIRED',
          requiredTier: 'ultra_pro',
          error: 'Exporting custom uploaded text textures requires Ultra Pro.',
        });
      }
      const ownsAll = await getBrandKitService().verifyUserOwnsTextTextures(
        user.id,
        customIds
      );
      if (!ownsAll) {
        return res.status(403).json({
          code: 'INVALID_TEXTURE_ASSET',
          error: 'One or more custom texture assets are not available.',
        });
      }
    }

    if (hasBuiltin && entitlements.textureFills === 'preview') {
      return res.status(403).json({
        code: 'UPGRADE_REQUIRED',
        requiredTier: 'pro',
        error:
          'Exporting texture-masked headlines requires Creator Pro. Remove textures to export free.',
      });
    }

    return res.status(200).json({
      authorized: true,
      tier: entitlements.tier,
      textureMode: entitlements.textureFills,
    });
  } catch (error: unknown) {
    logger.error(
      'Error authorizing text texture export',
      error instanceof Error ? error : new Error(String(error))
    );
    return res.status(500).json({ error: 'Failed to authorize export' });
  }
};

// ============================================
// WAVE 3C-3: SANDBOXED CUSTOM FONT UPLOADS
// ============================================

const CreateCustomFontSchema = z
  .object({
    name: z
      .string()
      .trim()
      .min(1, 'Font name is required')
      .max(40, 'Font name must be 40 characters or fewer'),
    fontData: z.string().min(1, 'Font file data is required'),
  })
  .strict();

function decodeFontDataUri(input: string): Buffer {
  const commaIdx = input.indexOf(',');
  if (commaIdx <= 5 || input.slice(0, 5).toLowerCase() !== 'data:') {
    throw new CustomFontError(
      'INVALID_DATA_URI',
      'Font file must be a base64 data URI.',
      400
    );
  }
  const headerParts = input.slice(5, commaIdx).split(';');
  const encoding = headerParts.pop()?.trim().toLowerCase();
  if (encoding !== 'base64') {
    throw new CustomFontError(
      'INVALID_DATA_URI',
      'Font file data URI must be base64-encoded.',
      400
    );
  }
  const cleaned = input.slice(commaIdx + 1).replace(/\s+/g, '');
  if (
    cleaned.length === 0 ||
    cleaned.length % 4 !== 0 ||
    !/^[A-Za-z0-9+/]+={0,2}$/.test(cleaned)
  ) {
    throw new CustomFontError(
      'INVALID_DATA_URI',
      'Font file base64 payload is invalid.',
      400
    );
  }
  const estimatedBytes = Math.ceil((cleaned.length * 3) / 4);
  if (estimatedBytes > CUSTOM_FONT_MAX_BYTES + 2) {
    throw new CustomFontError(
      'FONT_TOO_LARGE',
      'Font file must be 2 MB or smaller.',
      413
    );
  }
  return Buffer.from(cleaned, 'base64');
}

export const listCustomFonts = async (req: AuthRequest, res: Response) => {
  try {
    const user = requireUser(req, res);
    if (!user) return;

    const flags = getTypographyFeatureFlags();
    const entitlements = await resolveUserTypographyEntitlements(user.id);
    if (!flags.customFonts) {
      return res.status(200).json({
        enabled: false,
        tier: entitlements.tier,
        limit: entitlements.customFontUploads,
        canUpload: false,
        fonts: [],
      });
    }

    const canUpload = entitlements.customFontUploads > 0;
    const fonts = canUpload
      ? await getBrandKitService().listCustomFonts(user.id)
      : [];
    return res.status(200).json({
      enabled: true,
      tier: entitlements.tier,
      limit: entitlements.customFontUploads,
      canUpload,
      fonts,
    });
  } catch (error: unknown) {
    logger.error(
      'Error listing custom fonts',
      error instanceof Error ? error : new Error(String(error))
    );
    return res.status(500).json({ error: 'Failed to load custom fonts' });
  }
};

export const uploadCustomFont = async (req: AuthRequest, res: Response) => {
  try {
    const user = requireUser(req, res);
    if (!user) return;

    // 1. Dark feature flag gate
    if (!getTypographyFeatureFlags().customFonts) {
      return res.status(403).json({
        code: 'FEATURE_DISABLED',
        error: 'Custom font uploads are not yet enabled.',
      });
    }

    // 2. Enforce Ultra Pro entitlement BEFORE decoding/buffering fontData
    const entitlements = await resolveUserTypographyEntitlements(user.id);
    const limit = entitlements.customFontUploads;
    if (limit <= 0) {
      return res.status(403).json({
        code: 'UPGRADE_REQUIRED',
        requiredTier: 'ultra_pro',
        error: 'Upgrade to Ultra Pro to upload custom .ttf/.otf fonts.',
      });
    }

    // 3. Enforce temporary SecOps upload cooldown (never suspends account)
    const cooldownSeconds = getFontUploadCooldownSeconds(user.id);
    if (cooldownSeconds > 0) {
      res.setHeader('Retry-After', String(cooldownSeconds));
      return res.status(429).json({
        code: 'FONT_UPLOAD_COOLDOWN',
        error: `Custom font uploads are temporarily paused for ${cooldownSeconds}s due to repeated invalid uploads.`,
      });
    }

    // 4. Validate request shape & decode base64 with strict 2 MB cap
    const parsed = CreateCustomFontSchema.safeParse(req.body);
    if (!parsed.success) {
      return res.status(400).json({
        code: 'INVALID_FONT_REQUEST',
        error: parsed.error.issues[0]?.message ?? 'Invalid font upload',
      });
    }
    const rawBuf = decodeFontDataUri(parsed.data.fontData);

    // 5. Fast count pre-check before sanitization or Cloudinary churn
    const existingCount = await getBrandKitService().countCustomFonts(user.id);
    if (existingCount >= limit) {
      return res.status(403).json({
        code: 'FONT_LIMIT_REACHED',
        error: `You reached the Ultra Pro limit of ${limit} custom fonts.`,
      });
    }

    // 6. Generate server-issued internal font alias
    const alias = `tp_u_${crypto.randomBytes(8).toString('hex')}`;

    // 7. Run 2-stage sanitization + sandboxed smoke render (Option A or B)
    const sanitized = await getFontSanitizerClient().sanitizeAndSmokeTest({
      buffer: rawBuf,
      alias,
      userId: user.id,
    });

    // 8. Persist sanitized binary in Cloudinary (raw) + BrandFont under advisory lock
    const font = await getBrandKitService().createCustomFontWithCap({
      userId: user.id,
      name: parsed.data.name,
      alias,
      sanitizedBuffer: sanitized.buffer,
      format: sanitized.format,
      sha256: sanitized.sha256,
      limit,
    });

    return res.status(201).json({ font });
  } catch (error: unknown) {
    if (error instanceof FontSanitizerBusyError) {
      res.setHeader('Retry-After', String(error.retryAfterSeconds));
      return res.status(503).json({
        code: error.code,
        error: error.message,
      });
    }
    if (error instanceof FontRateLimitError) {
      res.setHeader('Retry-After', String(error.retryAfterSeconds));
      return res.status(429).json({
        code: error.code,
        error: error.message,
      });
    }
    if (error instanceof CustomFontError) {
      if (error.exploitSignal && req.user?.id) {
        await recordFontSecuritySignal({
          userId: req.user.id,
          signal: error.exploitSignal,
        });
      }
      return res.status(error.statusCode).json({
        code: error.code,
        error: error.message,
      });
    }
    if (
      error instanceof Error &&
      (error as { code?: string }).code === 'FONT_LIMIT_REACHED'
    ) {
      return res.status(403).json({
        code: 'FONT_LIMIT_REACHED',
        error: 'You reached the Ultra Pro limit of 25 custom fonts.',
      });
    }
    logger.error(
      'Error uploading custom font',
      error instanceof Error ? error : new Error(String(error))
    );
    return res.status(500).json({ error: 'Failed to upload custom font' });
  }
};

export const getCustomFontFile = async (req: AuthRequest, res: Response) => {
  try {
    const user = requireUser(req, res);
    if (!user) return;

    if (!getTypographyFeatureFlags().customFonts) {
      return res.status(403).json({
        code: 'FEATURE_DISABLED',
        error: 'Custom font uploads are not yet enabled.',
      });
    }

    const entitlements = await resolveUserTypographyEntitlements(user.id);
    if (entitlements.customFontUploads <= 0) {
      return res.status(403).json({
        code: 'UPGRADE_REQUIRED',
        requiredTier: 'ultra_pro',
        error: 'Custom fonts require an active Ultra Pro subscription.',
      });
    }

    const id = String(req.params.id);
    const brandKitSvc = getBrandKitService();
    const record = await brandKitSvc.getCustomFontForUser(id, user.id);
    if (!record) {
      return res.status(404).json({ error: 'Font not found' });
    }
    const downloadUrl =
      typeof brandKitSvc.resolveCustomFontDownloadUrl === 'function'
        ? brandKitSvc.resolveCustomFontDownloadUrl(record)
        : record.fileUrl;
    if (!downloadUrl) {
      return res.status(404).json({ error: 'Font not found' });
    }

    const buffer = await safeFetchBuffer(downloadUrl, {
      maxBytes: CUSTOM_FONT_MAX_BYTES,
      timeoutMs: 10_000,
    });
    const contentType = record.fontFormat === 'otf' ? 'font/otf' : 'font/ttf';
    res.setHeader('Content-Type', contentType);
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Cache-Control', 'private, no-store');
    res.setHeader('Vary', 'Cookie, Authorization');
    return res.status(200).send(buffer);
  } catch (error: unknown) {
    logger.error(
      'Error serving custom font file',
      error instanceof Error ? error : new Error(String(error))
    );
    return res.status(500).json({ error: 'Failed to load custom font' });
  }
};

export const deleteCustomFont = async (req: AuthRequest, res: Response) => {
  try {
    const user = requireUser(req, res);
    if (!user) return;

    if (!getTypographyFeatureFlags().customFonts) {
      return res.status(403).json({
        code: 'FEATURE_DISABLED',
        error: 'Custom font uploads are not yet enabled.',
      });
    }

    const id = String(req.params.id);
    await getBrandKitService().deleteCustomFont(id, user.id);
    return res.status(200).json({ success: true });
  } catch (error: unknown) {
    if (error instanceof Error && error.message === 'Font not found') {
      return res.status(404).json({ error: 'Font not found' });
    }
    if (
      error instanceof Error &&
      (error as { code?: string }).code === 'FONT_STORAGE_DELETE_FAILED'
    ) {
      return res.status(502).json({
        code: 'STORAGE_DELETE_FAILED',
        error: 'Failed to delete font from storage; please retry.',
      });
    }
    logger.error(
      'Error deleting custom font',
      error instanceof Error ? error : new Error(String(error))
    );
    return res.status(500).json({ error: 'Failed to delete custom font' });
  }
};

// ============================================
// CUSTOM CATEGORIES
// ============================================

export const addCustomCategory = async (req: AuthRequest, res: Response) => {
  try {
    const user = requireUser(req, res);
    if (!user) return;

    const { name, icon, color, bgColor, borderColor, textColor, hoverColor } =
      req.body;

    if (!name) {
      return res.status(400).json({ error: 'Name is required' });
    }

    const category = await getBrandKitService().addCustomCategory({
      userId: user.id,
      name,
      icon,
      color,
      bgColor,
      borderColor,
      textColor,
      hoverColor,
    });

    return res.status(201).json({ category });
  } catch (error) {
    logger.error(
      'Error adding custom category',
      error instanceof Error ? error : new Error(String(error))
    );
    return res.status(500).json({ error: 'Failed to add custom category' });
  }
};

export const deleteCustomCategory = async (req: AuthRequest, res: Response) => {
  try {
    const user = requireUser(req, res);
    if (!user) return;

    const id = String(req.params.id);
    await getBrandKitService().deleteCustomCategory(id, user.id);
    return res.status(200).json({ success: true });
  } catch (error: unknown) {
    if (error instanceof Error && error.message === 'Category not found') {
      return res.status(404).json({ error: 'Category not found' });
    }
    logger.error(
      'Error deleting custom category',
      error instanceof Error ? error : new Error(String(error))
    );
    return res.status(500).json({ error: 'Failed to delete custom category' });
  }
};
