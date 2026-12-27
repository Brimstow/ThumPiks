-- ===========================================================================
-- Migration: Track D1 — Add ApiKey table for scoped personal CLI/agent keys
-- Additive, idempotent, and lock-bounded for Railway `prisma migrate deploy`.
-- `lastUsedAt` is intentionally unindexed with fillfactor = 85 to enable
-- PostgreSQL HOT updates and avoid index bloat on throttled key touches.
-- ===========================================================================

SET LOCAL lock_timeout = '5s';

CREATE TABLE IF NOT EXISTS "ApiKey" (
    "id" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "keyPrefix" TEXT NOT NULL,
    "keyHash" TEXT NOT NULL,
    "scopes" TEXT[] NOT NULL DEFAULT ARRAY[]::TEXT[],
    "lastUsedAt" TIMESTAMP(3),
    "expiresAt" TIMESTAMP(3),
    "revokedAt" TIMESTAMP(3),
    "revokedReason" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "ApiKey_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "ApiKey_keyHash_len_chk" CHECK (char_length("keyHash") = 64)
) WITH (fillfactor = 85);

CREATE UNIQUE INDEX IF NOT EXISTS "ApiKey_keyHash_key" ON "ApiKey"("keyHash");

CREATE INDEX IF NOT EXISTS "ApiKey_userId_revokedAt_createdAt_idx"
  ON "ApiKey"("userId", "revokedAt", "createdAt" DESC);

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint WHERE conname = 'ApiKey_userId_fkey'
  ) THEN
    ALTER TABLE "ApiKey"
      ADD CONSTRAINT "ApiKey_userId_fkey"
      FOREIGN KEY ("userId") REFERENCES "User"("id")
      ON DELETE CASCADE ON UPDATE CASCADE;
  END IF;
END
$$;

-- Durable cross-replica idempotency records for Track D1 CLI/agent requests
CREATE TABLE IF NOT EXISTS "ApiIdempotencyRecord" (
    "id" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "route" TEXT NOT NULL,
    "idempotencyKey" TEXT NOT NULL,
    "requestHash" TEXT NOT NULL,
    "status" TEXT NOT NULL DEFAULT 'processing',
    "lockToken" TEXT,
    "lockedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "responseStatus" INTEGER,
    "responseBody" JSONB,
    "expiresAt" TIMESTAMP(3) NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "ApiIdempotencyRecord_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX IF NOT EXISTS "ApiIdempotencyRecord_userId_route_idempotencyKey_key"
  ON "ApiIdempotencyRecord"("userId", "route", "idempotencyKey");

CREATE INDEX IF NOT EXISTS "ApiIdempotencyRecord_expiresAt_idx"
  ON "ApiIdempotencyRecord"("expiresAt");
