import test from 'node:test';
import assert from 'node:assert/strict';
import { createDatabasePublicQrResolver } from '../public-qr-bootstrap-resolver.js';

test('database resolver uses a parameterized slug and maps the narrow database result', async () => {
  let observed;
  const prisma = {
    async $queryRaw(strings, ...values) {
      observed = { strings: [...strings], values };
      return [{
        qr_id: 'qr-a',
        business_id: 'business-a',
        menus: [{ id: 'menu-a', itemIds: ['item-a'] }]
      }];
    }
  };
  const resolve = createDatabasePublicQrResolver({ prisma });
  const result = await resolve("slug' OR TRUE --");

  assert.deepEqual(observed.values, ["slug' OR TRUE --"]);
  assert.equal(observed.strings.join('?').includes("slug' OR TRUE --"), false);
  assert.deepEqual(result, {
    qrId: 'qr-a',
    businessId: 'business-a',
    isActive: true,
    menus: [{ id: 'menu-a', itemIds: ['item-a'] }]
  });
});

test('database resolver returns null for empty or missing QR results', async () => {
  let calls = 0;
  const resolve = createDatabasePublicQrResolver({
    prisma: { async $queryRaw() { calls += 1; return []; } }
  });
  assert.equal(await resolve(''), null);
  assert.equal(await resolve('missing-slug'), null);
  assert.equal(calls, 1);
});

test('database resolver rejects an ambiguous multi-row result', async () => {
  const resolve = createDatabasePublicQrResolver({
    prisma: { async $queryRaw() { return [{}, {}]; } }
  });
  await assert.rejects(resolve('slug-a'), /unexpected number of rows/);
});

test('database resolver requires a Prisma tagged query interface', () => {
  assert.throws(() => createDatabasePublicQrResolver({ prisma: {} }), /tagged \$queryRaw/);
});
