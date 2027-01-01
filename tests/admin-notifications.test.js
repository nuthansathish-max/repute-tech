import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import webpush from 'web-push';
import { adminPushConfigured, adminPushPublicKey, normalizeAdminPushPayload, queueAdminPushEvent } from '../admin-push.js';

const read = path => readFileSync(new URL(path, import.meta.url), 'utf8');
const admin = read('../admin-management.js');
const pushWorker = read('../admin-push-sw.js');

test('Admin push configuration requires both VAPID keys and exposes only the public key', () => {
  const previousPublic = process.env.VAPID_PUBLIC_KEY;
  const previousPrivate = process.env.VAPID_PRIVATE_KEY;
  try {
    delete process.env.VAPID_PUBLIC_KEY;
    delete process.env.VAPID_PRIVATE_KEY;
    assert.equal(adminPushConfigured(), false);
    assert.equal(adminPushPublicKey(), null);

    process.env.VAPID_PUBLIC_KEY = 'public-test-key';
    assert.equal(adminPushConfigured(), false);
    assert.equal(adminPushPublicKey(), null);

    process.env.VAPID_PRIVATE_KEY = 'private-test-key';
    assert.equal(adminPushConfigured(), true);
    assert.equal(adminPushPublicKey(), 'public-test-key');
  } finally {
    if (previousPublic === undefined) delete process.env.VAPID_PUBLIC_KEY;
    else process.env.VAPID_PUBLIC_KEY = previousPublic;
    if (previousPrivate === undefined) delete process.env.VAPID_PRIVATE_KEY;
    else process.env.VAPID_PRIVATE_KEY = previousPrivate;
  }
});

test('Admin push enqueue writes the outbox without directly dispatching deliveries', async () => {
  const previousPublic = process.env.VAPID_PUBLIC_KEY;
  const previousPrivate = process.env.VAPID_PRIVATE_KEY;
  process.env.VAPID_PUBLIC_KEY = 'public-test-key';
  process.env.VAPID_PRIVATE_KEY = 'private-test-key';
  const queries = [];
  const executions = [];
  const prisma = {
    $queryRawUnsafe: async (query, ...args) => {
      queries.push({ query, args });
      return [{
        userId: 'admin-user-a',
        endpoint: 'https://push.example.test/subscription',
        p256dh: 'test-p256dh',
        auth: 'test-auth'
      }];
    },
    $executeRawUnsafe: async (query, ...args) => {
      executions.push({ query, args });
      return 1;
    }
  };
  try {
    const result = await queueAdminPushEvent(prisma, {
      eventKey: 'TEST:OUTBOX-ONLY',
      title: 'Outbox test',
      body: 'Queued for the dedicated delivery worker.'
    });
    assert.equal(result.queued, 1);
    assert.equal(queries.length, 1);
    assert.match(queries[0].query, /JOIN "AdminAccess"/);
    assert.equal(executions.length, 1);
    assert.match(executions[0].query, /INSERT INTO "AdminPushDelivery"/);
    assert.equal(queries.some(item => item.query.includes('WITH due AS')), false);
    assert.equal(executions.some(item => item.query.includes('UPDATE "AdminPushDelivery"')), false);
  } finally {
    if (previousPublic === undefined) delete process.env.VAPID_PUBLIC_KEY;
    else process.env.VAPID_PUBLIC_KEY = previousPublic;
    if (previousPrivate === undefined) delete process.env.VAPID_PRIVATE_KEY;
    else process.env.VAPID_PRIVATE_KEY = previousPrivate;
  }
});

