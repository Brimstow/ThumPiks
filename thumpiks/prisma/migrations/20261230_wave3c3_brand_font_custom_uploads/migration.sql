SET LOCAL lock_timeout = '5s';
ALTER TABLE "BrandFont" ADD COLUMN IF NOT EXISTS "fileUrl" TEXT;
ALTER TABLE "BrandFont" ADD COLUMN IF NOT EXISTS "publicId" TEXT;
ALTER TABLE "BrandFont" ADD COLUMN IF NOT EXISTS "fontAlias" TEXT;
ALTER TABLE "BrandFont" ADD COLUMN IF NOT EXISTS "fileHash" TEXT;
ALTER TABLE "BrandFont" ADD COLUMN IF NOT EXISTS "fontFormat" TEXT;
CREATE INDEX IF NOT EXISTS "BrandFont_userId_role_idx" ON "BrandFont"("userId", "role");
CREATE UNIQUE INDEX IF NOT EXISTS "BrandFont_userId_fontAlias_key" ON "BrandFont"("userId", "fontAlias");
