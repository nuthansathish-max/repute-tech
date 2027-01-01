import { requestDbContext, signWorkerAssertion } from './db-request-context.js';

const WORKER_CONFIG = Object.freeze({
  trial_reminder: {
    scopes: ['TrialReminderDelivery'],
    secretEnv: 'RLS_WORKER_TRIAL_REMINDER_HMAC_KEY',
    keyIdEnv: 'RLS_WORKER_TRIAL_REMINDER_KEY_ID'
  },
  review_sync: {
    scopes: ['ReviewSync'],
    secretEnv: 'RLS_WORKER_REVIEW_SYNC_HMAC_KEY',
    keyIdEnv: 'RLS_WORKER_REVIEW_SYNC_KEY_ID'
  },
  announcement_publisher: {
    scopes: ['AdminAnnouncement'],
    secretEnv: 'RLS_WORKER_ANNOUNCEMENT_PUBLISHER_HMAC_KEY',
    keyIdEnv: 'RLS_WORKER_ANNOUNCEMENT_PUBLISHER_KEY_ID'
  },
  admin_webhook: {
    scopes: ['AdminWebhookDelivery'],
    secretEnv: 'RLS_WORKER_ADMIN_WEBHOOK_HMAC_KEY',
    keyIdEnv: 'RLS_WORKER_ADMIN_WEBHOOK_KEY_ID'
  },
  admin_push_delivery: {
    scopes: ['AdminPushDelivery', 'AdminPushSubscriptionCleanup'],
    secretEnv: 'RLS_WORKER_ADMIN_PUSH_DELIVERY_HMAC_KEY',
    keyIdEnv: 'RLS_WORKER_ADMIN_PUSH_DELIVERY_KEY_ID'
  },
  admin_push_enqueue: {
    scopes: ['AdminPushEnqueue'],
    secretEnv: 'RLS_WORKER_ADMIN_PUSH_ENQUEUE_HMAC_KEY',
    keyIdEnv: 'RLS_WORKER_ADMIN_PUSH_ENQUEUE_KEY_ID'
  },
  platform_trial_alert: {
    scopes: ['PlatformTrialAlertScan'],
    secretEnv: 'RLS_WORKER_PLATFORM_TRIAL_ALERT_HMAC_KEY',
    keyIdEnv: 'RLS_WORKER_PLATFORM_TRIAL_ALERT_KEY_ID'
  }
});

/**
 * Runs one background pass under a short-lived, worker-specific database
 * assertion when the opt-in flag is enabled. The default remains disabled so
 * no worker changes its database identity before the matching DB registry,
 * RLS policies, restricted role, and per-worker secrets are deployed.
 */
export function runWithWorkerDbContext({
  workerName,
  callback,
  enabled = process.env.RLS_WORKER_CONTEXT_ENABLED === 'true',
  env = process.env,
  storage = requestDbContext,
  signAssertion = signWorkerAssertion
} = {}) {
  if (typeof callback !== 'function') {
    throw new TypeError('A worker database context requires a callback.');
  }
  if (!enabled) return callback();

  const config = WORKER_CONFIG[workerName];
  if (!config) throw new Error('No database identity configuration exists for this worker.');
  const secret = env[config.secretEnv];
  const keyId = env[config.keyIdEnv];
  if (typeof secret !== 'string' || !secret || typeof keyId !== 'string' || !keyId.trim()) {
    throw new Error('Signed worker database context is enabled but this worker key is not configured.');
  }

  const assertion = signAssertion({
    workerName,
    scopes: config.scopes,
    secret,
    keyId: keyId.trim(),
    ttlSeconds: 45
  });
  return storage.run({
    assertion,
    workerName,
    scopes: config.scopes
  }, callback);
}

export function getWorkerDbContextConfig(workerName) {
  const config = WORKER_CONFIG[workerName];
  return config ? { scopes: [...config.scopes], secretEnv: config.secretEnv, keyIdEnv: config.keyIdEnv } : null;
}

export function assertWorkerDbContextConfiguration({
  enabled = process.env.RLS_WORKER_CONTEXT_ENABLED === 'true',
  env = process.env
} = {}) {
  if (!enabled) return { enabled: false, workerCount: 0 };
  const missing = Object.entries(WORKER_CONFIG).filter(([, config]) => {
    const secret = env[config.secretEnv];
    const keyId = env[config.keyIdEnv];
    return typeof secret !== 'string' || Buffer.byteLength(secret, 'utf8') < 32 ||
      typeof keyId !== 'string' || !keyId.trim();
  }).map(([workerName]) => workerName);
  if (missing.length) {
    throw new Error('Signed worker database context is enabled but credentials are missing or weak for: ' + missing.join(', '));
  }
  return { enabled: true, workerCount: Object.keys(WORKER_CONFIG).length };
}

