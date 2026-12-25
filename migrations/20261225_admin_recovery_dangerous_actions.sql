-- Reconcile Admin recovery readiness, incident, and dangerous-action registers.
-- Additive/idempotent; does not execute or approve any dangerous action.
CREATE TABLE IF NOT EXISTS public."AdminRecoveryRecord" (
  "id" TEXT PRIMARY KEY,
  "type" TEXT NOT NULL,
  "status" TEXT NOT NULL,
  "summary" TEXT NOT NULL,
  "evidenceRef" TEXT,
  "actorUserId" TEXT NOT NULL,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE INDEX IF NOT EXISTS "AdminRecoveryRecord_createdAt_idx"
  ON public."AdminRecoveryRecord" ("createdAt" DESC);

CREATE TABLE IF NOT EXISTS public."AdminIncident" (
  "id" TEXT PRIMARY KEY,
  "title" TEXT NOT NULL,
  "severity" TEXT NOT NULL,
  "details" TEXT NOT NULL,
  "status" TEXT NOT NULL DEFAULT 'OPEN',
  "reportedByUserId" TEXT NOT NULL,
  "resolvedByUserId" TEXT,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "resolvedAt" TIMESTAMP(3)
);
CREATE INDEX IF NOT EXISTS "AdminIncident_status_createdAt_idx"
  ON public."AdminIncident" ("status", "createdAt" DESC);

CREATE TABLE IF NOT EXISTS public."AdminDangerousAction" (
  "id" TEXT PRIMARY KEY,
  "actionType" TEXT NOT NULL,
  "entityId" TEXT NOT NULL,
  "entityLabel" TEXT NOT NULL,
  "reason" TEXT NOT NULL,
  "status" TEXT NOT NULL DEFAULT 'PENDING',
  "requestedByUserId" TEXT NOT NULL,
  "approvedByUserId" TEXT,
  "rejectedByUserId" TEXT,
  "expiresAt" TIMESTAMP(3) NOT NULL,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE INDEX IF NOT EXISTS "AdminDangerousAction_status_createdAt_idx"
  ON public."AdminDangerousAction" ("status", "createdAt" DESC);
