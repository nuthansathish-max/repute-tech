# RLS table and principal inventory

## Scope and status

The current Prisma schema contains 46 application models. This is an ownership and test-coverage inventory, not a grant/policy migration. No production RLS policy is implied by this document.

A policy is not considered complete until its exact SELECT/INSERT/UPDATE/DELETE columns, tenant relationship, and positive/negative tests are recorded. Worker policies do not replace request-side Admin, owner, staff, public QR, or customer policies.

## Model inventory

| Area | Models | Expected principals and policy focus | Status |
|---|---|---|---|
| Identity and tenancy | `Session`, `User`, `Business`, `BusinessMember`, `GoogleConnection`, `BusinessCategory`, `BusinessDetails` | Authentication/session lookup; own profile; tenant membership; owner/admin membership management; user-level Google connection relationship; business profile/category reads and writes. | Request-side policy map incomplete. Worker proofs cover selected GoogleConnection, Business, and BusinessMember operations only. |
| Business operations | `Location`, `Review`, `Menu`, `MenuItem`, `SmartQr`, `QrScan`, `Customer`, `CustomerInteraction`, `Consent`, `Campaign`, `WhatsAppConnection`, `CampaignMessage`, `Order`, `OrderItem` | Tenant membership and role checks; public QR/menu/checkout operations must use narrowly scoped public assertions; customer and campaign data must not cross businesses. | Disposable public QR/order and review-sync paths have partial proofs. Full owner/staff route coverage remains open. |
| Billing and subscriptions | `PlanRequest`, `PlanCatalog`, `Subscription`, `SubscriptionUpiSettings`, `SubscriptionPaymentSubmission` | Business-scoped request/payment reads and writes; Admin approval/activation; global plan catalogue read; subscription mutation restricted to authorized Admin actions. | Trial and announcement workers have read-only Subscription proofs; announcement reads PlanRequest. Full business/Admin billing request policies remain open. |
| Shared events | `AuditLog`, `Notification`, `ReviewSyncLog` | Audit writes tied to authenticated actors; notification reads limited to recipient; inserts validated against the matching business/member; review sync logs tied to the location's business. | Worker-specific proofs exist for webhook AuditLog reads, review/trial/announcement Notification operations, and ReviewSyncLog writes. User-facing policy map remains open. |
| Admin control plane | `AdminPasswordReset`, `AdminAccess`, `AdminPermission`, `AdminInvitation`, `AdminTwoFactor`, `AdminTwoFactorChallenge`, `AdminPushSubscription`, `AdminPushDelivery`, `AdminAnnouncement`, `AdminRecoveryRecord`, `AdminIncident`, `AdminDangerousAction`, `AdminWebhookEndpoint`, `AdminWebhookDelivery`, `AdminAlertAction`, `AdminPlatformSetting`, `TrialReminderDelivery` | Super Admin/Admin permission checks; recovery tokens and 2FA secrets must remain private; push/webhook outboxes split by enqueue and delivery workers; audit/incident/dangerous-action records are immutable or tightly controlled. | Partial worker proofs exist for push, webhook, announcement and trial reminder tables. Full Admin CRUD/permission matrix and user-side policies remain open. |

## Worker proof coverage

| Worker identity | Proven tables and actions in disposable PostgreSQL | Important exclusions |
|---|---|---|
| `review_sync` | GoogleConnection narrow token read/refresh; linked Location read/sync timestamp update; BusinessMember recipient IDs; Review dedupe/read, sync field update and insert; ReviewSyncLog insert; matching-member Notification insert. | Cannot change GoogleConnection owner, move Location/Review across businesses, publish review replies, read notification contents, or read platform push configuration. |
| `trial_reminder` | Due TRIAL Subscription IDs/dates; owner recipient IDs; idempotent TrialReminderDelivery claim; matching owner Notification insert. | Cannot mutate Subscription, notify staff/non-members, claim for a non-due trial, or read notification contents. |
| `announcement_publisher` | Scheduled AdminAnnouncement read and publication-state update; required Business/Subscription/PlanRequest/audience-owner reads; announcement notification idempotency/read and owner-only insert. | Cannot edit announcement content, create/delete announcements, mutate Subscription/PlanRequest, or create notifications for non-owners. |
| `admin_webhook` | Enabled webhook endpoint and signing-secret read; audit event read; delivery insert/claim/retry/result update. | Cannot read disabled endpoint secrets, inspect disabled deliveries, edit endpoint configuration, or enqueue push deliveries directly. |
| `admin_push_enqueue` | Active Admin recipient and enabled subscription reads; outbox insert only for the exact active-admin subscription endpoint and key material. | Cannot read delivery history, update/delete deliveries, modify subscriptions, enqueue for inactive Admins, or use disabled subscriptions. |
| `admin_push_delivery` | Delivery outbox claim/update and expired subscription cleanup. | Cannot enqueue new deliveries or inspect webhook endpoints, webhook delivery history, or audit events. |
| `platform_trial_alert` | Read-only Subscription scan for trials ending within 24 hours and corresponding Business names. | Cannot mutate subscriptions or directly access push tables; push fan-out uses the separate enqueue identity. |

## Request-side and public workflow gaps

The worker fixture is not a complete policy map for the 46 models. Before any production RLS activation, add a route/query inventory for:

1. Login, signup, session lookup/expiry/revocation, profile changes, forgot-password and Admin recovery.
2. Owner, Admin, Super Admin and staff reads/writes for every business-owned model.
3. Admin RBAC, invitation, 2FA, recovery, dangerous-action, incident, platform settings and billing approval routes.
4. Public QR scan, public menu, customer digest, checkout and the duplicate public-order route registration.
5. Google OAuth connection, review sync, reply draft/publish, notification and webhook/push flows.
6. Cross-tenant negative tests for every relationship-based read/write, not just top-level businessId filters.

For each query, record the exact selected columns, mutation columns, tenant join, actor role, and whether the route runs in request or worker context. Use the production import graph as the source of truth; keep the alternate `bootstrap (1).js` path separately documented until its operational use is confirmed.

