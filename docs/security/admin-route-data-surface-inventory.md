# Admin route data-surface inventory

## Scope

This is a source-level inventory of Prisma model and raw-table families touched by active Admin API route handlers. It was built from the configured production Admin modules and is intended to guide the exact-column/relationship RLS pass. Model names below are not grants. A route being Super Admin-only or permission-gated in application code does not replace database row policies.

## Route-family data surfaces

| Route family | Models / tables touched | Required relationship checks |
|---|---|---|
| Admin session and permission identity | `Session`, `User`, `AdminAccess`, `AdminPermission` | Session token hash and expiry; AdminAccess userId matches signed actor; active status; permission rows belong to the matching AdminAccess ID. |
| Push configuration and subscription endpoints | `AdminPushSubscription`, `AdminPushDelivery`, `AdminAccess` | Request sessions may read/insert/update/delete only their own AdminPushSubscription row. Latest delivery status is exposed through `private.get_own_admin_push_delivery_status()` under the restricted helper owner; request sessions have no direct AdminPushDelivery row policy. All outbox inserts, including request-triggered events, use the separate `admin_push_enqueue` service identity and only enabled subscriptions belonging to active Admins. |
| New business and tenant overview | `Business`, `BusinessMember`, `User`, `Subscription`, `AdminAlertAction` | Business-to-owner membership; member user relationship; subscription.businessId; alert key bound to the business. |
| Tenant detail | `Business`, `Subscription`, `Location`, `BusinessMember`, `User`, `BusinessDetails`, `PlanRequest`, `Customer`, `CustomerInteraction`, `Order` | Every child row must match the requested business through its direct or parent relationship. BusinessDetails uses its legacy business_id key. |
| Tenant export | `Business`, `BusinessMember`, `User`, `Location`, `Review`, `Menu`, `MenuItem`, `SmartQr`, `QrScan`, `Customer`, `CustomerInteraction`, `Consent`, `Campaign`, `CampaignMessage`, `PlanRequest`, `Subscription`, `Notification`, `ReviewSyncLog`, `Order`, `OrderItem`, `GoogleConnection`, `WhatsAppConnection`, `AuditLog` | All exported child rows must be constrained to the single businessId, including indirect MenuItem, QrScan, CustomerInteraction, Consent, CampaignMessage and OrderItem relations. The export must not leak unrelated notifications or personal data. |
| Tenant status, feature flags and account recovery | `Business`, `WhatsAppConnection`, `User`, `Session`, `AuditLog` | Update only the requested tenant row; linked integration changes must remain tenant-bound; reset/recovery must revoke only the target user's sessions and never return a password. |
| Subscription/payment ledger | `PlanRequest`, `Subscription`, `Business`, `BusinessMember`, `User`, `AuditLog` | Payment/refund metadata is tied to the exact PlanRequest and business; payment state changes require the relevant permission and conditional state transition. |
| Plan catalogue | `PlanCatalog`, `PlanRequest`, `AuditLog` | Catalogue mutations are restricted to permitted Admins; historical PlanRequest data remains intact when a plan is deactivated. |
| Platform analytics and orders | `Business`, `Subscription`, `PlanRequest`, `Order`, `User` | Aggregate queries must not bypass the Admin permission gate; any per-business detail joins must preserve business ownership and not expose unrelated customer fields. |
| Reviews and Google integration | `Review`, `GoogleConnection`, `Location`, `ReviewSyncLog`, `Business`, `BusinessMember`, `Notification` | GoogleConnection owner/business relationship; location and review business relationship; sync logs match the location business; notification recipient is a valid business member. |
| Menus and QR fleet | `Menu`, `MenuItem`, `SmartQr`, `QrScan`, `Business` | Every menu/QR/scan row must be tied to the requested business; indirect MenuItem and QrScan relationships must be enforced. |
| Webhook and event bus | `AdminWebhookEndpoint`, `AdminWebhookDelivery`, `AuditLog`, `User` | Worker isolation and disposable request-side summary/configure/disable/test helpers are tested. The summary excludes endpoint secrets, delivery payloads and audit metadata; management credentials are server-side only. Runtime paths are behind `RLS_WEBHOOK_SUMMARY_ENABLED` and `RLS_WEBHOOK_MANAGE_ENABLED`; no production migration is prepared or applied yet. Worker delivery remains bound to enabled endpoints and authorized audit events. |
| Platform settings | `AdminPlatformSetting`, `AuditLog` | SELECT requires `PLATFORM_SETTINGS_MANAGE`; runtime has no direct INSERT/UPDATE grant. Writes use `private.set_admin_platform_setting`, which independently checks the signed active Super Admin, derives updatedByUserId from the assertion, and allows only platformName/platformTagline with their length limits. The matching audit insert is limited to the same signed actor and the exact `PLATFORM_SETTINGS_UPDATED` / `AdminPlatformSetting` event. |
| Alert actions and audit | `AdminAlertAction`, `AuditLog`, `User`, `AdminAccess` | Covered in the disposable fixture: read requires TENANTS_VIEW or NOTIFICATIONS_VIEW; roster/actor names come from a NOTIFICATIONS_VIEW-only helper; assignment is validated against active AdminAccess; writes use a NOTIFICATIONS_MANAGE-only helper that pins updatedByUserId to the signed actor; audit inserts are restricted to the exact alert-action event. User is not globally RLS-enabled by this tranche. |
| Announcements | `AdminAnnouncement`, `Business`, `Subscription`, `PlanRequest`, `BusinessMember`, `Notification`, `AuditLog` | Audience joins must match business/subscription state; owner notifications must match membership; publisher may update only publication fields; request-side content editing remains separate. |
| Admin invitations and RBAC | `AdminInvitation`, `AdminAccess`, `AdminPermission`, `User`, `Session`, `AuditLog` | Invitation token hash is private and single-use; email matches the accepting user; pending Admin row is inactive; permission cleanup is tied to that AdminAccess row; only Super Admin may grant/revoke. |
| 2FA | `AdminTwoFactor`, `AdminTwoFactorChallenge`, `AdminAccess`, `User`, `Session`, `AuditLog` | Secret and challenge userId match current Admin; challenge is short-lived and single-use. The feature remains paused. |
| Dangerous actions and recovery readiness | `AdminDangerousAction`, `AdminIncident`, `AdminRecoveryRecord`, `Business`, `User`, `AuditLog` | Requester and approver are different active Super Admins; request is pending/unexpired; status update is conditional; deletion transaction is atomic and each deleted child row is bound to the target business. Readiness evidence is not self-verifying. |

