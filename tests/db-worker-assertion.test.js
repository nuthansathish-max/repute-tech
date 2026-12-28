import test from 'node:test';
import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import { signWorkerAssertion } from '../db-request-context.js';

const secret = 'test-worker-secret-with-at-least-32-bytes-long';

function decode(assertion) {
  const [payload, signature, extra] = assertion.split('.');
  assert.equal(extra, undefined);
  const expected = createHmac('sha256', secret).update(payload).digest('hex');
  assert.equal(signature, expected);
  return JSON.parse(Buffer.from(payload, 'base64url').toString('utf8'));
}

test('worker assertion signs a short-lived, audience-bound worker identity', () => {
  const assertion = signWorkerAssertion({
    workerName: 'review-sync',
    scopes: ['review_sync:read_locations', 'review_sync:write_reviews'],
    secret,
    keyId: 'test-worker-key',
    issuedAt: 1_800_000_000,
    ttlSeconds: 30
  });
  const payload = decode(assertion);
  assert.deepEqual(payload, {
    iss: 'reputetechs.in',
    aud: 'repute-db',
    actor_type: 'worker',
    worker: 'review-sync',
    scopes: ['review_sync:read_locations', 'review_sync:write_reviews'],
    kid: 'test-worker-key',
    iat: 1_800_000_000,
    exp: 1_800_000_030
  });
});

test('worker assertion removes duplicate scopes but preserves declared order', () => {
  const payload = decode(signWorkerAssertion({
    workerName: 'trial-reminder',
    scopes: ['trial_reminder:read', 'trial_reminder:write', 'trial_reminder:read'],
    secret
  }));
  assert.deepEqual(payload.scopes, ['trial_reminder:read', 'trial_reminder:write']);
});

test('worker assertion rejects missing identity, empty scopes, and excessive scopes', () => {
  assert.throws(() => signWorkerAssertion({ scopes: ['x'], secret }), /worker name/);
  assert.throws(() => signWorkerAssertion({ workerName: 'review-sync', scopes: [], secret }), /worker name/);
  assert.throws(() => signWorkerAssertion({
    workerName: 'review-sync',
    scopes: Array.from({ length: 17 }, (_, i) => 'scope-' + i),
    secret
  }), /worker name/);
});

test('worker assertion requires a strong secret and a lifetime of at most 60 seconds', () => {
  assert.throws(() => signWorkerAssertion({
    workerName: 'review-sync', scopes: ['review_sync:read'], secret: 'too-short'
  }), /RLS_WORKER_HMAC_KEY/);
  assert.throws(() => signWorkerAssertion({
    workerName: 'review-sync', scopes: ['review_sync:read'], secret, ttlSeconds: 61
  }), /between 1 and 60 seconds/);
  assert.throws(() => signWorkerAssertion({
    workerName: 'review-sync', scopes: ['review_sync:read'], secret, ttlSeconds: 0
  }), /between 1 and 60 seconds/);
});
