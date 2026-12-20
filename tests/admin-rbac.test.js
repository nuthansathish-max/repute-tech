import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { isReviewLocationInBusiness } from '../review-tenant-guard.js';

const adminManagement = await readFile(new URL('../admin-management.js', import.meta.url), 'utf8');
const businessPermissions = await readFile(new URL('../business-permissions.js', import.meta.url), 'utf8');
const server = await readFile(new URL('../server (1).js', import.meta.url), 'utf8');
const reviewPipelineSource = await readFile(new URL('../reviewPipeline.js', import.meta.url), 'utf8');
const bootstrap = await readFile(new URL('../bootstrap.js', import.meta.url), 'utf8');
const tenantAuth = await readFile(new URL('../tenantAuth.js', import.meta.url), 'utf8');
const businessStatus = await readFile(new URL('../authoritative-business-status.js', import.meta.url), 'utf8');
const businessStatusLegacy = await readFile(new URL('../business-status.js', import.meta.url), 'utf8');
const notifications = await readFile(new URL('../notification-preload.js', import.meta.url), 'utf8');
const billingPos = await readFile(new URL('../billing-pos.js', import.meta.url), 'utf8');
const businessAccountFlow = await readFile(new URL('../business-account-flow.js', import.meta.url), 'utf8');
const twoFactor = await readFile(new URL('../admin-two-factor.js', import.meta.url), 'utf8');
const tenantScopeFiles = await Promise.all([
  'orderRoutes.js',
  'owner-orders-route-fix.js',
  'customer-order-and-owner-management.js',
  'whatsapp-automation.js',
  'advanced-analytics.js',
  'qr-history.js',
  'menu-image-storage.js',
  'menu-item-edit-fix.js',
  'billing-pos-entry-fix.js',
  'billing-day-close-fix.js',
  'billing-day-report.js',
  'billing-invoice-redirect-fix.js'
].map(path => readFile(new URL('../' + path, import.meta.url), 'utf8')));


test('Admin dashboard permission bootstrap script parses', () => {
  const marker = 'const rbacScript=`<script>';
  const start = adminManagement.indexOf(marker);
  const end = adminManagement.indexOf('</script>`;', start);
  assert.notEqual(start, -1, 'RBAC script is injected into the Admin shell');
  assert.ok(end > start, 'RBAC script has a closing delimiter');
  const script = adminManagement.slice(start + marker.length, end);
  assert.doesNotThrow(() => new Function(script));
});

test('Admin Management denies legacy role-only access and unmapped Admin APIs', () => {
  assert.ok(adminManagement.includes('An active Admin access grant is required.'));
  assert.ok(adminManagement.includes('This Admin endpoint has no delegated permission mapping'));
  assert.ok(adminManagement.includes('getAdminRoutePermission(req.path,req.method)'));
  assert.ok(!adminManagement.includes("if(!adminAccess&&!['ADMIN','SUPER_ADMIN'].includes(user.role))"));
});

test('Review API reads and mutations remain inside the caller business scope', () => {
  assert.ok(server.includes('async function canAccessReviewBusiness(req,businessId)'));
  assert.ok(server.includes('canAccessReviewBusiness(req,req.params.businessId)'));
  assert.ok(server.includes("google/sync-history',auth,async(req,res,next)=>{try{if(!(await canAccessReviewBusiness(req,req.params.businessId)))"));
  assert.ok(server.includes('canAccessReviewBusiness(req,p.data.businessId)'));
  assert.ok(server.includes('canAccessReviewBusiness(req,r.businessId)'));
  assert.ok(server.includes('canAccessReviewBusiness(req,review.businessId)'));
});