test('Admin push enqueue treats concurrent unique-key conflicts as already queued', async () => {
  const previousPublic = process.env.VAPID_PUBLIC_KEY;
  const previousPrivate = process.env.VAPID_PRIVATE_KEY;
  process.env.VAPID_PUBLIC_KEY = 'public-test-key';
  process.env.VAPID_PRIVATE_KEY = 'private-test-key';
  let insertIndex = 0;
  const prisma = {
    $queryRawUnsafe: async () => [
      { userId: 'admin-user-a', endpoint: 'https://push.example.test/a', p256dh: 'p-a', auth: 'a-a' },
      { userId: 'admin-user-b', endpoint: 'https://push.example.test/b', p256dh: 'p-b', auth: 'a-b' }
    ],
    $executeRawUnsafe: async () => {
      insertIndex += 1;
      if (insertIndex === 1) {
        const duplicate = new Error('Raw query failed. Code: 23505. Message: duplicate key value violates unique constraint');
        duplicate.code = 'P2010';
        throw duplicate;
      }
      return 1;
    }
  };
  try {
    const result = await queueAdminPushEvent(prisma, {
      eventKey: 'TEST:CONCURRENT-OUTBOX',
      title: 'Concurrent outbox test'
    });
    assert.equal(insertIndex, 2);
    assert.equal(result.queued, 1);
  } finally {
    if (previousPublic === undefined) delete process.env.VAPID_PUBLIC_KEY;
    else process.env.VAPID_PUBLIC_KEY = previousPublic;
    if (previousPrivate === undefined) delete process.env.VAPID_PRIVATE_KEY;
    else process.env.VAPID_PRIVATE_KEY = previousPrivate;
  }
});

test('push payloads cannot navigate outside the Repute Tech origin', () => {
  const external = normalizeAdminPushPayload({
    title: 'External URL test',
    body: 'Safe fallback',
    url: 'https://attacker.example/phishing'
  });
  assert.equal(external.url, '/admin-panel');

  const internal = normalizeAdminPushPayload({
    title: 'Internal URL test',
    url: '/admin-panel?section=notifications'
  });
  assert.equal(internal.url, '/admin-panel?section=notifications');
});

test('push payload text is bounded before delivery', () => {
  const payload = normalizeAdminPushPayload({
    title: 'T'.repeat(150),
    body: 'B'.repeat(300)
  });
  assert.equal(payload.title.length, 100);
  assert.equal(payload.body.length, 220);
  assert.equal(payload.severity, 'INFO');
  assert.ok(payload.timestamp > 0);
});

test('high-priority push notifications expose useful actions and priority cues', () => {
  const payload = normalizeAdminPushPayload({
    title: 'Business needs attention',
    severity: 'HIGH',
    category: 'BUSINESS',
    eventKey: 'BUSINESS_RISK:123'
  });
  assert.equal(payload.severity, 'HIGH');
  assert.equal(payload.category, 'BUSINESS');
  assert.match(pushWorker, /requireInteraction: severity === 'HIGH'/);
  assert.match(pushWorker, /vibrate: severity === 'HIGH'/);
  assert.match(pushWorker, /title: 'View alert'/);
  assert.match(pushWorker, /title: 'Dismiss'/);
  assert.match(pushWorker, /event.action === 'dismiss'/);
});

test('Web Push dependency accepts a generated VAPID key pair', () => {
  const keys = webpush.generateVAPIDKeys();
  assert.ok(keys.publicKey);
  assert.ok(keys.privateKey);
  assert.doesNotThrow(() => webpush.setVapidDetails(
    'mailto:root@reputetechs.in',
    keys.publicKey,
    keys.privateKey
  ));
});

test('all four alert summary cards remain present and clickable', () => {
  for (const type of ['ALL', 'HIGH', 'MEDIUM', 'SOURCES']) {
    assert.match(admin, new RegExp('data-alert-metric="' + type + '"'));
  }
  assert.match(admin, /closest\?\.\('\[data-alert-metric\]'\)/);
  assert.match(admin, /alertTotal/);
  assert.match(admin, /alertHigh/);
  assert.match(admin, /alertMedium/);
  assert.match(admin, /alertSources/);
});

