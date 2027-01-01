import test from 'node:test';
import assert from 'node:assert/strict';
import { publishDueAnnouncements } from '../announcement-service.js';

function announcementFixture(existingNotifications = []) {
  const events = [];
  const announcement = {
    id: 'announcement-1',
    status: 'SCHEDULED',
    expiresAt: new Date(Date.now() + 60_000),
    audience: 'ALL',
    businessIds: [],
    title: 'Platform update',
    message: 'A platform update is available.'
  };
  const businesses = [
    { id: 'business-a', members: [{ userId: 'owner-a' }, { userId: 'owner-b' }] },
    { id: 'business-b', members: [{ userId: 'owner-c' }] }
  ];
  const prisma = {
    $queryRawUnsafe: async query => {
      events.push({ scope: 'root', kind: 'query', query });
      if (query.includes('SELECT "id" FROM "AdminAnnouncement"')) return [{ id: announcement.id }];
      return [];
    },
    $executeRawUnsafe: async query => {
      events.push({ scope: 'root', kind: 'execute', query });
      return 1;
    },
    $transaction: async callback => callback({
      $queryRawUnsafe: async (query, id) => {
        events.push({ scope: 'transaction', kind: 'query', query, id });
        return id === announcement.id ? [announcement] : [];
      },
      $executeRawUnsafe: async (query, id) => {
        events.push({ scope: 'transaction', kind: 'execute', query, id });
        return 1;
      },
      business: {
        findMany: async query => {
          events.push({ scope: 'transaction', kind: 'business.findMany', query });
          return businesses;
        }
      },
      notification: {
        findMany: async query => {
          events.push({ scope: 'transaction', kind: 'notification.findMany', query });
          return existingNotifications;
        },
        createMany: async ({ data }) => {
          events.push({ scope: 'transaction', kind: 'notification.createMany', data });
          return { count: data.length };
        }
      }
    })
  };
  return { prisma, events, announcement };
}

test('announcement publication deduplicates notifications and writes only to owner recipients in one transaction', async () => {
  const { prisma, events } = announcementFixture([
    { userId: 'owner-a', businessId: 'business-a' }
  ]);

  const result = await publishDueAnnouncements(prisma);

  assert.deepEqual(result, {
    announcementsProcessed: 1,
    businessesMatched: 2,
    ownerRecipients: 3,
    notificationsCreated: 2
  });
  const lockedAnnouncementRead = events.find(event =>
    event.scope === 'transaction' &&
    event.kind === 'query' &&
    event.query.includes('FOR UPDATE')
  );
  assert.match(lockedAnnouncementRead.query, /SELECT "id","status","expiresAt","audience","businessIds","title","message","publishedAt"/);
  assert.doesNotMatch(lockedAnnouncementRead.query, /SELECT \*/);
  const businessQuery = events.find(event => event.kind === 'business.findMany');
  assert.equal(businessQuery.query.select.members.where.role, 'OWNER');
  const create = events.find(event => event.kind === 'notification.createMany');
  assert.deepEqual(create.data.map(row => [row.userId, row.businessId]), [
    ['owner-b', 'business-a'],
    ['owner-c', 'business-b']
  ]);
  assert.equal(create.scope, 'transaction');
  const publishUpdate = events.find(event =>
    event.scope === 'transaction' &&
    event.kind === 'execute' &&
    event.query.includes("SET \"status\"='PUBLISHED'")
  );
  assert.ok(publishUpdate, 'announcement status update is inside the same transaction as notification creation');
});

test('announcement publication does not recreate already-delivered owner notifications', async () => {
  const { prisma, events } = announcementFixture([
    { userId: 'owner-a', businessId: 'business-a' },
    { userId: 'owner-b', businessId: 'business-a' },
    { userId: 'owner-c', businessId: 'business-b' }
  ]);

  const result = await publishDueAnnouncements(prisma);

  assert.equal(result.notificationsCreated, 0);
  assert.equal(events.some(event => event.kind === 'notification.createMany'), false);
  assert.ok(events.some(event =>
    event.scope === 'transaction' &&
    event.kind === 'execute' &&
    event.query.includes("SET \"status\"='PUBLISHED'")
  ), 'already-delivered announcements still complete their publication state update');
});