## Rollout gate

This inventory is complete only when all 46 models have a reviewed access matrix, every active route/query is assigned to a principal, a disposable PostgreSQL test covers positive and negative cases, and a live startup test verifies the restricted runtime role. Production migration, grants, RLS activation, Render environment changes, merge and deployment remain separate explicit approval gates.


## Admin control-plane request-side matrix

This matrix is based on the active Admin route/source audit. Exact column grants and SQL policies still need disposable PostgreSQL proof.

| Model(s) | Request-side access boundary | Worker-side boundary / notes |
|---|---|---|
| `AdminAccess`, `AdminPermission` | Active Admin may read their own access/permission record. Super Admin may inspect and manage other Admin grants. Only Super Admin may grant/revoke permissions or alter role/active state. Never trust a submitted role or permission list without server-side catalog validation. | `admin_push_enqueue` has a narrow read-only view of active Admin recipient IDs and roles only. |
| `AdminInvitation` | Super Admin creates, resends, revokes, approves or rejects invitations. Public invite acceptance may read only a matching unexpired token hash and must consume it once; it cannot list invitations or change an existing Admin grant arbitrarily. | No background worker access. |
| `AdminTwoFactor`, `AdminTwoFactorChallenge` | If/when 2FA is re-enabled, a user may access only their own encrypted secret/challenges; challenge state is single-use and expiry-bound. Admin operators must not read another Admin's authenticator secret. | No worker access. The feature remains paused; do not enable policies or routes as a substitute for an explicit 2FA rollout. |
| `AdminPasswordReset` | Password reset is keyed by a one-time token hash and user relationship. The requester must not enumerate reset records or read token hashes; the matching reset operation may consume only its own unexpired record. | No worker access. Email delivery must not receive raw database credentials or reset-token hashes beyond the one intended link. |
| `AdminRecoveryRecord`, `AdminIncident` | Authorized Admins may read operational readiness/incident records. Writes must bind actor IDs to the current request identity; resolution fields must be set by the actor performing the resolution. Evidence references are metadata, not proof that a backup/restore actually succeeded. | No worker access. |
| `AdminDangerousAction` | Super Admin only. Request and approval must be separate actors; approval is fresh-password confirmed, phrase-confirmed, unexpired and state-conditional. Business deletion must remain in the existing guarded transaction. | No worker access. |
| `AdminPlatformSetting`, `AdminAlertAction` | Platform settings and global alert actions are Super Admin-only. Audit every mutation and keep read/write columns narrowly separated. | No worker access. |
| `AdminAnnouncement` | Admin route requires the matching announcement permission for create/edit/schedule/publish/cancel. Super Admin override remains explicit. Business users cannot trigger global publication through their own notification reads. | `announcement_publisher` can read scheduled content and update only publication state; it cannot create/edit/delete announcement content. |
| `AdminWebhookEndpoint`, `AdminWebhookDelivery` | Only authorized Admins may configure endpoint URLs/secrets or inspect delivery status. Never return signing secrets in browser responses. | `admin_webhook` reads enabled endpoint secrets and processes deliveries only for enabled endpoints. |
| `AdminPushSubscription` | An active Admin may create/update/delete only their own push subscription. Do not allow an Admin to register an endpoint for another user's account. | `admin_push_enqueue` reads enabled subscriptions for active Admins; `admin_push_delivery` processes delivery rows and expired subscription cleanup. |
| `AdminPushDelivery` | No ordinary Admin or business user should read/modify the delivery outbox. | `admin_push_enqueue` may insert rows only for exact active-Admin subscription tuples; `admin_push_delivery` claims and updates delivery state. Neither worker receives the other's full permissions. |
| `TrialReminderDelivery` | No request-side CRUD. | `trial_reminder` claims one reminder per business/key only when the trial is due. |

## Raw SQL modules requiring explicit request policy mapping

The current source audit found raw SQL access to these Admin tables:

- `admin-access.js`: `AdminAccess`, `AdminPermission`.
- `admin-invitations.js`: `AdminInvitation`, `AdminAccess`, `AdminPermission`, `User`.
- `admin-two-factor.js`: `AdminTwoFactor`, `AdminTwoFactorChallenge`, `AdminAccess`.
- `admin-dangerous-actions.js`: `AdminDangerousAction`, `AdminIncident`, `AdminRecoveryRecord`, plus tenant/business records in the guarded deletion transaction.
- `admin-management.js`: `AdminAccess`, `AdminAlertAction`, `AdminAnnouncement`, `AdminPlatformSetting`, `AdminPushDelivery`, `AdminPushSubscription`, `AdminWebhookDelivery`, `AdminWebhookEndpoint`, and business, billing, review, order, notification and user tables.
- `admin-push.js` and `admin-webhook-worker.js`: their respective outbox/configuration tables.

Do not infer request-side policy coverage from worker proofs. The Admin route map must specify the permission key for every handler and the exact user/tenant relationship for each SQL statement before a production migration is prepared.


## Admin route permission cross-reference

The current Admin endpoint permission gate is enumerated in `docs/security/admin-route-permission-inventory.md`, including explicitly delegated route patterns, Super Admin-only fallback routes, invitation/2FA/dangerous-action gates, and remaining request-side RLS requirements. This is a source-level authorization inventory only; it does not establish exact SQL column grants, tenant relationship policies, or disposable positive/negative test coverage for every route.

The route-family model/table inventory is recorded in `docs/security/admin-route-data-surface-inventory.md`. It is a source-derived guide only; exact columns and tenant relationship policies still require individual review and disposable tests.


## Admin push request self-scope proof (2027-01-01)

The disposable fixture now covers both worker and request identities for Admin push tables. Active Admin request sessions can select, insert, update and delete only their own `AdminPushSubscription` rows; an `ON CONFLICT(endpoint) DO UPDATE` cannot take over another Admin's endpoint. Request sessions do not receive a direct row policy for `AdminPushDelivery`; the push-settings endpoint calls `private.get_own_admin_push_delivery_status()`, a restricted-owner SECURITY DEFINER helper that returns only status, createdAt and lastError for the signed-in active Admin. The helper has a fixed search path, PUBLIC execute revoked, and a row policy limited to the current request user.

