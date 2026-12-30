import { Router } from 'express';
import { AuthRequest } from '../../types/auth';
import {
  authenticateToken,
  authenticateWithScope,
} from '../../middleware/auth.middleware';
import { userAiRateLimit } from '../../middleware/security.middleware';
import {
  getBrandKit,
  extractBrandFromWebsite,
  generateBrandWithAI,
  // Logos
  addLogo,
  updateLogo,
  deleteLogo,
  setPrimaryLogo,
  // Color Palettes
  addColorPalette,
  updateColorPalette,
  deleteColorPalette,
  addColorToPalette,
  removeColorFromPalette,
  // Fonts
  addFont,
  updateFont,
  deleteFont,
  // Brand Voice
  updateBrandVoice,
  resetBrandVoice,
  // Photos
  addPhoto,
  updatePhoto,
  deletePhoto,
  // Graphics
  addGraphic,
  updateGraphic,
  deleteGraphic,
  // Icons
  addIcon,
  updateIcon,
  deleteIcon,
  // Styles
  addStyle,
  updateStyle,
  deleteStyle,
  listTypographyStyles,
  createTypographyStyle,
  deleteTypographyStyle,
  listTextTextures,
  uploadTextTexture,
  getTextTextureContent,
  deleteTextTexture,
  authorizeTextureExport,
  // Custom Fonts (Wave 3C-3)
  listCustomFonts,
  uploadCustomFont,
  getCustomFontFile,
  deleteCustomFont,
  // Custom Categories
  addCustomCategory,
  deleteCustomCategory,
} from './brand-kit.controller';

const router = Router();

// ============================================
// GET FULL BRAND KIT (Opt-in API key read scope)
// ============================================

// GET /api/brand-kit — Get user's complete brand kit
router.get('/', authenticateWithScope('brand-kit:read'), (req, res) =>
  getBrandKit(req as unknown as AuthRequest, res)
);

// All remaining brand-kit routes are strictly session-only
router.use(authenticateToken);

// ============================================
// BRAND EXTRACTION (URL IMPORT)
// ============================================

// POST /api/brand-kit/extract-from-url — Extract brand assets from a website
router.post('/extract-from-url', userAiRateLimit, (req, res) =>
  extractBrandFromWebsite(req as unknown as AuthRequest, res)
);

// ============================================
// AI BRAND GENERATOR
// ============================================

// POST /api/brand-kit/generate-brand — Generate brand suggestions with AI
router.post('/generate-brand', userAiRateLimit, (req, res) =>
  generateBrandWithAI(req as unknown as AuthRequest, res)
);

// ============================================
// LOGOS
// ============================================

// POST /api/brand-kit/logos — Add a new logo
router.post('/logos', (req, res) =>
  addLogo(req as unknown as AuthRequest, res)
);

// PUT /api/brand-kit/logos/:id — Update a logo
router.put('/logos/:id', (req, res) =>
  updateLogo(req as unknown as AuthRequest, res)
);

// DELETE /api/brand-kit/logos/:id — Delete a logo
router.delete('/logos/:id', (req, res) =>
  deleteLogo(req as unknown as AuthRequest, res)
);

// PUT /api/brand-kit/logos/:id/primary — Set logo as primary
router.put('/logos/:id/primary', (req, res) =>
  setPrimaryLogo(req as unknown as AuthRequest, res)
);

// ============================================
// COLOR PALETTES
// ============================================

// POST /api/brand-kit/palettes — Add a new color palette
router.post('/palettes', (req, res) =>
  addColorPalette(req as unknown as AuthRequest, res)
);

// PUT /api/brand-kit/palettes/:id — Update a palette
router.put('/palettes/:id', (req, res) =>
  updateColorPalette(req as unknown as AuthRequest, res)
);

// DELETE /api/brand-kit/palettes/:id — Delete a palette
router.delete('/palettes/:id', (req, res) =>
  deleteColorPalette(req as unknown as AuthRequest, res)
);

// POST /api/brand-kit/palettes/:paletteId/colors — Add color to palette
router.post('/palettes/:paletteId/colors', (req, res) =>
  addColorToPalette(req as unknown as AuthRequest, res)
);

// DELETE /api/brand-kit/colors/:colorId — Remove color from palette
router.delete('/colors/:colorId', (req, res) =>
  removeColorFromPalette(req as unknown as AuthRequest, res)
);

// ============================================
// FONTS
// ============================================

// POST /api/brand-kit/fonts — Add a new font
router.post('/fonts', (req, res) =>
  addFont(req as unknown as AuthRequest, res)
);

// PUT /api/brand-kit/fonts/:id — Update a font
router.put('/fonts/:id', (req, res) =>
  updateFont(req as unknown as AuthRequest, res)
);

// DELETE /api/brand-kit/fonts/:id — Delete a font
router.delete('/fonts/:id', (req, res) =>
  deleteFont(req as unknown as AuthRequest, res)
);

// ============================================
// BRAND VOICE
// ============================================

// PUT /api/brand-kit/voice — Update brand voice (creates if not exists)
router.put('/voice', (req, res) =>
  updateBrandVoice(req as unknown as AuthRequest, res)
);

// DELETE /api/brand-kit/voice — Reset brand voice
router.delete('/voice', (req, res) =>
  resetBrandVoice(req as unknown as AuthRequest, res)
);

// ============================================
// PHOTOS
// ============================================

// POST /api/brand-kit/photos — Add a new photo
router.post('/photos', (req, res) =>
  addPhoto(req as unknown as AuthRequest, res)
);

