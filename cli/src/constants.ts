export const CLI_VERSION = '0.1.0';
export const SCHEMA_VERSION = '1';
export const DEFAULT_API_URL =
  'https://thumbnail-maker-studio-production.up.railway.app';

export const DEFAULT_TIMEOUT_MS = 30_000;
export const GENERATE_TIMEOUT_MS = 180_000;
export const EXPORT_TIMEOUT_MS = 60_000;
export const MAX_PNG_BYTES = 25 * 1024 * 1024;
export const MAX_RETRY_AFTER_MS = 60_000;
export const MAX_VERIFICATION_URL_LENGTH = 2048;

export const VALID_TIERS = ['flash', 'standard', 'pro'] as const;
export type GenerationTier = (typeof VALID_TIERS)[number];

export const VALID_STYLES = [
  'bold',
  'minimalist',
  'dramatic',
  'cinematic',
  'professional',
  'creative',
  'gaming',
  'vibrant',
  'retro',
  'neon',
  'natural',
] as const;
export type ThumbnailStyle = (typeof VALID_STYLES)[number];

export const EXIT_CODES = {
  OK: 0,
  ERROR: 1,
  USAGE: 2,
  AUTH: 3,
  QUOTA: 4,
  RATE_LIMIT: 5,
  INDETERMINATE: 6,
} as const;

export type ExitCode = (typeof EXIT_CODES)[keyof typeof EXIT_CODES];
