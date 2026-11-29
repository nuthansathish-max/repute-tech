import test from 'node:test';
import assert from 'node:assert/strict';
import { trialDaysRemaining, trialReminderFor } from '../trial-reminder-scheduler.js';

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