test('Review locations must belong to the same business at creation and Google publishing', () => {
  assert.equal(isReviewLocationInBusiness({businessId:'business-a'},{businessId:'business-a'}), true);
  assert.equal(isReviewLocationInBusiness({businessId:'business-a'},{businessId:'business-b'}), false);
  assert.equal(isReviewLocationInBusiness({businessId:'business-a'},null), false);
  assert.ok(server.includes('where:{id:p.data.locationId,businessId:p.data.businessId}'));
  assert.ok(reviewPipelineSource.includes('isReviewLocationInBusiness(review,location)'));
  assert.ok(reviewPipelineSource.includes('locationId:location.id,googleReviewId:x.googleReviewId'));
});

test('Business workspace authorization does not grant global access from platform role labels', () => {
  assert.ok(!businessPermissions.includes("['ADMIN','SUPER_ADMIN'].includes(user.role)"));
  assert.ok(!businessPermissions.includes("['ADMIN','SUPER_ADMIN'].includes(analyticsUser.role)"));
  assert.ok(businessPermissions.includes("platformAdminAccess?.role === 'SUPER_ADMIN'"));
  assert.ok(businessPermissions.includes("if (!businessId) return res.status(403).json({ error: 'Business access could not be verified.' });"));
  assert.ok(server.includes("return access?.role==='SUPER_ADMIN'"));
  assert.ok(server.includes("requireAdmin(req,res,'MASTER_OVERVIEW_VIEW')"));
  assert.ok(server.includes("requireAdmin(req,res,'BILLING_TIERS_VIEW')"));
  assert.ok(server.includes("const isAdmin=adminAccess?hasAdminPermission(adminAccess,'PAYMENTS_VIEW'):false;"));
});


test('Global business access requires an active AdminAccess Super Admin grant', () => {
  assert.ok(bootstrap.includes('hasGlobalSuperAdminAccess(prisma,user.id)'));
  assert.ok(tenantAuth.includes('hasGlobalSuperAdminAccess(prisma,user.id)'));
  assert.ok(businessStatus.includes('hasGlobalSuperAdminAccess(prisma,a.user.id)'));
  assert.ok(notifications.includes('hasGlobalSuperAdminAccess(prisma,user.id)'));
  assert.ok(billingPos.includes('hasGlobalSuperAdminAccess(prisma,u.id)'));
  assert.ok(businessAccountFlow.includes('hasGlobalSuperAdminAccess(prisma,user.id)'));
  assert.ok(twoFactor.includes('!activeAdminAccess'));
  const allSources = [adminManagement, server, bootstrap, tenantAuth, businessStatus, businessStatusLegacy, notifications, billingPos, businessAccountFlow, twoFactor, ...tenantScopeFiles];
  for (const source of allSources) {
    assert.ok(!source.includes("['ADMIN','SUPER_ADMIN'].includes(user.role)"), 'legacy role-only business bypass found');
    assert.ok(!source.includes("['ADMIN','SUPER_ADMIN'].includes(u.role)"), 'legacy role-only business bypass found');
    assert.ok(!source.includes("['ADMIN','SUPER_ADMIN'].includes(session.user.role)"), 'legacy role-only business bypass found');
    assert.ok(!source.includes("['ADMIN', 'SUPER_ADMIN'].includes(user.role)"), 'legacy role-only business bypass found');
  }
});

test('Custom feature routes fail closed without scope and verify membership before entitlement checks', () => {
  assert.ok(bootstrap.includes("if(!businessId){"));
  assert.ok(bootstrap.includes("res.status(403).json({error:'Business access is required for this feature.'})"));
  assert.ok(bootstrap.includes("where:{id:String(businessId),members:{some:{userId:user.id}}}"));
  assert.ok(bootstrap.includes("res.status(403).json({error:'Business access denied'})"));
  assert.ok(bootstrap.indexOf("const scopedBusiness=await prisma.business.findFirst") < bootstrap.indexOf("const rows=await prisma.$queryRawUnsafe"), 'membership must be verified before reading feature flags');
  assert.ok(bootstrap.includes("if(await hasGlobalSuperAdminAccess(prisma,user.id))return true;"), 'active global Super Admin access remains supported');
});

