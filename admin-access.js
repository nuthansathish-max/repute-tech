import crypto from 'node:crypto';

export const ADMIN_PERMISSION_CATALOG = Object.freeze([
  { key:'MASTER_OVERVIEW_VIEW', dashboard:'Master Overview', action:'View', group:'Platform Governance' },
  { key:'TENANTS_VIEW', dashboard:'Tenant Workspaces', action:'View', group:'Platform Governance' },
  { key:'TENANTS_MANAGE', dashboard:'Tenant Workspaces', action:'Manage', group:'Platform Governance' },
  { key:'TENANTS_EXPORT', dashboard:'Tenant Workspaces', action:'Export', group:'Platform Governance' },
  { key:'USERS_VIEW', dashboard:'Users & IAM', action:'View', group:'Platform Governance' },
  { key:'USERS_MANAGE', dashboard:'Users & IAM', action:'Manage', group:'Platform Governance' },
  { key:'PLATFORM_ANALYTICS_VIEW', dashboard:'Platform Analytics', action:'View', group:'Platform Governance' },
  { key:'PLATFORM_ANALYTICS_EXPORT', dashboard:'Platform Analytics', action:'Export', group:'Platform Governance' },
  { key:'BUSINESS_HEALTH_VIEW', dashboard:'Business Health', action:'View', group:'Platform Governance' },
  { key:'BUSINESS_HEALTH_MANAGE', dashboard:'Business Health', action:'Manage', group:'Platform Governance' },
  { key:'SUBSCRIPTIONS_VIEW', dashboard:'Subscriptions & Plans', action:'View', group:'Platform Governance' },
  { key:'SUBSCRIPTIONS_MANAGE', dashboard:'Subscriptions & Plans', action:'Manage', group:'Platform Governance' },
  { key:'REVENUE_VIEW', dashboard:'Platform Revenue & Billing', action:'View', group:'Financials & Ledger' },
  { key:'BILLING_VIEW', dashboard:'Platform Revenue & Billing', action:'View billing', group:'Financials & Ledger' },
  { key:'BILLING_MANAGE', dashboard:'Platform Revenue & Billing', action:'Manage billing', group:'Financials & Ledger' },
  { key:'FEATURE_FLAGS_VIEW', dashboard:'Feature Flags & Entitlements', action:'View', group:'Platform Governance' },
  { key:'FEATURE_FLAGS_MANAGE', dashboard:'Feature Flags & Entitlements', action:'Configure', group:'Platform Governance' },
  { key:'ANNOUNCEMENTS_VIEW', dashboard:'Announcements', action:'View', group:'Platform Governance' },
  { key:'ANNOUNCEMENTS_MANAGE', dashboard:'Announcements', action:'Create / publish / edit', group:'Platform Governance' },
  { key:'REVIEWS_VIEW', dashboard:'Reviews & AI Pipeline', action:'View', group:'Infrastructure & Gateways' },
  { key:'REVIEWS_MANAGE', dashboard:'Reviews & AI Pipeline', action:'Manage', group:'Infrastructure & Gateways' },
  { key:'AI_USAGE_VIEW', dashboard:'AI Usage & Tokens', action:'View', group:'Infrastructure & Gateways' },
  { key:'AI_USAGE_MANAGE', dashboard:'AI Usage & Tokens', action:'Manage', group:'Infrastructure & Gateways' },
  { key:'GOOGLE_API_VIEW', dashboard:'Google Business API', action:'View', group:'Infrastructure & Gateways' },
  { key:'GOOGLE_API_MANAGE', dashboard:'Google Business API', action:'Manage', group:'Infrastructure & Gateways' },
  { key:'WHATSAPP_API_VIEW', dashboard:'WhatsApp Cloud', action:'View', group:'Infrastructure & Gateways' },
  { key:'WHATSAPP_API_MANAGE', dashboard:'WhatsApp Cloud', action:'Manage', group:'Infrastructure & Gateways' },
  { key:'WEBHOOKS_VIEW', dashboard:'Webhooks & Event Bus', action:'View', group:'Infrastructure & Gateways' },
  { key:'WEBHOOKS_MANAGE', dashboard:'Webhooks & Event Bus', action:'Manage', group:'Infrastructure & Gateways' },
  { key:'MENU_QR_VIEW', dashboard:'Digital Menu & QR', action:'View', group:'Infrastructure & Gateways' },
  { key:'MENU_QR_MANAGE', dashboard:'Digital Menu & QR', action:'Manage', group:'Infrastructure & Gateways' },
  { key:'ORDERS_VIEW', dashboard:'Platform Orders', action:'View', group:'Financials & Ledger' },
  { key:'ORDERS_MANAGE', dashboard:'Platform Orders', action:'Manage', group:'Financials & Ledger' },
  { key:'INVOICES_VIEW', dashboard:'Invoices & GST Tax', action:'View', group:'Financials & Ledger' },
  { key:'INVOICES_MANAGE', dashboard:'Invoices & GST Tax', action:'Manage', group:'Financials & Ledger' },
  { key:'PAYOUTS_VIEW', dashboard:'Payouts & Gateways', action:'View', group:'Financials & Ledger' },
  { key:'PAYOUTS_MANAGE', dashboard:'Payouts & Gateways', action:'Manage', group:'Financials & Ledger' },
  { key:'AUDIT_LOGS_VIEW', dashboard:'Audit Logs', action:'View', group:'Security & Config' },
  { key:'AUDIT_LOGS_EXPORT', dashboard:'Audit Logs', action:'Export', group:'Security & Config' },
  { key:'BILLING_TIERS_VIEW', dashboard:'Billing Tiers', action:'View', group:'Security & Config' },
  { key:'BILLING_TIERS_MANAGE', dashboard:'Billing Tiers', action:'Manage', group:'Security & Config' },
  { key:'NOTIFICATIONS_VIEW', dashboard:'Notifications & Alerts', action:'View', group:'Security & Config' },
  { key:'NOTIFICATIONS_MANAGE', dashboard:'Notifications & Alerts', action:'Manage', group:'Security & Config' },
  { key:'PAYMENTS_VIEW', dashboard:'Payment permissions', action:'View payments', group:'Payment permissions' },
  { key:'PAYMENTS_CONFIGURE_UPI', dashboard:'Payment permissions', action:'Configure UPI', group:'Payment permissions' },
  { key:'PAYMENTS_VERIFY', dashboard:'Payment permissions', action:'Verify payments', group:'Payment permissions' },
  { key:'PAYMENTS_APPROVE', dashboard:'Payment permissions', action:'Approve payments', group:'Payment permissions' },
  { key:'PAYMENTS_REFUND', dashboard:'Payment permissions', action:'Refund payments', group:'Payment permissions' },
  { key:'SUBSCRIPTIONS_ACTIVATE', dashboard:'Payment permissions', action:'Activate subscriptions', group:'Payment permissions' },
  { key:'PAYMENTS_EXPORT', dashboard:'Payment permissions', action:'Export payment data', group:'Payment permissions' },
  { key:'PAYMENT_PERMISSIONS_MANAGE', dashboard:'Payment permissions', action:'Delegate payment permissions', group:'Owner-only controls', superAdminOnly:true },
  { key:'PLATFORM_SETTINGS_VIEW', dashboard:'Platform Settings', action:'View', group:'Owner-only controls', superAdminOnly:true },
  { key:'PLATFORM_SETTINGS_MANAGE', dashboard:'Platform Settings', action:'Manage', group:'Owner-only controls', superAdminOnly:true },
  { key:'ADMIN_ACCOUNTS_MANAGE', dashboard:'Admin Accounts & RBAC', action:'Manage', group:'Owner-only controls', superAdminOnly:true },
  { key:'DANGEROUS_ACTIONS_MANAGE', dashboard:'Dangerous Actions', action:'Manage', group:'Owner-only controls', superAdminOnly:true },
  { key:'EMERGENCY_KILL_SWITCH_MANAGE', dashboard:'Emergency Kill Switch', action:'Manage', group:'Owner-only controls', superAdminOnly:true },
  { key:'SECURITY_2FA_ADMIN', dashboard:'Two-Factor Authentication', action:'Manage other accounts', group:'Owner-only controls', superAdminOnly:true }
]);

