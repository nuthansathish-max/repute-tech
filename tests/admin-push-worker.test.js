import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { runAdminPushDeliveryPass } from '../admin-push-worker.js';

test('Admin push delivery pass delegates only the outbox delivery operation', async () => {
  const prisma = {};
  const calls = [];
  const result = await runAdminPushDeliveryPass({
    prisma,
    limit: 7,
    dispatch: async (client, limit) => {
      calls.push({ client, limit });
      return { processed: 3, configured: true };
    }
  });

  assert.deepEqual(calls, [{ client: prisma, limit: 7 }]);
  assert.deepEqual(result, { processed: 3, configured: true });
});

test('Admin push delivery worker prevents overlapping passes for the same Prisma client', async () => {
  const prisma = {};
  let startDispatch;
  let finishDispatch;
  const started = new Promise(resolve => { startDispatch = resolve; });
  const gate = new Promise(resolve => { finishDispatch = resolve; });

  const first = runAdminPushDeliveryPass({
    prisma,
    dispatch: async () => {
      startDispatch();
      await gate;
      return { processed: 1 };
    }
  });

  await started;
  const second = await runAdminPushDeliveryPass({
    prisma,
    dispatch: async () => ({ processed: 99 })
  });
  assert.deepEqual(second, { processed: 0, busy: true });

  finishDispatch();
  assert.deepEqual(await first, { processed: 1 });
});


test('Admin push enqueue uses its dedicated worker identity and request status uses a narrow helper', async () => {
  const push = await readFile(new URL('../admin-push.js', import.meta.url), 'utf8');
  const management = await readFile(new URL('../admin-management.js', import.meta.url), 'utf8');
  assert.match(push, /export function queueAdminPushEvent\(prisma, event, options = \{\}\)\s*\{\s*return runWithWorkerDbContext\(\{\s*workerName: 'admin_push_enqueue'/s);
  assert.match(push, /export function queueAdminPushEventFromWorker\(prisma, event, options = \{\}\)\s*\{\s*return queueAdminPushEvent\(prisma, event, options\);/s);
  assert.match(
    management,
    /const lastDeliveryQuery=process\.env\.RLS_REQUEST_CONTEXT_ENABLED==='true'[\s\S]*?private\.get_own_admin_push_delivery_status\(\)[\s\S]*?: prisma\.\$queryRawUnsafe\('SELECT "status","createdAt","lastError" FROM "AdminPushDelivery"/
  );
});
