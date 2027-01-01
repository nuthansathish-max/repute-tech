import test from 'node:test';
import assert from 'node:assert/strict';
import { PrismaClient } from '@prisma/client';

const enabled = process.env.RUN_PUBLIC_IDENTITY_BOOTSTRAP_TEST === 'true';

test('restricted runtime resolves only active QR identity and published available menu IDs', { skip: !enabled }, async () => {
  const runtime = new PrismaClient({ datasources: { db: { url: process.env.DATABASE_URL } } });
  const admin = new PrismaClient({ datasources: { db: { url: process.env.ADMIN_DATABASE_URL } } });

  try {
    const role = await runtime.$queryRawUnsafe(
      "SELECT current_user AS role, has_table_privilege(current_user, 'public.\"SmartQr\"', 'SELECT') AS can_read_qr, has_table_privilege(current_user, 'public.\"Menu\"', 'SELECT') AS can_read_menu, has_table_privilege(current_user, 'public.\"MenuItem\"', 'SELECT') AS can_read_items"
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
      runtime.$queryRawUnsafe('SELECT "slug" FROM public."SmartQr" LIMIT 1')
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
  } finally {
    await Promise.all([runtime.$disconnect(), admin.$disconnect()]);
  }
});
