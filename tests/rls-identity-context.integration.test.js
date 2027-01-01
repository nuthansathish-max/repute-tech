import test from 'node:test';
import assert from 'node:assert/strict';
import { createHmac, randomBytes, randomUUID } from 'node:crypto';
import { PrismaClient } from '@prisma/client';
import { prisma, lookupSessionIdentity } from '../db.js';
import { requestDbContext, signRequestAssertion, signWorkerAssertion, signPublicAssertion } from '../db-request-context.js';
import { createRequestIdentityMiddleware } from '../request-identity-middleware.js';

const enabled = process.env.RUN_RLS_IDENTITY_TEST === 'true';

function signAssertion(claims, secret) {
  const payload = Buffer.from(JSON.stringify(claims)).toString('base64url');
  const signature = createHmac('sha256', secret).update(payload).digest('hex');
  return payload + '.' + signature;
}

function makeClaims({ userId, sessionIds, now, overrides = {} }) {
  return {
    iss: 'reputetechs.in',
    aud: 'repute-db',
    actor_type: 'user',
    sub: userId,
    sids: sessionIds,
    kid: 'rls-test-key',
    iat: now,
    exp: now + 45,
    ...overrides
  };
}

test('signed request identity is verified and transaction-local under a restricted role', { skip: !enabled }, async () => {
  const adminPrisma = new PrismaClient({ datasources: { db: { url: process.env.ADMIN_DATABASE_URL || process.env.DATABASE_URL } } });
  const scopedPrisma = prisma;
  const secret = randomBytes(32).toString('hex');
  const trialWorkerSecret = randomBytes(32).toString('hex');
  const announcementWorkerSecret = randomBytes(32).toString('hex');
  const platformTrialWorkerSecret = randomBytes(32).toString('hex');
  const adminPushWorkerSecret = randomBytes(32).toString('hex');
  const adminPushEnqueueSecret = randomBytes(32).toString('hex');
  const webhookWorkerSecret = randomBytes(32).toString('hex');
  const reviewWorkerSecret = randomBytes(32).toString('hex');
  const publicSecret = randomBytes(32).toString('hex');
  const invitationTokenHash = randomBytes(32).toString('hex');
  const bootstrapInvitationTokenHash = randomBytes(32).toString('hex');
  const expiredInvitationTokenHash = randomBytes(32).toString('hex');
  const acceptedInvitationTokenHash = randomBytes(32).toString('hex');
  const existingInvitationTokenHash = randomBytes(32).toString('hex');
  const userA = 'rls-user-' + randomUUID();
  const userB = 'rls-user-' + randomUUID();
  const inviteUser = 'rls-invite-user-' + randomUUID();
  const wrongInviteUser = 'rls-invite-wrong-user-' + randomUUID();
  const existingInviteUser = 'rls-invite-existing-user-' + randomUUID();
  const invitationSessionId = 'rls-invite-session-' + randomUUID();
  const invitationSessionTokenHash = randomBytes(32).toString('hex');
  const sessionA = 'rls-session-' + randomUUID();
  const sessionB = 'rls-session-' + randomUUID();
  const sessionAdminA = 'rls-admin-session-' + randomUUID();
  const sessionExistingAdmin = 'rls-inactive-admin-session-' + randomUUID();
  const tokenHashA = randomBytes(32).toString('hex');
  const tokenHashB = randomBytes(32).toString('hex');
  const tokenHashAdminA = randomBytes(32).toString('hex');
  const tokenHashExistingAdmin = randomBytes(32).toString('hex');
  const expiresAt = new Date(Date.now() + 10 * 60 * 1000);

  async function identify(token, rawUserId) {
    return prisma.$transaction(async tx => {
      if (rawUserId) {
        await tx.$queryRawUnsafe("SELECT set_config('app.user_id', $1, TRUE)", rawUserId);
      }
      if (token) {
        await tx.$queryRawUnsafe("SELECT set_config('app.request_assertion', $1, TRUE)", token);
      }
      const rows = await tx.$queryRawUnsafe(
        'SELECT private.current_request_user_id() AS user_id'
      );
      return rows[0]?.user_id ?? null;
    });
  }


  async function visibleResourceIds(token, rawUserId) {
    return prisma.$transaction(async tx => {
      if (rawUserId) {
        await tx.$queryRawUnsafe("SELECT set_config('app.user_id', $1, TRUE)", rawUserId);
      }
      if (token) {
        await tx.$queryRawUnsafe("SELECT set_config('app.request_assertion', $1, TRUE)", token);
      }
      const rows = await tx.$queryRawUnsafe(
        'SELECT id FROM public.rls_test_resource ORDER BY id'
      );
      return rows.map(row => row.id);
    });
  }

  async function visibleSessionIds(token) {
    return prisma.$transaction(async tx => {
      if (token) {
        await tx.$queryRawUnsafe("SELECT set_config('app.request_assertion', $1, TRUE)", token);
      }
      const rows = await tx.$queryRawUnsafe(
        'SELECT id FROM public."Session" ORDER BY id'
      );
      return rows.map(row => row.id);
    });
  }

  async function contextOwnerRows({ assertion, settingName, settingValue, query }) {
    return adminPrisma.$transaction(async tx => {
      await tx.$executeRawUnsafe('SET LOCAL ROLE rls_context_owner');
      if (assertion) {
        await tx.$queryRawUnsafe("SELECT set_config('app.request_assertion', $1, TRUE)", assertion);
      }
      if (settingName && settingValue) {
        await tx.$queryRawUnsafe('SELECT set_config($1, $2, TRUE)', settingName, settingValue);
      }
      return tx.$queryRawUnsafe(query);
    });
  }

  try {
    const roleRows = await adminPrisma.$queryRawUnsafe(
      "SELECT rolname, rolcanlogin, rolsuper, rolcreatedb, rolcreaterole, rolinherit, rolbypassrls FROM pg_roles WHERE rolname IN ('repute_app_runtime', 'rls_context_owner') ORDER BY rolname"
    );
    assert.equal(roleRows.length, 2, 'both isolated database roles exist');
    const runtimeRole = roleRows.find(row => row.rolname === 'repute_app_runtime');
    const helperRole = roleRows.find(row => row.rolname === 'rls_context_owner');
    assert.equal(runtimeRole?.rolcanlogin, true);
    assert.equal(runtimeRole?.rolsuper, false);
    assert.equal(runtimeRole?.rolcreatedb, false);
    assert.equal(runtimeRole?.rolcreaterole, false);
    assert.equal(runtimeRole?.rolbypassrls, false);
    assert.equal(helperRole?.rolcanlogin, false, 'helper owner cannot authenticate directly');
    assert.equal(helperRole?.rolsuper, false);
    assert.equal(helperRole?.rolcreatedb, false);
    assert.equal(helperRole?.rolcreaterole, false);
    assert.equal(helperRole?.rolinherit, false);
    assert.equal(helperRole?.rolbypassrls, false);
    const helperMemberships = await adminPrisma.$queryRawUnsafe(
      "SELECT count(*)::int AS count FROM pg_auth_members WHERE roleid = (SELECT oid FROM pg_roles WHERE rolname = 'rls_context_owner') OR member = (SELECT oid FROM pg_roles WHERE rolname = 'rls_context_owner')"
    );
    assert.equal(helperMemberships[0]?.count, 0, 'helper owner has no role memberships');
    const helperTableOwnership = await adminPrisma.$queryRawUnsafe(
      "SELECT count(*)::int AS count FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace WHERE n.nspname IN ('public', 'private') AND c.relowner = (SELECT oid FROM pg_roles WHERE rolname = 'rls_context_owner') AND c.relkind IN ('r','p','v','m','S')"
    );
    assert.equal(helperTableOwnership[0]?.count, 0, 'helper owner owns no tables, views, sequences, or partitions');
    const helperUserColumnGrants = await adminPrisma.$queryRawUnsafe(
      "SELECT column_name FROM information_schema.column_privileges WHERE table_schema = 'public' AND table_name = 'User' AND grantee = 'rls_context_owner' AND privilege_type = 'SELECT' ORDER BY column_name"
    );
    assert.deepEqual(helperUserColumnGrants.map(row => row.column_name), ['createdAt', 'email', 'id', 'name', 'role'],
      'helper owner can read only the User columns required for invitation matching, Admin alert names, and tenant member summaries');
    const helperPermissionColumnGrants = await adminPrisma.$queryRawUnsafe(
      "SELECT column_name FROM information_schema.column_privileges WHERE table_schema = 'public' AND table_name = 'AdminPermission' AND grantee = 'rls_context_owner' AND privilege_type = 'SELECT' ORDER BY column_name"
    );
    assert.deepEqual(helperPermissionColumnGrants.map(row => row.column_name), ['adminAccessId', 'permission'],
      'helper owner can read only the AdminPermission columns needed for signed permission checks and token-bound cleanup');
    const helperHasNoWholePermissionTableSelect = await adminPrisma.$queryRawUnsafe(
      `SELECT has_table_privilege('rls_context_owner', 'public."AdminPermission"', 'SELECT') AS allowed`
    );
    assert.equal(helperHasNoWholePermissionTableSelect[0]?.allowed, false,
      'helper owner has no table-wide AdminPermission SELECT privilege');
    const invitationCleanupContextFunction = await adminPrisma.$queryRawUnsafe(
      "SELECT p.provolatile, NOT EXISTS (SELECT 1 FROM aclexplode(COALESCE(p.proacl, acldefault('f', p.proowner))) a WHERE a.grantee = 0 AND a.privilege_type = 'EXECUTE') AS public_execute_revoked FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace WHERE n.nspname = 'private' AND p.proname = 'current_invitation_cleanup_access_id'"
    );
    assert.deepEqual(invitationCleanupContextFunction, [{ provolatile: 'v', public_execute_revoked: true }],
      'invitation cleanup context is read dynamically and is not executable by PUBLIC');
    const definerFunctions = await adminPrisma.$queryRawUnsafe(
      "SELECT p.proname, p.prosecdef, p.proconfig, pg_get_userbyid(p.proowner) AS owner, NOT EXISTS (SELECT 1 FROM aclexplode(COALESCE(p.proacl, acldefault('f', p.proowner))) a WHERE a.grantee = 0 AND a.privilege_type = 'EXECUTE') AS public_execute_revoked FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace WHERE n.nspname = 'private' AND p.proname IN ('assertion_claims', 'lookup_session_identity', 'current_admin_role', 'lookup_admin_invitation', 'accept_admin_invitation', 'get_own_admin_push_delivery_status', 'current_admin_has_permission', 'set_admin_platform_setting', 'get_admin_alert_user_names', 'get_admin_platform_settings', 'upsert_admin_alert_action', 'get_admin_webhook_event_bus_summary', 'configure_admin_webhook_endpoint', 'disable_admin_webhook_endpoint', 'get_admin_webhook_test_credentials', 'record_admin_webhook_test_delivery', 'get_admin_audit_logs', 'get_admin_businesses_overview', 'get_admin_business_detail', 'get_admin_business_export', 'set_admin_business_status', 'set_admin_business_feature_flag', 'reset_admin_business_owner_password', 'get_admin_plan_catalog', 'get_admin_announcements_overview') ORDER BY p.proname"
    );
    assert.equal(definerFunctions.length, 25, 'all expected SECURITY DEFINER helpers exist');
    const permissionDeleteHelpers = await adminPrisma.$queryRawUnsafe(
      `SELECT p.proname FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace WHERE n.nspname = 'private' AND p.prosecdef = TRUE AND pg_get_functiondef(p.oid) ILIKE '%DELETE FROM public."AdminPermission"%' ORDER BY p.proname`
    );
    assert.deepEqual(permissionDeleteHelpers.map(row => row.proname), ['accept_admin_invitation'],
      'the non-login helper role can delete AdminPermission rows only through verified invitation acceptance');
    for (const fn of definerFunctions) {
      assert.equal(fn.prosecdef, true, `${fn.proname} is SECURITY DEFINER`);
      assert.equal(fn.owner, 'rls_context_owner', `${fn.proname} uses the restricted helper owner`);
      assert.ok(Array.isArray(fn.proconfig) && fn.proconfig.some(value => value.startsWith('search_path=')),
        `${fn.proname} has a fixed search_path`);
      assert.equal(fn.public_execute_revoked, true, `${fn.proname} is not executable by PUBLIC`);
    }

    await adminPrisma.$executeRawUnsafe(
      'INSERT INTO public."User" ("id") VALUES ($1), ($2) ON CONFLICT ("id") DO NOTHING',
      userA,
      userB
    );
    await adminPrisma.$executeRawUnsafe(
      'INSERT INTO public."User" ("id","email") VALUES ($1,$2),($3,$4),($5,$6)',
      inviteUser, 'bootstrap@example.test',
      wrongInviteUser, 'wrong@example.test',
      existingInviteUser, 'existing@example.test'
    );
    await adminPrisma.$executeRawUnsafe(
      'INSERT INTO public."AdminAccess" ("id", "userId", "role", "isActive") VALUES ($1, $2, $3, TRUE), ($4, $5, $6, TRUE)',
      'rls-admin-a',
      userA,
      'SUPER_ADMIN',
      'rls-admin-b',
      userB,
      'ADMIN'
    );
    await adminPrisma.$executeRawUnsafe(
      'INSERT INTO public."AdminPushSubscription" ("id","userId","endpoint","p256dh","auth","enabled") VALUES ($1,$2,$3,$4,$5,FALSE),($6,$7,$8,$9,$10,FALSE)',
      'request-self-push-sub-a', userA, 'https://push.example.test/request-self-a', 'request-p256dh-a', 'request-auth-a',
      'request-self-push-sub-b', userB, 'https://push.example.test/request-self-b', 'request-p256dh-b', 'request-auth-b'
    );
    await adminPrisma.$executeRawUnsafe(
      'INSERT INTO public."AdminPushDelivery" ("id","eventKey","userId","endpoint","p256dh","auth","payload","status","attempts","lastError") VALUES ($1,$2,$3,$4,$5,$6,$7::jsonb,$8,$9,$10),($11,$12,$13,$14,$15,$16,$17::jsonb,$18,$19,$20)',
      'request-self-push-delivery-a', 'REQUEST_SELF_STATUS_A', userA, 'https://push.example.test/request-self-a', 'request-p256dh-a', 'request-auth-a', JSON.stringify({ title: 'A private test' }), 'FAILED', 1, 'test failure',
      'request-self-push-delivery-b', 'REQUEST_SELF_STATUS_B', userB, 'https://push.example.test/request-self-b', 'request-p256dh-b', 'request-auth-b', JSON.stringify({ title: 'B private test' }), 'ACCEPTED', 1, null
    );
    await adminPrisma.$executeRawUnsafe(
      'INSERT INTO public."AdminAccess" ("id","userId","role","isActive","grantedByUserId") VALUES ($1,$2,$3,FALSE,$4)',
      'rls-invite-existing-access', existingInviteUser, 'ADMIN', userA
    );
    await adminPrisma.$executeRawUnsafe(
      'INSERT INTO public."AdminPermission" ("id","adminAccessId","permission","grantedByUserId") VALUES ($1,$2,$3,$4)',
      'rls-invite-existing-permission', 'rls-invite-existing-access', 'TENANTS_VIEW', userA
    );
    await adminPrisma.$executeRawUnsafe(
      'INSERT INTO public."AdminPermission" ("id","adminAccessId","permission","grantedByUserId") VALUES ($1,$2,$3,$4),($5,$6,$7,$8),($9,$10,$11,$12),($13,$14,$15,$16)',
      'rls-permission-a', 'rls-admin-a', 'MASTER_OVERVIEW_VIEW', userA,
      'rls-permission-b', 'rls-admin-b', 'TENANTS_VIEW', userA,
      'rls-permission-b-notifications-view', 'rls-admin-b', 'NOTIFICATIONS_VIEW', userA,
      'rls-permission-b-notifications-manage', 'rls-admin-b', 'NOTIFICATIONS_MANAGE', userA
    );
    await adminPrisma.$executeRawUnsafe(
      'INSERT INTO public."AdminPlatformSetting" ("key","value","updatedByUserId") VALUES ($1,$2,$3),($4,$5,$6) ON CONFLICT ("key") DO UPDATE SET "value"=EXCLUDED."value","updatedByUserId"=EXCLUDED."updatedByUserId"',
      'platformName', 'reputetechs.in', userA,
      'platformTagline', 'Platform test tagline', userA
    );
    await adminPrisma.$executeRawUnsafe(
      'INSERT INTO public."AdminAlertAction" ("alertKey","status","assignedToUserId","notes","updatedByUserId") VALUES ($1,$2,$3,$4,$5),($6,$7,$8,$9,$10) ON CONFLICT ("alertKey") DO UPDATE SET "status"=EXCLUDED."status","assignedToUserId"=EXCLUDED."assignedToUserId","notes"=EXCLUDED."notes","updatedByUserId"=EXCLUDED."updatedByUserId"',
      'NEW_BUSINESS:business-1', 'OPEN', userB, 'new business needs review', userA,
      'HISTORICAL_ALERT', 'RESOLVED', null, 'historical actor', existingInviteUser
    );
    await adminPrisma.$executeRawUnsafe(
      'INSERT INTO public."Session" ("id", "userId", "tokenHash", "expiresAt") VALUES ($1, $2, $3, $4), ($5, $6, $7, $8), ($9, $10, $11, $12), ($13,$14,$15,$16)',
      sessionA,
      userA,
      tokenHashA,
      expiresAt,
      sessionB,
      userB,
      tokenHashB,
      expiresAt,
      sessionAdminA,
      userA,
      tokenHashAdminA,
      expiresAt,
      sessionExistingAdmin,
      existingInviteUser,
      tokenHashExistingAdmin,
      expiresAt
    );
    await adminPrisma.$executeRawUnsafe(
      'INSERT INTO private.request_signing_keys ("key_id", "secret", "enabled") VALUES ($1, $2, TRUE), ($3, $4, TRUE), ($5, $6, TRUE), ($7, $8, TRUE), ($9, $10, TRUE), ($11, $12, TRUE), ($13, $14, TRUE), ($15, $16, TRUE), ($17, $18, TRUE) ON CONFLICT ("key_id") DO UPDATE SET "secret" = EXCLUDED."secret", "enabled" = TRUE',
      'rls-test-key',
      secret,
      'rls-trial-worker-key',
      trialWorkerSecret,
      'rls-announcement-worker-key',
      announcementWorkerSecret,
      'rls-public-test-key',
      publicSecret,
      'rls-platform-trial-worker-key',
      platformTrialWorkerSecret,
      'rls-admin-push-worker-key',
      adminPushWorkerSecret,
      'rls-webhook-worker-key',
      webhookWorkerSecret,
      'rls-review-worker-key',
      reviewWorkerSecret,
      'rls-admin-push-enqueue-key',
      adminPushEnqueueSecret
    );
    await adminPrisma.$executeRawUnsafe(
      'INSERT INTO private.worker_identity_keys ("key_id", "worker_name", "allowed_scopes", "enabled") VALUES ($1, $2, $3::TEXT[], TRUE), ($4, $5, $6::TEXT[], TRUE), ($7, $8, $9::TEXT[], TRUE), ($10, $11, $12::TEXT[], TRUE), ($13, $14, $15::TEXT[], TRUE), ($16, $17, $18::TEXT[], TRUE), ($19, $20, $21::TEXT[], TRUE) ON CONFLICT ("key_id") DO UPDATE SET "worker_name" = EXCLUDED."worker_name", "allowed_scopes" = EXCLUDED."allowed_scopes", "enabled" = TRUE',
      'rls-trial-worker-key',
      'trial_reminder',
      ['TrialReminderDelivery'],
      'rls-announcement-worker-key',
      'announcement_publisher',
      ['AdminAnnouncement'],
      'rls-platform-trial-worker-key',
      'platform_trial_alert',
      ['PlatformTrialAlertScan'],
      'rls-admin-push-worker-key',
      'admin_push_delivery',
      ['AdminPushDelivery', 'AdminPushSubscriptionCleanup'],
      'rls-webhook-worker-key',
      'admin_webhook',
      ['AdminWebhookDelivery'],
      'rls-review-worker-key',
      'review_sync',
      ['ReviewSync'],
      'rls-admin-push-enqueue-key',
      'admin_push_enqueue',
      ['AdminPushEnqueue']
    );
    const invalidWorkerKey = 'rls-invalid-worker-key-' + randomUUID();
    await adminPrisma.$executeRawUnsafe(
      'INSERT INTO private.request_signing_keys ("key_id", "secret", "enabled") VALUES ($1, $2, TRUE)',
      invalidWorkerKey,
      randomBytes(32).toString('hex')
    );
    await assert.rejects(
      adminPrisma.$executeRawUnsafe(
        'INSERT INTO private.worker_identity_keys ("key_id", "worker_name", "allowed_scopes", "enabled") VALUES ($1, $2, ARRAY[NULL]::TEXT[], TRUE)',
        invalidWorkerKey,
        'invalid_worker'
      ),
      /check constraint|P2010/i,
      'worker scope allowlists cannot contain NULL entries'
    );
    await adminPrisma.$executeRawUnsafe(
      'DELETE FROM private.request_signing_keys WHERE "key_id" = $1',
      invalidWorkerKey
    );

    await adminPrisma.$executeRawUnsafe(
      'INSERT INTO public.rls_test_resource ("id", "owner_user_id", "body") VALUES ($1, $2, $3), ($4, $5, $6)',
      'resource-a', userA, 'private A data',
      'resource-b', userB, 'private B data'
    );
    await adminPrisma.$executeRawUnsafe(
      'INSERT INTO public.rls_test_worker_resource ("id", "worker_name", "body") VALUES ($1, $2, $3), ($4, $5, $6)',
      'trial-reminder-row', 'trial_reminder', 'trial queue data',
      'announcement-row', 'announcement_publisher', 'announcement queue data'
    );
    await adminPrisma.$executeRawUnsafe(
      'INSERT INTO public.rls_test_announcement_resource ("id", "worker_name", "body") VALUES ($1, $2, $3)',
      'announcement-publisher-row', 'announcement_publisher', 'announcement queue data'
    );
    await adminPrisma.$executeRawUnsafe(
      'INSERT INTO public.rls_test_platform_trial_resource ("id", "worker_name", "body") VALUES ($1, $2, $3)',
      'platform-trial-row', 'platform_trial_alert', 'platform trial scan data'
    );
    await adminPrisma.$executeRawUnsafe(
      'INSERT INTO public.rls_test_admin_push_delivery_resource ("id", "worker_name", "userId", "endpoint", "p256dh", "auth", "payload", "status", "attempts") VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9), ($10, $11, $12, $13, $14, $15, $16, $17, $18)',
      'admin-push-delivery-row', 'admin_push_delivery', 'admin-user-a', 'https://push.example.test/endpoint', 'p256dh-a', 'auth-a', 'push delivery payload', 'PENDING', 0,
      'platform-push-delivery-row', 'platform_trial_alert', 'platform-user-a', 'https://push.example.test/platform', 'p256dh-p', 'auth-p', 'foreign push payload', 'PENDING', 0
    );
    await adminPrisma.$executeRawUnsafe(
      'INSERT INTO public."AdminPushDelivery" ("id","eventKey","userId","endpoint","p256dh","auth","payload","status","attempts") VALUES ($1,$2,$3,$4,$5,$6,$7::jsonb,$8,$9)',
      'actual-admin-push-delivery', 'actual-push-event', 'admin-user-a',
      'https://push.example.test/actual-expired', 'actual-p256dh', 'actual-auth',
      JSON.stringify({ title: 'Actual push fixture' }), 'PENDING', 0
    );
    await adminPrisma.$executeRawUnsafe(
      'INSERT INTO public."AdminPushSubscription" ("id","userId","endpoint","p256dh","auth","enabled") VALUES ($1,$2,$3,$4,$5,TRUE), ($6,$7,$8,$9,$10,TRUE)',
      'actual-admin-push-subscription', 'admin-user-a', 'https://push.example.test/actual-expired', 'actual-p256dh', 'actual-auth',
      'actual-unrelated-subscription', 'admin-user-b', 'https://push.example.test/unrelated', 'other-p256dh', 'other-auth'
    );
    await adminPrisma.$executeRawUnsafe(
      'INSERT INTO public."User" ("id") VALUES ($1),($2),($3) ON CONFLICT ("id") DO NOTHING',
      'push-enqueue-user-a', 'push-enqueue-user-b', 'push-enqueue-user-inactive'
    );
    await adminPrisma.$executeRawUnsafe(
      'INSERT INTO public."AdminAccess" ("id","userId","role","isActive") VALUES ($1,$2,$3,TRUE),($4,$5,$6,TRUE),($7,$8,$9,FALSE)',
      'push-enqueue-admin-a', 'push-enqueue-user-a', 'ADMIN',
      'push-enqueue-admin-b', 'push-enqueue-user-b', 'SUPER_ADMIN',
      'push-enqueue-admin-inactive', 'push-enqueue-user-inactive', 'ADMIN'
    );
    await adminPrisma.$executeRawUnsafe(
      'INSERT INTO public."AdminPushSubscription" ("id","userId","endpoint","p256dh","auth","enabled") VALUES ($1,$2,$3,$4,$5,TRUE),($6,$7,$8,$9,$10,TRUE),($11,$12,$13,$14,$15,FALSE),($16,$17,$18,$19,$20,TRUE)',
      'push-enqueue-sub-a', 'push-enqueue-user-a', 'https://push.example.test/enqueue-a', 'enqueue-p256dh-a', 'enqueue-auth-a',
      'push-enqueue-sub-b', 'push-enqueue-user-b', 'https://push.example.test/enqueue-b', 'enqueue-p256dh-b', 'enqueue-auth-b',
      'push-enqueue-sub-disabled', 'push-enqueue-user-a', 'https://push.example.test/enqueue-disabled', 'enqueue-p256dh-disabled', 'enqueue-auth-disabled',
      'push-enqueue-sub-inactive', 'push-enqueue-user-inactive', 'https://push.example.test/enqueue-inactive', 'enqueue-p256dh-inactive', 'enqueue-auth-inactive'
    );
    await adminPrisma.$executeRawUnsafe(
      'INSERT INTO public."User" ("id") VALUES ($1)',
      'review-owner-a'
    );
    await adminPrisma.$executeRawUnsafe(
      'INSERT INTO public."Business" ("id") VALUES ($1)',
      'review-business-a'
    );
    await adminPrisma.$executeRawUnsafe(
      'INSERT INTO public."BusinessMember" ("id","userId","businessId","role","permissions") VALUES ($1,$2,$3,$4,$5::jsonb)',
      'review-member-a', 'review-owner-a', 'review-business-a', 'OWNER', '{}'
    );
    const ownerKeepSessionHash = 'c'.repeat(64);
    const ownerRevokeSessionHash = 'd'.repeat(64);
    await adminPrisma.$executeRawUnsafe(
      'INSERT INTO public."Session" ("id","userId","tokenHash","expiresAt") VALUES ($1,$2,$3,$4),($5,$6,$7,$8)',
      'review-owner-session-keep', 'review-owner-a', ownerKeepSessionHash, new Date(Date.now() + 86400000),
      'review-owner-session-revoke', 'review-owner-a', ownerRevokeSessionHash, new Date(Date.now() + 86400000)
    );
    await adminPrisma.$executeRawUnsafe(
      'INSERT INTO public."User" ("id") VALUES ($1)',
      'review-staff-a'
    );
    await adminPrisma.$executeRawUnsafe(
      'INSERT INTO public."BusinessMember" ("id","userId","businessId","role","permissions") VALUES ($1,$2,$3,$4,$5::jsonb)',
      'review-member-staff', 'review-staff-a', 'review-business-a', 'STAFF', '{}'
    );
    await adminPrisma.$executeRawUnsafe(
      'INSERT INTO public."Subscription" ("id","businessId","status","trialEndsAt") VALUES ($1,$2,$3,$4)',
      'trial-subscription-review-business', 'review-business-a', 'TRIAL', new Date(Date.now() + 2 * 86400_000)
    );
    await adminPrisma.$executeRawUnsafe(
      'INSERT INTO public."Business" ("id","name","type") VALUES ($1,$2,$3),($4,$5,$6),($7,$8,$9)',
      'platform-trial-business-a', 'Cafe Trial Soon', 'CAFE',
      'platform-trial-business-b', 'Cafe Trial Later', 'CAFE',
      'platform-trial-business-c', 'Cafe Active', 'CAFE'
    );
    await adminPrisma.$executeRawUnsafe(
      'INSERT INTO public."User" ("id","passwordHash") VALUES ($1,$2)',
      'review-owner-b', 'e'.repeat(32) + ':' + 'f'.repeat(128)
    );
    await adminPrisma.$executeRawUnsafe(
      'INSERT INTO public."BusinessMember" ("id","userId","businessId","role","permissions") VALUES ($1,$2,$3,$4,$5::jsonb)',
      'review-member-b-owner', 'review-owner-b', 'platform-trial-business-a', 'OWNER', '{}'
    );
    await adminPrisma.$executeRawUnsafe(
      'INSERT INTO public."Session" ("id","userId","tokenHash","expiresAt") VALUES ($1,$2,$3,$4)',
      'review-owner-b-session', 'review-owner-b', 'f'.repeat(64), new Date(Date.now() + 86400000)
    );
    await adminPrisma.$executeRawUnsafe(
      'INSERT INTO public."Subscription" ("id","businessId","status","trialEndsAt") VALUES ($1,$2,$3,$4),($5,$6,$7,$8),($9,$10,$11,$12)',
      'platform-trial-sub-a', 'platform-trial-business-a', 'TRIAL', new Date(Date.now() + 12 * 3600_000),
      'platform-trial-sub-b', 'platform-trial-business-b', 'TRIAL', new Date(Date.now() + 72 * 3600_000),
      'platform-trial-sub-c', 'platform-trial-business-c', 'ACTIVE', new Date(Date.now() + 12 * 3600_000)
    );
    await adminPrisma.$executeRawUnsafe(
      'UPDATE public."Business" SET "type" = $1 WHERE "id" = $2',
      'RESTAURANT', 'review-business-a'
    );
    await adminPrisma.$executeRawUnsafe(
      'UPDATE public."Business" SET "name" = $1, "slug" = $2, "isOpen" = TRUE, "adminFeatureFlags" = $3::jsonb WHERE "id" = $4',
      'Review Business A', 'review-business-a', JSON.stringify({ AI: true, QR: false }), 'review-business-a'
    );
    await adminPrisma.$executeRawUnsafe(
      'UPDATE public."User" SET "name" = $1, "email" = $2 WHERE "id" = $3',
      'Review Owner', 'review-owner@example.test', 'review-owner-a'
    );
    await adminPrisma.$executeRawUnsafe(
      'UPDATE public."Subscription" SET "plan" = $1, "status" = $2, "monthlyPrice" = $3, "billingInterval" = $4, "currentPeriodEnd" = $5, "trialEndsAt" = $6 WHERE "businessId" = $7',
      'Growth Pro', 'TRIAL', 999, 'MONTH', new Date(Date.now() + 30 * 86400_000), new Date(Date.now() + 2 * 86400_000), 'review-business-a'
    );
    await adminPrisma.$executeRawUnsafe(
      'INSERT INTO public."PlanRequest" ("id","businessId","isCustom","status") VALUES ($1,$2,TRUE,$3)',
      'review-plan-request-a', 'review-business-a', 'PUBLISHED'
    );
    await adminPrisma.$executeRawUnsafe(
      'INSERT INTO public."PlanRequest" ("id","businessId","isCustom","status") VALUES ($1,$2,FALSE,$3)',
      'admin-overview-pending-request', 'platform-trial-business-a', 'PENDING'
    );
    await adminPrisma.$executeRawUnsafe(
      'INSERT INTO public."BusinessDetails" ("business_id","address") VALUES ($1,$2) ON CONFLICT ("business_id") DO UPDATE SET "address"=EXCLUDED."address"',
      'review-business-a', '42 Security Test Road'
    );
    await adminPrisma.$executeRawUnsafe(
      'UPDATE public."Location" SET "address"=$1 WHERE "id"=$2',
      'Fallback Review Address', 'review-location-a'
    );
    await adminPrisma.$executeRawUnsafe(
      'INSERT INTO public."Customer" ("id","businessId","name","phone","email","lastInteractionAt") VALUES ($1,$2,$3,$4,$5,CURRENT_TIMESTAMP),($6,$7,$8,$9,$10,CURRENT_TIMESTAMP)',
      'rls-detail-customer-a', 'review-business-a', 'Tenant A Customer', '+910000000001', 'tenant-a-customer@example.test',
      'rls-detail-customer-b', 'platform-trial-business-a', 'Tenant B Customer', '+910000000002', 'tenant-b-customer@example.test'
    );
    await adminPrisma.$executeRawUnsafe(
      'INSERT INTO public."Order" ("id","businessId","orderNumber","customerId","customerName","customerPhone","total","status","paymentStatus") VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9),($10,$11,$12,$13,$14,$15,$16,$17,$18),($19,$20,$21,$22,$23,$24,$25,$26,$27)',
      'rls-detail-order-paid', 'review-business-a', 'RLS-DETAIL-PAID', 'rls-detail-customer-a', 'Tenant A Customer', '+910000000001', 250, 'COMPLETED', 'PAID',
      'rls-detail-order-unpaid', 'review-business-a', 'RLS-DETAIL-UNPAID', 'rls-detail-customer-a', 'Tenant A Customer', '+910000000001', 100, 'PENDING', 'UNPAID',
      'rls-detail-order-other', 'platform-trial-business-a', 'RLS-DETAIL-OTHER', 'rls-detail-customer-b', 'Tenant B Customer', '+910000000002', 999, 'COMPLETED', 'PAID'
    );
    await adminPrisma.$executeRawUnsafe(
      'INSERT INTO public."CustomerInteraction" ("id","customerId","type","channel") VALUES ($1,$2,$3,$4)',
      'rls-detail-interaction-a', 'rls-detail-customer-a', 'REVIEW_SUBMITTED', 'WEB'
    );
    await adminPrisma.$executeRawUnsafe(
      'UPDATE public."PlanRequest" SET "planCode"=$1,"planName"=$2,"price"=$3,"billingInterval"=$4,"paymentStatus"=$5 WHERE "id"=$6',
      'GROWTH', 'Growth Pro', 999, 'MONTH', 'PAID', 'review-plan-request-a'
    );
    await adminPrisma.$executeRawUnsafe(
      'UPDATE public."PlanRequest" SET "status"=$1,"approvedAt"=CURRENT_TIMESTAMP WHERE "id"=$2',
      'APPROVED', 'review-plan-request-a'
    );
    await adminPrisma.$executeRawUnsafe(
      'INSERT INTO public."PlanCatalog" ("id","code","name","price","billingInterval","description","features","active","updatedAt") VALUES ($1,$2,$3,$4,$5,$6,$7::jsonb,TRUE,CURRENT_TIMESTAMP)',
      'rls-plan-catalog-test', 'RLS-TEST', 'RLS Test Plan', 123, 'MONTH', 'Disposable RLS test plan', JSON.stringify({ AI: true, QR: false })
    );
    await adminPrisma.$executeRawUnsafe(
      'INSERT INTO public."AdminAnnouncement" ("id","title","message","audience","businessIds","status","publishAt","expiresAt") VALUES ($1,$2,$3,$4,$5::jsonb,$6,$7,$8)',
      'actual-announcement-a', 'Scheduled notice', 'Maintenance notice', 'ALL', '[]', 'SCHEDULED',
      new Date(Date.now() - 60_000), new Date(Date.now() + 86400_000)
    );
    await adminPrisma.$executeRawUnsafe(
      'INSERT INTO public."Notification" ("id","userId","businessId","type","title","message") VALUES ($1,$2,$3,$4,$5,$6), ($7,$8,$9,$10,$11,$12)',
      'announcement-existing', 'review-owner-a', 'review-business-a', 'ANNOUNCEMENT:actual-announcement-a', 'Scheduled notice', 'Maintenance notice',
      'announcement-unrelated', 'review-owner-a', 'review-business-a', 'TRIAL_REMINDER', 'Trial reminder', 'Not an announcement'
    );
    await adminPrisma.$executeRawUnsafe(
      'INSERT INTO public."GoogleConnection" ("id","userId","businessId","googleAccountId","accessTokenEnc","refreshTokenEnc","expiresAt","scope") VALUES ($1,$2,$3,$4,$5,$6,$7,$8), ($9,$10,$11,$12,$13,$14,$15,$16)',
      'review-connection-a', 'review-owner-a', 'review-business-a', 'google-account-a',
      'encrypted-access-a', 'encrypted-refresh-a', new Date(Date.now() + 3600_000), 'reviews',
      'review-connection-user-level', 'review-owner-a', null, 'google-account-a',
      'encrypted-user-access', 'encrypted-user-refresh', new Date(Date.now() + 3600_000), 'reviews'
    );
    await adminPrisma.$executeRawUnsafe(
      'INSERT INTO public."Location" ("id","businessId","name","googleLocationId","googleAccountId") VALUES ($1,$2,$3,$4,$5), ($6,$7,$8,$9,$10)',
      'review-location-a', 'review-business-a', 'Cafe A', 'google-location-a', 'google-account-a',
      'review-location-unlinked', 'review-business-a', 'Cafe A - not linked', null, null
    );
    await adminPrisma.$executeRawUnsafe(
      'INSERT INTO public."Review" ("id","businessId","locationId","googleReviewId","authorName","rating","text","source") VALUES ($1,$2,$3,$4,$5,$6,$7,$8)',
      'review-existing-a', 'review-business-a', 'review-location-a', 'google-review-existing',
      'Guest A', 5, 'Existing review', 'GOOGLE'
    );
    await adminPrisma.$executeRawUnsafe(
      'INSERT INTO public."AdminWebhookEndpoint" ("id","url","secret","enabled","lastEventAt") VALUES ($1,$2,$3,TRUE,$4)',
      'actual-webhook-endpoint', 'https://hooks.example.test/repute', 'webhook-test-secret', new Date(Date.now() - 60_000)
    );
    await adminPrisma.$executeRawUnsafe(
      'INSERT INTO public."AuditLog" ("id","actorUserId","action","entity","entityId","metadata") VALUES ($1,$2,$3,$4,$5,$6::jsonb)',
      'actual-webhook-audit', 'admin-user-a', 'ADMIN_CHANGED', 'AdminAccess', 'admin-user-a', JSON.stringify({ changed: 'role' })
    );
    await adminPrisma.$executeRawUnsafe(
      'INSERT INTO public."AdminWebhookEndpoint" ("id","url","secret","enabled","lastEventAt") VALUES ($1,$2,$3,FALSE,$4)',
      'disabled-webhook-endpoint', 'https://hooks.example.test/disabled', 'disabled-webhook-secret', new Date(Date.now() - 60_000)
    );
    await adminPrisma.$executeRawUnsafe(
      'UPDATE public."AdminWebhookEndpoint" SET "createdAt" = CURRENT_TIMESTAMP - INTERVAL \'1 day\' WHERE "id" = $1',
      'disabled-webhook-endpoint'
    );
    await adminPrisma.$executeRawUnsafe(
      'INSERT INTO public."AdminWebhookDelivery" ("id","endpointId","auditId","eventType","payload","status","attempts","nextAttemptAt") VALUES ($1,$2,$3,$4,$5::jsonb,$6,$7,CURRENT_TIMESTAMP)',
      'actual-webhook-delivery', 'actual-webhook-endpoint', 'actual-webhook-audit', 'ADMIN_CHANGED',
      JSON.stringify({ event: 'ADMIN_CHANGED', id: 'actual-webhook-audit' }), 'PENDING', 0
    );
    await adminPrisma.$executeRawUnsafe(
      'INSERT INTO public."AdminWebhookDelivery" ("id","endpointId","auditId","eventType","payload","status","attempts","nextAttemptAt") VALUES ($1,$2,$3,$4,$5::jsonb,$6,$7,CURRENT_TIMESTAMP)',
      'disabled-webhook-delivery', 'disabled-webhook-endpoint', 'actual-webhook-audit', 'ADMIN_CHANGED',
      JSON.stringify({ event: 'ADMIN_CHANGED', id: 'actual-webhook-audit' }), 'PENDING', 0
    );
    await adminPrisma.$executeRawUnsafe(
      'INSERT INTO public.rls_test_webhook_delivery_claim ("id", "worker_name", "status", "attempts") VALUES ($1, $2, $3, $4)',
      'webhook-delivery-claim', 'admin_webhook', 'PENDING', 0
    );
    await adminPrisma.$executeRawUnsafe(
      'INSERT INTO public.rls_test_admin_push_subscription_resource ("id", "endpoint") VALUES ($1, $2), ($3, $4)',
      'admin-push-subscription-row', 'https://push.example.test/endpoint',
      'platform-subscription-row', 'https://push.example.test/platform'
    );
    await adminPrisma.$executeRawUnsafe(
      'INSERT INTO public.rls_test_public_qr ("id", "business_id", "active", "scan_count") VALUES ($1, $2, TRUE, 0), ($3, $4, TRUE, 0), ($5, $6, FALSE, 0)',
      'qr-public-a', 'business-a',
      'qr-public-b', 'business-b',
      'qr-public-disabled', 'business-a'
    );
    const customerPhoneHash = 'a'.repeat(64);
    const publicOrderId = 'order-public-a';
    const publicInteractionId = 'interaction-public-a';
    await adminPrisma.$executeRawUnsafe(
      'INSERT INTO public.rls_test_public_customer ("id", "business_id", "phone_hash") VALUES ($1, $2, $3), ($4, $5, $6), ($7, $8, $9)',
      'customer-phone-match', 'business-a', customerPhoneHash,
      'customer-other-phone', 'business-a', 'b'.repeat(64),
      'customer-other-business', 'business-b', customerPhoneHash
    );
    await adminPrisma.$executeRawUnsafe(
      'INSERT INTO public.rls_test_public_menu ("id", "business_id", "is_published") VALUES ($1, $2, TRUE), ($3, $4, TRUE), ($5, $6, TRUE), ($7, $8, FALSE)',
      'menu-public-a', 'business-a',
      'menu-public-a-secondary', 'business-a',
      'menu-public-b', 'business-b',
      'menu-unpublished-a', 'business-a'
    );
    await adminPrisma.$executeRawUnsafe(
      'INSERT INTO public.rls_test_public_menu_item ("id", "menu_id", "available") VALUES ($1, $2, TRUE), ($3, $4, TRUE), ($5, $6, TRUE), ($7, $8, FALSE)',
      'item-public-a', 'menu-public-a',
      'item-public-a-secondary', 'menu-public-a-secondary',
      'item-public-b', 'menu-public-b',
      'item-unavailable-a', 'menu-public-a'
    );
    await adminPrisma.$executeRawUnsafe(
      'INSERT INTO public."AdminInvitation" ("id", "email", "name", "tokenHash", "status", "invitedByUserId", "expiresAt") VALUES ($1, $2, $3, $4, $5, $6, $7), ($8, $9, $10, $11, $12, $13, $14), ($15, $16, $17, $18, $19, $20, $21), ($22,$23,$24,$25,$26,$27,$28), ($29,$30,$31,$32,$33,$34,$35)',
      'invite-valid', 'valid@example.test', 'Valid Invite', invitationTokenHash, 'PENDING', userA, new Date(Date.now() + 3600000),
      'invite-expired', 'expired@example.test', 'Expired Invite', expiredInvitationTokenHash, 'PENDING', userA, new Date(Date.now() - 60000),
      'invite-accepted', 'accepted@example.test', 'Accepted Invite', acceptedInvitationTokenHash, 'ACCEPTED', userA, new Date(Date.now() + 3600000),
      'invite-existing', 'existing@example.test', 'Existing Invite', existingInvitationTokenHash, 'PENDING', userA, new Date(Date.now() + 3600000),
      'invite-bootstrap', 'bootstrap@example.test', 'Bootstrap Invite', bootstrapInvitationTokenHash, 'PENDING', userA, new Date(Date.now() + 3600000)
    );

    const lookupA = await lookupSessionIdentity(tokenHashA);
    const lookupB = await lookupSessionIdentity(tokenHashB);
    const lookupAdminA = await lookupSessionIdentity(tokenHashAdminA);
    const lookupExistingAdmin = await lookupSessionIdentity(tokenHashExistingAdmin);
    assert.equal(lookupA?.user_id, userA, 'restricted bootstrap function resolves the first session');
    assert.equal(lookupA?.session_id, sessionA);
    assert.equal(lookupB?.user_id, userB, 'restricted bootstrap function resolves the second session');
    assert.equal(lookupAdminA?.user_id, userA, 'a separate Admin session resolves to the same user');
    assert.equal(lookupAdminA?.session_id, sessionAdminA);
    assert.equal(lookupExistingAdmin?.user_id, existingInviteUser, 'inactive Admin session still resolves its user identity');
    assert.equal(lookupExistingAdmin?.session_id, sessionExistingAdmin);
    assert.equal(await lookupSessionIdentity('not-a-session-token-hash'), null, 'unknown session hashes do not resolve');

    const now = Math.floor(Date.now() / 1000);
    const validA = signAssertion(makeClaims({ userId: lookupA.user_id, sessionIds: [lookupA.session_id, lookupAdminA.session_id], now }), secret);
    const validB = signAssertion(makeClaims({ userId: lookupB.user_id, sessionIds: [lookupB.session_id], now }), secret);
    const validInactiveAdmin = signAssertion(makeClaims({
      userId: lookupExistingAdmin.user_id,
      sessionIds: [lookupExistingAdmin.session_id],
      now
    }), secret);

    const inactiveAdminPermissionCheck = await requestDbContext.run({ assertion: validInactiveAdmin }, () =>
      scopedPrisma.$queryRawUnsafe(
        "SELECT private.current_admin_role() AS role, private.current_admin_has_permission($1) AS allowed",
        'TENANTS_VIEW'
      )
    );
    assert.deepEqual(inactiveAdminPermissionCheck, [{ role: null, allowed: false }],
      'a signed but deactivated Admin has no current role or permission');

    const superAdminPermissionCheck = await requestDbContext.run({ assertion: validA }, () =>
      scopedPrisma.$queryRawUnsafe(
        "SELECT private.current_admin_has_permission($1) AS tenants_view, private.current_admin_has_permission($2) AS dangerous_actions",
        'TENANTS_VIEW', 'DANGEROUS_ACTIONS_MANAGE'
      )
    );
    assert.deepEqual(superAdminPermissionCheck, [{
      tenants_view: true,
      dangerous_actions: true
    }], 'active Super Admin receives all permission checks');

    const delegatedAdminPermissionCheck = await requestDbContext.run({ assertion: validB }, () =>
      scopedPrisma.$queryRawUnsafe(
        "SELECT private.current_admin_has_permission($1) AS tenants_view, private.current_admin_has_permission($2) AS overview, private.current_admin_has_permission($3) AS unknown",
        'TENANTS_VIEW', 'MASTER_OVERVIEW_VIEW', 'NOT_A_PERMISSION'
      )
    );
    assert.deepEqual(delegatedAdminPermissionCheck, [{
      tenants_view: true,
      overview: false,
      unknown: false
    }], 'ordinary Admin receives only explicitly granted permission checks');

    const permissionCheckWithoutIdentity = await scopedPrisma.$queryRawUnsafe(
      "SELECT private.current_admin_has_permission($1) AS allowed",
      'TENANTS_VIEW'
    );
    assert.deepEqual(permissionCheckWithoutIdentity, [{ allowed: false }],
      'no signed Admin request identity grants no permission');

    const superAdminPlatformSettings = await requestDbContext.run({ assertion: validA }, () =>
      scopedPrisma.$queryRawUnsafe(
        'SELECT "key","value" FROM public."AdminPlatformSetting" ORDER BY "key"'
      )
    );
    assert.deepEqual(superAdminPlatformSettings, [
      { key: 'platformName', value: 'reputetechs.in' },
      { key: 'platformTagline', value: 'Platform test tagline' }
    ], 'Super Admin can read platform settings');

    const delegatedAdminPlatformSettings = await requestDbContext.run({ assertion: validB }, () =>
      scopedPrisma.$queryRawUnsafe(
        'SELECT "key","value" FROM public."AdminPlatformSetting" ORDER BY "key"'
      )
    );
    assert.deepEqual(delegatedAdminPlatformSettings, [],
      'ordinary Admin without the Super Admin-only settings permission cannot read platform settings');

    await assert.rejects(
      requestDbContext.run({ assertion: validB }, () =>
        scopedPrisma.$executeRawUnsafe(
          'INSERT INTO public."AdminPlatformSetting" ("key","value","updatedByUserId") VALUES ($1,$2,$3)',
          'unauthorizedSetting', 'not allowed', userB
        )
      ),
      /permission denied|row-level security|not authorized|P2010/i,
      'ordinary Admin cannot insert platform settings directly'
    );
    await assert.rejects(
      requestDbContext.run({ assertion: validB }, () =>
        scopedPrisma.$queryRawUnsafe(
          'SELECT private.set_admin_platform_setting($1,$2)',
          'platformName', 'unauthorized change'
        )
      ),
      /permission denied|permission required|not authorized|P2010/i,
      'ordinary Admin cannot invoke the restricted platform settings writer'
    );

    await requestDbContext.run({ assertion: validA }, () =>
      scopedPrisma.$queryRawUnsafe(
        'SELECT private.set_admin_platform_setting($1,$2)',
        'platformTagline', 'Updated by Super Admin'
      )
    );
    await assert.rejects(
      requestDbContext.run({ assertion: validA }, () =>
        scopedPrisma.$queryRawUnsafe(
          'SELECT private.set_admin_platform_setting($1,$2)',
          'unexpectedKey', 'not allowed'
        )
      ),
      /unsupported platform setting|22023|P2010/i,
      'platform settings helper rejects keys outside the allowlist'
    );
    const updatedPlatformSetting = await requestDbContext.run({ assertion: validA }, () =>
      scopedPrisma.$queryRawUnsafe(
        'SELECT "value" FROM public."AdminPlatformSetting" WHERE "key"=$1',
        'platformTagline'
      )
    );
    assert.deepEqual(updatedPlatformSetting, [{ value: 'Updated by Super Admin' }],
      'Super Admin can update platform settings through the guarded upsert');
    const platformSettingsSummary = await requestDbContext.run({ assertion: validA }, () =>
      scopedPrisma.$queryRawUnsafe('SELECT * FROM private.get_admin_platform_settings()')
    );
    assert.deepEqual(platformSettingsSummary.map(row => row.key).sort(), ['platformName','platformTagline'],
      'Super Admin can read only the allowlisted platform settings through the summary helper');
    assert.equal(platformSettingsSummary.find(row => row.key === 'platformName')?.value, 'reputetechs.in');
    await assert.rejects(
      requestDbContext.run({ assertion: validB }, () =>
        scopedPrisma.$queryRawUnsafe('SELECT * FROM private.get_admin_platform_settings()')
      ),
      /platform settings permission required|permission denied|42501/i,
      'ordinary Admin without platform settings permission cannot read the settings summary'
    );

    await requestDbContext.run({ assertion: validA }, () =>
      scopedPrisma.$executeRawUnsafe(
        'INSERT INTO public."AuditLog" ("id","actorUserId","action","entity","entityId","metadata") VALUES ($1,$2,$3,$4,$5,$6::jsonb)',
        'platform-settings-audit-a', userA, 'PLATFORM_SETTINGS_UPDATED',
        'AdminPlatformSetting', 'platform', JSON.stringify({ keys: ['platformTagline'] })
      )
    );
    await assert.rejects(
      requestDbContext.run({ assertion: validB }, () =>
        scopedPrisma.$executeRawUnsafe(
          'INSERT INTO public."AuditLog" ("id","actorUserId","action","entity","entityId","metadata") VALUES ($1,$2,$3,$4,$5,$6::jsonb)',
          'platform-settings-audit-b', userB, 'PLATFORM_SETTINGS_UPDATED',
          'AdminPlatformSetting', 'platform', JSON.stringify({ keys: ['platformTagline'] })
        )
      ),
      /row-level security|not authorized|P2010/i,
      'ordinary Admin cannot forge platform settings audit events'
    );
    await assert.rejects(
      requestDbContext.run({ assertion: validA }, () =>
        scopedPrisma.$executeRawUnsafe(
          'INSERT INTO public."AuditLog" ("id","actorUserId","action","entity","entityId","metadata") VALUES ($1,$2,$3,$4,$5,$6::jsonb)',
          'platform-settings-audit-forged', userA, 'OTHER_ACTION',
          'OtherEntity', 'other', JSON.stringify({})
        )
      ),
      /row-level security|not authorized|P2010/i,
      'Super Admin platform settings audit scope cannot be reused for unrelated audit events'
    );
    await adminPrisma.$executeRawUnsafe(
      'DELETE FROM public."AuditLog" WHERE "id"=$1',
      'platform-settings-audit-a'
    );


    const alertActionRows = await requestDbContext.run({ assertion: validB }, () =>
      scopedPrisma.$queryRawUnsafe(
        'SELECT "alertKey","status","assignedToUserId","notes","updatedByUserId" FROM public."AdminAlertAction" ORDER BY "alertKey"'
      )
    );
    assert.equal(alertActionRows.length, 2,
      'Admin with tenant or notification view permission can read alert action state');
    assert.ok(alertActionRows.some(row => row.alertKey === 'NEW_BUSINESS:business-1'));
    const scopedAlertActions = await requestDbContext.run({ assertion: validB }, () =>
      scopedPrisma.$queryRawUnsafe('SELECT * FROM private.get_admin_alert_actions()')
    );
    assert.equal(scopedAlertActions.length, 2,
      'notification viewer can read alert actions through the permission-scoped summary');
    assert.ok(scopedAlertActions.every(row => typeof row.updatedBy === 'string'));
    assert.ok(scopedAlertActions.some(row => row.alertKey === 'NEW_BUSINESS:business-1'));
    await assert.rejects(
      requestDbContext.run({ assertion: validInactiveAdmin }, () =>
        scopedPrisma.$queryRawUnsafe('SELECT * FROM private.get_admin_alert_actions()')
      ),
      /notification view permission required|permission denied|42501/i,
      'inactive Admin cannot read alert action summaries');

    const alertUserNames = await requestDbContext.run({ assertion: validB }, () =>
      scopedPrisma.$queryRawUnsafe('SELECT * FROM private.get_admin_alert_user_names()')
    );
    const alertUserIds = alertUserNames.map(row => row.id).sort();
    assert.deepEqual(alertUserIds, [existingInviteUser, userA, userB, 'push-enqueue-user-a', 'push-enqueue-user-b'].sort(),
      'alert roster helper returns active Admins and historical alert actors only');
    assert.equal(alertUserNames.find(row => row.id === userA).isActiveAdmin, true);
    assert.equal(alertUserNames.find(row => row.id === userB).isActiveAdmin, true);
    assert.equal(alertUserNames.find(row => row.id === existingInviteUser).isActiveAdmin, false);

    const invalidAlertAssignee = await requestDbContext.run({ assertion: validB }, () =>
      scopedPrisma.$queryRawUnsafe(
        'SELECT private.upsert_admin_alert_action($1,$2,$3,$4) AS "ok"',
        'INVALID_ASSIGNEE_ALERT', 'OPEN', existingInviteUser, 'inactive assignee'
      )
    );
    assert.deepEqual(invalidAlertAssignee, [{ ok: false }],
      'alert write helper refuses assignment to an inactive Admin');

    await assert.rejects(
      requestDbContext.run({ assertion: validB }, () =>
        scopedPrisma.$executeRawUnsafe(
          'INSERT INTO public."AdminAlertAction" ("alertKey","status","assignedToUserId","notes","updatedByUserId") VALUES ($1,$2,$3,$4,$5)',
          'DIRECT_ALERT_INSERT', 'OPEN', userA, 'must use helper', userB
        )
      ),
      /permission denied|not authorized|P2010/i,
      'runtime cannot write alert action rows directly'
    );
    const upsertAlertAction = await requestDbContext.run({ assertion: validB }, () =>
      scopedPrisma.$queryRawUnsafe(
        'SELECT private.upsert_admin_alert_action($1,$2,$3,$4) AS "ok"',
        'NEW_BUSINESS:business-1', 'ACKNOWLEDGED', userA, 'review started'
      )
    );
    assert.deepEqual(upsertAlertAction, [{ ok: true }],
      'notification manager can update alert state through the restricted helper');
    const updatedAlertAction = await requestDbContext.run({ assertion: validB }, () =>
      scopedPrisma.$queryRawUnsafe(
        'SELECT "status","assignedToUserId","updatedByUserId" FROM public."AdminAlertAction" WHERE "alertKey"=$1',
        'NEW_BUSINESS:business-1'
      )
    );
    assert.deepEqual(updatedAlertAction, [{
      status: 'ACKNOWLEDGED',
      assignedToUserId: userA,
      updatedByUserId: userB
    }], 'notification manager can update alert state while actor is the signed Admin');

    await requestDbContext.run({ assertion: validB }, () =>
      scopedPrisma.$executeRawUnsafe(
        'INSERT INTO public."AuditLog" ("id","actorUserId","action","entity","entityId","metadata") VALUES ($1,$2,$3,$4,$5,$6::jsonb)',
        'admin-alert-action-audit-b', userB, 'ADMIN_ALERT_HANDLING_UPDATED',
        'AdminAlertAction', 'NEW_BUSINESS:business-1', JSON.stringify({ status: 'ACKNOWLEDGED' })
      )
    );
    await assert.rejects(
      requestDbContext.run({ assertion: validB }, () =>
        scopedPrisma.$executeRawUnsafe(
          'INSERT INTO public."AuditLog" ("id","actorUserId","action","entity","entityId","metadata") VALUES ($1,$2,$3,$4,$5,$6::jsonb)',
          'admin-alert-action-audit-forged', userB, 'ADMIN_ACCESS_CHANGED',
          'AdminAccess', 'rls-admin-a', JSON.stringify({})
        )
      ),
      /row-level security|not authorized|P2010/i,
      'alert manager cannot forge unrelated audit event types'
    );
    await adminPrisma.$executeRawUnsafe(
      'DELETE FROM public."AuditLog" WHERE "id"=$1',
      'admin-alert-action-audit-b'
    );

    const ownerSessionRowsA = await contextOwnerRows({
      assertion: validA,
      query: 'SELECT id FROM public."Session" ORDER BY id'
    });
    assert.deepEqual(ownerSessionRowsA.map(row => row.id), [sessionA, sessionAdminA].sort(),
      'NOLOGIN helper owner sees only sessions named by the signed subject');
    const ownerSessionRowsWithoutIdentity = await contextOwnerRows({
      query: 'SELECT id FROM public."Session" ORDER BY id'
    });
    assert.deepEqual(ownerSessionRowsWithoutIdentity, [],
      'NOLOGIN helper owner cannot scan the Session table without a signed identity or bootstrap token');
    const ownerBootstrapSessionRows = await contextOwnerRows({
      settingName: 'app.session_bootstrap_token_hash',
      settingValue: tokenHashB,
      query: 'SELECT id FROM public."Session" ORDER BY id'
    });
    assert.deepEqual(ownerBootstrapSessionRows.map(row => row.id), [sessionB],
      'session bootstrap policy limits the helper owner to the supplied token hash');
    const adminPermissionRowsForAdmin = await requestDbContext.run({ assertion: validB }, () =>
      scopedPrisma.$queryRawUnsafe(
        'SELECT "adminAccessId","permission" FROM public."AdminPermission" ORDER BY "adminAccessId","permission"'
      )
    );
    assert.deepEqual(adminPermissionRowsForAdmin, [
      { adminAccessId: 'rls-admin-b', permission: 'NOTIFICATIONS_MANAGE' },
      { adminAccessId: 'rls-admin-b', permission: 'NOTIFICATIONS_VIEW' },
      { adminAccessId: 'rls-admin-b', permission: 'TENANTS_VIEW' }
    ], 'an Admin can read all and only permission grants attached to their own active AdminAccess row');

    const adminCannotReadOtherAdminPermission = await requestDbContext.run({ assertion: validB }, () =>
      scopedPrisma.$queryRawUnsafe(
        'SELECT "permission" FROM public."AdminPermission" WHERE "adminAccessId" = $1',
        'rls-admin-a'
      )
    );
    assert.deepEqual(adminCannotReadOtherAdminPermission, [],
      'an Admin cannot inspect another Admin account permission grants');

    const superAdminPermissionRows = await requestDbContext.run({ assertion: validA }, () =>
      scopedPrisma.$queryRawUnsafe(
        'SELECT "adminAccessId","permission" FROM public."AdminPermission" ORDER BY "adminAccessId","permission"'
      )
    );
    assert.deepEqual(superAdminPermissionRows, [
      { adminAccessId: 'rls-admin-a', permission: 'MASTER_OVERVIEW_VIEW' },
      { adminAccessId: 'rls-admin-b', permission: 'NOTIFICATIONS_MANAGE' },
      { adminAccessId: 'rls-admin-b', permission: 'NOTIFICATIONS_VIEW' },
      { adminAccessId: 'rls-admin-b', permission: 'TENANTS_VIEW' },
      { adminAccessId: 'rls-invite-existing-access', permission: 'TENANTS_VIEW' }
    ], 'Super Admin can inspect permission grants for all Admin accounts');

    await assert.rejects(
      requestDbContext.run({ assertion: validB }, () =>
        scopedPrisma.$executeRawUnsafe(
          'INSERT INTO public."AdminPermission" ("id","adminAccessId","permission") VALUES ($1,$2,$3)',
          'rls-permission-forged', 'rls-admin-b', 'PLATFORM_SETTINGS_MANAGE'
        )
      ),
      /row-level security|not authorized|P2010/i,
      'an Admin cannot grant themselves additional permissions'
    );
    const adminPermissionDeleteCount = await requestDbContext.run({ assertion: validB }, () =>
      scopedPrisma.$executeRawUnsafe(
        'DELETE FROM public."AdminPermission" WHERE "adminAccessId" = $1',
        'rls-admin-b'
      )
    );
    assert.equal(adminPermissionDeleteCount, 0,
      'an Admin cannot remove their own permission grants');

    const superAdminInsertedPermission = await requestDbContext.run({ assertion: validA }, () =>
      scopedPrisma.$executeRawUnsafe(
        'INSERT INTO public."AdminPermission" ("id","adminAccessId","permission","grantedByUserId") VALUES ($1,$2,$3,$4)',
        'rls-super-admin-created-permission', 'rls-admin-b', 'USERS_VIEW', userA
      )
    );
    assert.equal(superAdminInsertedPermission, 1,
      'Super Admin can grant a permission to another Admin');
    const superAdminDeletedPermission = await requestDbContext.run({ assertion: validA }, () =>
      scopedPrisma.$executeRawUnsafe(
        'DELETE FROM public."AdminPermission" WHERE "id" = $1',
        'rls-super-admin-created-permission'
      )
    );
    assert.equal(superAdminDeletedPermission, 1,
      'Super Admin can revoke an Admin permission grant');

    const ownerAdminRows = await contextOwnerRows({
      assertion: validB,
      query: 'SELECT "userId" FROM public."AdminAccess" ORDER BY "userId"'
    });
    assert.deepEqual(ownerAdminRows.map(row => row.userId), [
      'push-enqueue-user-a', 'push-enqueue-user-b', userA, userB
    ].sort(), 'Admin helper owner can inspect the active Admin roster but not inactive AdminAccess rows');
    const ownerPermissionRows = await contextOwnerRows({
      assertion: validB,
      query: 'SELECT "adminAccessId","permission" FROM public."AdminPermission" ORDER BY "adminAccessId","permission"'
    });
    assert.deepEqual(ownerPermissionRows, [
      { adminAccessId: 'rls-admin-b', permission: 'NOTIFICATIONS_MANAGE' },
      { adminAccessId: 'rls-admin-b', permission: 'NOTIFICATIONS_VIEW' },
      { adminAccessId: 'rls-admin-b', permission: 'TENANTS_VIEW' }
    ], 'helper owner permission lookup is limited to the signed ordinary Admin');
    const ownerCannotReadOtherPermissionRows = await contextOwnerRows({
      assertion: validB,
      query: 'SELECT "adminAccessId","permission" FROM public."AdminPermission" WHERE "adminAccessId" = \'rls-admin-a\''
    });
    assert.deepEqual(ownerCannotReadOtherPermissionRows, [],
      'helper owner cannot inspect another Admin permission grants');
    const ownerCannotDeleteWithoutInvitationToken = await adminPrisma.$transaction(async tx => {
      await tx.$executeRawUnsafe('SET LOCAL ROLE rls_context_owner');
      return tx.$executeRawUnsafe(
        'DELETE FROM public."AdminPermission" WHERE "adminAccessId" = $1',
        'rls-admin-b'
      );
    });
    assert.equal(ownerCannotDeleteWithoutInvitationToken, 0,
      'helper owner cannot read or delete permission rows without the invitation-scoped access id');

    const ownerInvitationRowsWithoutToken = await contextOwnerRows({
      query: 'SELECT "id" FROM public."AdminInvitation" ORDER BY "id"'
    });
    assert.deepEqual(ownerInvitationRowsWithoutToken, [],
      'Admin helper owner cannot list invitation rows without a token-scoped helper call');
    const ownerInvitationRowsWithToken = await contextOwnerRows({
      settingName: 'app.admin_invitation_token_hash',
      settingValue: invitationTokenHash,
      query: 'SELECT "id" FROM public."AdminInvitation" ORDER BY "id"'
    });
    assert.deepEqual(ownerInvitationRowsWithToken, [{ id: 'invite-valid' }],
      'Admin helper owner can see only the invitation matching the scoped token hash');
    const ownerCannotUpdateOtherInvitation = await adminPrisma.$transaction(async tx => {
      await tx.$executeRawUnsafe('SET LOCAL ROLE rls_context_owner');
      await tx.$queryRawUnsafe(
        "SELECT set_config('app.admin_invitation_token_hash', $1, TRUE)",
        invitationTokenHash
      );
      return tx.$executeRawUnsafe(
        'UPDATE public."AdminInvitation" SET "status" = $1 WHERE "id" = $2',
        'REVOKED',
        'invite-expired'
      );
    });
    assert.equal(ownerCannotUpdateOtherInvitation, 0,
      'Admin helper owner cannot update an invitation outside the token-scoped row');

    await assert.rejects(
      adminPrisma.$transaction(async tx => {
        await tx.$executeRawUnsafe('SET LOCAL ROLE rls_context_owner');
        await tx.$queryRawUnsafe(
          "SELECT set_config('app.admin_invitation_token_hash', $1, TRUE)",
          invitationTokenHash
        );
        return tx.$executeRawUnsafe(
          'UPDATE public."AdminInvitation" SET "tokenHash" = $1 WHERE "id" = $2',
          randomBytes(32).toString('hex'),
          'invite-valid'
        );
      }),
      /row-level security|violates row-level security|P2010/i,
      'Admin helper owner cannot move a row outside its token-scoped policy'
    );
    const invitationLookupRows = await scopedPrisma.$queryRawUnsafe(
      'SELECT "id","email","name","invitedByUserId" FROM private.lookup_admin_invitation($1)',
      bootstrapInvitationTokenHash
    );
    assert.deepEqual(invitationLookupRows, [{
      id: 'invite-bootstrap',
      email: 'bootstrap@example.test',
      name: 'Bootstrap Invite',
      invitedByUserId: userA
    }], 'public invitation lookup returns only the token-matched safe invitation fields');

    await assert.rejects(
      scopedPrisma.$queryRawUnsafe(
        'SELECT "id" FROM public."AdminInvitation" WHERE "tokenHash" = $1',
        bootstrapInvitationTokenHash
      ),
      /permission denied|not authorized|P2010/i,
      'runtime requests cannot read the private invitation token hash directly'
    );

    const wrongUserAcceptance = await scopedPrisma.$queryRawUnsafe(
      'SELECT "id" FROM private.accept_admin_invitation($1,$2,$3,$4)',
      bootstrapInvitationTokenHash, wrongInviteUser, 'rls-wrong-invite-access', 'rls-wrong-invite-audit'
    );
    assert.deepEqual(wrongUserAcceptance, [],
      'an invitation token cannot be accepted for a user whose email does not match the invitation');

    const acceptedInvitationRows = await scopedPrisma.$queryRawUnsafe(
      'SELECT "id","invitedByUserId" FROM private.accept_admin_invitation($1,$2,$3,$4)',
      bootstrapInvitationTokenHash, inviteUser, 'rls-invite-access-new', 'rls-invite-audit-new'
    );
    assert.deepEqual(acceptedInvitationRows, [{
      id: 'invite-bootstrap',
      invitedByUserId: userA
    }], 'valid invitation acceptance creates pending Admin access through the scoped bootstrap function');

    const pendingInviteAccess = await adminPrisma.$queryRawUnsafe(
      'SELECT "id","userId","role","isActive","grantedByUserId" FROM public."AdminAccess" WHERE "userId" = $1',
      inviteUser
    );
    assert.deepEqual(pendingInviteAccess, [{
      id: 'rls-invite-access-new',
      userId: inviteUser,
      role: 'ADMIN',
      isActive: false,
      grantedByUserId: userA
    }]);

    const invitationAuditRows = await adminPrisma.$queryRawUnsafe(
      'SELECT "actorUserId","action","entity","entityId" FROM public."AuditLog" WHERE "id" = $1',
      'rls-invite-audit-new'
    );
    assert.deepEqual(invitationAuditRows, [{
      actorUserId: inviteUser,
      action: 'ADMIN_INVITATION_ACCEPTED_PENDING_APPROVAL',
      entity: 'AdminInvitation',
      entityId: 'invite-bootstrap'
    }], 'invitation acceptance writes its audit record through the scoped bootstrap function');

    const invitationSessionCreated = await scopedPrisma.$queryRawUnsafe(
      'SELECT private.create_invitation_session($1,$2,$3,$4,$5) AS created',
      bootstrapInvitationTokenHash, inviteUser, invitationSessionId,
      invitationSessionTokenHash, new Date(Date.now() + 14 * 86400_000)
    );
    assert.deepEqual(invitationSessionCreated, [{ created: true }],
      'a session can be created only for the user who accepted the invitation');

    const wrongUserSessionCreated = await scopedPrisma.$queryRawUnsafe(
      'SELECT private.create_invitation_session($1,$2,$3,$4,$5) AS created',
      bootstrapInvitationTokenHash, wrongInviteUser, 'rls-invite-session-wrong',
      randomBytes(32).toString('hex'), new Date(Date.now() + 14 * 86400_000)
    );
    assert.deepEqual(wrongUserSessionCreated, [{ created: false }],
      'an accepted invitation cannot bootstrap a session for a different user');

    const storedInvitationSession = await adminPrisma.$queryRawUnsafe(
      'SELECT "id","userId","tokenHash" FROM public."Session" WHERE "id" = $1',
      invitationSessionId
    );
    assert.deepEqual(storedInvitationSession, [{
      id: invitationSessionId,
      userId: inviteUser,
      tokenHash: invitationSessionTokenHash
    }]);

    const replayedInvitation = await scopedPrisma.$queryRawUnsafe(
      'SELECT "id" FROM private.accept_admin_invitation($1,$2,$3,$4)',
      bootstrapInvitationTokenHash, inviteUser, 'rls-invite-access-replay', 'rls-invite-audit-replay'
    );
    assert.deepEqual(replayedInvitation, [],
      'an accepted invitation cannot be replayed');

    const existingInviteAccepted = await scopedPrisma.$queryRawUnsafe(
      'SELECT "id","invitedByUserId","adminAccessId","permissionCleanupCount" FROM private.accept_admin_invitation($1,$2,$3,$4)',
      existingInvitationTokenHash, existingInviteUser, 'rls-invite-access-replacement', 'rls-invite-audit-existing'
    );
    assert.deepEqual(existingInviteAccepted, [{
      id: 'invite-existing',
      invitedByUserId: userA,
      adminAccessId: 'rls-invite-existing-access',
      permissionCleanupCount: 1
    }], 'acceptance can safely refresh an existing pending Admin account and clear its stale grants');

    const existingInviteAccess = await adminPrisma.$queryRawUnsafe(
      'SELECT "id","userId","role","isActive","grantedByUserId" FROM public."AdminAccess" WHERE "userId" = $1',
      existingInviteUser
    );
    assert.deepEqual(existingInviteAccess, [{
      id: 'rls-invite-existing-access',
      userId: existingInviteUser,
      role: 'ADMIN',
      isActive: false,
      grantedByUserId: userA
    }]);
    const staleInvitePermissions = await adminPrisma.$queryRawUnsafe(
      'SELECT "id" FROM public."AdminPermission" WHERE "adminAccessId" = $1',
      'rls-invite-existing-access'
    );
    assert.deepEqual(staleInvitePermissions, [],
      're-accepting a pending Admin invitation clears stale permission grants');

    const expiredInvitationLookup = await scopedPrisma.$queryRawUnsafe(
      'SELECT "id" FROM private.lookup_admin_invitation($1)',
      expiredInvitationTokenHash
    );
    assert.deepEqual(expiredInvitationLookup, []);
    const alreadyAcceptedInvitationLookup = await scopedPrisma.$queryRawUnsafe(
      'SELECT "id" FROM private.lookup_admin_invitation($1)',
      acceptedInvitationTokenHash
    );
    assert.deepEqual(alreadyAcceptedInvitationLookup, []);

    const workerToken = signWorkerAssertion({
      workerName: 'trial_reminder',
      scopes: ['TrialReminderDelivery'],
      secret: trialWorkerSecret,
      keyId: 'rls-trial-worker-key',
      issuedAt: now,
      ttlSeconds: 45
    });
    const announcementWorkerToken = signWorkerAssertion({
      workerName: 'announcement_publisher',
      scopes: ['AdminAnnouncement'],
      secret: announcementWorkerSecret,
      keyId: 'rls-announcement-worker-key',
      issuedAt: now,
      ttlSeconds: 45
    });
    const platformTrialWorkerToken = signWorkerAssertion({
      workerName: 'platform_trial_alert',
      scopes: ['PlatformTrialAlertScan'],
      secret: platformTrialWorkerSecret,
      keyId: 'rls-platform-trial-worker-key',
      issuedAt: now,
      ttlSeconds: 45
    });
    const adminPushWorkerToken = signWorkerAssertion({
      workerName: 'admin_push_delivery',
      scopes: ['AdminPushDelivery', 'AdminPushSubscriptionCleanup'],
      secret: adminPushWorkerSecret,
      keyId: 'rls-admin-push-worker-key',
      issuedAt: now,
      ttlSeconds: 45
    });
    const adminPushEnqueueWorkerToken = signWorkerAssertion({
      workerName: 'admin_push_enqueue',
      scopes: ['AdminPushEnqueue'],
      secret: adminPushEnqueueSecret,
      keyId: 'rls-admin-push-enqueue-key',
      issuedAt: now,
      ttlSeconds: 45
    });
    const webhookWorkerToken = signWorkerAssertion({
      workerName: 'admin_webhook',
      scopes: ['AdminWebhookDelivery'],
      secret: webhookWorkerSecret,
      keyId: 'rls-webhook-worker-key',
      issuedAt: now,
      ttlSeconds: 45
    });
    const reviewWorkerToken = signWorkerAssertion({
      workerName: 'review_sync',
      scopes: ['ReviewSync'],
      secret: reviewWorkerSecret,
      keyId: 'rls-review-worker-key',
      issuedAt: now,
      ttlSeconds: 45
    });

    const forgedWorkerIdentityToken = signWorkerAssertion({
      workerName: 'announcement_publisher',
      scopes: ['AdminAnnouncement'],
      secret: trialWorkerSecret,
      keyId: 'rls-trial-worker-key',
      issuedAt: now,
      ttlSeconds: 45
    });
    const excessWorkerScopeToken = signWorkerAssertion({
      workerName: 'trial_reminder',
      scopes: ['TrialReminderDelivery', 'AdminAnnouncement'],
      secret: trialWorkerSecret,
      keyId: 'rls-trial-worker-key',
      issuedAt: now,
      ttlSeconds: 45
    });
    const unknownWorkerScopeToken = signWorkerAssertion({
      workerName: 'trial_reminder',
      scopes: ['UnknownWorkerScope'],
      secret: trialWorkerSecret,
      keyId: 'rls-trial-worker-key',
      issuedAt: now,
      ttlSeconds: 45
    });
    const missingWorkerKeyToken = signWorkerAssertion({
      workerName: 'trial_reminder',
      scopes: ['TrialReminderDelivery'],
      secret: trialWorkerSecret,
      keyId: 'rls-missing-worker-key',
      issuedAt: now,
      ttlSeconds: 45
    });
    const expiredWorkerToken = signWorkerAssertion({
      workerName: 'trial_reminder',
      scopes: ['TrialReminderDelivery'],
      secret: trialWorkerSecret,
      keyId: 'rls-trial-worker-key',
      issuedAt: now - 90,
      ttlSeconds: 45
    });
    const publicQrToken = signPublicAssertion({
      scope: 'qr_scan',
      qrId: 'qr-public-a',
      businessId: 'business-a',
      secret: publicSecret,
      keyId: 'rls-public-test-key',
      issuedAt: now,
      ttlSeconds: 30
    });
    const publicMenuToken = signPublicAssertion({
      scope: 'public_menu',
      qrId: 'qr-public-a',
      businessId: 'business-a',
      menuId: 'menu-public-a',
      secret: publicSecret,
      keyId: 'rls-public-test-key',
      issuedAt: now,
      ttlSeconds: 30
    });
    const publicOrderToken = signPublicAssertion({
      scope: 'public_order',
      qrId: 'qr-public-a',
      businessId: 'business-a',
      menuId: 'menu-public-a',
      menuIds: ['menu-public-a', 'menu-public-a-secondary'],
      customerPhoneHash,
      orderId: publicOrderId,
      interactionId: publicInteractionId,
      secret: publicSecret,
      keyId: 'rls-public-test-key',
      issuedAt: now,
      ttlSeconds: 30
    });
    const publicDisabledQrToken = signPublicAssertion({
      scope: 'qr_scan',
      qrId: 'qr-public-disabled',
      businessId: 'business-a',
      secret: publicSecret,
      keyId: 'rls-public-test-key',
      issuedAt: now,
      ttlSeconds: 30
    });

    const wrongPhoneHashVersionToken = signPublicAssertion({
      scope: 'public_order',
      qrId: 'qr-public-a',
      businessId: 'business-a',
      menuId: 'menu-public-a',
      menuIds: ['menu-public-a', 'menu-public-a-secondary'],
      customerPhoneHash,
      customerPhoneHashVersion: 'v2',
      orderId: 'order-phone-hash-v2',
      interactionId: 'interaction-phone-hash-v2',
      secret: publicSecret,
      keyId: 'rls-public-test-key',
      issuedAt: now,
      ttlSeconds: 30
    });

    const wrongVersionCustomers = await requestDbContext.run(
      { assertion: wrongPhoneHashVersionToken },
      () => scopedPrisma.$queryRawUnsafe(
        'SELECT id FROM public.rls_test_public_customer ORDER BY id'
      )
    );
    assert.deepEqual(wrongVersionCustomers, [], 'public checkout cannot match customer rows created under a different phone digest key version');

    assert.equal(await identify(validA), userA, 'valid signed assertion resolves its session user');
    assert.equal(await identify(validB), userB, 'a second transaction resolves only its own user');
    assert.deepEqual(await visibleSessionIds(validA), [sessionA, sessionAdminA].sort(), 'Session RLS exposes only the sessions signed for this user');
    assert.deepEqual(await visibleSessionIds(validB), [sessionB], 'Session RLS changes with the next transaction identity');
    assert.deepEqual(await visibleSessionIds(null), [], 'Session RLS exposes no sessions without a signed assertion');
    assert.deepEqual(await visibleResourceIds(validA), ['resource-a'], 'RLS exposes only the signed-in user\'s rows');
    assert.deepEqual(await visibleResourceIds(validB), ['resource-b'], 'a separate signed assertion sees only the second user\'s rows');
    const workerRows = await requestDbContext.run({ assertion: workerToken }, async () => {
      const rows = await scopedPrisma.$queryRawUnsafe('SELECT id FROM public.rls_test_worker_resource ORDER BY id');
      return rows.map(row => row.id);
    });
    assert.deepEqual(workerRows, ['trial-reminder-row'], 'a worker assertion can access only its allowlisted worker rows');

    const otherWorkerRows = await requestDbContext.run({ assertion: announcementWorkerToken }, async () => {
      const rows = await scopedPrisma.$queryRawUnsafe('SELECT id FROM public.rls_test_worker_resource ORDER BY id');
      return rows.map(row => row.id);
    });
    assert.deepEqual(otherWorkerRows, [], 'a different worker scope cannot read the trial reminder queue');

    const announcementRows = await requestDbContext.run({ assertion: announcementWorkerToken }, async () => {
      const rows = await scopedPrisma.$queryRawUnsafe('SELECT id FROM public.rls_test_announcement_resource ORDER BY id');
      return rows.map(row => row.id);
    });
    assert.deepEqual(announcementRows, ['announcement-publisher-row'],
      'announcement publisher can read only its independently scoped resource');

    const trialCannotReadAnnouncementRows = await requestDbContext.run({ assertion: workerToken }, async () => {
      const rows = await scopedPrisma.$queryRawUnsafe('SELECT id FROM public.rls_test_announcement_resource ORDER BY id');
      return rows.map(row => row.id);
    });
    assert.deepEqual(trialCannotReadAnnouncementRows, [],
      'trial reminder worker cannot read the announcement publisher resource');

    const platformTrialRows = await requestDbContext.run({ assertion: platformTrialWorkerToken }, async () => {
      const rows = await scopedPrisma.$queryRawUnsafe('SELECT id FROM public.rls_test_platform_trial_resource ORDER BY id');
      return rows.map(row => row.id);
    });
    assert.deepEqual(platformTrialRows, ['platform-trial-row'],
      'platform trial alert worker can read only its own read-only resource');

    const platformWorkerCannotReadTrialRows = await requestDbContext.run({ assertion: platformTrialWorkerToken }, async () => {
      const rows = await scopedPrisma.$queryRawUnsafe('SELECT id FROM public.rls_test_worker_resource ORDER BY id');
      return rows.map(row => row.id);
    });
    assert.deepEqual(platformWorkerCannotReadTrialRows, [],
      'platform trial alert worker cannot read the trial reminder queue');

    const platformWorkerCannotReadAnnouncementRows = await requestDbContext.run({ assertion: platformTrialWorkerToken }, async () => {
      const rows = await scopedPrisma.$queryRawUnsafe('SELECT id FROM public.rls_test_announcement_resource ORDER BY id');
      return rows.map(row => row.id);
    });
    assert.deepEqual(platformWorkerCannotReadAnnouncementRows, [],
      'platform trial alert worker cannot read the announcement publisher resource');

    await assert.rejects(
      requestDbContext.run({ assertion: platformTrialWorkerToken }, () =>
        scopedPrisma.$executeRawUnsafe(
          'INSERT INTO public.rls_test_platform_trial_resource ("id", "worker_name", "body") VALUES ($1, $2, $3)',
          'platform-trial-write',
          'platform_trial_alert',
          'read-only worker must not insert'
        )
      ),
      /permission denied|row-level security|not authorized|P2010/i,
      'platform trial alert worker cannot insert into its read-only resource'
    );
    await assert.rejects(
      requestDbContext.run({ assertion: platformTrialWorkerToken }, () =>
        scopedPrisma.$executeRawUnsafe(
          'UPDATE public.rls_test_platform_trial_resource SET body = $1 WHERE id = $2',
          'read-only worker must not update',
          'platform-trial-row'
        )
      ),
      /permission denied|row-level security|not authorized|P2010/i,
      'platform trial alert worker cannot update its read-only resource'
    );
    await assert.rejects(
      requestDbContext.run({ assertion: platformTrialWorkerToken }, () =>
        scopedPrisma.$executeRawUnsafe(
          'DELETE FROM public.rls_test_platform_trial_resource WHERE id = $1',
          'platform-trial-row'
        )
      ),
      /permission denied|row-level security|not authorized|P2010/i,
      'platform trial alert worker cannot delete its read-only resource'
    );

    const adminPushRows = await requestDbContext.run({ assertion: adminPushWorkerToken }, () =>
      scopedPrisma.$queryRawUnsafe('SELECT id, "userId", endpoint, p256dh, auth, payload, attempts FROM public.rls_test_admin_push_delivery_resource ORDER BY id')
    );
    assert.deepEqual(adminPushRows, [{
      id: 'admin-push-delivery-row',
      userId: 'admin-user-a',
      endpoint: 'https://push.example.test/endpoint',
      p256dh: 'p256dh-a',
      auth: 'auth-a',
      payload: 'push delivery payload',
      attempts: 0
    }], 'Admin push delivery worker can read only its delivery outbox');

    await requestDbContext.run({ assertion: adminPushWorkerToken }, () =>
      scopedPrisma.$executeRawUnsafe(
        'UPDATE public.rls_test_admin_push_delivery_resource SET status = $1, attempts = $2, "lastError" = $3, "acceptedAt" = CURRENT_TIMESTAMP, "nextAttemptAt" = CURRENT_TIMESTAMP, "updatedAt" = CURRENT_TIMESTAMP WHERE id = $4',
        'ACCEPTED',
        1,
        null,
        'admin-push-delivery-row'
      )
    );
    await assert.rejects(
      requestDbContext.run({ assertion: adminPushWorkerToken }, () =>
        scopedPrisma.$executeRawUnsafe(
          'UPDATE public.rls_test_admin_push_delivery_resource SET "userId" = $1 WHERE id = $2',
          'worker cannot change delivery recipient columns',
          'admin-push-delivery-row'
        )
      ),
      /permission denied|row-level security|not authorized|P2010/i,
      'Admin push delivery worker cannot change payload or recipient columns'
    );
    await assert.rejects(
      requestDbContext.run({ assertion: adminPushWorkerToken }, () =>
        scopedPrisma.$executeRawUnsafe(
          'INSERT INTO public.rls_test_admin_push_delivery_resource ("id", "worker_name", "payload", "status", "attempts") VALUES ($1, $2, $3, $4, $5)',
          'admin-push-forged-row', 'admin_push_delivery', 'worker cannot enqueue', 'PENDING', 0
        )
      ),
      /permission denied|row-level security|not authorized|P2010/i,
      'Admin push delivery worker cannot enqueue arbitrary outbox rows'
    );
    await assert.rejects(
      requestDbContext.run({ assertion: adminPushWorkerToken }, () =>
        scopedPrisma.$executeRawUnsafe(
          'DELETE FROM public.rls_test_admin_push_delivery_resource WHERE id = $1',
          'admin-push-delivery-row'
        )
      ),
      /permission denied|row-level security|not authorized|P2010/i,
      'Admin push delivery worker cannot delete delivery history'
    );
    await assert.rejects(
      requestDbContext.run({ assertion: adminPushWorkerToken }, () =>
        scopedPrisma.$executeRawUnsafe(
          'UPDATE public.rls_test_admin_push_subscription_resource SET endpoint = $1 WHERE id = $2',
          'https://attacker.example.test/',
          'admin-push-subscription-row'
        )
      ),
      /permission denied|row-level security|not authorized|P2010/i,
      'Admin push delivery worker cannot edit push subscriptions'
    );
    const subscriptionsBeforeExpiry = await requestDbContext.run({ assertion: adminPushWorkerToken }, () =>
      scopedPrisma.$queryRawUnsafe('SELECT endpoint FROM public.rls_test_admin_push_subscription_resource ORDER BY endpoint')
    );
    assert.deepEqual(subscriptionsBeforeExpiry, [],
      'Admin push delivery worker cannot enumerate active subscription endpoints');

    await requestDbContext.run({ assertion: adminPushWorkerToken }, () =>
      scopedPrisma.$executeRawUnsafe(
        'UPDATE public.rls_test_admin_push_delivery_resource SET status = $1 WHERE id = $2',
        'EXPIRED',
        'admin-push-delivery-row'
      )
    );
    const expiredEndpoints = await requestDbContext.run({ assertion: adminPushWorkerToken }, () =>
      scopedPrisma.$queryRawUnsafe('SELECT endpoint FROM public.rls_test_admin_push_subscription_resource ORDER BY endpoint')
    );
    assert.deepEqual(expiredEndpoints, [{ endpoint: 'https://push.example.test/endpoint' }],
      'Admin push delivery worker can see only the endpoint attached to its expired delivery');

    const deletedExpiredSubscription = await requestDbContext.run({ assertion: adminPushWorkerToken }, () =>
      scopedPrisma.$executeRawUnsafe(
        'DELETE FROM public.rls_test_admin_push_subscription_resource WHERE endpoint = $1',
        'https://push.example.test/endpoint'
      )
    );
    assert.equal(deletedExpiredSubscription, 1,
      'Admin push delivery worker may delete only the subscription attached to its expired delivery');

    const cannotDeleteForeignSubscription = await requestDbContext.run({ assertion: adminPushWorkerToken }, () =>
      scopedPrisma.$executeRawUnsafe(
        'DELETE FROM public.rls_test_admin_push_subscription_resource WHERE endpoint = $1',
        'https://push.example.test/platform'
      )
    );
    assert.equal(cannotDeleteForeignSubscription, 0,
      'Admin push delivery worker cannot delete a subscription without its own expired delivery');

    const platformWorkerCannotReadPushRows = await requestDbContext.run({ assertion: platformTrialWorkerToken }, () =>
      scopedPrisma.$queryRawUnsafe('SELECT id FROM public.rls_test_admin_push_delivery_resource ORDER BY id')
    );
    assert.deepEqual(platformWorkerCannotReadPushRows, [],
      'platform trial alert worker cannot read Admin push delivery rows');

    let releaseFirstWebhookClaim;
    let signalFirstWebhookClaim;
    const firstClaimLocked = new Promise(resolve => { signalFirstWebhookClaim = resolve; });
    const keepFirstClaimOpen = new Promise(resolve => { releaseFirstWebhookClaim = resolve; });
    const claimWebhookDelivery = tx => tx.$queryRawUnsafe(
      `WITH due AS (
         SELECT id
           FROM public.rls_test_webhook_delivery_claim
          WHERE status = 'PENDING'
          ORDER BY id
          LIMIT 1
          FOR UPDATE SKIP LOCKED
       )
       UPDATE public.rls_test_webhook_delivery_claim AS delivery
          SET status = 'SENDING', attempts = delivery.attempts + 1
         FROM due
        WHERE delivery.id = due.id
       RETURNING delivery.id, delivery.status, delivery.attempts`
    );
    const firstWebhookClaim = requestDbContext.run({ assertion: webhookWorkerToken }, () =>
      scopedPrisma.$transaction(async tx => {
        const rows = await claimWebhookDelivery(tx);
        signalFirstWebhookClaim(rows);
        await keepFirstClaimOpen;
        return rows;
      })
    );
    const firstClaimRows = await firstClaimLocked;
    try {
      assert.deepEqual(firstClaimRows, [{
        id: 'webhook-delivery-claim',
        status: 'SENDING',
        attempts: 1
      }], 'first webhook worker session claims the pending delivery');
      const secondClaimRows = await requestDbContext.run({ assertion: webhookWorkerToken }, () =>
        scopedPrisma.$transaction(tx => claimWebhookDelivery(tx))
      );
      assert.deepEqual(secondClaimRows, [],
        'a second independent database transaction skips the row locked by the first webhook worker');
    } finally {
      releaseFirstWebhookClaim();
    }
    const completedFirstClaim = await firstWebhookClaim;
    assert.deepEqual(completedFirstClaim, firstClaimRows,
      'only one webhook worker session receives the delivery claim');

    const actualAnnouncementRows = await requestDbContext.run({ assertion: announcementWorkerToken }, () =>
      scopedPrisma.$queryRawUnsafe(
        'SELECT "id","status","publishAt","expiresAt","audience","businessIds","title","message","publishedAt" FROM public."AdminAnnouncement" WHERE "id" = $1',
        'actual-announcement-a'
      )
    );
    assert.equal(actualAnnouncementRows.length, 1);
    assert.equal(actualAnnouncementRows[0].title, 'Scheduled notice');
    await requestDbContext.run({ assertion: announcementWorkerToken }, () =>
      scopedPrisma.$executeRawUnsafe(
        'UPDATE public."AdminAnnouncement" SET "status" = $1, "publishedAt" = CURRENT_TIMESTAMP, "updatedAt" = CURRENT_TIMESTAMP WHERE "id" = $2',
        'PUBLISHED', 'actual-announcement-a'
      )
    );
    await assert.rejects(
      requestDbContext.run({ assertion: announcementWorkerToken }, () =>
        scopedPrisma.$executeRawUnsafe(
          'UPDATE public."AdminAnnouncement" SET "title" = $1 WHERE "id" = $2',
          'Worker cannot edit content', 'actual-announcement-a'
        )
      ),
      /permission denied|row-level security|not authorized|P2010/i,
      'announcement worker cannot edit announcement content'
    );
    await assert.rejects(
      requestDbContext.run({ assertion: announcementWorkerToken }, () =>
        scopedPrisma.$executeRawUnsafe(
          'INSERT INTO public."AdminAnnouncement" ("id","title","message","audience") VALUES ($1,$2,$3,$4)',
          'forged-announcement', 'Forged', 'Forged message', 'ALL'
        )
      ),
      /permission denied|row-level security|not authorized|P2010/i,
      'announcement worker cannot create announcements'
    );
    await assert.rejects(
      requestDbContext.run({ assertion: announcementWorkerToken }, () =>
        scopedPrisma.$executeRawUnsafe(
          'DELETE FROM public."AdminAnnouncement" WHERE "id" = $1',
          'actual-announcement-a'
        )
      ),
      /permission denied|row-level security|not authorized|P2010/i,
      'announcement worker cannot delete announcements'
    );

    const platformCannotReadAnnouncements = await requestDbContext.run({ assertion: platformTrialWorkerToken }, () =>
      scopedPrisma.$queryRawUnsafe('SELECT "id" FROM public."AdminAnnouncement"')
    );
    assert.deepEqual(platformCannotReadAnnouncements, [],
      'platform trial alert worker cannot read announcement content');

    const announcementBusinessRows = await requestDbContext.run({ assertion: announcementWorkerToken }, () =>
      scopedPrisma.$queryRawUnsafe('SELECT "id","type" FROM public."Business" WHERE "id" = $1', 'review-business-a')
    );
    assert.deepEqual(announcementBusinessRows, [{ id: 'review-business-a', type: 'RESTAURANT' }]);
    const announcementSubscriptionRows = await requestDbContext.run({ assertion: announcementWorkerToken }, () =>
      scopedPrisma.$queryRawUnsafe(
        'SELECT "businessId","status","trialEndsAt","currentPeriodEnd" FROM public."Subscription" WHERE "businessId" = $1',
        'review-business-a'
      )
    );
    assert.equal(announcementSubscriptionRows.length, 1);
    assert.equal(announcementSubscriptionRows[0].status, 'TRIAL');
    const announcementPlanRows = await requestDbContext.run({ assertion: announcementWorkerToken }, () =>
      scopedPrisma.$queryRawUnsafe(
        'SELECT "businessId","isCustom","status" FROM public."PlanRequest" WHERE "businessId" = $1',
        'review-business-a'
      )
    );
    assert.deepEqual(announcementPlanRows, [{ businessId: 'review-business-a', isCustom: true, status: 'APPROVED' }]);
    const announcementOwnerRows = await requestDbContext.run({ assertion: announcementWorkerToken }, () =>
      scopedPrisma.$queryRawUnsafe(
        'SELECT "businessId","userId" FROM public."BusinessMember" WHERE "businessId" = $1 AND "role" = $2',
        'review-business-a', 'OWNER'
      )
    );
    assert.deepEqual(announcementOwnerRows, [{ businessId: 'review-business-a', userId: 'review-owner-a' }]);

    const existingAnnouncementNotifications = await requestDbContext.run({ assertion: announcementWorkerToken }, () =>
      scopedPrisma.$queryRawUnsafe(
        'SELECT "type","userId","businessId" FROM public."Notification" WHERE "type" = $1',
        'ANNOUNCEMENT:actual-announcement-a'
      )
    );
    assert.deepEqual(existingAnnouncementNotifications, [{
      type: 'ANNOUNCEMENT:actual-announcement-a',
      userId: 'review-owner-a',
      businessId: 'review-business-a'
    }], 'announcement worker can read announcement notifications for idempotency only');
    const visibleAnnouncementNotifications = await requestDbContext.run({ assertion: announcementWorkerToken }, () =>
      scopedPrisma.$queryRawUnsafe('SELECT "type","userId","businessId" FROM public."Notification"')
    );
    assert.equal(visibleAnnouncementNotifications.length, 1);
    assert.equal(visibleAnnouncementNotifications[0].type, 'ANNOUNCEMENT:actual-announcement-a',
      'announcement worker cannot read unrelated notification types');
    await requestDbContext.run({ assertion: announcementWorkerToken }, () =>
      scopedPrisma.$executeRawUnsafe(
        'INSERT INTO public."Notification" ("id","userId","businessId","type","title","message") VALUES ($1,$2,$3,$4,$5,$6)',
        'announcement-notification-valid', 'review-owner-a', 'review-business-a',
        'ANNOUNCEMENT:actual-announcement-a', 'Scheduled notice', 'Maintenance notice'
      )
    );
    await assert.rejects(
      requestDbContext.run({ assertion: announcementWorkerToken }, () =>
        scopedPrisma.$executeRawUnsafe(
          'INSERT INTO public."Notification" ("id","userId","businessId","type","title","message") VALUES ($1,$2,$3,$4,$5,$6)',
          'announcement-notification-invalid', 'review-staff-a', 'review-business-a',
          'ANNOUNCEMENT:actual-announcement-a', 'Scheduled notice', 'Not an owner.'
        )
      ),
      /row-level security|not authorized|P2010/i,
      'announcement notifications can target only business owners'
    );
    await assert.rejects(
      requestDbContext.run({ assertion: announcementWorkerToken }, () =>
        scopedPrisma.$executeRawUnsafe(
          'UPDATE public."Subscription" SET "status" = $1 WHERE "businessId" = $2',
          'EXPIRED', 'review-business-a'
        )
      ),
      /permission denied|row-level security|not authorized|P2010/i,
      'announcement worker cannot mutate subscriptions'
    );
    await assert.rejects(
      requestDbContext.run({ assertion: announcementWorkerToken }, () =>
        scopedPrisma.$executeRawUnsafe(
          'UPDATE public."PlanRequest" SET "status" = $1 WHERE "businessId" = $2',
          'APPROVED', 'review-business-a'
        )
      ),
      /permission denied|row-level security|not authorized|P2010/i,
      'announcement worker cannot mutate plan requests'
    );

    const trialSubscriptionRows = await requestDbContext.run({ assertion: workerToken }, () =>
      scopedPrisma.$queryRawUnsafe(
        'SELECT "businessId","trialEndsAt" FROM public."Subscription" WHERE "status" = $1 AND "trialEndsAt" IS NOT NULL',
        'TRIAL'
      )
    );
    assert.deepEqual(trialSubscriptionRows.map(row => row.businessId).sort(), ['platform-trial-business-a', 'review-business-a'],
      'trial reminder worker reads only active trial business IDs and end dates');

    const trialOwnerRows = await requestDbContext.run({ assertion: workerToken }, () =>
      scopedPrisma.$queryRawUnsafe(
        'SELECT "businessId","userId" FROM public."BusinessMember" WHERE "businessId" = $1 AND "role" = $2',
        'review-business-a', 'OWNER'
      )
    );
    assert.deepEqual(trialOwnerRows, [{ businessId: 'review-business-a', userId: 'review-owner-a' }],
      'trial reminder worker can read only owner recipient IDs');

    const trialClaimRows = await requestDbContext.run({ assertion: workerToken }, () =>
      scopedPrisma.$queryRawUnsafe(
        'INSERT INTO public."TrialReminderDelivery" ("businessId","reminderKey") VALUES ($1,$2) ON CONFLICT ("businessId","reminderKey") DO NOTHING RETURNING "businessId"',
        'review-business-a', 'TRIAL_D2'
      )
    );
    assert.deepEqual(trialClaimRows, [{ businessId: 'review-business-a' }],
      'trial reminder worker can atomically claim one reminder for an eligible trial business');
    const duplicateTrialClaimRows = await requestDbContext.run({ assertion: workerToken }, () =>
      scopedPrisma.$queryRawUnsafe(
        'INSERT INTO public."TrialReminderDelivery" ("businessId","reminderKey") VALUES ($1,$2) ON CONFLICT ("businessId","reminderKey") DO NOTHING RETURNING "businessId"',
        'review-business-a', 'TRIAL_D2'
      )
    );
    assert.deepEqual(duplicateTrialClaimRows, [],
      'trial reminder idempotency prevents a duplicate claim');

    await assert.rejects(
      requestDbContext.run({ assertion: workerToken }, () =>
        scopedPrisma.$executeRawUnsafe(
          'INSERT INTO public."TrialReminderDelivery" ("businessId","reminderKey") VALUES ($1,$2)',
          'business-without-trial', 'TRIAL_D2'
        )
      ),
      /row-level security|not authorized|P2010/i,
      'trial reminder worker cannot claim reminders for a business without an eligible trial subscription'
    );
    await assert.rejects(
      requestDbContext.run({ assertion: workerToken }, () =>
        scopedPrisma.$executeRawUnsafe(
          'INSERT INTO public."TrialReminderDelivery" ("businessId","reminderKey") VALUES ($1,$2)',
          'review-business-a', 'UNAPPROVED_REMINDER_KEY'
        )
      ),
      /row-level security|not authorized|P2010/i,
      'trial reminder worker cannot claim an unapproved reminder milestone'
    );
    await requestDbContext.run({ assertion: workerToken }, () =>
      scopedPrisma.$executeRawUnsafe(
        'INSERT INTO public."Notification" ("id","userId","businessId","type","title","message") VALUES ($1,$2,$3,$4,$5,$6)',
        'trial-notification-valid', 'review-owner-a', 'review-business-a', 'TRIAL_REMINDER', 'Trial ends soon', 'Choose a plan.'
      )
    );
    await assert.rejects(
      requestDbContext.run({ assertion: workerToken }, () =>
        scopedPrisma.$executeRawUnsafe(
          'INSERT INTO public."Notification" ("id","userId","businessId","type","title","message") VALUES ($1,$2,$3,$4,$5,$6)',
          'trial-notification-invalid', 'review-staff-a', 'review-business-a', 'TRIAL_REMINDER', 'Trial ends soon', 'Not an owner.'
        )
      ),
      /row-level security|not authorized|P2010/i,
      'trial reminder notifications can target only owners of the matching business'
    );
    await assert.rejects(
      requestDbContext.run({ assertion: workerToken }, () =>
        scopedPrisma.$executeRawUnsafe(
          'UPDATE public."Subscription" SET "status" = $1 WHERE "businessId" = $2',
          'ACTIVE', 'review-business-a'
        )
      ),
      /permission denied|row-level security|not authorized|P2010/i,
      'trial reminder worker cannot change subscription status'
    );

    const reviewLocationRows = await requestDbContext.run({ assertion: reviewWorkerToken }, () =>
      scopedPrisma.$queryRawUnsafe(
        'SELECT "id","businessId","name","googleLocationId","googleAccountId" FROM public."Location" WHERE "businessId" = $1',
        'review-business-a'
      )
    );
    assert.deepEqual(reviewLocationRows, [{
      id: 'review-location-a',
      businessId: 'review-business-a',
      name: 'Cafe A',
      googleLocationId: 'google-location-a',
      googleAccountId: 'google-account-a'
    }], 'review worker reads only the location mapping fields needed for sync');

    const reviewConnectionRows = await requestDbContext.run({ assertion: reviewWorkerToken }, () =>
      scopedPrisma.$queryRawUnsafe(
        'SELECT "id","accessTokenEnc","refreshTokenEnc","expiresAt" FROM public."GoogleConnection" WHERE "businessId" = $1 ORDER BY "createdAt" DESC',
        'review-business-a'
      )
    );
    assert.equal(reviewConnectionRows.length, 1);
    assert.equal(reviewConnectionRows[0].id, 'review-connection-a');
    assert.equal(reviewConnectionRows[0].accessTokenEnc, 'encrypted-access-a');

    const userLevelGoogleConnectionRows = await requestDbContext.run({ assertion: reviewWorkerToken }, () =>
      scopedPrisma.$queryRawUnsafe(
        'SELECT "id" FROM public."GoogleConnection" WHERE "businessId" IS NULL AND "userId" IN (SELECT "userId" FROM public."BusinessMember" WHERE "businessId" = $1)',
        'review-business-a'
      )
    );
    assert.deepEqual(userLevelGoogleConnectionRows, [{ id: 'review-connection-user-level' }],
      'review worker can resolve a user-level Google connection through the matching business membership');

    const reviewMemberRows = await requestDbContext.run({ assertion: reviewWorkerToken }, () =>
      scopedPrisma.$queryRawUnsafe(
        'SELECT "userId" FROM public."BusinessMember" WHERE "businessId" = $1',
        'review-business-a'
      )
    );
    assert.deepEqual(reviewMemberRows, [
      { userId: 'review-owner-a' },
      { userId: 'review-staff-a' }
    ], 'review worker can read member recipient IDs only for businesses with linked Google locations');

    await requestDbContext.run({ assertion: reviewWorkerToken }, () =>
      scopedPrisma.$executeRawUnsafe(
        'UPDATE public."GoogleConnection" SET "accessTokenEnc" = $1, "expiresAt" = $2, "updatedAt" = CURRENT_TIMESTAMP WHERE "id" = $3',
        'refreshed-encrypted-access', new Date(Date.now() + 7200_000), 'review-connection-a'
      )
    );
    await assert.rejects(
      requestDbContext.run({ assertion: reviewWorkerToken }, () =>
        scopedPrisma.$executeRawUnsafe(
          'UPDATE public."GoogleConnection" SET "userId" = $1 WHERE "id" = $2',
          'forged-user', 'review-connection-a'
        )
      ),
      /permission denied|row-level security|not authorized|P2010/i,
      'review worker cannot move a Google connection to another user'
    );
    await requestDbContext.run({ assertion: reviewWorkerToken }, () =>
      scopedPrisma.$executeRawUnsafe(
        'UPDATE public."Location" SET "lastReviewSyncAt" = CURRENT_TIMESTAMP WHERE "id" = $1',
        'review-location-a'
      )
    );
    await assert.rejects(
      requestDbContext.run({ assertion: reviewWorkerToken }, () =>
        scopedPrisma.$executeRawUnsafe(
          'UPDATE public."Location" SET "businessId" = $1 WHERE "id" = $2',
          'other-business', 'review-location-a'
        )
      ),
      /permission denied|row-level security|not authorized|P2010/i,
      'review worker cannot move a location between tenants'
    );

    const existingReviewRows = await requestDbContext.run({ assertion: reviewWorkerToken }, () =>
      scopedPrisma.$queryRawUnsafe(
        'SELECT "id" FROM public."Review" WHERE "businessId" = $1 AND "locationId" = $2 AND "googleReviewId" = $3',
        'review-business-a', 'review-location-a', 'google-review-existing'
      )
    );
    assert.deepEqual(existingReviewRows, [{ id: 'review-existing-a' }],
      'review worker can read only the review ID needed for deduplication');
    await requestDbContext.run({ assertion: reviewWorkerToken }, () =>
      scopedPrisma.$executeRawUnsafe(
        'UPDATE public."Review" SET "text" = $1, "sentiment" = $2, "topics" = $3::TEXT[], "syncedAt" = CURRENT_TIMESTAMP WHERE "id" = $4',
        'Updated review body', 'POSITIVE', ['service'], 'review-existing-a'
      )
    );
    await assert.rejects(
      requestDbContext.run({ assertion: reviewWorkerToken }, () =>
        scopedPrisma.$executeRawUnsafe(
          'UPDATE public."Review" SET "replyStatus" = $1 WHERE "id" = $2',
          'PUBLISHED', 'review-existing-a'
        )
      ),
      /permission denied|row-level security|not authorized|P2010/i,
      'review worker cannot publish or change reply workflow state'
    );
    await requestDbContext.run({ assertion: reviewWorkerToken }, () =>
      scopedPrisma.$executeRawUnsafe(
        'INSERT INTO public."Review" ("id","businessId","locationId","googleReviewId","authorName","rating","text","source","sentiment","topics") VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10::TEXT[])',
        'review-new-a', 'review-business-a', 'review-location-a', 'google-review-new',
        'Guest B', 4, 'New review', 'GOOGLE', 'NEUTRAL', ['food']
      )
    );
    await assert.rejects(
      requestDbContext.run({ assertion: reviewWorkerToken }, () =>
        scopedPrisma.$executeRawUnsafe(
          'INSERT INTO public."Review" ("id","businessId","locationId","googleReviewId","authorName","rating","text","source") VALUES ($1,$2,$3,$4,$5,$6,$7,$8)',
          'review-cross-tenant', 'other-business', 'review-location-a', 'google-review-cross',
          'Guest C', 1, 'Cross-tenant review', 'GOOGLE'
        )
      ),
      /row-level security|not authorized|P2010/i,
      'review worker cannot attach a review to a location in another business'
    );

    await requestDbContext.run({ assertion: reviewWorkerToken }, () =>
      scopedPrisma.$executeRawUnsafe(
        'INSERT INTO public."ReviewSyncLog" ("id","businessId","locationId","status","imported","updated","error") VALUES ($1,$2,$3,$4,$5,$6,$7)',
        'review-sync-log-valid', 'review-business-a', 'review-location-a', 'SUCCESS', 1, 0, null
      )
    );
    await assert.rejects(
      requestDbContext.run({ assertion: reviewWorkerToken }, () =>
        scopedPrisma.$executeRawUnsafe(
          'INSERT INTO public."ReviewSyncLog" ("id","businessId","locationId","status") VALUES ($1,$2,$3,$4)',
          'review-sync-log-invalid', 'other-business', 'review-location-a', 'SUCCESS'
        )
      ),
      /row-level security|not authorized|P2010/i,
      'review sync logs must match the location business'
    );
    await requestDbContext.run({ assertion: reviewWorkerToken }, () =>
      scopedPrisma.$executeRawUnsafe(
        'INSERT INTO public."Notification" ("id","userId","businessId","type","title","message") VALUES ($1,$2,$3,$4,$5,$6)',
        'review-notification-valid', 'review-owner-a', 'review-business-a', 'NEW_REVIEWS', 'New reviews', 'Cafe A was synced.'
      )
    );
    await assert.rejects(
      requestDbContext.run({ assertion: reviewWorkerToken }, () =>
        scopedPrisma.$executeRawUnsafe(
          'INSERT INTO public."Notification" ("id","userId","businessId","type","title","message") VALUES ($1,$2,$3,$4,$5,$6)',
          'review-notification-invalid', 'unrelated-user', 'review-business-a', 'NEW_REVIEWS', 'New reviews', 'Not a member.'
        )
      ),
      /row-level security|not authorized|P2010/i,
      'review sync notifications can target only members of the matching business'
    );
    await assert.rejects(
      requestDbContext.run({ assertion: reviewWorkerToken }, () =>
        scopedPrisma.$queryRawUnsafe('SELECT "id","message" FROM public."Notification"')
      ),
      /permission denied|row-level security|not authorized|P2010/i,
      'review worker cannot read notification contents after insertion'
    );
    const platformCannotReadReviewConnections = await requestDbContext.run({ assertion: platformTrialWorkerToken }, () =>
      scopedPrisma.$queryRawUnsafe('SELECT "id" FROM public."GoogleConnection"')
    );
    assert.deepEqual(platformCannotReadReviewConnections, [],
      'platform trial alert worker cannot read Google connection credentials');

    const platformTrialSubscriptionRows = await requestDbContext.run({ assertion: platformTrialWorkerToken }, () =>
      scopedPrisma.$queryRawUnsafe(
        'SELECT "businessId","status","trialEndsAt" FROM public."Subscription" ORDER BY "businessId"'
      )
    );
    assert.deepEqual(platformTrialSubscriptionRows.map(row => row.businessId), ['platform-trial-business-a'],
      'platform trial alert worker sees only trial subscriptions ending within the next 24 hours');
    const platformTrialBusinessRows = await requestDbContext.run({ assertion: platformTrialWorkerToken }, () =>
      scopedPrisma.$queryRawUnsafe('SELECT "id","name" FROM public."Business"')
    );
    assert.deepEqual(platformTrialBusinessRows, [{
      id: 'platform-trial-business-a',
      name: 'Cafe Trial Soon'
    }], 'platform trial alert worker can read names only for eligible trial businesses');
    await assert.rejects(
      requestDbContext.run({ assertion: platformTrialWorkerToken }, () =>
        scopedPrisma.$executeRawUnsafe(
          'UPDATE public."Subscription" SET "status" = $1 WHERE "businessId" = $2',
          'EXPIRED', 'platform-trial-business-a'
        )
      ),
      /permission denied|row-level security|not authorized|P2010/i,
      'platform trial alert worker cannot change subscription status'
    );

    const webhookSummaryRows = await requestDbContext.run({ assertion: validA }, () =>
      scopedPrisma.$queryRawUnsafe('SELECT private.get_admin_webhook_event_bus_summary() AS "data"')
    );
    const webhookSummary = webhookSummaryRows[0]?.data;
    assert.ok(webhookSummary, 'Super Admin can read the permission-scoped webhook event-bus summary');
    assert.equal(webhookSummary.webhookConfigured, true);
    assert.equal(webhookSummary.endpoint?.url, 'https://hooks.example.test/repute');
    assert.equal(webhookSummary.endpoint?.enabled, true);
    assert.ok(webhookSummary.eventCount24h >= 1);
    assert.equal(webhookSummary.retryQueue, 0);
    assert.ok(webhookSummary.recentDeliveries.some(row => row.eventType === 'ADMIN_CHANGED'));
    assert.ok(webhookSummary.recentEvents.some(row => row.action === 'ADMIN_CHANGED'));
    const webhookSummaryJson = JSON.stringify(webhookSummary);
    assert.equal(webhookSummaryJson.includes('webhook-test-secret'), false,
      'webhook summary never returns endpoint signing secrets');
    assert.equal(webhookSummaryJson.includes('payload'), false,
      'webhook summary never returns delivery payloads');
    assert.equal(webhookSummaryJson.includes('metadata'), false,
      'webhook summary never returns audit metadata');
    await assert.rejects(
      requestDbContext.run({ assertion: validB }, () =>
        scopedPrisma.$queryRawUnsafe('SELECT private.get_admin_webhook_event_bus_summary() AS "data"')
      ),
      /webhook view permission required|permission denied|42501/i,
      'ordinary Admin without webhook permission cannot read the webhook summary'
    );
    const directWebhookTableRows = await requestDbContext.run({ assertion: validA }, () =>
      scopedPrisma.$queryRawUnsafe('SELECT "id","url" FROM public."AdminWebhookEndpoint"')
    );
    assert.deepEqual(directWebhookTableRows, [],
      'Admin request identity cannot bypass the narrow webhook summary helper with direct table reads');
    const adminAuditRows = await requestDbContext.run({ assertion: validA }, () =>
      scopedPrisma.$queryRawUnsafe('SELECT * FROM private.get_admin_audit_logs()')
    );
    assert.ok(adminAuditRows.some(row => row.id === 'actual-webhook-audit' && row.metadata?.changed === 'role'),
      'Super Admin with audit permission can read audit metadata through the scoped helper');
    assert.ok(adminAuditRows.every(row => typeof row.actor === 'string'),
      'audit helper resolves actor display names without a separate broad User query');
    await assert.rejects(
      requestDbContext.run({ assertion: validB }, () =>
        scopedPrisma.$queryRawUnsafe('SELECT * FROM private.get_admin_audit_logs()')
      ),
      /audit log view permission required|permission denied|42501/i,
      'ordinary Admin without audit permission cannot read audit records');
    const directAuditRows = await requestDbContext.run({ assertion: validA }, () =>
      scopedPrisma.$queryRawUnsafe('SELECT "id" FROM public."AuditLog"')
    );
    assert.deepEqual(directAuditRows, [],
      'Admin request identity cannot bypass the audit helper with direct AuditLog reads');
    const tenantOverviewRows = await requestDbContext.run({ assertion: validA }, () =>
      scopedPrisma.$queryRawUnsafe('SELECT private.get_admin_businesses_overview() AS "data"')
    );
    const tenantOverview = tenantOverviewRows[0]?.data;
    assert.ok(tenantOverview, 'Super Admin can read the scoped tenant overview');
    assert.equal(tenantOverview.adminRole, 'SUPER_ADMIN');
    assert.equal(tenantOverview.pendingPlanRequests, 1);
    const reviewedBusiness = tenantOverview.businesses.find(business => business.id === 'review-business-a');
    assert.ok(reviewedBusiness, 'tenant overview includes the seeded business');
    assert.equal(reviewedBusiness.name, 'Review Business A');
    assert.equal(reviewedBusiness.type, 'RESTAURANT');
    assert.equal(reviewedBusiness.slug, 'review-business-a');
    assert.equal(reviewedBusiness.isOpen, true);
    assert.equal(reviewedBusiness.memberCount, 2);
    assert.equal(reviewedBusiness.ownerName, 'Review Owner');
    assert.equal(reviewedBusiness.ownerEmail, 'review-owner@example.test');
    assert.equal(reviewedBusiness.featureFlags.AI, true);
    assert.equal(reviewedBusiness.featureFlags.QR, false);
    assert.equal(reviewedBusiness.subscription.plan, 'Growth Pro');
    assert.equal(Number(reviewedBusiness.subscription.monthlyPrice), 999);
    const tenantOverviewForDelegatedAdmin = await requestDbContext.run({ assertion: validB }, () =>
      scopedPrisma.$queryRawUnsafe('SELECT private.get_admin_businesses_overview() AS "data"')
    );
    assert.equal(tenantOverviewForDelegatedAdmin[0]?.data?.adminRole, 'ADMIN',
      'delegated Admin with TENANTS_VIEW can read the tenant overview');
    const directBusinessRows = await requestDbContext.run({ assertion: validA }, () =>
      scopedPrisma.$queryRawUnsafe('SELECT "id","name" FROM public."Business"')
    );
    assert.deepEqual(directBusinessRows, [],
      'Admin request identity cannot bypass the tenant overview helper with direct Business reads');

    const tenantDetailRows = await requestDbContext.run({ assertion: validA }, () =>
      scopedPrisma.$queryRawUnsafe('SELECT private.get_admin_business_detail($1) AS "data"', 'review-business-a')
    );
    const tenantDetail = tenantDetailRows[0]?.data;
    assert.ok(tenantDetail, 'Super Admin can read one tenant through the detail helper');
    assert.equal(tenantDetail.id, 'review-business-a');
    assert.equal(tenantDetail.address, '42 Security Test Road');
    assert.equal(tenantDetail.members.length, 2);
    assert.equal(tenantDetail.members.find(member => member.role === 'OWNER')?.user.email, 'review-owner@example.test');
    assert.equal(tenantDetail.featureFlags.AI, true);
    assert.equal(tenantDetail.subscription.plan, 'Growth Pro');
    assert.equal(tenantDetail.pendingPlanRequest, null);
    assert.equal(tenantDetail.latestPlanRequest.id, 'review-plan-request-a');
    assert.equal(tenantDetail.latestPlanRequest.status, 'APPROVED');
    assert.equal(tenantDetail.planRequests.length, 1);
    assert.equal(tenantDetail.revenue.orderCount, 2);
    assert.equal(tenantDetail.revenue.paidOrderCount, 1);
    assert.equal(Number(tenantDetail.revenue.totalOrderValue), 350);
    assert.equal(Number(tenantDetail.revenue.paidRevenue), 250);
    assert.equal(Number(tenantDetail.revenue.subscriptionRevenue), 999);
    assert.equal(Number(tenantDetail.revenue.totalRevenue), 1249);
    assert.equal(tenantDetail.customerCount, 1);
    assert.equal(tenantDetail.customers.length, 1);
    assert.equal(tenantDetail.customers[0].name, 'Tenant A Customer');
    assert.equal(tenantDetail.customers[0]._count.orders, 2);
    assert.equal(tenantDetail.recentActivity.length, 3);
    assert.ok(tenantDetail.recentActivity.every(item => item.customerName === 'Tenant A Customer'));
    assert.ok(!JSON.stringify(tenantDetail).includes('Tenant B Customer'),
      'tenant detail helper excludes customer data belonging to another business');
    assert.ok(!JSON.stringify(tenantDetail).includes('RLS-DETAIL-OTHER'),
      'tenant detail helper excludes order data belonging to another business');
    const delegatedTenantDetail = await requestDbContext.run({ assertion: validB }, () =>
      scopedPrisma.$queryRawUnsafe('SELECT private.get_admin_business_detail($1) AS "data"', 'review-business-a')
    );
    assert.equal(delegatedTenantDetail[0]?.data?.id, 'review-business-a',
      'delegated Admin with TENANTS_VIEW can read tenant detail');
    await assert.rejects(
      requestDbContext.run({ assertion: validInactiveAdmin }, () =>
        scopedPrisma.$queryRawUnsafe('SELECT private.get_admin_business_detail($1) AS "data"', 'review-business-a')
      ),
      /tenant detail permission required|permission denied|42501/i,
      'inactive Admin cannot read tenant detail');
    const missingTenantDetail = await requestDbContext.run({ assertion: validA }, () =>
      scopedPrisma.$queryRawUnsafe('SELECT private.get_admin_business_detail($1) AS "data"', 'missing-tenant')
    );
    assert.equal(missingTenantDetail[0]?.data, null, 'missing tenant returns null without exposing another tenant');
    // Seed clearly distinguishable records for every tenant-export relation.
    await adminPrisma.$executeRawUnsafe(
      'INSERT INTO public."Location" ("id","businessId","name","address") VALUES ($1,$2,$3,$4)',
      'export-location-b', 'platform-trial-business-a', 'Tenant B Location', 'Tenant B Address'
    );
    await adminPrisma.$executeRawUnsafe(
      'INSERT INTO public."Review" ("id","businessId","locationId","authorName","rating","text","replyStatus","source") VALUES ($1,$2,$3,$4,$5,$6,$7,$8),($9,$10,$11,$12,$13,$14,$15,$16)',
      'export-review-a', 'review-business-a', 'review-location-a', 'Tenant A Reviewer', 5, 'Tenant A review text', 'DRAFT', 'MANUAL',
      'export-review-b', 'platform-trial-business-a', 'export-location-b', 'Tenant B Reviewer', 1, 'TENANT_B_PRIVATE_REVIEW', 'DRAFT', 'MANUAL'
    );
    await adminPrisma.$executeRawUnsafe(
      'INSERT INTO public."Menu" ("id","businessId","name") VALUES ($1,$2,$3),($4,$5,$6)',
      'export-menu-a', 'review-business-a', 'Tenant A Menu',
      'export-menu-b', 'platform-trial-business-a', 'TENANT_B_PRIVATE_MENU'
    );
    await adminPrisma.$executeRawUnsafe(
      'INSERT INTO public."MenuItem" ("id","menuId","name","price") VALUES ($1,$2,$3,$4),($5,$6,$7,$8)',
      'export-menu-item-a', 'export-menu-a', 'Tenant A Dish', 10,
      'export-menu-item-b', 'export-menu-b', 'TENANT_B_PRIVATE_DISH', 99
    );
    await adminPrisma.$executeRawUnsafe(
      'INSERT INTO public."SmartQr" ("id","businessId","name","slug","destination") VALUES ($1,$2,$3,$4,$5::jsonb),($6,$7,$8,$9,$10::jsonb)',
      'export-qr-a', 'review-business-a', 'Tenant A QR', 'export-qr-a', '{"page":"menu-a"}',
      'export-qr-b', 'platform-trial-business-a', 'Tenant B QR', 'export-qr-b', '{"page":"TENANT_B_PRIVATE_DESTINATION"}'
    );
    await adminPrisma.$executeRawUnsafe(
      'INSERT INTO public."QrScan" ("id","qrId","source","userAgent","referrer") VALUES ($1,$2,$3,$4,$5),($6,$7,$8,$9,$10)',
      'export-scan-a', 'export-qr-a', 'WEB', 'Tenant A UA', 'https://a.example.test',
      'export-scan-b', 'export-qr-b', 'WEB', 'TENANT_B_PRIVATE_UA', 'https://b.example.test'
    );
    await adminPrisma.$executeRawUnsafe(
      'INSERT INTO public."Consent" ("id","customerId","type","granted") VALUES ($1,$2,$3,TRUE),($4,$5,$6,TRUE)',
      'export-consent-a', 'rls-detail-customer-a', 'MARKETING',
      'export-consent-b', 'rls-detail-customer-b', 'MARKETING'
    );
    await adminPrisma.$executeRawUnsafe(
      'INSERT INTO public."Campaign" ("id","businessId","name","message") VALUES ($1,$2,$3,$4),($5,$6,$7,$8)',
      'export-campaign-a', 'review-business-a', 'Tenant A Campaign', 'Tenant A message',
      'export-campaign-b', 'platform-trial-business-a', 'Tenant B Campaign', 'TENANT_B_PRIVATE_CAMPAIGN'
    );
    await adminPrisma.$executeRawUnsafe(
      'INSERT INTO public."CampaignMessage" ("id","campaignId","customerId","toPhone") VALUES ($1,$2,$3,$4),($5,$6,$7,$8)',
      'export-campaign-message-a', 'export-campaign-a', 'rls-detail-customer-a', '+910000000001',
      'export-campaign-message-b', 'export-campaign-b', 'rls-detail-customer-b', '+910000000002'
    );
    await adminPrisma.$executeRawUnsafe(
      'INSERT INTO public."WhatsAppConnection" ("id","businessId","phoneNumberId","accessTokenEnc","status") VALUES ($1,$2,$3,$4,$5),($6,$7,$8,$9,$10)',
      'export-whatsapp-a', 'review-business-a', 'phone-a', 'A_SECRET_TOKEN_SHOULD_NOT_EXPORT', 'CONNECTED',
      'export-whatsapp-b', 'platform-trial-business-a', 'phone-b', 'B_SECRET_TOKEN_SHOULD_NOT_EXPORT', 'CONNECTED'
    );
    await adminPrisma.$executeRawUnsafe(
      'INSERT INTO public."OrderItem" ("id","orderId","itemName","quantity","unitPrice","lineTotal") VALUES ($1,$2,$3,1,10,10),($4,$5,$6,1,99,99)',
      'export-order-item-a', 'rls-detail-order-paid', 'Tenant A Order Item',
      'export-order-item-b', 'rls-detail-order-other', 'TENANT_B_PRIVATE_ORDER_ITEM'
    );
    await adminPrisma.$executeRawUnsafe(
      'INSERT INTO public."CustomerInteraction" ("id","customerId","type","channel") VALUES ($1,$2,$3,$4)',
      'export-interaction-b', 'rls-detail-customer-b', 'TENANT_B_PRIVATE_ACTIVITY', 'WEB'
    );
    await adminPrisma.$executeRawUnsafe(
      'INSERT INTO public."GoogleConnection" ("id","userId","businessId","googleAccountId","accessTokenEnc","refreshTokenEnc") VALUES ($1,$2,$3,$4,$5,$6)',
      'export-google-b', 'review-owner-b', 'platform-trial-business-a', 'google-account-b', 'B_GOOGLE_ACCESS_SECRET', 'B_GOOGLE_REFRESH_SECRET'
    );
    await adminPrisma.$executeRawUnsafe(
      'INSERT INTO public."Notification" ("id","userId","businessId","type","title","message") VALUES ($1,$2,$3,$4,$5,$6)',
      'export-notification-b', 'review-owner-b', 'platform-trial-business-a', 'TEST', 'Tenant B Notice', 'TENANT_B_PRIVATE_NOTIFICATION'
    );
    await adminPrisma.$executeRawUnsafe(
      'INSERT INTO public."ReviewSyncLog" ("id","businessId","locationId","status","error") VALUES ($1,$2,$3,$4,$5)',
      'export-sync-b', 'platform-trial-business-a', 'export-location-b', 'FAILED', 'TENANT_B_PRIVATE_SYNC_ERROR'
    );

    const tenantExportRows = await requestDbContext.run({ assertion: validA }, () =>
      scopedPrisma.$queryRawUnsafe('SELECT private.get_admin_business_export($1) AS "data"', 'review-business-a')
    );
    const tenantExport = tenantExportRows[0]?.data;
    assert.equal(tenantExport?.business?.id, 'review-business-a', 'Super Admin can export one tenant');
    const expectedExportCollections = [
      'members','locations','reviews','menus','menuItems','qrCodes','qrScans','customers',
      'customerInteractions','consents','campaigns','campaignMessages','planRequests',
      'notifications','reviewSyncLogs','orders','orderItems','googleConnections'
    ];
    for (const collection of expectedExportCollections) {
      assert.ok(Array.isArray(tenantExport?.[collection]), 'export includes an array for ' + collection);
    }
    for (const singleton of ['subscription','whatsappConnection']) {
      assert.ok(tenantExport && Object.prototype.hasOwnProperty.call(tenantExport, singleton),
        'export includes the ' + singleton + ' sheet data key');
    }

    assert.ok(tenantExport.reviews.some(row => row.id === 'export-review-a'));
    assert.ok(tenantExport.menuItems.some(row => row.id === 'export-menu-item-a'));
    assert.ok(tenantExport.qrScans.some(row => row.id === 'export-scan-a'));
    assert.ok(tenantExport.customers.some(row => row.id === 'rls-detail-customer-a'));
    assert.ok(tenantExport.campaignMessages.some(row => row.id === 'export-campaign-message-a'));
    assert.ok(tenantExport.orders.some(row => row.id === 'rls-detail-order-paid'));
    assert.ok(tenantExport.googleConnections.every(row => row.businessId === 'review-business-a'));
    const tenantExportJson = JSON.stringify(tenantExport);
    for (const marker of ['TENANT_B_PRIVATE','Tenant B Reviewer','Tenant B Location','Tenant B Menu','Tenant B Dish','Tenant B QR','Tenant B UA','Tenant B Campaign','Tenant B Notice','B_SECRET_TOKEN']) {
      assert.ok(!tenantExportJson.includes(marker), 'tenant export excludes cross-tenant or credential marker: ' + marker);
    }
    for (const credentialKey of ['passwordHash','accessTokenEnc','refreshTokenEnc','secret','auth','providerSubscriptionId']) {
      assert.ok(!tenantExportJson.includes('"' + credentialKey + '"'), 'tenant export excludes credential field ' + credentialKey);
    }
    const missingTenantExport = await requestDbContext.run({ assertion: validA }, () =>
      scopedPrisma.$queryRawUnsafe('SELECT private.get_admin_business_export($1) AS "data"', 'missing-export-tenant')
    );
    assert.equal(missingTenantExport[0]?.data, null, 'export helper returns null for a missing tenant');
    await assert.rejects(
      requestDbContext.run({ assertion: validB }, () =>
        scopedPrisma.$queryRawUnsafe('SELECT private.get_admin_business_export($1) AS "data"', 'review-business-a')
      ),
      /tenant export permission required|permission denied|42501/i,
      'Admin without TENANTS_EXPORT cannot invoke the export helper'
    );
    await assert.rejects(
      requestDbContext.run({ assertion: validInactiveAdmin }, () =>
        scopedPrisma.$queryRawUnsafe('SELECT private.get_admin_business_export($1) AS "data"', 'review-business-a')
      ),
      /tenant export permission required|permission denied|42501/i,
      'inactive Admin cannot invoke the export helper'
    );
    let directExportCustomerReadBlocked = false;
    try {
      const directExportCustomerRows = await requestDbContext.run({ assertion: validA }, () =>
        scopedPrisma.$queryRawUnsafe('SELECT "id" FROM public."Customer"')
      );
      directExportCustomerReadBlocked = directExportCustomerRows.length === 0;
    } catch (error) {
      directExportCustomerReadBlocked = /permission denied|row-level security|not authorized|P2010/i.test(String(error?.message || error));
    }
    assert.equal(directExportCustomerReadBlocked, true, 'runtime cannot bypass export helper with direct customer reads');

    const statusClosed = await requestDbContext.run({ assertion: validA }, () =>
      scopedPrisma.$queryRawUnsafe('SELECT private.set_admin_business_status($1,$2) AS "data"', 'review-business-a', false)
    );
    assert.deepEqual(statusClosed[0]?.data, { id: 'review-business-a', name: 'Review Business A', isOpen: false },
      'Super Admin can change status only through the tenant status helper');
    const statusReopened = await requestDbContext.run({ assertion: validA }, () =>
      scopedPrisma.$queryRawUnsafe('SELECT private.set_admin_business_status($1,$2) AS "data"', 'review-business-a', true)
    );
    assert.equal(statusReopened[0]?.data?.isOpen, true, 'tenant status helper can restore the requested status');
    const missingStatusTenant = await requestDbContext.run({ assertion: validA }, () =>
      scopedPrisma.$queryRawUnsafe('SELECT private.set_admin_business_status($1,$2) AS "data"', 'missing-tenant', false)
    );
    assert.equal(missingStatusTenant[0]?.data, null, 'status helper returns null for a missing tenant');
    await assert.rejects(
      requestDbContext.run({ assertion: validB }, () =>
        scopedPrisma.$queryRawUnsafe('SELECT private.set_admin_business_status($1,$2) AS "data"', 'review-business-a', false)
      ),
      /tenant manage permission required|permission denied|42501/i,
      'delegated Admin with view-only access cannot change tenant status'
    );
    await assert.rejects(
      requestDbContext.run({ assertion: validA }, () =>
        scopedPrisma.$executeRawUnsafe('UPDATE public."Business" SET "isOpen" = FALSE WHERE "id" = $1', 'review-business-a')
      ),
      /permission denied|row-level security|not authorized|P2010/i,
      'request role cannot bypass the status helper with direct Business updates'
    );
    const featureEnabled = await requestDbContext.run({ assertion: validA }, () =>
      scopedPrisma.$queryRawUnsafe('SELECT private.set_admin_business_feature_flag($1,$2,$3) AS "data"', 'review-business-a', 'AI', true)
    );
    assert.equal(featureEnabled[0]?.data?.id, 'review-business-a');
    assert.equal(featureEnabled[0]?.data?.featureFlags?.AI, true,
      'Super Admin can update the requested tenant feature flag');
    const featureDisabled = await requestDbContext.run({ assertion: validA }, () =>
      scopedPrisma.$queryRawUnsafe('SELECT private.set_admin_business_feature_flag($1,$2,$3) AS "data"', 'review-business-a', 'QR', true)
    );
    assert.equal(featureDisabled[0]?.data?.featureFlags?.QR, true,
      'feature helper updates only the requested feature key');
    const missingFeatureTenant = await requestDbContext.run({ assertion: validA }, () =>
      scopedPrisma.$queryRawUnsafe('SELECT private.set_admin_business_feature_flag($1,$2,$3) AS "data"', 'missing-tenant', 'AI', false)
    );
    assert.equal(missingFeatureTenant[0]?.data, null, 'feature helper returns null for a missing tenant');
    await assert.rejects(
      requestDbContext.run({ assertion: validB }, () =>
        scopedPrisma.$queryRawUnsafe('SELECT private.set_admin_business_feature_flag($1,$2,$3) AS "data"', 'review-business-a', 'AI', false)
      ),
      /feature flags manage permission required|permission denied|42501/i,
      'delegated Admin without feature management permission cannot change a tenant feature');
    await assert.rejects(
      requestDbContext.run({ assertion: validA }, () =>
        scopedPrisma.$queryRawUnsafe('SELECT private.set_admin_business_feature_flag($1,$2,$3) AS "data"', 'review-business-a', 'UNKNOWN', false)
      ),
      /invalid tenant feature request|22023/i,
      'feature helper rejects keys outside the supported feature catalog');
    await assert.rejects(
      requestDbContext.run({ assertion: validA }, () =>
        scopedPrisma.$executeRawUnsafe('UPDATE public."Business" SET "adminFeatureFlags" = \'{}\'::jsonb WHERE "id" = $1', 'review-business-a')
      ),
      /permission denied|row-level security|not authorized|P2010/i,
      'request role cannot bypass the feature helper with direct Business updates');
    const ownerPasswordHash = 'a'.repeat(32) + ':' + 'b'.repeat(128);
    const ownerPasswordReset = await requestDbContext.run({ assertion: validA }, () =>
      scopedPrisma.$queryRawUnsafe(
        'SELECT private.reset_admin_business_owner_password($1,$2,$3,$4) AS "data"',
        'review-business-a', ownerPasswordHash, ownerKeepSessionHash, 'review-owner-password-audit'
      )
    );
    assert.deepEqual(ownerPasswordReset[0]?.data, {
      businessId: 'review-business-a',
      ownerCount: 1,
      revokedSessionCount: 1
    }, 'Super Admin resets only this tenant owner and revokes their other sessions');
    const ownerPasswordAfterReset = await adminPrisma.$queryRawUnsafe(
      'SELECT "passwordHash" FROM public."User" WHERE "id" = $1', 'review-owner-a'
    );
    assert.equal(ownerPasswordAfterReset[0]?.passwordHash, ownerPasswordHash,
      'tenant owner password hash is updated by the helper');
    const ownerSessionsAfterReset = await adminPrisma.$queryRawUnsafe(
      'SELECT "id" FROM public."Session" WHERE "userId" = $1 ORDER BY "id"', 'review-owner-a'
    );
    assert.deepEqual(ownerSessionsAfterReset, [{ id: 'review-owner-session-keep' }],
      'the current Admin session hash is preserved while other owner sessions are revoked');
    const ownerResetAudit = await adminPrisma.$queryRawUnsafe(
      'SELECT "action","entity","entityId","metadata" FROM public."AuditLog" WHERE "id" = $1',
      'review-owner-password-audit'
    );
    assert.equal(ownerResetAudit[0]?.action, 'ADMIN_OWNER_PASSWORD_CHANGED');
    assert.equal(ownerResetAudit[0]?.entityId, 'review-business-a');
    const otherTenantOwner = await adminPrisma.$queryRawUnsafe(
      'SELECT "passwordHash" FROM public."User" WHERE "id" = $1', 'review-owner-b'
    );
    assert.equal(otherTenantOwner[0]?.passwordHash, 'e'.repeat(32) + ':' + 'f'.repeat(128),
      'password reset does not change an owner belonging to another business');
    const otherTenantSessions = await adminPrisma.$queryRawUnsafe(
      'SELECT "id" FROM public."Session" WHERE "userId" = $1', 'review-owner-b'
    );
    assert.deepEqual(otherTenantSessions, [{ id: 'review-owner-b-session' }],
      'password reset does not revoke sessions for another business owner');
    const businessWithoutOwner = await requestDbContext.run({ assertion: validA }, () =>
      scopedPrisma.$queryRawUnsafe(
        'SELECT private.reset_admin_business_owner_password($1,$2,$3,$4) AS "data"',
        'platform-trial-business-b', ownerPasswordHash, ownerKeepSessionHash, 'no-owner-password-audit'
      )
    );
    assert.equal(businessWithoutOwner[0]?.data?.ownerCount, 0,
      'password helper reports a business with no owner without changing another tenant');
    const missingOwnerReset = await requestDbContext.run({ assertion: validA }, () =>
      scopedPrisma.$queryRawUnsafe(
        'SELECT private.reset_admin_business_owner_password($1,$2,$3,$4) AS "data"',
        'missing-tenant', ownerPasswordHash, ownerKeepSessionHash, 'missing-owner-password-audit'
      )
    );
    assert.equal(missingOwnerReset[0]?.data, null, 'password helper returns null for a missing business');
    await assert.rejects(
      requestDbContext.run({ assertion: validB }, () =>
        scopedPrisma.$queryRawUnsafe(
          'SELECT private.reset_admin_business_owner_password($1,$2,$3,$4) AS "data"',
          'review-business-a', ownerPasswordHash, ownerKeepSessionHash, 'denied-owner-password-audit'
        )
      ),
      /tenant manage permission required|permission denied|42501/i,
      'view-only delegated Admin cannot reset a tenant owner password');
    await assert.rejects(
      requestDbContext.run({ assertion: validA }, () =>
        scopedPrisma.$queryRawUnsafe(
          'SELECT private.reset_admin_business_owner_password($1,$2,$3,$4) AS "data"',
          'review-business-a', 'invalid-hash', ownerKeepSessionHash, 'invalid-owner-password-audit'
        )
      ),
      /invalid owner password reset request|22023/i,
      'password helper rejects malformed password hashes');
    await assert.rejects(
      requestDbContext.run({ assertion: validA }, () =>
        scopedPrisma.$executeRawUnsafe(
          'UPDATE public."User" SET "passwordHash" = $1 WHERE "id" = $2',
          ownerPasswordHash, 'review-owner-a'
        )
      ),
      /permission denied|row-level security|not authorized|P2010/i,
      'request role cannot bypass the password helper with direct User updates');
    await assert.rejects(
      requestDbContext.run({ assertion: validA }, () =>
        scopedPrisma.$executeRawUnsafe(
          'DELETE FROM public."Session" WHERE "id" = $1', 'review-owner-session-keep'
        )
      ),
      /permission denied|row-level security|not authorized|P2010/i,
      'request role cannot bypass the password helper with direct Session deletes');
    for (const [table, column] of [['Customer','id'],['CustomerInteraction','id'],['Order','id'],['BusinessDetails','business_id'],['Location','id']]) {
      let directRows = null;
      try {
        directRows = await requestDbContext.run({ assertion: validA }, () =>
          scopedPrisma.$queryRawUnsafe('SELECT "' + column + '" FROM public."' + table + '" LIMIT 1')
        );
      } catch (error) {
        assert.match(String(error?.message || error), /permission denied|row-level security|not authorized|P2010/i,
          'direct ' + table + ' read fails closed');
        continue;
      }
      assert.deepEqual(directRows, [],
        'Admin runtime cannot read ' + table + ' directly; tenant detail is helper-only');
    }

    const adminAnnouncementsRows = await requestDbContext.run({ assertion: validA }, () =>
      scopedPrisma.$queryRawUnsafe('SELECT private.get_admin_announcements_overview() AS "data"')
    );
    const adminAnnouncements = adminAnnouncementsRows[0]?.data;
    assert.ok(Array.isArray(adminAnnouncements?.announcements),
      'Super Admin can read the Admin announcement list through the scoped helper');
    assert.ok(adminAnnouncements.announcements.some(row =>
      row.id === 'actual-announcement-a' && row.title === 'Scheduled notice'
    ));
    assert.ok(adminAnnouncements.businesses.some(business => business.id === 'review-business-a'),
      'announcement audience selector receives the permitted business options');
    await assert.rejects(
      requestDbContext.run({ assertion: validB }, () =>
        scopedPrisma.$queryRawUnsafe('SELECT private.get_admin_announcements_overview() AS "data"')
      ),
      /announcement view permission required|permission denied|42501/i,
      'ordinary Admin without announcement permission cannot read announcement data'
    );
    const directAnnouncementRows = await requestDbContext.run({ assertion: validA }, () =>
      scopedPrisma.$queryRawUnsafe('SELECT "id","title" FROM public."AdminAnnouncement"')
    );
    assert.deepEqual(directAnnouncementRows, [],
      'Admin request identity cannot bypass the announcement helper with direct table reads');

    const adminPlanCatalogRows = await requestDbContext.run({ assertion: validA }, () =>
      scopedPrisma.$queryRawUnsafe('SELECT private.get_admin_plan_catalog() AS "data"')
    );
    const adminPlanCatalog = adminPlanCatalogRows[0]?.data;
    assert.ok(Array.isArray(adminPlanCatalog?.plans), 'Super Admin can read the Admin plan catalogue through the scoped helper');
    assert.equal(adminPlanCatalog.pending, 1, 'plan catalogue helper includes the pending plan-request count');
    const rlsTestPlan = adminPlanCatalog.plans.find(plan => plan.id === 'rls-plan-catalog-test');
    assert.ok(rlsTestPlan, 'plan catalogue helper returns the seeded plan');
    assert.equal(rlsTestPlan.code, 'RLS-TEST');
    assert.equal(rlsTestPlan.name, 'RLS Test Plan');
    assert.equal(Number(rlsTestPlan.price), 123);
    assert.equal(rlsTestPlan.features.AI, true);
    await assert.rejects(
      requestDbContext.run({ assertion: validB }, () =>
        scopedPrisma.$queryRawUnsafe('SELECT private.get_admin_plan_catalog() AS "data"')
      ),
      /billing tier view permission required|permission denied|42501/i,
      'ordinary Admin without billing-tier permission cannot read the Admin plan catalogue helper'
    );

    const webhookCredentials = await requestDbContext.run({ assertion: validA }, () =>
      scopedPrisma.$queryRawUnsafe('SELECT * FROM private.get_admin_webhook_test_credentials()')
    );
    assert.deepEqual(webhookCredentials, [{
      id: 'actual-webhook-endpoint',
      url: 'https://hooks.example.test/repute',
      secret: 'webhook-test-secret'
    }], 'only an authorised server-side helper can retrieve enabled endpoint credentials');
    await assert.rejects(
      requestDbContext.run({ assertion: validB }, () =>
        scopedPrisma.$queryRawUnsafe('SELECT * FROM private.get_admin_webhook_test_credentials()')
      ),
      /webhook manage permission required|permission denied|42501/i,
      'ordinary Admin without webhook manage permission cannot retrieve endpoint credentials'
    );
    const configuredWebhook = await requestDbContext.run({ assertion: validA }, () =>
      scopedPrisma.$queryRawUnsafe(
        'SELECT private.configure_admin_webhook_endpoint($1,$2,$3,$4) AS "configured"',
        'webhook-config-test-new-id', 'https://hooks.example.test/updated', 'rotated-webhook-secret', 'generated-webhook-secret'
      )
    );
    assert.deepEqual(configuredWebhook, [{ configured: true }],
      'authorised webhook configuration updates the existing endpoint without exposing its secret');
    const rotatedWebhookCredentials = await requestDbContext.run({ assertion: validA }, () =>
      scopedPrisma.$queryRawUnsafe('SELECT * FROM private.get_admin_webhook_test_credentials()')
    );
    assert.equal(rotatedWebhookCredentials[0]?.url, 'https://hooks.example.test/updated');
    assert.equal(rotatedWebhookCredentials[0]?.secret, 'rotated-webhook-secret');
    const disabledWebhook = await requestDbContext.run({ assertion: validA }, () =>
      scopedPrisma.$queryRawUnsafe('SELECT private.disable_admin_webhook_endpoint() AS "count"')
    );
    assert.equal(disabledWebhook[0]?.count, 1, 'authorised Admin can disable the configured endpoint');
    const credentialsAfterDisable = await requestDbContext.run({ assertion: validA }, () =>
      scopedPrisma.$queryRawUnsafe('SELECT * FROM private.get_admin_webhook_test_credentials()')
    );
    assert.deepEqual(credentialsAfterDisable, [], 'disabled endpoint credentials are not returned for test delivery');
    const restoredWebhook = await requestDbContext.run({ assertion: validA }, () =>
      scopedPrisma.$queryRawUnsafe(
        'SELECT private.configure_admin_webhook_endpoint($1,$2,$3,$4) AS "configured"',
        'webhook-config-restore-id', 'https://hooks.example.test/repute', 'webhook-test-secret', 'generated-webhook-secret'
      )
    );
    assert.deepEqual(restoredWebhook, [{ configured: true }], 'test restores the original endpoint configuration');
    const webhookTestPayload = {
      event: 'WEBHOOK_TEST',
      version: 1,
      id: 'webhook-test-audit-rls',
      occurredAt: new Date().toISOString(),
      entity: 'Platform',
      entityId: null,
      actorUserId: userA,
      metadata: { source: 'RLS integration test' }
    };
    const recordedWebhookTest = await requestDbContext.run({ assertion: validA }, () =>
      scopedPrisma.$queryRawUnsafe(
        'SELECT private.record_admin_webhook_test_delivery($1,$2,$3,$4::jsonb,$5,$6::integer,$7::text,$8::timestamptz) AS "recorded"',
        'webhook-test-delivery-rls', 'actual-webhook-endpoint', webhookTestPayload.id,
        JSON.stringify(webhookTestPayload), 'DELIVERED', 204, null, new Date()
      )
    );
    assert.deepEqual(recordedWebhookTest, [{ recorded: true }],
      'authorised Admin can record a validated webhook test delivery');
    await assert.rejects(
      requestDbContext.run({ assertion: validB }, () =>
        scopedPrisma.$queryRawUnsafe(
          'SELECT private.configure_admin_webhook_endpoint($1,$2,$3,$4)',
          'unauthorised-webhook-id', 'https://hooks.example.test/blocked', '', 'generated-webhook-secret'
        )
      ),
      /webhook manage permission required|permission denied|42501/i,
      'ordinary Admin without webhook manage permission cannot change endpoint configuration'
    );

    const actualWebhookEndpointRows = await requestDbContext.run({ assertion: webhookWorkerToken }, () =>
      scopedPrisma.$queryRawUnsafe(
        'SELECT "id","url","secret","enabled","lastEventAt" FROM public."AdminWebhookEndpoint" WHERE "id" = $1',
        'actual-webhook-endpoint'
      )
    );
    assert.equal(actualWebhookEndpointRows.length, 1);
    assert.equal(actualWebhookEndpointRows[0].url, 'https://hooks.example.test/repute');
    assert.equal(actualWebhookEndpointRows[0].secret, 'webhook-test-secret',
      'webhook worker can read the signing secret for its enabled endpoint');

    await requestDbContext.run({ assertion: webhookWorkerToken }, () =>
      scopedPrisma.$executeRawUnsafe(
        'UPDATE public."AdminWebhookEndpoint" SET "lastEventAt" = CURRENT_TIMESTAMP, "updatedAt" = CURRENT_TIMESTAMP WHERE "id" = $1',
        'actual-webhook-endpoint'
      )
    );
    const visibleWebhookEndpoints = await requestDbContext.run({ assertion: webhookWorkerToken }, () =>
      scopedPrisma.$queryRawUnsafe('SELECT "id" FROM public."AdminWebhookEndpoint"')
    );
    assert.deepEqual(visibleWebhookEndpoints, [{ id: 'actual-webhook-endpoint' }],
      'webhook worker cannot inspect disabled endpoint secrets');
    const disabledWebhookDeliveryRows = await requestDbContext.run({ assertion: webhookWorkerToken }, () =>
      scopedPrisma.$queryRawUnsafe(
        'SELECT "id" FROM public."AdminWebhookDelivery" WHERE "id" = $1',
        'disabled-webhook-delivery'
      )
    );
    assert.deepEqual(disabledWebhookDeliveryRows, [],
      'webhook worker cannot inspect or claim deliveries for disabled endpoints');
    await assert.rejects(
      requestDbContext.run({ assertion: webhookWorkerToken }, () =>
        scopedPrisma.$executeRawUnsafe(
          'UPDATE public."AdminWebhookEndpoint" SET "secret" = $1 WHERE "id" = $2',
          'tampered-secret', 'actual-webhook-endpoint'
        )
      ),
      /permission denied|row-level security|not authorized|P2010/i,
      'webhook worker cannot rotate endpoint secrets'
    );
    await assert.rejects(
      requestDbContext.run({ assertion: webhookWorkerToken }, () =>
        scopedPrisma.$executeRawUnsafe(
          'UPDATE public."AdminWebhookEndpoint" SET "url" = $1 WHERE "id" = $2',
          'https://attacker.example.test/', 'actual-webhook-endpoint'
        )
      ),
      /permission denied|row-level security|not authorized|P2010/i,
      'webhook worker cannot edit endpoint destinations'
    );

    const actualAuditRows = await requestDbContext.run({ assertion: webhookWorkerToken }, () =>
      scopedPrisma.$queryRawUnsafe(
        'SELECT "id","action","entity","entityId","actorUserId","metadata" FROM public."AuditLog" WHERE "id" = $1',
        'actual-webhook-audit'
      )
    );
    assert.equal(actualAuditRows.length, 1,
      'webhook worker can read audit events for outbound delivery');
    await assert.rejects(
      requestDbContext.run({ assertion: webhookWorkerToken }, () =>
        scopedPrisma.$executeRawUnsafe(
          'INSERT INTO public."AuditLog" ("id","action","entity") VALUES ($1,$2,$3)',
          'forged-webhook-audit', 'ADMIN_CHANGED', 'AdminAccess'
        )
      ),
      /permission denied|row-level security|not authorized|P2010/i,
      'webhook worker cannot forge audit events'
    );

    let releaseActualWebhookClaim;
    let signalActualWebhookClaim;
    const actualWebhookClaimLocked = new Promise(resolve => { signalActualWebhookClaim = resolve; });
    const keepActualWebhookClaimOpen = new Promise(resolve => { releaseActualWebhookClaim = resolve; });
    const claimActualWebhookDelivery = tx => tx.$queryRawUnsafe(
      `WITH due AS (
         SELECT d."id"
           FROM public."AdminWebhookDelivery" AS d
           JOIN public."AdminWebhookEndpoint" AS e ON e."id" = d."endpointId"
          WHERE e."enabled" = TRUE
            AND d."status" IN ('PENDING','FAILED')
            AND d."nextAttemptAt" <= CURRENT_TIMESTAMP
          ORDER BY d."createdAt" ASC
          LIMIT 1
          FOR UPDATE OF d SKIP LOCKED
       )
       UPDATE public."AdminWebhookDelivery" AS d
          SET "status" = 'SENDING', "updatedAt" = CURRENT_TIMESTAMP
         FROM due, public."AdminWebhookEndpoint" AS e
        WHERE d."id" = due."id"
          AND e."id" = d."endpointId"
          AND e."enabled" = TRUE
       RETURNING d."id", d."endpointId", d."eventType", d."payload", d."attempts",
                 e."url", e."secret"`
    );
    const firstActualWebhookClaim = requestDbContext.run({ assertion: webhookWorkerToken }, () =>
      scopedPrisma.$transaction(async tx => {
        const rows = await claimActualWebhookDelivery(tx);
        signalActualWebhookClaim(rows);
        await keepActualWebhookClaimOpen;
        return rows;
      })
    ).catch(error => {
      signalActualWebhookClaim({ error: String(error?.message || error) });
      throw error;
    });
    const firstActualWebhookRows = await actualWebhookClaimLocked;
    try {
      assert.equal(firstActualWebhookRows.length, 1,
        'first webhook worker transaction claims one real delivery row');
      assert.equal(firstActualWebhookRows[0].id, 'actual-webhook-delivery');
      assert.equal(firstActualWebhookRows[0].url, 'https://hooks.example.test/repute');
      assert.equal(firstActualWebhookRows[0].secret, 'webhook-test-secret');
      const secondActualWebhookRows = await requestDbContext.run({ assertion: webhookWorkerToken }, () =>
        scopedPrisma.$transaction(tx => claimActualWebhookDelivery(tx))
      );
      assert.deepEqual(secondActualWebhookRows, [],
        'second independent transaction cannot claim the same real webhook delivery');
    } finally {
      releaseActualWebhookClaim();
    }
    await firstActualWebhookClaim;

    const webhookCannotInspectAdminAccess = await requestDbContext.run({ assertion: webhookWorkerToken }, () =>
      scopedPrisma.$queryRawUnsafe('SELECT "userId" FROM public."AdminAccess"')
    );
    assert.deepEqual(webhookCannotInspectAdminAccess, [],
      'webhook worker cannot inspect Admin access and recipient permissions');
    await assert.rejects(
      requestDbContext.run({ assertion: webhookWorkerToken }, () =>
        scopedPrisma.$queryRawUnsafe('SELECT "id","endpoint" FROM public."AdminPushSubscription"')
      ),
      /permission denied|row-level security|not authorized|P2010/i,
      'webhook worker cannot enumerate Admin push subscriptions'
    );
    await assert.rejects(
      requestDbContext.run({ assertion: webhookWorkerToken }, () =>
        scopedPrisma.$executeRawUnsafe(
          'INSERT INTO public."AdminPushDelivery" ("id","eventKey","userId","endpoint","p256dh","auth","payload") VALUES ($1,$2,$3,$4,$5,$6,$7::jsonb)',
          'webhook-forged-push', 'WEBHOOK_FAILED:forged', 'admin-user-a',
          'https://push.example.test/endpoint', 'p256dh', 'auth', '{}'
        )
      ),
      /permission denied|row-level security|not authorized|P2010/i,
      'webhook worker cannot bypass the separate push enqueue and delivery boundary'
    );
    const pushWorkerCannotInspectWebhookEndpoints = await requestDbContext.run({ assertion: adminPushWorkerToken }, () =>
      scopedPrisma.$queryRawUnsafe('SELECT "id" FROM public."AdminWebhookEndpoint"')
    );
    assert.deepEqual(pushWorkerCannotInspectWebhookEndpoints, [],
      'push delivery worker cannot inspect webhook endpoints or signing secrets');
    const pushWorkerCannotInspectWebhookDeliveries = await requestDbContext.run({ assertion: adminPushWorkerToken }, () =>
      scopedPrisma.$queryRawUnsafe('SELECT "id" FROM public."AdminWebhookDelivery"')
    );
    assert.deepEqual(pushWorkerCannotInspectWebhookDeliveries, [],
      'push delivery worker cannot inspect webhook delivery history');
    const pushWorkerCannotReadAuditEvents = await requestDbContext.run({ assertion: adminPushWorkerToken }, () =>
      scopedPrisma.$queryRawUnsafe('SELECT "id" FROM public."AuditLog"')
    );
    assert.deepEqual(pushWorkerCannotReadAuditEvents, [],
      'push delivery worker cannot read platform audit events');

    const pushEnqueueRecipients = await requestDbContext.run({ assertion: adminPushEnqueueWorkerToken }, () =>
      scopedPrisma.$queryRawUnsafe(
        `SELECT subscription."userId",subscription."endpoint",subscription."p256dh",subscription."auth"
           FROM public."AdminPushSubscription" AS subscription
           JOIN public."AdminAccess" AS access ON access."userId"=subscription."userId"
          WHERE subscription."enabled"=TRUE
            AND access."isActive"=TRUE
            AND access."role" IN ('ADMIN','SUPER_ADMIN')
            AND ($1::text IS NULL OR subscription."userId"=$1)
          ORDER BY subscription."endpoint"`,
        null
      )
    );
    assert.deepEqual(pushEnqueueRecipients.map(row => row.userId), ['push-enqueue-user-a', 'push-enqueue-user-b'],
      'push enqueue worker sees only enabled subscriptions belonging to active Admin accounts');
    assert.equal(pushEnqueueRecipients.some(row => row.endpoint.includes('/enqueue-disabled')), false);
    assert.equal(pushEnqueueRecipients.some(row => row.endpoint.includes('/enqueue-inactive')), false);

    const pushEnqueueIdentityCheck = await requestDbContext.run({ assertion: adminPushEnqueueWorkerToken }, () =>
      scopedPrisma.$queryRawUnsafe(
        "SELECT private.current_worker_name() AS worker_name, private.worker_has_scope('AdminPushEnqueue') AS scope_allowed"
      )
    );
    assert.deepEqual(pushEnqueueIdentityCheck, [{
      worker_name: 'admin_push_enqueue',
      scope_allowed: true
    }], 'push enqueue worker assertion must match the insert policy identity');

    for (const [index, recipient] of pushEnqueueRecipients.entries()) {
      const pushRecipientPolicyCheck = await requestDbContext.run({ assertion: adminPushEnqueueWorkerToken }, () =>
        scopedPrisma.$queryRawUnsafe(
          'SELECT private.admin_push_enqueue_recipient_allowed($1,$2,$3,$4) AS allowed',
          recipient.userId, recipient.endpoint, recipient.p256dh, recipient.auth
        )
      );
      assert.deepEqual(pushRecipientPolicyCheck, [{ allowed: true }],
        'each push recipient must satisfy the exact INSERT policy relationship check');
      await requestDbContext.run({ assertion: adminPushEnqueueWorkerToken }, () =>
        scopedPrisma.$executeRawUnsafe(
          'INSERT INTO public."AdminPushDelivery" ("id","eventKey","userId","endpoint","p256dh","auth","payload") VALUES ($1,$2,$3,$4,$5,$6,$7::jsonb)',
          'worker-enqueue-delivery-' + index, 'WORKER_ENQUEUE_TEST',
          recipient.userId, recipient.endpoint, recipient.p256dh, recipient.auth,
          JSON.stringify({ title: 'Worker enqueue test' })
        )
      );
    }
    await assert.rejects(
      requestDbContext.run({ assertion: adminPushEnqueueWorkerToken }, () =>
        scopedPrisma.$executeRawUnsafe(
          'INSERT INTO public."AdminPushDelivery" ("id","eventKey","userId","endpoint","p256dh","auth","payload") VALUES ($1,$2,$3,$4,$5,$6,$7::jsonb)',
          'worker-enqueue-disabled-subscription', 'WORKER_ENQUEUE_INVALID',
          'push-enqueue-user-a', 'https://push.example.test/enqueue-disabled', 'enqueue-p256dh-disabled', 'enqueue-auth-disabled', '{}'
        )
      ),
      /row-level security|not authorized|P2010/i,
      'push enqueue worker cannot create deliveries for disabled subscriptions'
    );
    await assert.rejects(
      requestDbContext.run({ assertion: adminPushEnqueueWorkerToken }, () =>
        scopedPrisma.$executeRawUnsafe(
          'INSERT INTO public."AdminPushDelivery" ("id","eventKey","userId","endpoint","p256dh","auth","payload") VALUES ($1,$2,$3,$4,$5,$6,$7::jsonb)',
          'worker-enqueue-inactive-admin', 'WORKER_ENQUEUE_INACTIVE',
          'push-enqueue-user-inactive', 'https://push.example.test/enqueue-inactive', 'enqueue-p256dh-inactive', 'enqueue-auth-inactive', '{}'
        )
      ),
      /row-level security|not authorized|P2010/i,
      'push enqueue worker cannot create deliveries for inactive Admin accounts'
    );
    const pushEnqueueCannotReadDeliveryHistory = await requestDbContext.run({ assertion: adminPushEnqueueWorkerToken }, () =>
      scopedPrisma.$queryRawUnsafe('SELECT "id","userId" FROM public."AdminPushDelivery"')
    );
    assert.deepEqual(pushEnqueueCannotReadDeliveryHistory, [],
      'push enqueue worker cannot read delivery history');
    const pushEnqueueCannotUpdateDelivery = await requestDbContext.run({ assertion: adminPushEnqueueWorkerToken }, () =>
      scopedPrisma.$executeRawUnsafe(
        'UPDATE public."AdminPushDelivery" SET "status" = $1 WHERE "id" = $2',
        'ACCEPTED', 'actual-admin-push-delivery'
      )
    );
    assert.equal(pushEnqueueCannotUpdateDelivery, 0,
      'push enqueue worker cannot change delivery state');
    await assert.rejects(
      requestDbContext.run({ assertion: adminPushEnqueueWorkerToken }, () =>
        scopedPrisma.$executeRawUnsafe(
          'UPDATE public."AdminPushSubscription" SET "enabled" = FALSE WHERE "id" = $1',
          'actual-admin-push-subscription'
        )
      ),
      /permission denied|row-level security|not authorized|P2010/i,
      'push enqueue worker cannot modify subscription configuration'
    );

    await adminPrisma.$executeRawUnsafe('DELETE FROM public."AdminPushDelivery" WHERE "eventKey" = $1', 'WORKER_ENQUEUE_TEST').catch(() => {});
    await adminPrisma.$executeRawUnsafe('DELETE FROM public."AdminPushSubscription" WHERE "id" IN ($1,$2,$3,$4)', 'push-enqueue-sub-a', 'push-enqueue-sub-b', 'push-enqueue-sub-disabled', 'push-enqueue-sub-inactive').catch(() => {});
    await adminPrisma.$executeRawUnsafe('DELETE FROM public."AdminAccess" WHERE "userId" IN ($1,$2,$3)', 'push-enqueue-user-a', 'push-enqueue-user-b', 'push-enqueue-user-inactive').catch(() => {});
    await adminPrisma.$executeRawUnsafe('DELETE FROM public."User" WHERE "id" IN ($1,$2,$3)', 'push-enqueue-user-a', 'push-enqueue-user-b', 'push-enqueue-user-inactive').catch(() => {});

    await adminPrisma.$executeRawUnsafe(
      'UPDATE public."AdminPushSubscription" SET "enabled"=TRUE WHERE "id" IN ($1,$2)',
      'request-self-push-sub-a', 'request-self-push-sub-b'
    );
    const requestOwnSubscriptions = await requestDbContext.run({ assertion: validB }, () =>
      scopedPrisma.$queryRawUnsafe(
        'SELECT "userId","endpoint","enabled" FROM public."AdminPushSubscription" ORDER BY "endpoint"'
      )
    );
    assert.deepEqual(requestOwnSubscriptions, [{
      userId: userB,
      endpoint: 'https://push.example.test/request-self-b',
      enabled: true
    }], 'an Admin request can read only its own push subscription');

    const ownPushCount = await requestDbContext.run({ assertion: validB }, () =>
      scopedPrisma.$queryRawUnsafe(
        'SELECT COUNT(*)::int AS count FROM public."AdminPushSubscription" WHERE "userId"=$1 AND "enabled"=TRUE',
        userB
      )
    );
    assert.deepEqual(ownPushCount, [{ count: 1 }],
      'the push settings count query is scoped to the current Admin');

    await requestDbContext.run({ assertion: validB }, () =>
      scopedPrisma.$executeRawUnsafe(
        'INSERT INTO public."AdminPushSubscription" ("id","userId","endpoint","p256dh","auth","enabled") VALUES ($1,$2,$3,$4,$5,TRUE) ON CONFLICT ("endpoint") DO UPDATE SET "userId"=EXCLUDED."userId","p256dh"=EXCLUDED."p256dh","auth"=EXCLUDED."auth","enabled"=TRUE',
        'request-self-push-sub-b-new', userB, 'https://push.example.test/request-self-b-new', 'request-p256dh-b-new', 'request-auth-b-new'
      )
    );
    await assert.rejects(
      requestDbContext.run({ assertion: validB }, () =>
        scopedPrisma.$executeRawUnsafe(
          'INSERT INTO public."AdminPushSubscription" ("id","userId","endpoint","p256dh","auth","enabled") VALUES ($1,$2,$3,$4,$5,TRUE) ON CONFLICT ("endpoint") DO UPDATE SET "userId"=EXCLUDED."userId","p256dh"=EXCLUDED."p256dh","auth"=EXCLUDED."auth","enabled"=TRUE',
          'request-self-push-hijack', userB, 'https://push.example.test/request-self-a', 'attacker-p256dh', 'attacker-auth'
        )
      ),
      /row-level security|not authorized|P2010/i,
      'an Admin cannot claim or rewrite another Admin subscription through the endpoint upsert'
    );

    const ownDeliveryStatus = await requestDbContext.run({ assertion: validB }, () =>
      scopedPrisma.$queryRawUnsafe('SELECT * FROM private.get_own_admin_push_delivery_status()')
    );
    assert.equal(ownDeliveryStatus.length, 1);
    assert.equal(ownDeliveryStatus[0].status, 'ACCEPTED');
    assert.equal(ownDeliveryStatus[0].lastError, null,
      'the status helper exposes only the current Admin latest delivery status');
    const cannotReadOwnDeliveryTable = await requestDbContext.run({ assertion: validB }, () =>
      scopedPrisma.$queryRawUnsafe(
        'SELECT "userId","status","createdAt","lastError" FROM public."AdminPushDelivery"'
      )
    );
    assert.deepEqual(cannotReadOwnDeliveryTable, [],
      'request sessions cannot query the delivery table directly or access payload/transport fields');

    const updateOwnSubscription = await requestDbContext.run({ assertion: validB }, () =>
      scopedPrisma.$executeRawUnsafe(
        'UPDATE public."AdminPushSubscription" SET "p256dh"=$1,"updatedAt"=CURRENT_TIMESTAMP WHERE "endpoint"=$2',
        'request-p256dh-b-updated', 'https://push.example.test/request-self-b'
      )
    );
    assert.equal(updateOwnSubscription, 1, 'an Admin can update its own push subscription');
    const updateOtherSubscription = await requestDbContext.run({ assertion: validB }, () =>
      scopedPrisma.$executeRawUnsafe(
        'UPDATE public."AdminPushSubscription" SET "p256dh"=$1 WHERE "endpoint"=$2',
        'request-p256dh-hijack', 'https://push.example.test/request-self-a'
      )
    );
    assert.equal(updateOtherSubscription, 0, 'an Admin cannot update another Admin subscription');
    const deleteOtherSubscription = await requestDbContext.run({ assertion: validB }, () =>
      scopedPrisma.$executeRawUnsafe(
        'DELETE FROM public."AdminPushSubscription" WHERE "userId"=$1 AND "endpoint"=$2',
        userB, 'https://push.example.test/request-self-a'
      )
    );
    assert.equal(deleteOtherSubscription, 0, 'an Admin cannot unsubscribe another Admin device');
    const deleteOwnSubscription = await requestDbContext.run({ assertion: validB }, () =>
      scopedPrisma.$executeRawUnsafe(
        'DELETE FROM public."AdminPushSubscription" WHERE "userId"=$1 AND "endpoint"=$2',
        userB, 'https://push.example.test/request-self-b'
      )
    );
    assert.equal(deleteOwnSubscription, 1, 'an Admin can unsubscribe its own device');

    await adminPrisma.$executeRawUnsafe('DELETE FROM public."AdminPushSubscription" WHERE "id" IN ($1,$2,$3)', 'request-self-push-sub-a', 'request-self-push-sub-b', 'request-self-push-sub-b-new').catch(() => {});
    await adminPrisma.$executeRawUnsafe('DELETE FROM public."AdminPushDelivery" WHERE "eventKey" IN ($1,$2)', 'REQUEST_SELF_STATUS_A', 'REQUEST_SELF_STATUS_B').catch(() => {});

    const actualPushRows = await requestDbContext.run({ assertion: adminPushWorkerToken }, () =>
      scopedPrisma.$queryRawUnsafe(
        'SELECT "id","userId","endpoint","status","attempts" FROM public."AdminPushDelivery" WHERE "id" = $1',
        'actual-admin-push-delivery'
      )
    );
    assert.deepEqual(actualPushRows, [{
      id: 'actual-admin-push-delivery',
      userId: 'admin-user-a',
      endpoint: 'https://push.example.test/actual-expired',
      status: 'PENDING',
      attempts: 0
    }], 'push worker can read its real delivery row and required transport fields');

    await requestDbContext.run({ assertion: adminPushWorkerToken }, () =>
      scopedPrisma.$executeRawUnsafe(
        'UPDATE public."AdminPushDelivery" SET "status" = $1, "attempts" = $2, "lastError" = $3, "acceptedAt" = CURRENT_TIMESTAMP, "updatedAt" = CURRENT_TIMESTAMP WHERE "id" = $4',
        'ACCEPTED', 1, null, 'actual-admin-push-delivery'
      )
    );
    await assert.rejects(
      requestDbContext.run({ assertion: adminPushWorkerToken }, () =>
        scopedPrisma.$executeRawUnsafe(
          'UPDATE public."AdminPushDelivery" SET "userId" = $1 WHERE "id" = $2',
          'forged-recipient', 'actual-admin-push-delivery'
        )
      ),
      /permission denied|row-level security|not authorized|P2010/i,
      'push worker cannot rewrite a real delivery recipient'
    );
    await assert.rejects(
      requestDbContext.run({ assertion: adminPushWorkerToken }, () =>
        scopedPrisma.$executeRawUnsafe(
          'INSERT INTO public."AdminPushDelivery" ("id","eventKey","userId","endpoint","p256dh","auth","payload") VALUES ($1,$2,$3,$4,$5,$6,$7::jsonb)',
          'actual-forged-delivery', 'forged-event', 'admin-user-b', 'https://push.example.test/forged',
          'p256dh', 'auth', '{}'
        )
      ),
      /permission denied|row-level security|not authorized|P2010/i,
      'push worker cannot create a real delivery or bypass request-side enqueue authorization'
    );
    await assert.rejects(
      requestDbContext.run({ assertion: adminPushWorkerToken }, () =>
        scopedPrisma.$executeRawUnsafe(
          'DELETE FROM public."AdminPushDelivery" WHERE "id" = $1',
          'actual-admin-push-delivery'
        )
      ),
      /permission denied|row-level security|not authorized|P2010/i,
      'push worker cannot delete real delivery history'
    );
    await assert.rejects(
      requestDbContext.run({ assertion: adminPushWorkerToken }, () =>
        scopedPrisma.$executeRawUnsafe(
          'UPDATE public."AdminPushSubscription" SET "endpoint" = $1 WHERE "id" = $2',
          'https://attacker.example.test/', 'actual-admin-push-subscription'
        )
      ),
      /permission denied|row-level security|not authorized|P2010/i,
      'push worker cannot edit real subscription configuration'
    );

    const activeActualEndpoints = await requestDbContext.run({ assertion: adminPushWorkerToken }, () =>
      scopedPrisma.$queryRawUnsafe('SELECT "endpoint" FROM public."AdminPushSubscription" ORDER BY "endpoint"')
    );
    assert.deepEqual(activeActualEndpoints, [],
      'push worker cannot enumerate real active subscription endpoints');

    await requestDbContext.run({ assertion: adminPushWorkerToken }, () =>
      scopedPrisma.$executeRawUnsafe(
        'UPDATE public."AdminPushDelivery" SET "status" = $1 WHERE "id" = $2',
        'EXPIRED', 'actual-admin-push-delivery'
      )
    );
    const expiredActualEndpoints = await requestDbContext.run({ assertion: adminPushWorkerToken }, () =>
      scopedPrisma.$queryRawUnsafe('SELECT "endpoint" FROM public."AdminPushSubscription" ORDER BY "endpoint"')
    );
    assert.deepEqual(expiredActualEndpoints, [{ endpoint: 'https://push.example.test/actual-expired' }],
      'real subscription policy exposes only the endpoint attached to the worker expired delivery');

    const actualExpiredCleanup = await requestDbContext.run({ assertion: adminPushWorkerToken }, () =>
      scopedPrisma.$executeRawUnsafe(
        'DELETE FROM public."AdminPushSubscription" WHERE "endpoint" = $1',
        'https://push.example.test/actual-expired'
      )
    );
    assert.equal(actualExpiredCleanup, 1,
      'push worker can remove the exact real subscription for its expired delivery');
    const unrelatedActualCleanup = await requestDbContext.run({ assertion: adminPushWorkerToken }, () =>
      scopedPrisma.$executeRawUnsafe(
        'DELETE FROM public."AdminPushSubscription" WHERE "endpoint" = $1',
        'https://push.example.test/unrelated'
      )
    );
    assert.equal(unrelatedActualCleanup, 0,
      'push worker cannot remove an unrelated real subscription');

    const trialWorkerClaims = await requestDbContext.run({ assertion: workerToken }, () =>
      scopedPrisma.$queryRawUnsafe(
        'SELECT private.current_worker_name() AS worker_name, private.worker_has_scope($1) AS allowed_scope, private.worker_has_scope($2) AS denied_scope',
        'TrialReminderDelivery',
        'AdminAnnouncement'
      )
    );
    assert.deepEqual(trialWorkerClaims, [{
      worker_name: 'trial_reminder',
      allowed_scope: true,
      denied_scope: false
    }], 'database verifier binds the worker identity to only its declared scope');

    const announcementWorkerClaims = await requestDbContext.run({ assertion: announcementWorkerToken }, () =>
      scopedPrisma.$queryRawUnsafe(
        'SELECT private.current_worker_name() AS worker_name, private.worker_has_scope($1) AS allowed_scope, private.worker_has_scope($2) AS denied_scope',
        'AdminAnnouncement',
        'TrialReminderDelivery'
      )
    );
    assert.deepEqual(announcementWorkerClaims, [{
      worker_name: 'announcement_publisher',
      allowed_scope: true,
      denied_scope: false
    }], 'a second worker assertion receives only its separate declared scope');

    for (const [label, assertion] of [
      ['worker key cannot impersonate another worker', forgedWorkerIdentityToken],
      ['worker key cannot request another worker scope', excessWorkerScopeToken],
      ['unknown worker scope is rejected', unknownWorkerScopeToken],
      ['unknown worker key is rejected', missingWorkerKeyToken],
      ['expired worker assertion is rejected', expiredWorkerToken]
    ]) {
      const claims = await requestDbContext.run({ assertion }, () =>
        scopedPrisma.$queryRawUnsafe(
          'SELECT private.current_worker_name() AS worker_name, private.worker_has_scope($1) AS allowed_scope',
          'TrialReminderDelivery'
        )
      );
      assert.deepEqual(claims, [{ worker_name: null, allowed_scope: false }], label);
    }

    await adminPrisma.$executeRawUnsafe(
      'UPDATE private.worker_identity_keys SET enabled = FALSE WHERE key_id = $1',
      'rls-trial-worker-key'
    );
    const revokedWorkerClaims = await requestDbContext.run({ assertion: workerToken }, () =>
      scopedPrisma.$queryRawUnsafe(
        'SELECT private.current_worker_name() AS worker_name, private.worker_has_scope($1) AS allowed_scope',
        'TrialReminderDelivery'
      )
    );
    assert.deepEqual(revokedWorkerClaims, [{ worker_name: null, allowed_scope: false }],
      'disabled worker key is rejected immediately');
    await adminPrisma.$executeRawUnsafe(
      'UPDATE private.worker_identity_keys SET enabled = TRUE WHERE key_id = $1',
      'rls-trial-worker-key'
    );

    const noWorkerClaims = await scopedPrisma.$queryRawUnsafe(
      'SELECT private.current_worker_name() AS worker_name, private.worker_has_scope($1) AS allowed_scope',
      'TrialReminderDelivery'
    );
    assert.deepEqual(noWorkerClaims, [{
      worker_name: null,
      allowed_scope: false
    }], 'no request assertion grants no worker identity or scope');

    const workerCannotReadUserRows = await requestDbContext.run({ assertion: workerToken }, async () => {
      const rows = await scopedPrisma.$queryRawUnsafe('SELECT id FROM public.rls_test_resource ORDER BY id');
      return rows.map(row => row.id);
    });
    assert.deepEqual(workerCannotReadUserRows, [], 'worker assertions do not become user identities');

    const workerCannotReadAdminRows = await requestDbContext.run({ assertion: workerToken }, () =>
      scopedPrisma.$queryRawUnsafe('SELECT "userId" FROM public."AdminAccess" ORDER BY "userId"')
    );
    assert.deepEqual(workerCannotReadAdminRows, [],
      'worker assertions cannot read AdminAccess rows or inherit Admin identity');

    const workerCannotReadInvitationRows = await requestDbContext.run({ assertion: announcementWorkerToken }, () =>
      scopedPrisma.$queryRawUnsafe('SELECT "id" FROM public."AdminInvitation" ORDER BY "id"')
    );
    assert.deepEqual(workerCannotReadInvitationRows, [],
      'announcement worker cannot read Admin invitation records');

    const workerCannotReadCustomerRows = await requestDbContext.run({ assertion: workerToken }, () =>
      scopedPrisma.$queryRawUnsafe('SELECT id FROM public.rls_test_public_customer ORDER BY id')
    );
    assert.deepEqual(workerCannotReadCustomerRows, [],
      'worker assertion cannot inherit public customer lookup scope');

    const workerCannotReadOrderRows = await requestDbContext.run({ assertion: announcementWorkerToken }, () =>
      scopedPrisma.$queryRawUnsafe('SELECT id FROM public.rls_test_public_order ORDER BY id')
    );
    assert.deepEqual(workerCannotReadOrderRows, [],
      'announcement worker cannot inherit public order scope');

    const workerAdminMutation = await requestDbContext.run({ assertion: workerToken }, () =>
      scopedPrisma.$queryRawUnsafe(
        'UPDATE public."AdminAccess" SET "isActive" = FALSE WHERE "userId" = $1 RETURNING "userId"',
        userA
      )
    );
    assert.deepEqual(workerAdminMutation, [],
      'worker assertion cannot disable or modify an Admin account');

    await assert.rejects(
      requestDbContext.run({ assertion: platformTrialWorkerToken }, () =>
        scopedPrisma.$executeRawUnsafe(
          'INSERT INTO public.rls_test_platform_trial_resource (id, worker_name, body) VALUES ($1, $2, $3)',
          'platform-trial-write', 'platform_trial_alert', 'must not be inserted'
        )
      ),
      /permission denied|row-level security|not authorized|P2010/i,
      'platform trial alert worker is read-only and cannot insert into its resource'
    );

    await assert.rejects(
      requestDbContext.run({ assertion: workerToken }, () =>
        scopedPrisma.$queryRawUnsafe('SELECT key_id FROM private.worker_identity_keys')
      ),
      /permission denied|P2010/i,
      'worker cannot read or manage the database-owned worker key registry'
    );

    for (const [label, assertion, table] of [
      ['trial-reminder worker', workerToken, 'rls_test_worker_resource'],
      ['announcement publisher', announcementWorkerToken, 'rls_test_announcement_resource']
    ]) {
      await assert.rejects(
        requestDbContext.run({ assertion }, () =>
          scopedPrisma.$executeRawUnsafe(
            `UPDATE public.${table} SET body = $1 WHERE id = $2`,
            'worker attempted to mutate queue data',
            table === 'rls_test_worker_resource' ? 'trial-reminder-row' : 'announcement-publisher-row'
          )
        ),
        /permission denied|row-level security|not authorized|P2010/i,
        `${label} cannot update queue/resource rows`
      );
      await assert.rejects(
        requestDbContext.run({ assertion }, () =>
          scopedPrisma.$executeRawUnsafe(
            `DELETE FROM public.${table} WHERE id = $1`,
            table === 'rls_test_worker_resource' ? 'trial-reminder-row' : 'announcement-publisher-row'
          )
        ),
        /permission denied|row-level security|not authorized|P2010/i,
        `${label} cannot delete queue/resource rows`
      );
    }

    await assert.rejects(
      requestDbContext.run({ assertion: workerToken }, () =>
        scopedPrisma.$executeRawUnsafe(
          'INSERT INTO public.rls_test_public_customer (id, business_id, phone_hash, name) VALUES ($1, $2, $3, $4)',
          'customer-from-worker',
          'business-a',
          customerPhoneHash,
          'Worker must not create customer'
        )
      ),
      /row-level security|violates row-level security|P2010/i,
      'worker cannot create customer data using a public checkout table'
    );

    await assert.rejects(
      requestDbContext.run({ assertion: announcementWorkerToken }, () =>
        scopedPrisma.$executeRawUnsafe(
          'INSERT INTO public.rls_test_public_order (id, business_id, menu_id, customer_id, order_number) VALUES ($1, $2, $3, $4, $5)',
          'order-from-announcement-worker',
          'business-a',
          'menu-public-a',
          'customer-phone-match',
          'ORDER-FROM-WORKER'
        )
      ),
      /row-level security|violates row-level security|P2010/i,
      'announcement worker cannot create customer orders'
    );

    await assert.rejects(
      requestDbContext.run({ assertion: workerToken }, () =>
        scopedPrisma.$executeRawUnsafe(
          'INSERT INTO public.rls_test_worker_resource ("id", "worker_name", "body") VALUES ($1, $2, $3)',
          'spoofed-announcement-row',
          'announcement_publisher',
          'must not be inserted'
        )
      ),
      /row-level security|violates row-level security|P2010/i,
      'trial-reminder worker cannot insert a row attributed to another worker'
    );

    await assert.rejects(
      requestDbContext.run({ assertion: announcementWorkerToken }, () =>
        scopedPrisma.$executeRawUnsafe(
          'INSERT INTO public.rls_test_worker_resource ("id", "worker_name", "body") VALUES ($1, $2, $3)',
          'announcement-into-trial-queue',
          'trial_reminder',
          'must not be inserted'
        )
      ),
      /row-level security|violates row-level security|P2010/i,
      'announcement worker cannot write into the trial-reminder queue'
    );

    await assert.rejects(
      requestDbContext.run({ assertion: workerToken }, () =>
        scopedPrisma.$executeRawUnsafe(
          'INSERT INTO public.rls_test_announcement_resource ("id", "worker_name", "body") VALUES ($1, $2, $3)',
          'trial-into-announcement-resource',
          'trial_reminder',
          'must not be inserted'
        )
      ),
      /row-level security|violates row-level security|P2010/i,
      'trial-reminder worker cannot write into the announcement publisher resource'
    );

    await assert.rejects(
      requestDbContext.run({ assertion: workerToken }, () =>
        scopedPrisma.$executeRawUnsafe(
          'INSERT INTO public.rls_test_resource ("id", "owner_user_id", "body") VALUES ($1, $2, $3)',
          'worker-forged-user-row',
          userA,
          'must not be inserted'
        )
      ),
      /row-level security|violates row-level security|P2010/i,
      'worker identity cannot create tenant-owned user data'
    );

    await assert.rejects(
      requestDbContext.run({ assertion: workerToken }, () =>
        scopedPrisma.$executeRawUnsafe(
          'UPDATE public.rls_test_worker_resource SET body = $1 WHERE id = $2',
          'worker attempted mutation',
          'trial-reminder-row'
        )
      ),
      /permission denied|row-level security|not authorized|P2010/i,
      'worker role has no UPDATE grant on the queue proof table'
    );
    const publicQrRows = await requestDbContext.run({ assertion: publicQrToken }, async () => {
      const rows = await scopedPrisma.$queryRawUnsafe('SELECT id FROM public.rls_test_public_qr ORDER BY id');
      return rows.map(row => row.id);
    });
    assert.deepEqual(publicQrRows, ['qr-public-a'], 'public QR context can see only its active QR');

    const disabledQrRows = await requestDbContext.run({ assertion: publicDisabledQrToken }, async () => {
      const rows = await scopedPrisma.$queryRawUnsafe('SELECT id FROM public.rls_test_public_qr ORDER BY id');
      return rows.map(row => row.id);
    });
    assert.deepEqual(disabledQrRows, [], 'public context cannot read a QR after it has been disabled');

    await assert.rejects(
      requestDbContext.run({ assertion: publicDisabledQrToken }, () =>
        scopedPrisma.$executeRawUnsafe(
          'INSERT INTO public.rls_test_public_scan ("id", "qr_id", "business_id") VALUES ($1, $2, $3)',
          'scan-disabled-qr',
          'qr-public-disabled',
          'business-a'
        )
      ),
      /row-level security|violates row-level security|P2010/i,
      'public context cannot scan a disabled QR'
    );

    const publicScanUpdate = await requestDbContext.run({ assertion: publicQrToken }, () =>
      scopedPrisma.$queryRawUnsafe(
        'UPDATE public.rls_test_public_qr SET scan_count = scan_count + 1 WHERE id = $1 RETURNING scan_count',
        'qr-public-a'
      )
    );
    assert.equal(Number(publicScanUpdate[0]?.scan_count), 1, 'public QR context can increment only its QR counter');

    const foreignQrUpdate = await requestDbContext.run({ assertion: publicQrToken }, () =>
      scopedPrisma.$queryRawUnsafe(
        'UPDATE public.rls_test_public_qr SET scan_count = scan_count + 1 WHERE id = $1 RETURNING scan_count',
        'qr-public-b'
      )
    );
    assert.deepEqual(foreignQrUpdate, [], 'public QR context cannot update another business QR');

    await requestDbContext.run({ assertion: publicQrToken }, () =>
      scopedPrisma.$executeRawUnsafe(
        'INSERT INTO public.rls_test_public_scan ("id", "qr_id", "business_id") VALUES ($1, $2, $3)',
        'scan-public-a',
        'qr-public-a',
        'business-a'
      )
    );
    await assert.rejects(
      requestDbContext.run({ assertion: publicQrToken }, () =>
        scopedPrisma.$executeRawUnsafe(
          'INSERT INTO public.rls_test_public_scan ("id", "qr_id", "business_id") VALUES ($1, $2, $3)',
          'scan-spoof-business',
          'qr-public-a',
          'business-b'
        )
      ),
      /row-level security|violates row-level security|P2010/i,
      'public scan cannot spoof the business ID'
    );
    await assert.rejects(
      requestDbContext.run({ assertion: publicQrToken }, () =>
        scopedPrisma.$executeRawUnsafe(
          'INSERT INTO public.rls_test_public_scan ("id", "qr_id", "business_id") VALUES ($1, $2, $3)',
          'scan-foreign-qr',
          'qr-public-b',
          'business-b'
        )
      ),
      /row-level security|violates row-level security|P2010/i,
      'public scan cannot write another QR'
    );

    const publicMenuRows = await requestDbContext.run({ assertion: publicMenuToken }, async () => {
      const rows = await scopedPrisma.$queryRawUnsafe('SELECT id FROM public.rls_test_public_menu ORDER BY id');
      return rows.map(row => row.id);
    });
    assert.deepEqual(publicMenuRows, ['menu-public-a'], 'public menu context reads only its published menu');

    const publicMenuItems = await requestDbContext.run({ assertion: publicMenuToken }, async () => {
      const rows = await scopedPrisma.$queryRawUnsafe('SELECT id FROM public.rls_test_public_menu_item ORDER BY id');
      return rows.map(row => row.id);
    });
    assert.deepEqual(publicMenuItems, ['item-public-a'], 'public menu context reads only available items in its selected menu');

    const publicOrderMenuRows = await requestDbContext.run({ assertion: publicOrderToken }, async () => {
      const rows = await scopedPrisma.$queryRawUnsafe('SELECT id FROM public.rls_test_public_menu ORDER BY id');
      return rows.map(row => row.id);
    });
    assert.deepEqual(publicOrderMenuRows, ['menu-public-a', 'menu-public-a-secondary'], 'public checkout context is restricted to published menus attached to the same QR and business');

    const publicOrderMenuItems = await requestDbContext.run({ assertion: publicOrderToken }, async () => {
      const rows = await scopedPrisma.$queryRawUnsafe('SELECT id FROM public.rls_test_public_menu_item ORDER BY id');
      return rows.map(row => row.id);
    });
    assert.deepEqual(publicOrderMenuItems, ['item-public-a', 'item-public-a-secondary'], 'public checkout context reads available items across its signed published menus');

    const publicOrderCustomers = await requestDbContext.run({ assertion: publicOrderToken }, async () => {
      const rows = await scopedPrisma.$queryRawUnsafe('SELECT id FROM public.rls_test_public_customer ORDER BY id');
      return rows.map(row => row.id);
    });
    assert.deepEqual(publicOrderCustomers, ['customer-phone-match'], 'public checkout can identify only the matching phone-hash customer within its business');

    const publicOrderWrites = await requestDbContext.run({ assertion: publicOrderToken }, () =>
      scopedPrisma.$transaction(async tx => {
        const updatedCustomer = await tx.$queryRawUnsafe(
          'UPDATE public.rls_test_public_customer SET name = $1, last_interaction_at = CURRENT_TIMESTAMP WHERE id = $2 RETURNING id',
          'Updated customer',
          'customer-phone-match'
        );
        const createdCustomer = await tx.$queryRawUnsafe(
          'INSERT INTO public.rls_test_public_customer (id, business_id, phone_hash, name) VALUES ($1, $2, $3, $4) RETURNING id',
          'customer-new-valid',
          'business-a',
          customerPhoneHash,
          'New customer'
        );
        const createdOrder = await tx.$queryRawUnsafe(
          'INSERT INTO public.rls_test_public_order (id, business_id, menu_id, customer_id, order_number) VALUES ($1, $2, $3, $4, $5) RETURNING id',
          publicOrderId,
          'business-a',
          'menu-public-a',
          'customer-phone-match',
          'ORDER-PUBLIC-A'
        );
        const createdItems = await tx.$queryRawUnsafe(
          'INSERT INTO public.rls_test_public_order_item (id, order_id, menu_item_id, quantity) VALUES ($1, $2, $3, $4), ($5, $6, $7, $8) RETURNING id',
          'order-item-public-a',
          publicOrderId,
          'item-public-a',
          2,
          'order-item-public-a-secondary',
          publicOrderId,
          'item-public-a-secondary',
          1
        );
        const createdInteraction = await tx.$queryRawUnsafe(
          'INSERT INTO public.rls_test_public_interaction (id, customer_id, interaction_type, metadata) VALUES ($1, $2, $3, $4::jsonb) RETURNING id',
          publicInteractionId,
          'customer-phone-match',
          'ORDER_PLACED',
          JSON.stringify({ orderId: publicOrderId })
        );
        return {
          updatedCustomer: updatedCustomer.map(row => row.id),
          createdCustomer: createdCustomer.map(row => row.id),
          createdOrder: createdOrder.map(row => row.id),
          createdItems: createdItems.map(row => row.id),
          createdInteraction: createdInteraction.map(row => row.id)
        };
      })
    );
    assert.deepEqual(publicOrderWrites, {
      updatedCustomer: ['customer-phone-match'],
      createdCustomer: ['customer-new-valid'],
      createdOrder: [publicOrderId],
      createdItems: ['order-item-public-a', 'order-item-public-a-secondary'],
      createdInteraction: [publicInteractionId]
    }, 'public checkout can write only its scoped customer, order, item, and interaction rows');

    await assert.rejects(
      requestDbContext.run({ assertion: publicOrderToken }, () =>
        scopedPrisma.$executeRawUnsafe(
          'INSERT INTO public.rls_test_public_customer (id, business_id, phone_hash, name) VALUES ($1, $2, $3, $4)',
          'customer-spoof-business',
          'business-b',
          customerPhoneHash,
          'Spoofed business'
        )
      ),
      /row-level security|violates row-level security|P2010/i,
      'public checkout cannot create a customer for another business'
    );
    await assert.rejects(
      requestDbContext.run({ assertion: publicOrderToken }, () =>
        scopedPrisma.$executeRawUnsafe(
          'INSERT INTO public.rls_test_public_customer (id, business_id, phone_hash, name) VALUES ($1, $2, $3, $4)',
          'customer-spoof-phone',
          'business-a',
          'c'.repeat(64),
          'Spoofed phone'
        )
      ),
      /row-level security|violates row-level security|P2010/i,
      'public checkout cannot create or identify a customer with a different phone digest'
    );

    const foreignCustomerOrderToken = signPublicAssertion({
      scope: 'public_order',
      qrId: 'qr-public-a',
      businessId: 'business-a',
      menuId: 'menu-public-a',
      menuIds: ['menu-public-a', 'menu-public-a-secondary'],
      customerPhoneHash,
      orderId: 'order-foreign-customer',
      interactionId: 'interaction-foreign-customer',
      secret: publicSecret,
      keyId: 'rls-public-test-key',
      issuedAt: now,
      ttlSeconds: 30
    });
    await assert.rejects(
      requestDbContext.run({ assertion: foreignCustomerOrderToken }, () =>
        scopedPrisma.$executeRawUnsafe(
          'INSERT INTO public.rls_test_public_order (id, business_id, menu_id, customer_id, order_number) VALUES ($1, $2, $3, $4, $5)',
          'order-foreign-customer',
          'business-a',
          'menu-public-a',
          'customer-other-business',
          'ORDER-FOREIGN-CUSTOMER'
        )
      ),
      /row-level security|violates row-level security|P2010/i,
      'public checkout cannot attach an order to another business customer'
    );

    const foreignMenuOrderToken = signPublicAssertion({
      scope: 'public_order',
      qrId: 'qr-public-a',
      businessId: 'business-a',
      menuId: 'menu-public-b',
      menuIds: ['menu-public-b'],
      customerPhoneHash,
      orderId: 'order-foreign-menu',
      interactionId: 'interaction-foreign-menu',
      secret: publicSecret,
      keyId: 'rls-public-test-key',
      issuedAt: now,
      ttlSeconds: 30
    });
    await assert.rejects(
      requestDbContext.run({ assertion: foreignMenuOrderToken }, () =>
        scopedPrisma.$executeRawUnsafe(
          'INSERT INTO public.rls_test_public_order (id, business_id, menu_id, customer_id, order_number) VALUES ($1, $2, $3, $4, $5)',
          'order-foreign-menu',
          'business-a',
          'menu-public-b',
          'customer-phone-match',
          'ORDER-FOREIGN-MENU'
        )
      ),
      /row-level security|violates row-level security|P2010/i,
      'public checkout cannot select a menu belonging to another business'
    );

    await assert.rejects(
      requestDbContext.run({ assertion: publicOrderToken }, () =>
        scopedPrisma.$executeRawUnsafe(
          'INSERT INTO public.rls_test_public_order_item (id, order_id, menu_item_id, quantity) VALUES ($1, $2, $3, $4)',
          'order-item-unavailable',
          publicOrderId,
          'item-unavailable-a',
          1
        )
      ),
      /row-level security|violates row-level security|P2010/i,
      'public checkout cannot order an unavailable menu item'
    );
    await assert.rejects(
      requestDbContext.run({ assertion: publicOrderToken }, () =>
        scopedPrisma.$executeRawUnsafe(
          'INSERT INTO public.rls_test_public_order_item (id, order_id, menu_item_id, quantity) VALUES ($1, $2, $3, $4)',
          'order-item-foreign-menu',
          publicOrderId,
          'item-public-b',
          1
        )
      ),
      /row-level security|violates row-level security|P2010/i,
      'public checkout cannot order an item from another business menu'
    );
    await assert.rejects(
      requestDbContext.run({ assertion: publicOrderToken }, () =>
        scopedPrisma.$executeRawUnsafe(
          'INSERT INTO public.rls_test_public_order_item (id, order_id, menu_item_id, quantity) VALUES ($1, $2, $3, $4)',
          'order-item-foreign-order',
          'order-public-b',
          'item-public-a',
          1
        )
      ),
      /row-level security|violates row-level security|P2010/i,
      'public checkout cannot attach an item to another order'
    );
    await assert.rejects(
      requestDbContext.run({ assertion: publicOrderToken }, () =>
        scopedPrisma.$executeRawUnsafe(
          'INSERT INTO public.rls_test_public_interaction (id, customer_id, interaction_type, metadata) VALUES ($1, $2, $3, $4::jsonb)',
          'interaction-foreign-customer',
          'customer-other-business',
          'ORDER_PLACED',
          JSON.stringify({ orderId: publicOrderId })
        )
      ),
      /row-level security|violates row-level security|P2010/i,
      'public checkout cannot create an interaction for another customer'
    );

    await assert.rejects(
      requestDbContext.run({ assertion: publicMenuToken }, () =>
        scopedPrisma.$executeRawUnsafe(
          'INSERT INTO public.rls_test_public_customer (id, business_id, phone_hash, name) VALUES ($1, $2, $3, $4)',
          'customer-from-menu-scope',
          'business-a',
          customerPhoneHash,
          'Menu reader'
        )
      ),
      /row-level security|violates row-level security|P2010/i,
      'public menu read context cannot create customers'
    );
    await assert.rejects(
      requestDbContext.run({ assertion: publicQrToken }, () =>
        scopedPrisma.$executeRawUnsafe(
          'INSERT INTO public.rls_test_public_order (id, business_id, menu_id, customer_id, order_number) VALUES ($1, $2, $3, $4, $5)',
          'order-from-scan-scope',
          'business-a',
          'menu-public-a',
          'customer-phone-match',
          'ORDER-FROM-SCAN'
        )
      ),
      /row-level security|violates row-level security|P2010/i,
      'QR scan context cannot create orders'
    );

    const publicOrderCannotUpdateQrCounter = await requestDbContext.run({ assertion: publicOrderToken }, () =>
      scopedPrisma.$queryRawUnsafe(
        'UPDATE public.rls_test_public_qr SET scan_count = scan_count + 1 WHERE id = $1 RETURNING scan_count',
        'qr-public-a'
      )
    );
    assert.deepEqual(publicOrderCannotUpdateQrCounter, [], 'public-order context can identify its QR for menu validation but cannot use the QR scan counter write scope');

    const userCannotReadPublicQr = await requestDbContext.run({ assertion: validA }, async () => {
      const rows = await scopedPrisma.$queryRawUnsafe('SELECT id FROM public.rls_test_public_qr ORDER BY id');
      return rows.map(row => row.id);
    });
    assert.deepEqual(userCannotReadPublicQr, [], 'user identity cannot inherit public QR privileges');
    await assert.rejects(
      prisma.$queryRawUnsafe('SELECT * FROM public."AdminInvitation"'),
      /permission denied|P2010/i,
      'runtime role cannot directly read Admin invitation token records'
    );

    const pendingInvitationState = await adminPrisma.$queryRawUnsafe(
      'SELECT "id","status","expiresAt" FROM public."AdminInvitation" WHERE "id" = $1',
      'invite-valid'
    );
    assert.equal(pendingInvitationState.length, 1, 'the independent invite-valid fixture remains present');
    assert.equal(pendingInvitationState[0].status, 'PENDING',
      'the independent invite-valid fixture remains pending after the separate bootstrap invitation is accepted');
    const invitationLookup = await prisma.$queryRawUnsafe(
      'SELECT * FROM private.lookup_admin_invitation($1)',
      invitationTokenHash
    );
    assert.equal(invitationLookup.length, 1, 'token bootstrap finds one pending unexpired invitation');
    assert.equal(invitationLookup[0].id, 'invite-valid');
    assert.equal(invitationLookup[0].email, 'valid@example.test');
    assert.equal('tokenHash' in invitationLookup[0], false, 'bootstrap does not return the token hash');
    assert.deepEqual(
      await prisma.$queryRawUnsafe('SELECT * FROM private.lookup_admin_invitation($1)', expiredInvitationTokenHash),
      [],
      'expired invitation token cannot be bootstrapped'
    );
    assert.deepEqual(
      await prisma.$queryRawUnsafe('SELECT * FROM private.lookup_admin_invitation($1)', acceptedInvitationTokenHash),
      [],
      'accepted invitation token cannot be reused'
    );

    // The four-argument token/email bootstrap flow above is the supported
    // invitation acceptance path. Keep invite-valid pending for the later
    // lookup and verify it was not affected by accepting invite-bootstrap.

    const adminRoleA = await requestDbContext.run({ assertion: validA }, () =>
      prisma.$queryRawUnsafe('SELECT private.current_admin_role() AS role')
    );
    const adminRoleB = await requestDbContext.run({ assertion: validB }, () =>
      prisma.$queryRawUnsafe('SELECT private.current_admin_role() AS role')
    );
    assert.equal(adminRoleA[0]?.role, 'SUPER_ADMIN');
    assert.equal(adminRoleB[0]?.role, 'ADMIN');

    const adminAccessRowsB = await requestDbContext.run({ assertion: validB }, () =>
      prisma.$queryRawUnsafe('SELECT "userId", role FROM public."AdminAccess" ORDER BY "userId"')
    );
    assert.deepEqual(adminAccessRowsB, [{ userId: userB, role: 'ADMIN' }], 'ordinary Admin can read only their own AdminAccess row');

    const adminAccessRowsA = await requestDbContext.run({ assertion: validA }, () =>
      prisma.$queryRawUnsafe('SELECT "userId", role FROM public."AdminAccess" ORDER BY "userId"')
    );
    assert.equal(adminAccessRowsA.length, 4, 'Super Admin can read the AdminAccess roster, including pending invitation-created Admin accounts');

    const superAdminInvitationRows = await requestDbContext.run({ assertion: validA }, () =>
      prisma.$queryRawUnsafe('SELECT "id", "email", "status" FROM public."AdminInvitation" ORDER BY "id"')
    );
    assert.equal(superAdminInvitationRows.length, 5, 'Super Admin can manage the invitation roster, including the accepted and expired fixtures');

    const ordinaryAdminInvitationRows = await requestDbContext.run({ assertion: validB }, () =>
      prisma.$queryRawUnsafe('SELECT "id", "email", "status" FROM public."AdminInvitation" ORDER BY "id"')
    );
    assert.deepEqual(ordinaryAdminInvitationRows, [], 'ordinary Admin cannot read the invitation roster');

    await requestDbContext.run({ assertion: validA }, () =>
      prisma.$executeRawUnsafe(
        'INSERT INTO public."AdminInvitation" ("id", "email", "name", "tokenHash", "status", "invitedByUserId", "expiresAt") VALUES ($1, $2, $3, $4, $5, $6, $7)',
        'invite-created-super',
        'created@example.test',
        'Created Invite',
        randomBytes(32).toString('hex'),
        'PENDING',
        userA,
        new Date(Date.now() + 3600000)
      )
    );
    await assert.rejects(
      requestDbContext.run({ assertion: validB }, () =>
        prisma.$executeRawUnsafe(
          'INSERT INTO public."AdminInvitation" ("id", "email", "name", "tokenHash", "status", "invitedByUserId", "expiresAt") VALUES ($1, $2, $3, $4, $5, $6, $7)',
          'invite-created-admin',
          'ordinary@example.test',
          'Ordinary Invite',
          randomBytes(32).toString('hex'),
          'PENDING',
          userB,
          new Date(Date.now() + 3600000)
        )
      ),
      /row-level security|violates row-level security|P2010/i,
      'ordinary Admin cannot create invitations'
    );

    await assert.rejects(
      requestDbContext.run({ assertion: validA }, () =>
        prisma.$queryRawUnsafe('SELECT "tokenHash" FROM public."AdminInvitation"')
      ),
      /permission denied|P2010/i,
      'even Super Admin cannot read stored invitation token hashes'
    );

    const userCannotReadWorkerRows = await requestDbContext.run({ assertion: validA }, async () => {
      const rows = await scopedPrisma.$queryRawUnsafe('SELECT id FROM public.rls_test_worker_resource ORDER BY id');
      return rows.map(row => row.id);
    });
    assert.deepEqual(userCannotReadWorkerRows, [], 'user assertions do not inherit worker queue privileges');

    assert.deepEqual(await visibleSessionIds(workerToken), [], 'worker assertions cannot read user session rows');

    await requestDbContext.run({ assertion: workerToken }, () =>
      scopedPrisma.$executeRawUnsafe(
        'INSERT INTO public.rls_test_worker_resource ("id", "worker_name", "body") VALUES ($1, $2, $3)',
        'trial-reminder-created',
        'trial_reminder',
        'worker created row'
      )
    );
    await assert.rejects(
      requestDbContext.run({ assertion: workerToken }, () =>
        scopedPrisma.$executeRawUnsafe(
          'INSERT INTO public.rls_test_worker_resource ("id", "worker_name", "body") VALUES ($1, $2, $3)',
          'cross-worker-created',
          'announcement_publisher',
          'must be denied'
        )
      ),
      /row-level security|violates row-level security|P2010/i,
      'a worker cannot write rows assigned to another worker'
    );
    const scopedRowsA = await requestDbContext.run({ assertion: validA }, async () => {
      const rows = await scopedPrisma.$queryRawUnsafe('SELECT id FROM public.rls_test_resource ORDER BY id');
      return rows.map(row => row.id);
    });
    assert.deepEqual(scopedRowsA, ['resource-a'], 'Prisma proxy installs transaction-local assertion for ordinary raw queries');

    const scopedSessionIdsA = await requestDbContext.run({ assertion: validA }, async () => {
      const rows = await scopedPrisma.session.findMany({ select: { id: true }, orderBy: { id: 'asc' } });
      return rows.map(row => row.id);
    });
    assert.deepEqual(scopedSessionIdsA, [sessionA, sessionAdminA].sort(), 'Prisma model delegate operations receive all signed same-user sessions');

    const scopedRowsB = await requestDbContext.run({ assertion: validB }, async () => {
      return scopedPrisma.$transaction(async tx => {
        const rows = await tx.$queryRawUnsafe('SELECT id FROM public.rls_test_resource ORDER BY id');
        return rows.map(row => row.id);
      });
    });
    assert.deepEqual(scopedRowsB, ['resource-b'], 'explicit interactive transactions inherit the signed assertion');

    const [concurrentA, concurrentB] = await Promise.all([
      requestDbContext.run({ assertion: validA }, async () => {
        await new Promise(resolve => setTimeout(resolve, 15));
        const rows = await scopedPrisma.$queryRawUnsafe('SELECT id FROM public.rls_test_resource ORDER BY id');
        return rows.map(row => row.id);
      }),
      requestDbContext.run({ assertion: validB }, async () => {
        await new Promise(resolve => setTimeout(resolve, 5));
        const rows = await scopedPrisma.$queryRawUnsafe('SELECT id FROM public.rls_test_resource ORDER BY id');
        return rows.map(row => row.id);
      })
    ]);
    assert.deepEqual(concurrentA, ['resource-a'], 'concurrent request context A stays isolated');
    assert.deepEqual(concurrentB, ['resource-b'], 'concurrent request context B stays isolated');

    let middlewareSignCount = 0;
    const identityMiddleware = createRequestIdentityMiddleware({
      enabled: true,
      lookupSessionIdentity,
      tokenHashFn: value => value,
      signAssertion: ({ userId: id, sessionIds }) => {
        middlewareSignCount += 1;
        return signRequestAssertion({
        userId: id,
        sessionIds,
        secret,
        keyId: 'rls-test-key',
        issuedAt: Math.floor(Date.now() / 1000),
        ttlSeconds: 45
        });
      },
      storage: requestDbContext
    });
    const middlewareRows = await new Promise((resolve, reject) => {
      identityMiddleware(
        { headers: { cookie: 'rp_session=' + tokenHashA + '; rp_admin_session=' + tokenHashAdminA } },
        {},
        async error => {
          if (error) return reject(error);
          try {
            const rows = await scopedPrisma.$queryRawUnsafe('SELECT id FROM public.rls_test_resource ORDER BY id');
            resolve(rows.map(row => row.id));
          } catch (queryError) {
            reject(queryError);
          }
        }
      );
    });
    assert.deepEqual(middlewareRows, ['resource-a'], 'request middleware combines same-user business and Admin sessions');
    assert.ok(middlewareSignCount >= 2, 'the Prisma wrapper refreshes a short-lived assertion for the database operation');

    const conflictingCookieRows = await new Promise((resolve, reject) => {
      identityMiddleware(
        { headers: { cookie: 'rp_session=' + tokenHashA + '; rp_admin_session=' + tokenHashB } },
        {},
        async error => {
          if (error) return reject(error);
          try {
            const rows = await scopedPrisma.$queryRawUnsafe('SELECT id FROM public.rls_test_resource ORDER BY id');
            resolve(rows.map(row => row.id));
          } catch (queryError) {
            reject(queryError);
          }
        }
      );
    });
    assert.deepEqual(conflictingCookieRows, [], 'conflicting user cookies fail closed without database identity');
    assert.deepEqual(await visibleResourceIds(null, userB), [], 'a plain user-id GUC cannot unlock RLS rows');
    await prisma.$transaction(async tx => {
      await tx.$queryRawUnsafe("SELECT set_config('app.request_assertion', $1, TRUE)", validA);
      await tx.$executeRawUnsafe(
        'INSERT INTO public.rls_test_resource ("id", "owner_user_id", "body") VALUES ($1, $2, $3)',
        'resource-a-inserted', userA, 'created by user A'
      );
    });
    await assert.rejects(
      prisma.$transaction(async tx => {
        await tx.$queryRawUnsafe("SELECT set_config('app.request_assertion', $1, TRUE)", validA);
        await tx.$executeRawUnsafe(
          'INSERT INTO public.rls_test_resource ("id", "owner_user_id", "body") VALUES ($1, $2, $3)',
          'resource-cross-tenant-insert', userB, 'should be blocked'
        );
      }),
      /row-level security|violates row-level security|P2010/i,
      'RLS rejects an insert targeting another user'
    );
    assert.equal(
      await prisma.$queryRawUnsafe('SELECT private.current_request_user_id() AS user_id').then(rows => rows[0]?.user_id ?? null),
      null,
      'transaction-local assertion is cleared when the transaction ends'
    );
    assert.equal(await identify(null, userB), null, 'a plain app.user_id GUC cannot impersonate a user');

    const [payloadA, signatureA] = validA.split('.');
    const changedSignature = (signatureA[0] === '0' ? '1' : '0') + signatureA.slice(1);
    assert.equal(await identify(payloadA + '.' + changedSignature), null, 'tampered signature is rejected');

    const changedPayload = signAssertion(
      makeClaims({ userId: userB, sessionIds: [sessionA], now }),
      secret
    ).split('.')[0] + '.' + signatureA;
    assert.equal(await identify(changedPayload), null, 'a payload changed without a new signature is rejected');

    const expired = signAssertion(
      makeClaims({ userId: userA, sessionIds: [sessionA], now, overrides: { iat: now - 90, exp: now - 1 } }),
      secret
    );
    assert.equal(await identify(expired), null, 'expired assertions are rejected');

    const tooLong = signAssertion(
      makeClaims({ userId: userA, sessionIds: [sessionA], now, overrides: { exp: now + 120 } }),
      secret
    );
    assert.equal(await identify(tooLong), null, 'assertions longer than the 60-second maximum are rejected');

    const wrongAudience = signAssertion(
      makeClaims({ userId: userA, sessionIds: [sessionA], now, overrides: { aud: 'wrong-service' } }),
      secret
    );
    assert.equal(await identify(wrongAudience), null, 'wrong audience is rejected');

    const wrongSessionUser = signAssertion(
      makeClaims({ userId: userA, sessionIds: [sessionB], now }),
      secret
    );
    assert.equal(await identify(wrongSessionUser), null, 'session/user mismatch is rejected');

    await adminPrisma.$executeRawUnsafe('DELETE FROM public."Session" WHERE "id" IN ($1, $2)', sessionA, sessionAdminA);
    assert.equal(await identify(validA), null, 'revoked/deleted sessions invalidate an otherwise valid assertion');

    await assert.rejects(
      prisma.$transaction(async tx => {
        await tx.$queryRawUnsafe('SELECT secret FROM private.request_signing_keys');
      }),
      /permission denied|row-level security|not authorized|P2010/i,
      'runtime role cannot read the signing key table'
    );
  } finally {
    await adminPrisma.$executeRawUnsafe('DELETE FROM public."Session" WHERE "id" IN ($1, $2, $3)', sessionA, sessionB, sessionAdminA).catch(() => {});
    await adminPrisma.$executeRawUnsafe('DELETE FROM public."User" WHERE "id" IN ($1, $2)', userA, userB).catch(() => {});
    await adminPrisma.$executeRawUnsafe('DELETE FROM public.rls_test_resource WHERE "id" LIKE $1', 'resource-%').catch(() => {});
    await adminPrisma.$executeRawUnsafe('DELETE FROM public.rls_test_worker_resource WHERE "id" LIKE $1', '%-row%').catch(() => {});
    await adminPrisma.$executeRawUnsafe('DELETE FROM public.rls_test_worker_resource WHERE "id" LIKE $1', '%-created').catch(() => {});
    await adminPrisma.$executeRawUnsafe('DELETE FROM public.rls_test_platform_trial_resource WHERE "id" LIKE $1', 'platform-trial-%').catch(() => {});
    await adminPrisma.$executeRawUnsafe('DELETE FROM public.rls_test_admin_push_delivery_resource WHERE "id" LIKE $1', 'admin-push-%').catch(() => {});
    await adminPrisma.$executeRawUnsafe('DELETE FROM public.rls_test_admin_push_subscription_resource WHERE "id" LIKE $1', 'admin-push-%').catch(() => {});
    await adminPrisma.$executeRawUnsafe('DELETE FROM public.rls_test_admin_push_subscription_resource WHERE "id" = $1', 'platform-subscription-row').catch(() => {});
    await adminPrisma.$executeRawUnsafe('DELETE FROM public.rls_test_webhook_delivery_claim WHERE "id" = $1', 'webhook-delivery-claim').catch(() => {});
    await adminPrisma.$executeRawUnsafe('DELETE FROM public."AdminPushDelivery" WHERE "id" = $1', 'actual-admin-push-delivery').catch(() => {});
    await adminPrisma.$executeRawUnsafe('DELETE FROM public."AdminPushDelivery" WHERE "eventKey" = $1', 'WORKER_ENQUEUE_TEST').catch(() => {});
    await adminPrisma.$executeRawUnsafe('DELETE FROM public."AdminPushSubscription" WHERE "id" IN ($1,$2,$3,$4)', 'push-enqueue-sub-a', 'push-enqueue-sub-b', 'push-enqueue-sub-disabled', 'push-enqueue-sub-inactive').catch(() => {});
    await adminPrisma.$executeRawUnsafe('DELETE FROM public."AdminAccess" WHERE "userId" IN ($1,$2,$3)', 'push-enqueue-user-a', 'push-enqueue-user-b', 'push-enqueue-user-inactive').catch(() => {});
    await adminPrisma.$executeRawUnsafe('DELETE FROM public."User" WHERE "id" IN ($1,$2,$3)', 'push-enqueue-user-a', 'push-enqueue-user-b', 'push-enqueue-user-inactive').catch(() => {});
    await adminPrisma.$executeRawUnsafe('DELETE FROM public."AdminPushSubscription" WHERE "id" IN ($1, $2)', 'actual-admin-push-subscription', 'actual-unrelated-subscription').catch(() => {});
    await adminPrisma.$executeRawUnsafe('DELETE FROM public."AdminWebhookDelivery" WHERE "id" = $1', 'actual-webhook-delivery').catch(() => {});
  await adminPrisma.$executeRawUnsafe('DELETE FROM public."AdminWebhookDelivery" WHERE "id" = $1', 'webhook-test-delivery-rls').catch(() => {});
    await adminPrisma.$executeRawUnsafe('DELETE FROM public."AdminWebhookDelivery" WHERE "id" = $1', 'disabled-webhook-delivery').catch(() => {});
    await adminPrisma.$executeRawUnsafe('DELETE FROM public."AuditLog" WHERE "id" = $1', 'actual-webhook-audit').catch(() => {});
    await adminPrisma.$executeRawUnsafe('DELETE FROM public."AdminWebhookEndpoint" WHERE "id" = $1', 'actual-webhook-endpoint').catch(() => {});
    await adminPrisma.$executeRawUnsafe('DELETE FROM public."AdminWebhookEndpoint" WHERE "id" = $1', 'disabled-webhook-endpoint').catch(() => {});
    await adminPrisma.$executeRawUnsafe('DELETE FROM public."Notification" WHERE "businessId" = $1', 'review-business-a').catch(() => {});
    await adminPrisma.$executeRawUnsafe('DELETE FROM public."ReviewSyncLog" WHERE "businessId" = $1', 'review-business-a').catch(() => {});
    await adminPrisma.$executeRawUnsafe('DELETE FROM public."Review" WHERE "businessId" = $1', 'review-business-a').catch(() => {});
    await adminPrisma.$executeRawUnsafe('DELETE FROM public."Location" WHERE "businessId" = $1', 'review-business-a').catch(() => {});
    await adminPrisma.$executeRawUnsafe('DELETE FROM public."GoogleConnection" WHERE "businessId" = $1', 'review-business-a').catch(() => {});
    await adminPrisma.$executeRawUnsafe('DELETE FROM public."GoogleConnection" WHERE "id" = $1', 'review-connection-user-level').catch(() => {});
    await adminPrisma.$executeRawUnsafe('DELETE FROM public."TrialReminderDelivery" WHERE "businessId" = $1', 'review-business-a').catch(() => {});
    await adminPrisma.$executeRawUnsafe('DELETE FROM public."AdminAnnouncement" WHERE "id" = $1', 'actual-announcement-a').catch(() => {});
    await adminPrisma.$executeRawUnsafe('DELETE FROM public."PlanRequest" WHERE "businessId" = $1', 'review-business-a').catch(() => {});
    await adminPrisma.$executeRawUnsafe('DELETE FROM public."Subscription" WHERE "businessId" IN ($1,$2,$3)', 'platform-trial-business-a', 'platform-trial-business-b', 'platform-trial-business-c').catch(() => {});
    await adminPrisma.$executeRawUnsafe('DELETE FROM public."Business" WHERE "id" IN ($1,$2,$3)', 'platform-trial-business-a', 'platform-trial-business-b', 'platform-trial-business-c').catch(() => {});
    await adminPrisma.$executeRawUnsafe('DELETE FROM public."Subscription" WHERE "businessId" = $1', 'review-business-a').catch(() => {});
    await adminPrisma.$executeRawUnsafe('DELETE FROM public."BusinessMember" WHERE "businessId" = $1', 'review-business-a').catch(() => {});
    await adminPrisma.$executeRawUnsafe('DELETE FROM public."Business" WHERE "id" = $1', 'review-business-a').catch(() => {});
    await adminPrisma.$executeRawUnsafe('DELETE FROM public."User" WHERE "id" = $1', 'review-owner-a').catch(() => {});
    await adminPrisma.$executeRawUnsafe('DELETE FROM public."User" WHERE "id" = $1', 'review-staff-a').catch(() => {});
    await adminPrisma.$executeRawUnsafe('DELETE FROM public.rls_test_public_interaction WHERE "id" LIKE $1', 'interaction-%').catch(() => {});
    await adminPrisma.$executeRawUnsafe('DELETE FROM public.rls_test_public_order_item WHERE "id" LIKE $1', 'order-item-%').catch(() => {});
    await adminPrisma.$executeRawUnsafe('DELETE FROM public.rls_test_public_order WHERE "id" LIKE $1', 'order-%').catch(() => {});
    await adminPrisma.$executeRawUnsafe('DELETE FROM public.rls_test_public_customer WHERE "id" LIKE $1', 'customer-%').catch(() => {});
    await adminPrisma.$executeRawUnsafe('DELETE FROM public.rls_test_public_menu_item WHERE "id" LIKE $1', 'item-%').catch(() => {});
    await adminPrisma.$executeRawUnsafe('DELETE FROM public.rls_test_public_menu WHERE "id" LIKE $1', 'menu-%').catch(() => {});
    await adminPrisma.$executeRawUnsafe('DELETE FROM public.rls_test_public_scan WHERE "id" LIKE $1', 'scan-%').catch(() => {});
    await adminPrisma.$executeRawUnsafe('DELETE FROM public.rls_test_public_qr WHERE "id" LIKE $1', 'qr-public-%').catch(() => {});
    await adminPrisma.$executeRawUnsafe('DELETE FROM public."AdminInvitation" WHERE "id" LIKE $1', 'invite-%').catch(() => {});
    await adminPrisma.$executeRawUnsafe('DELETE FROM public."AuditLog" WHERE "id" IN ($1,$2,$3,$4)', 'rls-invite-audit-new', 'rls-invite-audit-existing', 'rls-wrong-invite-audit', 'rls-invite-audit-replay').catch(() => {});
    await adminPrisma.$executeRawUnsafe('DELETE FROM public."Session" WHERE "userId" IN ($1,$2,$3)', inviteUser, wrongInviteUser, existingInviteUser).catch(() => {});
    await adminPrisma.$executeRawUnsafe('DELETE FROM public."AdminPermission" WHERE "adminAccessId" IN ($1,$2)', 'rls-invite-access-new', 'rls-invite-existing-access').catch(() => {});
    await adminPrisma.$executeRawUnsafe('DELETE FROM public."AdminAccess" WHERE "userId" IN ($1,$2,$3)', inviteUser, wrongInviteUser, existingInviteUser).catch(() => {});
    await adminPrisma.$executeRawUnsafe('DELETE FROM public."User" WHERE "id" IN ($1,$2,$3)', inviteUser, wrongInviteUser, existingInviteUser).catch(() => {});
    await adminPrisma.$executeRawUnsafe('DELETE FROM public."AdminAccess" WHERE "userId" IN ($1, $2)', userA, userB).catch(() => {});
    await adminPrisma.$executeRawUnsafe('DELETE FROM private.worker_identity_keys WHERE "key_id" IN ($1, $2, $3, $4, $5, $6)', 'rls-trial-worker-key', 'rls-announcement-worker-key', 'rls-platform-trial-worker-key', 'rls-admin-push-worker-key', 'rls-webhook-worker-key', 'rls-review-worker-key').catch(() => {});
    await adminPrisma.$executeRawUnsafe('DELETE FROM private.request_signing_keys WHERE "key_id" IN ($1, $2, $3, $4, $5, $6, $7, $8)', 'rls-test-key', 'rls-trial-worker-key', 'rls-announcement-worker-key', 'rls-public-test-key', 'rls-platform-trial-worker-key', 'rls-admin-push-worker-key', 'rls-webhook-worker-key', 'rls-review-worker-key').catch(() => {});
    await prisma.$disconnect();
    await adminPrisma.$disconnect();
  }
});
