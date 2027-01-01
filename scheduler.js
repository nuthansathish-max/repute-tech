import { runWithWorkerDbContext } from './worker-db-context.js';
import { syncLocationReviews, mockSyncLocationReviews } from './reviewPipeline.js';
import { queueAdminPushEventFromWorker } from './admin-push.js';

const LOCATION_SYNC_SELECT = Object.freeze({
  id: true,
  businessId: true,
  name: true,
  googleLocationId: true,
  googleAccountId: true
});

const GOOGLE_CONNECTION_SYNC_SELECT = Object.freeze({
  id: true,
  accessTokenEnc: true,
  refreshTokenEnc: true,
  expiresAt: true
});

async function runReviewSyncPassInternal({
  prisma,
  syncReviews = syncLocationReviews,
  mockSyncReviews = mockSyncLocationReviews,
  enqueuePush = queueAdminPushEventFromWorker,
  mockGoogleReviews = process.env.MOCK_GOOGLE_REVIEWS === 'true',
  now = () => new Date(),
  logger = console
} = {}) {
  if (!prisma) throw new Error('Review sync requires a Prisma client');

  const locations = await prisma.location.findMany({
    where: { googleLocationId: { not: null }, googleAccountId: { not: null } },
    select: LOCATION_SYNC_SELECT
  });

  let imported = 0;
  let failed = 0;

  for (const location of locations) {
    try {
      let membersForLocation = null;
      let connection = await prisma.googleConnection.findFirst({
        where: { businessId: location.businessId },
        orderBy: { createdAt: 'desc' },
        select: GOOGLE_CONNECTION_SYNC_SELECT
      });

      if (!connection) {
        membersForLocation = await prisma.businessMember.findMany({
          where: { businessId: location.businessId },
          select: { userId: true }
        });
        const memberUserIds = membersForLocation.map(member => member.userId).filter(Boolean);
        if (memberUserIds.length) {
          connection = await prisma.googleConnection.findFirst({
            where: { businessId: null, userId: { in: memberUserIds } },
            orderBy: { createdAt: 'desc' },
            select: GOOGLE_CONNECTION_SYNC_SELECT
          });
        }
      }

      if (!connection && !mockGoogleReviews) continue;

      const result = mockGoogleReviews
        ? await mockSyncReviews({ prisma, businessId: location.businessId, location })
        : await syncReviews({ prisma, businessId: location.businessId, location, connection });

      const count = Number(result?.imported || 0);
      imported += count;

      if (count > 0) {
        const members = membersForLocation || await prisma.businessMember.findMany({
          where: { businessId: location.businessId },
          select: { userId: true }
        });

        for (const member of members) {
          await prisma.notification.create({
            data: {
              userId: member.userId,
              businessId: location.businessId,
              type: 'NEW_REVIEWS',
              title: `${count} new review${count === 1 ? '' : 's'}`,
              message: `${location.name} was synced successfully.`
            }
          });
        }

        const timestamp = now().toISOString().slice(0, 16);
        await enqueuePush(prisma, {
          eventKey: 'NEW_REVIEWS_SYNCED:' + location.id + ':' + timestamp,
          title: 'New reviews synced',
          body: `${count} new review${count === 1 ? '' : 's'} were synced for ${location.name}.`,
          category: 'REVIEWS',
          url: '/admin-panel'
        }).catch(error => logger.error('New reviews push queue failed:', error?.message || error));
      }
    } catch (error) {
      failed += 1;
      await prisma.reviewSyncLog.create({
        data: {
          businessId: location.businessId,
          locationId: location.id,
          status: 'FAILED',
          error: String(error?.message || error)
        }
      }).catch(() => {});

      const date = now().toISOString().slice(0, 10);
      await enqueuePush(prisma, {
        eventKey: 'REVIEW_SYNC_FAILED:' + location.id + ':' + date,
        title: 'Google review sync failed',
        body: `Review sync failed for ${location.name}. Open the admin alerts to investigate.`,
        category: 'REVIEWS',
        url: '/admin-panel'
      }).catch(pushError => logger.error('Review sync failure push queue failed:', pushError?.message || pushError));
    }
  }

  return { skipped: false, locations: locations.length, imported, failed };
}

export function startReviewSyncScheduler({ prisma, ...options }) {
  const parsedMinutes = Number(process.env.REVIEW_SYNC_INTERVAL_MINUTES || 30);
  const minutes = Number.isFinite(parsedMinutes) && parsedMinutes > 0 ? Math.max(5, parsedMinutes) : 30;
  const intervalMs = minutes * 60 * 1000;
  let running = false;

  const run = async () => {
    if (running) return { skipped: true, reason: 'sync-already-running' };
    running = true;
    try {
      return await runReviewSyncPass({ prisma, ...options });
    } finally {
      running = false;
    }
  };

  run().catch(() => {});
  const timer = setInterval(() => {
    run().catch(() => {});
  }, intervalMs);
  timer.unref?.();

  return { runNow: run, intervalMinutes: minutes };
}

export function runReviewSyncPass(options = {}) {
  return runWithWorkerDbContext({
    workerName: 'review_sync',
    callback: () => runReviewSyncPassInternal(options)
  });
}
