import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';

test('WhatsApp campaign preview verifies business membership before reading customer data', async () => {
  const server = await readFile(new URL('../server (1).js', import.meta.url), 'utf8');
  const routeStart = server.indexOf("app.post('/api/whatsapp/campaigns/preview'");
  assert.notEqual(routeStart, -1, 'preview route exists');
  const routeEnd = server.indexOf("app.post('/api/whatsapp/campaigns/send'", routeStart);
  assert.notEqual(routeEnd, -1, 'send route follows preview route');
  const route = server.slice(routeStart, routeEnd);
  const authorization = route.indexOf('prisma.business.findFirst');
  const customerRead = route.indexOf('prisma.customer.findMany');
  assert.ok(authorization >= 0, 'business authorization query exists');
  assert.ok(customerRead > authorization, 'customer records are not read before authorization');
  assert.ok(route.includes('...(await businessScope(req))'), 'authorization is scoped to the signed-in user membership');
  assert.ok(route.includes("return res.status(403).json({error:'Business access denied'})"), 'unauthorized business requests are rejected');
});