## High-risk raw SQL relationships to prove

1. `BusinessDetails.business_id → Business.id`.
2. `MenuItem.menuId → Menu.id → Business.id`.
3. `QrScan.qrId → SmartQr.id → Business.id`.
4. `CustomerInteraction.customerId → Customer.id → Business.id`.
5. `Consent.customerId → Customer.id → Business.id`.
6. `CampaignMessage.campaignId → Campaign.id → Business.id`.
7. `OrderItem.orderId → Order.id → Business.id`.
8. `AdminPermission.adminAccessId → AdminAccess.id`, with AdminAccess.userId bound to the signed actor for self-read and Super Admin-only management.
9. `AdminWebhookDelivery.endpointId → AdminWebhookEndpoint.id`, and delivery is invisible when its endpoint is disabled.
10. `AdminPushDelivery.(userId, endpoint, p256dh, auth) → AdminPushSubscription`, with the subscription enabled and its AdminAccess active.

## Validation status

The worker-specific rows and actions have disposable PostgreSQL positive/negative tests recorded in `docs/security/rls-table-access-inventory.md`. The request-side Admin route map and permission gates are recorded in `docs/security/admin-route-permission-inventory.md`.

This data-surface inventory is not a complete exact-column policy specification. The next pass must derive each query's SELECT columns, mutation columns, tenant relationship and transaction boundary from the source, then add disposable positive/negative tests. Do not generate or apply production grants/policies from this table alone.


## Exact request-side columns observed for the remaining high-risk routes

### Webhook event bus

- `GET /api/admin/webhooks-event-bus`: reads `AuditLog` count by `createdAt` and the latest 25 full AuditLog records; reads endpoint `id,url,enabled`; reads delivery `eventType,status,attempts,responseCode,error,createdAt`; computes retry count using delivery `endpointId,status,nextAttemptAt` joined to endpoint `id,enabled`; then reads actor `User.id,name,email` for AuditLog actor IDs. The current Prisma `findMany` has no `select`, so it returns all AuditLog model fields to the server route even though the UI uses only a subset. Tighten this to an explicit select before enabling request RLS.
- `POST /api/admin/webhooks-event-bus/config`: reads endpoint `id,secret`, preserves the old secret when the request leaves it blank, and upserts `id,url,secret,enabled,lastEventAt,updatedAt`. The secret must not be granted to ordinary WEBHOOKS_VIEW request sessions.
- `POST /api/admin/webhooks-event-bus/disable`: updates `enabled,updatedAt` for enabled endpoints.
- `POST /api/admin/webhooks-event-bus/test`: reads `id,url,secret` for the enabled endpoint, sends the signed test payload, then inserts delivery `id,endpointId,auditId,eventType,payload,status,attempts,responseCode,error,deliveredAt`.
- RLS validation: a permission-checked summary helper returns only dashboard fields; manage-only helpers configure/disable endpoints, return test credentials only to the server, and record only validated WEBHOOK_TEST deliveries. Direct request-role table reads remain denied. These helpers and policies are disposable-fixture-only and their runtime flags stay off until a complete migration bundle is approved.

