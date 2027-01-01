import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { runWithWorkerDbContext, getWorkerDbContextConfig, assertWorkerDbContextConfiguration, assertRestrictedRlsRuntimeRole } from '../worker-db-context.js';
import { requestDbContext } from '../db-request-context.js';

function decodeAssertion(assertion) {
  const [payload] = assertion.split('.');
  return JSON.parse(Buffer.from(payload, 'base64url').toString('utf8'));
}

test('worker database context is a no-op while the opt-in flag is disabled', async () => {
  let called = false;
  const result = await runWithWorkerDbContext({
    workerName: 'trial_reminder',
    enabled: false,
    callback: () => {
      called = true;
      return 'ran-without-context';
    }
  });

  assert.equal(called, true);
  assert.equal(result, 'ran-without-context');
});

test('worker database context installs a short-lived assertion for only the configured worker scope', async () => {
  const result = await runWithWorkerDbContext({
    workerName: 'review_sync',
    enabled: true,
    env: {
      RLS_WORKER_REVIEW_SYNC_HMAC_KEY: 'review-worker-test-secret-32-bytes-minimum',
      RLS_WORKER_REVIEW_SYNC_KEY_ID: 'review-worker-test-key'
    },
    callback: () => {
      const context = requestDbContext.getStore();
      assert.equal(context.workerName, 'review_sync');
      const claims = decodeAssertion(context.assertion);
      assert.equal(claims.actor_type, 'worker');
      assert.equal(claims.worker, 'review_sync');
      assert.deepEqual(claims.scopes, ['ReviewSync']);
      assert.equal(claims.kid, 'review-worker-test-key');
      assert.ok(claims.exp - claims.iat <= 45);
      return 'scoped-result';
    }
  });

  assert.equal(result, 'scoped-result');
});

test('worker context assertion contains the pinned worker name, scope, key ID and short expiry', async () => {
  let context;
  const result = await runWithWorkerDbContext({
    workerName: 'admin_webhook',
    enabled: true,
    env: {
      RLS_WORKER_ADMIN_WEBHOOK_HMAC_KEY: 'admin-webhook-test-secret-32-bytes-minimum',
      RLS_WORKER_ADMIN_WEBHOOK_KEY_ID: 'admin-webhook-test-key'
    },
    signAssertion: args => {
      assert.equal(args.workerName, 'admin_webhook');
      assert.deepEqual(args.scopes, ['AdminWebhookDelivery']);
      assert.equal(args.keyId, 'admin-webhook-test-key');
      assert.equal(args.ttlSeconds, 45);
      return 'signed-test-assertion';
    },
    storage: {
      run: (store, callback) => {
        context = store;
        return callback();
      }
    },
    callback: () => 'ok'
  });

  assert.equal(result, 'ok');
  assert.deepEqual(context, {
    assertion: 'signed-test-assertion',
    workerName: 'admin_webhook',
    scopes: ['AdminWebhookDelivery']
  });
});

test('worker context fails closed when its per-worker secret or key ID is missing', () => {
  assert.throws(
    () => runWithWorkerDbContext({
      workerName: 'admin_push_delivery',
      enabled: true,
      env: {},
      callback: () => assert.fail('callback must not run without a worker key')
    }),
    /worker key is not configured/
  );
});

test('worker context rejects unknown worker identities and missing callbacks', () => {
  assert.throws(
    () => runWithWorkerDbContext({
      workerName: 'unknown_worker',
      enabled: true,
      env: {},
      callback: () => {}
    }),
    /No database identity configuration/
  );
  assert.throws(() => runWithWorkerDbContext({ workerName: 'trial_reminder' }), /requires a callback/);
});

test('worker registry maps every background worker to a distinct least-privilege scope', () => {
  assert.deepEqual(getWorkerDbContextConfig('trial_reminder').scopes, ['TrialReminderDelivery']);
  assert.deepEqual(getWorkerDbContextConfig('review_sync').scopes, ['ReviewSync']);
  assert.deepEqual(getWorkerDbContextConfig('announcement_publisher').scopes, ['AdminAnnouncement']);
  assert.deepEqual(getWorkerDbContextConfig('admin_webhook').scopes, ['AdminWebhookDelivery']);
  assert.deepEqual(getWorkerDbContextConfig('admin_push_delivery').scopes, [
    'AdminPushDelivery',
    'AdminPushSubscriptionCleanup'
  ]);
  assert.deepEqual(getWorkerDbContextConfig('admin_push_enqueue').scopes, ['AdminPushEnqueue']);
  assert.deepEqual(getWorkerDbContextConfig('platform_trial_alert').scopes, ['PlatformTrialAlertScan']);
  assert.equal(getWorkerDbContextConfig('unknown_worker'), null);
});