export const ADMIN_PERMISSION_KEYS = Object.freeze(ADMIN_PERMISSION_CATALOG.map(item => item.key));
export const ADMIN_SUPER_ADMIN_ONLY_PERMISSION_KEYS = Object.freeze(ADMIN_PERMISSION_CATALOG.filter(item => item.superAdminOnly).map(item => item.key));
export const ADMIN_DELEGABLE_PERMISSION_KEYS = Object.freeze(ADMIN_PERMISSION_CATALOG.filter(item => !item.superAdminOnly && item.key !== 'PAYMENT_PERMISSIONS_MANAGE').map(item => item.key));
const SUPER_ADMIN_PERMISSIONS = new Set(ADMIN_PERMISSION_KEYS);
const ADMIN_PERMISSION_IMPLIED_VIEWS = Object.freeze({
  TENANTS_MANAGE:'TENANTS_VIEW',
  TENANTS_EXPORT:'TENANTS_VIEW',
  USERS_MANAGE:'USERS_VIEW',
  PLATFORM_ANALYTICS_EXPORT:'PLATFORM_ANALYTICS_VIEW',
  BUSINESS_HEALTH_MANAGE:'BUSINESS_HEALTH_VIEW',
  SUBSCRIPTIONS_MANAGE:'SUBSCRIPTIONS_VIEW',
  BILLING_MANAGE:'BILLING_VIEW',
  FEATURE_FLAGS_MANAGE:'FEATURE_FLAGS_VIEW',
  ANNOUNCEMENTS_MANAGE:'ANNOUNCEMENTS_VIEW',
  REVIEWS_MANAGE:'REVIEWS_VIEW',
  AI_USAGE_MANAGE:'AI_USAGE_VIEW',
  GOOGLE_API_MANAGE:'GOOGLE_API_VIEW',
  WHATSAPP_API_MANAGE:'WHATSAPP_API_VIEW',
  WEBHOOKS_MANAGE:'WEBHOOKS_VIEW',
  MENU_QR_MANAGE:'MENU_QR_VIEW',
  ORDERS_MANAGE:'ORDERS_VIEW',
  INVOICES_MANAGE:'INVOICES_VIEW',
  PAYOUTS_MANAGE:'PAYOUTS_VIEW',
  AUDIT_LOGS_EXPORT:'AUDIT_LOGS_VIEW',
  BILLING_TIERS_MANAGE:'BILLING_TIERS_VIEW',
  NOTIFICATIONS_MANAGE:'NOTIFICATIONS_VIEW',
  PAYMENTS_CONFIGURE_UPI:'PAYMENTS_VIEW',
  PAYMENTS_VERIFY:'PAYMENTS_VIEW',
  PAYMENTS_APPROVE:'PAYMENTS_VIEW',
  PAYMENTS_REFUND:'PAYMENTS_VIEW',
  SUBSCRIPTIONS_ACTIVATE:'PAYMENTS_VIEW',
  PAYMENTS_EXPORT:'PAYMENTS_VIEW'
});

