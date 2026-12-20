import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import {
  ADMIN_PERMISSION_KEYS,
  ADMIN_DELEGABLE_PERMISSION_KEYS,
  resolveAdminAccess,
  hasAdminPermission,
  createAdminInvitationToken,
  ADMIN_PERMISSION_CATALOG,
  ADMIN_PERMISSION_TEMPLATES,
  getAdminRoutePermission
} from '../admin-access.js';

test('inactive or unsupported Admin access records are rejected', () => {
  assert.equal(resolveAdminAccess(null), null);
  assert.equal(resolveAdminAccess({ id: 'a', userId: 'u', role: 'ADMIN', isActive: false }), null);
  assert.equal(resolveAdminAccess({ id: 'a', userId: 'u', role: 'OWNER', isActive: true }), null);
});

test('new Admin access has no permissions unless explicitly granted', () => {
  const access = resolveAdminAccess({ id: 'a', userId: 'u', role: 'ADMIN', isActive: true });
  assert.deepEqual(access.permissions, []);
  assert.equal(hasAdminPermission(access, 'PAYMENTS_VIEW'), false);
});

test('Admin permissions are restricted to the supported permission keys', () => {
  const access = resolveAdminAccess(
    { id: 'a', userId: 'u', role: 'ADMIN', isActive: true },
    ['PAYMENTS_VIEW', 'NOT_A_PERMISSION', 'PAYMENTS_REFUND', 'PAYMENTS_VIEW']
  );
  assert.deepEqual([...access.permissions].sort(), ['PAYMENTS_REFUND', 'PAYMENTS_VIEW']);
  assert.equal(hasAdminPermission(access, 'PAYMENTS_REFUND'), true);
  assert.equal(hasAdminPermission(access, 'PAYMENTS_APPROVE'), false);
});

test('ordinary Admins cannot be granted permission-management authority', () => {
  const access = resolveAdminAccess({ id: 'a', userId: 'u', role: 'ADMIN', isActive: true }, ['PAYMENT_PERMISSIONS_MANAGE']);
  assert.equal(access.permissions.includes('PAYMENT_PERMISSIONS_MANAGE'), false);
  assert.equal(ADMIN_DELEGABLE_PERMISSION_KEYS.includes('PAYMENT_PERMISSIONS_MANAGE'), false);
  assert.equal(hasAdminPermission(access, 'PAYMENT_PERMISSIONS_MANAGE'), false);
});

test('Super Admin receives the complete permission set', () => {
  const access = resolveAdminAccess({ id: 's', userId: 'u', role: 'SUPER_ADMIN', isActive: true });
  assert.deepEqual([...access.permissions].sort(), [...ADMIN_PERMISSION_KEYS].sort());
  for (const permission of ADMIN_PERMISSION_KEYS) assert.equal(hasAdminPermission(access, permission), true);
});

test('invitation token generator returns a 256-bit token and stores only its digest', () => {
  const result = createAdminInvitationToken(value => 'digest:' + value);
  assert.match(result.token, /^[a-f0-9]{64}$/);
  assert.equal(result.tokenDigest, 'digest:' + result.token);
});

test('dashboard permissions are extensible and new Admins remain default-deny', () => {
  const access = resolveAdminAccess({ id: 'a', userId: 'u', role: 'ADMIN', isActive: true });
  assert.equal(hasAdminPermission(access, 'TENANTS_VIEW'), false);
  assert.ok(ADMIN_PERMISSION_CATALOG.some(item => item.key === 'TENANTS_VIEW'));
  assert.ok(ADMIN_PERMISSION_CATALOG.some(item => item.key === 'WEBHOOKS_MANAGE'));
  assert.deepEqual(ADMIN_PERMISSION_TEMPLATES.CUSTOM.permissions, []);
});

test('reusable templates never include owner-only security controls', () => {
  for (const [key, template] of Object.entries(ADMIN_PERMISSION_TEMPLATES)) {
    assert.ok(!template.permissions.includes('ADMIN_ACCOUNTS_MANAGE'), key);
    assert.ok(!template.permissions.includes('DANGEROUS_ACTIONS_MANAGE'), key);
    assert.ok(!template.permissions.includes('EMERGENCY_KILL_SWITCH_MANAGE'), key);
  }
});

