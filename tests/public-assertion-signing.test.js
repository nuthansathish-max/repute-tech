import test from 'node:test';
import assert from 'node:assert/strict';
import { signPublicAssertion } from '../db-request-context.js';

const secret = 'public-assertion-unit-test-secret-32-bytes-minimum';

function claims(token) {
  const [payload, signature, extra] = token.split('.');
  assert.ok(payload, 'assertion has a payload');
  assert.ok(signature, 'assertion has a signature');
  assert.equal(extra, undefined, 'assertion has exactly two segments');
  return JSON.parse(Buffer.from(payload, 'base64url').toString('utf8'));
}

test('QR scan assertion is limited to QR and business identity', () => {
  const result = claims(signPublicAssertion({
    scope: 'qr_scan',
    qrId: 'qr-a',
    businessId: 'business-a',
    secret,
    issuedAt: 1000,
    ttlSeconds: 20
  }));

  assert.equal(result.actor_type, 'public');
  assert.equal(result.public_scope, 'qr_scan');
  assert.equal(result.qr_id, 'qr-a');
  assert.equal(result.business_id, 'business-a');
  assert.equal(result.iat, 1000);
  assert.equal(result.exp, 1020);
  assert.equal('menu_id' in result, false);
  assert.equal('menu_ids' in result, false);
  assert.equal('customer_phone_hash' in result, false);
  assert.equal('order_id' in result, false);
  assert.equal('interaction_id' in result, false);
});

test('public menu assertion requires and binds one menu', () => {
  const result = claims(signPublicAssertion({
    scope: 'public_menu',
    qrId: 'qr-a',
    businessId: 'business-a',
    menuId: 'menu-a',
    secret
  }));

  assert.equal(result.menu_id, 'menu-a');
  assert.equal('menu_ids' in result, false);
});

test('public order assertion canonicalizes its published menu allowlist', () => {
  const result = claims(signPublicAssertion({
    scope: 'public_order',
    qrId: 'qr-a',
    businessId: 'business-a',
    menuId: 'menu-b',
    menuIds: ['menu-b', 'menu-a', 'menu-b', '  '],
    customerPhoneHash: 'A'.repeat(64),
    orderId: 'order-server-generated',
    interactionId: 'interaction-server-generated',
    secret
  }));

  assert.deepEqual(result.menu_ids, ['menu-a', 'menu-b']);
  assert.equal(result.menu_id, 'menu-b');
  assert.equal(result.customer_phone_hash, 'a'.repeat(64));
  assert.equal(result.customer_phone_hash_version, 'v1');
  assert.equal(result.order_id, 'order-server-generated');
  assert.equal(result.interaction_id, 'interaction-server-generated');
});

test('public assertions reject unsupported scope and missing QR/business binding', () => {
  assert.throws(() => signPublicAssertion({ scope: 'user', qrId: 'qr-a', businessId: 'business-a', secret }), /supported scope/);
  assert.throws(() => signPublicAssertion({ scope: 'qr_scan', businessId: 'business-a', secret }), /supported scope/);
  assert.throws(() => signPublicAssertion({ scope: 'qr_scan', qrId: 'qr-a', secret }), /supported scope/);
});

test('menu and order assertions reject missing or invalid scope-specific claims', () => {
  const base = { qrId: 'qr-a', businessId: 'business-a', secret };
  assert.throws(() => signPublicAssertion({ ...base, scope: 'public_menu' }), /published menu ID/);
  assert.throws(() => signPublicAssertion({ ...base, scope: 'public_order', menuId: 'menu-a' }), /one to 32 published menu IDs/);
  assert.throws(() => signPublicAssertion({ ...base, scope: 'public_order', menuId: 'menu-a', menuIds: ['menu-b'], customerPhoneHash: 'a'.repeat(64), orderId: 'order-a', interactionId: 'interaction-a' }), /one to 32 published menu IDs/);
  assert.throws(() => signPublicAssertion({ ...base, scope: 'public_order', menuId: 'menu-a', menuIds: ['menu-a'], customerPhoneHash: 'not-a-digest', orderId: 'order-a', interactionId: 'interaction-a' }), /keyed HMAC-SHA-256/);
  assert.throws(() => signPublicAssertion({ ...base, scope: 'public_order', menuId: 'menu-a', menuIds: ['menu-a'], customerPhoneHash: 'a'.repeat(64), customerPhoneHashVersion: 'invalid version', orderId: 'order-a', interactionId: 'interaction-a' }), /phone hash key version/);
  assert.throws(() => signPublicAssertion({ ...base, scope: 'public_order', menuId: 'menu-a', menuIds: ['menu-a'], customerPhoneHash: 'a'.repeat(64), interactionId: 'interaction-a' }), /server-generated order ID and interaction ID/);
  assert.throws(() => signPublicAssertion({ ...base, scope: 'public_order', menuId: 'menu-a', menuIds: ['menu-a'], customerPhoneHash: 'a'.repeat(64), orderId: 'order-a' }), /server-generated order ID and interaction ID/);
});

test('public assertion rejects weak keys, invalid TTL, and invalid issue time', () => {
  const base = { scope: 'qr_scan', qrId: 'qr-a', businessId: 'business-a' };
  assert.throws(() => signPublicAssertion({ ...base, secret: 'too-short' }), /at least 32 bytes/);
  assert.throws(() => signPublicAssertion({ ...base, secret, ttlSeconds: 0 }), /between 1 and 60 seconds/);
  assert.throws(() => signPublicAssertion({ ...base, secret, ttlSeconds: 61 }), /between 1 and 60 seconds/);
  assert.throws(() => signPublicAssertion({ ...base, secret, issuedAt: 1.5 }), /issue time and key ID/);
  assert.throws(() => signPublicAssertion({ ...base, secret, keyId: '' }), /issue time and key ID/);
});
