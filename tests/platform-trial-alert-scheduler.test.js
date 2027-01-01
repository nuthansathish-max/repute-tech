import test from 'node:test';
import assert from 'node:assert/strict';
import { scanPlatformTrialEndingAlerts } from '../platform-trial-alert-scheduler.js';

test('platform trial alert scan queues stable business alerts for trials ending within 24 hours', async () => {
  const now = new Date('2027-01-01T00:00:00.000Z');
  let query;
  const events = [];
  const prisma = {
    subscription: {
      findMany: async value => {
        query = value;
        return [
          {
            businessId: 'business-a',
            trialEndsAt: new Date('2027-01-01T12:00:00.000Z'),
            business: { name: 'Nuthan 2' }
          },
          {
            businessId: 'business-b',
            trialEndsAt: new Date('2027-01-02T00:00:00.000Z'),
            business: null
          }
        ];
      }
    }
  };

  const result = await scanPlatformTrialEndingAlerts({
    prisma,
    now,
    enqueuePush: async (_client, event) => {
      events.push(event);
      return { queued: event.eventKey.includes('business-a') ? 2 : 1 };
    }
  });

  assert.equal(query.where.status, 'TRIAL');
  assert.equal(query.where.trialEndsAt.gt.getTime(), now.getTime());
  assert.equal(query.where.trialEndsAt.lte.getTime(), now.getTime() + 24 * 60 * 60 * 1000);
  assert.deepEqual(result, { businessesScanned: 2, notificationsQueued: 3, failed: 0 });
  assert.deepEqual(events.map(event => event.eventKey), [
    'TRIAL_ENDING_24H:business-a:2027-01-01',
    'TRIAL_ENDING_24H:business-b:2027-01-02'
  ]);
  assert.match(events[0].body, /Nuthan 2/);
  assert.match(events[1].body, /A business/);
});

test('platform trial alert scan continues after an individual push enqueue failure', async () => {
  const prisma = {
    subscription: {
      findMany: async () => [
        { businessId: 'business-a', trialEndsAt: new Date('2027-01-01T12:00:00.000Z'), business: { name: 'A' } },
        { businessId: 'business-b', trialEndsAt: new Date('2027-01-01T13:00:00.000Z'), business: { name: 'B' } }
      ]
    }
  };
  const attempted = [];
  const result = await scanPlatformTrialEndingAlerts({
    prisma,
    now: new Date('2027-01-01T00:00:00.000Z'),
    enqueuePush: async (_client, event) => {
      attempted.push(event.eventKey);
      if (event.eventKey.includes('business-a')) throw new Error('push unavailable');
      return { queued: 1 };
    }
  });

  assert.deepEqual(attempted, [
    'TRIAL_ENDING_24H:business-a:2027-01-01',
    'TRIAL_ENDING_24H:business-b:2027-01-01'
  ]);
  assert.deepEqual(result, { businessesScanned: 2, notificationsQueued: 1, failed: 1 });
});
