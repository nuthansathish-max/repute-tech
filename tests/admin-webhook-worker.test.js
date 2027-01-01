import test from 'node:test';
import assert from 'node:assert/strict';
import { runAdminWebhookWorker } from '../admin-webhook-worker.js';

function deliveryFixture({ attempts = 0 } = {}) {
  return {
    id: 'delivery-1',
    endpointId: 'endpoint-1',
    eventType: 'BUSINESS_UPDATED',
    payload: { event: 'BUSINESS_UPDATED', id: 'audit-1' },
    attempts,
    url: 'https://hooks.example.test/repute',
    secret: 'test-webhook-secret'
  };
}

function prismaFixture(delivery = deliveryFixture()) {
  const queries = [];
  const executions = [];
  const prisma = {
    $queryRawUnsafe: async (query, ...args) => {
      queries.push({ query, args });
      if (query.includes('SELECT "id","url","secret","enabled","lastEventAt"')) return [];
      if (query.includes('WITH due AS')) return delivery ? [delivery] : [];
      return [];
    },
    $executeRawUnsafe: async (query, ...args) => {
      executions.push({ query, args });
      return 0;
    }
  };
  return { prisma, queries, executions };
}

test('webhook worker atomically claims due deliveries before sending them', async () => {
  const { prisma, queries, executions } = prismaFixture();
  let sends = 0;
  let pushDispatches = 0;
  const result = await runAdminWebhookWorker({
    prisma,
    request: async (url, secret, payload) => {
      sends += 1;
      assert.equal(url, 'https://hooks.example.test/repute');
      assert.equal(secret, 'test-webhook-secret');
      assert.equal(payload.event, 'BUSINESS_UPDATED');
      return { ok: true, status: 200 };
    },
    enqueuePush: async () => ({ queued: 0 }),
    dispatchPush: async () => { pushDispatches += 1; }
  });

  const claim = queries.find(item => item.query.includes('WITH due AS'));
  assert.match(claim.query, /FOR UPDATE OF d SKIP LOCKED/);
  assert.match(claim.query, /SET "status"='SENDING'/);
  assert.equal(sends, 1);
  assert.equal(pushDispatches, 1);
  assert.deepEqual(result, {
    skipped: false,
    eventsQueued: 0,
    claimed: 1,
    delivered: 1,
    failed: 0,
    recovered: 0
  });
  assert.ok(executions.some(item => item.query.includes("SET \"status\"='DELIVERED'")));
  assert.ok(executions.some(item =>
    item.query.includes("WHERE \"status\"='SENDING'") &&
    item.query.includes("INTERVAL '5 minutes'")
  ), 'stale SENDING rows are recovered before new claims');
});

test('webhook worker records retry state and emits one first-failure push event', async () => {
  const { prisma, executions } = prismaFixture(deliveryFixture({ attempts: 0 }));
  const pushEvents = [];
  const result = await runAdminWebhookWorker({
    prisma,
    request: async () => ({ ok: false, status: 503, error: 'upstream unavailable' }),
    enqueuePush: async (_client, event) => { pushEvents.push(event); return { queued: 1 }; },
    dispatchPush: async () => ({ processed: 0 })
  });

  assert.equal(result.failed, 1);
  assert.equal(result.delivered, 0);
  assert.equal(pushEvents.length, 1);
  assert.equal(pushEvents[0].eventKey, 'WEBHOOK_FAILED:delivery-1');
  const failureUpdate = executions.find(item => item.query.includes('nextAttemptAt') && item.query.includes('WHERE "id"=$6'));
  assert.ok(failureUpdate);
  assert.equal(failureUpdate.args[0], 'FAILED');
  assert.equal(failureUpdate.args[1], 1);
  assert.equal(failureUpdate.args[2], 503);
  assert.equal(failureUpdate.args[4], 20);
});

test('webhook worker skips overlapping runs for the same Prisma client', async () => {
  const { prisma } = prismaFixture();
  let startRequest;
  let finishRequest;
  const started = new Promise(resolve => { startRequest = resolve; });
  const gate = new Promise(resolve => { finishRequest = resolve; });

  const first = runAdminWebhookWorker({
    prisma,
    request: async () => {
      startRequest();
      await gate;
      return { ok: true, status: 200 };
    },
    enqueuePush: async () => ({ queued: 0 }),
    dispatchPush: async () => ({ processed: 0 })
  });

  await started;
  const second = await runAdminWebhookWorker({ prisma });
  assert.deepEqual(second, { skipped: true, reason: 'webhook-worker-already-running' });

  finishRequest();
  const firstResult = await first;
  assert.equal(firstResult.delivered, 1);
});


