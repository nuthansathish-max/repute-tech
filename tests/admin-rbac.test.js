import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';

const adminManagement = await readFile(new URL('../admin-management.js', import.meta.url), 'utf8');
const businessPermissions = await readFile(new URL('../business-permissions.js', import.meta.url), 'utf8');
const server = await readFile(new URL('../server (1).js', import.meta.url), 'utf8');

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

test('Business workspace authorization does not grant global access from platform role labels', () => {
  assert.ok(!businessPermissions.includes("['ADMIN','SUPER_ADMIN'].includes(user.role)"));
  assert.ok(!businessPermissions.includes("['ADMIN','SUPER_ADMIN'].includes(analyticsUser.role)"));
  assert.ok(businessPermissions.includes("platformAdminAccess?.role === 'SUPER_ADMIN'"));
  assert.ok(server.includes("return access?.role==='SUPER_ADMIN'"));
  assert.ok(server.includes("requireAdmin(req,res,'MASTER_OVERVIEW_VIEW')"));
  assert.ok(server.includes("requireAdmin(req,res,'BILLING_TIERS_VIEW')"));
  assert.ok(server.includes("const isAdmin=adminAccess?hasAdminPermission(adminAccess,'PAYMENTS_VIEW'):false;"));
});


test('Business permission middleware scopes singular business routes using the URL business ID', () => {
  assert.ok(businessPermissions.includes("path.match(/^\\/api\\/business(?:es)?\\/([^/]+)/)"));
  assert.ok(businessPermissions.includes("const businessRouteMatch = path.match(/^\\/api\\/business(?:es)?\\/([^/]+)/);"));
  assert.ok(businessPermissions.includes("path.match(/^\\/api\\/whatsapp\\/status\\/([^/]+)/)"));
  const statusMatch = '/api/whatsapp/status/business-e'.match(new RegExp('^/api/whatsapp/status/([^/]+)'));
  assert.equal(statusMatch[1], 'business-e');
  for (const route of [
    '/api/business/business-a/members',
    '/api/business/business-b/ai-settings',
    '/api/business/business-c/entitlements',
    '/api/businesses/business-d/dashboard'
  ]) {
    const match = route.match(new RegExp('^/api/business(?:es)?/([^/]+)'));
    assert.ok(match, route);
    assert.equal(match[1], route.split('/')[3], route);
  }
});
