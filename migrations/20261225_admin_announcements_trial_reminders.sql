-- Reconcile Admin announcements and trial reminder deduplication records.
-- Additive/idempotent; preserves existing announcement and reminder data.
CREATE TABLE IF NOT EXISTS public."AdminAnnouncement" (
  "id" TEXT PRIMARY KEY,
  "title" TEXT NOT NULL,
  "message" TEXT NOT NULL,
  "audience" TEXT NOT NULL DEFAULT 'ALL',
  "businessIds" JSONB NOT NULL DEFAULT '[]'::jsonb,
  "status" TEXT NOT NULL DEFAULT 'DRAFT',
  "publishAt" TIMESTAMP(3),
  "expiresAt" TIMESTAMP(3),
  "publishedAt" TIMESTAMP(3),
  "createdByUserId" TEXT,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE INDEX IF NOT EXISTS "AdminAnnouncement_status_publishAt_idx"
  ON public."AdminAnnouncement" ("status", "publishAt");

CREATE TABLE IF NOT EXISTS public."TrialReminderDelivery" (
  "businessId" TEXT NOT NULL,
  "reminderKey" TEXT NOT NULL,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY ("businessId", "reminderKey")
);
