import { PrismaClient } from '@prisma/client';
import { getCookie, tokenHash } from './auth.js';
import { isPlanFeatureEnabled } from './feature-entitlements.js';
import { getAdminAccessForUser } from './admin-access.js';

const prisma = new PrismaClient();

export const PERMISSION_KEYS = [
  'DASHBOARD','REVIEWS','AI','QR','MENU','CUSTOMERS',
  'WHATSAPP','ANALYTICS','BILLING','ORDERS','PRICING','STAFF','SETTINGS'
];

export const DEFAULT_PERMISSIONS = Object.fromEntries(PERMISSION_KEYS.map(k => [k, false]));

const permissionColumnReady = prisma.$executeRawUnsafe(
  'ALTER TABLE "BusinessMember" ADD COLUMN IF NOT EXISTS "permissions" JSONB NOT NULL DEFAULT \'{}\'::jsonb'
).catch(() => 0);

async function currentUser(req, prismaClient = prisma) {
  const token = getCookie(req, 'rp_session');
  if (!token) return null;
  const session = await prismaClient.session.findUnique({
    where: { tokenHash: tokenHash(token) },
    include: { user: true }
  });
  if (!session || session.expiresAt < new Date()) return null;
  return session.user;
}

function normalizePermissions(value) {
  const source = value && typeof value === 'object' ? value : {};
  return Object.fromEntries(PERMISSION_KEYS.map(k => [k, source[k] === true]));
}

function isResourceScopedPath(path) {
  return /^\/api\/reviews\/[^/]+(?:\/|$)/.test(path) ||
    /^\/api\/menus\/[^/]+(?:\/|$)/.test(path) ||
    /^\/api\/customers\/[^/]+(?:\/|$)/.test(path) ||
    (/^\/api\/qr\/[^/]+(?:\/|$)/.test(path) && !/^\/api\/qr\/[^/]+\/scan$/.test(path)) ||
    /^\/api\/.*orders\/[^/]+(?:\/|$)/.test(path) ||
    /^\/billing-pos\/invoice\/[^/]+(?:\/|$)/.test(path);
}

async function businessIdForRequest(req, prismaClient = prisma) {
  const path = req.path;
  // A route/resource's tenant identity always outranks caller-supplied body or
  // query values. Otherwise a request could name tenant A while targeting a
  // resource owned by tenant B and inherit A's permission grant.
  if (req.params?.businessId) return String(req.params.businessId);

  const businessRouteMatch = path.match(/^\/api\/businesses\/([^/]+)/);
  if (businessRouteMatch) return businessRouteMatch[1];

  // Resolve tenant IDs embedded in nonstandard business routes before any membership fallback.
  const singularBusinessMatch = path.match(/^\/api\/business\/([^/]+)/);
  if (singularBusinessMatch) return singularBusinessMatch[1];

  const whatsappStatusMatch = path.match(/^\/api\/whatsapp\/status\/([^/]+)/);
  if (whatsappStatusMatch) return whatsappStatusMatch[1];

  const billingInvoiceMatch = path.match(/^\/billing-pos\/invoice\/([^/]+)/);
  if (billingInvoiceMatch) {
    const row = await prismaClient.order.findUnique({ where: { id: billingInvoiceMatch[1] }, select: { businessId: true } });
    return row?.businessId || null;
  }

  const reviewMatch = path.match(/^\/api\/reviews\/([^/]+)/);
  if (reviewMatch) {
    const row = await prismaClient.review.findUnique({ where: { id: reviewMatch[1] }, select: { businessId: true } });
    return row?.businessId || null;
  }

  const menuMatch = path.match(/^\/api\/menus\/([^/]+)/);
  if (menuMatch) {
    const row = await prismaClient.menu.findUnique({ where: { id: menuMatch[1] }, select: { businessId: true } });
    if (row) return row.businessId;
    const item = await prismaClient.menuItem.findUnique({
      where: { id: menuMatch[1] },
      select: { menu: { select: { businessId: true } } }
    });
    return item?.menu?.businessId || null;
  }

  const customerMatch = path.match(/^\/api\/customers\/([^/]+)/);
  if (customerMatch) {
    const row = await prismaClient.customer.findUnique({ where: { id: customerMatch[1] }, select: { businessId: true } });
    return row?.businessId || null;
  }

  const qrMatch = path.match(/^\/api\/qr\/([^/]+)/);
  if (qrMatch && !path.endsWith('/scan')) {
    const row = await prismaClient.smartQr.findUnique({ where: { id: qrMatch[1] }, select: { businessId: true } });
    return row?.businessId || null;
  }

  const orderMatch = path.match(/^\/api\/.*orders\/([^/]+)/);
  if (orderMatch) {
    const row = await prismaClient.order.findUnique({ where: { id: orderMatch[1] }, select: { businessId: true } });
    return row?.businessId || null;
  }

  // A missing private resource must not fall through to a caller-supplied tenant ID.
  if (isResourceScopedPath(path)) return null;

  // Body/query tenant IDs are used only for collection/create routes that do
  // not identify an existing tenant-owned resource in the URL.
  const direct = req.body?.businessId || req.query?.businessId;
  if (direct) return String(direct);

  return null;
}