export async function assertRestrictedRlsRuntimeRole(prisma, { workerEnabled = false } = {}) {
  if (!prisma || typeof prisma.$queryRawUnsafe !== 'function') {
    throw new TypeError('A Prisma client is required to verify the restricted RLS runtime role.');
  }
  const rows = await prisma.$queryRawUnsafe(`
    SELECT current_user AS role_name,
           runtime_role.rolsuper AS is_superuser,
           runtime_role.rolbypassrls AS bypasses_rls,
           EXISTS (
             SELECT 1
               FROM pg_class AS relation
               JOIN pg_namespace AS namespace ON namespace.oid = relation.relnamespace
              WHERE namespace.nspname = 'public'
                AND relation.relkind IN ('r','p')
                AND relation.relowner = runtime_role.oid
           ) AS owns_public_tables,
           to_regprocedure('private.assertion_claims()') IS NOT NULL AS has_assertion_claims,
           to_regprocedure('private.lookup_session_identity(text)') IS NOT NULL AS has_session_lookup,
           to_regprocedure('private.current_request_user_id()') IS NOT NULL AS has_request_user_identity,
           to_regprocedure('private.current_admin_role()') IS NOT NULL AS has_admin_role,
           to_regprocedure('private.current_admin_has_permission(text)') IS NOT NULL AS has_admin_permission_check,
           to_regprocedure('private.lookup_admin_invitation(text)') IS NOT NULL AS has_invitation_lookup,
           to_regprocedure('private.accept_admin_invitation(text,text,text,text)') IS NOT NULL AS has_invitation_acceptance,
           to_regprocedure('private.create_invitation_session(text,text,text,text,timestamp with time zone)') IS NOT NULL AS has_invitation_session,
           to_regprocedure('private.get_own_admin_push_delivery_status()') IS NOT NULL AS has_admin_push_status,
           to_regprocedure('private.set_admin_platform_setting(text,text)') IS NOT NULL AS has_platform_setting_writer,
           to_regprocedure('private.get_admin_alert_user_names()') IS NOT NULL AS has_admin_alert_roster,
           to_regprocedure('private.upsert_admin_alert_action(text,text,text,text)') IS NOT NULL AS has_admin_alert_writer,
           to_regprocedure('private.current_worker_name()') IS NOT NULL AS has_worker_identity,
           to_regprocedure('private.worker_has_scope(text)') IS NOT NULL AS has_worker_scope
      FROM pg_roles AS runtime_role
     WHERE runtime_role.rolname = current_user
  `);
  const role = rows?.[0];
  if (!role || role.is_superuser === true || role.bypasses_rls === true || role.owns_public_tables === true) {
    throw new Error('RLS request and worker contexts require a non-superuser runtime role without BYPASSRLS or public-table ownership.');
  }

  const required = [
    ['has_assertion_claims', 'private.assertion_claims()'],
    ['has_session_lookup', 'private.lookup_session_identity(text)'],
    ['has_request_user_identity', 'private.current_request_user_id()'],
    ['has_admin_role', 'private.current_admin_role()'],
    ['has_admin_permission_check', 'private.current_admin_has_permission(text)'],
    ['has_invitation_lookup', 'private.lookup_admin_invitation(text)'],
    ['has_invitation_acceptance', 'private.accept_admin_invitation(text,text,text,text)'],
    ['has_invitation_session', 'private.create_invitation_session(text,text,text,text,timestamp with time zone)'],
    ['has_admin_push_status', 'private.get_own_admin_push_delivery_status()'],
    ['has_platform_setting_writer', 'private.set_admin_platform_setting(text,text)'],
    ['has_admin_alert_roster', 'private.get_admin_alert_user_names()'],
    ['has_admin_alert_writer', 'private.upsert_admin_alert_action(text,text,text,text)']
  ];
  if (workerEnabled) {
    required.push(
      ['has_worker_identity', 'private.current_worker_name()'],
      ['has_worker_scope', 'private.worker_has_scope(text)']
    );
  }
  const missing = required.filter(([field]) => role[field] !== true).map(([, name]) => name);
  if (missing.length) {
    throw new Error('RLS runtime database helpers are incomplete: ' + missing.join(', '));
  }
  return { roleName: role.role_name };
}