export const ADMIN_PERMISSION_TEMPLATES = Object.freeze({
  SUPPORT: {
    label:'Support Admin',
    description:'Customer support and issue follow-up. No finance or platform configuration.',
    permissions:['MASTER_OVERVIEW_VIEW','TENANTS_VIEW','USERS_VIEW','BUSINESS_HEALTH_VIEW','SUBSCRIPTIONS_VIEW','REVIEWS_VIEW','NOTIFICATIONS_VIEW']
  },
  OPERATIONS: {
    label:'Operations Admin',
    description:'Daily tenant operations, announcements, orders and workspace tools.',
    permissions:['MASTER_OVERVIEW_VIEW','TENANTS_VIEW','TENANTS_MANAGE','BUSINESS_HEALTH_VIEW','BUSINESS_HEALTH_MANAGE','SUBSCRIPTIONS_VIEW','ANNOUNCEMENTS_VIEW','ANNOUNCEMENTS_MANAGE','MENU_QR_VIEW','MENU_QR_MANAGE','ORDERS_VIEW','ORDERS_MANAGE','NOTIFICATIONS_VIEW','NOTIFICATIONS_MANAGE']
  },
  FINANCE: {
    label:'Finance Admin',
    description:'Financial reporting and invoice workflows. Sensitive payment actions remain separately assigned.',
    permissions:['MASTER_OVERVIEW_VIEW','REVENUE_VIEW','BILLING_VIEW','BILLING_TIERS_VIEW','SUBSCRIPTIONS_VIEW','INVOICES_VIEW','INVOICES_MANAGE','PAYOUTS_VIEW','PAYMENTS_VIEW','PAYMENTS_VERIFY']
  },
  TECHNICAL: {
    label:'Technical Admin',
    description:'Integrations, platform diagnostics and technical configuration without owner-only controls.',
    permissions:['MASTER_OVERVIEW_VIEW','BUSINESS_HEALTH_VIEW','FEATURE_FLAGS_VIEW','FEATURE_FLAGS_MANAGE','AI_USAGE_VIEW','AI_USAGE_MANAGE','GOOGLE_API_VIEW','GOOGLE_API_MANAGE','WHATSAPP_API_VIEW','WHATSAPP_API_MANAGE','WEBHOOKS_VIEW','WEBHOOKS_MANAGE','MENU_QR_VIEW','MENU_QR_MANAGE']
  },
  ANALYST: {
    label:'Analyst Admin',
    description:'Read-only platform, business and revenue reporting.',
    permissions:['MASTER_OVERVIEW_VIEW','PLATFORM_ANALYTICS_VIEW','PLATFORM_ANALYTICS_EXPORT','BUSINESS_HEALTH_VIEW','REVENUE_VIEW','BILLING_VIEW','AI_USAGE_VIEW','AUDIT_LOGS_VIEW']
  },
  CUSTOM: {
    label:'Custom Admin',
    description:'Start with no permissions and choose each permission individually.',
    permissions:[]
  }
});

