-- Align BusinessMember.permissions with the runtime authorization query and Prisma model.
-- Additive and idempotent: preserves existing memberships and permissions values.
ALTER TABLE public."BusinessMember"
  ADD COLUMN IF NOT EXISTS "permissions" JSONB NOT NULL DEFAULT '{}'::jsonb;
