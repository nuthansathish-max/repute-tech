# Supabase RLS rollout preparation

## Status and safety boundary

This document is an implementation plan for the custom-session application. It is not an instruction to enable RLS across the production schema. The application does not use Supabase Auth for its primary user identity: it authenticates with the `rp_session` cookie and the application's `User` and `Session` tables.

The rollout must remain staged. Production RLS, grants, roles, policies, migrations, and deployments are out of scope until the isolated PostgreSQL proof of concept and test-environment validation pass.

## Verified architecture constraints

- The main server uses the shared Prisma singleton from `db.js`.
- `business-permissions.js`, `feature-entitlements.js`, `authoritative-public-order.js`, and `customer-order-and-owner-management.js` each create independent Prisma clients in addition to the shared client. These must not be left outside a request identity strategy.
- Runtime DDL is present in `business-permissions.js` (`BusinessMember.permissions`), `admin-access.js` (AdminAccess/AdminPermission/AdminInvitation), `admin-two-factor.js` (AdminTwoFactor/AdminTwoFactorChallenge and additive columns), `admin-push.js` (AdminPushSubscription/AdminPushDelivery), `trial-reminder-scheduler.js` (TrialReminderDelivery), and `announcement-service.js` (AdminAnnouncement). These must be inventoried against `schema.prisma` and moved to reviewed migrations before the runtime role loses DDL privileges.
- Session authentication reads `Session.tokenHash` and the associated `User` before a user identity is available to ordinary tenant policies.
- Public QR scans and public order placement intentionally bypass the business permission middleware and need their own narrow data-access model.
- Review sync, trial reminder, and announcement schedulers run with system-level data access inside the application process.
- There are duplicate registrations for `POST /api/public/orders`; the actual first-match runtime behavior must be covered by an HTTP integration test before public-order policy design is finalized.

## Required target architecture

### 1. Separate database principals

Use distinct principals for:
- Schema migrations and controlled administration.
- Normal application requests, with no superuser, create-role, create-database, ownership, or RLS-bypass capability.
- Background workers, limited to the tables and operations required by each worker.
- Public QR/order workflows, with narrowly constrained operations and no general tenant-table access.

Never expose a privileged database credential or Supabase service-role credential to browser code.

### 2. Request identity and pooled connections

The request identity must be established inside a database transaction and remain transaction-local. Do not use session-level settings on pooled connections.

A raw `app.user_id` GUC is untrusted input and must never be sufficient authorization. Any database policy that consumes request identity must first validate a cryptographically authenticated, short-lived assertion whose integrity cannot be forged by an ordinary database caller. The verification key must not be readable by the runtime role.

The design must explicitly document the trust boundary: a compromised application server that holds the assertion-signing key may be able to mint assertions. RLS is defense in depth against query mistakes and database-role misuse; it does not protect against full compromise of the trusted application server.

### 3. Bootstrap access

Before the application knows the user ID, it needs a narrowly limited way to:
- Resolve a single unexpired session from the presented session-token hash.
- Resolve a single unexpired, unused Admin invitation or password-reset token.
- Reject expired, revoked, used, or mismatched tokens without permitting table enumeration.

Do not grant broad reads on `Session`, `AdminInvitation`, or `AdminPasswordReset` to the application runtime principal merely to make bootstrap work.

### 4. Tenant authorization

- Tenant access derives from `BusinessMember` membership, not a client-supplied business ID.
- Ordinary platform Admin role labels do not bypass tenant membership.
- A Super Admin exception requires an active, verified `AdminAccess` record with role `SUPER_ADMIN`.
- Child-table policies derive ownership through their parent records.
- UPDATE policies require both row visibility and a matching new-row check.
- Add tenant-consistency constraints for relationships where independent foreign keys currently permit mismatched business IDs.

### 5. Public and system workflows

- Published menu reads expose only fields required to render the public menu.
- QR scan writes can increment only the intended active QR counter or append a minimal scan record.
- Public order creation derives the business from a validated active QR/menu, checks plan entitlement, and never trusts a submitted tenant ID.
- Webhook processing validates provider signatures before writing.
- Each scheduler/worker receives only the tables and operations it needs.
- Admin invitations, resets, audit logs, encrypted Google tokens, and admin push subscriptions remain private by default.

## Mandatory isolated proof-of-concept tests

Run against disposable PostgreSQL in CI, not either Supabase project:

1. Valid signed identity sees only its authorized tenant.
2. Expired, malformed, tampered, and wrong-key assertions are rejected.
3. Setting a forged plain `app.user_id` without a valid assertion grants no access.
4. A reused pooled connection cannot retain the prior request identity.
5. Expired and revoked session bootstrap fails.
6. Invitation and reset-token bootstrap cannot enumerate unrelated rows and enforces single-use/expiry.
7. Super Admin bypass requires an active `SUPER_ADMIN` grant; ordinary Admin and inactive grants fail.
8. Worker principals cannot read or mutate tables outside their allowlist.
9. Public QR scan cannot read business/customer data or mutate arbitrary QR fields.
10. Public order placement cannot forge business IDs, select unpublished items, or bypass plan entitlement.
11. Real HTTP route registration proves which duplicate public-order handler is active.
12. Prisma interactive transactions behave correctly with the same pool mode/configuration used by the application.

## Rollout gates

### Gate A — application preparation
- Consolidate active Prisma clients or provide one consistent request-aware database access layer.
- Move every runtime DDL operation to reviewed, versioned migrations.
- Identify all loaded modules and background workers.
- Add HTTP integration coverage for duplicate public-order route registration.
- No production changes.

### Gate B — cryptographic identity proof
- Select a database-verifiable assertion format and algorithm supported by the actual PostgreSQL installation.
- Document signing-key custody, rotation, expiry, audience, and replay handling.
- Prove invalid assertions fail closed and pooled transactions do not leak identity.
- Do not install extensions or create functions in a live Supabase project as part of this gate.

### Gate C — isolated policy proof
- Create disposable roles, schemas, tables, and representative policies in CI.
- Test grants and RLS using the actual non-owner runtime principal.
- Verify no table owner, superuser, or BYPASSRLS privilege is present on the runtime role.
- Verify worker and public-workflow access independently.

### Gate D — testing Supabase review
- Recheck project settings, grants, ownership, defaults, policies, and advisors.
- Produce additive, reversible migration files and a rollback plan.
- Apply only after all CI and review gates pass; keep production untouched.

### Gate E — production rollout
- Separate explicit change window and backup/recovery verification.
- Apply role and policy changes in a staged sequence with a tested rollback.
- Confirm all critical login, admin, tenant, public order, QR, worker, and recovery flows before declaring completion.

## Current non-goals

- Do not enable RLS on all tables in one blanket operation.
- Do not add broad `USING (true)` policies.
- Do not rely on `auth.uid()` for the custom `rp_session` identity.
- Do not grant direct `anon` or `authenticated` access to application tables.
- Do not merge the account-recovery PR or deploy production as part of this preparation.


## Progress: Prisma client consolidation

- The four active modules that created independent Prisma clients now import the process-wide singleton from `db.js`: `business-permissions.js`, `feature-entitlements.js`, `authoritative-public-order.js`, and `customer-order-and-owner-management.js`.
- The Admin Prisma singleton regression test now includes all four modules and verifies that each imports the shared client and does not instantiate its own client.
- Static source verification on the preparation branch confirms all four imports and absence of module-local `new PrismaClient()` calls.
- Automated test execution has not yet been run for this change. The branch has no pull request, and the repository's existing checks are pull-request based; no PR was opened and no deployment was triggered.
- This consolidation reduces independent connection pools but does not yet establish request-scoped database identity or make RLS safe to enable. Runtime DDL and identity bootstrap remain blockers.


## Runtime DDL versus Prisma schema: verified gaps

A targeted source/schema comparison confirms that runtime DDL is not yet represented consistently in `schema.prisma`:

- `BusinessMember.permissions` is added at runtime by `business-permissions.js`, but the Prisma `BusinessMember` model currently has no `permissions` field.
- `AdminAccess`, `AdminPermission`, and `AdminInvitation` are created by `admin-access.js`, but none of these models currently appears in `schema.prisma`.
- `AdminTwoFactor` and `AdminTwoFactorChallenge` are created/extended by `admin-two-factor.js`, but neither model currently appears in `schema.prisma`.
- `AdminPushSubscription` and `AdminPushDelivery` are created by `admin-push.js`, but neither model currently appears in `schema.prisma`.
- `TrialReminderDelivery` is created by `trial-reminder-scheduler.js`, but no corresponding Prisma model appears in `schema.prisma`.
- `AdminAnnouncement` is created by `announcement-service.js`, but no corresponding Prisma model appears in `schema.prisma`.
- `Notification` is present in `schema.prisma` with its user/business relations and user-read-created index, while `notification-preload.js` also creates the table and only two indexes at runtime. The migration must preserve the schema's FK and delete behavior rather than copy the abbreviated runtime DDL blindly.

These are verified schema-definition gaps, not proof that the live testing database lacks these tables or columns. Before creating migrations, compare the exact runtime DDL, Prisma model fields/relations/indexes, and a read-only catalog snapshot from the isolated testing database. Do not generate a migration from the runtime SQL alone. The current work has not changed any database schema.

- The Admin access security workflow now includes `feature/rls-rollout-preparation` as a push branch and syntax-checks the four consolidated modules plus the expanded singleton test. The workflow is intended to validate this isolated branch; no production action is involved.


## Expanded runtime DDL inventory (source review)

The targeted review found additional runtime schema creation/alteration beyond the first group. The following operations must be reconciled with the Prisma schema and isolated database catalog before they are removed from application startup:

| Runtime source | Runtime-managed objects | Prisma schema status |
|---|---|---|
| `admin-dangerous-actions.js` | `AdminRecoveryRecord`, `AdminIncident`, `AdminDangerousAction` and indexes | All three models absent |
| `admin-management.js` | `AdminWebhookEndpoint`, `AdminWebhookDelivery`, `AdminAlertAction`, `AdminPlatformSetting`; checks `Business.adminFeatureFlags` and `PlanRequest.isCustom/customDetails/paidAt` | Four models absent; the checked-in `Business` and `PlanRequest` models already include these columns |
| `subscription-trial-columns.js` | `Subscription.trialStartedAt`, `Subscription.trialEndsAt` | Both fields already exist in the checked-in `Subscription` model; the startup script appears redundant for schema shape |
| `notification-preload.js` | `Notification` table and indexes | Model exists; runtime DDL is abbreviated and omits schema relations/FKs, so do not use it as the canonical migration |
| `business-permissions.js` | `BusinessMember.permissions` | Field absent from model |
| `admin-access.js` | `AdminAccess`, `AdminPermission`, `AdminInvitation` and indexes | All three models absent |
| `admin-two-factor.js` | `AdminTwoFactor`, `AdminTwoFactorChallenge`, diagnostic columns and indexes/constraints | Both models absent |
| `admin-push.js` | `AdminPushSubscription`, `AdminPushDelivery` and indexes | Both models absent |
| `trial-reminder-scheduler.js` | `TrialReminderDelivery` | Model absent |
| `announcement-service.js` | `AdminAnnouncement` and index | Model absent |

The repository currently has one checked-in SQL migration, `migrations/20261223_admin_password_recovery_tokens.sql`. It creates `AdminPasswordReset`, which *is* represented in `schema.prisma`; it enables RLS and revokes direct `anon`/`authenticated` access, but has no policy. This is compatible with the current server-mediated token flow only if the application database principal is intentionally allowed to access it; it is not a ready-to-use end-user RLS policy.

The current `schema.prisma` contains 26 models. In addition to the missing runtime-created models listed above, the current source inventory is not yet proven exhaustive: generated SQL strings, helper functions, and less frequently used route modules still require a complete scan. No migration was generated from this inventory because the exact live testing catalog and existing data must be reconciled first.


## Read-only comparison with the isolated Supabase testing catalog

A read-only catalog check was run against Supabase testing project `reputetech-admin-testing` (`kteoyixrmhdbjepixeyp`). It performed only `SELECT`/catalog reads; no SQL writes or migrations were executed.

For the runtime-managed object set reviewed so far, the catalog reports:

- Present: `AdminAccess`, `AdminPermission`, `AdminInvitation`, `AdminAlertAction`, `AdminAnnouncement`, `AdminWebhookEndpoint`, `AdminWebhookDelivery`, `TrialReminderDelivery`, `Notification`, and the core `Business`, `BusinessMember`, `PlanRequest`, and `Subscription` tables.
- Absent: `AdminTwoFactor`, `AdminTwoFactorChallenge`, `AdminPushSubscription`, `AdminPushDelivery`, `AdminRecoveryRecord`, `AdminIncident`, `AdminDangerousAction`, and `AdminPlatformSetting`.
- `AdminPasswordReset` is present and is represented in the Prisma schema and the checked-in password recovery SQL migration.
- The testing database has `BusinessMember.permissions` as non-null JSONB with default `{}`, but the Prisma model still lacks that field. This is a real schema/client-model drift to fix in code and migration history, not a reason to recreate the column.
- The checked-in `Business` model already contains `adminFeatureFlags`; `PlanRequest` already contains `isCustom`, `customDetails`, and `paidAt`; and `Subscription` already contains `trialStartedAt` and `trialEndsAt`. The runtime checks for those fields are therefore redundant for the current schema definition, though removing them must wait until schema/catalog parity is verified for every deployed environment.

This confirms that the testing catalog is not identical to the full set of tables that active code may lazily create. It also means a blanket schema push or a migration copied from the runtime DDL could create only some objects while leaving other environments inconsistent. Next migration work must be additive, explicitly account for existing versus absent objects, preserve current data, and be exercised on a disposable PostgreSQL database before any Supabase migration is considered.


## Safe schema alignment completed on the preparation branch

- Added `permissions Json @default("{}")` to the Prisma `BusinessMember` model. This matches the read-only testing catalog result (JSONB, NOT NULL, default empty object) and the active middleware's raw SQL read.
- Added additive, idempotent SQL migration `migrations/20261225_business_member_permissions.sql` using `ADD COLUMN IF NOT EXISTS`; it does not delete or overwrite existing permission values.
- Kept the runtime DDL fallback in `business-permissions.js` for now. It must not be removed until the migration is proven applied to every target environment and the app has a verified migration process.
- No database migration was applied to Supabase, Render, or production. CI has not yet reported a push run for this branch, so schema validation and test execution remain pending.


## Admin access schema modeling progress

- Added Prisma models for `AdminAccess`, `AdminPermission`, and `AdminInvitation`, including the User/AdminAccess and AdminAccess/AdminPermission relations, unique constraints, and ordinary indexes.
- Added `migrations/20261225_admin_access_tables.sql` with additive `CREATE TABLE IF NOT EXISTS` statements and the case-insensitive/partial invitation indexes used by the current runtime setup.
- The SQL preserves the existing CHECK constraints for allowed Admin roles and invitation statuses. Prisma schema itself does not express those CHECK constraints, so the SQL migration remains the source for them.
- The isolated testing catalog already contains these three tables and their expected unique/functional indexes. The migration is therefore expected to be a no-op for those existing objects; it is intended to establish the same schema in a clean environment.
- Neither migration has been applied to Supabase. Prisma schema validation and disposable-PostgreSQL execution are still required before treating this as verified.


## Active entry-point Prisma clients: expanded coverage

A second entry-point trace found additional active modules outside the first four:

- `billing-pos.js` is imported by `server.js` and now uses the shared `db.js` Prisma singleton.
- `qr-history.js` is imported by `server.js` and now uses the shared singleton.
- `owner-orders-route-fix.js` is imported by `server.js` and now uses the shared singleton.
- `orderRoutes.js` is imported by `bootstrap.js` and now uses the shared singleton.

The singleton regression test and Admin access workflow syntax/path coverage were extended for these active modules. The review also found independent Prisma clients in `public-order.js`, `public-all-order-route.js`, `order-preload.js`, and other legacy/alternate modules. They were not changed because the production entry-point trace reviewed so far does not import them; their reachability must be rechecked before treating them as active. `public-order.js` contains legacy runtime DDL for an `OrderReview` table, which is not in the current Prisma model inventory; do not migrate that table merely because an unreferenced module contains its setup code.

The current shared-client refactor therefore covers the active imports identified in `server.js` and `bootstrap.js`, not every JavaScript file in the repository. A complete import-graph scan remains a rollout gate.


## Wider runtime schema and connection-pool alignment

Further review of the complete direct import lists from `production.js`, `bootstrap.js`, `server.js`, and `server (1).js` identified more active modules that instantiated their own Prisma clients. These were also switched to the shared `db.js` singleton, including Billing POS, order routes, QR history, owner-order routes, trial/subscription setup, analytics, WhatsApp automation, menu-image storage, business-account flow, public QR/review routes, and the customer journey router. The singleton test now enumerates the active modules, and the Admin access workflow syntax-check list was extended to include the changed files.

A static scan of the direct entry-point import graph now finds `new PrismaClient()` only in `db.js`, where the shared singleton is intentionally created. This is source-level evidence only; the regression test has not yet run in CI. Legacy/alternate files not imported by the current entry points were deliberately left unchanged pending a complete reachability review.

The schema/migration preparation now also models and has additive SQL migrations for:

- Admin access grants, delegated permissions, and invitations.
- Admin authenticator records and short-lived 2FA challenges.
- Admin push subscriptions and delivery queue.
- Admin announcements and trial reminder deduplication records.
- Admin recovery records, incidents, and dangerous-action requests.
- Admin webhook endpoints/deliveries, alert actions, and platform settings.
- Business category/details extension tables.
- Manual subscription UPI settings and payment submissions, including the existing foreign keys, status check, indexes, and partial unique open-submission index.
- Business/PlanRequest/Subscription columns already represented in Prisma, plus the Notification business timeline index.

The Prisma schema now contains 46 models (26 original models plus the additional runtime-managed tables) and includes the previously missing `BusinessMember.permissions` JSON field. The SQL migrations are idempotent/additive and were not applied to any database. The existing runtime DDL remains in place until migrations can be executed and verified in an isolated environment; only then should startup DDL be removed.