test('worker context startup validation requires strong credentials for every registered worker', () => {
  assert.deepEqual(assertWorkerDbContextConfiguration({ enabled: false, env: {} }), {
    enabled: false,
    workerCount: 0
  });
  const env = {};
  for (const workerName of [
    'TRIAL_REMINDER',
    'REVIEW_SYNC',
    'ANNOUNCEMENT_PUBLISHER',
    'ADMIN_WEBHOOK',
    'ADMIN_PUSH_DELIVERY',
    'ADMIN_PUSH_ENQUEUE',
    'PLATFORM_TRIAL_ALERT'
  ]) {
    env['RLS_WORKER_' + workerName + '_HMAC_KEY'] = workerName.toLowerCase() + '-secret-with-at-least-32-bytes';
    env['RLS_WORKER_' + workerName + '_KEY_ID'] = workerName.toLowerCase() + '-key';
  }
  assert.deepEqual(assertWorkerDbContextConfiguration({ enabled: true, env }), {
    enabled: true,
    workerCount: 7
  });
  assert.throws(
    () => assertWorkerDbContextConfiguration({ enabled: true, env: {} }),
    /credentials are missing or weak/
  );
});

test('restricted runtime role check rejects superuser, BYPASSRLS, and public table owner roles', async () => {
  const good = await assertRestrictedRlsRuntimeRole({
    $queryRawUnsafe: async () => [{
      role_name: 'repute_app_runtime',
      is_superuser: false,
      bypasses_rls: false,
      owns_public_tables: false,
      has_assertion_claims: true,
      has_session_lookup: true,
      has_request_user_identity: true,
      has_admin_role: true,
      has_admin_permission_check: true,
      has_invitation_lookup: true,
      has_invitation_acceptance: true,
      has_invitation_session: true,
      has_admin_push_status: true,
      has_platform_setting_writer: true,
      has_admin_alert_roster: true,
      has_admin_alert_writer: true,
      has_worker_identity: true,
      has_worker_scope: true
    }]
  });
  assert.deepEqual(good, { roleName: 'repute_app_runtime' });

  for (const flags of [
    { is_superuser: true, bypasses_rls: false, owns_public_tables: false },
    { is_superuser: false, bypasses_rls: true, owns_public_tables: false },
    { is_superuser: false, bypasses_rls: false, owns_public_tables: true }
  ]) {
    await assert.rejects(
      assertRestrictedRlsRuntimeRole({
        $queryRawUnsafe: async () => [{ role_name: 'unsafe_role', ...flags }]
      }),
      /require a non-superuser runtime role/
    );
  }
  await assert.rejects(
    assertRestrictedRlsRuntimeRole({ $queryRawUnsafe: async () => [] }),
    /require a non-superuser runtime role/
  );
});

test('restricted runtime role check fails closed when request or worker RLS helpers are missing', async () => {
  const base = {
    role_name: 'repute_app_runtime',
    is_superuser: false,
    bypasses_rls: false,
    owns_public_tables: false,
    has_assertion_claims: true,
    has_session_lookup: true,
    has_request_user_identity: true,
    has_admin_role: true,
    has_admin_permission_check: true,
    has_invitation_lookup: true,
    has_invitation_acceptance: true,
    has_invitation_session: true,
    has_admin_push_status: true,
    has_platform_setting_writer: true,
    has_admin_alert_roster: true,
    has_admin_alert_writer: true,
    has_worker_identity: false,
    has_worker_scope: false
  };
  await assertRestrictedRlsRuntimeRole({
    $queryRawUnsafe: async () => [base]
  });
  await assert.rejects(
    assertRestrictedRlsRuntimeRole({
      $queryRawUnsafe: async () => [{ ...base, has_session_lookup: false }]
    }),
    /private\.lookup_session_identity\(text\)/
  );
  await assert.rejects(
    assertRestrictedRlsRuntimeRole({
      $queryRawUnsafe: async () => [base]
    }, { workerEnabled: true }),
    /private\.current_worker_name\(\).*private\.worker_has_scope\(text\)/
  );
});


test('application startup requires request and worker RLS identities to activate together', async () => {
  const source = await readFile(new URL('../server.js', import.meta.url), 'utf8');
  assert.match(source, /if \(workerRlsEnabled !== requestRlsEnabled\)/);
  assert.match(source, /assertRestrictedRlsRuntimeRole\(prisma, \{ workerEnabled: workerRlsEnabled \}\)/);
  assert.match(source, /if \(workerRlsEnabled\) assertWorkerDbContextConfiguration\(\)/);
});
