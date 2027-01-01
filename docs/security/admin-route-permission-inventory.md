# Admin request-route permission inventory

## Purpose and status

This document records the current Admin HTTP route permission gate from `admin-management.js`, `admin-access.js`, `admin-invitations.js`, `admin-two-factor.js`, and `admin-dangerous-actions.js`. It is a source audit, not a database policy migration or proof that the corresponding SQL columns and tenant relationships are correctly constrained.

The production entrypoint is `production.js → bootstrap.js → server.js → server (1).js`. Admin route registration is performed by the Admin modules in that import graph. Keep the separate legacy bootstrap path out of this inventory unless its operational use is confirmed.

## Shared Admin gate

The Admin management `requireAdmin` helper:
1. Resolves the Admin session and active AdminAccess record.
2. Rejects missing or deactivated Admin access.
3. Allows a Super Admin through the Admin management API gate.
4. Allows any active Admin to read their own `/api/admin/permissions/me` response.
5. Resolves every other route through `getAdminRoutePermission(path, method)`.
6. Rejects an unmapped route for ordinary Admins; only Super Admins pass that fallback.

The permission catalog is defined in `admin-access.js`. The browser dashboard's navigation hiding is presentation only; the server-side gate is the security boundary.

## Explicit delegated route map

| Route pattern | Method | Required permission | Notes |
|---|---|---|---|
| `/api/admin/push-config` | GET | `NOTIFICATIONS_VIEW` | Admin's own push configuration response; must not expose another user's subscription secrets. |
| `/api/admin/push-subscriptions` | POST | `NOTIFICATIONS_MANAGE` | Subscription must be bound to the signed-in Admin user. |
| `/api/admin/push-unsubscribe` | POST | `NOTIFICATIONS_MANAGE` | Delete only the current Admin's endpoint. |
| `/api/admin/push-test` | POST | `NOTIFICATIONS_MANAGE` | Queue a test event for the current Admin only. |
| `/api/admin/permissions/me` | GET | Active Admin session | Returns only the current Admin's role and permission set. |
| `/api/admin/new-businesses` | GET | `TENANTS_VIEW` | Business, owner and new-business alert summary. |
| `/api/admin/businesses` | GET | `TENANTS_VIEW` | Tenant list and summary. |
| `/api/admin/businesses/:businessId` | GET | `TENANTS_VIEW` | Tenant detail and linked records. |
| `/api/admin/businesses/:businessId/export` | GET | `TENANTS_EXPORT` | Export path. |
| `/api/admin/businesses/:businessId/status` | POST | `TENANTS_MANAGE` | Business open/closed status. |
| `/api/admin/businesses/:businessId/reset-password` | POST | `TENANTS_MANAGE` | Business account recovery action; must not expose the new password. |
| `/api/admin/businesses/:businessId/features` | POST | `FEATURE_FLAGS_MANAGE` | Tenant feature flag changes. |
| `/api/admin/users` | GET | `USERS_VIEW` | Platform user directory. |
| `/api/admin/plans` | GET | `BILLING_TIERS_VIEW` | Plan catalogue. |
| `/api/admin/plans/:planId` | PATCH | `BILLING_TIERS_MANAGE` | Plan metadata changes. |
| `/api/admin/plans/:planId/features` | POST | `BILLING_TIERS_MANAGE` | Plan feature configuration. |
| `/api/admin/plans/:planId/delete` | POST | `BILLING_TIERS_MANAGE` | Plan deletion. |
| `/api/admin/analytics` | GET | `PLATFORM_ANALYTICS_VIEW` | Platform analytics. |
| `/api/admin/orders` | GET | `ORDERS_VIEW` | Platform order view. |
| `/api/admin/reviews` | GET | `REVIEWS_VIEW` | Review and AI pipeline view. |
| `/api/admin/ai-usage` | GET | `AI_USAGE_VIEW` | AI usage and token view. |
| `/api/admin/business-health` | GET | `BUSINESS_HEALTH_VIEW` | Business health summary. |
| `/api/admin/platform-settings` | GET / POST | `PLATFORM_SETTINGS_MANAGE` | Catalog marks this permission Super Admin only. |
| `/api/admin/integrations` | GET | `MASTER_OVERVIEW_VIEW` OR `GOOGLE_API_VIEW` OR `WHATSAPP_API_VIEW` | Any one of the three mapped permissions is sufficient. |
| `/api/admin/google-review-sync` | GET | `GOOGLE_API_VIEW` | Review sync telemetry. |
| `/api/admin/google-review-sync` | non-GET | `GOOGLE_API_MANAGE` | Management actions, if registered. |
| `/api/admin/menus` | GET | `MENU_QR_VIEW` | Menu/QR fleet view. |
| `/api/admin/webhooks-event-bus` | GET | `WEBHOOKS_VIEW` | Endpoint and delivery telemetry. |
| `/api/admin/webhooks-event-bus` | non-GET | `WEBHOOKS_MANAGE` | Endpoint configuration and test actions. |
| `/api/admin/webhooks-event-bus/*` | non-GET | `WEBHOOKS_MANAGE` | Includes config, disable and test routes. |
| `/api/admin/audit` | GET | `AUDIT_LOGS_VIEW` | Audit event view. |
| `/api/admin/alert-actions` | GET | `NOTIFICATIONS_VIEW` | Alert action list. |
| `/api/admin/alert-actions` | non-GET | `NOTIFICATIONS_MANAGE` | Alert assignment/status update. |
| `/api/admin/system` | GET | `MASTER_OVERVIEW_VIEW` | Platform system overview. |
| `/api/admin/announcements` | GET | `ANNOUNCEMENTS_VIEW` | Announcement list. |
| `/api/admin/announcements` | non-GET | `ANNOUNCEMENTS_MANAGE` | Create/update/publish/cancel. |
| `/api/admin/announcements/*` | GET | `ANNOUNCEMENTS_VIEW` | Includes delivery history. |
| `/api/admin/announcements/*` | non-GET | `ANNOUNCEMENTS_MANAGE` | Includes edit, publish and delete. |

