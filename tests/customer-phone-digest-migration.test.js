import test from 'node:test';
import assert from 'node:assert/strict';
import { PrismaClient } from '@prisma/client';

test('customer phone digest migration is additive, nullable, and non-unique', async () => {
  const url = process.env.MIGRATION_DATABASE_URL;
  assert.ok(url, 'MIGRATION_DATABASE_URL is required');
  const prisma = new PrismaClient({ datasources: { db: { url } } });

  try {
    const columns = await prisma.$queryRaw`
      SELECT column_name, is_nullable, data_type
        FROM information_schema.columns
       WHERE table_schema = 'public'
         AND table_name = 'Customer'
         AND column_name IN ('phone', 'phoneHash', 'phoneHashVersion')
       ORDER BY column_name
    `;
    const byName = new Map(columns.map(column => [column.column_name, column]));
    assert.equal(byName.get('phone')?.is_nullable, 'YES');
    assert.equal(byName.get('phoneHash')?.is_nullable, 'YES');
    assert.equal(byName.get('phoneHashVersion')?.is_nullable, 'YES');
    assert.equal(byName.get('phoneHash')?.data_type, 'text');
    assert.equal(byName.get('phoneHashVersion')?.data_type, 'text');

    const indexes = await prisma.$queryRaw`
      SELECT index_class.relname AS index_name, index_info.indisunique AS is_unique,
             pg_get_indexdef(index_info.indexrelid) AS definition
        FROM pg_index index_info
        JOIN pg_class table_class ON table_class.oid = index_info.indrelid
        JOIN pg_class index_class ON index_class.oid = index_info.indexrelid
        JOIN pg_namespace namespace ON namespace.oid = table_class.relnamespace
       WHERE namespace.nspname = 'public'
         AND table_class.relname = 'Customer'
         AND index_class.relname = 'Customer_businessId_phoneHashVersion_phoneHash_idx'
    `;
    assert.equal(indexes.length, 1);
    assert.equal(indexes[0].is_unique, false);
    assert.match(indexes[0].definition, /businessId.*phoneHashVersion.*phoneHash/);

    const legacy = await prisma.$queryRaw`
      SELECT "phone", "phoneHash", "phoneHashVersion"
        FROM public."Customer"
       WHERE "id" = 'legacy-customer'
    `;
    assert.equal(legacy.length, 1);
    assert.equal(legacy[0].phone, '+919999999999');
    assert.equal(legacy[0].phoneHash, null);
    assert.equal(legacy[0].phoneHashVersion, null);
  } finally {
    await prisma.$disconnect();
  }
});
