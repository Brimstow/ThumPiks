import { z } from 'zod';
import { TextFillTextureSchema } from '../thumbnail/text-texture.util';

const HEX_COLOR_RE = /^#[0-9A-Fa-f]{6}$/;
const CUSTOM_FONT_ALIAS_RE = /^tp_u_[a-f0-9]{16}$/;
const SAFE_RGBA_RE =
  /^rgba?\(\s*\d{1,3}\s*,\s*\d{1,3}\s*,\s*\d{1,3}(?:\s*,\s*(?:0|1|0?\.\d+))?\s*\)$/;
const SHADOW_LENGTH_RE = /^(?:0|-?\d+(?:\.\d+)?px)$/;
const SHADOW_COLOR_SOURCE =
  '(?:#[0-9A-Fa-f]{6}|rgba?\\(\\s*\\d{1,3}\\s*,\\s*\\d{1,3}\\s*,\\s*\\d{1,3}(?:\\s*,\\s*(?:0|1|0?\\.\\d+))?\\s*\\))';
const LEADING_SHADOW_COLOR_RE = new RegExp(
  `^(${SHADOW_COLOR_SOURCE})\\s+(.+)$`
);
const TRAILING_SHADOW_COLOR_RE = new RegExp(
  `^(.+?)\\s+(${SHADOW_COLOR_SOURCE})$`
);

/**
 * Strict allowlist of Studio bundled fonts, client THUMBNAIL_FONTS / MOOD_FONTS
 * stacks, and backend BUNDLED_FONT_FILES family names. Prevents unbalanced-quote
 * Canvas/CSS fallback breakage and arbitrary fallback-stack injection.
 */
export const ALLOWED_STUDIO_FONT_FAMILIES: ReadonlySet<string> = new Set([
  // Bare bundled backend & Studio family names
  'Anton',
  'Bebas Neue',
  'Montserrat',
  'Bangers',
  'Playfair Display',
  'Black Ops One',
  'Chakra Petch',
  'JetBrains Mono',
  'Permanent Marker',
  'Archivo Black',
  'Oswald',
  'Inter',
  'Poppins',
  'Impact',
  'Arial',
  'Georgia',
  // Exact THUMBNAIL_FONTS CSS stacks (client/src/constants/text-styles.ts)
  "'Anton', sans-serif",
  "'Archivo Black', sans-serif",
  "'Bebas Neue', sans-serif",
  "'Oswald', sans-serif",
  'Impact, Arial Black, sans-serif',
  "'Bangers', cursive",
  "'Black Ops One', sans-serif",
  "'Chakra Petch', sans-serif",
  "'Permanent Marker', cursive",
  "'Montserrat', sans-serif",
  "'JetBrains Mono', monospace",
  "'Inter', sans-serif",
  "'Poppins', sans-serif",
  'Arial, Helvetica, sans-serif',
  "'Playfair Display', serif",
  'Georgia, serif',
  // Exact MOOD_FONTS CSS stacks (client/src/constants/text-styles.ts)
  'Oswald, Impact, sans-serif',
  'Bangers, Impact, cursive',
  'Bangers, Poppins, cursive',
  'Poppins, Nunito, sans-serif',
  'Quicksand, Nunito, sans-serif',
  'Playfair Display, Georgia, serif',
  'Montserrat, Arial, sans-serif',
  'Montserrat, Oswald, sans-serif',
]);

export function isAllowedFontFamily(value: string): boolean {
  return (
    ALLOWED_STUDIO_FONT_FAMILIES.has(value) || CUSTOM_FONT_ALIAS_RE.test(value)
  );
}

/**
 * Positive allowlist validator for CSS text-shadow values.
 * Caps layer count to <= 2 and bounds offsets/blur to prevent GPU/Canvas DoS.
 */
export function isSafeCssTextShadow(raw: string): boolean {
  const value = raw.trim();
  if (value === '' || value === 'none') return true;
  if (value.length > 160) return false;

  // Split on commas outside parentheses while rejecting unbalanced parens
  const layers: string[] = [];
  let depth = 0;
  let start = 0;
  for (let i = 0; i < value.length; i++) {
    const ch = value[i];
    if (ch === '(') {
      depth++;
    } else if (ch === ')') {
      depth--;
      if (depth < 0) return false;
    } else if (ch === ',' && depth === 0) {
      layers.push(value.slice(start, i).trim());
      start = i + 1;
    }
  }
  if (depth !== 0) return false;
  layers.push(value.slice(start).trim());

  if (layers.length < 1 || layers.length > 2) return false;

  for (const layer of layers) {
    if (!layer) return false;
    const leadMatch = LEADING_SHADOW_COLOR_RE.exec(layer);
    const trailMatch = leadMatch ? null : TRAILING_SHADOW_COLOR_RE.exec(layer);
    const lengthsPart = leadMatch
      ? leadMatch[2]
      : trailMatch
        ? trailMatch[1]
        : null;
    if (!lengthsPart) return false;

    const tokens = lengthsPart.trim().split(/\s+/);
    const [xTok, yTok, blurTok] = tokens;
    if (tokens.length < 2 || tokens.length > 3 || !xTok || !yTok) return false;
    if (!tokens.every(t => SHADOW_LENGTH_RE.test(t))) return false;

    const offsetX = Number.parseFloat(xTok);
    const offsetY = Number.parseFloat(yTok);
    if (
      !Number.isFinite(offsetX) ||
      offsetX < -50 ||
      offsetX > 50 ||
      !Number.isFinite(offsetY) ||
      offsetY < -50 ||
      offsetY > 50
    ) {
      return false;
    }

    if (blurTok !== undefined) {
      if (blurTok.startsWith('-')) return false;
      const blur = Number.parseFloat(blurTok);
      if (!Number.isFinite(blur) || blur < 0 || blur > 64) {
        return false;
      }
    }
  }

  return true;
}

