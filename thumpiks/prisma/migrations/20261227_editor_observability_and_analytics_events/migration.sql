-- ===========================================================================
-- Migration: PR B — Client Telemetry Observability & analytics_events table
-- Additive, idempotent, and lock-bounded for Railway `prisma migrate deploy`.
-- ===========================================================================

SET LOCAL lock_timeout = '5s';

CREATE TABLE IF NOT EXISTS "ClientTelemetryEvent" (
    "id" TEXT NOT NULL,
    "fingerprint" TEXT NOT NULL,
    "kind" TEXT NOT NULL,
    "severity" TEXT NOT NULL DEFAULT 'error',
    "action" TEXT,
    "httpStatus" INTEGER,
    "message" TEXT NOT NULL,
    "stackSummary" TEXT,
    "breadcrumbs" JSONB,
    "stateSnapshot" JSONB,
    "userId" TEXT,
    "sessionId" TEXT,
    "documentId" TEXT,
    "route" TEXT,
    "buildSha" TEXT,
    "userAgent" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "ClientTelemetryEvent_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "ClientTelemetryEvent_fingerprint_len_chk" CHECK (char_length("fingerprint") = 16)
);

CREATE INDEX IF NOT EXISTS "ClientTelemetryEvent_createdAt_idx"
  ON "ClientTelemetryEvent"("createdAt" DESC);

CREATE INDEX IF NOT EXISTS "ClientTelemetryEvent_fingerprint_createdAt_idx"
  ON "ClientTelemetryEvent"("fingerprint", "createdAt" DESC);

CREATE INDEX IF NOT EXISTS "ClientTelemetryEvent_kind_action_createdAt_idx"
  ON "ClientTelemetryEvent"("kind", "action", "createdAt" DESC);

CREATE TABLE IF NOT EXISTS "analytics_events" (
    "id" BIGSERIAL NOT NULL,
    "user_id" TEXT NOT NULL,
    "action" TEXT NOT NULL,
    "resource" TEXT NOT NULL,
    "resource_id" TEXT NOT NULL,
    "timestamp" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "metadata" JSONB NOT NULL DEFAULT '{}'::jsonb,

    CONSTRAINT "analytics_events_pkey" PRIMARY KEY ("id")
);

CREATE INDEX IF NOT EXISTS "analytics_events_timestamp_idx"
  ON "analytics_events"("timestamp" DESC);

CREATE INDEX IF NOT EXISTS "analytics_events_user_id_timestamp_idx"
  ON "analytics_events"("user_id", "timestamp" DESC);
