import test from 'node:test';
import assert from 'node:assert/strict';
import { dispatchTrialReminders, trialDaysRemaining, trialReminderFor } from '../trial-reminder-scheduler.js';

const now = new Date('2026-11-29T04:00:00.000Z'); // 09:30 in India

test('calculates reminder days using India calendar dates', () => {
  assert.equal(trialDaysRemaining('2026-12-03T18:29:59.000Z', now), 4);
  assert.equal(trialDaysRemaining('2026-12-01T18:29:59.000Z', now), 2);
  assert.equal(trialDaysRemaining('2026-11-30T18:29:59.000Z', now), 1);
  assert.equal(trialDaysRemaining('2026-11-29T18:29:59.000Z', now), 0);
  assert.equal(trialDaysRemaining('2026-11-28T18:29:59.000Z', now), -1);
});

test('creates only the agreed reminder milestones', () => {
  assert.equal(trialReminderFor(4).key, 'TRIAL_D4');
  assert.equal(trialReminderFor(2).key, 'TRIAL_D2');
  assert.equal(trialReminderFor(1).key, 'TRIAL_D1');
  assert.equal(trialReminderFor(0).key, 'TRIAL_D0');
  assert.equal(trialReminderFor(-1).key, 'TRIAL_EXPIRED');
  assert.equal(trialReminderFor(3), null);
});


test('trial reminder dispatch claims once and creates notifications only for unique business owners in the same transaction', async () => {
  const calls = [];
  const prisma = {
    subscription: {
      findMany: async query => {
        calls.push({ type: 'subscriptions', query });
        return [{
          businessId: 'business-a',
          trialEndsAt: '2026-11-30T18:29:59.000Z'
        }];
      }
    },
    businessMember: {
      findMany: async query => {
        calls.push({ type: 'members', query });
        return [
          { businessId: 'business-a', userId: 'owner-a' },
          { businessId: 'business-a', userId: 'owner-a' },
          { businessId: 'business-a', userId: '' },
          { businessId: 'business-a', userId: 'owner-b' }
        ];
      }
    },
    $transaction: async callback => callback({
      $queryRawUnsafe: async (query, businessId, reminderKey) => {
        calls.push({ type: 'claim', query, businessId, reminderKey });
        return [{ businessId }];
      },
      notification: {
        createMany: async ({ data }) => {
          calls.push({ type: 'notifications', data });
          return { count: data.length };
        }
      }
    })
  };

  const result = await dispatchTrialReminders(prisma, now);
  assert.deepEqual(result, { businesses: 1, notifications: 2 });
  assert.equal(calls.filter(call => call.type === 'claim').length, 1);
  assert.equal(calls.filter(call => call.type === 'notifications').length, 1);
  const subscriptionQuery = calls.find(call => call.type === 'subscriptions').query;
  assert.deepEqual(subscriptionQuery.select, { businessId: true, trialEndsAt: true });
  assert.equal(subscriptionQuery.include, undefined);
  const memberQuery = calls.find(call => call.type === 'members').query;
  assert.deepEqual(memberQuery, {
    where: { businessId: { in: ['business-a'] }, role: 'OWNER' },
    select: { businessId: true, userId: true }
  });
  const notificationCall = calls.find(call => call.type === 'notifications');
  assert.deepEqual(notificationCall.data.map(item => item.userId), ['owner-a', 'owner-b']);
  assert.ok(notificationCall.data.every(item =>
    item.businessId === 'business-a' && item.type === 'TRIAL_REMINDER'
  ));
  assert.equal(calls.findIndex(call => call.type === 'claim') < calls.findIndex(call => call.type === 'notifications'), true);
});

test('trial reminder dispatch does not notify when the idempotency claim already exists', async () => {
  let notificationWrites = 0;
  const prisma = {
    subscription: {
      findMany: async () => [{
        businessId: 'business-a',
        trialEndsAt: '2026-11-30T18:29:59.000Z'
      }]
    },
    businessMember: {
      findMany: async () => [{ businessId: 'business-a', userId: 'owner-a' }]
    },
    $transaction: async callback => callback({
      $queryRawUnsafe: async () => [],
      notification: {
        createMany: async () => {
          notificationWrites += 1;
          return { count: 1 };
        }
      }
    })
  };

  const result = await dispatchTrialReminders(prisma, now);
  assert.deepEqual(result, { businesses: 1, notifications: 0 });
  assert.equal(notificationWrites, 0);
});

test('trial reminder dispatch skips businesses without owner recipients', async () => {
  let transactions = 0;
  const prisma = {
    subscription: {
      findMany: async () => [{
        businessId: 'business-no-owner',
        trialEndsAt: '2026-11-30T18:29:59.000Z'
      }]
    },
    businessMember: {
      findMany: async () => []
    },
    $transaction: async callback => {
      transactions += 1;
      return callback({});
    }
  };

  const result = await dispatchTrialReminders(prisma, now);
  assert.deepEqual(result, { businesses: 1, notifications: 0 });
  assert.equal(transactions, 0);
});
