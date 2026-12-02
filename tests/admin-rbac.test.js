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
