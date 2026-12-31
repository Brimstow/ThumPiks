SET LOCAL lock_timeout = '5s';

-- CreateTable
CREATE TABLE IF NOT EXISTS "FaceAvatar" (
    "id" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "isDefault" BOOLEAN NOT NULL DEFAULT false,
    "bakedRecipeJson" JSONB NOT NULL DEFAULT '{}',
    "preserveTraitsJson" JSONB NOT NULL DEFAULT '{}',
    "framingPreset" TEXT NOT NULL DEFAULT '85mm_portrait',
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "FaceAvatar_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE IF NOT EXISTS "FaceAvatarPhoto" (
    "id" TEXT NOT NULL,
    "avatarId" TEXT NOT NULL,
    "sourceType" TEXT NOT NULL,
    "sourceAssetRefId" TEXT,
    "rawUrl" TEXT NOT NULL,
    "rawPublicId" TEXT NOT NULL,
    "bakedUrl" TEXT,
    "bakedPublicId" TEXT,
    "angle" TEXT NOT NULL DEFAULT 'front',
    "expression" TEXT NOT NULL DEFAULT 'neutral',
    "qualityScore" DOUBLE PRECISION,
    "isPrimary" BOOLEAN NOT NULL DEFAULT false,
    "sortOrder" INTEGER NOT NULL DEFAULT 0,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "FaceAvatarPhoto_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE IF NOT EXISTS "FaceExpressionJob" (
    "id" TEXT NOT NULL,
    "avatarId" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "idempotencyKey" TEXT,
    "status" TEXT NOT NULL DEFAULT 'queued',
    "slotsJson" JSONB NOT NULL DEFAULT '[]',
    "creditsReserved" INTEGER NOT NULL DEFAULT 0,
    "creditsRefunded" INTEGER NOT NULL DEFAULT 0,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "FaceExpressionJob_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX IF NOT EXISTS "FaceAvatar_userId_isDefault_idx" ON "FaceAvatar"("userId", "isDefault");

-- CreateIndex
CREATE INDEX IF NOT EXISTS "FaceAvatarPhoto_avatarId_expression_idx" ON "FaceAvatarPhoto"("avatarId", "expression");

-- CreateIndex
CREATE INDEX IF NOT EXISTS "FaceExpressionJob_avatarId_idx" ON "FaceExpressionJob"("avatarId");

-- CreateIndex
CREATE INDEX IF NOT EXISTS "FaceExpressionJob_userId_status_idx" ON "FaceExpressionJob"("userId", "status");

-- CreateIndex
CREATE INDEX IF NOT EXISTS "FaceExpressionJob_userId_createdAt_idx" ON "FaceExpressionJob"("userId", "createdAt" DESC);

-- CreateIndex
CREATE UNIQUE INDEX IF NOT EXISTS "FaceExpressionJob_userId_idempotencyKey_key" ON "FaceExpressionJob"("userId", "idempotencyKey");

-- AddForeignKey
DO $$
BEGIN
    ALTER TABLE "FaceAvatar" ADD CONSTRAINT "FaceAvatar_userId_fkey" FOREIGN KEY ("userId") REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE;
EXCEPTION WHEN duplicate_object THEN NULL;
END $$;

-- AddForeignKey
DO $$
BEGIN
    ALTER TABLE "FaceAvatarPhoto" ADD CONSTRAINT "FaceAvatarPhoto_avatarId_fkey" FOREIGN KEY ("avatarId") REFERENCES "FaceAvatar"("id") ON DELETE CASCADE ON UPDATE CASCADE;
EXCEPTION WHEN duplicate_object THEN NULL;
END $$;

-- AddForeignKey
DO $$
BEGIN
    ALTER TABLE "FaceExpressionJob" ADD CONSTRAINT "FaceExpressionJob_avatarId_fkey" FOREIGN KEY ("avatarId") REFERENCES "FaceAvatar"("id") ON DELETE CASCADE ON UPDATE CASCADE;
EXCEPTION WHEN duplicate_object THEN NULL;
END $$;

-- AddForeignKey
DO $$
BEGIN
    ALTER TABLE "FaceExpressionJob" ADD CONSTRAINT "FaceExpressionJob_userId_fkey" FOREIGN KEY ("userId") REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE;
EXCEPTION WHEN duplicate_object THEN NULL;
END $$;
