import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';

const runtimeFiles = [
  '../business-permissions.js',
  '../admin-access.js',
  '../admin-two-factor.js',
  '../admin-push.js',
  '../announcement-service.js',
  '../notification-preload.js',
  '../trial-reminder-scheduler.js',
  '../admin-dangerous-actions.js',
  '../admin-management.js',
  '../subscription-trial-columns.js',
  '../business-account-flow.js',
  '../orderRoutes.js',
  '../manual-subscription-upi.js'
];

test('runtime services do not create or alter database schema', async () => {
  for (const path of runtimeFiles) {
    const source = await readFile(new URL(path, import.meta.url), 'utf8');
    assert.doesNotMatch(source, /\b(?:CREATE|ALTER|DROP)\s+(?:TABLE|INDEX|TYPE|FUNCTION|POLICY|ROLE)\b/i, path);
  }
});

test('versioned migrations own the runtime-managed Admin and notification tables', async () => {
  const migrationFiles = [
    '../migrations/20261225_admin_access_tables.sql',
    '../migrations/20261225_admin_two_factor_tables.sql',
    '../migrations/20261225_admin_push_tables.sql',
    '../migrations/20261225_admin_announcements_trial_reminders.sql',
    '../migrations/20261225_admin_recovery_dangerous_actions.sql',
    '../migrations/20261225_admin_webhooks_settings.sql',
    '../migrations/20261225_business_category_details.sql',
    '../migrations/20261225_existing_model_column_alignment.sql',
    '../migrations/20261225_manual_subscription_payments.sql'
  ];
  for (const path of migrationFiles) {
    const source = await readFile(new URL(path, import.meta.url), 'utf8');
    assert.match(source, /\b(?:CREATE|ALTER)\s+(?:TABLE|INDEX)\b/i, path);
  }
});