test('Admin API route mapping is explicit and unknown routes fail closed', () => {
  assert.equal(getAdminRoutePermission('/api/admin/businesses', 'GET'), 'TENANTS_VIEW');
  assert.equal(getAdminRoutePermission('/api/admin/businesses/123/status', 'POST'), 'TENANTS_MANAGE');
  assert.equal(getAdminRoutePermission('/api/admin/businesses/123/features', 'POST'), 'FEATURE_FLAGS_MANAGE');
  assert.equal(getAdminRoutePermission('/api/admin/analytics', 'GET'), 'PLATFORM_ANALYTICS_VIEW');
  assert.equal(getAdminRoutePermission('/api/admin/audit', 'GET'), 'AUDIT_LOGS_VIEW');
  assert.equal(getAdminRoutePermission('/api/admin/google-review-sync', 'GET'), 'GOOGLE_API_VIEW');
  assert.equal(getAdminRoutePermission('/api/admin/google-review-sync', 'POST'), 'GOOGLE_API_MANAGE');
  assert.deepEqual(getAdminRoutePermission('/api/admin/integrations', 'GET'), ['MASTER_OVERVIEW_VIEW','GOOGLE_API_VIEW','WHATSAPP_API_VIEW']);
  assert.equal(getAdminRoutePermission('/api/admin/unmapped-secret-route', 'GET'), null);
});

test('manage and export grants also allow the matching dashboard to be viewed', () => {
  const access = resolveAdminAccess(
    { id: 'a', userId: 'u', role: 'ADMIN', isActive: true },
    ['TENANTS_MANAGE', 'PAYMENTS_VERIFY', 'WEBHOOKS_MANAGE']
  );
  assert.equal(hasAdminPermission(access, 'TENANTS_VIEW'), true);
  assert.equal(hasAdminPermission(access, 'PAYMENTS_VIEW'), true);
  assert.equal(hasAdminPermission(access, 'WEBHOOKS_VIEW'), true);
});


test('restricted Admin dashboards render a consistent blocked screen instead of blank content', async () => {
  const page = await readFile(new URL('../admin-management.js', import.meta.url), 'utf8');
  assert.ok(page.includes("if(section.dataset.adminBlocked==='true')return;"));
  assert.ok(page.includes("const renderBlockedDashboard=(view)=>"));
  assert.ok(page.includes("section.dataset.adminBlocked='true'"));
  assert.ok(page.includes("section.replaceChildren(wrap)"));
  assert.ok(page.includes("Dashboard blocked by owner"));
  assert.ok(page.includes("Please contact the Repute Tech owner or customer care"));
  assert.ok(page.includes("if(allowed){delete section.dataset.adminBlocked;section.hidden=false;}else{renderBlockedDashboard(view);}"));
  assert.ok(!page.includes('Admin access is not configured yet'));
});


test('blocked Admin dashboard sections stay hidden until selected, preventing stacked blocked cards', async () => {
  const page = await readFile(new URL('../admin-management.js', import.meta.url), 'utf8');
  assert.ok(page.includes("section.dataset.adminBlocked='true';section.hidden=true;section.classList.add('hidden')"));
  assert.ok(page.includes("if(section.querySelector('.access-blocked-wrap'))return"));
  assert.ok(page.includes("if(allowed){delete section.dataset.adminBlocked;section.hidden=false;}else{renderBlockedDashboard(view);}"));
});

test('blocked dashboard navigation still updates the active sidebar item and heading before returning', async () => {
  const page = await readFile(new URL('../admin-management.js', import.meta.url), 'utf8');
  const showStart = page.indexOf('async function show(view)');
  const blockedReturn = page.indexOf("if(section.dataset.adminBlocked==='true')return;", showStart);
  const activeUpdate = page.indexOf("btn.classList.toggle('active',btn.dataset.view===view)", showStart);
  const titleUpdate = page.indexOf("$('title').textContent=titles[view]?.[0]||view;", showStart);
  assert.ok(showStart >= 0 && blockedReturn > showStart);
  assert.ok(activeUpdate > showStart && activeUpdate < blockedReturn);
  assert.ok(titleUpdate > showStart && titleUpdate < blockedReturn);
});