### Alert handling

- `GET /api/admin/alert-actions`: reads `AdminAlertAction.alertKey,status,assignedToUserId,notes,updatedByUserId,updatedAt`; reads active `AdminAccess.userId`; reads `User.id,name,email` for active assignees and historical actors. Permission is `NOTIFICATIONS_VIEW`.
- `POST /api/admin/alert-actions`: reads `User.id,role` and active AdminAccess/permission state for an assignee; upserts `AdminAlertAction.alertKey,status,assignedToUserId,notes,updatedByUserId,updatedAt`; inserts `AuditLog.actorUserId,action,entity,entityId,metadata`. Permission is `NOTIFICATIONS_MANAGE`.
- RLS validation: direct AdminAlertAction reads are permission-scoped; active Admin roster and actor names come from a restricted helper; assignee validation does not expose other Admin permission rows; writes use the action-key-bound upsert helper; audit inserts are restricted to the exact alert-action event. These request paths are covered in the disposable fixture.


## Webhook event-bus read path — disposable RLS tranche (2027-01-01)

`GET /api/admin/webhooks-event-bus` now has a guarded request-RLS path through `private.get_admin_webhook_event_bus_summary()`. The helper requires `WEBHOOKS_VIEW` or `WEBHOOKS_MANAGE` and returns only the fields used by the dashboard: 24-hour event count, enabled endpoint URL/status, retry count, the latest 25 delivery status rows, and the latest 25 audit event summaries with actor display names. It deliberately excludes endpoint signing secrets, delivery payloads, and audit metadata.

The restricted helper owner has column-level SELECT grants on `AdminWebhookEndpoint`, `AdminWebhookDelivery`, `AuditLog`, and the minimal User display fields. Direct request-role reads of webhook tables remain denied; the helper is the only summary path. Disposable integration tests verify Super Admin success, an ordinary Admin without webhook permission denied, no secret/payload/metadata in the result, and no direct request-role endpoint access.

The runtime branch is guarded by `RLS_WEBHOOK_SUMMARY_ENABLED`, separate from the general request-context flag. This flag must remain off until the matching production migration bundle, restricted runtime role, and request-signing configuration are prepared and approved. The SQL helper/policies in this tranche are in the disposable integration fixture only; no production migration was applied or created as part of this change.


### Webhook management mutation/test paths

The webhook config, disable and test routes also have guarded helper paths behind `RLS_WEBHOOK_MANAGE_ENABLED`. Configuration validates HTTPS and preserves the existing secret when the Admin leaves the secret field blank; the helper never returns the secret. The test-delivery flow obtains credentials only through a permission-checked server-side helper and records a delivery only when the payload is a `WEBHOOK_TEST` event, its audit ID matches the payload ID, the attempt count is one, and the endpoint exists. The helper role has column-level grants and the delivery insert policy rejects other event types. Tests cover authorised credential retrieval, config/secret rotation, disable/re-enable, test-delivery recording, and denial for an Admin without `WEBHOOKS_MANAGE`.

`RLS_WEBHOOK_MANAGE_ENABLED` remains off until the matching production migration bundle and restricted runtime identity are prepared and approved. These helper policies and functions are still disposable-fixture validation only.


## Admin audit log read path — disposable RLS tranche (2027-01-01)

`GET /api/admin/audit` now has a guarded request-RLS path through `private.get_admin_audit_logs()`. The helper requires `AUDIT_LOGS_VIEW`, returns the latest 100 audit rows with metadata and actor display names, and uses column-limited helper-owner reads. Direct request-role reads from AuditLog remain blocked. Tests verify Super Admin access, denial for an ordinary Admin without audit permission, and denial of direct AuditLog reads.

The route uses `RLS_ADMIN_AUDIT_ENABLED`, which remains off until the matching production migration and restricted runtime identity are prepared and approved. The helper and policy are disposable-fixture validation only at this stage.


## Admin tenant overview read path — disposable RLS tranche (2027-01-01)

`GET /api/admin/businesses` now has a guarded path through `private.get_admin_businesses_overview()`. The helper checks `TENANTS_VIEW` or `TENANTS_MANAGE` and returns the exact list fields used by the dashboard: business identity/status, feature flags, member count, owner display name/email, subscription summary, pending plan-request count and current Admin role. The helper owner has column-limited reads on Business, BusinessMember, Subscription and PlanRequest; direct Admin request reads of Business remain denied while existing business-member tenant policies are unchanged.

