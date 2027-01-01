SET LOCAL lock_timeout = '5s';

-- Idempotent migration for FaceAvatarPhoto pool separation, active reference toggle,
-- custom expression labels, and model provenance badges (Slices A + B).
ALTER TABLE "FaceAvatarPhoto" ADD COLUMN IF NOT EXISTS "pool" TEXT NOT NULL DEFAULT 'reference';
ALTER TABLE "FaceAvatarPhoto" ADD COLUMN IF NOT EXISTS "isActiveReference" BOOLEAN NOT NULL DEFAULT true;
ALTER TABLE "FaceAvatarPhoto" ADD COLUMN IF NOT EXISTS "customLabel" TEXT;
ALTER TABLE "FaceAvatarPhoto" ADD COLUMN IF NOT EXISTS "customPrompt" TEXT;
ALTER TABLE "FaceAvatarPhoto" ADD COLUMN IF NOT EXISTS "modelLabel" TEXT;
CREATE INDEX IF NOT EXISTS "FaceAvatarPhoto_avatarId_pool_idx" ON "FaceAvatarPhoto"("avatarId", "pool");
UPDATE "FaceAvatarPhoto"
SET "pool" = 'gallery',
    "isActiveReference" = false,
    "isPrimary" = false
WHERE "sourceType" = 'expression_pack'
  AND "pool" = 'reference';