// PUT /api/brand-kit/photos/:id — Update a photo
router.put('/photos/:id', (req, res) =>
  updatePhoto(req as unknown as AuthRequest, res)
);

// DELETE /api/brand-kit/photos/:id — Delete a photo
router.delete('/photos/:id', (req, res) =>
  deletePhoto(req as unknown as AuthRequest, res)
);

// ============================================
// GRAPHICS
// ============================================

// POST /api/brand-kit/graphics — Add a new graphic
router.post('/graphics', (req, res) =>
  addGraphic(req as unknown as AuthRequest, res)
);

// PUT /api/brand-kit/graphics/:id — Update a graphic
router.put('/graphics/:id', (req, res) =>
  updateGraphic(req as unknown as AuthRequest, res)
);

// DELETE /api/brand-kit/graphics/:id — Delete a graphic
router.delete('/graphics/:id', (req, res) =>
  deleteGraphic(req as unknown as AuthRequest, res)
);

// ============================================
// ICONS
// ============================================

// POST /api/brand-kit/icons — Add a new icon
router.post('/icons', (req, res) =>
  addIcon(req as unknown as AuthRequest, res)
);

// PUT /api/brand-kit/icons/:id — Update an icon
router.put('/icons/:id', (req, res) =>
  updateIcon(req as unknown as AuthRequest, res)
);

// DELETE /api/brand-kit/icons/:id — Delete an icon
router.delete('/icons/:id', (req, res) =>
  deleteIcon(req as unknown as AuthRequest, res)
);

// ============================================
// STYLE PRESETS
// ============================================

// POST /api/brand-kit/styles — Add a new style preset
router.post('/styles', (req, res) =>
  addStyle(req as unknown as AuthRequest, res)
);

// PUT /api/brand-kit/styles/:id — Update a style preset
router.put('/styles/:id', (req, res) =>
  updateStyle(req as unknown as AuthRequest, res)
);

// DELETE /api/brand-kit/styles/:id — Delete a style preset
router.delete('/styles/:id', (req, res) =>
  deleteStyle(req as unknown as AuthRequest, res)
);

// ============================================
// WAVE 3C-1: SAVED TYPOGRAPHY DNA STYLES
// ============================================

// GET /api/brand-kit/typography-styles — List saved Studio Typography DNA presets
router.get('/typography-styles', (req, res) =>
  listTypographyStyles(req as unknown as AuthRequest, res)
);

// POST /api/brand-kit/typography-styles — Save a Studio Typography DNA preset (Pro: 5, Ultra Pro: unlimited)
router.post('/typography-styles', (req, res) =>
  createTypographyStyle(req as unknown as AuthRequest, res)
);

// DELETE /api/brand-kit/typography-styles/:id — Delete a saved Typography DNA preset
router.delete('/typography-styles/:id', (req, res) =>
  deleteTypographyStyle(req as unknown as AuthRequest, res)
);

// ============================================
// WAVE 3C-2: TEXTURE-MASKED TEXT FILLS
// ============================================

// GET /api/brand-kit/text-textures — List built-in presets & Ultra Pro custom textures
router.get('/text-textures', (req, res) =>
  listTextTextures(req as unknown as AuthRequest, res)
);

// POST /api/brand-kit/text-textures — Upload a Sharp-sanitized custom texture (Ultra Pro only)
router.post('/text-textures', (req, res) =>
  uploadTextTexture(req as unknown as AuthRequest, res)
);

// POST /api/brand-kit/text-textures/authorize-export — Server entitlement gate before Studio export
router.post('/text-textures/authorize-export', (req, res) =>
  authorizeTextureExport(req as unknown as AuthRequest, res)
);

// GET /api/brand-kit/text-textures/:id/content — Same-origin CORS-safe PNG proxy (IDOR-scoped)
router.get('/text-textures/:id/content', (req, res) =>
  getTextTextureContent(req as unknown as AuthRequest, res)
);

// DELETE /api/brand-kit/text-textures/:id — Delete a custom text texture
router.delete('/text-textures/:id', (req, res) =>
  deleteTextTexture(req as unknown as AuthRequest, res)
);

// ============================================
// WAVE 3C-3: SANDBOXED CUSTOM FONT UPLOADS
// ============================================

// GET /api/brand-kit/custom-fonts — List user's custom uploaded fonts (Ultra Pro)
router.get('/custom-fonts', (req, res) =>
  listCustomFonts(req as unknown as AuthRequest, res)
);

// POST /api/brand-kit/custom-fonts — Upload a sanitized .ttf/.otf custom font (Ultra Pro)
router.post('/custom-fonts', (req, res) =>
  uploadCustomFont(req as unknown as AuthRequest, res)
);

// GET /api/brand-kit/custom-fonts/:id/file — IDOR-scoped same-origin font proxy
router.get('/custom-fonts/:id/file', (req, res) =>
  getCustomFontFile(req as unknown as AuthRequest, res)
);

// DELETE /api/brand-kit/custom-fonts/:id — Delete a custom uploaded font
router.delete('/custom-fonts/:id', (req, res) =>
  deleteCustomFont(req as unknown as AuthRequest, res)
);

// ============================================
// CUSTOM CATEGORIES
// ============================================

// POST /api/brand-kit/categories — Add a new custom category
router.post('/categories', (req, res) =>
  addCustomCategory(req as unknown as AuthRequest, res)
);

// DELETE /api/brand-kit/categories/:id — Delete a custom category
router.delete('/categories/:id', (req, res) =>
  deleteCustomCategory(req as unknown as AuthRequest, res)
);

export default router;