function permissionForPath(path, method) {
  if (path.includes('/staff') || path.includes('/members')) return 'STAFF';
  if (path.includes('/billing') || path === '/api/billing-pos') return 'BILLING';
  if (path.includes('/orders')) return 'ORDERS';
  if (path.includes('/analytics')) return 'ANALYTICS';
  if (path.includes('/ai-settings') || (path.startsWith('/api/reviews/') && path.includes('ai-'))) return 'AI';
  if (path.includes('/reviews') || path.startsWith('/api/reviews') || path.includes('/google/')) return 'REVIEWS';
  if (path.includes('/qr') || path.startsWith('/api/qr')) return 'QR';
  if (path.includes('/menus') || path.startsWith('/api/menus')) return 'MENU';
  if (path.includes('/customers') || path.startsWith('/api/customers')) return 'CUSTOMERS';
  if (path.includes('/whatsapp') || path.includes('/campaign')) return 'WHATSAPP';
  if (path.includes('/plan-requests') || path === '/api/plans' || path.includes('/entitlements')) return 'PRICING';
  if (path.includes('/dashboard')) return 'DASHBOARD';
  if (path.includes('/settings')) return 'SETTINGS';
  return null;
}

function adminFeaturesForPath(path) {
  path = String(path || '').toLowerCase();

  // Google connection, review sync, and Google publishing require the
  // platform's Google feature. Review operations also require Reviews.
  if (path === '/auth/google' || path === '/auth/google/callback' || path === '/api/google/status') return ['GOOGLE'];
  if (path.includes('/businesses/') && path.includes('/google/')) return ['GOOGLE','REVIEWS'];
  if (path.includes('/reviews/') && (path.endsWith('/publish') || path.endsWith('/sync'))) return ['REVIEWS','GOOGLE'];
  if (path.includes('/reviews/') && (path.includes('/ai-') || path.endsWith('/analyze') || path.endsWith('/approve'))) return ['REVIEWS','AI'];
  if (path.includes('/whatsapp') || path.includes('/campaign')) return ['WHATSAPP'];
  if (path.includes('/customers') || path.startsWith('/api/customers')) return ['CUSTOMERS'];
  if (path.includes('/ai-insights') || path.includes('/ai/insights')) return ['AIINSIGHTS'];
  if (path.includes('/basic-analytics')) return ['BASICANALYTICS'];
  if (path.includes('/advanced-analytics') || path.includes('/analytics')) return ['ADVANCEDANALYTICS'];
  if (path.includes('/ai-settings') || path.includes('/ai')) return ['AI'];
  if (path.includes('/review')) return ['REVIEWS'];
  if (path.includes('/order')) return ['ORDERS'];
  if (path.includes('/billing') || path.includes('/pos') || path.includes('/invoice')) return ['BILLING'];
  if (path.includes('/menu')) return ['MENU'];
  if (path.includes('/qr')) return ['QR'];

  return [];
}
async function businessIdForFeature(req, user, prismaClient = prisma) {
  const direct = req.businessId || await businessIdForRequest(req, prismaClient);
  if (direct) return String(direct);

  // Missing resource IDs must not inherit a selected or first-business tenant.
  if (isResourceScopedPath(req.path)) return null;

  // User-scoped integration routes (for example /api/google/status) have no
  // business ID in the URL. Keep their feature check aligned with the
  // explicitly selected tenant, but only when the user is a member of it.
  const selectedId = String(getCookie(req, 'rp_business_id') || '').trim();
  if (selectedId) {
    const selected = await prismaClient.business.findFirst({
      where: { id: selectedId, members: { some: { userId: user.id } } },
      select: { id: true }
    });
    if (selected) return selected.id;
  }

  const business = await prismaClient.business.findFirst({
    where: { members: { some: { userId: user.id } } },
    orderBy: { createdAt: 'asc' },
    select: { id: true }
  });
  return business?.id || null;
}

