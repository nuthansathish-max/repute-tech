import webpush from 'web-push';
import crypto from 'node:crypto';
import { ensureAdminAccessTables } from './admin-access.js';
import { runWithWorkerDbContext } from './worker-db-context.js';

const activeDispatchers = new WeakSet();

export function adminPushConfigured() {
  return Boolean(
    String(process.env.VAPID_PUBLIC_KEY || '').trim() &&
    String(process.env.VAPID_PRIVATE_KEY || '').trim()
  );
}

export function adminPushPublicKey() {
  return adminPushConfigured() ? String(process.env.VAPID_PUBLIC_KEY).trim() : null;
}

/** Schema is provisioned only by versioned migrations. */
export async function ensureAdminPushTables(_prisma) {
  return true;
}

export function normalizeAdminPushPayload(event) {
  const rawUrl = String(event.url || '/admin-panel');
  let url = '/admin-panel';
  try {
    const parsed = new URL(rawUrl, 'https://reputetechs.in');
    if (parsed.origin === 'https://reputetechs.in') url = parsed.pathname + parsed.search;
  } catch {}
  const severity = ['HIGH', 'MEDIUM', 'INFO'].includes(String(event.severity || '').toUpperCase())
    ? String(event.severity).toUpperCase() : 'INFO';
  return {
    title: String(event.title || 'Repute Tech alert').slice(0, 100),
    body: String(event.body || 'An important platform update needs your attention.').slice(0, 220),
    category: String(event.category || 'PLATFORM').slice(0, 40),
    severity,
    tag: String(event.eventKey || 'repute-tech-alert').slice(0, 180),
    timestamp: Number.isFinite(Number(event.timestamp)) ? Number(event.timestamp) : Date.now(),
    url
  };
}

export async function dispatchAdminPushQueue(prisma, limit = 12) {
  if (!adminPushConfigured()) return { processed: 0, configured: false };
  if (activeDispatchers.has(prisma)) return { processed: 0, busy: true, configured: true };
  activeDispatchers.add(prisma);
  try {
  await ensureAdminPushTables(prisma);
  await prisma.$executeRawUnsafe(
    `UPDATE "AdminPushDelivery" SET "status"='PENDING',"updatedAt"=CURRENT_TIMESTAMP
      WHERE "status"='SENDING' AND "updatedAt" < CURRENT_TIMESTAMP - INTERVAL '5 minutes'`
  );
  webpush.setVapidDetails(
    process.env.VAPID_SUBJECT || 'mailto:root@reputetechs.in',
    process.env.VAPID_PUBLIC_KEY,
    process.env.VAPID_PRIVATE_KEY
  );
  const rows = await prisma.$queryRawUnsafe(
    `WITH due AS (
       SELECT "id" FROM "AdminPushDelivery"
        WHERE "status" IN ('PENDING','FAILED') AND "nextAttemptAt" <= CURRENT_TIMESTAMP
        ORDER BY "createdAt" ASC
        LIMIT $1
        FOR UPDATE SKIP LOCKED
     )
     UPDATE "AdminPushDelivery" AS delivery
        SET "status"='SENDING',"updatedAt"=CURRENT_TIMESTAMP
       FROM due
      WHERE delivery."id"=due."id"
      RETURNING delivery."id",delivery."userId",delivery."endpoint",delivery."p256dh",delivery."auth",delivery."payload",delivery."attempts"`,
    Math.max(1, Math.min(30, Number(limit) || 12))
  );
  let processed = 0;
  for (const row of rows) {
    const attempts = Number(row.attempts || 0) + 1;
    try {
      await webpush.sendNotification(
        { endpoint: row.endpoint, keys: { p256dh: row.p256dh, auth: row.auth } },
        JSON.stringify(row.payload),
        { TTL: 120, urgency: 'high' }
      );
      await prisma.$executeRawUnsafe(
        `UPDATE "AdminPushDelivery"
            SET "status"='ACCEPTED',"attempts"=$1,"lastError"=NULL,
                "acceptedAt"=CURRENT_TIMESTAMP,"updatedAt"=CURRENT_TIMESTAMP
          WHERE "id"=$2`,
        attempts, row.id
      );
    } catch (error) {
      const statusCode = Number(error?.statusCode || 0);
      const expired = statusCode === 404 || statusCode === 410;
      const terminal = expired || attempts >= 8;
      const delaySeconds = Math.min(3600, 15 * (2 ** Math.min(attempts - 1, 8)));
      await prisma.$executeRawUnsafe(
        `UPDATE "AdminPushDelivery"
            SET "status"=$1,"attempts"=$2,"lastError"=$3,
                "nextAttemptAt"=CURRENT_TIMESTAMP + ($4 * INTERVAL '1 second'),
                "updatedAt"=CURRENT_TIMESTAMP
          WHERE "id"=$5`,
        expired ? 'EXPIRED' : (terminal ? 'GAVE_UP' : 'FAILED'),
        attempts,
        String(error?.message || error).slice(0, 500),
        delaySeconds,
        row.id
      );
      if (expired) {
        await prisma.$executeRawUnsafe('DELETE FROM "AdminPushSubscription" WHERE "endpoint"=$1', row.endpoint);
      }
    }
    processed += 1;
  }
  return { processed, configured: true };
  } finally {
    activeDispatchers.delete(prisma);
  }
}