The route uses `RLS_ADMIN_TENANTS_LIST_ENABLED`, which remains off until the matching production migration and restricted runtime identity are prepared and approved. The helper/policies are disposable-fixture validation only.


## Admin plan catalogue read path — disposable RLS tranche (2027-01-01)

`GET /api/admin/plans` now has a guarded path through `private.get_admin_plan_catalog()`. The helper checks `BILLING_TIERS_VIEW` or `BILLING_TIERS_MANAGE` and returns the plan catalogue plus the pending plan-request count, preserving the existing response shape. The restricted helper owner has column-limited SELECT access to the catalogue and only the pending status field from PlanRequest. The catalogue remains shared with business-side reads; this tranche does not change those paths.

The route uses `RLS_ADMIN_PLAN_CATALOG_ENABLED`, which remains off until its production migration and restricted runtime identity are prepared and approved. Helper validation is disposable-fixture-only.


## Admin alert-action read path — disposable RLS tranche (2027-01-01)

`GET /api/admin/alert-actions` now supports a guarded RLS-backed read through `private.get_admin_alert_actions()`. The helper requires `NOTIFICATIONS_VIEW`, returns only alert key/status/assignee/notes/update metadata plus a resolved actor display label, and runs under the restricted non-login helper owner. The route keeps its existing response shape and active-admin roster lookup. Runtime activation is separately gated by `RLS_ADMIN_ALERT_ACTIONS_ENABLED`; do not enable it until the matching production migration, restricted DB role, and request assertion configuration are reviewed and approved.

Disposable integration coverage verifies a notification-view Admin can read the helper result and an inactive Admin is denied. The existing `upsert_admin_alert_action` write helper and audit insert boundary remain separately tested. The helper SQL/policy is in the disposable fixture only; no production migration or database change was made.


## Platform settings read path — disposable RLS tranche (2027-01-01)

`GET /api/admin/platform-settings` now has an optional guarded path through `private.get_admin_platform_settings()`. The helper independently requires `PLATFORM_SETTINGS_MANAGE` and returns only the allowlisted `platformName` and `platformTagline` keys. The route keeps its existing default values and `canEdit` response field. Runtime activation is isolated behind `RLS_ADMIN_PLATFORM_SETTINGS_READ_ENABLED`; leave it off until the matching production migration, restricted DB role and request-signing setup are reviewed and approved.

Integration tests verify Super Admin access, allowlisted keys only, and denial for an ordinary Admin without platform-settings permission. This helper is currently in the disposable SQL fixture only; no production migration or database change was made.



## Admin tenant-detail read path — exact source query inventory (2027-01-01)

Source reviewed: `GET /api/admin/businesses/:businessId` in `admin-management.js`.

Tenant export review: `GET /api/admin/businesses/:businessId/export` requires `TENANTS_EXPORT` and currently reads the tenant and its related records through Prisma. The export includes customer contact/notes, order and order-item details, campaign content and delivery records, notifications, Google connection metadata, and other tenant records. The export route therefore remains a separate RLS tranche: every direct and indirect relation must be scoped to the same requested business, sensitive fields and credentials must be excluded or explicitly justified, and export audit logging must remain intact. Do not enable an RLS export path until cross-tenant fixtures verify every sheet and relation, including null/missing parent cases.

The primary Business query now uses an explicit Prisma `select` instead of loading every Business, Subscription, Location and BusinessMember column:

- Business: `id,name,type,slug,logoUrl,phone,website,isOpen,createdAt`.
- Subscription: `plan,status,billingInterval,currentPeriodEnd,trialStartedAt,trialEndsAt`.
- Location: `address` only (the existing response uses the first location as an address fallback).
- BusinessMember: `id,role`; related User: `id,name,email,role,createdAt`.

Other reads performed by this route:

- BusinessDetails: raw SQL selects `address` by exact `business_id = Business.id`.
- Business feature override: raw SQL selects only `adminFeatureFlags` by exact Business ID.
- PlanRequest: pending and latest rows are selected by exact `businessId`; the history query is limited to 50 and selects `id,planCode,planName,price,billingInterval,status,paymentStatus,createdAt,approvedAt,rejectedAt`.
- Order: count, paid count and total/paid total aggregates are filtered by exact `businessId`; recent activity selects `id,orderNumber,customerId,customerName,customerPhone,total,status,paymentStatus,createdAt`, limited to 10.
- Customer: count and latest 100 rows are filtered by exact `businessId`; selected fields are `id,name,phone,email,lastInteractionAt,createdAt` plus the related order count.
- CustomerInteraction: latest 10 rows are filtered through `customer.businessId`; selected fields are `id,type,channel,createdAt` and related customer `id,name,phone,email`.

