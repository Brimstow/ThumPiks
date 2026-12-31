/**
 * Backend Feature Flags Configuration (Wave 3C Staggered Rollout).
 *
 * All Wave 3C typography upsell features default to `false` (dark in prod)
 * until explicitly enabled via environment variables.
 */

export interface TypographyFeatureFlags {
  /** Wave 3C-1: Save & apply custom Typography DNA presets ("My Styles"). */
  savedStyles: boolean;
  /** Wave 3C-2: Built-in & custom texture-masked headline fills. */
  textureFills: boolean;
  /** Wave 3C-3: Sandboxed Ultra Pro custom .ttf/.otf font uploads. */
  customFonts: boolean;
}

export function getTypographyFeatureFlags(): TypographyFeatureFlags {
  return {
    savedStyles: process.env.FEATURE_TYPOGRAPHY_SAVED_STYLES === 'true',
    textureFills: process.env.FEATURE_TYPOGRAPHY_TEXTURE_FILLS === 'true',
    customFonts: process.env.FEATURE_TYPOGRAPHY_CUSTOM_FONTS === 'true',
  };
}
