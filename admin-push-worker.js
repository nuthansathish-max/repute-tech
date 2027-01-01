import { runWithWorkerDbContext } from './worker-db-context.js';
import { dispatchAdminPushQueue } from './admin-push.js';

const activeWorkers = new WeakSet();

async function runAdminPushDeliveryPassInternal({
  prisma,
  dispatch = dispatchAdminPushQueue,
  limit = 12
} = {}) {
  if (!prisma || (typeof prisma !== 'object' && typeof prisma !== 'function')) {
    throw new Error('Admin push delivery worker requires a Prisma client.');
  }
  if (activeWorkers.has(prisma)) {
    return { processed: 0, busy: true };
  }

  activeWorkers.add(prisma);
  try {
    return await dispatch(prisma, limit);
  } finally {
    activeWorkers.delete(prisma);
  }
}

export function startAdminPushDeliveryWorker({
  prisma,
  intervalMs = 5000,
  limit = 12,
  dispatch = dispatchAdminPushQueue
} = {}) {
  const interval = Number.isFinite(Number(intervalMs)) && Number(intervalMs) > 0
    ? Math.max(1000, Number(intervalMs)) : 5000;
  let stopped = false;

  const run = async () => {
    if (stopped) return { processed: 0, stopped: true };
    try {
      return await runAdminPushDeliveryPass({ prisma, dispatch, limit });
    } catch (error) {
      console.error('Admin push delivery worker failed:', error?.message || error);
      return { processed: 0, error: String(error?.message || error) };
    }
  };

  run().catch(() => {});
  const timer = setInterval(() => run().catch(() => {}), interval);
  timer.unref?.();

  return {
    runNow: run,
    stop: () => {
      stopped = true;
      clearInterval(timer);
    }
  };
}

export function runAdminPushDeliveryPass(options = {}) {
  return runWithWorkerDbContext({
    workerName: 'admin_push_delivery',
    callback: () => runAdminPushDeliveryPassInternal(options)
  });
}