A further validation requirement remains: Prisma schema validation and all migrations must be run in order against a clean disposable PostgreSQL database and compared with the existing Supabase testing catalog. In particular, preserve functional/partial indexes and CHECK constraints that Prisma schema syntax cannot fully express, and do not add tenant foreign keys to legacy tables until orphan/cross-tenant data checks and delete semantics are proven.


## Automated validation evidence

GitHub Actions workflow `verify-admin-access` completed successfully on commit `d2ad325749acfc30f9f9f0ad050c7f2d7adf409b` (run `51738681101`):

- JavaScript syntax checks passed for the expanded active-entry-point file list.
- `prisma validate` passed with the expanded 46-model schema.
- `prisma db push` synchronized the schema to a temporary GitHub Actions PostgreSQL 16 database.
- All 11 checked-in SQL migration files executed successfully against that disposable database, including the idempotent reapplication to the Prisma-created schema.
- Both two-business tenant-isolation database tests passed.
- Admin access/invitation/security tests passed; the singleton test reported 17 active source modules using the shared Prisma client, with 18 tests passing in its combined Admin access command.
- The workflow job concluded `success`.

A stronger follow-up has since been added: the workflow now creates a second clean `migration_test` database, installs only the minimal pre-existing core tables, and applies all migrations there before reapplying them to the Prisma-created database. The new clean-database fixture/workflow commit is `2dd269a4d9c3ea4b0f0edbfeba165bda4a9877e9`; its CI run was queued at the time of this note, so clean-database migration creation is still pending verification.

All these operations occurred only inside disposable GitHub Actions PostgreSQL containers. No Supabase project was written to, and no Render deployment or merge occurred.


## Migration deployment process remains a separate blocker

The repository's current package scripts expose `prisma migrate dev`, but the new additive SQL files are in the repository-level `migrations/` directory, not Prisma's `prisma/migrations/` deployment history. There is no verified production-safe runner/release step for applying these raw SQL files. The GitHub Actions workflow applies them with `psql` only to disposable databases. Do not remove runtime DDL or switch the Render service to a restricted DB role until a controlled migration execution path, backup/rollback plan, and target-environment schema comparison are in place.


### Clean-database migration test passed

The follow-up GitHub Actions run for commit `2dd269a4d9c3ea4b0f0edbfeba165bda4a9877e9` (run `51738893137`) completed successfully. It created a separate clean `migration_test` PostgreSQL database, installed only the six minimal pre-existing core tables needed by foreign-key/column migrations, and applied all 11 SQL migrations from an empty extension-table state. It then reapplied all 11 migrations to the Prisma-created `tenant_test` database to check idempotency. Both tenant-isolation database tests and the Admin access/singleton test suite passed. This verifies SQL creation and reapplication in disposable PostgreSQL; it does not verify migration execution against Supabase or production.


## Signed identity proof-of-concept added (test-only)

A disposable-PostgreSQL proof has been added in `tests/fixtures/rls_identity_context.sql` and `tests/rls-identity-context.integration.test.js`. It is not a production migration and is not applied to Supabase. The proof uses:

- A dedicated `NOLOGIN`, `NOBYPASSRLS` helper-owner role with access only to the private signing-key table and the restricted session bootstrap path.
- A `SECURITY DEFINER` assertion verifier with a fixed search path; it validates HMAC-SHA256 signature, issuer, audience, subject/session claims, expiry, and a maximum 60-second lifetime.
- A separate session bootstrap function that returns only the matching live session identity for a supplied token hash; its owner is also NOLOGIN and is constrained by a dedicated Session RLS policy.
- An invoker-context identity function that reads Session under the runtime role's own RLS policy, rather than bypassing RLS.
- A sample RLS-protected resource table to test own-row visibility, cross-user isolation, insert checks, invalid/tampered/expired assertions, raw `app.user_id` spoofing, transaction-local context clearing, session revocation, and denial of direct signing-key reads.

The workflow now runs this proof against a separate disposable PostgreSQL database. Its result is pending; do not treat the helper design as production-approved until the test passes and the remaining request-wide transaction/pool integration is proven.


### Signed identity and RLS proof passed in disposable PostgreSQL

GitHub Actions completed successfully on commit `f777393fdf5ba1a4e942298ae14740037e2e14a6` (run `51739534437`). The test-only signed identity proof passed against PostgreSQL 16 and exercised:

- HMAC-SHA256 verification with issuer/audience, subject/session claims, short expiry, and maximum lifetime checks.
- Session bootstrap by token hash through a narrow SECURITY DEFINER function owned by a NOLOGIN, NOBYPASSRLS role.
- Session-table RLS that exposes only the session matching the signed assertion to the runtime role.
- An invoker-context identity function and a sample RLS table enforcing own-row reads and inserts.
- Cross-user read/insert denial, raw `app.user_id` spoof denial, invalid/tampered/expired assertion rejection, session/user mismatch, transaction-local context clearing, session revocation, and inability of the runtime role to read signing keys.

The workflow log includes expected PostgreSQL denial messages for the deliberately rejected cross-tenant insert and direct signing-key read; the Node assertions passed and the workflow job concluded `success`.

The same run also passed schema validation, clean and repeatable SQL migrations, the two-business tenant-isolation tests, and Admin access/singleton tests. This is a proof of the database helper pattern only. The application does not yet issue these assertions or guarantee that all Prisma operations run inside the correct transaction-local context. Do not enable RLS or switch the live runtime role on this basis alone.

Read-only inspection of the Supabase testing project confirms `pgcrypto` 1.3 is installed in schema `extensions`; `pgjwt` is not installed. No extension or database changes were made to Supabase.


## Prisma transaction-context wrapper preparation

Added `db-request-context.js` and wired its Prisma proxy into the shared `db.js` export. With no AsyncLocalStorage request identity present, the proxy passes operations directly through and preserves PrismaPromise laziness; when identity is present, it installs a freshly signed assertion transaction-locally for each model or raw query. Explicit interactive transactions receive a scoped transaction proxy so the identity is refreshed before each operation. Batch `$transaction([...])` calls are intentionally rejected under a request context, so the two active application call sites were converted to interactive transactions: the public QR scan counter update and business notification fan-out. Their behavior is intended to remain the same.

Added `request-identity-middleware.js` as an opt-in middleware factory. It recognizes both `rp_session` and `rp_admin_session`, combines them only when they resolve to the same user, and fails closed on conflicting identities. It is not yet registered in Express; `RLS_REQUEST_CONTEXT_ENABLED` remains false by default. The integration test connects as an actual restricted `repute_app_runtime` LOGIN role and separately uses an Admin test connection only for fixture setup/cleanup. It tests raw queries, Prisma model delegates, explicit interactive transactions, concurrent AsyncLocalStorage contexts, and same-user dual-session handling. CI for the current proxy/middleware integration is pending; the live app is not yet setting request context.


### Shared Prisma proxy and request middleware proof passed

The complete Admin access workflow passed on commit `ce5b5a49915e1563accb7e5a16806694b67f6acf` (run `51741149790`):

- JavaScript syntax checks passed, including `db.js`, `db-request-context.js`, and `request-identity-middleware.js`.
- Prisma schema validation passed; the expanded schema synchronized successfully to the disposable tenant database.
- All 11 SQL migrations applied to a clean migration database and reapplied to the Prisma-created database successfully.
- The signed identity proof passed using the actual `db.js` request-scoped Prisma proxy and a restricted LOGIN role. It covered raw queries, Prisma model delegates, explicit interactive transactions, concurrent contexts, multiple same-user session cookies, and conflicting-user cookie fail-closed behavior.
- Two-business tenant isolation passed.
- Admin access, invitation, security, and singleton-client tests passed. The combined Admin access command reported 20 passing tests; the singleton source checks covered 17 active modules.
- The workflow job concluded `success`.

Current application state: `db.js` now exports the request-scoped Prisma proxy, but `request-identity-middleware.js` is not yet registered in Express and `RLS_REQUEST_CONTEXT_ENABLED` remains false by default. Therefore no live request is setting an RLS assertion. This keeps the deployed application behavior unchanged while the next public-route, background-worker, Admin bootstrap, and transaction coverage work is completed.

No Supabase database was modified, no Render service was deployed, and no PR was merged. The successful tests ran only in disposable GitHub Actions PostgreSQL 16 containers.


## Actor and table policy matrix for the remaining rollout

The user-session proof is not sufficient to enable RLS globally. Each table must be assigned one or more explicit actor contexts before policies are authored:

| Table group | Intended actors | Minimum policy boundary |
|---|---|---|
| `User`, `Session` | User session; restricted bootstrap helper | User can resolve only their signed session rows. Token-hash bootstrap returns only the matching live session identity. No direct anon/authenticated access. |
| `Business`, `BusinessMember`, `BusinessDetails`, `BusinessCategory` | Authenticated business member; verified Super Admin | Business membership is derived from the signed user ID. Admin bypass requires an active Super Admin grant, not an ordinary Admin role. |
| `Review`, `ReviewSyncLog`, `GoogleConnection`, `Location` | Business owner/member; verified Admin; Google sync worker | Enforce business membership and same-business location/review relationships. Encrypted Google tokens remain backend-only. |
| `Menu`, `MenuItem` | Business member; narrowly scoped public-menu reader | Business members manage only their tenant's menus. Public readers see only published menus/items reached through a valid public slug/QR context. |
| `SmartQr`, `QrScan` | Business member; public QR scan context | Owners manage their QR records. Public scan context can increment only the matching active QR and create only its scan record. |
| `Customer`, `Consent`, `CustomerInteraction`, `Order`, `OrderItem` | Business member; public-order context | Member access is tenant-scoped. Public order inserts derive business/menu/customer from a verified active QR and published menu; never trust caller-supplied business IDs. Child rows must match the parent tenant. |
| `Campaign`, `CampaignMessage`, `WhatsAppConnection` | Business owner/member; campaign/WhatsApp worker | Tenant-scoped owner management. Delivery workers receive only the specific queue/action scope they need; provider secrets stay server-side. |
| `Subscription`, `PlanRequest`, `SubscriptionPaymentSubmission` | Business owner; billing Admin/Super Admin | Business owner reads/submits only for their business. Approval/rejection and plan/catalog writes require mapped Admin permissions. |
| `PlanCatalog`, `SubscriptionUpiSettings` | Public server read; Admin write | Public checkout gets only active plan/UPI display data through narrow server paths. Direct anonymous table grants remain absent. Admin writes require explicit subscription/billing permission. |
| `Notification` | Recipient user; authorized business member for business notices; notification workers | Recipient can read/update only their own notifications. Business context must also match accessible tenant. Workers get narrow notification insert/delivery scopes. |
| `AdminAccess`, `AdminPermission`, `AdminInvitation`, `AdminPasswordReset` | Admin owner/Super Admin; token bootstrap helper | Role and permission checks remain server-enforced. Invitation and reset token acceptance use single-purpose token-hash bootstrap functions; no general token-table reads. |
| `AdminTwoFactor`, `AdminTwoFactorChallenge` | The owning Admin account; Super Admin security operations | Secret/recovery material is self-only and backend-only. Challenge tokens are single-use, expiring and attempt-limited. |
| `AdminPushSubscription`, `AdminPushDelivery`, `AdminWebhookEndpoint`, `AdminWebhookDelivery` | Subscription owner/Admin; push or webhook worker | Owners manage only their own push endpoints; Super Admin manages webhook endpoints. Workers can claim and update only delivery rows and required endpoint data. |
| `AdminAnnouncement`, `AdminAlertAction`, `AdminPlatformSetting`, `AuditLog`, `AdminRecoveryRecord`, `AdminIncident`, `AdminDangerousAction` | Super Admin/Admin with mapped permission; announcement/alert workers | Read/write by explicit Admin permission and ownership. Background publishing/delivery uses a distinct system assertion and table allowlist. Dangerous actions still require fresh password/2FA at the API layer. |
| `TrialReminderDelivery` | Trial reminder worker only | No ordinary user writes. Worker may claim one reminder key per business and create the corresponding owner notifications. |

### Schema-to-matrix coverage audit — 2026-12-28

A static comparison of the root `schema.prisma` against the table-group matrix above found **46 Prisma models and 46/46 explicitly named in the matrix**. This verifies inventory coverage only; it does not prove that every proposed actor or policy predicate matches the live database constraints.

Before authoring policies, the following models need special handling because tenant ownership is indirect, global, or security-sensitive:

- **Child rows without a direct `businessId`:** `OrderItem`, `CustomerInteraction`, `Consent`, and `CampaignMessage` must derive tenant access through their parent `Order`, `Customer`, or `Campaign` and verify the full relationship chain. Never infer tenant membership from a caller-supplied parent ID alone.
- **Global catalog/configuration rows:** `PlanCatalog` and `SubscriptionUpiSettings` are not ordinary tenant-owned rows. Keep them behind narrow server-side read paths and explicit billing/Admin write permissions; do not create blanket anonymous table policies.
- **Security and audit records:** `AuditLog`, `AdminPlatformSetting`, `AdminRecoveryRecord`, `AdminIncident`, `AdminDangerousAction`, `AdminTwoFactor`, and `AdminTwoFactorChallenge` require explicit actor/ownership predicates and backend-only handling for secrets, tokens, and evidence references.
- **Queue/delivery records:** `AdminPushDelivery`, `AdminWebhookDelivery`, `CampaignMessage`, and `TrialReminderDelivery` need per-worker claim/update scopes. A worker must not gain general access to the corresponding owner configuration or unrelated queue rows.
- **Records without a Prisma relation expressing the authorization path:** models such as `AuditLog`, `AdminTwoFactor`, `AdminTwoFactorChallenge`, `AdminPushSubscription`, `AdminPushDelivery`, `AdminAnnouncement`, `AdminRecoveryRecord`, `AdminIncident`, `AdminDangerousAction`, `AdminWebhookEndpoint`, `AdminWebhookDelivery`, `AdminAlertAction`, `AdminPlatformSetting`, `SubscriptionUpiSettings`, and `TrialReminderDelivery` need their ownership/actor rules specified from actual server call sites and database constraints, not assumed from a Prisma relation.

The schema inventory is therefore complete at the model-name level, while the authorization design remains incomplete at the relationship, action, and runtime-call-site levels. This audit made no schema or application-code changes and does not authorize production RLS activation.

### Relation-path findings from the Prisma model definitions

The following are concrete schema-level gaps to resolve before writing enforceable policies:

- `BusinessCategory.businessId` and `BusinessDetails.businessId` are scalar ownership keys without declared Prisma relations to `Business`. Verify the physical foreign keys and existing data before relying on joins; add a migration only after a separately reviewed compatibility plan.
- `ReviewSyncLog.businessId` and optional `locationId` have no declared Prisma relation. A policy must verify that a non-null location belongs to the same business and that a null location is permitted for the relevant sync operation.
- `CustomerInteraction` and `Consent` reference only `Customer`; tenant checks must traverse `Customer.businessId`. `CampaignMessage` references a `Campaign` and optional `Customer`; enforce that both belong to the same business whenever `customerId` is non-null.
- `Order` has independent `businessId`, optional `menuId`, and optional `customerId`. The database policy must verify that any supplied menu and customer belong to that same business. `OrderItem` references an order and optional menu item; enforce that the menu item belongs to the order's selected menu or signed multi-menu allowlist, not merely that the item exists.
- `PlanRequest` and `SubscriptionPaymentSubmission` each carry both business and user identifiers. The latter also carries `planRequestId`; verify the payment submission's business/user pair matches the referenced request and that the user is an authorized member/owner for that business.
- `AdminPermission` is owned through `AdminAccess`; `AdminInvitation` has inviter and accepted-user IDs but no declared Prisma relations. Token bootstrap and audit rules must validate those identities without granting general table reads.
- Several Admin operational tables use scalar actor IDs rather than relations (`AuditLog`, `AdminAnnouncement`, `AdminRecoveryRecord`, `AdminIncident`, `AdminDangerousAction`, `AdminAlertAction`, `AdminPlatformSetting`). Authorize against the verified Admin identity and explicit permission/action matrix; do not infer trust from a caller-supplied actor ID.
- `AdminWebhookDelivery.endpointId` and `auditId` have no declared Prisma relations. Validate endpoint ownership/availability and audit-event provenance in the worker path before allowing claim or delivery updates.
- `AdminPushDelivery` duplicates endpoint cryptographic material and is not related to `AdminPushSubscription` in the Prisma model. Treat delivery payload and endpoint credentials as highly sensitive; define retention, revocation, and worker claim boundaries independently.
- `AdminTwoFactor` and `AdminTwoFactorChallenge` have no relation to `User` in Prisma. Policies must bind `userId` to the authenticated Admin identity and enforce challenge expiry/attempt limits in trusted server-side functions.
- `TrialReminderDelivery` uses a composite primary key (`businessId`, `reminderKey`) but declares no Prisma relation to `Business`. Verify the business exists and is eligible in the trusted worker path before inserting the idempotency record.

These findings are schema-derived design requirements, not claims that the corresponding physical database constraints or current route validations already exist. Before policy rollout, reconcile them against the live PostgreSQL catalog and actual Prisma query call sites in an isolated database. No production changes are authorized by this audit.

### Public and worker contexts still to prove

- **Published-menu read:** context derived from the requested published menu/QR slug; no arbitrary tenant-wide menu read.
- **QR scan:** context derived from an active QR row; allow only scan insert and scan-count increment for that QR.
- **Public order:** context derived by the authoritative QR/menu handler; allow only validated Customer/Order/OrderItem/CustomerInteraction writes. Resolve the duplicate `POST /api/public/orders` registration before finalizing the policy.
- **Trial reminder worker:** allowlist `Subscription`, `Business`, `BusinessMember`, `Notification`, and `TrialReminderDelivery` actions needed for dispatch.
- **Announcement worker:** allowlist `AdminAnnouncement`, `Business`, `BusinessMember`, and `Notification` actions needed for publishing.
- **Push worker:** allowlist `AdminPushSubscription` and `AdminPushDelivery` claim/delivery updates.
- **Webhook worker:** allowlist `AdminWebhookEndpoint` and `AdminWebhookDelivery` claim/delivery updates.

