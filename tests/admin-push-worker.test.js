import test from 'node:test';
import assert from 'node:assert/strict';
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
