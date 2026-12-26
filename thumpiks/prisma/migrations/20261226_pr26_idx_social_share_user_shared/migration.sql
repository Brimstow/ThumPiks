CREATE INDEX CONCURRENTLY IF NOT EXISTS "SocialShare_userId_sharedAt_idx"
  ON "SocialShare"("userId", "sharedAt");