All Admin push outbox enqueue operations now use the `admin_push_enqueue` service identity when the worker-context flag is enabled. The worker can select only enabled subscriptions for active AdminAccess rows and insert only matching PENDING deliveries; it cannot read delivery history or update/delete deliveries. The delivery worker retains its separate claim/update/expired-subscription-cleanup scope.

The complete workflow passed on commit `8cad91c2ab3d7f99e6da731879ce8de4d5e1e8f4` (run `53099954163`, 2027-01-01), including the new request self-scope positive and negative assertions. The follow-up tightening that additionally checks active Admin role in the helper-owner status policy passed in run `53100007788` on commit `273db950a095b8d04b3255ba91a6e588e33bfe2d`. All SQL remains disposable-fixture-only; production policies, grants and keys are unchanged.


## Signed Admin permission helper (2027-01-01)

Added disposable-fixture helper `private.current_admin_has_permission(TEXT)`. It resolves the signed request user, requires an active AdminAccess row, grants the full permission check to active Super Admins, and checks only that AdminAccess row's AdminPermission entries for ordinary Admins. Its SECURITY DEFINER owner is the restricted `rls_context_owner`; the owner has a separate RLS read policy limited to permission rows for the signed current user. PUBLIC execute is revoked and the runtime role receives execute only. Integration tests verify Super Admin access, a delegated Admin's granted permission, denial of ungranted/unknown permissions, and denial without a signed Admin request identity.

This helper is a foundation for the next request-side RLS policy tranche. It is not yet applied to every Admin route data table, so the full Admin model/column/relationship policy matrix remains open.


## Platform settings Super Admin boundary (2027-01-01)

The disposable fixture now enables RLS on `AdminPlatformSetting`. The runtime role has SELECT only for the fields returned by the GET route and no direct INSERT/UPDATE privileges. Reads require `private.current_admin_has_permission('PLATFORM_SETTINGS_MANAGE')`; writes use `private.set_admin_platform_setting(key,value)`, a restricted-owner SECURITY DEFINER helper that checks the signed active Super Admin permission, derives `updatedByUserId` from the signed request identity, and accepts only `platformName` / `platformTagline` with the application's length limits. The helper has a fixed search path and PUBLIC execute revoked. Tests cover Super Admin read/write, ordinary Admin read denial/direct write denial/helper denial, and unsupported setting-key rejection.

This policy and helper are disposable-fixture-only. The production migration and request-identity activation must be staged together before this changed route can be deployed; no production policy or grant was applied.


## Admin alert-action request isolation (2027-01-01)

The disposable fixture now enables RLS on `AdminAlertAction`. Active Admin requests with `TENANTS_VIEW` or `NOTIFICATIONS_VIEW` can read alert state; direct runtime INSERT/UPDATE is not granted. Writes use `private.upsert_admin_alert_action`, which requires `NOTIFICATIONS_MANAGE`, validates the alert key/status/notes, checks that any assignee has an active AdminAccess row, and pins `updatedByUserId` to the signed request user. A separate `private.get_admin_alert_user_names` helper returns only active Admin roster entries and historical alert actors to callers with `NOTIFICATIONS_VIEW`; it does not expose permission rows. The AuditLog insert policy accepts only `ADMIN_ALERT_HANDLING_UPDATED` for `AdminAlertAction` by the signed caller with `NOTIFICATIONS_MANAGE`.

Tests verify roster scoping, inactive-assignee denial, direct table-write denial, helper write success, and unrelated audit-event denial. The User table itself remains outside this tranche's RLS enablement; the restricted helper owner reads only the fields needed for Admin alert names and email. These policies/functions remain fixture-only pending the full request-side migration plan.


## Verified testing database catalog and principal baseline (2027-01-01)

This section records read-only results from the restored testing Supabase project `reputetech-admin-testing` (ref `kteoyixrmhdbjepixeyp`, region `ap-south-1`). It is not a migration and does not authorize production changes.

### Actual schema versus Prisma

- The current Prisma schema declares 46 application models.
- The testing database currently has 38 tables in `public`; the other tables returned by the broader listing are Supabase-managed schemas (`auth`, `storage`, `realtime`, `vault`, and migration metadata).
- Prisma models absent from the testing `public` schema: `AdminTwoFactor`, `AdminTwoFactorChallenge`, `AdminPushSubscription`, `AdminPushDelivery`, `AdminRecoveryRecord`, `AdminIncident`, `AdminDangerousAction`, and `AdminPlatformSetting`.
- Do not create these tables as part of RLS work without first confirming their current feature status and the intended migration history. In particular, 2FA remains paused.
- `BusinessMember.permissions` is present as non-null JSONB with default `{}`; `Business.adminFeatureFlags` is present. The existing `BusinessCategory` and `BusinessDetails` tables use legacy snake_case key columns `business_id`; the catalog audit found no foreign-key constraints on either of these two tables.
- The only recorded Supabase migration is `20261223133454_admin_password_recovery_tokens`. It creates `AdminPasswordReset`, enables RLS and revokes table privileges from `anon` and `authenticated`.

### RLS, ownership and effective table privileges

