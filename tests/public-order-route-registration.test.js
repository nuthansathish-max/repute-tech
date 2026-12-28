import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import express from 'express';

// Capture route-registration behavior without invoking the application's
// listen wrapper. The test starts its own HTTP server after both modules have
// registered their routes, so it can verify first-match dispatch safely.
const originalListen = express.application.listen;
express.application.listen = function registrationOnlyListen() { return null; };
await import('../authoritative-public-order.js');
const app = express();
// Install the authoritative routes before importing the legacy module. This
// makes the intended first-match order explicit and avoids nested install calls
// while the legacy module registers its duplicate routes.
app.get('/__route_registration_trigger', (_req, res) => res.end());
await import('../customer-order-and-owner-management.js');
const registerRoutesListen = express.application.listen;

test('authoritative module registers its order routes before the legacy duplicate when imported first', async () => {
  let server;
  try {
    await Promise.race([
      registerRoutesListen.call(app, 0, '127.0.0.1'),
      new Promise((_, reject) => setTimeout(() => reject(new Error('Public-order route registration timed out')), 5000))
    ]);
    express.application.listen = originalListen;
    server = createServer(app);
    await new Promise((resolve, reject) => {
      server.once('error', reject);
      server.listen(0, '127.0.0.1', resolve);
    });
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
    express.application.listen = originalListen;
    server?.closeAllConnections?.();
    if (server?.listening) {
      await new Promise((resolve, reject) => {
        server.close(error => error ? reject(error) : resolve());
      });
    }
  }
});
