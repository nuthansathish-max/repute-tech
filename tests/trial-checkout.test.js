import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';

const html = fs.readFileSync(new URL('../index.html', import.meta.url), 'utf8');

test('all inline dashboard scripts parse successfully', () => {
  const scripts = [...html.matchAll(/<script\\b(?![^>]*\\bsrc=)[^>]*>([\\s\\S]*?)<\\/script>/gi)];
  assert.ok(scripts.length > 0, 'expected inline application scripts');
  for (const [index, match] of scripts.entries()) {
    assert.doesNotThrow(() => new vm.Script(match[1], { filename: 'index-inline-' + index + '.js' }));
  }
});

test('trial-ended page uses Repute Tech brand and preserves the existing workspace', () => {
  assert.match(html, /repute<span>techs\\.in<\\/span>/);
  assert.match(html, /existing business profile, reviews, customers, menus and orders remain preserved/i);
  assert.match(html, /Choose a Plan · Continue/);
});

test('existing owners have a separate manual payment step after plan selection', () => {
  assert.match(html, /id="subscriptionPayment"/);
  assert.match(html, /id="subscriptionUtr"/);
  assert.match(html, /id="subscriptionProof"/);
  assert.match(html, /async function loadSubscriptionPayment/);
  assert.match(html, /async function submitSubscriptionPayment/);
  assert.match(html, /async function resumeSubscriptionPayment/);
});

test('trial expiry gate permits only the plan and payment journey', () => {
  assert.match(html, /!\\['trialEnded','pricing','subscriptionPayment','settings'\\]\\.includes\\(page\\)/);
});
