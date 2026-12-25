-- Admin password recovery tokens are hashed at rest and expire after 30 minutes.
-- This migration is additive and does not modify existing users, passwords, or sessions.
CREATE TABLE IF NOT EXISTS public."AdminPasswordReset" (
  "id" TEXT NOT NULL,
  "userId" TEXT NOT NULL,
  "tokenHash" TEXT NOT NULL,
  "expiresAt" TIMESTAMP(3) WITHOUT TIME ZONE NOT NULL,
  "usedAt" TIMESTAMP(3) WITHOUT TIME ZONE,
  "createdAt" TIMESTAMP(3) WITHOUT TIME ZONE NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "AdminPasswordReset_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "AdminPasswordReset_tokenHash_key" UNIQUE ("tokenHash"),
  CONSTRAINT "AdminPasswordReset_userId_fkey"
    FOREIGN KEY ("userId") REFERENCES public."User"("id")
    ON DELETE CASCADE ON UPDATE CASCADE
);
CREATE INDEX IF NOT EXISTS "AdminPasswordReset_userId_expiresAt_idx"
  ON public."AdminPasswordReset"("userId", "expiresAt");
ALTER TABLE public."AdminPasswordReset" ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE public."AdminPasswordReset" FROM anon, authenticated;
