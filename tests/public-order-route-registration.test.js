import test from 'node:test';
import assert from 'node:assert/strict';
import express from 'express';

// Isolated module-level test; the full server import chain is audited separately.
await import('../authoritative-public-order.js');
await import('../customer-order-and-owner-management.js');

test('authoritative module registers its order routes before the legacy duplicate when imported first', async () => {
  const app = express();
  const server = await app.listen(0, '127.0.0.1');

  try {
    const stack = app._router?.stack || app.router?.stack || [];
    const postRoutes = stack.filter(layer =>
      layer.route?.path === '/api/public/orders' && layer.route.methods?.post
    );
    const getRoutes = stack.filter(layer =>
      layer.route?.path === '/q/:slug/order' && layer.route.methods?.get
    );

    assert.equal(postRoutes.length, 2, 'both existing POST registrations are present');
    assert.equal(getRoutes.length, 2, 'both existing order-page registrations are present');

    // authoritative-public-order.js installs its route-specific JSON parser
    // before the customer-order-and-owner-management.js duplicate is added.
    assert.equal(postRoutes[0].route.stack.length, 2);
    assert.equal(postRoutes[0].route.stack[0].name, 'jsonParser');
    assert.equal(postRoutes[1].route.stack.length, 1);

    assert.equal(typeof postRoutes[0].route.stack[1].handle, 'function');
    assert.equal(typeof postRoutes[1].route.stack[0].handle, 'function');
  } finally {
    if (server.listening) {
      await new Promise((resolve, reject) => {
        server.close(error => error ? reject(error) : resolve());
      });
    }
  }
});
