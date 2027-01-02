SET LOCAL lock_timeout = '5s';

-- CreateTable
CREATE TABLE IF NOT EXISTS "FacePolishJob" (
    "id" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "avatarId" TEXT,
    "idempotencyKey" TEXT,
    "passType" TEXT NOT NULL,
    "tier" TEXT NOT NULL DEFAULT 'pro',
    "status" TEXT NOT NULL DEFAULT 'queued',
    "payloadJson" JSONB NOT NULL DEFAULT '{}',
    "resultUrl" TEXT,
    "resultWidth" INTEGER,
    "resultHeight" INTEGER,
    "creditsReserved" INTEGER NOT NULL DEFAULT 0,
    "creditsRefunded" INTEGER NOT NULL DEFAULT 0,
    "errorMessage" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "FacePolishJob_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX IF NOT EXISTS "FacePolishJob_userId_status_idx" ON "FacePolishJob"("userId", "status");

-- CreateIndex
CREATE INDEX IF NOT EXISTS "FacePolishJob_userId_createdAt_idx" ON "FacePolishJob"("userId", "createdAt" DESC);

-- CreateIndex
CREATE UNIQUE INDEX IF NOT EXISTS "FacePolishJob_userId_idempotencyKey_key" ON "FacePolishJob"("userId", "idempotencyKey");

-- AddForeignKey
DO $$
BEGIN
    IF NOT EXISTS (
        SELECT 1 FROM pg_constraint WHERE conname = 'FacePolishJob_userId_fkey'
    ) THEN
        ALTER TABLE "FacePolishJob" ADD CONSTRAINT "FacePolishJob_userId_fkey"
            FOREIGN KEY ("userId") REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE;
    END IF;
END $$;

-- AddForeignKey
DO $$
BEGIN
    IF NOT EXISTS (
        SELECT 1 FROM pg_constraint WHERE conname = 'FacePolishJob_avatarId_fkey'
    ) THEN
        ALTER TABLE "FacePolishJob" ADD CONSTRAINT "FacePolishJob_avatarId_fkey"
            FOREIGN KEY ("avatarId") REFERENCES "FaceAvatar"("id") ON DELETE SET NULL ON UPDATE CASCADE;
    END IF;
END $$;