test('webhook worker stops retrying after the configured attempt ceiling', async () => {
  const { prisma, executions } = prismaFixture(deliveryFixture({ attempts: 7 }));
  const result = await runAdminWebhookWorker({
    prisma,
    request: async () => ({ ok: false, status: 500, error: 'permanent failure' }),
    enqueuePush: async () => ({ queued: 0 }),
    dispatchPush: async () => ({ processed: 0 })
  });

  assert.equal(result.failed, 1);
  const terminalUpdate = executions.find(item =>
    item.query.includes('nextAttemptAt') && item.query.includes('WHERE "id"=$6')
  );
  assert.ok(terminalUpdate);
  assert.equal(terminalUpdate.args[0], 'GAVE_UP');
  assert.equal(terminalUpdate.args[1], 8);
});

test('webhook worker converts a thrown delivery callback into a retryable failure', async () => {
  const { prisma, executions } = prismaFixture(deliveryFixture());
  const result = await runAdminWebhookWorker({
    prisma,
    request: async () => { throw new Error('network adapter failed'); },
    enqueuePush: async () => ({ queued: 0 }),
    dispatchPush: async () => ({ processed: 0 })
  });

  assert.equal(result.failed, 1);
  const failureUpdate = executions.find(item =>
    item.query.includes('nextAttemptAt') && item.query.includes('WHERE "id"=$6')
  );
  assert.ok(failureUpdate);
  assert.equal(failureUpdate.args[0], 'FAILED');
  assert.equal(failureUpdate.args[3], 'network adapter failed');
});


test('webhook event collection deduplicates endpoint/audit pairs and advances the cursor after queueing', async () => {
  const calls = [];
  const occurredAt = new Date('2027-01-01T04:00:00.000Z');
  const prisma = {
    $queryRawUnsafe: async (query, ...args) => {
      calls.push({ kind: 'query', query, args });
      if (query.includes('SELECT "id","url","secret","enabled","lastEventAt"')) {
        return [{
          id: 'endpoint-1',
          url: 'https://hooks.example.test/repute',
          secret: 'test-secret',
          enabled: true,
          lastEventAt: new Date('2027-01-01T03:00:00.000Z')
        }];
      }
      if (query.includes('WITH due AS')) return [];
      return [];
    },
    $executeRawUnsafe: async (query, ...args) => {
      calls.push({ kind: 'execute', query, args });
      return 1;
    },
    auditLog: {
      findMany: async query => {
        calls.push({ kind: 'audit.findMany', query });
        return [{
          id: 'audit-1',
          action: 'ADMIN_CHANGED',
          createdAt: occurredAt,
          entity: 'AdminAccess',
          entityId: 'admin-a',
          actorUserId: 'owner-a',
          metadata: { changed: 'role' }
        }];
      }
    }
  };

  const result = await runAdminWebhookWorker({
    prisma,
    request: async () => ({ ok: true, status: 200 }),
    enqueuePush: async () => ({ queued: 0 }),
    dispatchPush: async () => ({ processed: 0 })
  });

  assert.equal(result.eventsQueued, 1);
  const insert = calls.find(call =>
    call.kind === 'execute' &&
    call.query.includes('INSERT INTO "AdminWebhookDelivery"')
  );
  assert.ok(insert);
  assert.match(insert.query, /ON CONFLICT \("endpointId","auditId"\) DO NOTHING/);
  assert.equal(insert.args[1], 'endpoint-1');
  assert.equal(insert.args[2], 'audit-1');
  const cursor = calls.find(call =>
    call.kind === 'execute' &&
    call.query.includes('UPDATE "AdminWebhookEndpoint" SET "lastEventAt"')
  );
  assert.ok(cursor);
  assert.equal(cursor.args[0], occurredAt);
  assert.equal(cursor.args[1], 'endpoint-1');
  assert.ok(calls.findIndex(call => call === insert) < calls.findIndex(call => call === cursor));
});
