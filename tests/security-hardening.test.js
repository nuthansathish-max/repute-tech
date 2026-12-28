import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import express from 'express';
import helmet from 'helmet';
import { createRateLimiter, isAllowedFrontendAssetPath } from '../security-middleware.js';
import { createRequestIdentityMiddleware } from '../request-identity-middleware.js';

function responseRecorder() {
  return {
    headers: {},
    statusCode: 200,
    body: null,
    setHeader(name, value) { this.headers[name] = String(value); },
    status(code) { this.statusCode = code; return this; },
    json(value) { this.body = value; return this; }
  };
}

function invoke(limiter, ip = '203.0.113.10') {
  const req = { ip, socket: { remoteAddress: ip } };
  const res = responseRecorder();
  let nextCalled = false;
  limiter(req, res, () => { nextCalled = true; });
  return { req, res, nextCalled };
}

test('authentication limiter allows requests up to the configured limit and blocks the next request', () => {
  const limiter = createRateLimiter({ name: 'test-login-limit', windowMs: 60_000, max: 2 });
  assert.equal(invoke(limiter).nextCalled, true);
  assert.equal(invoke(limiter).nextCalled, true);
  const blocked = invoke(limiter);
  assert.equal(blocked.nextCalled, false);
  assert.equal(blocked.res.statusCode, 429);
  assert.ok(Number(blocked.res.headers['Retry-After']) > 0);
  assert.equal(blocked.res.body.error, 'Too many requests. Please try again later.');
});

test('rate-limit buckets are isolated by endpoint name and client IP', () => {
  const login = createRateLimiter({ name: 'test-login-isolation', windowMs: 60_000, max: 1 });
  const signup = createRateLimiter({ name: 'test-signup-isolation', windowMs: 60_000, max: 1 });
  assert.equal(invoke(login, '203.0.113.11').nextCalled, true);
  assert.equal(invoke(login, '203.0.113.11').res.statusCode, 429);
  assert.equal(invoke(signup, '203.0.113.11').nextCalled, true);
  assert.equal(invoke(login, '203.0.113.12').nextCalled, true);
});

test('rate limiter rejects invalid configuration', () => {
  assert.throws(() => createRateLimiter({ name: 'bad-limit', windowMs: 0, max: 1 }), TypeError);
  assert.throws(() => createRateLimiter({ name: 'bad-limit', windowMs: 1000, max: 0 }), TypeError);
});

test('production session secrets cannot fall back to a known development value and logout clears Secure cookies', async () => {
  const auth = await readFile(new URL('../auth.js', import.meta.url), 'utf8');
  assert.ok(auth.includes("process.env.NODE_ENV === 'production' ? (() => { throw new Error('SESSION_SECRET must be configured in production'); })()"));
  assert.ok(auth.includes("if(process.env.NODE_ENV==='production')parts.push('Secure');res.setHeader('Set-Cookie',parts.join('; '));"));
});

test('CORS uses an explicit allowlist and auth endpoints have separate rate limits', async () => {
  const server = await readFile(new URL('../server (1).js', import.meta.url), 'utf8');
  assert.ok(server.includes("'https://reputetechs.in'"));
  assert.ok(server.includes("'https://www.reputetechs.in'"));
  assert.ok(server.includes("'https://repute-tech-in.onrender.com'"));
  assert.ok(server.includes("return callback(new Error('Origin not allowed by CORS'))"));
  assert.ok(!server.includes("origin:process.env.FRONTEND_ORIGIN||true"));
  assert.ok(server.includes("name: 'auth-login', windowMs: 15 * 60 * 1000, max: 10"));
  assert.ok(server.includes("name: 'auth-signup', windowMs: 60 * 60 * 1000, max: 5"));
  assert.ok(server.includes("name: 'auth-two-factor', windowMs: 10 * 60 * 1000, max: 8"));
});


