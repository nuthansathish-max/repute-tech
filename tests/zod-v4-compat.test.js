import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { z } from 'zod';

test('Zod v4 supports the validation APIs used by the application', () => {
  const signup = z.object({
    name: z.string().trim().min(2).max(80),
    email: z.string().trim().email(),
    password: z.string().min(8).max(200)
  });
  assert.deepEqual(signup.parse({
    name: 'Repute Owner',
    email: 'owner@example.com',
    password: 'correct-horse-battery'
  }), {
    name: 'Repute Owner',
    email: 'owner@example.com',
    password: 'correct-horse-battery'
  });

  const invalid = signup.safeParse({ name: 'x', email: 'invalid', password: 'short' });
  assert.equal(invalid.success, false);
  const flattened = z.flattenError(invalid.error);
  assert.ok(Array.isArray(flattened.fieldErrors.name));
  assert.ok(Array.isArray(flattened.fieldErrors.email));
});

test('record schemas use the required key and value schemas in Zod v4', () => {
  const metadata = z.record(z.string(), z.any());
  assert.deepEqual(metadata.parse({ source: 'qr', count: 2 }), { source: 'qr', count: 2 });
});

test('date, enum, array and coercion validators used by API routes remain available', () => {
  assert.equal(z.string().datetime().parse('2026-12-20T09:00:00.000Z'), '2026-12-20T09:00:00.000Z');
  assert.equal(z.enum(['OWNER', 'STAFF']).parse('OWNER'), 'OWNER');
  assert.deepEqual(z.array(z.string()).min(1).parse(['customer-1']), ['customer-1']);
  assert.equal(z.coerce.number().nonnegative().parse('12'), 12);
});

test('production API entrypoints import Zod and use the supported error formatter', async () => {
  const [bootstrap, server, manifest] = await Promise.all([
    readFile(new URL('../bootstrap.js', import.meta.url), 'utf8'),
    readFile(new URL('../server (1).js', import.meta.url), 'utf8'),
    readFile(new URL('../package.json', import.meta.url), 'utf8')
  ]);
  assert.match(bootstrap, /import \{ z \} from 'zod';/);
  assert.match(server, /import \{ z \} from 'zod';/);
  assert.match(manifest, /"zod": "\^4\.6\.6"/);
  assert.ok(!bootstrap.includes('p.error.flatten()'));
  assert.ok(!server.includes('p.error.flatten()'));
  assert.ok(server.includes('z.record(z.string(), z.any())'));
});