- Of the 38 public tables, only `AdminPasswordReset` has RLS enabled. The remaining 37 have RLS disabled. No policies were present in `pg_policies`.
- All 38 public tables are owned by `postgres`; none has FORCE ROW LEVEL SECURITY enabled.
- `anon` and `authenticated` have no direct table-level grants listed in `information_schema.role_table_grants` for the 38 public tables. Effective privilege checks also returned false for SELECT and INSERT on every table for those roles.
- `service_role` has SELECT, INSERT, UPDATE, DELETE, TRUNCATE, REFERENCES and TRIGGER on all 38 public tables. The role has `BYPASSRLS`, so it is not a suitable least-privilege runtime identity.
- The existing roles `repute_app_runtime` and `rls_context_owner` do not exist. The `private` schema does not exist and has no functions. Therefore, previously tested `private.*` helper functions and restricted-owner assumptions remain disposable-fixture-only and cannot be enabled in this project as-is.
- The Supabase advisor reports the 37 RLS-disabled tables as critical. This is a genuine missing defence-in-depth control. However, the current table-grant audit did not find direct `anon` or `authenticated` table privileges, so do not describe these tables as proven publicly readable based on RLS status alone. Recheck schema/function/API grants and every active application access path as part of the complete exposure assessment.

### Confirmed foreign-key tenant paths

The live catalog confirms these relationship paths (source column → target primary key):

- `BusinessMember.businessId → Business.id`; `BusinessMember.userId → User.id`.
- `Location.businessId → Business.id`.
- `Review.businessId → Business.id`; optional `Review.locationId → Location.id`.
- `Menu.businessId → Business.id`; `MenuItem.menuId → Menu.id`.
- `SmartQr.businessId → Business.id`; `QrScan.qrId → SmartQr.id`.
- `Customer.businessId → Business.id`; `CustomerInteraction.customerId → Customer.id`; `Consent.customerId → Customer.id`.
- `Campaign.businessId → Business.id`; `CampaignMessage.campaignId → Campaign.id`; optional `CampaignMessage.customerId → Customer.id`.
- `Order.businessId → Business.id`; optional `Order.menuId → Menu.id` and `Order.customerId → Customer.id`; `OrderItem.orderId → Order.id`; optional `OrderItem.menuItemId → MenuItem.id`.
- `PlanRequest.businessId → Business.id`; `PlanRequest.userId → User.id`.
- `Subscription.businessId → Business.id`; `WhatsAppConnection.businessId → Business.id`.
- `GoogleConnection.userId → User.id`; optional `GoogleConnection.businessId → Business.id`.
- `Notification.userId → User.id`; optional `Notification.businessId → Business.id`.
- `Session.userId → User.id`; `AdminAccess.userId → User.id`; `AdminPermission.adminAccessId → AdminAccess.id`; `AdminPasswordReset.userId → User.id`.
- `SubscriptionPaymentSubmission.planRequestId → PlanRequest.id`, `businessId → Business.id`, and `userId → User.id`.

The following models have no direct tenant foreign key in the live catalog and need explicit ownership or helper-path decisions: `AuditLog`, `PlanCatalog`, `ReviewSyncLog` (has a businessId column but no FK), `TrialReminderDelivery`, `AdminAnnouncement`, `AdminInvitation`, `AdminWebhookEndpoint`, `AdminWebhookDelivery`, `AdminAlertAction`, `SubscriptionUpiSettings`, `BusinessCategory`, and `BusinessDetails`. The absence of an FK must not be mistaken for absence of tenant sensitivity.

### Next implementation gate

Do not bulk-enable RLS. First reconcile the 8 Prisma/database model gaps, verify the real app's connection identity and whether any code uses `service_role`, and design a restricted runtime role plus separate helper-owner/worker roles. Then implement one route family at a time with explicit column grants, relationship-bound policies/helpers, and positive/negative tests against this actual testing schema. No schema, role, grant or policy writes were made during this audit.


### Application runtime identity preflight (source-verified)

The configured production entrypoint imports the shared Prisma singleton from `db.js`; Prisma obtains its connection through `DATABASE_URL`, and `db-pool.js` normalizes Supabase pooler URLs to transaction pooler port 6543. The repository does not contain a committed Render environment manifest, so the actual testing service's database login role cannot be inferred from source or from the Supabase SQL editor's own `current_user`.

When both `RLS_REQUEST_CONTEXT_ENABLED` and `RLS_WORKER_CONTEXT_ENABLED` are enabled, `server.js` runs `assertRestrictedRlsRuntimeRole()` before importing Admin modules that start workers. That preflight rejects a superuser, a `BYPASSRLS` role, or a role that owns public tables. It also requires these exact database helpers:
- `private.assertion_claims()`
- `private.lookup_session_identity(text)`
- `private.current_request_user_id()`
- `private.current_admin_role()`
- `private.current_admin_has_permission(text)`
- `private.lookup_admin_invitation(text)`
- `private.accept_admin_invitation(text,text,text,text)`
- `private.create_invitation_session(text,text,text,text,timestamp with time zone)`
- `private.get_own_admin_push_delivery_status()`
- `private.set_admin_platform_setting(text,text)`
- `private.get_admin_alert_user_names()`
- `private.upsert_admin_alert_action(text,text,text,text)`
- When worker context is enabled: `private.current_worker_name()` and `private.worker_has_scope(text)`.

The restored testing catalog currently has none of these functions, no `private` schema, and no restricted runtime/helper-owner roles. Therefore the RLS request/worker startup preflight cannot pass in this project yet. Keep both context flags OFF until the roles, signed identity functions, helper set, exact grants and route/worker policies are installed and integration-tested. Do not inspect or copy Render secret values to determine the role; use a controlled, non-secret role-name verification path when the testing service is ready.


## Runtime principal and access-path design matrix (2027-01-01)

This is a source-level design matrix, not a grant script. It combines the live testing catalog baseline above with the currently configured application entrypoint and worker wrappers.