No broad `USING (true)` policy, public table grant, or shared unrestricted worker identity is acceptable. These actor contexts must each have isolated PostgreSQL tests before any table in that group has RLS enabled.


## Worker actor proof-of-concept added (test-only)

The disposable identity fixture now also supports a separately keyed `worker` actor assertion with a bounded list of table/action scopes. A dedicated policy helper exposes only the verified worker name and whether a named scope is present. The test-only worker resource table checks that a trial-reminder worker cannot read or write announcement-worker rows, that a worker assertion cannot become a user session, and that the worker key is separate from the user identity key. The current CI run for this extension is pending. This is not yet an application worker integration or a production migration; the real workers still need per-worker action inventories and separate authorization tests.


### Worker scope proof passed in disposable PostgreSQL

The worker extension passed on commit `3a9dbc99579ca2e21ef0e5cceb043126542500db` (run `51741591887`). The same restricted LOGIN role could access only rows matching the signed worker name and the `TrialReminderDelivery` scope. An announcement worker could not read the trial queue; worker assertions could not read user-session or user-tenant rows; a trial worker could not insert rows for another worker. The user, worker and database-signing keys were separate in the fixture. The expected denied insert and signing-key read appeared in PostgreSQL logs while all assertions passed. The complete workflow concluded `success`.

A separate public QR scan proof has now been added and is awaiting CI. It tests one-QR/one-business capability, active QR enforcement, scan-only scope, and rejects foreign QR/business spoofing. This remains test-only.


### Public QR scan scope proof passed in disposable PostgreSQL

The combined user, worker, and public-QR identity proof passed on commit `479470f6be4b7b775db9075c507b73b4293ab8e8` (run `51741780461`). The test verified that a short-lived public assertion can see and increment only its own active QR, create a scan record only for that QR and its signed business, and cannot spoof another business ID or QR. A disabled QR is hidden and cannot be scanned. A public-order-scoped assertion cannot use the QR-scan capability; user assertions cannot inherit public QR access. All deliberately rejected cross-scope inserts were asserted by the test, and the full Admin access workflow concluded `success`.

The public-order write path is still pending. It needs a separate policy proof for published menu, active menu items, Customer, Order, OrderItem, and CustomerInteraction, and must wait for the duplicate `POST /api/public/orders` route registration to be resolved. No public-order policy is being treated as complete yet.

## Public menu and checkout isolation proof (test-only)

- The public assertion fixture now accepts a distinct `public_menu` scope and requires the signed QR, business, and selected menu identifiers. Its read policy exposes only the selected published menu and available menu items after validating the QR is active and belongs to the same business.
- The `public_order` scope may identify that same active QR for checkout validation, but it cannot use the QR scan-counter update capability.
- Public checkout assertions now also require a 64-character keyed HMAC-SHA-256 customer phone digest. The fixture exposes only a customer row whose business and phone hash both match the signed checkout context; a different phone in the same business and the same phone hash in another business remain hidden.
- These are disposable PostgreSQL policy tests only. They do not change the public ordering route, persist phone hashes in production, or enable RLS in Supabase. The authoritative route must compute the keyed phone digest server-side using a separate secret after validating the submitted phone number; do not use an unkeyed hash because phone-number values have a small guessable space and must not accept a caller-supplied hash.

## Background-worker runtime review

- The disposable worker assertion test proves a signed worker can be restricted to its named worker and explicit table/action scope. Additional negative integration assertions now cover cross-worker row spoofing, announcement-to-trial queue writes, worker attempts to create tenant-owned rows, and the absence of UPDATE privilege on the worker proof table. These latest negative assertions are committed but have not yet been confirmed by a CI run. None of these fixture tests proves that the real schedulers run with worker assertions.
- The active review-sync scheduler, trial-reminder scheduler, and announcement publisher currently receive/use a shared Prisma client directly. They need a separate worker identity and narrowly defined table/action allowlists before their tables can be placed behind RLS.
- Do not enable RLS on scheduler-owned tables until the real worker entry points, transaction boundaries, and notification writes are integrated with worker-scoped database context and tested end-to-end.


## Public-order write isolation proof (test-only)

The disposable PostgreSQL fixture now exercises a complete, narrow checkout write capability:

- The signed public-order assertion binds the active QR, business, published menu, keyed customer phone digest, and server-generated order and interaction IDs.
- Customer lookup/creation/update is restricted to the matching business and phone digest. The runtime test role may update only the customer's name and last-interaction timestamp; it cannot change the digest or tenant.
- An order can be inserted and returned only when its ID matches the assertion and its QR, business, menu, and customer all match the same signed context.
- Order items can be inserted/returned only for that exact order and available items in the selected published menu.
- Customer interaction writes are limited to the one signed interaction ID and the same customer/order relationship.
- Negative tests reject foreign-business customers, mismatched phone digests, cross-business menus, unavailable items, foreign order/customer links, and attempts to use menu-read or QR-scan assertions for checkout writes.

This remains a disposable PostgreSQL policy proof. The live public checkout route still does not compute a keyed phone digest or generate these scoped assertions, and no RLS policy was installed in Supabase. Do not enable public-order table RLS or change the application route until server-side digest/key handling, menu selection semantics, route registration, and end-to-end checkout tests are completed.


The public-order assertion carries a bounded allowlist of published menu IDs (one to 32) because the current customer ordering page can place items from multiple published menus in one order. The order's primary menu remains bound to the signed primary menu ID, while each order item must belong to one of the signed menu IDs. This preserves the existing multi-menu cart behavior without broadening access to every menu in the business.


## HTTP security headers

The application enables Helmet before CORS and route registration. CI now exercises the default X-Content-Type-Options, X-Frame-Options, Referrer-Policy, and HSTS headers in an HTTP integration probe and confirms Helmet is installed in the active server entry point. Content Security Policy remains explicitly disabled because the current frontend contains inline scripts/styles; enabling a meaningful CSP requires a separate nonce/hash migration and must not be approximated with a permissive policy.


## Production Supabase read-only assessment (2026-12-28)

The production Supabase project `My Project` (Postgres 17.6.1) was inspected without writes:

- 46 public tables; RLS is enabled on all 46.
- Zero public RLS policies and zero tables with FORCE ROW LEVEL SECURITY.
- All 46 public tables are owned by `postgres`.
- The inspection connection reports `current_user = postgres`, with `rolbypassrls = true`; this is the Supabase inspection connection and does not by itself prove which role Render's application uses.
- `anon` and `authenticated` have no direct table grants. `service_role` has broad table privileges and BYPASSRLS.
- Render production has a `DATABASE_URL` environment-variable name, but Render does not expose its value through the read-only audit. The application's actual connection role therefore remains unverified. Do not treat RLS as enforcing tenant boundaries until a dedicated restricted runtime role is confirmed and tested.

No production SQL, grants, policies, migrations, or application deployments were changed during this assessment.

## Backup and recovery status (2026-12-28)

The Supabase organization currently reports the Free plan. Supabase's current backup documentation states that automatic daily backups are provided for Pro, Team, and Enterprise projects; Free projects should create logical exports and store them off-site. The available Supabase connector does not expose backup listing or restore operations, and no backup artifact or restore drill was available to verify during this review.

Therefore backup/recovery is **not verified**. Before enabling production RLS or calling this security phase complete:
1. Create a logical database export using the Supabase CLI `db dump` workflow from a trusted environment.
2. Store the encrypted export outside Supabase, with restricted access and retention.
3. Record the export timestamp, schema/data coverage, and checksum.
4. Restore it into a disposable project and run schema, row-count, tenant-integrity, and application smoke checks.
5. Record the recovery time and data-loss window. Do not run a restore against the production project as a test.

Supabase Storage objects are not included in database backups; they require a separate export/restore plan.

## Runtime secret and RLS activation gate

The production Render service exposes environment-variable names `DATABASE_URL` and `SUPABASE_SECRET_KEY`; the values were not accessed. The production and testing Render services both lack the `RLS_IDENTITY_HMAC_KEY`, `RLS_PUBLIC_HMAC_KEY`, `PUBLIC_CUSTOMER_LOOKUP_HMAC_KEY`, and `RLS_REQUEST_CONTEXT_ENABLED` environment-variable names. The request-identity middleware has an explicit registration point in the active Express startup path, but remains disabled unless `RLS_REQUEST_CONTEXT_ENABLED=true`; the flag and required key are not configured on either service.

Do not enable RLS enforcement in the application until the restricted runtime DB role, assertion keys, public customer lookup key, session bootstrap, public QR/menu lookup, public-order route integration, worker identities, and backup/restore drill are all verified in a disposable environment. No production RLS or key changes have been made.


## Dependency and header verification (2026-12-28)

The isolated CI workflow now runs both dependency audits on every branch update. The latest completed run reported `found 0 vulnerabilities` for the full dependency tree and `found 0 vulnerabilities` for production dependencies. The same run passed the Helmet header integration test for `X-Content-Type-Options`, `X-Frame-Options`, `Referrer-Policy`, and HSTS, and confirmed Helmet is mounted in the active Express server entry point.

This does not resolve the separate CSP gap: Content Security Policy remains disabled pending a safe nonce/hash migration for existing inline scripts and styles.


## Static frontend performance review (2026-12-28)

A source-level review found:

- `index.html`: approximately 90.7 KB.
- Six directly referenced scripts: approximately 71 KB combined before transfer compression.
- `admin-management.js`: approximately 366 KB as a separate repository asset; whether it is on the critical initial-load path still needs runtime verification.
- No local raster image assets are tracked in this repository; Google Fonts is loaded externally with `display=swap`.
- The active Express server entry point does not install an Express compression middleware. Render may apply edge compression, but that was not verified from an external response.

No runtime Lighthouse/PageSpeed, mobile viewport, or contrast audit has been completed. Treat performance and accessibility as pending; do not change the Business UI as part of this Admin security branch.


## Opt-in request identity middleware registration

The active Express entry point now has an explicit, disabled-by-default registration point for the request identity middleware. With `RLS_REQUEST_CONTEXT_ENABLED` unset or not equal to `true`, the middleware is not mounted and existing request behavior is unchanged. If explicitly enabled, startup requires an `RLS_IDENTITY_HMAC_KEY` of at least 32 bytes; each signed-in request then resolves session hashes through the narrowly scoped `private.lookup_session_identity` helper before the request-scoped Prisma proxy runs.

This is integration wiring only, not production activation. The database helper and restricted role must already exist, and the runtime connection must be tested under that role before enabling the flag. The flag remains unset in both Render services. No Render environment variables or database objects were changed.

### Production connection-role recheck — 2026-12-28

A read-only snapshot of `pg_stat_activity` grouped by database user, application name, and connection state showed only Supabase-managed connections at the instant queried (PostgREST/authenticator, management API/postgres, pg_net/postgres, and Supabase admin/monitoring services). No Render application connection was visible in that snapshot. This does **not** establish which role the Render application uses; connection pools may be idle, disconnected, or not present at query time. Runtime DB role verification remains an activation gate. Do not infer that the application connects as `postgres` from the management API row.

### Render service and environment configuration recheck — 2026-12-28

Read-only Render inspection confirms the production web service `reputetechs.in` is configured to deploy from `main` with commit-triggered auto-deploy. The isolated testing service `reputetech-admin-testing` is configured to deploy from `feature/admin-account-recovery` with auto-deploy disabled. Neither service is currently configured to run this preparation branch, and no deployment was triggered.

The production service exposes the environment-variable names `DATABASE_URL` and `SUPABASE_SECRET_KEY` (along with its existing application configuration), but values were not accessed. A repository-wide GitHub code search for the literal `SUPABASE_SECRET_KEY` returned no indexed matches; this is not proof that runtime code never reads it dynamically or through a deployment wrapper. The testing service exposes only `DATABASE_URL`, `FRONTEND_ORIGIN`, `SESSION_SECRET`, and Admin recovery test configuration names; it has no RLS identity key names. Both services therefore remain unconfigured for the RLS request-context rollout.

The current Render topology also confirms why the feature branch cannot be treated as deployed: production tracks `main`, and the isolated testing service tracks a different branch. Do not change either branch binding or trigger a deployment as part of this preparation-only phase.


## Active public checkout route and schema verification — 2026-12-28

- A source-level trace of `production.js` → `bootstrap.js` → `server.js` → `server (1).js` confirms the active startup chain.
- `server.js` imports `order-hardening.js` before `authoritative-public-order.js`, then imports the legacy `customer-order-and-owner-management.js` route module before the active server module.
- `authoritative-public-order.js` patches the Express application route methods. Its first route registration is triggered by the active server's first route declaration, after the app-wide `express.json({limit:'1mb'})` middleware has already been mounted.
- The authoritative `/api/public/orders` handler is registered before the legacy duplicate. It also attaches its own JSON parser. The active `order-hardening.js` wrapper adds server-side Indian mobile-number and required-notes validation to the route. The legacy handler remains registered later and should not be treated as the active handler.
- `tests/public-order-route-registration.test.js` verifies first-match dispatch in a reduced Express setup and confirms the authoritative route's route-specific JSON parser. It does **not** import the full production startup chain or `order-hardening.js`; therefore it is not a full-bootstrap integration proof. A dedicated test of the actual startup chain is still required before RLS route integration can be called complete.
- The current Prisma schema is at repository root (`schema.prisma`), not `prisma/schema.prisma`. It contains `Customer`, `CustomerInteraction`, `Order`, and `OrderItem` models. `Customer.phone` is a nullable plain string; there is no customer phone-digest column in the current schema.
- The active authoritative handler normalizes/validates the submitted phone through the existing route hardening wrapper, then performs a tenant-scoped lookup on `{ businessId, phone }`, and persists the phone in `Customer.phone` and `Order.customerPhone`. It does not compute the keyed digest required by the disposable RLS public-order policies.
- The authoritative handler resolves items from published menus and available menu items for the QR's business. It currently filters the submitted item list against that available set; unknown/unavailable item IDs can be silently omitted when another valid item is present. Before enabling strict RLS checkout writes, the handler should reject the entire checkout if any submitted item is invalid, rather than create a partial order.
- The order is written through separate Prisma operations for customer lookup/create/update, order-with-items creation, and customer-interaction creation. These operations are not yet enclosed in one request-scoped interactive transaction carrying a signed public-order assertion.

### Public checkout integration gates

Do not modify the production route or database schema as part of this read-only verification. The next implementation must be developed and tested on an isolated branch/database and must include:

1. A full-bootstrap route test that imports the same entrypoint chain as production, proves the authoritative handler wins over the legacy duplicate, and exercises the real middleware order.
2. A migration design for keyed customer phone digests that preserves existing customer matching and does not silently normalize historical numbers or expose the digest key. Backfill and rollback behavior must be tested against a disposable copy first.
3. Server-side generation of the public-order assertion only after validating the QR, business, published menu set, available item IDs, quantities, and customer details. The phone digest must be computed with a dedicated secret and must never be accepted from the browser.
4. One interactive request-scoped transaction for customer, order, order-item, and interaction writes, with all identifiers and relationships bound to the signed assertion.
5. Negative tests for mixed valid/invalid item submissions, cross-business IDs, stale/unpublished menus, unavailable items, malformed quantities, replayed/expired assertions, and transaction rollback.
6. End-to-end checkout verification against disposable PostgreSQL with the restricted runtime role; no production policy activation until the live application role, keys, workers, and recovery plan are separately verified.

No production route, schema, database, Render configuration, deployment, or Business UI was changed during this review.



## Background-worker identity and authorization audit

A source-level review of the active scheduler modules confirms that the current workers are not yet isolated behind worker-specific database identities:

| Worker entry point | Data access observed | Required isolated worker boundary |
|---|---|---|
| `scheduler.js` review sync + trial-ending platform alerts | Reads subscriptions, locations, Google connections, businesses and memberships; writes review-sync logs, tenant notifications, and platform push events across businesses | Separate review-sync and platform-alert identities. Review sync needs only its integration credentials, location/business mapping, review records/logs, and notification outbox operations. Platform alerts need subscription/business summary reads and a narrowly scoped admin-push outbox write. |
| `trial-reminder-scheduler.js` | Scans all trial subscriptions and owner memberships; inserts deduplication claims and creates tenant notifications in a transaction | Dedicated trial-reminder identity limited to subscription/business-owner reads, reminder-claim insert, and notification create. Enforce that every notification businessId matches the subscription business and recipient is an active OWNER member. |
| `announcement-service.js` | Reads due AdminAnnouncement rows, selects businesses by global audience criteria, reads owner memberships/notifications, creates tenant notifications, and updates announcement publication/expiry state | Dedicated announcement publisher identity with read-only audience-selection access, scoped notification outbox writes, and only the required announcement status/timestamp updates. Admin authorship and audience edits remain in the authenticated Admin request path. |

Additional findings and required controls:

- These scheduler functions receive a general `prisma` client. The source does not establish a distinct database principal, signed worker assertion, per-worker table allowlist, or transaction-local worker identity.
- The review scheduler performs a cross-tenant scan by design. It must not be run under an ordinary tenant request identity; give it a dedicated, auditable worker identity and constrain its SQL/table privileges to the review-sync job.
- Trial reminders use an insert-on-conflict claim to deduplicate per business/reminder key. Preserve the unique key and atomic claim behavior in the migration; do not let a worker update arbitrary business notifications.
- Announcement publishing uses a row lock for each announcement and notification deduplication by user/business pair. Verify concurrent publisher behavior and make its allowed audience selection explicit. A publisher must not be able to create or edit announcements or impersonate the Admin actor that authored them.
- The current announcement due-row selection includes both SCHEDULED and PUBLISHED rows. The publisher should be tested for safe idempotency under concurrent runs and retry after partial failure before any worker grant is finalized.
- Worker credentials must be server-side only, distinct from the migration and request principals, rotatable, and absent from browser bundles. Logs must not include credentials, signed assertions, Google refresh tokens, or customer data.
- Each worker must fail closed when its worker identity is absent or invalid. Do not silently fall back to the broad shared application database principal after RLS is enabled.

### Worker rollout gate

