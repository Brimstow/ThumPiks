-- ===========================================================================
-- Migration: Track D2 — RFC 8628 CLI Device Auth & ApiKey source metadata
-- Additive, idempotent, and lock-bounded for Railway `prisma migrate deploy`.
-- ===========================================================================

SET LOCAL lock_timeout = '5s';

ALTER TABLE "ApiKey"
  ADD COLUMN IF NOT EXISTS "source" TEXT NOT NULL DEFAULT 'manual';

ALTER TABLE "ApiKey"
  ADD COLUMN IF NOT EXISTS "deviceInfo" JSONB;

CREATE TABLE IF NOT EXISTS "CliDeviceAuth" (
    "id" TEXT NOT NULL,
    "deviceCodeHash" TEXT NOT NULL,
    "userCodeNormalized" TEXT NOT NULL,
    "userCodeDisplay" TEXT NOT NULL,
    "status" TEXT NOT NULL DEFAULT 'pending',
    "userId" TEXT,
    "scopes" TEXT[] NOT NULL DEFAULT ARRAY[]::TEXT[],
    "deviceName" TEXT NOT NULL,
    "deviceInfo" JSONB,
    "intervalSeconds" INTEGER NOT NULL DEFAULT 5,
    "lastPolledAt" TIMESTAMP(3),
    "slowDownCount" INTEGER NOT NULL DEFAULT 0,
    "approvedAt" TIMESTAMP(3),
    "consumedAt" TIMESTAMP(3),
    "apiKeyId" TEXT,
    "expiresAt" TIMESTAMP(3) NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "CliDeviceAuth_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "CliDeviceAuth_deviceCodeHash_len_chk" CHECK (char_length("deviceCodeHash") = 64)
);

CREATE UNIQUE INDEX IF NOT EXISTS "CliDeviceAuth_deviceCodeHash_key"
  ON "CliDeviceAuth"("deviceCodeHash");

CREATE UNIQUE INDEX IF NOT EXISTS "CliDeviceAuth_userCodeNormalized_key"
  ON "CliDeviceAuth"("userCodeNormalized");

CREATE INDEX IF NOT EXISTS "CliDeviceAuth_expiresAt_idx"
  ON "CliDeviceAuth"("expiresAt");

CREATE INDEX IF NOT EXISTS "CliDeviceAuth_userId_idx"
  ON "CliDeviceAuth"("userId");
