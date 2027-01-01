-- Additive, nullable phone digest fields for staged public-order RLS.
-- Existing plaintext phone values and all customer/order relationships remain
-- untouched. Backfill and uniqueness are intentionally separate future steps.
ALTER TABLE public."Customer"
  ADD COLUMN IF NOT EXISTS "phoneHash" TEXT,
  ADD COLUMN IF NOT EXISTS "phoneHashVersion" TEXT;

-- Non-unique by design: existing duplicate customer records must be audited
-- and reconciled explicitly before any uniqueness constraint is considered.
CREATE INDEX IF NOT EXISTS "Customer_businessId_phoneHashVersion_phoneHash_idx"
  ON public."Customer" ("businessId", "phoneHashVersion", "phoneHash");