test('frontend static serving is restricted to explicitly approved browser assets', async () => {
  for (const asset of [
    '/index.html',
    '/app-enhancements.js',
    '/orders-ui.js',
    '/auth-enhancements.js',
    '/reliability-enhancements.js',
    '/manual-subscription-upi-owner.js',
    '/subscription-kyc-wizard.js',
    '/stable-action-controls.js',
    '/review-action-finalizer.js',
    '/runtime-stability-fix.js',
    '/review-sync-fix.js',
    '/admin-announcements.js',
    '/manual-subscription-upi-admin.js'
  ]) assert.equal(isAllowedFrontendAssetPath(asset), true, asset);

  for (const privatePath of [
    '/auth.js',
    '/db.js',
    '/server (1).js',
    '/production.js',
    '/schema.prisma',
    '/package.json',
    '/.env',
    '/security-middleware.js',
    '/../auth.js',
    '/index.html/../../auth.js',
    '/'
  ]) assert.equal(isAllowedFrontendAssetPath(privatePath), false, privatePath);

  const server = await readFile(new URL('../server (1).js', import.meta.url), 'utf8');
  assert.ok(server.includes('if(!isAllowedFrontendAssetPath(req.path)) return next();'));
  assert.ok(server.includes("if(path.extname(req.path)||req.path.split('/').some(segment=>segment.startsWith('.'))){"));
  assert.ok(server.includes("return res.status(404).type('html').set('Cache-Control','no-store').send(renderErrorPage(404));"));
  assert.ok(!server.includes('app.use(express.static(frontend));'));
});

test('anonymous public QR feedback is rate limited before the customer router is mounted', async () => {
  const server = await readFile(new URL('../server (1).js', import.meta.url), 'utf8');
  const limiter = server.indexOf("app.use('/api/customer/feedback', createRateLimiter({");
  const router = server.indexOf("app.use('/api/customer', customerJourneyRouter)");
  assert.ok(limiter >= 0, 'public feedback rate limiter must be registered');
  assert.ok(router >= 0, 'customer journey router must be registered');
  assert.ok(limiter < router, 'feedback rate limiter must run before the public feedback route');
  assert.ok(server.includes("name: 'public-customer-feedback', windowMs: 15 * 60 * 1000, max: 10"));
});

 
test('Helmet emits baseline browser security headers and is enabled in the application', async () => {
  const app = express();
  app.use(helmet({ contentSecurityPolicy: false }));
  app.get('/security-header-probe', (_req, res) => res.status(200).send('ok'));
  const server = createServer(app);
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });

  try {
    const response = await fetch('http://127.0.0.1:' + server.address().port + '/security-header-probe', {
      signal: AbortSignal.timeout(5000)
    });
    assert.equal(response.status, 200);
    await response.text();
    assert.equal(response.headers.get('x-content-type-options'), 'nosniff');
    assert.equal(response.headers.get('x-frame-options'), 'SAMEORIGIN');
    assert.equal(response.headers.get('referrer-policy'), 'no-referrer');
    assert.match(response.headers.get('strict-transport-security') || '', /max-age=/);

    const application = await readFile(new URL('../server (1).js', import.meta.url), 'utf8');
    assert.ok(application.includes("app.use(helmet({ contentSecurityPolicy: false }));"));
  } finally {
    server.closeAllConnections?.();
    if (server.listening) {
      await new Promise((resolve, reject) => {
        server.close(error => error ? reject(error) : resolve());
      });
    }
  }
});


test('request identity middleware is a no-op unless explicitly enabled', async () => {
  let lookupCalls = 0;
  let nextCalls = 0;
  const middleware = createRequestIdentityMiddleware({
    enabled: false,
    lookupSessionIdentity: async () => {
      lookupCalls += 1;
      return null;
    }
  });
  await middleware(
    { headers: { cookie: 'rp_session=should-not-be-read' } },
    {},
    error => {
      assert.equal(error, undefined);
      nextCalls += 1;
    }
  );
  assert.equal(nextCalls, 1);
  assert.equal(lookupCalls, 0);

  const server = await readFile(new URL('../server (1).js', import.meta.url), 'utf8');
  assert.ok(server.includes("if (process.env.RLS_REQUEST_CONTEXT_ENABLED === 'true')"));
  assert.ok(server.includes("app.use(createRequestIdentityMiddleware({"));
  assert.ok(server.includes("RLS_IDENTITY_HMAC_KEY must contain at least 32 bytes"));
});