async function enforceAdminFeature(req, res, user, prismaClient = prisma, planFeatureCheck = isPlanFeatureEnabled) {
  const features = adminFeaturesForPath(req.path);
  if (!features.length) return true;
  const businessId = await businessIdForFeature(req, user, prismaClient);
  if (!businessId) return true;

  const rows = await prismaClient.$queryRawUnsafe(
    `SELECT COALESCE("adminFeatureFlags", '{}'::jsonb) AS flags FROM "Business" WHERE "id"=$1 LIMIT 1`,
    businessId
  );
  let flags = rows?.[0]?.flags ?? {};
  if (typeof flags === 'string') {
    try { flags = JSON.parse(flags); } catch { flags = {}; }
  }
  if (!flags || typeof flags !== 'object' || Array.isArray(flags)) flags = {};

  const disabled = features.find(feature => flags[feature] === false);
  if (disabled) {
    res.status(403).json({
      error: 'This feature has been disabled by the platform administrator.',
      feature: disabled,
      featureDisabled: true
    });
    return false;
  }

  // Enforce saved plan-catalog defaults on the server for every protected feature.
  // isPlanFeatureEnabled checks explicit business overrides first, so individual
  // business exceptions continue to take precedence over plan defaults.
  for (const feature of features) {
    if (!(await planFeatureCheck(businessId, feature))) {
      res.status(403).json({
        error: 'This feature is not included in the current subscription plan. Please upgrade your plan to access it.',
        feature,
        featureDisabled: true,
        planEntitlement: true
      });
      return false;
    }
  }
  return true;
}