test('alert status, severity, category, search and saved handling remain wired', () => {
  for (const status of ['OPEN', 'ACKNOWLEDGED', 'RESOLVED', 'ALL']) {
    assert.match(admin, new RegExp('value="' + status + '"'));
  }
  assert.match(admin, /id="alertsSearch"/);
  assert.match(admin, /id="alertsSeverity"/);
  assert.match(admin, /id="alertsCategory"/);
  assert.match(admin, /id="alertsStatus"/);
  assert.match(admin, /data-alert-assignee/);
  assert.match(admin, /data-alert-status/);
  assert.match(admin, /data-alert-notes/);
  assert.match(admin, /data-alert-save/);
  assert.match(admin, /api\('\/admin\/alert-actions'/);
  assert.match(admin, /data-alert-note/);
  assert.match(admin, /alertSourceDetails/);
  assert.match(admin, /Alerts & Delivery Command Center/);
  assert.match(admin, /Internal notes & activity/);
  assert.match(admin, /matching alert/);
});

test('new business alerts read the registration registry directly and track reviewed state', () => {
  assert.match(admin, /\/api\/admin\/new-businesses/);
  assert.match(admin, /where:\{createdAt:\{gte:since\}\}/);
  assert.match(admin, /NEW_BUSINESS:%/);
  assert.match(admin, /pendingCount:mapped\.filter\(b=>b\.reviewStatus!=='RESOLVED'\)\.length/);
  assert.match(admin, /name:'new business registrations',path:'\/admin\/new-businesses'/);
  assert.match(admin, /const newBusinesses=get\('new business registrations'\)/);
  assert.match(admin, /alertKey:'NEW_BUSINESS:'\+b\.id/);
  assert.match(admin, /unreviewed business registration/);
  assert.match(admin, /mark it resolved when checked/);
});

test('device push settings and protected API routes are present', () => {
  for (const id of ['adminPushEnable', 'adminPushTest', 'adminPushDisable']) {
    assert.match(admin, new RegExp('id="' + id + '"'));
  }
  for (const route of [
    '/api/admin/push-config',
    '/api/admin/push-subscriptions',
    '/api/admin/push-unsubscribe',
    '/api/admin/push-test'
  ]) {
    assert.ok(admin.includes(route), 'missing route ' + route);
  }
  assert.match(admin, /serviceWorker\.register\('\/admin-push-sw\.js'/);
});

test('push event hooks cover business, order, subscription, payment, review, webhook and integration alerts', () => {
  const business = read('../business-account-flow.js');
  const orders = read('../customer-order-and-owner-management.js');
  const server = read('../server (1).js');
  const scheduler = read('../scheduler.js');
  const webhookWorker = read('../admin-webhook-worker.js');
  const platformTrialAlerts = read('../platform-trial-alert-scheduler.js');
  for (const [source, marker] of [
    [business, 'NEW_BUSINESS:'],
    [orders, 'NEW_ORDER:'],
    [server, 'PLAN_REQUEST_SUBMITTED:'],
    [server, 'PLAN_REQUEST_APPROVED:'],
    [server, 'PLAN_REQUEST_PUBLISHED:'],
    [server, 'GOOGLE_REVIEWS_SYNCED:'],
    [scheduler, 'NEW_REVIEWS_SYNCED:'],
    [scheduler, 'REVIEW_SYNC_FAILED:'],
    [platformTrialAlerts, 'TRIAL_ENDING_24H:'],
    [webhookWorker, 'WEBHOOK_FAILED:'],
    [admin, 'PLAN_PAYMENT_STATUS:'],
    [admin, 'BUSINESS_CLOSED:'],
    [admin, 'BUSINESS_FEATURE_DISABLED:']
  ]) {
    assert.ok(source.includes(marker), 'missing event hook ' + marker);
  }
});


test('push delivery recipients follow active separate AdminAccess grants', () => {
  const push = read('../admin-push.js');
  assert.match(push, /import \{ ensureAdminAccessTables \} from '\.\/admin-access\.js';/);
  assert.match(push, /await ensureAdminAccessTables\(prisma\);/);
  assert.match(push, /JOIN "AdminAccess" AS access ON access\."userId"=subscription\."userId"/);
  assert.match(push, /access\."isActive"=TRUE/);
  assert.match(push, /access\."role" IN \('ADMIN','SUPER_ADMIN'\)/);
  assert.doesNotMatch(push, /account\."role"::text IN/);
});


test('Admin management module imports with its push and webhook worker dependencies', async () => {
  await assert.doesNotReject(async () => import('../admin-management.js'));
});
