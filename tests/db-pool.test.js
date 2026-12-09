import test from 'node:test';
import assert from 'node:assert/strict';
import { normalizeDatabaseUrl } from '../db-pool.js';

test('Supabase session pooler URLs are normalized to transaction mode for Prisma', () => {
  const result = new URL(normalizeDatabaseUrl('postgresql://postgres.project:secret@aws-1-ap-south-1.pooler.supabase.com:5432/postgres'));
  assert.equal(result.port, '6543');
  assert.equal(result.searchParams.get('pgbouncer'), 'true');
  assert.equal(result.searchParams.get('connection_limit'), '5');
  assert.equal(result.searchParams.get('pool_timeout'), '30');
});

test('non-Supabase database URLs keep their host and port', () => {
  const result = new URL(normalizeDatabaseUrl('postgresql://app:secret@db.example.com:5432/app'));
  assert.equal(result.hostname, 'db.example.com');
  assert.equal(result.port, '5432');
  assert.equal(result.searchParams.get('pgbouncer'), null);
  assert.equal(result.searchParams.get('connection_limit'), '5');
});

test('existing Supabase transaction pooler URLs retain transaction mode', () => {
  const result = new URL(normalizeDatabaseUrl('postgresql://postgres.project:secret@aws-1-ap-south-1.pooler.supabase.com:6543/postgres?application_name=repute'));
  assert.equal(result.port, '6543');
  assert.equal(result.searchParams.get('pgbouncer'), 'true');
  assert.equal(result.searchParams.get('application_name'), 'repute');
});
