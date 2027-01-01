-- Minimal pre-existing application tables required by the additive SQL migrations.
-- Used only in a disposable GitHub Actions PostgreSQL database.
CREATE TABLE public."User" ("id" TEXT PRIMARY KEY);
CREATE TABLE public."Business" ("id" TEXT PRIMARY KEY);
CREATE TABLE public."Customer" (
  "id" TEXT PRIMARY KEY,
  "businessId" TEXT NOT NULL,
  "name" TEXT,
  "phone" TEXT,
  "email" TEXT,
  "lastInteractionAt" TIMESTAMP(3),
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE TABLE public."PlanRequest" ("id" TEXT PRIMARY KEY);
CREATE TABLE public."Subscription" ("id" TEXT PRIMARY KEY);
CREATE TABLE public."BusinessMember" ("id" TEXT PRIMARY KEY);
CREATE TABLE public."Notification" (
  "id" TEXT PRIMARY KEY,
  "businessId" TEXT,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP
);

INSERT INTO public."Customer" ("id", "businessId", "phone")
VALUES ('legacy-customer', 'business-legacy', '+919999999999');

CREATE TABLE public."Session" (
  "id" TEXT PRIMARY KEY,
  "userId" TEXT NOT NULL,
  "tokenHash" TEXT NOT NULL UNIQUE,
  "expiresAt" TIMESTAMP(3) NOT NULL
);
