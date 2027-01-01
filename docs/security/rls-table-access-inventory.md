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
