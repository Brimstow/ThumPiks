CREATE INDEX CONCURRENTLY IF NOT EXISTS "ProcessedWebhookEvent_status_lockedAt_idx"
  ON "ProcessedWebhookEvent"("status", "lockedAt");