| Access path | Current source behavior | Required database identity / scope | Rollout blocker |
|---|---|---|---|
| Normal HTTP requests | Shared Prisma singleton from `db.js`; signed request context is opt-in and installed transaction-locally by `createRequestScopedPrisma`. | Restricted app runtime role; signed user assertion; policies resolve active session, user, business membership and Admin permission. | No private schema, assertion helpers, restricted role or complete request middleware/policy coverage in the testing DB. |
| Session bootstrap / lookup | `lookupSessionIdentity` uses the unwrapped base Prisma client and calls `private.lookup_session_identity(text)`. | Narrow bootstrap capability to validate a token hash and return only user/session IDs; no general Session/User read. | Helper is absent in testing catalog. The bootstrap path needs explicit lifecycle and rate-limit review before granting it. |
| Admin requests | Shared Prisma path, with application-side Admin route permission checks. | Same restricted request role; signed actor must match active AdminAccess and permission rows; sensitive writes use narrowly scoped SECURITY DEFINER helpers where direct grants are inappropriate. | Route-level permission gates are not themselves RLS. Exact table/column operations and every raw SQL path still need tests. |
| Background workers | Seven named worker contexts are configured: trial reminder, review sync, announcement publisher, Admin webhook, Admin push delivery, Admin push enqueue, and platform trial alert. | Separate worker identity scope per worker; only the tables/actions in the worker proof inventory above. | Worker context is OFF; worker HMAC keys, registry functions, helper functions and live grants are not installed. Do not share a broad worker role with request traffic. |
| Public QR / menu / order | Public QR route uses shared `db.js` Prisma; `public-order.js` constructs its own independent `new PrismaClient()`. | Public-facing assertion must be limited to QR/business/menu scope; order creation should be constrained to signed server-generated order/interaction IDs and allowed published menu IDs. | Independent Prisma client in `public-order.js` bypasses the shared request-scoped wrapper. It must be refactored or given an explicitly tested scoped client before request RLS is enabled. |
| Review sync and integrations | Scheduler and review sync use shared Prisma; Google token material exists in GoogleConnection. | Dedicated review-sync worker; token reads only for the linked business/account and only required encrypted fields; no cross-tenant location/review access. | Must verify every scheduled/manual entrypoint uses the intended worker context and that token helper grants exclude general application reads. |
| Deployment/bootstrap | `server.js` has a startup preflight that runs only when both request and worker context flags are true. | Refuse startup unless current role is non-superuser, no BYPASSRLS, does not own public tables, and required helpers exist. | Actual testing Render DB login role has not been safely verified. Do not read or expose secret values; verify only the role name/attributes via a controlled diagnostic. |

### Role separation target (not yet provisioned)

| Principal | Intended responsibility | Must not have |
|---|---|---|
| Restricted application runtime | Prisma operations for signed HTTP requests and narrowly permitted bootstrap calls. | SUPERUSER, BYPASSRLS, public-table ownership, broad DDL, or unrestricted cross-tenant access. |
| Helper owner | Own only approved SECURITY DEFINER functions with fixed search paths and explicit input validation. | Login access, general application table ownership, broad grants to callers, or PUBLIC execution. |
| Worker identities | One short-lived signed worker scope per worker family, enforced by database helpers and policies. | Shared unrestricted worker access, request-user impersonation, or unrelated worker/table permissions. |
| Migration/deployment principal | Controlled schema migration and ownership changes through a separate operational path. | Runtime use by the web application or workers. |
| Supabase service role | Platform-managed privileged maintenance only where required. | Use as the application runtime or as evidence that RLS policies work; it bypasses RLS. |

### Additional source-level blocker found

`public-order.js` directly constructs a second PrismaClient rather than importing the shared singleton from `db.js`. This means wrapping only the shared singleton does not cover every application database connection. No request/worker RLS flag may be enabled until this independent client is either removed in favor of the shared, correctly scoped client or isolated behind a separately reviewed public-order database access layer, with route registration and transaction tests.

### Safe next implementation order

1. Inventory every `new PrismaClient` and direct database connection across the actual production entrypoint's import graph, not only the shared singleton.
2. Add a non-secret testing Render diagnostic that reports only `current_user`, role flags and whether the role owns public tables; do not print connection strings or credentials.
3. Resolve the independent public-order client and prove request assertion propagation across interactive transactions and transaction pooling.
4. Finalize per-worker grants from the existing worker proof matrix; keep the seven worker identities separate.
5. Build a least-privilege role/column grant candidate and run it against a disposable copy of the actual testing schema, including application route smoke tests.
6. Only then consider applying an additive migration to the testing Supabase project. Production remains excluded.

No role, schema, grant, RLS policy, helper function, Render environment variable or deployment was changed as part of this design review.


### Public-order client follow-up — active entrypoint verified (2027-01-01)

The earlier note about `public-order.js` is now refined after tracing the configured startup import graph:

- `production.js` imports `bootstrap.js`; `bootstrap.js` imports `server.js`; `server.js` imports the active route modules and then `server (1).js`.
- The active public ordering page and checkout routes are installed by `authoritative-public-order.js`. That module imports `{ prisma }` from `./db.js`, so its application database operations use the shared singleton/request-scoped proxy.
- `server (1).js` does not import or call `public-order.js`; the legacy module is not in the configured production startup import graph reviewed here.
- The legacy `public-order.js` still constructs an independent `PrismaClient` and runs `CREATE TABLE IF NOT EXISTS` statements from `ensureTables()` on public page/status requests. Do not enable or newly register this legacy module under a restricted runtime role. Its DDL must be removed/replaced by a separately reviewed migration before any future reactivation.
- The active route module's use of the shared client removes the previously suspected second-client blocker from the current production entrypoint, but does not by itself complete public RLS: the public QR/menu/checkout queries still need the signed public assertion middleware, transaction propagation, column-level grants and disposable positive/negative tenant-isolation tests.

No application route behaviour was changed in this follow-up. No database schema, role, grant, policy, Render setting, runtime flag, deployment or production resource was changed.


### Public identity propagation audit (2027-01-01)

The active middleware wiring was checked in `server (1).js`:

