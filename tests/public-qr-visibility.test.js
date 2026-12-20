import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';

test('public QR responses expose only published menus and available menu items', async () => {
  const server = await readFile(new URL('../server (1).js', import.meta.url), 'utf8');
  const qrRoute = server.match(/app\.get\('\/public\/qr\/:slug'[\s\S]*?\}\);/);
  assert.ok(qrRoute, 'public QR route must exist');
  assert.ok(server.includes('if(!qr||!qr.isActive)'), 'inactive QR codes must remain hidden');
  assert.match(qrRoute[0], /menus:\{where:\{isPublished:true\},include:\{items:\{where:\{available:true\}\}\}\}/);
});

test('public menu endpoint continues to filter unavailable items', async () => {
  const server = await readFile(new URL('../server (1).js', import.meta.url), 'utf8');
  const menuRoute = server.match(/app\.get\('\/public\/menu\/:menuId'[\s\S]*?\}\);/);
  assert.ok(menuRoute, 'public menu route must exist');
  assert.match(menuRoute[0], /items:\{where:\{available:true\}/);
});

test('active public QR HTML handler excludes unavailable items', async () => {
  const publicQr = await readFile(new URL('../public-qr.js', import.meta.url), 'utf8');
  assert.match(publicQr, /include:\{items:\{where:\{available:true\},orderBy:\{name:'asc'\}\}\}/);
  assert.match(publicQr, /registerPublicQr\(this\)/);
  assert.match(publicQr, /if\(!qr\|\|!qr\.isActive\|\|!qr\.business\)return res\.status\(404\)/);
  assert.ok(publicQr.indexOf('if(!qr||!qr.isActive||!qr.business)') < publicQr.indexOf('scanCount:{increment:1}'), 'inactive QR codes must be rejected before scan counts are incremented');
});