Before RLS can be enabled, add isolated integration tests that connect using each actual non-owner worker principal and prove both allowed and denied operations. Cover cross-tenant review sync, trial reminder ownership and deduplication, announcement audience boundaries, concurrent execution, retry behavior, and rejection of request-user or forged worker identity. No worker principal, grants, policies, credentials, production configuration, or deployment were created or changed by this audit.


## Additional background polling module discovered: order notifications

A broader root-module sweep found `order-notifications.js`, which was not included in the three scheduler entry points reviewed above. This is a business-facing order-notification module; it was inspected for security inventory only and was not modified.

Source-level findings:

- The module creates its own `new PrismaClient()`, outside the shared singleton and request-aware Prisma wrapper. This is an additional connection pool and a direct blocker for consistent request identity.
- Its `/api/owner/order-notifications` route resolves the `rp_session` cookie using that standalone client, then reads pending orders for the selected business IDs.
- Its business-scope helper grants a cross-business ID list to any session user whose ordinary `User.role` string is `ADMIN` or `SUPER_ADMIN`. This check does not consult the active `AdminAccess` grant or explicit Admin permission catalog. The behavior must be replaced with a verified platform-admin authorization check before it can be considered safe under tenant isolation.
- For other users, business IDs are derived from `BusinessMember` membership, which is the correct tenant source in principle; the actual order query still needs to execute under a verified request identity and be tested against a non-owner database principal.
- The injected browser polling script runs every ten seconds, but browser polling is not itself a database worker. The protected server endpoint is the relevant authorization boundary.
- The route returns order/customer details and totals. Its response must remain limited to businesses the authenticated user is currently authorized to access; revoked sessions, removed memberships, inactive AdminAccess grants, and cross-tenant IDs must fail closed.

Required isolated tests: ordinary member sees only their memberships; forged or stale session sees nothing; revoked membership immediately removes visibility; ordinary `ADMIN` role text alone does not grant platform-wide access; only active verified Super Admin with the required permission receives any cross-tenant view; and the route runs through the same request-scoped database wrapper as other authenticated routes.

This discovery expands the Prisma-client consolidation inventory. Do not change this business-facing module as part of the Admin-only project without a separately approved scope; document and test its security boundary in the isolated RLS workstream first.


## Additional Prisma and Admin worker entry points discovered

The next pass identified two more access paths that must be accounted for before any RLS rollout. This was a source/documentation audit only; neither runtime module was changed.

### Legacy public order preload

- `order-preload.js` constructs a separate `new PrismaClient()`, outside `db.js` and `db-request-context.js`. It is therefore another independent connection pool and bypasses the signed request-context wrapper.
- The module intercepts public HTTP requests for order status and customer order feedback. The status lookup is handled through `publicOrderStatus`; feedback resolves an active Smart QR by slug, looks up an order by QR business and order number, requires DELIVERED status, then writes `OrderReview` using raw SQL.
- The feedback flow currently relies on possession of a QR slug plus an order number. Its authorization and anti-enumeration properties must be tested explicitly; it does not demonstrate a signed public-order assertion or a request-scoped transaction.
- This is a public/business-facing path. Keep it out of the Admin-only implementation scope. Before RLS enforcement, either retire the legacy preload in favor of the authoritative request-scoped public routes or give it a narrowly scoped public-feedback identity and signed assertion. Verify route ordering, QR/business binding, delivered-order checks, replay/update behavior, and denial of cross-business order IDs in a disposable full-bootstrap test.
- Do not simply replace its Prisma import with the shared client: the public request identity and transaction boundary must be designed and tested first.

### Admin webhook and push retry worker

- `admin-management.js` imports the shared `prisma` from `db.js`, then starts `webhookWorker()` automatically after a short timeout and repeats it every ten seconds. The worker scans enabled webhook endpoints, reads audit logs, creates delivery rows, updates endpoint cursors, sends webhook requests, updates delivery retry state, and dispatches queued Admin push notifications.
- Although it uses the shared Prisma export rather than constructing a new client, this is a background execution context, not an authenticated Admin HTTP request. The source does not establish a dedicated worker principal, signed worker assertion, or a worker-specific table/operation allowlist for this loop.
- The worker handles webhook secrets and Admin audit metadata. Keep secrets out of logs and browser responses; continue signing outbound webhook bodies and enforce bounded network timeouts/retry backoff.
- Before RLS enforcement, move the loop behind a dedicated Admin webhook/push worker identity. Restrict reads to enabled endpoint metadata and eligible audit events, inserts/updates to delivery and cursor fields, and push access to the required outbox operations. Ensure the worker cannot create endpoints, change endpoint secrets, edit audit logs, or impersonate an Admin actor.
- Add isolated tests for disabled endpoints, endpoint ownership/secret confidentiality, delivery deduplication, retry limits/backoff, concurrent worker runs, malformed destinations, and denial of unrelated Admin table writes. The worker must fail closed when its identity is unavailable rather than falling back to the general app principal.

### Updated inventory conclusion

The current source inventory includes at least two standalone Prisma clients in business/public-facing modules (`order-notifications.js` and `order-preload.js`) and multiple timer-driven workers that still lack demonstrated dedicated DB identities (`scheduler.js`, `trial-reminder-scheduler.js`, `announcement-service.js`, and the webhook/push loop in `admin-management.js`). This list is a verified minimum, not proof that every runtime entry point has been exhaustively classified. RLS remains blocked until the remaining modules are inventoried, each worker/public flow has an explicit least-privilege identity, and the isolated integration gates pass.


### Additional legacy public checkout route wrapper

A further source sweep found `public-all-order-route.js`, another module that constructs its own `new PrismaClient()` and patches Express's `listen` method to register both `/q/:slug/order` and `POST /api/public/orders`.

- The route resolves an active Smart QR and published menus, then writes/updates Customer, creates Order with nested OrderItems, and separately creates CustomerInteraction. These are not one atomic request-scoped transaction and do not carry a signed public-order assertion.
- The item-selection logic filters the submitted IDs against available items and only rejects when no valid items remain. A mixed valid/invalid submission can therefore produce a partial order rather than rejecting the entire checkout.
- It persists the raw customer phone on Customer and Order, and the order number plus QR slug are not a substitute for a signed, short-lived database assertion.
- Because this module and `authoritative-public-order.js` both participate in Express route/listen registration, the exact active first-match behavior must be proven from the real production import chain. A reduced test that does not import all wrappers cannot establish which implementation wins in production.
- Treat this as business-facing legacy checkout code. Do not patch it in the Admin-only workstream. Before RLS, either remove it from the active import chain after confirming no supported workflow depends on it, or redesign it under the same signed multi-menu assertion and full-bootstrap integration requirements listed above.

The verified standalone-client inventory now includes at least `order-notifications.js`, `order-preload.js`, and `public-all-order-route.js`. This remains a minimum inventory; do not infer that uninspected or dynamically loaded modules are clear.


## Production entrypoint and legacy-module classification

The production import chain was traced further to distinguish active paths from root-level legacy modules:

`production.js` imports `bootstrap.js`; `bootstrap.js` imports `orderRoutes.js` and `server.js`; `server.js` imports `authoritative-public-order.js`, `notification-preload.js`, and then `server (1).js`. The latter is the actual Express application and starts the three schedulers.

### Active request identity status

- In `server (1).js`, the request identity middleware is conditionally mounted near application creation, before Helmet, CORS, JSON parsing, and route registration.
- It is enabled only when `RLS_REQUEST_CONTEXT_ENABLED === 'true'`; when enabled, startup rejects an HMAC key shorter than 32 bytes.
- This confirms the middleware is positioned early enough in the active application chain, but does not make RLS active: the production/testing environment inventory still lacks the required key/configuration, and the database bootstrap function and restricted runtime principal are not deployed.
- The active public checkout handler is `authoritative-public-order.js`, which imports the shared `prisma` wrapper. Its transaction, signed assertion, customer digest, and full-bootstrap test gaps remain as documented above.

### Active background workers

The actual server entry point starts `startReviewSyncScheduler`, `startTrialReminderScheduler`, and `startAnnouncementScheduler` with the general shared `prisma` client. This confirms these are active production workers, not merely unused helper modules. Their separate worker identities and table/operation allowlists remain a hard RLS prerequisite. The Admin webhook/push loop in `admin-management.js` is also imported by the active `server.js` chain and starts its own timer.

### Legacy or non-entrypoint modules requiring disposition

The following root-level files were inspected but were not found in the traced `production.js → bootstrap.js → server.js → server (1).js` static import chain: `public-order.js`, `public-order-enhancement.js`, `public-hub.js`, `public-all-order-route.js`, and `order-preload.js`. They include standalone Prisma clients; `public-order.js` additionally contains runtime `CREATE TABLE IF NOT EXISTS` statements. Do not assume they are active in production based solely on their presence in the repository, and do not delete them without checking all dynamic imports, alternate deployment entrypoints, and rollback needs. Mark them for explicit retirement or isolated migration after a repository-wide reference check.

The active `notification-preload.js` imports the shared Prisma client and registers notification/order UI and endpoints; it does not import the standalone `order-notifications.js` file in the inspected source. The previously documented `order-notifications.js` standalone-client and role-string authorization findings therefore remain a verified module-level risk requiring reference/alternate-entrypoint disposition, rather than a claim that this file is on the current production import path.

### Current gate

This import-chain trace improves the inventory but does not certify the whole repository. The next required checks are a repository-wide static/dynamic import reference search, explicit review of alternate deployment/start commands, and full-bootstrap integration tests that import the exact production entrypoint. No runtime code, route, database, Render setting, or deployment was changed by this trace.


### Entrypoint manifest and alternate bootstrap review

A follow-up check of the branch's deployment manifests confirms that the configured Node entrypoint is `production.js`: `package.json` sets both `start` and `dev` to load it, and the root `Dockerfile` starts the service with `npm start`. The production loader then imports `bootstrap.js`. The repository tree also contains a separate root file named `bootstrap (1).js`; it is not referenced by the configured package scripts or Docker command inspected here. That alternate file imports `public-hub.js` and constructs its own Prisma client, so it remains a legacy/alternate-entrypoint candidate rather than being declared unreachable. It must not be deleted or modified until all deployment definitions, dynamic imports, operational runbooks, and rollback paths are checked.

The root manifest inventory at this commit contains no `render.yaml` or `Procfile`; Render's live service configuration was separately inspected read-only and points at the `main` branch, not this preparation branch. The GitHub code-search integration returned no matches for the candidate legacy filenames, which is inconclusive because its search index/default-branch scope does not establish references on this feature branch. Therefore a complete branch-aware repository-wide reference scan and review of any external deployment configuration remain open rollout gates. No runtime code or deployment configuration was changed by this check.


### Follow-up: documented deployment commands and parallel legacy bootstrap

The branch's deployment documentation (`DEPLOYMENT_NOTE.md`, `README.md`) independently confirms Render's documented Start Command is `npm start`, matching `package.json` and the root `Dockerfile`. The Docker Compose file only starts a local PostgreSQL service; it does not define an application container or alternate app entrypoint. The inspected workflow inventory contains CI/security workflows but no deployment workflow. These repository artifacts therefore corroborate `production.js` as the documented/configured entrypoint for the reviewed branch; they do not prove what an operator may run manually or what an external host may configure outside the repository.

The file `bootstrap (1).js` is more than an isolated utility: it is a complete alternate Express bootstrap module. It creates its own `PrismaClient`, registers legacy session/tenant/business route wrappers, imports `orderRoutes.js` and then imports `server.js`. It also imports `public-hub.js`, which creates another standalone Prisma client. No `package.json` script, Docker command, Render deployment note, README command, or workflow inspected selects this alternate bootstrap. However, it can be manually invoked as a Node module and therefore remains a potential alternate runtime path until operator practices and external deployment settings are ruled out. Do not delete it, change it to the shared client, or classify its imported modules as unreachable in this Admin-only preparation pass.

The alternate-bootstrap path is now explicitly a separate RLS rollout gate: identify whether it is used by any local/operator process, historical deployment, rollback procedure, or external host; if not, retire it in a separately reviewed change with an owner-approved rollback plan. If it is used, it needs its own full-bootstrap integration coverage and a request/worker identity migration before enforcement. This review remains source/documentation-only; no runtime behavior changed.


### Automated production import-graph regression check

Added `tests/production-prisma-import-graph.test.js` to traverse the configured `production.js` entrypoint's relative static imports, re-exports, and literal dynamic imports. The test verifies the package start/dev commands and Docker start command, confirms `server (1).js` is reachable, and fails if any reachable module other than the shared `db.js` singleton constructs a standalone `PrismaClient`. It also asserts that `bootstrap (1).js` and `public-hub.js` are not reachable from this configured entrypoint, without claiming they are unused or safe to delete. The Admin security workflow now runs this check alongside the existing active-module singleton test.

CI for commit `bb69776205ae163f79d8950ae1066fb99b5ef5f0` passed, including the new production import-graph test, Prisma validation, disposable-database signed identity and tenant-isolation tests, Admin/RBAC tests, and public-order registration checks. This is automated source-level coverage of literal relative imports, not a proof against computed dynamic imports, external launch commands, or runtime-loaded modules; those remain explicit manual review gates.


### Runtime DDL finding: manual subscription payment tables

The expanded active-entrypoint scan initially failed on `manual-subscription-upi.js`. This module is reachable from the configured production import graph and still contained an `ensureTables()` helper that created `SubscriptionUpiSettings`, `SubscriptionPaymentSubmission`, and their indexes at request time. The Prisma schema already defines both models, and the repository already contains the additive migration `migrations/20261225_manual_subscription_payments.sql` for those tables, indexes, foreign keys, and status constraint.

The active route module now relies on that versioned migration and no longer issues schema DDL during requests. The runtime-DDL regression test now includes `manual-subscription-upi.js` in its scanned module list and checks the existing manual-payment migration. The import-graph test also rejects computed dynamic imports and runtime schema DDL in the currently reachable static import graph. CI must pass on the follow-up commit before this remediation is considered verified.

Operational prerequisite: apply and verify the manual-subscription migration before deploying this code to any environment that may not already have these tables. No migration was applied to production, no production deployment was triggered, and no payment rows or settings were changed by this source update. Preserve the manual UPI payment submission/review behavior; this change only removes request-time schema creation.


### Background-worker least-privilege access matrix

The active worker inventory was translated into a minimum data-operation matrix. These are proposed boundaries derived from the current source calls, not grants already installed. Each worker must use a dedicated non-login owner/provisioning role only for narrowly scoped SECURITY DEFINER helpers where unavoidable, and a separate runtime principal with no superuser/BYPASSRLS capability. Do not give these workers the general web application's database credentials.

| Worker | Minimum reads | Minimum writes | Explicitly denied |
| --- | --- | --- | --- |
| Google review sync | `Location`, `GoogleConnection`, related `Business` identity, `BusinessMember` recipients, `Subscription` for platform trial alerts, and narrowly scoped Admin push subscription/access metadata | Token refresh fields on the selected `GoogleConnection`; review upsert fields in `Review`; `Location.lastReviewSyncAt`; append `ReviewSyncLog`; create business `Notification` rows for that location's members; enqueue the approved Admin push outbox event | Admin account/permission changes, arbitrary business/member changes, customer/order data, payment settings, webhook endpoint secrets, unrelated notification reads or writes |
| Trial reminder | `Subscription`, its `Business`, and OWNER `BusinessMember` recipients | Claim one `TrialReminderDelivery` key per business/reminder; create corresponding `Notification` rows | Updating subscriptions/plans, changing membership, reading reviews/orders/customers, Admin access changes, direct delivery-provider credentials |
| Scheduled announcements | Due `AdminAnnouncement` rows; business eligibility via `Business`, `Subscription`, `PlanRequest`, and OWNER `BusinessMember`; existing matching `Notification` rows for deduplication | Lock and update only announcement publication/expiry status timestamps; create owner-targeted `Notification` rows | Editing announcement content/audience, changing business/subscription/plan/member records, Admin permissions, payments, customer/order data |
| Admin webhook/push delivery | Enabled endpoint metadata, required Admin access state, eligible audit events, due delivery rows, and push outbox/subscription metadata | Claim due deliveries; create/update webhook and push delivery/retry/cursor state; delete only expired push subscriptions after provider 404/410; enqueue deduplicated push deliveries | Creating/editing webhook endpoints or secrets, editing/deleting audit events, changing Admin roles/permissions, acting as an Admin user, arbitrary business data access |

Important boundary notes:
- The review worker currently shares the same process/prisma object as HTTP routes and combines platform-trial alerts with business review sync. Separate those execution paths before issuing separate credentials; otherwise its legitimate cross-domain reads would force an overly broad worker role.
- Trial reminders and announcements write business-facing notifications. Keep those writes tenant-bound to the business whose owner recipients were selected; do not grant general notification-table access without row/column constraints.
- The Admin webhook/push timer currently lives inside the very large `admin-management.js` module. Extract it into a dedicated worker module before granting a worker identity so the worker principal cannot be reused by unrelated Admin HTTP handlers in that module.
- For every worker, test both allowed operations and negative attempts against unrelated tables/rows. Include concurrent claims, idempotency, stale-claim recovery, bounded retries, and fail-closed behavior when the worker assertion/credential is absent.
- These are design requirements only. No worker role, credential, policy, or runtime scheduling behavior was changed in this documentation update.


### Alternate bootstrap and public checkout review — remaining blockers

A follow-up manual source review confirms that `bootstrap (1).js` is a complete alternate Express bootstrap, not a helper. It creates its own Prisma client, registers legacy session/tenant route wrappers, and imports `public-hub.js`, which also creates an independent Prisma client. It is not referenced by the configured `package.json` start/dev scripts, the root Docker start command, the documented Render start command, or the inspected repository workflow inventory. A repository-wide exact-name search did not find an internal reference, but that does not rule out a manually invoked command, an external host configuration, an old deployment, or an operator rollback procedure. Therefore it remains an unresolved alternate entrypoint: do not delete it, migrate it, or declare it retired until the operator confirms whether it is ever invoked. If it is in use, it needs its own complete HTTP/import-graph and request-identity test plan before RLS rollout.

