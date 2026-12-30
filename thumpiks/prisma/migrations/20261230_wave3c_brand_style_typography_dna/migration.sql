-- Wave 3C-1: add optional typographyDna JSONB column on BrandStylePreset
-- Expand-only, nullable, idempotent for safe production migrate deploy.
SET LOCAL lock_timeout = '5s';

ALTER TABLE "BrandStylePreset"
  ADD COLUMN IF NOT EXISTS "typographyDna" JSONB;
