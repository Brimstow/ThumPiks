-- ===========================================================================
-- Migration: PR #25 Fast DDL — Thumbnail.displayImageUrl & Webhook Claim Columns
-- Additive, idempotent, and lock-bounded for Railway `prisma migrate deploy`.
-- Backfill runs out-of-band via advisory-locked keyset chunks; indexes build
-- in dedicated single-statement `CREATE INDEX CONCURRENTLY` migrations.
-- ===========================================================================

SET LOCAL lock_timeout = '5s';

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

-- 2. ProcessedWebhookEvent: atomic claim-first state machine columns
ALTER TABLE "ProcessedWebhookEvent"
  ADD COLUMN IF NOT EXISTS "status" TEXT NOT NULL DEFAULT 'completed';
ALTER TABLE "ProcessedWebhookEvent"
  ADD COLUMN IF NOT EXISTS "lockedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP;
ALTER TABLE "ProcessedWebhookEvent"
  ADD COLUMN IF NOT EXISTS "lockToken" TEXT;