The active `authoritative-public-order.js` checkout path was also re-read. It currently performs customer lookup/create/update, order-with-items creation, and customer-interaction creation as separate Prisma operations rather than one request-scoped interactive transaction. It stores the submitted phone number as plaintext in the Customer and Order records; the signed public-order assertion fixture expects a keyed 64-hex customer phone digest, but the active checkout does not yet compute or bind that digest. The handler filters submitted item IDs against the currently loaded available items and rejects only when none remain, so a mixed request containing valid and invalid/unavailable IDs can silently omit the invalid selections and still place a partial order. The cart may contain items from multiple published menus; any transactional rewrite must preserve that supported behavior while binding every selected item to the active QR business and its published menu set. These are source-review findings, not fixes. This module is part of the business-facing public ordering flow, so no checkout behavior or schema was changed as part of the Admin-only RLS preparation.

Required follow-up before public-order RLS policies can be considered:
- Add a production-equivalent HTTP integration test that proves the actual first-match `POST /api/public/orders` route, including middleware order and the `order-hardening.js` layer.
- Resolve every submitted item ID exactly; reject the entire request if any ID is unknown, unavailable, unpublished, outside the active QR business, or has an invalid quantity. Do not silently place a partial cart.
- Put customer resolution/update, order plus item creation, and customer-interaction recording in one transaction with a short-lived public-order identity assertion. Define the intended failure semantics for interaction logging rather than swallowing errors without an explicit product decision.
- Introduce a privacy-reviewed keyed phone digest and a safe migration/backfill plan before making the fixture's phone-hash claim mandatory. Do not expose raw phone data to broad public policies or logs.
- Preserve multi-menu carts and prove cross-menu isolation and price authority using server-loaded item prices.

No changes were made to the alternate bootstrap or public checkout in this review. The Admin-only preparation branch remains isolated; no production migration, credential, policy, merge, or deployment was performed.


### Fresh read-only Supabase platform check (2026-12-28)

A fresh platform-level read-only check reconfirmed the backup prerequisite and current project lint state:

- The Supabase organization `reputetech` is currently on the Free plan. Supabase's current Database Backups documentation states that automatic daily backups are provided for Pro, Team, and Enterprise projects; Free projects should regularly export logical backups with the Supabase CLI `db dump` and maintain off-site copies. This confirms that a verified off-site logical backup plus a successful disposable restore is required before any production schema/RLS change. Database backups do not include Storage API objects, so the separate Storage object backup/restore path must also be planned if the product relies on uploaded assets.
- Both production project `isfgwajauzsosgzovuew` and testing project `kteoyixrmhdbjepixeyp` are currently `ACTIVE_HEALTHY` on Postgres 17.6.1 and 17.12.0 respectively. This is a platform health observation only, not evidence that the application database role or tenant policies are safe.
- Supabase's current security lint reports 46 public production tables with RLS enabled and no policies. The testing project reports one such table (`AdminPasswordReset`). These are informational linter findings for the no-policy state, not proof of row-level isolation. Production still has no tenant policies, and the service-role / BYPASSRLS boundary must not be mistaken for the restricted application runtime principal.
- The current all-category Supabase issue checks returned no warning-or-higher findings for either project, and all three security/performance/health check categories completed. This does not override the explicit RLS policy gap or the missing backup/restore evidence.

Official current backup reference: https://supabase.com/docs/guides/platform/backups. The documentation states daily automatic backups for Pro/Team/Enterprise, recommends CLI logical exports and off-site copies for Free projects, and notes that database backups exclude Storage API objects. No plan change, export, backup, restore, database write, or production setting change was made during this check.


## Follow-up worker call-graph audit (2026-12-28)

This section records a narrower call-graph audit of the active startup and worker functions. It is source-level evidence only; no runtime code, credentials, grants, policies, or deployment settings were changed.

### Confirmed active startup path

- `production.js` loads `db-pool.js`, applies the existing connection-pool URL tuning, loads compatibility routes, then imports `bootstrap.js`.
- `bootstrap.js` imports `server.js`; the compatibility server module then imports the actual Express application in `server (1).js`.
- `server (1).js` starts the review-sync, trial-reminder, and announcement schedulers with the shared `prisma` export from `db.js`.
- `admin-management.js` is imported into the active server chain and starts its webhook/push loop using a five-second initial delay and a ten-second repeat interval.
- The configured `npm start` command remains `node production.js`. The separately reviewed `bootstrap (1).js` remains an unconfirmed alternate entrypoint and is not included in this active-path conclusion.

### Important push-queue boundary

The source call graph distinguishes **event enqueueing** from **delivery dispatch**:

- `queueAdminPushEvent()` is called by ordinary Admin and application request handlers as well as by scheduled jobs. It reads eligible Admin push subscriptions and active Admin access, inserts deduplicated `AdminPushDelivery` rows, and may trigger an immediate dispatch.
- `dispatchAdminPushQueue()` performs delivery-only work: it resets stale SENDING rows, claims due delivery rows with `FOR UPDATE SKIP LOCKED`, sends Web Push requests, updates delivery/retry status, and deletes a subscription only after provider status 404/410.
- Therefore, moving the entire `queueAdminPushEvent()` function behind a worker-only principal would break legitimate request-time event creation or force the worker principal to gain Admin-access and subscription-read powers. Keep request-side event authorization/enqueueing separate from the delivery worker. If immediate dispatch is retained, it must be an explicit handoff to the delivery worker, not an implicit use of the request principal for broad worker work.
- The webhook worker is similarly distinct from webhook configuration APIs: its runtime reads endpoint secrets and audit events, inserts delivery rows, advances endpoint cursors, and updates retry state. It must not inherit endpoint-configuration or audit-mutation permissions.

### Worker isolation implications

1. Split review sync from platform trial-ending alert scans before granting separate identities; the current review scheduler combines both workloads.
2. Keep trial reminder claims and notification creation in one atomic transaction, with database-enforced recipient/business ownership checks.
3. Test announcement publication for idempotency and concurrent execution; its due-row query includes both SCHEDULED and PUBLISHED states.
4. Extract the webhook/push timer from `admin-management.js` before assigning it a worker principal. Keep Admin HTTP configuration handlers on the request identity.
5. Separate Admin push outbox creation from push delivery. Test the enqueue path under the authenticated request identity and the claim/delivery path under a dedicated worker identity.
6. The active workers still receive the general shared Prisma client. No signed worker assertion is currently installed by these entry points; do not treat the existing worker assertion fixture as proof that runtime worker isolation is implemented.

### Required isolated verification before rollout

- For each worker, prove the permitted table/action set and deny unrelated Admin, tenant, customer, order, and payment operations.
- Verify request-side push enqueue cannot forge an Admin actor, target inactive Admin accounts, or write arbitrary delivery endpoints.
- Verify delivery workers cannot create/edit push subscriptions, webhook endpoints, endpoint secrets, Admin permissions, or audit events.
- Exercise concurrent claims, duplicate events, stale SENDING recovery, retry ceilings/backoff, expired endpoint deletion, disabled webhook endpoints, and worker-key absence/rotation.
- Run the real startup chain in an isolated environment and assert each timer is registered exactly once and receives only its intended worker-scoped database context.

These findings refine the existing access matrix; they do not authorize production worker credentials, policy activation, or deployment.


### Worker assertion trust-boundary finding (2026-12-28)

A deeper read of the current signer and disposable SQL verifier found an important gap between the worker test fixture and a production-grade worker identity boundary:

- signWorkerAssertion() accepts a caller-supplied worker name and any non-empty list of scope strings (up to 16). It uses one process-wide RLS_WORKER_HMAC_KEY by default.
- private.assertion_claims() verifies the signature, issuer, audience, expiry, and basic worker-claim shape. It does not currently bind a key ID to one worker identity or verify each claimed scope against a database-owned worker/scope allowlist.
- private.worker_has_scope() checks only whether the requested scope string appears in the signed assertion. private.current_worker_name() returns the signed worker name. The proof-table policies then compare the row's worker name and requested scope.
- Consequently, the existing integration tests prove isolation between two correctly constructed assertions, but they do not prove that a worker holding the shared signing key cannot mint an assertion claiming another worker name or additional scopes. A shared-key compromise or accidental signer misuse could cross the intended worker boundary.

This is a test-fixture/design gap, not a production exploit claim: the current worker signers are not wired into the active scheduler runtime, and no production worker key or policy has been installed.

Required correction before runtime integration:
1. Bind each worker key ID to exactly one worker name in the database verifier, or use distinct worker signing secrets that the verifier maps to a single worker identity. Do not accept arbitrary worker names for a given key ID.
2. Maintain a database-owned allowlist of permitted scopes per worker/key ID. Reject the entire assertion if any requested scope is unknown or not assigned to that worker; do not merely let individual policies silently ignore the excess scope.
3. Make worker_has_scope() require both a verified worker identity and a database-authorized worker/scope mapping.
4. Add negative tests: trial-reminder key claiming announcement identity; trial-reminder key requesting announcement scope; unknown scope; disabled/revoked worker key; missing key; expired assertion; and valid worker assertion with only its exact allowed scopes.
5. Keep worker-specific signing secrets out of general request handlers and separate from request/public assertion keys. Rotation must support an explicit overlap window and revocation test.

No runtime code or SQL fixture was changed in this follow-up. The next implementation step is to add the database-owned key-to-worker/scope contract to the disposable fixture and prove the negative cases before any scheduler is wired to signed worker assertions.


### Disposable worker identity allowlist implemented (2026-12-28)

The isolated PostgreSQL fixture now enforces worker identity independently of the HMAC signature:

- Added a private worker-key registry mapping each worker key ID to exactly one worker name, an explicit array of allowed scopes, and an enabled/revoked state. The application runtime role has no access to this registry; only the NOLOGIN verifier owner can read it.
- The signed-assertion verifier now rejects a worker assertion unless its key ID is enabled, the signed worker name matches the database mapping, and every claimed scope is contained in that worker's database-owned allowlist.
- `private.worker_has_scope()` obtains claims through `private.assertion_claims()` (which rejects missing, mismatched, disabled, or over-scoped worker-key mappings) and then checks the requested scope against the verified signed claims. The fixture also rejects NULL and empty entries in the database-owned scope array.
- The disposable integration test now uses separate trial-reminder and announcement key IDs/secrets and covers cross-worker identity spoofing, excess scopes, unknown scopes, unknown keys, expired assertions, and immediate key revocation. It restores the key after the revocation check so the remaining fixture assertions can continue.
- These changes are confined to the test fixture and test harness. No production SQL, runtime scheduler, environment variable, credential, grant, policy, or deployment was changed.

Verification status: the GitHub push workflow has not yet been confirmed for the latest fixture/test commits. Until CI runs the SQL fixture and integration suite against disposable PostgreSQL, treat this as implemented source/test coverage but not yet a passing database proof. Runtime worker integration remains blocked on that result and the per-worker table/action allowlists.


### Per-worker table/action isolation inventory (2027-01-01)

This is a read-only source audit of the active scheduler functions and their direct helper calls on `feature/rls-rollout-preparation`. It defines a candidate minimum database capability set for the next disposable-PostgreSQL tests; it is not a grant script or proof that every nested helper has been exhaustively traced. The workers still use the shared Prisma client and must not be wired to signed worker assertions until the boundaries below are implemented and tested.

| Worker / responsibility | Candidate minimum reads | Candidate minimum writes | Explicitly excluded capabilities |
| --- | --- | --- | --- |
| Review synchronization | `Location`, `GoogleConnection`, `Business`, `BusinessMember`, and review rows needed by `reviewPipeline.js` | Refresh only the required Google connection token fields; create/update `Review`; update `Location.lastReviewSyncAt`; create `ReviewSyncLog`; create business-member `Notification` rows | Admin permission/configuration changes; customer, order, payment, subscription, plan, or announcement mutation |
| Platform trial-ending alert scan (currently embedded in review scheduler) | `Subscription` with related `Business.name` | Request-side push outbox enqueue only, through the separately authorized enqueue path | Review/Google credential access; webhook endpoint or delivery mutation; direct push sending |
| Trial reminder delivery | `Subscription`; related `Business`; owner-role `BusinessMember` rows | Claim a unique `TrialReminderDelivery` key and create the corresponding `Notification` rows in the same transaction | Review, Google, Admin access, announcement, customer, order, payment, or push-subscription mutation |
| Announcement publication | Due `AdminAnnouncement`; audience-dependent `Business`, `Subscription`, and `PlanRequest` data; owner `BusinessMember`; existing matching `Notification` rows | Lock/update due announcement state, create deduplicated `Notification` rows, and mark expired announcements | Editing announcement content/audience/schedule; Admin user/permission changes; webhook/push configuration; customer/order/payment operations |
| Admin webhook event collection and delivery | Enabled `AdminWebhookEndpoint` including secret/cursor; eligible `AuditLog` rows; due `AdminWebhookDelivery` rows | Insert deduplicated webhook delivery rows; advance endpoint event cursor; update delivery attempt/result/retry fields | Endpoint URL/secret/enabled configuration; audit-log creation/update/delete; Admin permissions; business/customer/order/payment mutation |
| Admin push delivery | Due `AdminPushDelivery` rows | Claim/recover delivery rows; update delivery/retry state; delete only the matching `AdminPushSubscription` after provider 404/410 | Creating/editing push subscriptions; reading or changing Admin permissions; arbitrary outbox creation; webhook endpoint/audit mutation |
| Request-side Admin push enqueue (not a worker) | Eligible `AdminAccess` rows and enabled `AdminPushSubscription` rows for active Admin/Super Admin recipients | Insert deduplicated `AdminPushDelivery` outbox rows | Must not be granted to the delivery worker as a way to authorize recipients or create arbitrary endpoints; must remain under request identity and server-side event authorization |

#### Source-level findings that affect the isolation design

- `scheduler.js` currently combines a platform trial-ending scan with Google review synchronization in one timer. Split these into separate entry points before assigning worker identities; otherwise either identity would need the union of both access sets.
- The review scheduler calls `syncLocationReviews()` / `mockSyncLocationReviews()` and separately writes member notifications and review-sync failure logs. The direct operations observed in `reviewPipeline.js` include GoogleConnection updates, Review reads/updates/creates, Location updates, ReviewSyncLog creation, and Location lookup. Re-audit nested helpers and actual Prisma model names before converting this candidate matrix into SQL privileges.
- Trial reminder delivery already places its unique delivery claim and notification creation inside one Prisma interactive transaction. Preserve that atomicity, and test that the worker cannot claim one business while notifying a user who is not an owner of that business.
- Announcement publication locks each announcement row, reads audience relationships, deduplicates notifications, and updates publication state in a transaction. Its final expiry update is a separate write. Tests must cover concurrent scheduler instances, expiry races, and notification idempotency; decide whether expiry updates need a separate narrow operation or should move into a bounded transaction.
- The webhook timer is currently embedded in `admin-management.js`, starts after a five-second delay, and repeats every ten seconds. It calls request-side `queueAdminPushEvent()` on the first webhook failure and then calls `dispatchAdminPushQueue()`. Extract the webhook collector/delivery loop and make the push outbox handoff explicit before assigning principals. A worker must not inherit the Admin HTTP handlers' endpoint-configuration permissions.
- The push queue currently combines recipient selection/outbox insertion with an immediate call to the delivery function. Preserve the request-side enqueue authorization while making delivery a separate worker-scoped operation. A worker-only identity must not be accepted by the enqueue path as a substitute for an authenticated Admin event source.
- Candidate scopes should be action-specific rather than broad table labels (for example, separate select, insert, update-column, and delete capabilities where supported). Row ownership and relationship checks remain necessary even after table/action allowlists are in place.

#### Next disposable test tranche

1. Add a per-worker operation matrix fixture with explicit allow and deny cases for each worker, including attempts against unrelated Admin, tenant, customer, order, and payment tables.
2. Test that each worker key can request only its database-owned scope set and that the database denies operations outside that worker's action allowlist even when a correctly signed assertion is presented.
3. Add request-identity tests for push enqueue separately from worker-identity tests for delivery; include inactive Admin recipient rejection and endpoint tampering attempts.
4. Add concurrency/idempotency tests for trial reminder claims, announcement publication, webhook delivery claims, and push delivery claims/recovery.
5. Only after the disposable database tests pass, extract the mixed worker responsibilities and wire transaction-scoped worker assertions in isolated runtime tests. Do not enable production RLS or alter production grants, keys, settings, or deployments as part of this tranche.

No runtime code, SQL migration, grant, policy, credential, environment variable, production database, merge, or deployment was changed for this inventory.


### Worker isolation verification and remaining runtime blockers (2027-01-01)

The disposable worker integration tests now cover more than identity-to-scope matching:

- A trial-reminder worker cannot read or mutate AdminAccess rows, Admin invitation records, tenant-owned rows, customer rows, or public-order rows.
- A worker cannot read the database-owned worker key registry.
- Trial-reminder and announcement workers cannot cross-read each other's resource fixtures.
- Both worker fixtures deny UPDATE and DELETE, and the integration test checks those action denials explicitly.
- The worker tests also reject cross-worker inserts and attempts to create tenant/customer/order data under a worker identity.

The trial-reminder unit tests additionally exercise the application-level delivery boundary: one unique claim and the corresponding owner notifications are performed inside the same interactive transaction; duplicate owner IDs are collapsed; an already-claimed reminder produces no notifications; and a business with no owner recipient is skipped.

The Admin security workflow was extended to run the trial-reminder and Admin push notification test suites and to trigger on changes to the scheduler, review pipeline, trial reminder, announcement, and push worker modules. This closes a CI coverage gap where those tests and files were not previously part of the workflow's pull-request path filter.

#### Additional runtime issue found during webhook source audit

The current `webhookWorker()` is declared and its timer is started at module import in `admin-management.js`. It has no in-process overlap guard. More importantly, the pending webhook delivery query reads due rows without a transactional claim or `FOR UPDATE SKIP LOCKED` transition to a sending state. Two overlapping timer executions can therefore send the same delivery concurrently. The event collection insert is deduplicated by endpoint/audit uniqueness, but that does not protect the later network-send phase.

