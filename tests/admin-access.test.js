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

test('Admin route permission map covers delegated endpoints and keeps financial overrides Super Admin-only', () => {
  const cases = [
    ['/api/admin/push-config', 'GET', 'NOTIFICATIONS_VIEW'],
    ['/api/admin/push-subscriptions', 'POST', 'NOTIFICATIONS_MANAGE'],
    ['/api/admin/push-unsubscribe', 'POST', 'NOTIFICATIONS_MANAGE'],
    ['/api/admin/push-test', 'POST', 'NOTIFICATIONS_MANAGE'],
    ['/api/admin/new-businesses', 'GET', 'TENANTS_VIEW'],
    ['/api/admin/businesses', 'GET', 'TENANTS_VIEW'],
    ['/api/admin/businesses/business-1', 'GET', 'TENANTS_VIEW'],
    ['/api/admin/businesses/business-1/export', 'GET', 'TENANTS_EXPORT'],
    ['/api/admin/businesses/business-1/status', 'POST', 'TENANTS_MANAGE'],
    ['/api/admin/businesses/business-1/reset-password', 'POST', 'TENANTS_MANAGE'],
    ['/api/admin/businesses/business-1/features', 'POST', 'FEATURE_FLAGS_MANAGE'],
    ['/api/admin/users', 'GET', 'USERS_VIEW'],
    ['/api/admin/plans', 'GET', 'BILLING_TIERS_VIEW'],
    ['/api/admin/plans/plan-1', 'PATCH', 'BILLING_TIERS_MANAGE'],
    ['/api/admin/plans/plan-1/features', 'POST', 'BILLING_TIERS_MANAGE'],
    ['/api/admin/plans/plan-1/delete', 'POST', 'BILLING_TIERS_MANAGE'],
    ['/api/admin/analytics', 'GET', 'PLATFORM_ANALYTICS_VIEW'],
    ['/api/admin/orders', 'GET', 'ORDERS_VIEW'],
    ['/api/admin/reviews', 'GET', 'REVIEWS_VIEW'],
    ['/api/admin/ai-usage', 'GET', 'AI_USAGE_VIEW'],
    ['/api/admin/business-health', 'GET', 'BUSINESS_HEALTH_VIEW'],
    ['/api/admin/platform-settings', 'GET', 'PLATFORM_SETTINGS_MANAGE'],
    ['/api/admin/google-review-sync', 'GET', 'GOOGLE_API_VIEW'],
    ['/api/admin/google-review-sync', 'POST', 'GOOGLE_API_MANAGE'],
    ['/api/admin/menus', 'GET', 'MENU_QR_VIEW'],
    ['/api/admin/webhooks-event-bus', 'GET', 'WEBHOOKS_VIEW'],
    ['/api/admin/webhooks-event-bus/config', 'POST', 'WEBHOOKS_MANAGE'],
    ['/api/admin/webhooks-event-bus/disable', 'POST', 'WEBHOOKS_MANAGE'],
    ['/api/admin/webhooks-event-bus/test', 'POST', 'WEBHOOKS_MANAGE'],
    ['/api/admin/audit', 'GET', 'AUDIT_LOGS_VIEW'],
    ['/api/admin/alert-actions', 'GET', 'NOTIFICATIONS_VIEW'],
    ['/api/admin/alert-actions', 'POST', 'NOTIFICATIONS_MANAGE'],
    ['/api/admin/system', 'GET', 'MASTER_OVERVIEW_VIEW'],
    ['/api/admin/announcements', 'GET', 'ANNOUNCEMENTS_VIEW'],
    ['/api/admin/announcements', 'POST', 'ANNOUNCEMENTS_MANAGE'],
    ['/api/admin/announcements/announcement-1', 'PATCH', 'ANNOUNCEMENTS_MANAGE'],
    ['/api/admin/announcements/announcement-1/publish', 'POST', 'ANNOUNCEMENTS_MANAGE'],
    ['/api/admin/announcements/announcement-1/delivery-history', 'GET', 'ANNOUNCEMENTS_VIEW'],
    ['/api/admin/announcements/announcement-1', 'DELETE', 'ANNOUNCEMENTS_MANAGE']
  ];
  for (const [path, method, expected] of cases) {
    assert.equal(getAdminRoutePermission(path, method), expected, path + ' ' + method);
  }
  for (const [path, method] of [
    ['/api/admin/subscription-payment-ledger', 'GET'],
    ['/api/admin/plan-requests/request-1/refunds', 'POST'],
    ['/api/admin/plan-requests/request-1/payment-status', 'POST'],
    ['/api/admin/pending-plan-requests/request-1/reject', 'POST'],
    ['/api/admin/trials', 'GET'],
    ['/api/admin/pending-plan-requests', 'GET'],
    ['/api/admin/custom-plan-requests/request-1/quote', 'POST'],
    ['/api/admin/custom-plan-requests', 'GET'],
    ['/api/admin/active-subscriptions', 'GET'],
    ['/api/admin/unpaid-bills', 'GET'],
    ['/api/admin/pending-plan-requests/request-1/approve', 'POST']
  ]) {
    assert.equal(getAdminRoutePermission(path, method), null,
      path + ' is intentionally handled outside the generic route map');
  }
});