The response combines the above into the existing tenant-detail shape, including recent activity. No customer password, session token, Google access/refresh token, WhatsApp access token, or unrelated tenant row is intentionally returned by this route. The BusinessDetails relationship must still be enforced by the database policy through `BusinessDetails.business_id → Business.id`; the child relation used by CustomerInteraction must likewise remain tenant-bound.

The explicit select reduces unnecessary server-side column exposure and establishes a concrete column list for the next disposable RLS helper. It does not itself implement request-side RLS: this route still uses the existing Prisma/raw-SQL path, and no production policy, grant, role, or runtime flag was changed. Next implementation step is a dedicated tenant-detail helper with exact businessId binding, permission recheck, child-row relationship checks and positive/negative disposable PostgreSQL tests.


## Admin tenant-detail request-RLS helper — disposable fixture (2027-01-01)

`GET /api/admin/businesses/:businessId` now has an opt-in path through `private.get_admin_business_detail(p_business_id)`. The helper rechecks `TENANTS_VIEW` / `TENANTS_MANAGE`, binds every detail read to the requested business ID, and returns the existing detail response fields: business identity/contact/address, subscription and trial dates, member display rows, feature overrides, plan-request history, order/customer revenue summary, customer list/count, recent order/customer activity, and the existing fixed integration-status fields.

The helper-owner fixture policies constrain BusinessDetails, Customer, CustomerInteraction, Order, and Location to the selected business. CustomerInteraction ownership is derived through its Customer parent; customer order counts also require the order business ID to match the selected tenant. The helper uses a transaction-local `app.admin_business_id` setting and clears it before returning or re-raising an error. The helper role has column-level SELECT grants for the exact response fields; request-role direct reads of these detail tables remain denied or invisible.

The route activation flag is `RLS_ADMIN_TENANT_DETAIL_ENABLED` and remains off. The function and policies currently exist only in the disposable PostgreSQL integration fixture; no production migration has been created or applied. The integration suite now seeds two businesses and asserts the target tenant's detail fields, revenue/customer/order counts, plan history, and activity; verifies cross-business customer/order exclusion; checks delegated `TENANTS_VIEW` success and inactive Admin denial; and verifies direct request-role reads fail closed.

The route's existing Prisma path remains the default until the matching production migration, restricted runtime role, request-signing setup, and test-environment validation are reviewed and explicitly approved.


## Admin tenant mutation route review — exact permission and write scope (2027-01-01)

The current route permission map in `admin-access.js` assigns:

- `POST /api/admin/businesses/:businessId/status` → `TENANTS_MANAGE`; updates only the selected Business `isOpen` value and records an audit event.
- `POST /api/admin/businesses/:businessId/features` → `FEATURE_FLAGS_MANAGE`; reads and updates the selected Business `adminFeatureFlags` JSON, may update that tenant's WhatsApp connection status, and records an audit event.
- `POST /api/admin/businesses/:businessId/reset-password` → `TENANTS_MANAGE`; finds owner members for the selected business, changes those users' password hashes, revokes their other sessions, and records an audit event in one Prisma transaction.
- `POST /api/admin/businesses/:businessId/delete` remains a 410 tombstone; direct deletion is disabled and the separate Dangerous Actions approval flow is required.

The permission mapping is covered by `tests/admin-access.test.js`. These handlers still perform their data writes through the normal Prisma path; the tenant-detail helper does not protect them. The next RLS implementation tranche must add dedicated permission-rechecking, business-ID-bound mutation helpers and positive/negative disposable PostgreSQL tests before any runtime flag is enabled. Password reset must be treated separately because it crosses from Business ownership into User and Session rows: the helper must derive owner IDs from the requested tenant and preserve session revocation/audit atomicity. Do not broaden the tenant-detail read helper to perform writes.

### First tenant mutation helper: business open/close status

Implemented on `feature/rls-rollout-preparation`:

- `private.set_admin_business_status(TEXT, BOOLEAN)` is SECURITY DEFINER, owned by `rls_context_owner`, revoked from PUBLIC, and executable by the restricted runtime role.
- It rechecks `TENANTS_MANAGE` inside the database, validates the business ID and boolean input, and updates only the requested Business row's `isOpen` column.
- The helper owner has only the required `UPDATE(isOpen)` grant and an RLS UPDATE policy requiring `TENANTS_MANAGE`; direct runtime updates remain unavailable.
- The Admin status route can use the helper only when `RLS_ADMIN_TENANT_MUTATIONS_ENABLED=true`. The flag is not enabled in any environment by this change; the existing Prisma path remains the default.
- Disposable PostgreSQL integration coverage checks successful Super Admin updates, view-only delegated Admin denial, missing-tenant behavior, and denial of direct runtime UPDATE.