- When `RLS_REQUEST_CONTEXT_ENABLED=true`, `createRequestIdentityMiddleware({ enabled: true, lookupSessionIdentity })` is installed before the remaining application middleware and route handlers. It reads the user/admin session cookies, resolves their hashes through the narrow bootstrap helper, rejects conflicting user identities, and installs a short-lived signed user assertion in AsyncLocalStorage.
- With the flag OFF (current intended state), it calls `next()` without establishing a request database identity. This is expected for the current non-RLS runtime.
- The middleware is user-session-only. It does not establish a signed public QR/menu/order identity for anonymous visitors. Although `db-request-context.js` contains a `signPublicAssertion()` utility, the active public ordering route does not use it or establish a public request context.
- Consequently, active public QR/menu/checkout reads and writes are not yet proven to run under a constrained public RLS identity. Do not enable request RLS until a public assertion issuer/verification path is designed and tested for QR ownership, active QR status, published menu IDs, order creation IDs, and replay/expiry boundaries.
- The testing Supabase project currently lacks `private.lookup_session_identity(text)`, all other required private helpers, and the restricted runtime role. Therefore enabling the request flag now would fail the startup/query path and is not an available rollout step.

Next safe implementation tranche: design and test a dedicated public request context for active public routes in disposable PostgreSQL, with no production flag changes. Public assertions must not be interchangeable with user or worker assertions and must not permit arbitrary customer/order IDs or cross-business menu access.


### Existing disposable public-assertion coverage reviewed (2027-01-01)

A source-level review of `tests/rls-identity-context.integration.test.js` confirms that the disposable PostgreSQL integration suite already constructs signed public tokens for `qr_scan`, `public_menu`, and `public_order`. Its public-order cases include:
- QR/business binding and published-menu allowlisting;
- keyed customer-phone digest binding;
- server-generated order and interaction IDs;
- rejection of cross-business customer creation and customer lookup with a mismatched phone digest;
- rejection of attaching an order to a foreign-business customer;
- rejection of a menu outside the signed menu allowlist;
- rejection of unavailable menu-item insertion.

This is useful policy/claim coverage, but it is not an end-to-end test of the active Express route. The test manually places a signed assertion into `requestDbContext`; the active public routes do not yet issue that assertion or enter a public request context. The suite is gated by `RUN_RLS_IDENTITY_TEST=true` and requires the disposable role/helper schema to exist, so these tests are not evidence that the current testing Supabase project is ready.

Do not add a public assertion by trusting client-supplied business, QR, menu, customer, order, or interaction IDs. The future route integration must resolve the QR slug and published menu server-side, derive allowed IDs from that trusted result, derive the customer digest using a dedicated server secret, generate order/interaction IDs server-side, and keep the public assertion transaction-local. Existing user and worker assertion types must remain non-interchangeable.

### Public assertion signer contract tests (2027-01-01)

Added a database-independent Node test suite at `tests/public-assertion-signing.test.js` for the existing `signPublicAssertion()` issuer. It checks:
- QR-scan claims contain only QR/business scope and do not accidentally carry menu, customer, order or interaction claims.
- Public-menu assertions require and bind one menu.
- Public-order assertions require a bounded menu allowlist containing the primary menu, a 64-character keyed phone digest, and both server-generated order and interaction IDs.
- Menu allowlists are deduplicated and sorted, and phone digests are normalized to lowercase.
- Unsupported scopes, missing bindings, malformed order claims, weak secrets, invalid TTLs and invalid issue times are rejected.

These are issuer-contract tests only; they do not prove route-level assertion issuance, database signature verification, or tenant RLS. The active public routes still need a trusted server-side QR/menu resolver and end-to-end request-context tests before any runtime flag can be enabled. The test is wired into the Admin access security workflow. No database or runtime configuration was changed.

### Public assertion CI result and route-integration blockers (2027-01-01)

The public assertion signer test was added and wired into the Admin access security workflow. GitHub Actions completed successfully:
- Run #976, commit `f70f83e5493aede53b2fdaa35fda782606734fd8`: success.
- Run #977, commit `1d2ef30d2eaa6afd85bd289bb7c98fdcb117f637`: success.
- Run #978, commit `76a3dc4349695d8c2fe34eb1b86822be3ad6b2df`: success.
- Earlier public request identity inventory run #973, commit `dae5f2998e78ed2756f15cc95d1c37db2aa5d396`: success.

Source review of the active `authoritative-public-order.js` route confirms it still performs the QR/menu lookup and checkout writes using the shared Prisma singleton without issuing a public assertion. The existing integration test's public RLS checks use disposable fixture tables and manually place signed tokens in `requestDbContext`; they are not HTTP route integration coverage.

The next implementation must not simply sign the request body or use the current unscoped `load(slug)` lookup after RLS is enabled. Required prerequisites:
1. A narrow database-owned public bootstrap resolver must accept only the QR slug and return a minimal verified binding: active QR ID, business ID, and currently published menu IDs. It must not return customer data or general tenant records, and its execute permission must be restricted to the dedicated runtime principal.
2. Public menu reads need a server-issued assertion based on that resolver's returned IDs, not client-supplied business/menu identifiers.
3. Checkout must re-resolve/validate selected menu items against the QR's published menu allowlist. It must generate order and interaction IDs server-side before signing the short-lived assertion.
4. The current production data model stores customer phone numbers as plain `Customer.phone`, whereas the RLS fixture models use a `phone_hash`. A safe customer lookup/write strategy is required before public-order RLS policies can be mapped to the real Prisma model. Do not store or log raw phone numbers in assertion claims or security audit metadata.
5. Plan entitlement checks and the optional customer-interaction write must be included in the transaction and error-handling design; the current interaction write intentionally swallows errors and must not silently hide an RLS failure once the scoped path is introduced.
6. Add HTTP-level tests for active/inactive QR, missing/unpublished menu, cross-business item injection, customer phone matching, order/item/interaction atomicity, and assertion expiry/replay. Keep the existing legacy duplicate route registration behavior under test.
7. Only after disposable PostgreSQL tests pass should a separate, explicitly reviewed migration/role plan be considered. No Supabase testing-project schema or role writes, runtime flags, or production changes are authorized by this documentation step.

Current status: signer contract CI is green; active public route context is not implemented; no public RLS runtime flag is enabled.

### Trusted public request identity issuer (2027-01-01)

