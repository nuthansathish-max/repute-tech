-- Reconcile columns already modeled in schema.prisma but still guarded by
-- legacy runtime ALTER TABLE checks. All operations are additive and idempotent.
ALTER TABLE public."Business"
  ADD COLUMN IF NOT EXISTS "adminFeatureFlags" JSONB;

ALTER TABLE public."PlanRequest"
  ADD COLUMN IF NOT EXISTS "isCustom" BOOLEAN NOT NULL DEFAULT FALSE,
  ADD COLUMN IF NOT EXISTS "customDetails" TEXT,
  ADD COLUMN IF NOT EXISTS "paidAt" TIMESTAMP(3);

ALTER TABLE public."Subscription"
  ADD COLUMN IF NOT EXISTS "trialStartedAt" TIMESTAMP(3),
  ADD COLUMN IF NOT EXISTS "trialEndsAt" TIMESTAMP(3);

-- Notification already has a Prisma model and user/business relations. Keep
-- the additional business timeline index used by the application.
CREATE INDEX IF NOT EXISTS "Notification_businessId_createdAt_idx"
  ON public."Notification" ("businessId", "createdAt");
