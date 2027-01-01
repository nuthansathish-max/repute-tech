import { runWithWorkerDbContext } from './worker-db-context.js';
import crypto from 'node:crypto';

const activeWorkers = new WeakSet();

export async function webhookRequest(url, secret, payload) {
  const body = JSON.stringify(payload);
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 10000);
  try {
    const response = await fetch(url, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-repute-webhook-signature': 'sha256=' + crypto.createHmac('sha256', secret).update(body).digest('hex'),
        'x-repute-webhook-event': String(payload.event || 'EVENT')
      },
      body,
      signal: controller.signal
    });
    const responseText = await response.text().catch(() => '');
    return {
      ok: response.ok,
      status: response.status,
      error: response.ok ? null : (responseText || ('HTTP ' + response.status)).slice(0, 500)
    };
  } catch (error) {
    return { ok: false, status: null, error: String(error?.message || error).slice(0, 500) };
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Runs one webhook collection/delivery pass. Delivery rows are claimed in a
 * short database statement before network I/O, so concurrent processes cannot
 * send the same pending row at the same time.
 *
 * Push enqueue is an injected boundary: when worker identities are enabled,
 * callers must provide a separately authorized context for this handoff. Delivery
 * is handled by the dedicated Admin push delivery worker.
 */
async function runAdminWebhookWorkerPass({
  prisma,
  request = webhookRequest,
  enqueuePush = null
} = {}) {
  if (!prisma || (typeof prisma !== 'object' && typeof prisma !== 'function')) {
    throw new Error('Admin webhook worker requires a Prisma client.');
  }
  if (activeWorkers.has(prisma)) {
    return { skipped: true, reason: 'webhook-worker-already-running' };
  }

  activeWorkers.add(prisma);
  let eventsQueued = 0;
  let claimed = 0;
  let delivered = 0;
  let failed = 0;
  let recovered = 0;

  try {
    const endpoints = await prisma.$queryRawUnsafe(
      'SELECT "id","url","secret","enabled","lastEventAt" FROM "AdminWebhookEndpoint" WHERE "enabled"=true'
    );

    for (const endpoint of endpoints) {
      const since = endpoint.lastEventAt || new Date();
      const logs = await prisma.auditLog.findMany({
        where: { createdAt: { gt: since } },
        orderBy: { createdAt: 'asc' },
        take: 50,
        select: {
          id: true,
          action: true,
          createdAt: true,
          entity: true,
          entityId: true,
          actorUserId: true,
          metadata: true
        }
      });
      let cursor = since;
      for (const log of logs) {
        cursor = log.createdAt;
        const payload = {
          event: log.action,
          version: 1,
          id: log.id,
          occurredAt: log.createdAt.toISOString(),
          entity: log.entity,
          entityId: log.entityId || null,
          actorUserId: log.actorUserId || null,
          metadata: log.metadata || {}
        };
        await prisma.$executeRawUnsafe(
          'INSERT INTO "AdminWebhookDelivery"("id","endpointId","auditId","eventType","payload") VALUES($1,$2,$3,$4,$5::jsonb) ON CONFLICT ("endpointId","auditId") DO NOTHING',
          crypto.randomUUID(),
          endpoint.id,
          log.id,
          log.action,
          JSON.stringify(payload)
        );
        eventsQueued += 1;
      }
      if (logs.length) {
        await prisma.$executeRawUnsafe(
          'UPDATE "AdminWebhookEndpoint" SET "lastEventAt"=$1,"updatedAt"=CURRENT_TIMESTAMP WHERE "id"=$2',
          cursor,
          endpoint.id
        );
      }
    }

    const recoveryCount = await prisma.$executeRawUnsafe(
      `UPDATE "AdminWebhookDelivery"
          SET "status"='FAILED',"nextAttemptAt"=CURRENT_TIMESTAMP,
              "error"=COALESCE("error",'Recovered stale webhook delivery claim'),
              "updatedAt"=CURRENT_TIMESTAMP
        WHERE "status"='SENDING'
          AND "updatedAt" < CURRENT_TIMESTAMP - INTERVAL '5 minutes'`
    );
    recovered = Number(recoveryCount || 0);

    const pending = await prisma.$queryRawUnsafe(
      `WITH due AS (
         SELECT d."id"
           FROM "AdminWebhookDelivery" AS d
           JOIN "AdminWebhookEndpoint" AS e ON e."id"=d."endpointId"
          WHERE e."enabled"=true
            AND d."status" IN ('PENDING','FAILED')
            AND d."nextAttemptAt"<=CURRENT_TIMESTAMP
          ORDER BY d."createdAt" ASC
          LIMIT $1
          FOR UPDATE OF d SKIP LOCKED
       )
       UPDATE "AdminWebhookDelivery" AS d
          SET "status"='SENDING',"updatedAt"=CURRENT_TIMESTAMP
         FROM due, "AdminWebhookEndpoint" AS e
        WHERE d."id"=due."id"
          AND e."id"=d."endpointId"
          AND e."enabled"=true
       RETURNING d."id",d."endpointId",d."eventType",d."payload",d."attempts",
                 e."url",e."secret"`,
      20
    );
    claimed = pending.length;

    for (const delivery of pending) {
      const attempts = Number(delivery.attempts || 0) + 1;
      let result;
      try {
        result = await request(delivery.url, delivery.secret, delivery.payload);
      } catch (error) {
        result = { ok: false, status: null, error: String(error?.message || error).slice(0, 500) };
      }
      if (result.ok) {
        await prisma.$executeRawUnsafe(
          `UPDATE "AdminWebhookDelivery"
              SET "status"='DELIVERED',"attempts"=$1,"responseCode"=$2,
                  "error"=NULL,"deliveredAt"=CURRENT_TIMESTAMP,"updatedAt"=CURRENT_TIMESTAMP
            WHERE "id"=$3 AND "status"='SENDING'`,
          attempts,
          result.status,
          delivery.id
        );
        delivered += 1;
      } else {
        const terminal = attempts >= 8;
        const delay = Math.min(3600, Math.pow(2, Math.min(attempts, 10)) * 10);
        await prisma.$executeRawUnsafe(
          `UPDATE "AdminWebhookDelivery"
              SET "status"=$1,"attempts"=$2,"responseCode"=$3,"error"=$4,
                  "nextAttemptAt"=CURRENT_TIMESTAMP + ($5 * INTERVAL '1 second'),
                  "updatedAt"=CURRENT_TIMESTAMP
            WHERE "id"=$6 AND "status"='SENDING'`,
          terminal ? 'GAVE_UP' : 'FAILED',
          attempts,
          result.status,
          result.error,
          delay,
          delivery.id
        );
        failed += 1;
        if (attempts === 1 && typeof enqueuePush === 'function') {
          try {
            await enqueuePush(prisma, {
              eventKey: 'WEBHOOK_FAILED:' + delivery.id,
              title: 'Webhook delivery failed',
              body: 'A ' + (delivery.eventType || 'platform') + ' webhook delivery failed and will be retried.',
              category: 'WEBHOOK',
              url: '/admin-panel'
            });
          } catch (error) {
            console.error('Webhook failure push queue failed:', error?.message || error);
          }
        }
      }
    }

    return { skipped: false, eventsQueued, claimed, delivered, failed, recovered };
  } finally {
    activeWorkers.delete(prisma);
  }
}

export function startAdminWebhookWorker(options = {}) {
  const intervalMs = Number.isFinite(Number(options.intervalMs)) && Number(options.intervalMs) > 0
    ? Math.max(1000, Number(options.intervalMs)) : 10000;
  const startupDelayMs = Number.isFinite(Number(options.startupDelayMs)) && Number(options.startupDelayMs) >= 0
    ? Number(options.startupDelayMs) : 5000;
  let stopped = false;
  let timeout = null;
  let interval = null;

  const run = async () => {
    if (stopped) return { skipped: true, reason: 'webhook-worker-stopped' };
    try {
      return await runAdminWebhookWorker(options);
    } catch (error) {
      console.error('Webhook worker error:', error?.message || error);
      return { error: String(error?.message || error) };
    }
  };

  timeout = setTimeout(() => {
    if (stopped) return;
    run().catch(() => {});
    interval = setInterval(() => run().catch(() => {}), intervalMs);
    interval.unref?.();
  }, startupDelayMs);
  timeout.unref?.();

  return {
    runNow: run,
    stop: () => {
      stopped = true;
      if (timeout) clearTimeout(timeout);
      if (interval) clearInterval(interval);
    }
  };
}

export function runAdminWebhookWorker(options = {}) {
  return runWithWorkerDbContext({
    workerName: 'admin_webhook',
    callback: () => runAdminWebhookWorkerPass(options)
  });
}
