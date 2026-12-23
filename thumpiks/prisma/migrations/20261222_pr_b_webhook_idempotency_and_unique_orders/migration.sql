-- ===========================================================================
-- Migration: PR B Webhook Idempotency & Unique Order/Refund Constraints
-- Adds ProcessedWebhookEvent table, refundOfTransactionId column, and
-- unique indexes on CreditTransaction(stripePaymentId, polarOrderId, refundOfTransactionId).
-- ===========================================================================

-- CreditTransaction: idempotent refund linkage + unique provider payment/order IDs
ALTER TABLE "CreditTransaction" ADD COLUMN IF NOT EXISTS "refundOfTransactionId" TEXT;

-- Archive any legacy duplicate provider IDs into metadata and null out secondary rows
-- so unique index creation succeeds cleanly on existing production databases.
WITH ranked AS (
    SELECT "id", "stripePaymentId",
           ROW_NUMBER() OVER (PARTITION BY "stripePaymentId" ORDER BY "createdAt" ASC, "id" ASC) AS rn
    FROM "CreditTransaction"
    WHERE "stripePaymentId" IS NOT NULL
)
UPDATE "CreditTransaction" ct
SET "metadata" = COALESCE(ct."metadata", '{}'::jsonb) || jsonb_build_object('archivedDuplicateStripePaymentId', ranked."stripePaymentId"),
    "stripePaymentId" = NULL
FROM ranked
WHERE ct."id" = ranked."id" AND ranked.rn > 1;

WITH ranked AS (
    SELECT "id", "polarOrderId",
           ROW_NUMBER() OVER (PARTITION BY "polarOrderId" ORDER BY "createdAt" ASC, "id" ASC) AS rn
    FROM "CreditTransaction"
    WHERE "polarOrderId" IS NOT NULL
)
UPDATE "CreditTransaction" ct
SET "metadata" = COALESCE(ct."metadata", '{}'::jsonb) || jsonb_build_object('archivedDuplicatePolarOrderId', ranked."polarOrderId"),
    "polarOrderId" = NULL
FROM ranked
WHERE ct."id" = ranked."id" AND ranked.rn > 1;

WITH ranked AS (
    SELECT "id", "refundOfTransactionId",
           ROW_NUMBER() OVER (PARTITION BY "refundOfTransactionId" ORDER BY "createdAt" ASC, "id" ASC) AS rn
    FROM "CreditTransaction"
    WHERE "refundOfTransactionId" IS NOT NULL
)
UPDATE "CreditTransaction" ct
SET "metadata" = COALESCE(ct."metadata", '{}'::jsonb) || jsonb_build_object('archivedDuplicateRefundOfTransactionId', ranked."refundOfTransactionId"),
    "refundOfTransactionId" = NULL
FROM ranked
WHERE ct."id" = ranked."id" AND ranked.rn > 1;

CREATE UNIQUE INDEX IF NOT EXISTS "CreditTransaction_stripePaymentId_key" ON "CreditTransaction"("stripePaymentId");
CREATE UNIQUE INDEX IF NOT EXISTS "CreditTransaction_polarOrderId_key" ON "CreditTransaction"("polarOrderId");
CREATE UNIQUE INDEX IF NOT EXISTS "CreditTransaction_refundOfTransactionId_key" ON "CreditTransaction"("refundOfTransactionId");

-- ProcessedWebhookEvent: durable webhook delivery deduplication across replicas
CREATE TABLE IF NOT EXISTS "ProcessedWebhookEvent" (
    "id" TEXT NOT NULL,
    "provider" TEXT NOT NULL,
    "webhookId" TEXT NOT NULL,
    "eventType" TEXT NOT NULL,
    "processedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "ProcessedWebhookEvent_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX IF NOT EXISTS "ProcessedWebhookEvent_provider_webhookId_key" ON "ProcessedWebhookEvent"("provider", "webhookId");
CREATE INDEX IF NOT EXISTS "ProcessedWebhookEvent_processedAt_idx" ON "ProcessedWebhookEvent"("processedAt");
