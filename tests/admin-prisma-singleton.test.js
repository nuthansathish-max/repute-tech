import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';

const sharedClientFiles = [
  'server (1).js',
  'admin-auth.js',
  'admin-invitations.js',
  'admin-management.js',
  'admin-two-factor.js',
  'admin-dangerous-actions.js',
  'manual-subscription-upi.js',
  'notification-preload.js'
];

test('main and Admin modules use the single shared Prisma client', async () => {
  for (const path of sharedClientFiles) {
    const source = await readFile(new URL('../' + path, import.meta.url), 'utf8');
    assert.match(source, /import \\{ prisma \\} from ['"]\\.\\/db\\.js['"]/, path);
    assert.doesNotMatch(source, /new PrismaClient\\s*\\(/, path);
  }
});

test('embedded Admin Accounts layout fills its dashboard frame and has no return link', async () => {
  const source = await readFile(new URL('../admin-invitations.js', import.meta.url), 'utf8');
  assert.match(source, /\\.wrap\\{width:100%;max-width:none;margin:0;padding:0\\}/);
  assert.doesNotMatch(source, /Back to Super Admin dashboard/i);
  assert.match(source, /Admin controls could not load/);
});
