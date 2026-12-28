import test from 'node:test';
import assert from 'node:assert/strict';
import express from 'express';

// Isolated module-level test; the full server import chain is audited separately.
await import('../authoritative-public-order.js');
await import('../customer-order-and-owner-management.js');

test('authoritative module registers its order routes before the legacy duplicate when imported first', async () => {
  const app = express();
  let listenTimer;
  const server = await Promise.race([
    app.listen(0, '127.0.0.1'),
    new Promise((_, reject) => {
      listenTimer = setTimeout(() => reject(new Error('Public-order route registration did not finish before the listen timeout')), 5000);
    })
  ]).finally(() => clearTimeout(listenTimer));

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

    // Exercise the registered route over HTTP. With no app-wide JSON parser,
    // only the authoritative handler's route-specific parser can read this
    // request and produce its distinct validation response.
    const response = await fetch(`http://127.0.0.1:${server.address().port}/api/public/orders`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({}),
      signal: AbortSignal.timeout(5000)
    });
    assert.equal(response.status, 400);
    assert.deepEqual(await response.json(), {
      error: 'Name, phone number and at least one item are required'
    });
  } finally {
    server.closeAllConnections?.();
    if (server.listening) {
      await new Promise((resolve, reject) => {
        server.close(error => error ? reject(error) : resolve());
      });
    }
  }
});