This is the first isolated mutation tranche only. Feature flags and password reset remain on their existing paths pending their own narrowly scoped helpers and tests. Audit logging and the business-closed push event remain in the route after a successful helper result.

### Second tenant mutation helper: feature controls

Implemented on `feature/rls-rollout-preparation`:

- `private.set_admin_business_feature_flag(TEXT, TEXT, BOOLEAN)` is SECURITY DEFINER, owned by `rls_context_owner`, revoked from PUBLIC, and executable by the restricted runtime role.
- It rechecks `FEATURE_FLAGS_MANAGE` in the database and accepts only the existing Admin feature catalog: GOOGLE, WHATSAPP, AI, REVIEWS, ORDERS, MENU, QR, and BILLING.
- It changes only the named key in the requested Business row's `adminFeatureFlags` JSONB, preserving all other feature values.
- The helper owner receives only `UPDATE(adminFeatureFlags)` plus a matching RLS update policy. Direct request-role updates remain unavailable.
- The feature route uses this helper only when `RLS_ADMIN_TENANT_MUTATIONS_ENABLED=true`; the legacy Prisma path remains the default while the flag is off.
- Integration coverage checks Super Admin success, per-key update behavior, missing tenant, delegated Admin denial, unsupported feature rejection, and direct update denial.

The existing WhatsApp connection status side effect remains in the route and is not covered by this Business feature-flag helper. It needs a separately scoped connection helper before the runtime mutation flag can be enabled for WhatsApp operations. Audit logging and push notification behavior remain in the route.

### Third tenant mutation helper: owner password reset

Implemented on `feature/rls-rollout-preparation`:

- `private.reset_admin_business_owner_password(TEXT, TEXT, TEXT, TEXT)` is SECURITY DEFINER, owned by `rls_context_owner`, revoked from PUBLIC, and executable by the restricted runtime role.
- It rechecks `TENANTS_MANAGE`, validates the tenant ID, the existing scrypt hash format, the optional current Admin session token hash, and the audit ID.
- Owner user IDs are derived only from `BusinessMember` rows with role `OWNER` for the requested business. The helper updates only those users' `passwordHash` values.
- It revokes those owners' other sessions while preserving the current Admin session when that token belongs to an affected owner account.
- Password update, session revocation, and the `ADMIN_OWNER_PASSWORD_CHANGED` audit record happen inside the same database function/transaction.
- The helper owner has column-level `UPDATE(passwordHash)`, narrowly scoped Session SELECT/DELETE policies and grants, and an audit INSERT policy limited to the expected action/entity and current Admin identity.
- The route uses this helper only when `RLS_ADMIN_TENANT_MUTATIONS_ENABLED=true`; the legacy Prisma transaction remains the default while the flag is off.
- Disposable PostgreSQL tests cover successful reset, exact owner scope, session preservation/revocation, audit creation, missing business, delegated Admin denial, malformed hash rejection, and direct User/Session write denial.

No production migration, database grants, runtime configuration, or feature-flag activation has been performed. The helper remains subject to the new CI run before further rollout work.

## Tenant export — detailed security review (2027-01-01)

Source reviewed: `GET /api/admin/businesses/:businessId/export` in `admin-management.js` (route lines 1887–1924 at review time).

### Current authorization and data flow

- The route calls `requireAdminPermission(..., 'TENANTS_EXPORT')` before reading tenant data.
- It resolves the requested Business by the route parameter, then issues parallel Prisma reads for the business and related datasets.
- The output is an XLSX workbook with 21 sheets. The audit event is written before the response is sent.
- There is currently no RLS-backed export branch or dedicated export runtime flag. This route still uses Prisma directly; the existing tenant-detail and tenant-mutation flags do not protect it.
- The Business lookup and all 18 related Prisma reads now use explicit `select` allowlists matching the workbook columns. This reduces unnecessary server-side column exposure but does not provide database-level isolation.
- The existing route does not export the WhatsApp encrypted access token or Google OAuth token fields: the WhatsApp and Google connection queries already use explicit allowlists. Preserve this exclusion.

### Workbook fields and tenant relationship requirements

