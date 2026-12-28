import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';

const sharedClientFiles = [
  'bootstrap.js',
  'server (1).js',
  'admin-auth.js',
  'admin-invitations.js',
  'admin-management.js',
  'admin-two-factor.js',
  'admin-dangerous-actions.js',
  'manual-subscription-upi.js',
  'notification-preload.js',
  'business-permissions.js',
  'feature-entitlements.js',
  'authoritative-public-order.js',
  'customer-order-and-owner-management.js',
  'billing-pos.js',
  'qr-history.js',
  'owner-orders-route-fix.js',
  'orderRoutes.js',
  'subscription-plan-sync.js',
  'advanced-analytics.js',
  'whatsapp-automation.js',
  'whatsapp-order-automation.js',
  'menu-image-storage.js',
  'menu-item-edit-fix.js',
  'billing-pos-entry-fix.js',
  'billing-day-close-fix.js',
  'billing-day-report.js',
  'billing-invoice-redirect-fix.js',
  'authoritative-business-status.js',
  'business-account-flow.js',
  'onboarding-guard.js',
  'public-google-review-link.js',
  'public-qr.js',
  'business-status.js',
  'customerJourney.js'
];

test('main, Admin and route modules use the single shared Prisma client', async () => {
  for (const path of sharedClientFiles) {
    const source = await readFile(new URL('../' + path, import.meta.url), 'utf8');
    assert.match(source, /import\s*\{\s*prisma(?:\s*,\s*lookupSessionIdentity)?\s*\}\s*from\s*['"]\.\/db\.js['"]/, path);
    assert.ok(!source.includes('new PrismaClient('), path);
  }
});

test('db.js owns the singleton and exports the request-scoped Prisma proxy', async () => {
  const source = await readFile(new URL('../db.js', import.meta.url), 'utf8');
  assert.ok(source.includes('new PrismaClient()'));
  assert.ok(source.includes('createRequestScopedPrisma(basePrisma)'));
  assert.ok(source.includes('globalForPrisma.__reputeTechPrisma = basePrisma'));
});

test('active QR and notification routes use interactive transactions', async () => {
  for (const path of ['server (1).js', 'notification-preload.js']) {
    const source = await readFile(new URL('../' + path, import.meta.url), 'utf8');
    assert.doesNotMatch(source, /\$transaction\s*\(\s*\[/, path);
    assert.doesNotMatch(source, /\$transaction\s*\(\s*unique\.map/, path);
  }
});

test('embedded Admin Accounts layout fills its dashboard frame and has no return link', async () => {
  const source = await readFile(new URL('../admin-invitations.js', import.meta.url), 'utf8');
  assert.ok(source.includes('.wrap{width:100%;max-width:none;margin:0;padding:0}'));
  assert.ok(!source.includes('Back to Super Admin dashboard'));
  assert.ok(source.includes('src="/admin-access-ui.js" defer'));
  assert.ok(source.includes('id="adminAccessUiScript"'));
  assert.ok(source.includes("originalGet.call(app, '/admin-access-ui.js'"));
});
