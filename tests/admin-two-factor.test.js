import test from 'node:test';
import assert from 'node:assert/strict';
import { ADMIN_TWO_FACTOR_ENABLED, base32Encode, base32Decode, totp, buildAdminTotpUri, ensureAdminTwoFactorTables } from '../admin-two-factor.js';

// RFC 6238 Appendix B, SHA-1 test secret, represented as Base32.
// The implementation intentionally returns six digits, so compare the
// RFC's eight-digit values modulo 1,000,000.
const rfcSecret = base32Encode(Buffer.from('12345678901234567890', 'ascii'));
const vectors = [
  [59, '287082'],
  [1111111109, '081804'],
  [1111111111, '050471'],
  [1234567890, '005924'],
  [2000000000, '279037'],
  [20000000000, '353130'],
];

test('Base32 encoding and decoding round-trip authenticator secret bytes', () => {
  const bytes = Buffer.from(Array.from({ length: 20 }, (_, i) => (i * 37 + 11) & 255));
  assert.deepEqual(base32Decode(base32Encode(bytes)), bytes);
});

test('TOTP matches RFC 6238 SHA-1 test vectors (six-digit mode)', () => {
  for (const [seconds, expected] of vectors) {
    assert.equal(totp(rfcSecret, seconds * 1000), expected, `RFC vector at ${seconds}s`);
  }
});

test('Google Authenticator enrollment URI uses matching issuer and TOTP parameters', () => {
  const secret = base32Encode(Buffer.from('12345678901234567890', 'ascii'));
  const uri = new URL(buildAdminTotpUri(secret, 'admin@example.com'));
  assert.equal(uri.protocol, 'otpauth:');
  assert.equal(uri.hostname, 'totp');
  assert.equal(uri.pathname, '/Repute%20Tech:admin%40example.com');
  assert.equal(decodeURIComponent(uri.pathname.slice(1)), 'Repute Tech:admin@example.com');
  assert.ok(uri.pathname.includes(':'), 'issuer/account separator must remain a literal colon');
  assert.equal(uri.searchParams.get('secret'), secret);
  assert.equal(uri.searchParams.get('issuer'), 'Repute Tech');
  assert.equal(uri.searchParams.get('algorithm'), 'SHA1');
  assert.equal(uri.searchParams.get('digits'), '6');
  assert.equal(uri.searchParams.get('period'), '30');
});


test('2FA schema initialization is shared across concurrent requests and cached per Prisma client', async () => {
  const statements = [];
  const client = { $executeRawUnsafe: async (sql) => { statements.push(sql); return 0; } };
  await Promise.all([
    ensureAdminTwoFactorTables(client),
    ensureAdminTwoFactorTables(client),
    ensureAdminTwoFactorTables(client)
  ]);
  const firstCount = statements.length;
  assert.equal(firstCount, 10, 'one CREATE, eight additive column checks, and one challenge CREATE');
  await ensureAdminTwoFactorTables(client);
  assert.equal(statements.length, firstCount, 'subsequent calls must not rerun DDL');
});

test('2FA schema initialization can retry after a transient setup failure', async () => {
  let attempts = 0;
  const client = { $executeRawUnsafe: async () => { attempts += 1; if (attempts === 1) throw new Error('temporary database error'); return 0; } };
  await assert.rejects(ensureAdminTwoFactorTables(client), /temporary database error/);
  await ensureAdminTwoFactorTables(client);
  assert.equal(attempts, 11, 'failed first statement is retried, then the remaining nine complete');
});

test('admin 2FA is temporarily disabled without deleting its implementation or records', () => {
  assert.equal(ADMIN_TWO_FACTOR_ENABLED, false);
});