let tableSetupPromise = null;

/**
 * Additive, idempotent setup for the separate Admin access store.
 * This deliberately does not modify User.role or BusinessMember records.
 */
export async function ensureAdminAccessTables(prisma) {
  if (!tableSetupPromise) {
    tableSetupPromise = (async () => {
      await prisma.$executeRawUnsafe(`CREATE TABLE IF NOT EXISTS "AdminAccess" (
        "id" TEXT PRIMARY KEY,
        "userId" TEXT NOT NULL UNIQUE REFERENCES "User"("id") ON DELETE CASCADE,
        "role" TEXT NOT NULL CHECK ("role" IN ('ADMIN','SUPER_ADMIN')),
        "isActive" BOOLEAN NOT NULL DEFAULT TRUE,
        "grantedByUserId" TEXT,
        "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
        "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP
      )`);
      await prisma.$executeRawUnsafe(`CREATE TABLE IF NOT EXISTS "AdminPermission" (
        "id" TEXT PRIMARY KEY,
        "adminAccessId" TEXT NOT NULL REFERENCES "AdminAccess"("id") ON DELETE CASCADE,
        "permission" TEXT NOT NULL,
        "grantedByUserId" TEXT,
        "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
        UNIQUE ("adminAccessId","permission")
      )`);
      await prisma.$executeRawUnsafe(`CREATE TABLE IF NOT EXISTS "AdminInvitation" (
        "id" TEXT PRIMARY KEY,
        "email" TEXT NOT NULL,
        "name" TEXT NOT NULL,
        "tokenHash" TEXT NOT NULL UNIQUE,
        "status" TEXT NOT NULL DEFAULT 'PENDING' CHECK ("status" IN ('PENDING','ACCEPTED','EXPIRED','REVOKED')),
        "invitedByUserId" TEXT NOT NULL,
        "acceptedUserId" TEXT,
        "expiresAt" TIMESTAMP(3) NOT NULL,
        "acceptedAt" TIMESTAMP(3),
        "revokedAt" TIMESTAMP(3),
        "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
        "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP
      )`);
      await prisma.$executeRawUnsafe('CREATE INDEX IF NOT EXISTS "AdminPermission_access_idx" ON "AdminPermission" ("adminAccessId")');
      await prisma.$executeRawUnsafe('CREATE INDEX IF NOT EXISTS "AdminInvitation_email_status_idx" ON "AdminInvitation" (LOWER("email"),"status")');
      await prisma.$executeRawUnsafe('CREATE INDEX IF NOT EXISTS "AdminInvitation_expiry_idx" ON "AdminInvitation" ("status","expiresAt")');
      await prisma.$executeRawUnsafe(`CREATE UNIQUE INDEX IF NOT EXISTS "AdminInvitation_one_pending_per_email"
        ON "AdminInvitation" (LOWER("email")) WHERE "status"='PENDING'`);
      return true;
    })().catch(error => {
      tableSetupPromise = null;
      throw error;
    });
  }
  return tableSetupPromise;
}