Before the webhook worker receives a signed worker identity, its delivery loop must be extracted from the Admin HTTP module, gain an atomic claim/recovery protocol and concurrency tests, and stop invoking the request-side push enqueue path as if it were a worker capability. The existing push delivery worker already claims its delivery rows with `FOR UPDATE SKIP LOCKED`, but request-side enqueue and immediate dispatch are still combined and need a separately tested boundary.

No production code, migration, grant, policy, secret, environment setting, database, merge, or deployment was changed by this audit. The new test and CI changes remain on the isolated preparation branch pending the latest workflow result.


### Worker separation progress update (2027-01-01)

The scheduler split and webhook extraction have progressed beyond the earlier source inventory:

- Google review synchronization remains in `scheduler.js`; platform trial-ending alerts now have their own `platform-trial-alert-scheduler.js` entry point and timer.
- The platform trial alert scan has a dedicated signed worker identity in the disposable identity fixture (`platform_trial_alert`) with the single `PlatformTrialAlertScan` scope. The fixture includes an isolated read-only resource and cross-worker denial checks. This is still a test-fixture scope, not a production table grant.
- Admin webhook collection/delivery now lives in `admin-webhook-worker.js`, started by `admin-management.js`. It claims due delivery rows using `FOR UPDATE SKIP LOCKED`, records delivery outcomes and bounded retries, recovers stale SENDING claims, and prevents overlapping in-process passes on the same Prisma client.
- Dedicated webhook worker tests cover claim-before-send, successful delivery, retry scheduling, first-failure alert enqueue, overlapping-run prevention, retry ceiling, and thrown delivery callbacks.
- The Admin security workflow now runs trial reminder, announcement publisher, webhook worker, platform trial alert, and Admin push notification suites, in addition to the existing disposable PostgreSQL RLS identity and tenant-isolation suites.

These checks improve source and CI confidence but do not make the workers ready for signed runtime identity. The extracted webhook worker still receives the shared application Prisma client; its failure-alert enqueue and push-dispatch callbacks currently use the existing Admin push service. Before enabling worker-scoped DB contexts, push enqueue must remain a separately authorized request-side operation and push delivery must run with its own narrowly scoped identity. The review, trial, announcement, platform-alert and webhook workers also need actual per-table/per-column production-schema allowlists and positive/negative integration tests against those exact objects, not only abstract fixture resources.

The current webhook claim/retry protocol is covered by unit tests, but a multi-process PostgreSQL concurrency test should still prove that two database sessions cannot claim and send the same delivery. The stale SENDING recovery window and retry behavior also need tests using real transaction timing.

No production grants, policies, keys, database writes, Render environment changes, merges or deployments were made by this work.


### Worker responsibility separation update (2027-01-01)

- `scheduler.js` now runs review synchronization only. The platform trial-ending push scan has its own `platform-trial-alert-scheduler.js` entry point, started separately from `server (1).js` with the same configured review-sync interval. This prevents the review worker from inheriting the platform trial scan's subscription/business reads.
- The disposable RLS fixture now includes a third worker identity, `platform_trial_alert`, pinned to the database-owned `PlatformTrialAlertScan` scope. Its proof resource grants SELECT only; the integration test verifies it cannot read the trial-reminder or announcement resources and cannot INSERT into its own resource.
- The webhook timer/loop has been extracted from `admin-management.js` into `admin-webhook-worker.js`. It now guards overlapping in-process runs, atomically claims due deliveries with `FOR UPDATE OF d SKIP LOCKED`, recovers stale `SENDING` rows after five minutes, and moves deliveries to `GAVE_UP` after eight attempts. Its push enqueue and delivery callbacks are explicit injectable boundaries.
- Added unit tests cover webhook claim/recovery/retry/overlap behavior and platform trial alert event selection. The Admin push notification test now follows the extracted worker source. Missing Admin push configuration helper exports were restored, and a module-import test checks that Admin management can load its push and webhook dependencies.

The disposable PostgreSQL run `53088792856` passed the expanded signed RLS identity integration, including the third worker scope. The same run passed trial reminder, announcement publisher, webhook worker, platform trial alert, and Admin push notification test suites.

#### Still not ready for worker identity activation

These are source/test preparation changes only. The active schedulers still receive the shared Prisma client; they do not yet create and run inside their own short-lived signed worker assertions. The webhook worker's default push callbacks still use the shared client, so the enqueue and delivery contexts must be separated before a worker assertion is applied. The platform trial alert scan similarly needs an explicit trusted push-enqueue handoff. Review synchronization still needs its nested Google token/Review/Notification operations fully mapped and isolated. Cross-process PostgreSQL concurrency tests and the announcement expiry/idempotency race tests also remain required.

No production database, secret, environment setting, merge, or deployment was changed. All runtime code changes described here remain on the isolated preparation branch only.


### Admin push delivery isolation tranche (2027-01-01)

The Admin push path has now been split into separate capabilities:

- `queueAdminPushEvent()` is request-side enqueue only. It validates eligible recipients using active `AdminAccess` rows and enabled push subscriptions, then inserts deduplicated `AdminPushDelivery` outbox rows. It no longer sends pushes inline.
- `admin-push-worker.js` owns delivery passes and delegates only to `dispatchAdminPushQueue()`. The dispatch operation claims due outbox rows, sends Web Push, updates retry/acceptance state, and removes only expired subscriptions after provider 404/410.
- `admin-management.js` starts the dedicated delivery timer separately from the webhook worker.
- The webhook worker no longer dispatches the Admin push queue; it only uses the request-side enqueue handoff for a first-failure alert. The dedicated push delivery timer sends that outbox event.

The disposable RLS fixture now also has an `admin_push_delivery` worker identity with the `AdminPushDelivery` scope. Its table/action fixture allows reading/updating its own delivery rows and scoped subscription cleanup, but denies creating arbitrary delivery rows, deleting delivery history, editing subscription endpoints, and deleting another worker's subscription. It cannot read AdminAccess, invitation, customer, or order data through the existing worker-denial checks.

This is still a fixture-level action proof, not a production grant/policy plan. The actual production table/column matrix must be verified against the schema and all helper call paths before worker assertions are wired into runtime. The dedicated push worker currently receives the shared Prisma client; its signed worker context has not been activated.

The Admin push delivery worker tests cover delegation and overlapping-pass prevention. The updated disposable PostgreSQL identity test and complete Admin security workflow must pass on the latest commit before this tranche is treated as verified.


The Admin push delivery fixture has since been tightened to column-level privileges: it may read only delivery identity/transport/payload/attempt fields and update only delivery status, attempts, error, accepted/retry timestamps. It cannot rewrite recipient or payload columns, insert arbitrary outbox rows, or delete delivery history. Push subscription configuration is not enumerable or editable by this worker; it receives only a row-scoped DELETE capability for an expired endpoint after provider 404/410. The latest disposable PostgreSQL run is being checked against these stricter boundaries.


### Admin push RLS fixture verification (2027-01-01)

The disposable push-subscription fixture now includes a row-scoped SELECT policy for the worker's identity columns only (`id`, `worker_name`) plus DELETE. This is needed because PostgreSQL applies SELECT visibility to rows being deleted when the statement filters by a row key. The worker still has no SELECT privilege on the endpoint column and no UPDATE privilege on subscription configuration. The integration test verifies that selecting endpoint configuration is denied, own-row cleanup succeeds, and a different worker's row remains invisible and cannot be deleted.

The complete Admin security workflow passed on commit `c5bebbf94a12721cdc5811280be5ed462044524b` (run `53089846701`, 2027-01-01). Successful steps included dependency vulnerability audits, JavaScript syntax, Prisma schema validation, disposable SQL migrations, signed worker assertion contract, signed RLS identity integration, two-business tenant isolation, trial reminders, announcement publisher, webhook worker, Admin push worker/notification, Admin access, password recovery/invitation, RBAC, public route registration, tenant authorization, and security/error-page tests.

A read-only audit of every asset in the explicit `PUBLIC_FRONTEND_ASSETS` allowlist found no matches for common backend-secret patterns such as Supabase secret/service-role keys, database URLs, VAPID private keys, Resend API keys, OpenAI API keys, private-key PEM headers, or common live secret prefixes. This is a pattern-based source audit, not a credential-scanning service or proof that no secret has ever been committed. The static-serving tests also deny backend modules, schema/project files, dotfiles, and path-traversal attempts.

This successful run verifies the disposable test harness and current source tests only. It does not activate request or worker assertions, apply production RLS policies/grants, configure signing keys, validate production runtime roles, run a production backup/restore drill, or authorize deployment.

### Source-derived worker database operation matrix (2027-01-01)

The following is a source-derived candidate matrix from the current Prisma schema and worker call paths. It is an audit target, not an executable grant script. The exact SQL columns, relation joins, policy predicates, and nested helper operations must be validated against generated SQL and disposable tests before use.

| Worker | Read candidates | Write candidates | Explicit exclusions / unresolved points |
| --- | --- | --- | --- |
| `trial_reminder` | `Subscription` trial status/businessId/trialEndsAt; related `Business` and OWNER `BusinessMember` user IDs | Insert one `TrialReminderDelivery` claim per business/reminder key; insert `Notification` rows for deduplicated owner recipients | No AdminAccess, invitations, subscription changes, payment, customer, order, or arbitrary notification update/delete. Claim and notification insert must remain atomic. |
| `announcement_publisher` | `AdminAnnouncement` publication fields; `Business` id/type; related `Subscription` status/currentPeriodEnd/trialEndsAt; `PlanRequest` businessId/isCustom/status; OWNER `BusinessMember` user IDs; existing `Notification` type/userId/businessId for dedupe | Update only announcement status/publishedAt/updatedAt; insert deduplicated `Notification` rows | No announcement creation/edit/delete, AdminAccess, subscription/payment mutation, or tenant operational data. Expiry update currently runs separately and needs a race/transaction decision. |
| `platform_trial_alert` | `Subscription` businessId/status/trialEndsAt and related `Business` name | None in its scan identity | Push enqueue must be a separately authorized handoff; do not grant this read-only scanner AdminPushDelivery insert or AdminPushSubscription access. |
| `admin_webhook` | Enabled `AdminWebhookEndpoint` id/url/secret/lastEventAt; `AuditLog` event fields; due `AdminWebhookDelivery` and enabled endpoint fields for claim | Insert deduplicated webhook delivery rows; update endpoint cursor; update delivery status/attempts/response/error/retry/delivered timestamps | No endpoint creation/edit/delete or secret rotation. First-failure push enqueue must use a separate trusted handoff. Multi-process claim test remains required. |
| `admin_push_delivery` | Due `AdminPushDelivery` id/userId/endpoint/keys/payload/attempts; row state needed for stale-claim recovery | Update only delivery state/attempt/error/accepted/retry timestamps; clean up an expired subscription after provider 404/410 | No AdminAccess recipient selection, outbox insert, payload/recipient rewrite, delivery-history delete, or subscription endpoint/key edits. Production row-scoped expired-subscription deletion policy is still unresolved because the current code deletes by endpoint. |
| `review_sync` | `Location` mapping/business/name fields; `GoogleConnection` token/expiry/account fields; matching `Review` rows; business owner/member recipients | Refresh `GoogleConnection` accessTokenEnc/expiresAt; create/update `Review`; update `Location.lastReviewSyncAt`; insert `ReviewSyncLog`; insert owner `Notification` rows | Must preserve business/location relationship checks. Nested Google token refresh and review helpers need exact column/row policies. Push enqueue is a separate handoff, not part of the review worker grant. |

#### Important production-policy design notes

- Prisma relation includes and filters can generate joins against related models. The matrix above must be confirmed from query logs or generated SQL; do not assume that model-level `select` declarations alone are the complete permission set.
- The push worker's expired-subscription cleanup currently deletes by endpoint. A safe production policy must ensure it can act only on the exact subscription associated with a delivery that has just become EXPIRED; a broad SELECT policy over all subscription endpoints would expose endpoint configuration. Prefer a narrowly scoped database function or a row-key-based cleanup design, and test it with multiple workers before enabling runtime assertions.
- Webhook endpoint secrets are read by the delivery worker to sign outbound payloads. They must never be returned to Admin UI routes or granted to unrelated workers. The webhook worker may update only the endpoint cursor, not endpoint URL/secret/enabled configuration.
- The platform trial scan and webhook failure alert both need a push-enqueue handoff. Their worker principals must not inherit the Admin push request-side recipient-selection permissions.
- Review sync reads encrypted Google tokens and updates refreshed token material. Keep that capability separate from ordinary business-user review routes and validate that each GoogleConnection row is tied to the same business/location relationship.
- No worker should receive broad table-level UPDATE where a column-level update list is possible. No worker should receive access to orders, customers, payment submissions, UPI settings, Admin invitations, or Admin role/permission mutation.

The next implementation tranche is to prove webhook delivery claiming across two independent database sessions, decide and test the safe push subscription cleanup mechanism, and complete the review/announcement relation query audit. Runtime worker assertions remain disabled until the production table/action policies and per-worker integration suite pass.

### Webhook cross-session claim verification (2027-01-01)

A disposable PostgreSQL integration case now runs two separate interactive transactions under the same signed webhook worker identity. The first transaction claims and holds a pending delivery row; the second transaction attempts the same `FOR UPDATE SKIP LOCKED` claim while the first lock remains open. The second transaction receives no row, while the first retains the single claim. The fixture applies worker-name and scope RLS checks and column-limited SELECT/UPDATE grants.

The full Admin security workflow passed this case on commit `e93fc8b79f3626957e18baf25e851f53246e1143` (run `53090077578`, 2027-01-01). The follow-up commit adds guaranteed lock release in the test's `finally` block and is being rechecked.

This proves the PostgreSQL row-lock behavior in the disposable fixture; it does not yet prove the complete production `AdminWebhookDelivery` and `AdminWebhookEndpoint` policy set or the production worker's exact SQL privileges.


### Production Supabase recheck (2027-01-01)

Read-only inspection of production project `isfgwajauzsosgzovuew` reconfirmed:

- 46 public tables; all 46 have RLS enabled.
- 0 policies exist across those 46 tables; 0 tables have FORCE ROW LEVEL SECURITY.
- The role `repute_app_runtime` does not exist in the production database.
- `service_role` has SELECT/INSERT/UPDATE/DELETE and other table privileges on all 46 public tables and has `BYPASSRLS`; `anon` and `authenticated` have no direct public-table grants in the inspected grant summary.
- The inspection connection reports `current_user=postgres` with `rolbypassrls=true`; this does not establish which database role the Render app uses. No active Render application connection was observed in the earlier session inspection.
- The separate Supabase testing project `kteoyixrmhdbjepixeyp` is currently `INACTIVE`; its security/performance/health checks are unavailable while paused.

These facts block safe production RLS activation. Before any production policy or worker assertion can be enabled, the actual Render connection role must be established, a dedicated restricted runtime role and least-privilege grants must be designed and validated in an active isolated environment, and the existing service-role connection path must be replaced or otherwise proven not to bypass the intended policies. Do not create the runtime role, change grants, wake the test project, apply policies, or modify production settings as part of this read-only check.

Supabase's current production issue report also shows eight unindexed foreign keys and eight unused indexes at informational severity. These are recorded as a separate performance review, not mixed into the security rollout.


### Render runtime configuration recheck (2027-01-01)

Read-only Render inspection (environment variable names only; no values were read) shows:

- Production service `reputetechs.in` remains on branch `main`, auto-deploy on commit, not suspended. Its environment variable names do not include `RLS_REQUEST_CONTEXT_ENABLED`, `RLS_IDENTITY_HMAC_KEY`, or any `RLS_WORKER_*` signing configuration.
- Testing web service `reputetech-admin-testing` remains on branch `feature/admin-account-recovery`, auto-deploy disabled, not suspended. Its environment variable names also do not include request/worker RLS signing configuration.
- The active development branch `feature/rls-rollout-preparation` is not the branch configured on either Render service.

Therefore the worker separation and fixture changes in this branch are not deployed to either Render service, and signed request/worker identity contexts remain disabled. No environment values were accessed or changed, and no deployment was triggered.


### Phase 1 security readiness snapshot (2027-01-01)

| Area | Current status | Remaining work |
| --- | --- | --- |
| Baseline security hardening | Earlier hardening was deployed in December; current branch CI still verifies CORS, rate limits, proxy handling, cookies, and error handling | Recheck the live production response headers and auth behavior after the final approved release |
| Dependency audit | Latest successful Admin security workflow reports 0 vulnerabilities in both full and production-only npm audits | Continue checking on dependency changes |
| Browser asset exposure | All explicitly approved browser assets were pattern-audited; backend modules and dotfiles are excluded by static allowlist tests | Run a dedicated credential-history scanner before any release; the source pattern audit is not a substitute |
| Admin recovery email | Recovery code and tests exist; Render environment-variable names do not currently include `RESEND_API_KEY`, `RESEND_FROM`, or `RESEND_REPLY_TO` on production or testing | Configure Resend only after the sender/domain and secret are supplied through the Render dashboard; verify real email delivery and single-use expiry in testing |
| Two-factor authentication | Intentionally paused per the product decision; no reactivation attempted | Keep paused until a separate approved 2FA implementation decision |
| RLS / worker isolation | Identity verification and worker-specific action boundaries are tested in disposable PostgreSQL; webhook cross-session claim behavior has a passing test | Production has 46 RLS-enabled tables with no policies and no restricted runtime role. Build/test the full table-policy set, verify the actual Render DB role, and plan a staged rollout |
| Backup and recovery | Production Supabase Free project has no automatic backup entitlement noted in the earlier plan; no verified offsite dump or restore drill is recorded | Create an encrypted offsite logical backup process and restore into an isolated project/database; validate storage objects separately |
| Live test environment | Render testing service exists with auto-deploy disabled; its linked Supabase testing project is currently inactive | Do not wake it automatically. Decide whether to resume it for end-to-end testing, or keep using disposable CI PostgreSQL until approval |
| Legal compliance | Not started; intentionally scheduled for Phase 2 | Draft and review Privacy Policy and Terms & Conditions, then integrate and verify their public routes and acceptance flow |

