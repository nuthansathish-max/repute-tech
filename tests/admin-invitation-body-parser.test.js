import test from 'node:test';
import assert from 'node:assert/strict';
import express from 'express';
import { parseAdminInvitationJson } from '../admin-invitations.js';

test('Admin invitation JSON parser reads request bodies before the app-wide parser', async t => {
  const app = express();
  app.post('/_test/admin-invitation-json', parseAdminInvitationJson, (req, res) => {
    res.json({ name: req.body?.name, email: req.body?.email });
  });

  const server = app.listen(0);
  t.after(() => new Promise(resolve => server.close(resolve)));

  const { port } = server.address();
  const response = await fetch(`http://127.0.0.1:${port}/_test/admin-invitation-json`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ name: 'Test Admin', email: 'admin@example.com' })
  });

  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), {
    name: 'Test Admin',
    email: 'admin@example.com'
  });
});
