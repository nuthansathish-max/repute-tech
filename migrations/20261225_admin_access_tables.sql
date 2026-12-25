-- Reconcile the Admin access tables with their Prisma models.
-- Additive/idempotent: existing grants, invitations, and permission rows are preserved.
CREATE TABLE IF NOT EXISTS public."AdminAccess" (
  "id" TEXT PRIMARY KEY,
  "userId" TEXT NOT NULL UNIQUE REFERENCES public."User"("id") ON DELETE CASCADE,
  "role" TEXT NOT NULL CHECK ("role" IN ('ADMIN','SUPER_ADMIN')),
  "isActive" BOOLEAN NOT NULL DEFAULT TRUE,
  "grantedByUserId" TEXT,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP
);

CREATE TABLE IF NOT EXISTS public."AdminPermission" (
  "id" TEXT PRIMARY KEY,
  "adminAccessId" TEXT NOT NULL REFERENCES public."AdminAccess"("id") ON DELETE CASCADE,
  "permission" TEXT NOT NULL,
  "grantedByUserId" TEXT,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  UNIQUE ("adminAccessId", "permission")
);

CREATE TABLE IF NOT EXISTS public."AdminInvitation" (
  "id" TEXT PRIMARY KEY,
  "email" TEXT NOT NULL,
  "name" TEXT NOT NULL,
  "tokenHash" TEXT NOT NULL UNIQUE,
  "status" TEXT NOT NULL DEFAULT 'PENDING' CHECK ("status" IN ('PENDING','ACCEPTED','EXPIRED','REVOKED')),
  "invitedByUserId" TEXT NOT NULL,
  "acceptedUserId" TEXT,
  "expiresAt" TIMESTAMP(3) NOT NULL,
  "acceptedAt" TIMESTAMP(3),
  "revokedAt" TIMESTAMP(3),
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP
);

CREATE INDEX IF NOT EXISTS "AdminPermission_access_idx"
  ON public."AdminPermission" ("adminAccessId");
CREATE INDEX IF NOT EXISTS "AdminInvitation_email_status_idx"
  ON public."AdminInvitation" (LOWER("email"), "status");
CREATE INDEX IF NOT EXISTS "AdminInvitation_expiry_idx"
  ON public."AdminInvitation" ("status", "expiresAt");
CREATE UNIQUE INDEX IF NOT EXISTS "AdminInvitation_one_pending_per_email"
  ON public."AdminInvitation" (LOWER("email"))
  WHERE "status" = 'PENDING';

DO $migration$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conname = 'AdminAccess_role_check'
      AND conrelid = 'public."AdminAccess"'::regclass
  ) THEN
    ALTER TABLE public."AdminAccess"
      ADD CONSTRAINT "AdminAccess_role_check"
      CHECK ("role" IN ('ADMIN','SUPER_ADMIN'));
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conname = 'AdminInvitation_status_check'
      AND conrelid = 'public."AdminInvitation"'::regclass
  ) THEN
    ALTER TABLE public."AdminInvitation"
      ADD CONSTRAINT "AdminInvitation_status_check"
      CHECK ("status" IN ('PENDING','ACCEPTED','EXPIRED','REVOKED'));
  END IF;
END
$migration$;