test('Admin plan-request access no longer falls back to legacy User.role', () => {
  assert.ok(bootstrap.includes("Boolean(access&&hasAdminPermission(access,'PAYMENTS_VIEW'))"));
  assert.ok(!bootstrap.includes("hasAdminPermission(access,'PAYMENTS_VIEW'):['ADMIN','SUPER_ADMIN'].includes(user.role)"));
});


test('User-scoped feature checks honor only a membership-verified selected business', () => {
  assert.ok(businessPermissions.includes("const selectedId = String(getCookie(req, 'rp_business_id') || '').trim()"));
  assert.ok(businessPermissions.includes("where: { id: selectedId, members: { some: { userId: user.id } } }"));
  assert.ok(businessPermissions.includes("if (selected) return selected.id;"));
});

test('Business permission middleware resolves the actual tenant for indirect business routes', () => {
  assert.ok(businessPermissions.includes("path.match(/^\\/api\\/business\\/([^/]+)/)"), 'singular business routes must bind permissions to their URL business ID');
  assert.ok(businessPermissions.includes("path.match(/^\\/api\\/whatsapp\\/status\\/([^/]+)/)"), 'WhatsApp status must bind permissions to its URL business ID');
  assert.ok(businessPermissions.includes("path.match(/^\\/billing-pos\\/invoice\\/([^/]+)/)"), 'invoice access must resolve the order owner business before checking BILLING');
  assert.ok(businessPermissions.includes("prisma.order.findUnique({ where: { id: billingInvoiceMatch[1] }, select: { businessId: true } })"));
  const resolver = businessPermissions.slice(businessPermissions.indexOf('async function businessIdForRequest'), businessPermissions.indexOf('function permissionForPath'));
  assert.ok(resolver.indexOf('const orderMatch') < resolver.indexOf('const direct = req.body?.businessId'), 'caller input must not override the tenant resolved from an existing resource');
  assert.ok(resolver.includes('if (req.params?.businessId) return String(req.params.businessId);'), 'route params must be treated as authoritative tenant identity');
  assert.ok(businessPermissions.includes("req.path === '/api/public/orders'"), 'anonymous customer ordering must remain public');
  assert.ok(businessPermissions.includes(String.raw`/^\/api\/qr\/[^/]+\/scan$/`), 'public QR scans must not inherit a visitor session tenant permission');
});


test('public QR scan endpoint increments only active QR codes and never returns the full tenant record', () => {
  const routeStart = server.indexOf("app.post('/api/qr/:id/scan'");
  const routeEnd = server.indexOf("\napp.get('/api/businesses/:businessId/campaigns'", routeStart);
  assert.ok(routeStart >= 0 && routeEnd > routeStart, 'public QR scan endpoint must exist');
  const route = server.slice(routeStart, routeEnd);
  assert.ok(route.includes("where:{id:req.params.id,isActive:true}"), 'inactive QR codes must not be incremented');
  assert.ok(route.includes("select:{scanCount:true}"), 'only the scan count may be selected');
  assert.ok(route.includes("res.json({ok:true,scanCount:qr?.scanCount??0})"), 'response must not expose the QR or business record');
  assert.ok(!route.includes('prisma.smartQr.update({'), 'full updated QR records must not be returned');
});


test('public QR endpoint exposes only published menus and available menu items', () => {
  const routeStart = server.indexOf("app.get('/public/qr/:slug'");
  const routeEnd = server.indexOf("\napp.get('/public/menu/:menuId'", routeStart);
  assert.ok(routeStart >= 0 && routeEnd > routeStart, 'public QR endpoint must exist');
  const route = server.slice(routeStart, routeEnd);
  assert.ok(route.includes("menus:{where:{isPublished:true},include:{items:{where:{available:true}}}}"), 'unpublished menus and unavailable items must not be exposed');
});
