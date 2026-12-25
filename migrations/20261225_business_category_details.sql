-- Reconcile the existing business category/details extension tables.
-- Additive/idempotent; preserves current business metadata. These tables currently
-- have no declared Business foreign key, so this migration does not invent one.
CREATE TABLE IF NOT EXISTS public."BusinessCategory" (
  "business_id" TEXT PRIMARY KEY,
  "category" TEXT NOT NULL,
  "custom_category" TEXT,
  "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP
);

CREATE TABLE IF NOT EXISTS public."BusinessDetails" (
  "business_id" TEXT PRIMARY KEY,
  "owner_count" INTEGER NOT NULL DEFAULT 1,
  "address" TEXT,
  "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updated_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP
);
