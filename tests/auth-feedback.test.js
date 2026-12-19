import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';

const html = fs.readFileSync(new URL('../index.html', import.meta.url), 'utf8');
const adminAuth = fs.readFileSync(new URL('../admin-auth.js', import.meta.url), 'utf8');

test('Business login feedback is revealed from a collapsed state on the next animation frame', () => {
  assert.match(html, /#authMsg\{[^}]*max-height:0[^}]*transition:max-height 560ms/);
  assert.match(html, /#authMsg\.auth-visible\{[^}]*max-height:140px/);
  assert.match(html, /function showAuthFeedback\(message,type\)/);
  assert.match(html, /void el\.offsetHeight;requestAnimationFrame\(\(\)=>\{/);
  assert.match(html, /auth-feedback-line/);
  assert.match(html, /auth-feedback-check/);
  assert.doesNotMatch(html, /el\.animate\(\[\{height:/);
});

test('Admin login feedback uses the same CSS transition and forced layout before reveal', () => {
  assert.match(adminAuth, /#passwordFeedback\{[^}]*max-height:0[^}]*transition:max-height 560ms/);
  assert.match(adminAuth, /#passwordFeedback\.visible\{[^}]*max-height:140px/);
  assert.match(adminAuth, /function showPasswordFeedback\(message,type\)/);
  assert.match(adminAuth, /void el\.offsetHeight;requestAnimationFrame\(\(\)=>\{/);
  assert.match(adminAuth, /feedback-line/);
  assert.match(adminAuth, /feedback-check/);
  assert.doesNotMatch(adminAuth, /el\.animate\(\[\{height:/);
});

test('both login flows retain red error and green success feedback', () => {
  assert.match(html, /auth-error/);
  assert.match(html, /auth-success/);
  assert.match(html, /type==='success'\?'auth-success':'auth-error'/);
  assert.match(adminAuth, /type==="success"\?"auth-success":"auth-error"/);
  assert.match(html, /showAuthFeedback\(e\.message/);
  assert.match(adminAuth, /showPasswordFeedback\(e\.message/);
});

test('successful login keeps the success tick visible before navigation', () => {
  assert.match(html, /setTimeout\(resolve,1100\)/);
  assert.match(adminAuth, /setTimeout\(resolve,1100\)/);
  assert.match(html, /check\.textContent='✓'/);
  assert.match(adminAuth, /check\.textContent="✓"/);
});

test('signup password-strength meter remains unchanged', () => {
  assert.match(html, /function updateAuthPasswordStrength\(\)/);
  assert.match(html, /const lengthProgress=Math\.min\(value\.length\/12,1\)\*55/);
  assert.match(html, /const varietyProgress=\(variety\/4\)\*45/);
  assert.match(html, /const strong=value\.length>=8&&variety>=3/);
  assert.match(html, /fill\.style\.width=\(strong\?100:strengthScore\)\+'%'/);
  assert.match(html, /Strong\. Long beats clever\./);
});

test('Admin login restores its button after both success and failure', () => {
  assert.match(adminAuth, /finally\{loginPending=false;button\.disabled=false;button\.textContent="Sign in to Admin Panel";\}/);
});

test('inline scripts in the Business login page parse successfully', () => {
  const scripts = [...html.matchAll(/<script(?:\s[^>]*)?>([\s\S]*?)<\/script>/gi)]
    .map(match => match[1]).filter(source => source.trim());
  assert.ok(scripts.length > 0, 'expected inline scripts');
  for (const source of scripts) assert.doesNotThrow(() => new vm.Script(source));
});

test('the Admin login page script parses successfully', () => {
  const start = adminAuth.indexOf('function loginPage(){');
  const scriptStart = adminAuth.indexOf('<script>', start) + 8;
  const scriptEnd = adminAuth.indexOf('</script>', scriptStart);
  assert.ok(start >= 0 && scriptStart >= 8 && scriptEnd > scriptStart);
  assert.doesNotThrow(() => new vm.Script(adminAuth.slice(scriptStart, scriptEnd)));
});
