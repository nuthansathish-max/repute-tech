-- Reconcile manual subscription UPI settings and payment proof submissions.
-- Additive/idempotent; preserves submitted proof records and review decisions.
CREATE TABLE IF NOT EXISTS public."SubscriptionUpiSettings" (
  "id" TEXT PRIMARY KEY,
  "upiId" TEXT NOT NULL DEFAULT '',
  "accountName" TEXT NOT NULL DEFAULT '',
  "qrDataUrl" TEXT,
  "instructions" TEXT NOT NULL DEFAULT '',
  "updatedByUserId" TEXT,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP
);

CREATE TABLE IF NOT EXISTS public."SubscriptionPaymentSubmission" (
  "id" TEXT PRIMARY KEY,
  "planRequestId" TEXT NOT NULL REFERENCES public."PlanRequest"("id") ON DELETE CASCADE,
  "businessId" TEXT NOT NULL REFERENCES public."Business"("id") ON DELETE CASCADE,
  "userId" TEXT NOT NULL REFERENCES public."User"("id") ON DELETE CASCADE,
  "utr" TEXT NOT NULL,
  "proofDataUrl" TEXT,
  "status" TEXT NOT NULL DEFAULT 'PENDING' CHECK ("status" IN ('PENDING','APPROVED','REJECTED')),
  "reviewNote" TEXT,
  "reviewedByUserId" TEXT,
  "reviewedAt" TIMESTAMP(3),
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE INDEX IF NOT EXISTS "SubscriptionPaymentSubmission_status_created_idx"
  ON public."SubscriptionPaymentSubmission" ("status", "createdAt" DESC);
CREATE INDEX IF NOT EXISTS "SubscriptionPaymentSubmission_business_idx"
  ON public."SubscriptionPaymentSubmission" ("businessId", "createdAt" DESC);
CREATE UNIQUE INDEX IF NOT EXISTS "SubscriptionPaymentSubmission_one_open_per_plan"
  ON public."SubscriptionPaymentSubmission" ("planRequestId")
  WHERE "status" IN ('PENDING', 'APPROVED');

DO $migration$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conname = 'SubscriptionPaymentSubmission_status_check'
      AND conrelid = 'public."SubscriptionPaymentSubmission"'::regclass
  ) THEN
    ALTER TABLE public."SubscriptionPaymentSubmission"
      ADD CONSTRAINT "SubscriptionPaymentSubmission_status_check"
      CHECK ("status" IN ('PENDING','APPROVED','REJECTED'));
  END IF;
END
$migration$;
