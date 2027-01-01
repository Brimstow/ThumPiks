-- Add sortOrder column to UserAsset for custom drag-and-drop ordering on /dashboard/uploads
ALTER TABLE "UserAsset" ADD COLUMN IF NOT EXISTS "sortOrder" INTEGER NOT NULL DEFAULT 0;

CREATE INDEX IF NOT EXISTS "UserAsset_userId_sortOrder_idx" ON "UserAsset"("userId", "sortOrder");
