-- Reconcile Admin device-push subscriptions and delivery queue.
-- Additive/idempotent; preserves existing subscriptions and queued delivery records.
CREATE TABLE IF NOT EXISTS public."AdminPushSubscription" (
  "id" TEXT PRIMARY KEY,
  "userId" TEXT NOT NULL,
  "endpoint" TEXT NOT NULL UNIQUE,
  "p256dh" TEXT NOT NULL,
  "auth" TEXT NOT NULL,
  "expirationTime" BIGINT,
  "userAgent" TEXT,
  "enabled" BOOLEAN NOT NULL DEFAULT TRUE,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE INDEX IF NOT EXISTS "AdminPushSubscription_user_enabled_idx"
  ON public."AdminPushSubscription" ("userId", "enabled");

CREATE TABLE IF NOT EXISTS public."AdminPushDelivery" (
  "id" TEXT PRIMARY KEY,
  "eventKey" TEXT NOT NULL,
  "userId" TEXT NOT NULL,
  "endpoint" TEXT NOT NULL,
  "p256dh" TEXT NOT NULL,
  "auth" TEXT NOT NULL,
  "payload" JSONB NOT NULL,
  "status" TEXT NOT NULL DEFAULT 'PENDING',
  "attempts" INTEGER NOT NULL DEFAULT 0,
  "nextAttemptAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "lastError" TEXT,
  "acceptedAt" TIMESTAMP(3),
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  UNIQUE ("eventKey", "endpoint")
);
CREATE INDEX IF NOT EXISTS "AdminPushDelivery_retry_idx"
  ON public."AdminPushDelivery" ("status", "nextAttemptAt");
