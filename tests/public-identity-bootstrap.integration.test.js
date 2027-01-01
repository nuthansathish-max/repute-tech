import test from 'node:test';
import assert from 'node:assert/strict';
import { PrismaClient } from '@prisma/client';
import { randomBytes } from 'node:crypto';
import { createPublicRequestIdentity } from '../public-request-identity.js';
import { createDatabasePublicQrResolver } from '../public-qr-bootstrap-resolver.js';

const enabled = process.env.RUN_PUBLIC_IDENTITY_BOOTSTRAP_TEST === 'true';

test('restricted runtime resolves only active QR identity and published available menu IDs', { skip: !enabled }, async () => {
  const runtime = new PrismaClient({ datasources: { db: { url: process.env.DATABASE_URL } } });
  const admin = new PrismaClient({ datasources: { db: { url: process.env.ADMIN_DATABASE_URL } } });

  try {
    const role = await runtime.$queryRawUnsafe(
      "SELECT current_user AS role, has_table_privilege(current_user, 'public.rls_bootstrap_smart_qr', 'SELECT') AS can_read_qr, has_table_privilege(current_user, 'public.rls_bootstrap_menu', 'SELECT') AS can_read_menu, has_table_privilege(current_user, 'public.rls_bootstrap_menu_item', 'SELECT') AS can_read_items"
    );
    assert.equal(role[0]?.role, 'repute_app_runtime');
    assert.equal(role[0]?.can_read_qr, false);
    assert.equal(role[0]?.can_read_menu, false);
    assert.equal(role[0]?.can_read_items, false);

    const active = await runtime.$queryRawUnsafe(
      'SELECT * FROM private.resolve_public_qr_identity($1)', 'public-slug-a'
    );
    assert.equal(active.length, 1);
    assert.equal(active[0].qr_id, 'qr-public-a');
    assert.equal(active[0].business_id, 'business-a');
    assert.deepEqual(active[0].menus, [
      { id: 'menu-a-published', itemIds: ['item-a-available'] }
    ]);

    const inactive = await runtime.$queryRawUnsafe(
      'SELECT * FROM private.resolve_public_qr_identity($1)', 'inactive-slug'
    );
    assert.equal(inactive.length, 0);

    const missing = await runtime.$queryRawUnsafe(
      'SELECT * FROM private.resolve_public_qr_identity($1)', 'not-a-real-slug'
    );
    assert.equal(missing.length, 0);

    const otherBusiness = await runtime.$queryRawUnsafe(
      'SELECT * FROM private.resolve_public_qr_identity($1)', 'public-slug-b'
    );
    assert.equal(otherBusiness.length, 1);
    assert.equal(otherBusiness[0].business_id, 'business-b');
    assert.deepEqual(otherBusiness[0].menus, [
      { id: 'menu-b-published', itemIds: ['item-b-available'] }
    ]);

    await assert.rejects(
      runtime.$queryRawUnsafe('SELECT "slug" FROM public.rls_bootstrap_smart_qr LIMIT 1')
    );

    const ownership = await admin.$queryRawUnsafe(
      "SELECT r.rolcanlogin, r.rolsuper, r.rolbypassrls, pg_has_role('repute_app_runtime', r.oid, 'MEMBER') AS runtime_is_member FROM pg_roles r WHERE r.rolname = 'public_identity_owner'"
    );
    assert.equal(ownership.length, 1);
    assert.equal(ownership[0].rolcanlogin, false);
    assert.equal(ownership[0].rolsuper, false);
    assert.equal(ownership[0].rolbypassrls, false);
    assert.equal(ownership[0].runtime_is_member, false);

    const functionOwner = await admin.$queryRawUnsafe(
      "SELECT pg_get_userbyid(p.proowner) AS owner FROM pg_proc p JOIN pg_namespace n ON n.oid=p.pronamespace WHERE n.nspname='private' AND p.proname='resolve_public_qr_identity'"
    );
    assert.equal(functionOwner[0]?.owner, 'public_identity_owner');

    const signingSecret = randomBytes(32).toString('hex');
    const phoneHashSecret = randomBytes(32).toString('hex');
    const keyId = 'public-bootstrap-integration-key';
    await admin.$executeRawUnsafe(
      'INSERT INTO private.request_signing_keys (key_id, secret, enabled) VALUES ($1, $2, TRUE)',
      keyId,
      signingSecret
    );

    const resolvePublicQr = createDatabasePublicQrResolver({ prisma: runtime });
    const identity = createPublicRequestIdentity({
      resolvePublicQr,
      assertionSecret: signingSecret,
      phoneHashSecret,
      keyId
    });
    const orderIdentity = await identity.issueOrder(
      'public-slug-a',
      ['item-a-available'],
      '+91 98765 43210'
    );
    assert.equal(orderIdentity.qrId, 'qr-public-a');
    assert.equal(orderIdentity.businessId, 'business-a');
    assert.deepEqual(orderIdentity.menuIds, ['menu-a-published']);

    const verified = await runtime.$transaction(async tx => {
      await tx.$queryRawUnsafe(
        "SELECT set_config('app.request_assertion', $1, TRUE)",
        orderIdentity.assertion
      );
      const rows = await tx.$queryRawUnsafe(
        'SELECT private.assertion_claims() AS claims'
      );
      return rows[0]?.claims;
    });
    assert.equal(verified?.actor_type, 'public');
    assert.equal(verified?.public_scope, 'public_order');
    assert.equal(verified?.qr_id, 'qr-public-a');
    assert.equal(verified?.business_id, 'business-a');
    assert.equal(verified?.menu_id, 'menu-a-published');
    assert.equal(verified?.customer_phone_hash?.length, 64);
    assert.equal(verified?.order_id, orderIdentity.orderId);
    assert.equal(verified?.interaction_id, orderIdentity.interactionId);
    assert.equal(JSON.stringify(verified).includes('+919876543210'), false);
  } finally {
    await Promise.all([runtime.$disconnect(), admin.$disconnect()]);
  }
});
