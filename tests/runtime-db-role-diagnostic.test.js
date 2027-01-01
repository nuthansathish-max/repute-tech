import test from 'node:test';
import assert from 'node:assert/strict';
import { PrismaClient } from '@prisma/client';
import { inspectRuntimeDatabaseRole } from '../runtime-db-role-diagnostic.js';

function prismaReturning(row) {
  return {
    async $queryRaw(strings, ...values) {
      assert.ok(strings.join('').includes('pg_roles'));
      assert.deepEqual(values, []);
      return [row];
    }
  };
}

const safeRow = {
  database_name: 'testing_db',
  session_user: 'repute_app_login',
  current_user: 'repute_app_runtime',
  is_superuser: false,
  bypasses_rls: false,
  owned_public_table_count: 0,
  private_schema_exists: true,
  public_qr_resolver_exists: true,
  can_execute_public_qr_resolver: true
};

test('runtime role diagnostic marks the least-privilege runtime role safe', async () => {
  const report = await inspectRuntimeDatabaseRole(prismaReturning(safeRow));
  assert.equal(report.safeForRestrictedRls, true);
  assert.equal(report.isExpectedRuntimeRole, true);
  assert.equal(report.currentUser, 'repute_app_runtime');
  assert.equal(report.ownedPublicTableCount, 0);
  assert.equal(Object.hasOwn(report, 'databaseUrl'), false);
  assert.equal(JSON.stringify(report).includes('postgres://'), false);
});

test('runtime role diagnostic rejects superuser, BYPASSRLS, and table-owner identities', async () => {
  const unsafeRows = [
    { ...safeRow, is_superuser: true },
    { ...safeRow, bypasses_rls: true },
    { ...safeRow, owned_public_table_count: 1 },
    { ...safeRow, current_user: 'postgres' },
    { ...safeRow, private_schema_exists: false },
    { ...safeRow, public_qr_resolver_exists: false },
    { ...safeRow, can_execute_public_qr_resolver: false }
  ];
  for (const row of unsafeRows) {
    const report = await inspectRuntimeDatabaseRole(prismaReturning(row));
    assert.equal(report.safeForRestrictedRls, false);
  }
});

test('runtime role diagnostic rejects malformed query results and missing Prisma client', async () => {
  await assert.rejects(inspectRuntimeDatabaseRole({}), /tagged \$queryRaw/);
  await assert.rejects(
    inspectRuntimeDatabaseRole({ $queryRaw: async () => [] }),
    /unexpected result/
  );
});

test('runtime role diagnostic executes its catalog query against disposable PostgreSQL', { skip: process.env.RUN_RUNTIME_ROLE_DB_TEST !== 'true' }, async () => {
  const url = process.env.MIGRATION_DATABASE_URL;
  assert.ok(url, 'MIGRATION_DATABASE_URL is required');
  const prisma = new PrismaClient({ datasources: { db: { url } } });
  try {
    const report = await inspectRuntimeDatabaseRole(prisma);
    assert.equal(report.currentUser, 'postgres');
    assert.equal(report.isSuperuser, true);
    assert.equal(report.safeForRestrictedRls, false);
    assert.equal(report.privateSchemaExists, true);
    assert.equal(report.publicQrResolverExists, true);
    assert.equal(report.canExecutePublicQrResolver, true);
  } finally {
    await prisma.$disconnect();
  }
});