async function queueAdminPushEventScoped(prisma, event, options = {}) {
  if (!adminPushConfigured()) return { queued: 0, skipped: 'Push server keys are not configured.' };
  await ensureAdminPushTables(prisma);
  await ensureAdminAccessTables(prisma);
  const eventKey = String(event.eventKey || crypto.randomUUID()).slice(0, 240);
  const payload = normalizeAdminPushPayload({ ...event, eventKey });
  const userId = options.userId ? String(options.userId) : null;
  const subscriptions = await prisma.$queryRawUnsafe(
    `SELECT subscription."userId",subscription."endpoint",subscription."p256dh",subscription."auth"
       FROM "AdminPushSubscription" AS subscription
       JOIN "AdminAccess" AS access ON access."userId"=subscription."userId"
      WHERE subscription."enabled"=TRUE
        AND access."isActive"=TRUE
        AND access."role" IN ('ADMIN','SUPER_ADMIN')
        AND ($1::text IS NULL OR subscription."userId"=$1)`,
    userId
  );
  let queued = 0;
  for (const sub of subscriptions) {
    try {
      const inserted = await prisma.$executeRawUnsafe(
        `INSERT INTO "AdminPushDelivery"
          ("id","eventKey","userId","endpoint","p256dh","auth","payload")
         VALUES ($1,$2,$3,$4,$5,$6,$7::jsonb)`,
        crypto.randomUUID(), eventKey, sub.userId, sub.endpoint, sub.p256dh, sub.auth, JSON.stringify(payload)
      );
      queued += Number(inserted || 0);
    } catch (error) {
      const message = String(error?.message || '');
      const isUniqueConflict = error?.code === 'P2002' ||
        (error?.code === 'P2010' && /23505|duplicate key value/i.test(message));
      if (!isUniqueConflict) throw error;
    }
  }
  // The unique (eventKey, endpoint) constraint keeps concurrent enqueue attempts idempotent.
  // A separately started delivery worker claims and sends the outbox.
  return { queued, eventKey };
}


/**
 * Cross-worker handoff for background jobs that need to enqueue Admin push
 * events. When worker RLS is enabled this runs under AdminPushEnqueue rather
 * than inheriting the caller's webhook/review/trial worker identity.
 */
/**
 * All Admin push outbox writes use the dedicated enqueue identity. This keeps
 * request-originated events from inheriting a user's request scope, while the
 * feature flag preserves existing behavior until the RLS rollout is enabled.
 */
export function queueAdminPushEvent(prisma, event, options = {}) {
  return runWithWorkerDbContext({
    workerName: 'admin_push_enqueue',
    callback: () => queueAdminPushEventScoped(prisma, event, options)
  });
}

/** Explicit alias for background worker call sites. */
export function queueAdminPushEventFromWorker(prisma, event, options = {}) {
  return queueAdminPushEvent(prisma, event, options);
}
