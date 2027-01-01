import test from 'node:test';
import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import { createPublicRequestIdentity } from '../public-request-identity.js';

const assertionSecret = 'public-assertion-test-key-with-more-than-32-bytes';
const phoneHashSecret = 'public-phone-hmac-test-key-with-more-than-32-bytes';
const fixture = {
  qrId: 'qr-a',
  businessId: 'business-a',
  isActive: true,
  menus: [
    { id: 'menu-a', itemIds: ['item-a1', 'item-a2'] },
    { id: 'menu-b', itemIds: ['item-b1'] }
  ]
};

function decode(token) {
  const [payload, signature, extra] = token.split('.');
  assert.ok(payload);
  assert.match(signature, /^[a-f0-9]{64}$/);
  assert.equal(extra, undefined);
  return JSON.parse(Buffer.from(payload, 'base64url').toString('utf8'));
}

function service(overrides = {}) {
  const calls = [];
  const identity = createPublicRequestIdentity({
    resolvePublicQr: async slug => {
      calls.push(slug);
      return fixture;
    },
    assertionSecret,
    phoneHashSecret,
    now: () => 2000,
    ...overrides
  });
  return { identity, calls };
}

test('public QR assertion is derived from the trusted slug resolver', async () => {
  const { identity, calls } = service();
  const result = await identity.issueQrScan(' public-qr-slug ');
  assert.deepEqual(calls, ['public-qr-slug']);
  assert.equal(result.qrId, 'qr-a');
  assert.equal(result.businessId, 'business-a');
  const claims = decode(result.assertion);
  assert.equal(claims.public_scope, 'qr_scan');
  assert.equal(claims.qr_id, 'qr-a');
  assert.equal(claims.business_id, 'business-a');
  assert.equal(claims.exp - claims.iat, 30);
});

test('inactive or missing QR cannot receive a public assertion', async () => {
  const inactive = createPublicRequestIdentity({
    resolvePublicQr: async () => ({ ...fixture, isActive: false }),
    assertionSecret,
    phoneHashSecret
  });
  assert.equal(await inactive.issueQrScan('slug-a'), null);
  const missing = createPublicRequestIdentity({
    resolvePublicQr: async () => null,
    assertionSecret,
    phoneHashSecret
  });
  assert.equal(await missing.issueMenu('slug-a', 'menu-a'), null);
});

test('public menu assertion rejects a menu not returned by the QR resolver', async () => {
  const { identity } = service();
  assert.equal(await identity.issueMenu('slug-a', 'menu-from-another-business'), null);
  const result = await identity.issueMenu('slug-a', 'menu-b');
  assert.equal(decode(result.assertion).menu_id, 'menu-b');
});

test('public order assertion binds selected items, published menus, and server IDs', async () => {
  const { identity } = service();
  const result = await identity.issueOrder('slug-a', ['item-b1', 'item-a1'], '+91 98765-43210');
  const claims = decode(result.assertion);
  const expectedPhoneHash = createHmac('sha256', phoneHashSecret).update('+919876543210').digest('hex');

  assert.equal(claims.public_scope, 'public_order');
  assert.equal(claims.qr_id, 'qr-a');
  assert.equal(claims.business_id, 'business-a');
  assert.deepEqual(claims.menu_ids, ['menu-a', 'menu-b']);
  assert.equal(claims.menu_id, 'menu-b');
  assert.equal(claims.customer_phone_hash, expectedPhoneHash);
  assert.equal(claims.customer_phone_hash_version, 'v1');
  assert.equal(result.customerPhoneHashVersion, 'v1');
  assert.match(claims.order_id, /^[0-9a-f-]{36}$/);
  assert.match(claims.interaction_id, /^[0-9a-f-]{36}$/);
  assert.notEqual(claims.order_id, claims.interaction_id);
  assert.equal(JSON.stringify(result).includes('+919876543210'), false);
  assert.equal(JSON.stringify(claims).includes('+919876543210'), false);
});

test('checkout rejects item IDs outside the trusted QR published-menu allowlist', async () => {
  const { identity } = service();
  await assert.rejects(
    identity.issueOrder('slug-a', ['item-from-business-b'], '+919876543210'),
    /outside the QR published-menu allowlist/
  );
});

test('checkout rejects duplicate, empty, or oversized item selections', async () => {
  const { identity } = service();
  await assert.rejects(identity.issueOrder('slug-a', [], '+919876543210'), /one to 100/);
  await assert.rejects(identity.issueOrder('slug-a', ['item-a1', 'item-a1'], '+919876543210'), /duplicate menu-item IDs/);
  await assert.rejects(identity.issueOrder('slug-a', Array.from({ length: 101 }, (_, i) => 'item-' + i), '+919876543210'), /one to 100/);
});

test('resolver data must be active, bounded, and internally consistent', async () => {
  const invalidCases = [
    { ...fixture, qrId: '' },
    { ...fixture, businessId: '' },
    { ...fixture, menus: Array.from({ length: 33 }, (_, i) => ({ id: 'm' + i, itemIds: [] })) },
    { ...fixture, menus: [{ id: 'menu-a', itemIds: [] }, { id: 'menu-a', itemIds: [] }] },
    { ...fixture, menus: [{ id: 'menu-a', itemIds: ['same'] }, { id: 'menu-b', itemIds: ['same'] }] }
  ];
  for (const invalid of invalidCases) {
    const identity = createPublicRequestIdentity({
      resolvePublicQr: async () => invalid,
      assertionSecret,
      phoneHashSecret
    });
    await assert.rejects(identity.issueQrScan('slug-a'));
  }
});

test('phone hashing requires a separate strong server secret and valid phone input', async () => {
  assert.throws(() => createPublicRequestIdentity({
    resolvePublicQr: async () => fixture,
    assertionSecret,
    phoneHashSecret: 'too-short'
  }), /RLS_PUBLIC_PHONE_HMAC_KEY/);
  const { identity } = service();
  await assert.rejects(identity.issueOrder('slug-a', ['item-a1'], 'abc'), /valid customer phone number/);
  assert.throws(() => createPublicRequestIdentity({
    resolvePublicQr: async () => fixture,
    assertionSecret,
    phoneHashSecret,
    phoneHashVersion: 'invalid version'
  }), /RLS_PUBLIC_PHONE_HMAC_KEY_VERSION/);
});