| Workbook sheet | Current source | Required tenant binding |
|---|---|---|
| Business Info | Business | Exact Business.id from route parameter; select only fields rendered in the sheet. |
| Owners Members | BusinessMember + User | BusinessMember.businessId; User joined only through those members; allowlisted display/account fields only. |
| Locations | Location | Location.businessId. |
| Customers | Customer | Customer.businessId. Customer contact details and notes are personal data; retain only as required for an authorized export. |
| Customer Activity | CustomerInteraction | CustomerInteraction.customerId → Customer.businessId. |
| Customer Consents | Consent | Consent.customerId → Customer.businessId. |
| Orders | Order | Order.businessId. Includes customer name and phone; treat as personal data. |
| Order Items | OrderItem | OrderItem.orderId → Order.businessId. |
| Reviews | Review | Review.businessId. Review text may contain user-submitted personal information. |
| Menus | Menu | Menu.businessId. |
| Menu Items | MenuItem | MenuItem.menuId → Menu.businessId. |
| QR Codes | SmartQr | SmartQr.businessId. |
| QR Scans | QrScan | QrScan.qrId → SmartQr.businessId. User-agent and referrer are potentially identifying metadata. |
| Campaigns | Campaign | Campaign.businessId. Campaign message content may contain personal data. |
| Campaign Messages | CampaignMessage | CampaignMessage.campaignId → Campaign.businessId. Recipient phone is personal data. |
| Subscription | Subscription | Subscription.businessId. |
| Plan Requests | PlanRequest | PlanRequest.businessId. |
| Google Connections | GoogleConnection | GoogleConnection.businessId; keep tokens and credentials excluded. |
| WhatsApp Connection | WhatsAppConnection | WhatsAppConnection.businessId; keep encrypted/plain access tokens and secrets excluded. |
| Notifications | Notification | Notification.businessId. Notification title/message may contain personal data; export only the fields needed for the stated export purpose. |
| Review Sync Logs | ReviewSyncLog | ReviewSyncLog.businessId. Error strings may include provider response details; review for accidental credential or personal-data leakage. |

### Required implementation gates

1. Introduce a separate `RLS_ADMIN_TENANT_EXPORT_ENABLED` flag, default OFF. Do not reuse `RLS_ADMIN_TENANT_DETAIL_ENABLED` or `RLS_ADMIN_TENANT_MUTATIONS_ENABLED`.
2. Add a dedicated `private.get_admin_business_export(p_business_id TEXT)` helper. It must independently re-check `TENANTS_EXPORT` against the signed, active Admin identity. Application middleware alone is not sufficient.
3. The helper must return only the allowlisted workbook fields and bind every direct and indirect child query to the exact requested Business.id. It must not return User password hashes, Session data, OAuth tokens, WhatsApp tokens, integration secrets, or unrelated notification rows.
4. Grant the non-login helper owner only the exact SELECT columns needed for the workbook. Do not grant the runtime role direct SELECT on the tenant data tables to make this work.
5. Keep the workbook generation and filename/response behavior in the route, but use the helper's JSON result as its only data source when the flag is enabled. Preserve the existing Prisma fallback while the flag remains OFF.
6. Add disposable PostgreSQL fixtures for two businesses with deliberately distinguishable records in every direct and indirect relation. Assert that an export of tenant A contains no tenant B identifiers, names, phone numbers, message content, menu items, scans, interactions, consents, campaign messages, order items, notifications, or sync logs.
7. Test Super Admin success, an Admin with TENANTS_EXPORT success, an Admin without TENANTS_EXPORT denied, inactive Admin denied, missing tenant returns 404/null, direct runtime reads denied, and helper execution without a valid signed identity denied.
8. Add explicit negative assertions that exported JSON contains no credential-like fields (passwordHash, token, accessToken, secret, auth, refreshToken). Do not log or persist the export payload in audit metadata; retain only actor, tenant ID, format, and sheet count.
9. Review the privacy scope of customer contacts/notes, review text, campaign message content, recipient phones, notification bodies, QR scan metadata, and sync error strings. Do not silently broaden the existing workbook's content during the RLS conversion.

### Readiness decision

The export route is **not yet RLS-ready**. Its current application permission gate is useful but does not provide database-level isolation. The Prisma Business and relation selects have now been narrowed to the workbook fields. The current disposable RLS fixture does not yet define the complete export table set (including Menu/MenuItem, SmartQr/QrScan, Campaign/CampaignMessage, Consent, OrderItem, WhatsAppConnection, and Notification). The dedicated helper must not be authored against incomplete fixture tables: first add faithful minimal fixture schemas and seed two-tenant records for every sheet, then implement the helper and exact column grants/policies. This is a required dependency, not a reason to weaken coverage. No production migration, grant, policy, or runtime flag change is authorized by this review.

