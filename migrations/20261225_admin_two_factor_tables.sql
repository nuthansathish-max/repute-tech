-- Reconcile the Admin authenticator and short-lived challenge tables.
-- Additive/idempotent; preserves encrypted secrets, recovery hashes, and challenge rows.
CREATE TABLE IF NOT EXISTS public."AdminTwoFactor" (
  "userId" TEXT PRIMARY KEY,
  "secretEnc" TEXT NOT NULL,
  "enabled" BOOLEAN NOT NULL DEFAULT FALSE,
  "recoveryHashes" JSONB NOT NULL DEFAULT '[]'::jsonb,
  "lastUsedStep" BIGINT,
  "setupSecretFingerprint" TEXT,
  "lastAttemptAt" TIMESTAMP(3),
  "lastAttemptCodeLength" INTEGER,
  "lastAttemptDigitsOnly" BOOLEAN,
  "lastAttemptSecretFingerprintMatches" BOOLEAN,
  "lastAttemptTotpMatched" BOOLEAN,
  "lastAttemptMatchedStepOffset" INTEGER,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP
);

ALTER TABLE public."AdminTwoFactor" ADD COLUMN IF NOT EXISTS "lastUsedStep" BIGINT;
ALTER TABLE public."AdminTwoFactor" ADD COLUMN IF NOT EXISTS "setupSecretFingerprint" TEXT;
ALTER TABLE public."AdminTwoFactor" ADD COLUMN IF NOT EXISTS "lastAttemptAt" TIMESTAMP(3);
ALTER TABLE public."AdminTwoFactor" ADD COLUMN IF NOT EXISTS "lastAttemptCodeLength" INTEGER;
ALTER TABLE public."AdminTwoFactor" ADD COLUMN IF NOT EXISTS "lastAttemptDigitsOnly" BOOLEAN;
ALTER TABLE public."AdminTwoFactor" ADD COLUMN IF NOT EXISTS "lastAttemptSecretFingerprintMatches" BOOLEAN;
ALTER TABLE public."AdminTwoFactor" ADD COLUMN IF NOT EXISTS "lastAttemptTotpMatched" BOOLEAN;
ALTER TABLE public."AdminTwoFactor" ADD COLUMN IF NOT EXISTS "lastAttemptMatchedStepOffset" INTEGER;

CREATE TABLE IF NOT EXISTS public."AdminTwoFactorChallenge" (
  "tokenHash" TEXT PRIMARY KEY,
  "userId" TEXT NOT NULL,
  "attempts" INTEGER NOT NULL DEFAULT 0,
  "expiresAt" TIMESTAMP(3) NOT NULL,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP
);
