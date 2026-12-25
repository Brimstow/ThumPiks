-- ===========================================================================
-- Migration: PR #25 Zero-TOAST Thumbnail displayImageUrl & Webhook Claim Columns
-- Additive and idempotent: safe for Railway `prisma migrate deploy`.
-- ===========================================================================

-- 1. Thumbnail.displayImageUrl: inline heap URL avoiding TOASTed base64 blobs
ALTER TABLE "Thumbnail" ADD COLUMN IF NOT EXISTS "displayImageUrl" TEXT;

CREATE OR REPLACE FUNCTION set_thumbnail_display_image_url()
RETURNS TRIGGER AS $$
BEGIN
  IF NEW."imageUrl" IS NOT NULL AND LOWER(SUBSTR(NEW."imageUrl", 1, 5)) = 'data:' THEN
    NEW."displayImageUrl" := '/api/thumbnails/' || NEW."id" || '/image';
  ELSE
    NEW."displayImageUrl" := NEW."imageUrl";
  END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS trg_thumbnail_display_image_url ON "Thumbnail";
CREATE TRIGGER trg_thumbnail_display_image_url
BEFORE INSERT OR UPDATE OF "imageUrl" ON "Thumbnail"
FOR EACH ROW
EXECUTE FUNCTION set_thumbnail_display_image_url();

UPDATE "Thumbnail"
SET "displayImageUrl" = CASE
  WHEN LOWER(SUBSTR("imageUrl", 1, 5)) = 'data:' THEN '/api/thumbnails/' || "id" || '/image'
  ELSE "imageUrl"
END
WHERE "displayImageUrl" IS NULL;

CREATE INDEX IF NOT EXISTS "Thumbnail_userId_deletedAt_createdAt_idx"
  ON "Thumbnail"("userId", "deletedAt", "createdAt");

-- 2. ProcessedWebhookEvent: atomic claim-first state machine columns
ALTER TABLE "ProcessedWebhookEvent"
  ADD COLUMN IF NOT EXISTS "status" TEXT NOT NULL DEFAULT 'completed';
ALTER TABLE "ProcessedWebhookEvent"
  ADD COLUMN IF NOT EXISTS "lockedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP;
ALTER TABLE "ProcessedWebhookEvent"
  ADD COLUMN IF NOT EXISTS "lockToken" TEXT;

CREATE INDEX IF NOT EXISTS "ProcessedWebhookEvent_status_lockedAt_idx"
  ON "ProcessedWebhookEvent"("status", "lockedAt");