### Export query field allowlists (2027-01-01)

The Prisma fallback now selects only fields rendered in the workbook for all 18 related model queries, in addition to the Business lookup. Credential-bearing fields remain excluded from GoogleConnection and WhatsAppConnection. The export still contains the same 21 workbook sheets and retains the current audit event and XLSX response behavior. This is a data-minimization improvement only; it is not an RLS boundary and the runtime export flag has not been added or enabled.

### Tenant export helper implementation (2027-01-01)

- Added the disposable fixture's missing export relations and required columns, including Menu/MenuItem, SmartQr/QrScan, Consent, Campaign/CampaignMessage, WhatsAppConnection, and OrderItem.
- Added tenant-bound SELECT policies for direct Business-owned tables and indirect child tables. Indirect relations are scoped through their parent Customer, Menu, SmartQr, Campaign, or Order.
- Added `private.get_admin_business_export(p_business_id TEXT)`, a SECURITY DEFINER helper owned by the restricted `rls_context_owner`. It independently checks `TENANTS_EXPORT`, sets transaction-local tenant context, builds only the allowlisted export fields, clears context on success/error, and excludes password hashes and provider credentials.
- The export route now uses this helper only when `RLS_ADMIN_TENANT_EXPORT_ENABLED === 'true'`; otherwise it retains the existing Prisma fallback with narrowed field selects. The flag is not set or enabled by this change.
- Added integration coverage for tenant A/B marker separation across direct and indirect relations, missing tenant, view-only delegated Admin denial, inactive Admin denial, credential-field absence, and direct runtime Customer read denial.
- Existing XLSX sheet generation, audit event and response headers remain in the route after the data-source selection.

### Validation caveat

The helper and fixture changes require disposable PostgreSQL CI to validate exact column compatibility and RLS policy composition. The implementation is not considered ready for runtime activation until that run passes and any migration/test failures are fixed. No production schema or permissions were changed.

### Disposable CI result and rollout boundary (2027-01-01)

- Corrected full security workflow run **#961** (commit `35d0ddf64f4fd796a947a897832620a5ab3c5648`) completed successfully.
- Confirmed successful steps: JavaScript syntax, Prisma schema validation, signed RLS identity context on disposable PostgreSQL, two-business database tenant isolation, tenant authorization isolation, and security/error-page tests.
- The export helper and its export-specific policies currently live in `tests/fixtures/rls_identity_context.sql` for the disposable PostgreSQL proof. They have **not** been promoted into a deployable production migration or installed in either Supabase project.
- The route branch remains guarded by `RLS_ADMIN_TENANT_EXPORT_ENABLED === 'true'`. Keep the flag unset/OFF: the helper's existence in the test fixture does not mean it exists in a deployed database.
- Before any test-environment activation, prepare a reviewed additive migration after verifying the real database principals, private schema, helper dependencies, table ownership, existing policies, exact production column types, and rollback behavior. Then run migration-level tests against a disposable database built from the same migration sequence.
- No production schema, grants, policies, runtime environment variables, merge, or deployment were changed by this tranche.

- Follow-up hardening: export audit metadata now records only the event's tenant entity ID, `format: xlsx`, and `sheetCount`; it no longer duplicates the business name. The integration test also checks that every one of the 21 workbook data keys is present with the expected array/singleton shape.

### Migration preparation checkpoint — testing database unavailable (2027-01-01)

- Rechecked the connected Supabase project `reputetech-admin-testing` (ref `kteoyixrmhdbjepixeyp`). A restore request was accepted; the latest project status is `COMING_UP`, but the database catalog tool still returns “Database is possibly not accessible at the moment”.
- No SQL was executed and no schema or policy changes were made. The project is still starting; catalog verification remains blocked until it reports `ACTIVE_HEALTHY`.
- Because the actual testing catalog is unavailable, the export migration cannot yet be safely authored or validated. The fixture alone is not sufficient evidence for live column types, existing policy names, ownership, role membership, schema grants, function-owner privileges, or pre-existing table policies.
- Do not create a production-targeted migration from the disposable fixture. Next safe step is to resume the testing project deliberately, then run read-only catalog queries for all 21 export-sheet relations, relevant constraints/indexes, role attributes/memberships, existing RLS flags/policies, and the `private` schema. Only after reconciliation should an additive migration be generated and tested on a disposable database.
- Export route and audit metadata CI run **#963** passed. Complete export payload-shape test run **#964** passed. Documentation-only run **#965** is still in progress at this checkpoint.
- Runtime flag remains unset/OFF; no testing or production database changes, merge, or deployment were performed.