/** Resolve an access row into a safe, normalized permission snapshot. */
export function resolveAdminAccess(record, permissions = []) {
  if (!record || record.isActive !== true) return null;
  if (!['ADMIN', 'SUPER_ADMIN'].includes(record.role)) return null;
  const granted = record.role === 'SUPER_ADMIN'
    ? [...SUPER_ADMIN_PERMISSIONS]
    : [...new Set(permissions.filter(value => ADMIN_DELEGABLE_PERMISSION_KEYS.includes(value)))];
  for (const [action, view] of Object.entries(ADMIN_PERMISSION_IMPLIED_VIEWS)) {
    if (granted.includes(action) && !granted.includes(view)) granted.push(view);
  }
  return Object.freeze({
    id: record.id,
    userId: record.userId,
    role: record.role,
    permissions: Object.freeze(granted)
  });
}

export function hasAdminPermission(access, permission) {
  if (!access || !ADMIN_PERMISSION_KEYS.includes(permission)) return false;
  if (permission === 'PAYMENT_PERMISSIONS_MANAGE' && access.role !== 'SUPER_ADMIN') return false;
  if (ADMIN_SUPER_ADMIN_ONLY_PERMISSION_KEYS.includes(permission) && access.role !== 'SUPER_ADMIN') return false;
  return access.role === 'SUPER_ADMIN' || access.permissions.includes(permission);
}

export async function getAdminAccessStatusForUser(prisma, userId) {
  await ensureAdminAccessTables(prisma);
  const rows = await prisma.$queryRawUnsafe(
    'SELECT "role","isActive" FROM "AdminAccess" WHERE "userId"=$1 LIMIT 1',
    userId
  );
  return rows?.[0] || null;
}

export async function getAdminAccessForUser(prisma, userId) {
  await ensureAdminAccessTables(prisma);
  const rows = await prisma.$queryRawUnsafe(
    'SELECT "id","userId","role","isActive" FROM "AdminAccess" WHERE "userId"=$1 LIMIT 1',
    userId
  );
  const record = rows?.[0];
  if (!record || record.isActive !== true) return null;
  if (record.role === 'SUPER_ADMIN') return resolveAdminAccess(record);
  const grants = await prisma.$queryRawUnsafe(
    'SELECT "permission" FROM "AdminPermission" WHERE "adminAccessId"=$1',
    record.id
  );
  return resolveAdminAccess(record, (grants || []).map(row => row.permission));
}

