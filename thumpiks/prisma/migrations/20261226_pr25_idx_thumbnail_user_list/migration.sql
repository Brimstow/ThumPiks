CREATE INDEX CONCURRENTLY IF NOT EXISTS "Thumbnail_userId_deletedAt_createdAt_idx"
  ON "Thumbnail"("userId", "deletedAt", "createdAt");
