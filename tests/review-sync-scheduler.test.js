import test from 'node:test';
import assert from 'node:assert/strict';
import { runReviewSyncPass } from '../scheduler.js';

const fixedNow = () => new Date('2027-01-01T04:00:00.000Z');

test('review sync reads only the location, connection and member fields it needs', async () => {
  const calls = [];
  const location = {
    id: 'location-a',
    businessId: 'business-a',
    name: 'Cafe A',
    googleLocationId: 'google-location-a',
    googleAccountId: 'google-account-a'
  };
  const connection = {
    id: 'connection-a',
    userId: 'owner-a',
    businessId: 'business-a',
    googleAccountId: 'google-account-a',
    accessTokenEnc: 'encrypted-access',
    refreshTokenEnc: 'encrypted-refresh',
    expiresAt: new Date('2027-01-01T05:00:00.000Z'),
    scope: 'reviews'
  };
  const prisma = {
    location: {
      findMany: async args => {
        calls.push({ model: 'location.findMany', args });
        return [location];
      }
    },
    googleConnection: {
      findFirst: async args => {
        calls.push({ model: 'googleConnection.findFirst', args });
        return connection;
      }
    },
    businessMember: {
      findMany: async args => {
        calls.push({ model: 'businessMember.findMany', args });
        return [{ userId: 'owner-a' }, { userId: 'staff-a' }];
      }
    },
    notification: {
      create: async args => {
        calls.push({ model: 'notification.create', args });
        return args.data;
      }
    }
  };
  const pushed = [];
  const result = await runReviewSyncPass({
    prisma,
    syncReviews: async args => {
      assert.equal(args.location, location);
      assert.equal(args.connection, connection);
      return { imported: 2 };
    },
    enqueuePush: async (client, event) => {
      assert.equal(client, prisma);
      pushed.push(event);
      return { queued: 1 };
    },
    now: fixedNow,
    logger: { error() {} }
  });

  assert.deepEqual(result, { skipped: false, locations: 1, imported: 2, failed: 0 });
  const locationQuery = calls.find(call => call.model === 'location.findMany').args;
  assert.deepEqual(locationQuery.select, {
    id: true,
    businessId: true,
    name: true,
    googleLocationId: true,
    googleAccountId: true
  });
  assert.equal(locationQuery.include, undefined);

  const connectionQuery = calls.find(call => call.model === 'googleConnection.findFirst').args;
  assert.deepEqual(connectionQuery.select, {
    id: true,
    accessTokenEnc: true,
    refreshTokenEnc: true,
    expiresAt: true
  });
  assert.deepEqual(calls.find(call => call.model === 'businessMember.findMany').args, {
    where: { businessId: 'business-a' },
    select: { userId: true }
  });
  assert.equal(calls.filter(call => call.model === 'notification.create').length, 2);
  assert.equal(pushed.length, 1);
  assert.equal(pushed[0].eventKey, 'NEW_REVIEWS_SYNCED:location-a:2027-01-01T04:00');
});

test('review sync records failures and does not request broad business or member reads', async () => {
  const calls = [];
  const prisma = {
    location: {
      findMany: async args => {
        calls.push({ model: 'location.findMany', args });
        return [{
          id: 'location-b',
          businessId: 'business-b',
          name: 'Cafe B',
          googleLocationId: 'google-location-b',
          googleAccountId: 'google-account-b'
        }];
      }
    },
    googleConnection: {
      findFirst: async () => ({
        id: 'connection-b',
        userId: 'owner-b',
        businessId: 'business-b',
        googleAccountId: 'google-account-b',
        accessTokenEnc: 'encrypted-access',
        refreshTokenEnc: null,
        expiresAt: new Date('2027-01-01T05:00:00.000Z'),
        scope: 'reviews'
      })
    },
    reviewSyncLog: {
      create: async args => {
        calls.push({ model: 'reviewSyncLog.create', args });
        return args.data;
      }
    }
  };
  const pushed = [];
  const result = await runReviewSyncPass({
    prisma,
    syncReviews: async () => { throw new Error('provider unavailable'); },
    enqueuePush: async (client, event) => {
      assert.equal(client, prisma);
      pushed.push(event);
      return { queued: 1 };
    },
    now: fixedNow,
    logger: { error() {} }
  });

  assert.deepEqual(result, { skipped: false, locations: 1, imported: 0, failed: 1 });
  assert.deepEqual(calls.find(call => call.model === 'reviewSyncLog.create').args.data, {
    businessId: 'business-b',
    locationId: 'location-b',
    status: 'FAILED',
    error: 'provider unavailable'
  });
  assert.equal(pushed.length, 1);
  assert.equal(pushed[0].eventKey, 'REVIEW_SYNC_FAILED:location-b:2027-01-01');
  assert.equal(calls.some(call => call.model === 'businessMember.findMany'), false);
});


test('review sync resolves a user-level Google connection through scoped member IDs', async () => {
  const connectionQueries = [];
  const memberQueries = [];
  const connection = {
    id: 'connection-user-level',
    accessTokenEnc: 'encrypted-access',
    refreshTokenEnc: 'encrypted-refresh',
    expiresAt: new Date('2027-01-01T05:00:00.000Z')
  };
  const prisma = {
    location: {
      findMany: async () => [{
        id: 'location-c',
        businessId: 'business-c',
        name: 'Cafe C',
        googleLocationId: 'google-location-c',
        googleAccountId: 'google-account-c'
      }]
    },
    googleConnection: {
      findFirst: async args => {
        connectionQueries.push(args);
        return connectionQueries.length === 1 ? null : connection;
      }
    },
    businessMember: {
      findMany: async args => {
        memberQueries.push(args);
        return [{ userId: 'owner-c' }];
      }
    },
    notification: { create: async () => ({}) }
  };
  let syncConnection = null;
  const result = await runReviewSyncPass({
    prisma,
    syncReviews: async args => {
      syncConnection = args.connection;
      return { imported: 1 };
    },
    enqueuePush: async () => ({ queued: 1 }),
    now: fixedNow,
    logger: { error() {} }
  });

  assert.deepEqual(result, { skipped: false, locations: 1, imported: 1, failed: 0 });
  assert.equal(connectionQueries.length, 2);
  assert.deepEqual(connectionQueries[0].where, { businessId: 'business-c' });
  assert.deepEqual(connectionQueries[1].where, {
    businessId: null,
    userId: { in: ['owner-c'] }
  });
  assert.equal(connectionQueries[1].where.user, undefined);
  assert.deepEqual(memberQueries, [{
    where: { businessId: 'business-c' },
    select: { userId: true }
  }]);
  assert.equal(syncConnection, connection);
});
