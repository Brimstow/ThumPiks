CREATE INDEX CONCURRENTLY IF NOT EXISTS "Thumbnail_projectId_createdAt_idx"
  ON "Thumbnail"("projectId", "createdAt" DESC);
