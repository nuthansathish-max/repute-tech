import { runWithWorkerDbContext } from './worker-db-context.js';
import { queueAdminPushEventFromWorker } from './admin-push.js';

async function scanPlatformTrialEndingAlertsInternal({
  prisma,
  enqueuePush = queueAdminPushEventFromWorker,
  now = new Date()
} = {}) {
  if (!prisma) throw new Error('Platform trial alert scan requires a Prisma client.');
  const soon = new Date(now.getTime() + 24 * 60 * 60 * 1000);
  const trials = await prisma.subscription.findMany({
    where: { status: 'TRIAL', trialEndsAt: { gt: now, lte: soon } },
    select: {
      businessId: true,
      trialEndsAt: true,
      business: { select: { name: true } }
    }
  });

  let queued = 0;
  let failed = 0;
  for (const trial of trials) {
    if (!trial.trialEndsAt) continue;
    const day = new Date(trial.trialEndsAt).toISOString().slice(0, 10);
    try {
      const result = await enqueuePush(prisma, {
        eventKey: 'TRIAL_ENDING_24H:' + trial.businessId + ':' + day,
        title: 'Business trial ends within 24 hours',
        body: (trial.business?.name || 'A business') + ' has a free trial ending within the next 24 hours.',
        category: 'BUSINESS',
        url: '/admin-panel'
      });
      queued += Number(result?.queued || 0);
    } catch (error) {
      failed += 1;
      console.error('Platform trial alert push queue failed:', error?.message || error);
    }
  }

  return { businessesScanned: trials.length, notificationsQueued: queued, failed };
}

export function startPlatformTrialAlertScheduler({
  prisma,
  intervalMinutes,
  enqueuePush = queueAdminPushEventFromWorker
} = {}) {
  const parsedMinutes = Number(intervalMinutes ?? process.env.REVIEW_SYNC_INTERVAL_MINUTES ?? 30);
  const minutes = Number.isFinite(parsedMinutes) && parsedMinutes > 0 ? Math.max(5, parsedMinutes) : 30;
  let running = false;

  const run = async () => {
    if (running) return { skipped: true, reason: 'platform-trial-alert-scan-already-running' };
    running = true;
    try {
      return await scanPlatformTrialEndingAlerts({ prisma, enqueuePush });
    } catch (error) {
      console.error('Platform trial alert scan failed:', error?.message || error);
      return { error: String(error?.message || error) };
    } finally {
      running = false;
    }
  };

  run().catch(() => {});
  const timer = setInterval(() => run().catch(() => {}), minutes * 60 * 1000);
  timer.unref?.();
  return { runNow: run, intervalMinutes: minutes, stop: () => clearInterval(timer) };
}

export function scanPlatformTrialEndingAlerts(options = {}) {
  return runWithWorkerDbContext({
    workerName: 'platform_trial_alert',
    callback: () => scanPlatformTrialEndingAlertsInternal(options)
  });
}