/** Only an active AdminAccess SUPER_ADMIN grant provides global business scope. */
export async function hasGlobalSuperAdminAccess(prisma, userId) {
  const access = await getAdminAccessForUser(prisma, userId);
  return access?.role === 'SUPER_ADMIN';
}

export function getAdminRoutePermission(pathname, method='GET') {
  const path = String(pathname || '').split('?')[0];
  const verb = String(method || 'GET').toUpperCase();
  const exact = (p, permission) => path === p ? permission : null;
  if (path.startsWith('/api/admin/push-')) return verb === 'GET' ? 'NOTIFICATIONS_VIEW' : 'NOTIFICATIONS_MANAGE';
  if (path.startsWith('/api/admin/businesses/') && path.endsWith('/export')) return 'TENANTS_EXPORT';
  if (path.startsWith('/api/admin/businesses/') && path.endsWith('/features')) return 'FEATURE_FLAGS_MANAGE';
  if (path.startsWith('/api/admin/businesses/') && (path.endsWith('/status') || path.endsWith('/reset-password'))) return 'TENANTS_MANAGE';
  if (path === '/api/admin/businesses' || path === '/api/admin/new-businesses' || /^\/api\/admin\/businesses\/[^/]+$/.test(path)) return 'TENANTS_VIEW';
  if (path === '/api/admin/users') return 'USERS_VIEW';
  if (path.startsWith('/api/admin/plans/') && (verb !== 'GET' || path.endsWith('/features') || path.endsWith('/delete'))) return 'BILLING_TIERS_MANAGE';
  if (path === '/api/admin/plans') return verb === 'GET' ? 'BILLING_TIERS_VIEW' : 'BILLING_TIERS_MANAGE';
  if (path === '/api/admin/analytics') return 'PLATFORM_ANALYTICS_VIEW';
  if (path === '/api/admin/orders') return verb === 'GET' ? 'ORDERS_VIEW' : 'ORDERS_MANAGE';
  if (path === '/api/admin/reviews') return verb === 'GET' ? 'REVIEWS_VIEW' : 'REVIEWS_MANAGE';
  if (path === '/api/admin/ai-usage') return verb === 'GET' ? 'AI_USAGE_VIEW' : 'AI_USAGE_MANAGE';
  if (path === '/api/admin/business-health') return 'BUSINESS_HEALTH_VIEW';
  if (path === '/api/admin/platform-settings') return 'PLATFORM_SETTINGS_MANAGE';
  if (path === '/api/admin/integrations') return ['MASTER_OVERVIEW_VIEW','GOOGLE_API_VIEW','WHATSAPP_API_VIEW'];
  if (path === '/api/admin/google-review-sync') return verb === 'GET' ? 'GOOGLE_API_VIEW' : 'GOOGLE_API_MANAGE';
  if (path === '/api/admin/menus') return 'MENU_QR_VIEW';
  if (path === '/api/admin/webhooks-event-bus') return verb === 'GET' ? 'WEBHOOKS_VIEW' : 'WEBHOOKS_MANAGE';
  if (path.startsWith('/api/admin/webhooks-event-bus/')) return 'WEBHOOKS_MANAGE';
  if (path === '/api/admin/audit') return 'AUDIT_LOGS_VIEW';
  if (path === '/api/admin/alert-actions') return verb === 'GET' ? 'NOTIFICATIONS_VIEW' : 'NOTIFICATIONS_MANAGE';
  if (path === '/api/admin/system') return 'MASTER_OVERVIEW_VIEW';
  if (path === '/api/admin/announcements' || path.startsWith('/api/admin/announcements/')) return verb === 'GET' ? 'ANNOUNCEMENTS_VIEW' : 'ANNOUNCEMENTS_MANAGE';
  return null;
}

export function createAdminInvitationToken(tokenHash) {
  const token = crypto.randomBytes(32).toString('hex');
  return { token, tokenDigest: tokenHash(token) };
}
