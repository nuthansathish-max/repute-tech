import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';

const html = fs.readFileSync(new URL('../index.html', import.meta.url), 'utf8');
const adminAuth = fs.readFileSync(new URL('../admin-auth.js', import.meta.url), 'utf8');

test('Business login feedback uses a measured-height slide-down animation', () => {
  assert.match(html, /function showAuthFeedback\(message,type\)/);
  assert.match(html, /el\.getAnimations\(\)\.forEach\(animation=>animation\.cancel\(\)\)/);
  assert.match(html, /const targetHeight=el\.scrollHeight/);
  assert.match(html, /el\.animate\(\[\{height:'0px',opacity:0,transform:'translateY\(-12px\)'\}/);
  assert.match(html, /panel\.onfinish=\(\)=>\{el\.style\.height='auto';\}/);
  assert.match(html, /auth-feedback-line/);
  assert.match(html, /auth-feedback-check/);
});

test('Admin login feedback uses the same measured-height slide-down animation', () => {
  assert.match(adminAuth, /function showPasswordFeedback\(message,type\)/);
  assert.match(adminAuth, /el\.getAnimations\(\)\.forEach\(animation=>animation\.cancel\(\)\)/);
  assert.match(adminAuth, /const targetHeight=el\.scrollHeight/);
  assert.match(adminAuth, /el\.animate\(\[\{height:"0px",opacity:0,transform:"translateY\(-12px\)"\}/);
  assert.match(adminAuth, /panel\.onfinish=\(\)=>\{el\.style\.height="auto";\}/);
  assert.match(adminAuth, /feedback-line/);
  assert.match(adminAuth, /feedback-check/);
});

test('both login flows show red errors and green success feedback', () => {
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

test('signup password-strength meter remains live and unchanged', () => {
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