The Phase 1 security foundation is not complete. In particular, production RLS, restricted runtime-role migration, backup/restore evidence, and real recovery-email delivery remain blockers. Phase 2 legal pages remain planned and have not been forgotten. No production deployment or database/security configuration change is authorized by this status snapshot.


### Expired Admin push subscription policy proof (2027-01-01)

The disposable fixture now models expired-subscription cleanup without granting the push worker general endpoint enumeration:

- The worker has a separate signed `AdminPushSubscriptionCleanup` scope in addition to `AdminPushDelivery`.
- The subscription SELECT and DELETE policies expose an endpoint only when the same worker can see a matching delivery row marked `EXPIRED`.
- The worker has no UPDATE privilege on subscription configuration. Before any delivery is marked EXPIRED, its SELECT of subscription endpoints returns no rows. After its own delivery is marked EXPIRED, only that matching endpoint becomes visible and deletable. A different worker's subscription remains invisible and undeletable.
- The policy's subquery reads only delivery identity/status fields granted to the push worker.

The full Admin security workflow passed this stricter fixture and the complete test suite on commit `a96055509460fef2eb9770a690d413e952cce8b9` (run `53090448099`, 2027-01-01).

This is now a tested policy pattern for the eventual production migration, not a live production policy. The production implementation must use the real `AdminPushDelivery` and `AdminPushSubscription` tables, verify exact SQL and RLS behavior with the actual runtime role, and be deployed only after the complete RLS rollout is reviewed and explicitly approved.


### Latest validation after scoped cleanup refinement (2027-01-01)

The complete Admin security workflow passed on commit `a96055509460fef2eb9770a690d413e952cce8b9` (run `53090448099`). This run includes the webhook two-session SKIP LOCKED integration proof, the push expired-endpoint row policy fixture, the full dependency audits, and all Admin/tenant/public-route regression suites. The dependency audit reported zero vulnerabilities for both the full dependency tree and production dependencies.

The later documentation-only commits are separately checked by the same push workflow. No production service or Supabase project was changed.


### Production-shaped Admin webhook RLS proof (2027-01-01)

The disposable RLS integration suite now applies worker-scoped policies and column grants to the real migration-created `AdminWebhookEndpoint` and `AdminWebhookDelivery` tables, plus the actual `AuditLog` shape. It verifies that:

- The webhook worker can read endpoint URL/secret for delivery and update only the endpoint cursor timestamps; it cannot change endpoint URL or secret.
- It can read audit event fields but cannot create or forge audit events.
- It can read and claim webhook delivery rows and update delivery state/retry fields, without rewriting the event payload or deleting delivery history.
- Two independent transactions execute the production-shaped `FOR UPDATE OF d SKIP LOCKED` claim query while the first lock is held; only the first receives the delivery row.

The disposable fixture creates `AuditLog` because the live production table and Prisma model exist, but the current checked-in migration chain and migration-base fixture do not create it. That is a schema-ownership alignment gap to resolve before a clean-from-zero migration rollout; the fixture-only table is not a production migration.

The full Admin security workflow passed on commit `b90a1c817777514d8d7851fccc88a4b129b0a94f` (run `53090915983`, 2027-01-01), including the actual webhook table policy proof and the prior actual Admin push table policy proof. Production policies and grants remain unchanged.


### Review sync least-privilege worker proof (2027-01-01)

The review sync scheduler now requests only the fields its job uses:

- Locations: id, businessId, name, Google location/account IDs; no full Business relation.
- Google connections: id, encrypted access/refresh tokens and expiry only. The user-level fallback now resolves matching member user IDs through a narrow BusinessMember query instead of traversing the full User relation.
- Business members: userId only for notification recipients.
- Review deduplication: id only, rather than full review/customer-facing content.

The disposable RLS fixture now applies worker-specific policies and column grants to production-shaped `Location`, `GoogleConnection`, `Review`, `ReviewSyncLog`, `BusinessMember`, and `Notification` tables. Tests verify that only linked Google locations are visible, token refresh and sync timestamp updates are allowed, Google connection ownership and location tenant relationships cannot be rewritten, review rows must match their location's business, review reply publication state cannot be changed by the sync worker, sync logs must match the location business, and notifications can be inserted only for members of the matching business. The worker cannot read notification contents after insertion, and the platform trial worker cannot read Google connection credentials.

The full Admin security workflow passed on commit `5206918b5ee44bbe16e87b9b63d180572d2cbd1e` (run `53091561345`, 2027-01-01), including the review sync scheduler query tests and the signed RLS integration proof.

These are disposable policy tests and query-shape improvements only. The review sync scheduler still uses the shared Prisma runtime and has not been given a signed worker assertion in production. The review worker's push-enqueue callback remains a separate trusted handoff that must be isolated before runtime worker identity activation.


### Trial reminder least-privilege worker proof (2027-01-01)

The trial reminder scheduler now selects only subscription businessId/trialEndsAt and batches owner recipient IDs through a narrow BusinessMember query. It no longer fetches full Business/member relations. The delivery claim and Notification createMany remain inside the same transaction, preserving the idempotency/atomicity requirement.

The disposable RLS integration fixture now tests the real `Subscription`, `BusinessMember`, `TrialReminderDelivery`, and `Notification` table shapes. It proves the trial worker can read only eligible TRIAL subscriptions and OWNER recipient IDs, claim a reminder once per business/reminder key, and insert a notification only for the matching business owner. It cannot claim for a business without an eligible trial subscription, notify staff/non-members, read notification contents, or change subscription status.

The full Admin security workflow passed this proof on commit `ea6d036f5fc80a5d9f319de0ba2e54001fe83ada` (run `53091843273`, 2027-01-01). The review sync query minimization and fallback tests also pass in the same workflow.

This remains disposable fixture verification. The trial reminder worker still runs with the shared Prisma client in the app runtime; no signed worker assertion or production RLS policy was activated.


### Announcement publisher least-privilege worker proof (2027-01-01)

The announcement publisher's row-lock query now selects only the announcement fields needed to publish and deduplicate notifications, rather than `SELECT *`. The disposable RLS fixture grants the announcement worker read access only to the audience-selection fields it needs across Business, Subscription, PlanRequest and owner BusinessMember rows. It can read only announcement notification identifiers/recipient relationship fields and create announcement notifications for matching business owners. It cannot edit announcement content, create or delete announcements, mutate subscriptions or plan requests, or read unrelated notification types.

The integration test verifies scheduled announcement lookup, the permitted publication-state update, audience lookup columns, owner-only recipient targeting, notification idempotency visibility and denial of unrelated notification reads/writes. The complete Admin security workflow passed on commit `0b5578b96ee82ce0c6d6eee16edcae3a7657f5bd` (run `53092395517`, 2027-01-01), including signed RLS identity, Admin RBAC, public order route registration, tenant authorization, authentication feedback, and security/error-page checks.

This is still disposable fixture proof and query-shape preparation. The announcement scheduler has not been switched to a signed worker assertion in the application runtime, and no production RLS policy or database grant has been activated.


### Admin webhook and push worker isolation proof (2027-01-01)

The webhook worker's audit-log query now selects only the seven fields serialized into its outbound event. The disposable RLS fixture restricts the webhook worker to enabled endpoints and deliveries attached to enabled endpoints. It may read endpoint signing secrets only for enabled endpoints, advance the event cursor, queue delivery rows, claim due deliveries with `FOR UPDATE SKIP LOCKED`, and update delivery retry/result state. It cannot rotate endpoint secrets, change endpoint URLs, forge audit events, or inspect disabled endpoint secrets/deliveries.

The push delivery worker is separately constrained to the delivery outbox and expiry cleanup for the exact subscription endpoint attached to an expired delivery. It cannot create outbox rows, rewrite recipients/payloads, delete delivery history, enumerate active subscriptions, or edit subscription configuration. Cross-worker tests verify the webhook worker cannot use push subscription or delivery tables, and the push worker cannot inspect webhook endpoints, webhook delivery history, or audit events.

The webhook worker's push-failure notification callback is now an explicit injected dependency rather than an implicit import/default. The current application startup still injects the existing request-side queue function using the shared Prisma client. Before signed worker assertions are enabled at runtime, this handoff must be replaced with a separately authorized push-enqueue context; otherwise the webhook worker's scope correctly cannot enqueue push delivery rows. The worker timers are also still started with the shared Prisma client. These runtime integration gaps remain deliberate blockers, not completed production isolation.

The complete Admin security workflow passed on commit `bba6aa7644023c1d839123448fdbb3f7cbb90424` (run `53092906724`, 2027-01-01), including disposable signed-RLS integration, tenant isolation, Admin RBAC, public order route registration, authentication feedback, and security/error-page checks.

All worker policies described here remain test-fixture-only. No production RLS policies, grants, signing keys, migrations, Render environment changes, merges, or deployments were made.


### Opt-in runtime worker identity integration and push enqueue boundary (2027-01-01)

The application now has a shared `worker-db-context.js` runner. When `RLS_WORKER_CONTEXT_ENABLED=true`, each background pass receives a short-lived signed assertion with a dedicated worker name, scope allowlist, key ID, and 45-second lifetime. When the flag is unset or false, the runner is a no-op and preserves the existing runtime behavior.

Worker identity mappings and environment variable names:

- `trial_reminder`: `RLS_WORKER_TRIAL_REMINDER_HMAC_KEY`, `RLS_WORKER_TRIAL_REMINDER_KEY_ID`, scope `TrialReminderDelivery`.
- `review_sync`: `RLS_WORKER_REVIEW_SYNC_HMAC_KEY`, `RLS_WORKER_REVIEW_SYNC_KEY_ID`, scope `ReviewSync`.
- `announcement_publisher`: `RLS_WORKER_ANNOUNCEMENT_PUBLISHER_HMAC_KEY`, `RLS_WORKER_ANNOUNCEMENT_PUBLISHER_KEY_ID`, scope `AdminAnnouncement`.
- `admin_webhook`: `RLS_WORKER_ADMIN_WEBHOOK_HMAC_KEY`, `RLS_WORKER_ADMIN_WEBHOOK_KEY_ID`, scope `AdminWebhookDelivery`.
- `admin_push_delivery`: `RLS_WORKER_ADMIN_PUSH_DELIVERY_HMAC_KEY`, `RLS_WORKER_ADMIN_PUSH_DELIVERY_KEY_ID`, scopes `AdminPushDelivery` and `AdminPushSubscriptionCleanup`.
- `admin_push_enqueue`: `RLS_WORKER_ADMIN_PUSH_ENQUEUE_HMAC_KEY`, `RLS_WORKER_ADMIN_PUSH_ENQUEUE_KEY_ID`, scope `AdminPushEnqueue`.
- `platform_trial_alert`: `RLS_WORKER_PLATFORM_TRIAL_ALERT_HMAC_KEY`, `RLS_WORKER_PLATFORM_TRIAL_ALERT_KEY_ID`, scope `PlatformTrialAlertScan`.

The runner is integrated into webhook delivery, push delivery, review sync, trial reminder delivery, scheduled announcement publication, and platform trial alert scanning. Background push events from webhook, review sync, and platform trial alerts now enter through a nested `admin_push_enqueue` context. Its disposable RLS policy can read only active Admin recipients and enabled push subscriptions, insert outbox rows only for those exact recipient/endpoint/key combinations, and cannot read delivery history or mutate subscriptions. The push delivery worker remains the only worker that claims and updates delivery rows. Queue idempotency remains protected by the unique eventKey/endpoint constraint; duplicate unique-key errors are handled as already-enqueued events rather than relying on an RLS-incompatible conflict read.

The platform trial alert scan is read-only and sees only trial subscriptions ending within 24 hours and their business names. Trial reminder visibility is narrowed to the actual reminder dates (D4, D2, D1, D0, and expired) using the India-local calendar day calculation, with recipient IDs limited to owners and notification inserts checked against the same due subscription. Scheduled announcement publication now runs under the announcement worker identity after Admin authorization. The ordinary business `/api/notifications` read no longer triggers platform-wide announcement publication; the background scheduler owns that task.

Startup now fails closed if worker RLS is enabled without request RLS, a restricted runtime database role, or all seven per-worker secrets/key IDs. The runtime role check rejects superusers, `BYPASSRLS` roles, and roles that own public tables. All flags remain opt-in and unset in the current deployment.

The complete Admin security workflow passed on commit `333f37788fa0cf46d001745210bb89714515c757` (run `53095203488`, 2027-01-01). This included signed worker assertions, worker-context startup validation, the expanded disposable RLS integration suite, tenant isolation, trial reminder, review sync, announcement, webhook, push delivery, platform trial alert, Admin push notification, Admin RBAC, auth/recovery, and security/error-page tests.

This is still a preparation and validation branch. The actual production worker registry/functions/policies have not been migrated or activated; production database grants, policies, keys, Render environment, merge, and deployment remain untouched. Before enabling either RLS flag, the production migration must be reviewed and applied with a dedicated restricted runtime role, per-worker secrets/key IDs must be installed, and the role/schema checks must be verified against the actual runtime connection. User-facing Admin table policies and full startup-chain coverage remain separate rollout gates.


### Production startup-chain ordering check (2027-01-01)

The production import-graph test now also verifies that the configured `production.js` → `bootstrap.js` → `server.js` → `server (1).js` path performs the restricted-role and worker-key preflight before importing `admin-management.js` (which starts Admin workers), installs request identity middleware before the business routes, registers the review/trial/announcement schedulers, and does not let the business `/api/notifications` route trigger global announcement publication. It also verifies the Admin announcement route and webhook push handoff use the scoped worker wrappers.

The startup-chain and full security workflow passed on commit `6bd899272c9c72e1d3658b9dbd604e2ba693d2a7` (run `53095391124`, 2027-01-01).

This is a static production import/order proof, not a live production-like HTTP boot against a restricted runtime role. The full live startup test still belongs after a disposable restricted-role migration is authored and reviewed. The separate legacy `bootstrap (1).js` path remains outside the configured production import graph and has not been deleted or modified.


### Browser asset, dependency, headers, and recovery audit (2027-01-01)

- The complete and production-only dependency audits in CI both reported zero vulnerabilities at the configured high-severity threshold. The workflow continues to run both checks on security changes.
- All 14 explicitly allowlisted browser assets were scanned for server-side secret environment names, private-key material, common live/test provider-key formats, and hard-coded JWTs. No matches were found. A regression test now scans the allowlist in CI.
- Helmet is enabled with its default security headers, but Content Security Policy remains explicitly disabled. The main HTML currently contains one inline script and 10 inline event handlers, and the startup enhancement layer injects additional same-origin scripts. A strict CSP cannot safely be switched on until those inline handlers/scripts are refactored or covered by a reviewed nonce/hash strategy. This remains an open hardening item; do not weaken CSP by simply adding broad unsafe-inline/unsafe-eval allowances.
- No database backup artifact or restore drill was performed. The current Supabase Free plan does not provide automatic backups. Before production RLS changes, create an encrypted offsite logical database dump, separately back up Supabase Storage object contents (database dumps do not include object bytes), restore both into the testing project, and verify schema, critical row counts, and application read/write paths. Record the restore result and retention owner.

The browser-asset audit and full Admin security workflow passed on commit `42bb6b76d691c3fd5f8c618b3005b2ba43b3c7cd` (run `53095625370`, 2027-01-01).


### Recovery runbook and legal-page sequencing

A separate operator runbook now exists at `docs/security/supabase-backup-and-restore-runbook.md`. It covers logical exports of application-owned schemas, separate Storage object exports, encryption/offsite handling, a testing-project restore drill, validation, and recovery ownership. It is documentation only; no production dump or restore was run.

The Terms & Conditions and Privacy Policy pages remain Phase 2 work. They are intentionally scheduled after the Phase 1 security foundation and its recovery/tenant-isolation gates are verified. Neither legal page is being treated as completed in this phase.


### Full model inventory checkpoint

The Prisma schema contains 46 application models. The initial ownership and worker-coverage matrix is recorded in `docs/security/rls-table-access-inventory.md`. It explicitly separates the seven worker identities from request-side Admin/owner/staff and public QR/order workflows. The 46-model matrix is not yet a completed per-route policy specification; the exact request query/column map and negative tests remain a rollout gate.


### Worker context handoff and invitation regression checkpoint (2027-01-01)

The platform trial alert scheduler now defaults to the dedicated `admin_push_enqueue` worker wrapper. This closes the remaining default-path gap where a platform-trial scan could otherwise attempt to insert push outbox rows under its read-only `PlatformTrialAlertScan` identity. Review-sync and webhook push alerts already use the same separately scoped enqueue handoff; request-originated Admin push events continue to use the request context.

The disposable integration suite was aligned with the current four-argument token-and-email invitation acceptance helper. It now keeps a separate pending invitation for the token-lookup proof and accounts for the pending Admin rows created by invitation acceptance. This removed stale assertions against the retired two-argument helper and corrected the expected Admin roster size.

The complete Admin security workflow passed on commit `bbb26e7970361f6cd560df3a21c758813a51e960` (run `53098929593`, 2027-01-01). The run passed both dependency audits, JavaScript syntax checks, Prisma schema validation, disposable SQL migrations, signed worker assertion and opt-in worker-context tests, signed RLS integration, tenant isolation, all seven worker suites, Admin access/RBAC/invitation/recovery tests, route registration, authentication feedback, and security/error-page checks.

This pass verifies the preparation branch only. Worker-context wrappers remain disabled unless the explicit RLS flags and all matching runtime credentials are configured. No production migration, grants, policies, signing keys, Render environment changes, merge, or deployment occurred.


### Admin route authorization and push request boundary (2027-01-01)

Added `docs/security/admin-route-permission-inventory.md` to distinguish generic route-map permissions from the explicit handler-level finance/subscription checks, and `docs/security/admin-route-data-surface-inventory.md` to map Admin route families to their data models and critical tenant relationships. Tests now assert that active Admin API routes have a server-side gate and that explicit finance/subscription endpoints retain their action-level permission checks.