test('finance and subscription endpoints retain their explicit action-level permission gates', async () => {
  const source = await readFile(new URL('../admin-management.js', import.meta.url), 'utf8');
  const cases = [
    ['/api/admin/businesses/:businessId/export', ['TENANTS_EXPORT']],
    ['/api/admin/subscription-payment-ledger', ['PAYMENTS_VIEW']],
    ['/api/admin/plan-requests/:requestId/refunds', ['PAYMENTS_REFUND']],
    ['/api/admin/plan-requests/:requestId/payment-status', ['PAYMENTS_VERIFY', 'PAYMENTS_APPROVE']],
    ['/api/admin/pending-plan-requests/:requestId/reject', ['SUBSCRIPTIONS_ACTIVATE']],
    ['/api/admin/trials', ['SUBSCRIPTIONS_VIEW']],
    ['/api/admin/pending-plan-requests', ['SUBSCRIPTIONS_VIEW']],
    ['/api/admin/custom-plan-requests/:requestId/quote', ['SUBSCRIPTIONS_MANAGE']],
    ['/api/admin/custom-plan-requests', ['SUBSCRIPTIONS_VIEW']],
    ['/api/admin/active-subscriptions', ['SUBSCRIPTIONS_VIEW']],
    ['/api/admin/unpaid-bills', ['BILLING_VIEW']],
    ['/api/admin/pending-plan-requests/:requestId/approve', ['SUBSCRIPTIONS_ACTIVATE']],
    ['/api/admin/plans/:planId', ['BILLING_TIERS_MANAGE']],
    ['/api/admin/plans/:planId/delete', ['BILLING_TIERS_MANAGE']],
    ['/api/admin/plans', ['BILLING_TIERS_VIEW']],
    ['/api/admin/analytics', ['PLATFORM_ANALYTICS_VIEW']]
  ];
  const routeStart = /original(?:Get|Post|Patch|Delete)\.call\(app,\s*['"]([^'"]+)['"]/g;
  const starts = [...source.matchAll(routeStart)];
  for (const [route, permissions] of cases) {
    const current = starts.findIndex(match => match[1] === route);
    assert.ok(current >= 0, 'route exists: ' + route);
    const end = starts[current + 1]?.index ?? source.length;
    const handler = source.slice(starts[current].index, end);
    for (const permission of permissions) {
      assert.ok(handler.includes("requireAdminPermission(req,res,'" + permission + "')"),
        route + ' must require ' + permission);
    }
  }
});

test('every active Admin API route has a server-side role or permission gate', async () => {
  const files = [
    { path: '../admin-management.js', gate: /requireAdmin\s*\(|requireAdminPermission\s*\(/, tombstone: route => route === '/api/admin/businesses/:businessId/delete' },
    { path: '../admin-invitations.js', gate: /requireSuperAdmin\s*\(/, tokenRoute: route => route === '/api/admin/invitations/accept' },
    { path: '../admin-two-factor.js', gate: /requireAdmin\s*\(/, exception: () => false },
    { path: '../admin-dangerous-actions.js', gate: /currentAdmin\s*\(/, exception: () => false }
  ];
  for (const file of files) {
    const source = await readFile(new URL(file.path, import.meta.url), 'utf8');
    const routeStart = /original(?:Get|Post|Patch|Delete)\.call\(app,\s*['"]([^'"]+)['"]/g;
    const starts = [...source.matchAll(routeStart)];
    for (let i = 0; i < starts.length; i++) {
      const route = starts[i][1];
      if (!route.startsWith('/api/admin/')) continue;
      const end = starts[i + 1]?.index ?? source.length;
      const handler = source.slice(starts[i].index, end);
      if (file.tombstone?.(route)) {
        assert.ok(handler.includes('status(410)'), route + ' must remain a disabled deletion tombstone');
      } else if (file.tokenRoute?.(route)) {
        assert.ok(handler.includes('accept_admin_invitation'), 'invitation acceptance must use the token-bound bootstrap helper');
        assert.ok(handler.includes('tokenHash'), 'invitation acceptance must use a token digest');
      } else {
        assert.match(handler, file.gate, route + ' must have a server-side authorization gate');
      }
    }
  }
});

test('platform settings route keeps the legacy path until request RLS is enabled', async () => {
  const source = await readFile(new URL('../admin-management.js', import.meta.url), 'utf8');
  assert.match(
    source,
    /if\(process\.env\.RLS_REQUEST_CONTEXT_ENABLED==='true'\)\s*\{\s*await prisma\.\$queryRawUnsafe\('SELECT private\.set_admin_platform_setting\(\$1,\$2\)'[\s\S]*?\}\s*else\s*\{\s*await prisma\.\$executeRawUnsafe\('INSERT INTO "AdminPlatformSetting"/
  );
});

test('Admin alert routes use the permission-scoped roster and assignee helpers', async () => {
  const source = await readFile(new URL('../admin-management.js', import.meta.url), 'utf8');
  assert.match(source, /SELECT \* FROM private\.get_admin_alert_user_names\(\)/);
  assert.match(source, /SELECT private\.upsert_admin_alert_action\(\$1,\$2,\$3,\$4\) AS "ok"/);
  assert.doesNotMatch(source, /INSERT INTO "AdminAlertAction"/,
    'alert writes must go through the restricted database helper');
  assert.doesNotMatch(source, /getAdminAccessForUser\(prisma,assignedToUserId\)/,
    'alert assignment must not read another Admin permission rows directly');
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
