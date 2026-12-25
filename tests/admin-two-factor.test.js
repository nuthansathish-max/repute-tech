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


test('2FA schema compatibility helper performs no runtime DDL', async () => {
  const client = { $executeRawUnsafe: async () => { throw new Error('runtime DDL must not execute'); } };
  const results = await Promise.all([
    ensureAdminTwoFactorTables(client),
    ensureAdminTwoFactorTables(client),
    ensureAdminTwoFactorTables(client)
  ]);
  assert.deepEqual(results, [true, true, true]);
});

test('admin 2FA is temporarily disabled without deleting its implementation or records', () => {
  assert.equal(ADMIN_TWO_FACTOR_ENABLED, false);
});
