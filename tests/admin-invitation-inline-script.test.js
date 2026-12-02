import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';

const source = await readFile(new URL('../admin-invitations.js', import.meta.url), 'utf8');

test('embedded invitation composer does not inject raw newlines into a quoted JS string', () => {
  const start = source.indexOf('const body="Hello "+name+",');
  const end = source.indexOf(';const mailto=', start);
  assert.notEqual(start, -1, 'invitation body declaration exists');
  assert.ok(end > start, 'invitation body declaration ends before mailto construction');
  const bodyExpression = source.slice(start, end);
  assert.match(bodyExpression, /String\\.fromCharCode\\(10\\)/);
  assert.doesNotMatch(bodyExpression, /\\n/);
  assert.doesNotMatch(bodyExpression, /\r/);
});

test('email composer hands off navigation to the top-level page synchronously', () => {
  assert.ok(source.includes('try{window.top.location.href=mailto;}catch{window.location.href=mailto;}'));
});