export function createBusinessPermissionMiddleware({
  prisma: prismaClient = prisma,
  currentUser: resolveCurrentUser = req => currentUser(req, prismaClient),
  getAdminAccess = getAdminAccessForUser,
  isPlanFeatureEnabled: planFeatureCheck = isPlanFeatureEnabled
} = {}) {
  const permissionColumnReady = prismaClient.$executeRawUnsafe(
    'ALTER TABLE "BusinessMember" ADD COLUMN IF NOT EXISTS "permissions" JSONB NOT NULL DEFAULT \'{}\'::jsonb'
  ).catch(() => 0);

  return async function businessPermissionMiddleware(req, res, next) {
  try {
    // These endpoints are intentionally public customer actions. They validate
    // their own QR/menu resources and must not inherit a logged-in visitor's
    // unrelated selected-business permissions.
    if (req.method === 'POST' &&
        (req.path === '/api/public/orders' || /^\/api\/qr\/[^/]+\/scan$/.test(req.path))) {
      return next();
    }
    const googleAuthPath = req.path === '/auth/google' || req.path === '/auth/google/callback';
    // Preserve the Analytics upgrade page for active subscriptions, but send
    // expired trial owners back to the main shell where the trial-ended page appears.
    if (req.method === 'GET' && req.path === '/analytics') {
      const analyticsUser = await resolveCurrentUser(req);
      if (!analyticsUser) return next();
      const analyticsAdminAccess = await getAdminAccess(prismaClient, analyticsUser.id);
      if (analyticsAdminAccess?.role === 'SUPER_ADMIN') return next();
      const selectedId = String(getCookie(req, 'rp_business_id') || '').trim();
      const analyticsBusiness = selectedId
        ? await prismaClient.business.findFirst({where:{id:selectedId,members:{some:{userId:analyticsUser.id}}},select:{id:true}})
        : await prisma.business.findFirst({where:{members:{some:{userId:analyticsUser.id}}},orderBy:{createdAt:'asc'},select:{id:true}});
      if (!analyticsBusiness) return next();
      const analyticsSubscription = await prismaClient.subscription.findUnique({where:{businessId:analyticsBusiness.id},select:{status:true,trialEndsAt:true}});
      if (String(analyticsSubscription?.status || '').toUpperCase()==='TRIAL' && analyticsSubscription?.trialEndsAt && analyticsSubscription.trialEndsAt <= new Date()) return res.redirect('/');
      return next();
    }
    const adminFeatures = adminFeaturesForPath(req.path);
    const apiPath = req.path.startsWith('/api/');
    if (!apiPath && !googleAuthPath && !adminFeatures.length) return next();
    if (apiPath && (req.path.startsWith('/api/auth/') || req.path.startsWith('/api/admin/') ||
        req.path === '/api/whatsapp/webhook' || req.path === '/api/plans') && !adminFeatures.length) return next();

    const needed = permissionForPath(req.path, req.method);
    if (!needed && !adminFeatures.length) return next();

    const user = await resolveCurrentUser(req);
    if (!user) return next();
    const platformAdminAccess = await getAdminAccess(prismaClient, user.id);
    if (platformAdminAccess?.role === 'SUPER_ADMIN') return next();

    // Platform Admin role labels do not bypass business-member permissions.

    if (!(await enforceAdminFeature(req, res, user, prismaClient, planFeatureCheck))) return;

    await permissionColumnReady;
    const resolvedBusinessId = await businessIdForRequest(req, prismaClient);
    if (!resolvedBusinessId && isResourceScopedPath(req.path)) {
      return res.status(404).json({ error: 'Resource not found' });
    }
    const businessId = resolvedBusinessId ||
      String(getCookie(req, 'rp_business_id') || '').trim() ||
      (await prismaClient.business.findFirst({
        where: { members: { some: { userId: user.id } } },
        orderBy: { createdAt: 'asc' },
        select: { id: true }
      }))?.id;
    // Fail closed: a protected business route must never continue when no tenant can be resolved.
    if (!businessId) return res.status(403).json({ error: 'Business access could not be verified.' });

    await permissionColumnReady;
    const rows = await prismaClient.$queryRawUnsafe(
      `SELECT role, permissions FROM "BusinessMember" WHERE "userId"=$1 AND "businessId"=$2 LIMIT 1`,
      user.id, businessId
    );
    const member = rows[0];
    if (!member) return res.status(403).json({ error: 'Business access denied' });

    // After a trial expires, preserve access to pricing and plan requests but
    // block normal business operations until an administrator activates a plan.
    const checkoutPath = req.path.startsWith('/api/plan-requests') || req.path === '/api/plans';
    if (!checkoutPath) {
      const subscription = await prismaClient.subscription.findUnique({where:{businessId},select:{status:true,trialEndsAt:true}});
      if (String(subscription?.status || '').toUpperCase() === 'TRIAL' &&
          subscription?.trialEndsAt && subscription.trialEndsAt <= new Date()) {
        if (!apiPath) return res.redirect('/');
        return res.status(402).json({
          error: 'Your 7-day free trial has ended. Choose a subscription plan and submit your payment details. Access will resume after Repute Tech verifies your payment.',
          trialExpired: true,
          businessId,
          trialEndsAt: subscription.trialEndsAt
        });
      }
    }
    if (member.role === 'OWNER') return next();

    const permissions = normalizePermissions(member.permissions);
    if (!permissions[needed]) {
      return res.status(403).json({ error: 'This access has not been granted by the business owner.' });
    }

    next();
  } catch (error) {
    next(error);
  }
  };
}

export const businessPermissionMiddleware = createBusinessPermissionMiddleware();

export { prisma as permissionsPrisma, normalizePermissions };