const ColorOrTransparentSchema = z
  .string()
  .refine(
    v => v === 'transparent' || HEX_COLOR_RE.test(v) || SAFE_RGBA_RE.test(v),
    'Must be a #RRGGBB hex color, rgb/rgba color, or transparent'
  );

const OptionalBgColorSchema = z
  .string()
  .refine(
    v => v === '' || HEX_COLOR_RE.test(v) || SAFE_RGBA_RE.test(v),
    'Must be empty, #RRGGBB hex, or rgb/rgba color'
  );

export const SavedTypographyDnaSchema = z
  .object({
    fontFamily: z
      .string()
      .trim()
      .refine(
        isAllowedFontFamily,
        'fontFamily must be an approved Studio font or valid custom font alias'
      ),
    fontWeight: z.number().int().min(100).max(900).default(900),
    fontStyle: z.enum(['normal', 'italic']).default('normal'),
    fill: z.string().regex(HEX_COLOR_RE, 'fill must be a #RRGGBB hex color'),
    fillGradient: z
      .object({
        top: z.string().regex(HEX_COLOR_RE, 'top must be a #RRGGBB hex color'),
        bottom: z
          .string()
          .regex(HEX_COLOR_RE, 'bottom must be a #RRGGBB hex color'),
      })
      .strict()
      .nullable()
      .optional(),
    stroke: ColorOrTransparentSchema.default('#000000'),
    strokeWidth: z.number().finite().min(0).max(30).default(0),
    outerStroke: z.boolean().default(true),
    textShadow: z
      .string()
      .max(160)
      .refine(
        isSafeCssTextShadow,
        'textShadow must be up to 2 valid px/hex/rgba shadow layers within safe bounds'
      )
      .optional(),
    liftShadow: z.boolean().default(false),
    hardShadow: z
      .object({
        offsetX: z.number().finite().min(-40).max(40),
        offsetY: z.number().finite().min(-40).max(40),
        color: z.string().regex(HEX_COLOR_RE),
      })
      .strict()
      .nullable()
      .optional(),
    extrude3d: z
      .object({
        depth: z.number().finite().min(1).max(24),
        dx: z.number().finite().min(-40).max(40),
        dy: z.number().finite().min(-40).max(40),
        color: z
          .string()
          .regex(HEX_COLOR_RE, 'color must be a #RRGGBB hex color')
          .optional(),
      })
      .strict()
      .nullable()
      .optional(),
    backgroundColor: OptionalBgColorSchema.optional(),
    backgroundPadding: z.number().finite().min(0).max(48).optional(),
    letterSpacing: z.number().finite().min(-10).max(40).default(0),
    lineHeight: z.number().finite().min(0.6).max(2.0).default(0.95),
    textTransform: z
      .enum(['none', 'uppercase', 'lowercase', 'capitalize'])
      .default('uppercase'),
    accentDecoration: z.enum(['none', 'brush-underline']).default('none'),
    accentDecorationColor: z.string().regex(HEX_COLOR_RE).optional(),
    backingCard: z
      .object({
        color: z.string().regex(HEX_COLOR_RE),
        opacity: z.number().finite().min(0).max(1),
        radius: z.number().finite().min(0).max(64),
        borderColor: ColorOrTransparentSchema.optional(),
      })
      .strict()
      .nullable()
      .optional(),
    curve: z.number().finite().min(-100).max(100).default(0),
    warpType: z
      .enum(['none', 'arch', 'wave', 'bulge', 'perspective'])
      .default('none'),
    warpIntensity: z.number().finite().min(0).max(100).default(50),
    fillTexture: TextFillTextureSchema.nullable().optional(),
    theme: z.enum(['dark', 'light']).default('dark'),
  })
  .strict();

export type SavedTypographyDna = z.infer<typeof SavedTypographyDnaSchema>;

export const CreateSavedTypographyStyleSchema = z
  .object({
    name: z
      .string()
      .trim()
      .min(1, 'Style name is required')
      .max(40, 'Style name must be 40 characters or fewer'),
    typographyDna: SavedTypographyDnaSchema,
  })
  .strict();