Added `public-request-identity.js` as a server-side assertion issuer boundary. It accepts only a QR slug and relies on an injected trusted resolver to return the active QR ID, business ID, published menu IDs, and available item IDs. It does not accept client-supplied QR/business/menu IDs as authority. It:
- Refuses inactive/missing QR records and malformed, duplicate, oversized, or internally inconsistent resolver output.
- Issues QR-scan and public-menu assertions only for IDs returned by the resolver.
- Validates every checkout item against the resolver's published-menu item allowlist.
- Generates order and interaction UUIDs server-side.
- Creates a separate keyed HMAC-SHA-256 digest of the normalized customer phone using `RLS_PUBLIC_PHONE_HMAC_KEY`; the raw phone is not included in assertion claims or returned identity context.
- Uses the existing 30-second public assertion lifetime and bounded menu/item allowlists.

Added `tests/public-request-identity.test.js` for active/inactive QR, missing resolver results, foreign menu selection, item injection, menu allowlist integrity, phone hashing, server-generated IDs, and malformed/oversized input. The Admin security workflow now syntax-checks and runs this suite.

**Not yet route-enabled:** the module is deliberately not imported by `authoritative-public-order.js`. The active route still needs a database-owned `resolvePublicQr` bootstrap implementation and HTTP-level tests before it can use the issuer. The current Prisma `Customer` model stores raw `phone`, while the existing disposable RLS policy fixture uses a `phone_hash` column. The separate phone HMAC key therefore cannot yet be enforced against real Customer rows. A reviewed persistence/backfill strategy is required; do not silently change customer matching or create duplicate customer records.

The new module is a tested boundary, not a claim that public RLS is complete. No migration was applied, no Supabase role/schema/table was changed, no runtime flag was enabled, and no production deployment was performed.

### Restricted public QR bootstrap resolver and customer hash reconciliation (2027-01-01)

The active Prisma model confirms the public-order bootstrap lookup can be narrowly based on:
- `SmartQr`: `id`, `businessId`, `slug`, `isActive`.
- `Menu`: `id`, `businessId`, `isPublished`.
- `MenuItem`: `id`, `menuId`, `available`.

The existing authoritative `load(slug)` implementation uses the QR slug and active status, then selects all published menus for the QR's business and available items within those menus. It does not use `SmartQr.destination` to filter menus. The bootstrap resolver fixture intentionally mirrors that behavior, returning only `qr_id`, `business_id`, and JSON menu/item ID allowlists. It does not return business details, item names/prices, customer records, or QR destination JSON.

Added CI-only fixture `tests/fixtures/public_identity_bootstrap.sql`:
- A dedicated `public_identity_owner` NOLOGIN, NOSUPERUSER, NOBYPASSRLS role owns only the resolver function and is not a member of the application runtime role.
- QR/menu/item fixture tables have RLS enabled and forced. The helper owner receives only the columns needed for the lookup and a role-specific read policy.
- `private.resolve_public_qr_identity(text)` is SECURITY DEFINER, has a fixed search_path, and returns only the narrow active QR/menu/item identity.
- The runtime role receives EXECUTE on the function but no direct SELECT privileges on the three fixture tables.
- Tests cover active/inactive/missing slugs, published versus unpublished menus, available versus unavailable items, tenant separation, direct table-read denial, and helper-role restrictions.

This SQL is strictly a disposable CI fixture, not a production migration and not applied to Supabase. It demonstrates the intended capability boundary. A production migration still needs a schema/catalog review, exact grants/policies, owner validation, and staged tests against the real schema.

**Customer phone reconciliation remains a separate blocker.** The actual Prisma `Customer` model stores `phone` as nullable plaintext and currently has only a non-unique `businessId, createdAt` index. The public RLS fixture instead models a non-null `phone_hash` and scopes customer visibility by business ID plus the assertion's phone digest. A safe production design must:
1. Add a nullable, versioned keyed digest field (and key/version identifier) without removing or rewriting the existing phone field used by business workflows.
2. Backfill hashes using a controlled application-side job with a dedicated HMAC key; do not store that key in the database or log raw phone values.
3. Inventory and explicitly reconcile duplicate customer rows for the same business/normalized phone before adding any uniqueness constraint. Do not silently merge customers or alter historical orders/interactions.
4. Make public checkout match only by business ID plus the current supported digest version, and ensure public-role RLS policies cannot enumerate other customers or read unrelated customer fields.
5. Test legacy records, null/invalid phone values, formatting normalization, duplicate rows, key rotation, customer consent/interaction relations, and checkout rollback behavior.
6. Keep the original phone field and current business/admin access behavior intact until the new hash path has been validated end-to-end.

No Customer schema change, customer backfill, uniqueness constraint, active route integration, or production database change was made in this step.

