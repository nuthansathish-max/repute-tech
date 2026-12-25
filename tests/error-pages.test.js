import test from 'node:test';
import assert from 'node:assert/strict';
import { renderErrorPage } from '../error-pages.js';
import { readFile } from 'node:fs/promises';

test('branded error pages render the expected status and safe user-facing copy', () => {
  for (const [status, heading, label] of [
    [400, 'Something went wrong', 'BAD REQUEST'],
    [401, 'Sign in required', 'UNAUTHENTICATED'],
    [403, 'Access restricted', 'ACCESS DENIED'],
    [404, 'Page not found', 'NOT FOUND'],
    [429, 'Too many attempts', 'SLOW DOWN'],
    [500, 'We hit an unexpected issue', 'SERVER ERROR'],
    [503, 'Temporarily unavailable', 'SERVICE UNAVAILABLE']
  ]) {
    const html = renderErrorPage(status);
    assert.match(html, new RegExp(`<title>${status} ·`));
    assert.ok(html.includes(heading));
    assert.ok(html.includes(label));
    assert.ok(html.includes('reputetechs.in'));
    assert.ok(html.includes('Return to Home'));
    assert.ok(html.includes('Go Back'));
  }
});

test('unknown error statuses safely use the generic server error page', () => {
  const html = renderErrorPage(418);
  assert.match(html, /<title>500 ·/);
  assert.ok(html.includes('We hit an unexpected issue'));
});

test('server uses branded browser error pages while preserving JSON API errors and SPA routing', async () => {
  const server = await readFile(new URL('../server (1).js', import.meta.url), 'utf8');
  assert.match(server, /import \{ renderErrorPage \} from '\.\/error-pages\.js';/);
  assert.ok(server.includes("res.status(404).type('html').set('Cache-Control','no-store').send(renderErrorPage(404))"));
  assert.ok(server.includes("if(req.path.startsWith('/api/')) {"));
  assert.ok(server.includes("const publicMessage = status >= 500"));
  assert.ok(server.includes("'An unexpected server error occurred. Please try again later.'"));
  assert.ok(server.includes("(err.message || 'Request failed')"));
  assert.ok(server.includes("return res.status(status).json({error:publicMessage});"));
  assert.ok(server.includes("res.status(status).type('html').set('Cache-Control','no-store').send(renderErrorPage(status))"));
  assert.ok(server.includes("app.get('/{*splat}'"));
});