## Explicit action-level permission routes

Several finance/subscription routes do not use the generic `getAdminRoutePermission` lookup. Their handlers call `requireAdminPermission` directly, which is the authoritative gate for these routes.

| Route pattern | Method | Required permission | Additional condition |
|---|---|---|---|
| `/api/admin/businesses/:businessId/export` | GET | `TENANTS_EXPORT` | Business export is audited. |
| `/api/admin/subscription-payment-ledger` | GET | `PAYMENTS_VIEW` | Reads PlanRequest and payment/refund audit metadata. |
| `/api/admin/plan-requests/:requestId/refunds` | POST | `PAYMENTS_REFUND` | Refund amount is checked against the remaining recorded balance. |
| `/api/admin/plan-requests/:requestId/payment-status` | POST | `PAYMENTS_VERIFY` | Also requires `PAYMENTS_APPROVE` when marking a payment PAID. |
| `/api/admin/pending-plan-requests/:requestId/reject` | POST | `SUBSCRIPTIONS_ACTIVATE` | Requires a rejection reason and a still-pending request. |
| `/api/admin/trials` | GET | `SUBSCRIPTIONS_VIEW` | Trial overview. |
| `/api/admin/pending-plan-requests` | GET | `SUBSCRIPTIONS_VIEW` | Pending standard plan requests. |
| `/api/admin/custom-plan-requests/:requestId/quote` | POST | `SUBSCRIPTIONS_MANAGE` | Quote only a pending custom request. |
| `/api/admin/custom-plan-requests` | GET | `SUBSCRIPTIONS_VIEW` | Custom plan request list. |
| `/api/admin/active-subscriptions` | GET | `SUBSCRIPTIONS_VIEW` | Active subscription and owner summary. |
| `/api/admin/unpaid-bills` | GET | `BILLING_VIEW` | Approved unpaid requests. |
| `/api/admin/pending-plan-requests/:requestId/approve` | POST | `SUBSCRIPTIONS_ACTIVATE` | Activates the subscription and records approval. |
| `/api/admin/plans/:planId` | PATCH | `BILLING_TIERS_MANAGE` | Plan catalogue update. |
| `/api/admin/plans/:planId/delete` | POST | `BILLING_TIERS_MANAGE` | Safely deactivates rather than physically deleting history. |
| `/api/admin/plans` | GET | `BILLING_TIERS_VIEW` | Plan catalogue read. |
| `/api/admin/analytics` | GET | `PLATFORM_ANALYTICS_VIEW` | Aggregate platform analytics. |

These explicit handler checks are separate from the generic route map and must be preserved in any route refactor. The generic map returning `null` for one of these paths does not mean that the route is Super Admin-only.

No active Admin-management API route reviewed here relies on the generic unmapped-route fallback. A newly added route that uses only `requireAdmin` and has no generic mapping is rejected for ordinary Admins and remains Super Admin-only until explicitly mapped.

`POST /api/admin/businesses/:businessId/delete` is a deliberate HTTP 410 tombstone. Direct deletion is disabled; the dual-approval Dangerous Actions workflow is the only supported path.

## Separate Admin module gates

| Route family | Current server-side gate | RLS / policy notes |
|---|---|---|
| `/api/admin/access`, `/api/admin/invitations/*`, `/api/admin/access/:userId/permissions`, `/api/admin/access/:userId/status` | Super Admin check in `admin-invitations.js`; public acceptance is token/email-bound. | Exact invitation token, AdminAccess, AdminPermission and audit writes are covered by disposable helper-function tests. The full request-column matrix remains open. |
| `/api/admin/two-factor/*` | Current Admin session; feature switch `ADMIN_TWO_FACTOR_ENABLED` is false. | 2FA is paused. Do not enable it as part of RLS work. If re-enabled later, each secret/challenge must be bound to the current Admin and expiry/single-use rules. |
| `/api/auth/2fa/verify-login` | Login challenge flow; currently paused with the feature switch. | Challenge token is one-time and user-bound. |
| `/api/admin/dangerous-actions/*`, `/api/admin/emergency-readiness/*` | Super Admin-only `currentAdmin` gate. Destructive actions require fresh password, a confirmation phrase, a different approving Super Admin, and an active pending request. | DangerousAction/Incident/RecoveryRecord and the guarded business-deletion transaction need explicit column and relationship policies. Current helper records are not proof of backup/restore success. |

## Request-side RLS work still required

The permission gate above does not by itself make a query safe under RLS. For every route, the next inventory pass must record:
- exact Prisma/raw-SQL tables and selected columns;
- exact INSERT/UPDATE/DELETE columns;
- the authenticated actor and permission key;
- whether the operation is request-scoped or a worker handoff;
- tenant joins and relationship predicates (including nested members, subscriptions, owners and related records);
- positive and negative tests for same-tenant, cross-tenant, inactive Admin, ordinary Admin, Super Admin, unauthenticated and expired-session cases.

Highest-priority areas are Admin management's multi-table business/billing queries, invitation acceptance and role changes, Admin push-subscription ownership, webhook endpoint secret handling, and the dual-approval business deletion transaction. This document does not authorize a production policy or grant.
