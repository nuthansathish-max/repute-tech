import test from 'node:test';
import assert from 'node:assert/strict';
import { PrismaClient } from '@prisma/client';
import { createBusinessPermissionMiddleware } from '../business-permissions.js';

const databaseUrl = process.env.TENANT_ISOLATION_DATABASE_URL || process.env.DATABASE_URL;
const enabled = process.env.RUN_TENANT_DB_INTEGRATION === 'true';
const prisma = new PrismaClient({ datasources: { db: { url: databaseUrl } } });

function makeResponse() {
  return {
    statusCode: 200,
    body: null,
    redirectedTo: null,
    status(code) { this.statusCode = code; return this; },
    json(body) { this.body = body; return this; },
    redirect(path) { this.redirectedTo = path; return this; }
  };
}

test('active businessPermissionMiddleware enforces two-business isolation against PostgreSQL', { skip: !enabled }, async () => {
  const suffix = `active-middleware-${process.pid}-${Date.now()}`;
  const ids = { users: [], businesses: [], customers: [], menus: [], reviews: [], orders: [], qrs: [], menuItems: [] };
  const businessLookups = [];
  const guard = createBusinessPermissionMiddleware({
    prisma,
    currentUser: async req => req.testUser || null,
    getAdminAccess: async (_client, userId) => userId === 'active-test-super-admin'
      ? { role: 'SUPER_ADMIN', isActive: true }
      : null,
    isPlanFeatureEnabled: async () => true
  });

  async function run(user, method, path, body = {}) {
    const req = { user: null, testUser: user, method, path, originalUrl: path, params: {}, query: {}, body };
    const res = makeResponse();
    let nextCalled = false;
    let nextError = null;
    await guard(req, res, error => { if (error) nextError = error; else nextCalled = true; });
    if (nextError) throw nextError;
    return { req, res, nextCalled };
  }

  try {
    const userA = await prisma.user.create({ data: { email: `${suffix}-a@example.invalid`, name: 'Active Tenant A' } });
    const userB = await prisma.user.create({ data: { email: `${suffix}-b@example.invalid`, name: 'Active Tenant B' } });
    ids.users.push(userA.id, userB.id);

    const businessA = await prisma.business.create({ data: { name: 'Active Tenant A', type: 'RESTAURANT', slug: `${suffix}-a` } });
    const businessB = await prisma.business.create({ data: { name: 'Active Tenant B', type: 'RESTAURANT', slug: `${suffix}-b` } });
    ids.businesses.push(businessA.id, businessB.id);
    await prisma.businessMember.create({ data: { userId: userA.id, businessId: businessA.id, role: 'OWNER' } });
    await prisma.businessMember.create({ data: { userId: userB.id, businessId: businessB.id, role: 'OWNER' } });

    const customerA = await prisma.customer.create({ data: { businessId: businessA.id, name: 'Customer A' } });
    const customerB = await prisma.customer.create({ data: { businessId: businessB.id, name: 'Customer B' } });
    ids.customers.push(customerA.id, customerB.id);

    const menuA = await prisma.menu.create({ data: { businessId: businessA.id, name: 'Menu A' } });
    const menuB = await prisma.menu.create({ data: { businessId: businessB.id, name: 'Menu B' } });
    ids.menus.push(menuA.id, menuB.id);

    const reviewA = await prisma.review.create({ data: { businessId: businessA.id, authorName: 'Reviewer A', rating: 5 } });
    const reviewB = await prisma.review.create({ data: { businessId: businessB.id, authorName: 'Reviewer B', rating: 4 } });
    ids.reviews.push(reviewA.id, reviewB.id);

    const orderA = await prisma.order.create({ data: { businessId: businessA.id, menuId: menuA.id, customerId: customerA.id, orderNumber: `${suffix}-A`, customerName: 'Order A', total: '10.00' } });
    const orderB = await prisma.order.create({ data: { businessId: businessB.id, menuId: menuB.id, customerId: customerB.id, orderNumber: `${suffix}-B`, customerName: 'Order B', total: '20.00' } });
    ids.orders.push(orderA.id, orderB.id);

    const qrA = await prisma.smartQr.create({ data: { businessId: businessA.id, name: 'QR A', slug: `${suffix}-qr-a`, destination: { type: 'menu' } } });
    const qrB = await prisma.smartQr.create({ data: { businessId: businessB.id, name: 'QR B', slug: `${suffix}-qr-b`, destination: { type: 'menu' } } });
    ids.qrs.push(qrA.id, qrB.id);

    const itemB = await prisma.menuItem.create({ data: { menuId: menuB.id, name: 'Menu item B', price: '5.00' } });
    ids.menuItems.push(itemB.id);

    const userAContext = { id: userA.id, role: 'OWNER' };
    const ownCases = [
      ['GET', `/api/reviews/${reviewA.id}`],
      ['PATCH', `/api/reviews/${reviewA.id}/approve`],
      ['GET', `/api/orders/${orderA.id}`],
      ['GET', `/api/qr/${qrA.id}`],
      ['GET', `/api/menus/${menuA.id}`],
      ['PATCH', `/api/menus/${menuA.id}`],
      ['GET', `/api/customers/${customerA.id}`],
      ['POST', `/api/customers/${customerA.id}/consent`],
      ['POST', `/api/customers/${customerA.id}/interactions`],
      ['GET', `/api/businesses/${businessA.id}/menus`],
      ['GET', `/api/businesses/${businessA.id}/customers`],
      ['GET', `/api/businesses/${businessA.id}/qr`]
    ];
    for (const [method, path] of ownCases) {
      const result = await run(userAContext, method, path, { businessId: businessA.id });
      assert.equal(result.nextCalled, true, `owner should pass own tenant route: ${method} ${path}`);
    }

    const foreignCases = [
      ['GET', `/api/reviews/${reviewB.id}`],
      ['PATCH', `/api/reviews/${reviewB.id}/approve`],
      ['GET', `/api/orders/${orderB.id}`],
      ['GET', `/api/qr/${qrB.id}`],
      ['GET', `/api/menus/${menuB.id}`],
      ['PATCH', `/api/menus/${menuB.id}`],
      ['GET', `/api/menus/${itemB.id}/items`],
      ['GET', `/api/customers/${customerB.id}`],
      ['POST', `/api/customers/${customerB.id}/consent`],
      ['POST', `/api/customers/${customerB.id}/interactions`],
      ['GET', `/api/businesses/${businessB.id}/menus`],
      ['GET', `/api/businesses/${businessB.id}/customers`],
      ['GET', `/api/businesses/${businessB.id}/qr`]
    ];
    for (const [method, path] of foreignCases) {
      const result = await run(userAContext, method, path, { businessId: businessA.id });
      assert.equal(result.nextCalled, false, `foreign tenant route must be blocked: ${method} ${path}`);
      assert.equal(result.res.statusCode, 403, `foreign tenant route should return 403: ${method} ${path}`);
    }

    for (const [method, path] of [['POST', '/api/menus'], ['POST', '/api/customers'], ['POST', '/api/qr']]) {
      const result = await run(userAContext, method, path, { businessId: businessB.id });
      assert.equal(result.nextCalled, false, `create route cannot spoof another business: ${method} ${path}`);
      assert.equal(result.res.statusCode, 403);
    }
    for (const [method, path] of [['POST', '/api/menus'], ['POST', '/api/customers'], ['POST', '/api/qr']]) {
      const result = await run(userAContext, method, path, { businessId: businessA.id });
      assert.equal(result.nextCalled, true, `create route should accept the user's own business: ${method} ${path}`);
    }

    for (const [method, path] of [
      ['GET', `/api/reviews/${suffix}-missing`],
      ['PATCH', `/api/menus/${suffix}-missing`],
      ['GET', `/api/customers/${suffix}-missing`],
      ['GET', `/api/qr/${suffix}-missing`],
      ['GET', `/api/orders/${suffix}-missing`]
    ]) {
      const result = await run(userAContext, method, path, { businessId: businessA.id });
      assert.equal(result.nextCalled, false, `missing resource must fail closed: ${method} ${path}`);
      assert.equal(result.res.statusCode, 404);
      assert.deepEqual(result.res.body, { error: 'Resource not found' });
    }

    const ordinaryAdmin = await run({ id: userA.id, role: 'ADMIN' }, 'GET', `/api/businesses/${businessB.id}/menus`);
    assert.equal(ordinaryAdmin.nextCalled, false, 'legacy ADMIN role must not bypass tenant membership');
    assert.equal(ordinaryAdmin.res.statusCode, 403);

    const platformSuperAdmin = await run({ id: 'active-test-super-admin', role: 'ADMIN' }, 'GET', `/api/businesses/${businessB.id}/menus`);
    assert.equal(platformSuperAdmin.nextCalled, true, 'an active SUPER_ADMIN grant may bypass tenant membership');

    const publicQrScan = await run(null, 'POST', `/api/qr/${qrB.id}/scan`);
    assert.equal(publicQrScan.nextCalled, true, 'the explicitly public QR scan route must remain public');
    const publicOrder = await run(null, 'POST', '/api/public/orders');
    assert.equal(publicOrder.nextCalled, true, 'the explicitly public order route must remain public');
  } finally {
    for (const id of ids.orders) await prisma.order.deleteMany({ where: { id } });
    for (const id of ids.reviews) await prisma.review.deleteMany({ where: { id } });
    for (const id of ids.qrs) await prisma.smartQr.deleteMany({ where: { id } });
    for (const id of ids.menuItems) await prisma.menuItem.deleteMany({ where: { id } });
    for (const id of ids.menus) await prisma.menu.deleteMany({ where: { id } });
    for (const id of ids.customers) await prisma.customer.deleteMany({ where: { id } });
    await prisma.businessMember.deleteMany({ where: { businessId: { in: ids.businesses } } });
    for (const id of ids.businesses) await prisma.business.deleteMany({ where: { id } });
    for (const id of ids.users) await prisma.user.deleteMany({ where: { id } });
  }
});

test.after(async () => { await prisma.$disconnect(); });