**CI verification update (2027-01-01):** The resolver fixture was first found to collide with Prisma-created `SmartQr`, `Menu`, and `MenuItem` tables in the disposable database. The fixture was corrected to use isolated `rls_bootstrap_*` table names; no application schema was changed. The complete workflow then passed on commit `1225dc491de98edb7de67272efef1c7611bf042a` (run [53134811353](https://github.com/nuthansathish-max/repute-tech/actions/runs/53134811353)). This run includes the restricted resolver integration test, the database adapter test, and end-to-end assertion verification using the database's signed-assertion verifier. A preceding full workflow on commit `fce26353571cdc5dd466a839d81c4ff3ec76d45c` also passed (run [53134790897](https://github.com/nuthansathish-max/repute-tech/actions/runs/53134790897)).

These are disposable PostgreSQL CI results only. They do not establish that the corresponding helper exists in Supabase or that the testing Render service is using the restricted runtime role. Active route integration and customer phone hash reconciliation remain blocked as described above.

### Versioned public customer phone digests (2027-01-01)

The public-order identity contract now carries both `customer_phone_hash` and `customer_phone_hash_version`. The version is a bounded identifier (default `v1`, configurable through `RLS_PUBLIC_PHONE_HMAC_KEY_VERSION`) and is covered by the signed public assertion. The digest key remains separate from the assertion-signing key (`RLS_PUBLIC_PHONE_HMAC_KEY` versus `RLS_PUBLIC_HMAC_KEY`).

The disposable RLS fixture now:
- Rejects public-order assertions with a missing or malformed digest version.
- Exposes the version through a narrow `private.current_public_customer_phone_hash_version()` helper.
- Requires both digest and version to match for customer SELECT/INSERT/UPDATE policies and order-to-customer checks.
- Defaults fixture customer rows to `v1` so existing test fixtures remain explicit and backward-compatible.
- Includes a negative integration test proving a `v2` assertion cannot match customer rows stored as `v1`.

This is groundwork for safe key rotation, not a production customer migration. The live Prisma Customer model still has no digest columns. Any future additive migration must retain `phone`, introduce nullable digest plus version fields, backfill with a controlled application-side process, investigate duplicates before constraints, and preserve all existing customer/order relationships. During rotation, both old and new versions may be accepted only through an explicit, bounded migration policy; no fallback to raw phone matching should be added to the restricted public runtime.

No active route integration, Prisma schema change, customer backfill, real database write, Supabase migration, or runtime flag activation occurred in this step.

**Versioned digest CI result (2027-01-01):** The first RLS fixture edits introduced malformed duplicated SQL while updating a regular-expression predicate; CI caught the syntax error before any external database was touched. The fixture was rebuilt from its last clean revision and the digest-version changes were reapplied with exact, non-expanding replacements. The clean fixture is back to approximately 159 KB (not the corrupted intermediate copy). Full workflow passed on `998efd464355bd71d6c6d377a856877fc9029977`, run [53135408476](https://github.com/nuthansathish-max/repute-tech/actions/runs/53135408476). This includes the disposable PostgreSQL RLS test suite and the new negative test for a mismatched customer digest version.

### Additive Customer phone digest schema groundwork (2027-01-01)

The Prisma `Customer` model now has nullable `phoneHash` and `phoneHashVersion` fields, plus a non-unique index on `businessId, phoneHashVersion, phoneHash`. Migration `20270101_customer_phone_digest_identity.sql` adds only those two nullable columns and the non-unique index. It deliberately does not:
- Change or remove the existing plaintext `phone` field.
- Backfill customer records or write phone digests.
- Merge duplicate customer rows or add a uniqueness constraint.
- Change any customer, order, interaction, consent, or campaign relationships.
- Enable RLS or grant the public runtime access to the real Customer table.

The clean disposable migration fixture now includes a pre-existing legacy Customer row. CI verifies the migration preserves its original phone, leaves the new digest/version fields NULL, and creates a non-unique index. The full workflow passed on `8762d286122d44c8dc6f3a7e8f98d5926f2454e7`, run [53135743863](https://github.com/nuthansathish-max/repute-tech/actions/runs/53135743863). Prisma schema validation, additive migration application, RLS fixture setup, and the dedicated migration test all passed.

This is a code-only, additive preparation on `feature/rls-rollout-preparation`. The SQL migration has not been applied to the testing Supabase project or any production database. Before applying it to a live testing database, we still need to verify the testing Render connection role, validate actual customer duplicates/normalization behavior without exposing phone values, and review a controlled backfill/rotation plan.

### Render testing service alignment check (2027-01-01)

A read-only Render inspection identified the service named `reputetech-admin-testing`. It is active, has auto-deploy disabled, and currently tracks branch `feature/admin-account-recovery`, not this security work branch `feature/rls-rollout-preparation`. Its directly configured environment-variable key list includes `DATABASE_URL`; no RLS public-identity flag or phone-HMAC key appears in that direct list. Render's key-list endpoint does not include variables inherited from linked environment groups, so this is not proof that no such inherited values exist.

No environment-variable values were read. The actual PostgreSQL login role used by the running testing service remains unverified. A controlled runtime diagnostic that reports only `current_user`, superuser/BYPASSRLS flags, and table ownership is still required. Do not change the Render service branch, environment, or deploy settings as part of this check. Because auto-deploy is off and the branch differs, the new security-branch commits are not running on that service.

### Read-only Render runtime role diagnostic and deployment audit (2027-01-01)

Added `runtime-db-role-diagnostic.js` and `scripts/check-runtime-db-role.js`. Run `node scripts/check-runtime-db-role.js` from a shell attached to the intended Render service to report only database name, session/effective role names, superuser and BYPASSRLS flags, count of public tables owned by the effective role, private-schema existence, public QR resolver existence, and resolver EXECUTE permission. It never prints `DATABASE_URL`, credentials, or connection errors. It returns a non-zero exit code unless the effective role is `repute_app_runtime` with no superuser/BYPASSRLS/table-owner privileges and the required narrow resolver is installed and executable.

The diagnostic unit tests and the full security workflow passed on commit `fba6cd620bea1408321420c1d22326657b6caf17`, run [53136158787](https://github.com/nuthansathish-max/repute-tech/actions/runs/53136158787). The command has **not** yet been run against Render because the testing service tracks a different branch and auto-deploy is disabled. Do not change that service or deploy this branch without explicit approval.

**Deployment audit note:** A diagnostic test file was briefly committed to the default `main` branch by mistake. It contained only a test and did not change application code. The production Render service auto-deployed that test-only commit; the file was immediately deleted in a follow-up commit, and the revert deployment is confirmed `live` (commit `17ea37ac1e33a7f30574396ae4b700342155ec8f`). No application behavior or database configuration was changed by this incident. Avoid further writes to `main` during this security task.

**Diagnostic SQL integration result:** The diagnostic's catalog query is executed against disposable PostgreSQL in CI after the restricted public QR resolver fixture is installed. The test confirms it reports the privileged `postgres` test role as unsafe and detects the test resolver/schema. Full workflow passed on `78e5a6ca6e696e5a846699a743031e9cfa92b57f`, run [53136508265](https://github.com/nuthansathish-max/repute-tech/actions/runs/53136508265). This validates the query itself, but it is not a runtime-role result from Render.
