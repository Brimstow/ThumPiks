-- Expand-and-contract Phase 1: reconcile legacy User.emailVerified with canonical User.isVerified.
-- Preserves both columns for zero-downtime rolling deploys and rollback safety;
-- dropping emailVerified is deferred to a separate Contract PR.
SET LOCAL lock_timeout = '5s';

UPDATE "User"
SET "isVerified" = true
WHERE "emailVerified" = true AND "isVerified" = false;

UPDATE "User"
SET "emailVerified" = true
WHERE "isVerified" = true AND "emailVerified" = false;