Admin push request access is now split by actor: a signed Admin request can manage only its own push subscription; the push settings page obtains its latest delivery status through a restricted-owner helper returning only status, createdAt and lastError; all push outbox enqueue operations use the separate `admin_push_enqueue` service identity when RLS worker context is enabled. The disposable RLS tests cover own-row success, cross-Admin endpoint takeover denial, cross-Admin update/delete denial, delivery status isolation, and worker fan-out restrictions.

The complete security workflow passed on commit `8cad91c2ab3d7f99e6da731879ce8de4d5e1e8f4` (run `53099954163`), and the additional active-Admin check in the push-status helper-owner policy passed on commit `273db950a095b8d04b3255ba91a6e588e33bfe2d` (run `53100007788`). Documentation-only follow-up commits are also undergoing CI.

Phase 1 is still open. The Admin route model inventory is not yet an exact-column SQL grant/policy matrix, production request-side RLS has not been enabled, runtime signing keys and restricted DB role have not been provisioned, and no verified backup/restore drill exists. The Terms & Conditions and Privacy Policy pages remain Phase 2 after the security foundation. No production migration, grant, policy, credential, Render environment change, merge or deployment was performed.


### Permission-aware Admin settings and startup fail-closed checks (2027-01-01)

Added `private.current_admin_has_permission(TEXT)` to the disposable fixture. It requires a signed, active Admin identity, grants Super Admins the full permission check, and resolves ordinary Admin permissions only from their own AdminPermission rows. The AdminPlatformSetting table now has a Super Admin-only SELECT policy; direct runtime writes are not granted. The settings route uses `private.set_admin_platform_setting` only when request RLS is enabled and retains its existing application-guarded SQL path while RLS is disabled. The helper derives the audit actor from the signed identity, restricts keys to `platformName` and `platformTagline`, and enforces value lengths. The associated AuditLog insert policy permits only the matching signed actor and exact platform-settings event.

Admin push status reads now use a restricted helper only when request RLS is enabled; the pre-RLS path remains unchanged. Startup now requires request and worker RLS flags to be enabled together, checks the restricted runtime role and all required request/worker database helper functions before importing modules that start workers, and validates per-worker secrets. This makes incomplete RLS activation fail during startup rather than failing later on an API or scheduled job.

The complete Admin security workflow passed on commit `9628cb7dc2d45a6c0cb305037b7a567035ce2ec7` (run `53101690766`, 2027-01-01), including the new permission helper, platform settings/audit policy, request-side push subscription isolation, startup helper preflight tests, and route permission/gate tests.

Phase 1 remains incomplete. Request-side RLS policies/helpers are still needed for other Admin route families, especially webhook endpoint/delivery views and management, Admin alert-action roster/user relationships, and the broad tenant/billing/analytics/review/menu data surfaces. The exact-column and tenant-relationship matrix is not finished; production migrations/keys/restricted-role configuration have not been prepared or applied; backup/restore verification remains outstanding. Terms & Conditions and Privacy Policy remain Phase 2 after these security gates. No production migration, grant, policy, credential, Render environment change, merge or deployment was performed.


### Admin route permission inventory and RLS regression checkpoint (2027-01-01)

The Admin route permission inventory now distinguishes generic route-map gates from explicit handler-level payment/subscription checks and the Super Admin-only invitation/dangerous-action surfaces. Automated tests cover the delegated route map, the explicitly permission-gated finance/subscription handlers, and the server-side gate on every active Admin API route in the audited modules. The RLS integration fixture's AdminPermission visibility checks now use deterministic ordering and explicitly validate the active Admin roster available to the restricted helper owner (excluding inactive AdminAccess rows).

The complete Admin security workflow passed on commit `c2f9b499f8ac2776d8a3bedcd6bdff182a81b1ca` (run `53103692261`, 2027-01-01). This includes disposable PostgreSQL migrations, signed RLS identity integration, tenant isolation, all worker suites, Admin access/invitation/recovery/RBAC tests, route registration, and security/error-page checks.

The active production bootstrap still configures Helmet with `contentSecurityPolicy: false`; the other Helmet defaults are active, but CSP remains a deliberate follow-up requiring an inline-script/style and asset-origin inventory before enforcement. Phase 1 also remains open: request-side RLS is not yet complete for webhook/event-bus and broad tenant/billing/analytics/review/menu surfaces; production role/key/configuration and backup/restore verification remain outstanding. Terms & Conditions and Privacy Policy remain Phase 2. No production migration, grants, policies, keys, Render environment changes, merge, or deployment occurred.


### Restricted helper column grants and invitation cleanup boundary (2027-01-01)

The disposable fixture now limits the restricted helper owner's User SELECT access to `id`, `email`, and `name`, and AdminPermission SELECT access to `adminAccessId` and `permission`; table-wide SELECT is explicitly absent and tested. AdminPermission reads for ordinary signed requests remain self-scoped. Invitation acceptance receives a separate row-scoped permission visibility/deletion context tied to the exact pending AdminAccess ID resolved after token and email validation. A VOLATILE context reader prevents a cached policy expression from reusing a prior invitation's transaction-local target. The helper owner remains NOLOGIN with no role memberships, and tests verify that only the verified `accept_admin_invitation` SECURITY DEFINER helper contains the AdminPermission deletion operation.

The complete Admin security workflow passed on commit `6c5a17529be17838e789addb80cbea01453068fd` (run `53105428847`, 2027-01-01), including the revised invitation cleanup boundary, restricted column grants, signed RLS integration, worker suites, tenant isolation, Admin access and route tests, and security checks.

The initial CSP prerequisite inventory is now documented in `docs/security/csp-rollout-inventory.md`. CSP remains disabled until inline script/style cleanup and report-only validation. Phase 1 remains open for request-side RLS across webhook/event-bus and broad tenant/billing/analytics/review/menu data, production role/key/configuration, and verified backup/restore. Legal pages remain Phase 2. No production migration, grants, policies, keys, Render environment changes, merge or deployment occurred.


### Webhook event-bus summary request-RLS checkpoint (2027-01-01)

The Admin webhook event-bus GET route now has a dedicated guarded path through `private.get_admin_webhook_event_bus_summary()`. The helper rechecks `WEBHOOKS_VIEW` or `WEBHOOKS_MANAGE`, returns only the dashboard's summary fields, and uses column-limited helper-owner access to endpoint, delivery, audit and User data. The integration fixture verifies allowed Super Admin access, denial for an ordinary Admin without webhook permission, absence of endpoint secrets/delivery payloads/audit metadata, and denial of direct request-role endpoint reads.

The route is guarded by `RLS_WEBHOOK_SUMMARY_ENABLED`, not the general request-context flag. This is intentional: the helper and policies are currently in the disposable fixture only, and the production migration bundle has not been prepared or applied. Keep the flag off until the matching migration, runtime DB role and signing configuration are reviewed and explicitly approved.

The full Admin security workflow passed on commit `514466ee2a25c48f569f72d9922eb3cff6f95d48` (run `53105951051`, 2027-01-01), including the webhook summary RLS tests and all existing worker, tenant, Admin access, route and security checks. Production remains untouched; no migration, grant, policy, key, Render environment change, merge or deployment occurred.


### Webhook management helpers and guarded route integration (2027-01-01)

The webhook event-bus config, disable and test endpoints now have disposable RLS helper functions in addition to the read-only summary helper. Configuration requires `WEBHOOKS_MANAGE`, validates HTTPS, preserves an existing secret when the field is blank, and never returns a secret. The test route retrieves credentials only server-side and records only a validated `WEBHOOK_TEST` delivery with one attempt and a matching payload/audit ID. The helper owner has column-limited table access; the delivery insert policy rejects non-test events. Runtime branches are separately guarded by `RLS_WEBHOOK_SUMMARY_ENABLED` and `RLS_WEBHOOK_MANAGE_ENABLED`, both off until the matching migration bundle and restricted runtime identity are prepared.

The full Admin security workflow passed on commit `e27a9f9c0c2a2457804d322f10c67e6247adc9f5` (run `53106416217`, 2027-01-01), including the webhook read/config/disable/test helper tests, function ownership/search-path/PUBLIC-execute checks, worker suites, tenant isolation, Admin access and route checks. The subsequent documentation-only commit also passed CI (run `53106543251`). No production migration, grants, policies, keys, Render environment changes, merge or deployment occurred.


### Admin audit log request-RLS checkpoint (2027-01-01)

The Admin audit route now has a guarded path through `private.get_admin_audit_logs()`, which rechecks `AUDIT_LOGS_VIEW` and returns the latest 100 audit rows with actor display names. Direct request-role AuditLog reads remain blocked; the helper owner has column-limited access. The runtime path is separately gated by `RLS_ADMIN_AUDIT_ENABLED` and remains disabled until its matching migration bundle and restricted runtime role are ready.

The full Admin security workflow passed on commit `464eb3fe49245412ca360eae87907cb5e1c22ee0` (run `53106739441`, 2027-01-01), including the Admin audit helper integration tests and all prior webhook, worker, tenant-isolation, Admin access and route checks. No production migration, grant, policy, key, Render environment change, merge or deployment occurred.


### Admin tenant overview request-RLS checkpoint (2027-01-01)

The Admin Businesses list now has a guarded request-RLS path through `private.get_admin_businesses_overview()`. It checks `TENANTS_VIEW`/`TENANTS_MANAGE`, returns the dashboard's tenant list fields, and uses column-limited helper-owner reads across Business, BusinessMember, Subscription and PlanRequest. Existing business-member tenant policies remain separate; direct Admin request-role reads of Business are still denied. Runtime activation is gated by `RLS_ADMIN_TENANTS_LIST_ENABLED` and remains off until the matching production migration and restricted runtime identity are ready.

The full Admin security workflow passed on commit `e3cc0afaba7600981ce5165037ca417725beec54` (run `53107671742`, 2027-01-01), including tenant overview and existing trial/announcement worker isolation tests. No production migration, grant, policy, key, Render environment change, merge or deployment occurred.


### Admin plan catalogue request-RLS checkpoint (2027-01-01)

The Admin plan list now has a guarded path through `private.get_admin_plan_catalog()`. It rechecks `BILLING_TIERS_VIEW`/`BILLING_TIERS_MANAGE`, returns the existing `{plans,pending}` response shape, and uses column-limited helper-owner reads. The catalogue remains shared with business-side reads; those paths were not changed. Runtime activation is gated by `RLS_ADMIN_PLAN_CATALOG_ENABLED` and remains off until the matching migration bundle and restricted runtime identity are ready.

The full Admin security workflow passed on commit `dec6214451640108415378ca799d8cb756f62295` (run `53108083502`, 2027-01-01), including the Admin plan catalogue helper, tenant overview, audit, webhook, worker and existing Admin access tests. No production migration, grant, policy, key, Render environment change, merge or deployment occurred.


### Admin alert-action and platform-settings read request-RLS checkpoints (2027-01-01)

The Admin alert-action GET route now supports `private.get_admin_alert_actions()`, which rechecks `NOTIFICATIONS_VIEW` and returns the action state plus resolved actor display labels. The route retains the existing active-Admin roster helper and response shape. Its runtime path is gated by `RLS_ADMIN_ALERT_ACTIONS_ENABLED`. The platform-settings GET route now supports `private.get_admin_platform_settings()`, which rechecks `PLATFORM_SETTINGS_MANAGE` and returns only `platformName` and `platformTagline`; its runtime path is gated separately by `RLS_ADMIN_PLATFORM_SETTINGS_READ_ENABLED`. Both flags remain off until their matching production migration bundle and restricted runtime identity are prepared and approved.

Disposable PostgreSQL integration tests verify notification-view access and inactive-Admin denial for alert actions, plus Super Admin-only platform settings access and allowlisted keys. The full Admin security workflow passed on commit `a7f8503fe1b6b9d2fbed3df5de58aa0df0d08632` (run `53124512832`, 2027-01-01). The subsequent documentation commit `68615bf1abf02c21c2ddfe54150e3caec367f5e9` also passed CI (run `53124525277`). No production migration, grants, policies, keys, Render environment changes, merge or deployment occurred.

Phase 1 remains incomplete. Further request-side RLS coverage is still needed for tenant detail/export/mutations, billing/payment/refunds, analytics, orders, reviews, AI usage, business health, integrations, Google review sync, menus, notification/push operations, and remaining announcement management/history routes. CSP report-only validation, production restricted role/signing configuration, backup and restore verification are also outstanding. Privacy Policy and Terms & Conditions remain Phase 2.


### Admin tenant-detail request-RLS tranche (2027-01-01)

The Admin tenant-detail route now supports an opt-in `RLS_ADMIN_TENANT_DETAIL_ENABLED` path through `private.get_admin_business_detail(businessId)`. The helper independently checks `TENANTS_VIEW` / `TENANTS_MANAGE`, binds child reads to the requested tenant, and assembles the existing detail response from allowlisted Business, BusinessDetails, Location, BusinessMember/User, Subscription, PlanRequest, Customer, CustomerInteraction and Order columns. Child interaction visibility is derived through Customer, and customer order counts additionally require the Order business ID to match the requested tenant.

The helper, policies and column grants are currently in the disposable PostgreSQL fixture only. Tests now cover Super Admin and delegated tenant-view success, inactive Admin denial, missing-tenant handling, customer/order/revenue/plan/activity response shape, cross-tenant data exclusion, and direct request-role read denial. The route remains on its existing Prisma path unless the separate flag is explicitly enabled; the flag remains off. No production migration, DB role/grant/policy, signing key, Render setting, merge or deployment was changed.


### Restored testing Supabase catalog audit (2027-01-01)

The isolated testing project `reputetech-admin-testing` (ref `kteoyixrmhdbjepixeyp`, region `ap-south-1`) reached `ACTIVE_HEALTHY` after the previously accepted restore request. A read-only catalog audit was completed; no SQL writes, schema changes, grants, policies, or RLS toggles were applied.

Observed catalog:
- `list_tables` across all non-system schemas returned 80 tables across `auth`, `vault`, `storage`, `realtime`, `public`, and `supabase_migrations`.
- The `public` schema contains 38 tables. 37 have RLS disabled; only `AdminPasswordReset` has RLS enabled. No policies were returned from `pg_policies` for any schema.
- The public tables are owned by `postgres`; none has FORCE ROW LEVEL SECURITY enabled.
- Effective table privilege checks for `anon` and `authenticated` returned false for SELECT and INSERT on every public table checked. `service_role` has broad table privileges. Therefore the Supabase table-inspection advisory that labels all 37 RLS-disabled tables “fully exposed” is more severe than the observed current table ACLs support: RLS is disabled, which is a serious latent protection gap, but this audit did not find anon/authenticated direct table SELECT/INSERT grants. Recheck all operations and API paths before any exposure conclusion.
- The `private` schema does not exist. The custom roles `repute_app_runtime` and `rls_context_owner` are absent. No private-schema helper functions were found. The fixture-only SECURITY DEFINER helper design therefore cannot be enabled against this database yet.
- Migration history contains only `20261223133454_admin_password_recovery_tokens`. Its recorded SQL creates `AdminPasswordReset`, enables RLS and revokes all table privileges from `anon` and `authenticated`; no matching policy is present, consistent with the intended server-only access path.
- `BusinessMember.permissions` exists as non-null JSONB defaulting to `{}`; `Business.adminFeatureFlags` exists. This confirms those previously noted schema details.

Security decision:
- Keep all runtime RLS feature flags OFF. Do not run the generic “enable RLS on every table” remediation: enabling RLS without designed policies can block legitimate application access, while the current table ACL snapshot already denies anon/authenticated direct table access.
- Before any migration, map every application connection path and service identity, establish a least-privilege non-owner runtime role, define narrowly scoped policies or SECURITY DEFINER functions for each route family, and test real grants and tenant isolation. The existing export helper remains fixture-only and must be adapted to the actual schema only after the role and function ownership model is designed.
- This audit is for the testing project only. Production database, Render environment, runtime flags, merge and deployment remain untouched.


## Progress: live testing-project catalog recheck (2027-01-01)

The Supabase testing project `reputetech-admin-testing` (ref `kteoyixrmhdbjepixeyp`) returned `ACTIVE_HEALTHY`. Read-only catalog inspection was completed; no SQL writes or schema changes were made.

Verified catalog snapshot:

- The public schema contains 38 ordinary tables: 37 have RLS disabled and only `AdminPasswordReset` has RLS enabled.
- No RLS policies are currently defined in the public schema.
- The `private` schema does not exist.
- The intended `repute_app_runtime` and `rls_context_owner` roles are absent.
- Supabase's `service_role` has `BYPASSRLS`; it is not suitable as the restricted application runtime principal.
- The catalog reports zero direct table grants to `anon` and `authenticated`. This is a useful current grant observation, not proof that every API surface or privileged credential is safe.
- The catalog inspection found no private-schema helper functions.

The application uses custom `rp_session` cookie authentication and Prisma's `DATABASE_URL`, not Supabase Auth's `auth.uid()`. The repository's runtime guard `assertRestrictedRlsRuntimeRole` explicitly rejects a current database role that is superuser, has `BYPASSRLS`, or owns public tables. The actual Render testing service's current `DATABASE_URL` principal must be verified through a safe runtime diagnostic before role migration; do not infer it from the SQL inspection connection.

### Immediate role-design blockers

1. There is no private schema or restricted role pair to own/execute the signed-assertion helpers.
2. The service role bypasses RLS and must not be repurposed as the app runtime.
3. The application still has bootstrap/session lookup, system workers, public QR/order workflows, and some direct SQL paths that require explicit per-purpose grants and helpers.
4. Worker identity context is currently opt-in and defaults OFF; it must remain OFF until each worker's database scope and policies are installed and tested.
5. Request identity integration and worker identity integration must remain OFF until the actual runtime principal and transaction-pooling behavior are verified.

### Safety decision

Do not create roles, schemas, grants, policies, or helper functions in the testing project yet. First produce and test an exact role/privilege matrix against the repository's active Prisma operations and the existing disposable-PostgreSQL fixture. This read-only recheck supersedes earlier approximate table counts; the verified current public-table count is 38, not 80. Production remains out of scope.
