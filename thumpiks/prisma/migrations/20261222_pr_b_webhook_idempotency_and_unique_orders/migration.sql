-- ===========================================================================
-- Migration: PR B Webhook Idempotency & Unique Order/Refund Constraints
-- Adds ProcessedWebhookEvent table, refundOfTransactionId column, and
-- unique indexes on CreditTransaction(stripePaymentId, polarOrderId, refundOfTransactionId).
-- ===========================================================================

-- CreditTransaction: idempotent refund linkage + unique provider payment/order IDs
ALTER TABLE "CreditTransaction" ADD COLUMN IF NOT EXISTS "refundOfTransactionId" TEXT;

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