test('Admin dashboard navigation shows loading state and starts independent Analytics requests together', async () => {
  const page = await readFile(new URL('../admin-management.js', import.meta.url), 'utf8');
  const showStart = page.indexOf('async function show(view)');
  const loadingStart = page.indexOf("loading.className='admin-view-loading'", showStart);
  const firstTry = page.indexOf('try{', loadingStart);
  const parallelLoad = page.indexOf("}else if(view==='analytics'){", firstTry);
  const finallyStart = page.indexOf('}finally{', parallelLoad);
  const loadingRemove = page.indexOf('loading.remove();', finallyStart);
  assert.ok(showStart >= 0 && loadingStart > showStart);
  assert.ok(firstTry > loadingStart && parallelLoad > firstTry);
  assert.ok(finallyStart > parallelLoad && loadingRemove > finallyStart);
  assert.ok(page.includes("await Promise.all([loadBusinesses(),loadAnalytics()])"));
  assert.ok(page.includes('.admin-view-loading{display:flex;'));
});

test('Admin Analytics uses bounded aggregate queries and the businesses list selects only required owner data', async () => {
  const page = await readFile(new URL('../admin-management.js', import.meta.url), 'utf8');
  const analyticsStart = page.indexOf("originalGet.call(app,'/api/admin/analytics'");
  const analyticsEnd = page.indexOf("originalGet.call(app,'/api/admin/orders'", analyticsStart);
  const analytics = page.slice(analyticsStart, analyticsEnd);
  assert.ok(analytics.includes('const [statsRows,planRows]=await Promise.all(['));
  assert.equal((analytics.match(/prisma\.\$queryRawUnsafe\(/g)||[]).length, 2);
  assert.ok(analytics.includes('"thisWeekSubscriptionRevenue"'));
  assert.ok(analytics.includes('"thisMonthOrderRevenue"'));
  assert.ok(analytics.includes('"thisYearOrderRevenue"'));
  assert.ok(analytics.includes('GROUP BY COALESCE("planName","planCode",\'Unknown\')'));
  const businessesStart = page.indexOf("originalGet.call(app,'/api/admin/businesses'");
  const businessesEnd = page.indexOf("originalGet.call(app,'/api/admin/businesses/:businessId'", businessesStart);
  const businesses = page.slice(businessesStart, businessesEnd);
  assert.ok(businesses.includes("members:{where:{role:'OWNER'},take:1"));
  assert.ok(businesses.includes('_count:{select:{members:true}}'));
  assert.ok(!businesses.includes('members:{include:{user:'));
});


test('Admin dashboard navigation runs independent view requests concurrently', async () => {
  const page = await readFile(new URL('../admin-management.js', import.meta.url), 'utf8');
  const start = page.indexOf('async function show(view)');
  const end = page.indexOf('async function refreshCurrent()', start);
  const show = page.slice(start, end);
  assert.ok(show.includes("const businessesReady=loadBusinesses();"));
  assert.ok(show.includes("await Promise.all([businessesReady,loadIntegrations(),loadSystem(),loadOverviewInsights(businessesReady)])"));
  assert.ok(show.includes("await Promise.all([loadPlans(),loadFeaturePlanDefaults(),loadCustomPlanRequests(),loadUnpaidBills()])"));
  assert.ok(show.includes("await Promise.all([loadIntegrations(),loadGoogleReviewSync()])"));
  assert.ok(!show.includes("await loadOverviewInsights();"));
  const insightsStart=page.indexOf("async function loadOverviewInsights(businessesReady)");
  const insightsPromise=page.indexOf("const insightsPromise=Promise.all(",insightsStart);
  const businessWait=page.indexOf("if(businessesReady)await businessesReady;",insightsStart);
  const insightsAwait=page.indexOf("const [u,o,r,a]=await insightsPromise;",insightsStart);
  assert.ok(insightsStart>=0 && insightsPromise>insightsStart);
  assert.ok(businessWait>insightsPromise && insightsAwait>businessWait);
  assert.ok(!show.includes("if(view==='overview'){await loadSystem();await loadOverviewInsights();}"));
});
