SET LOCAL lock_timeout = '5s';

-- Idempotent migration adding per-avatar default Post-Gen Face Polish recipe (Milestone 3A).
ALTER TABLE "FaceAvatar" ADD COLUMN IF NOT EXISTS "postGenRecipeJson" JSONB NOT NULL DEFAULT '{}';
