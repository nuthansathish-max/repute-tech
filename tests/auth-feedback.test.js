import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';

const html=fs.readFileSync(new URL('../index.html',import.meta.url),'utf8');

test('login and signup provide animated red and green inline feedback',()=>{
  assert.match(html,/#authMsg\.auth-error/);
  assert.match(html,/#authMsg\.auth-success/);
  assert.match(html,/max-height \.22s ease/);
  assert.match(html,/showAuthFeedback\(e\.message\|\|/);
  assert.match(html,/Password correct\. Signed in successfully\./);
});

test('signup shows live password strength without replacing the existing UI theme',()=>{
  assert.match(html,/authPasswordFeedback/);
  assert.match(html,/Strong password\. Good to go\./);
  assert.match(html,/Weak password/);
  assert.match(html,/--bg:#f6f3e9/);
  assert.match(html,/--p:#71866c/);
});

test('auth requests prevent duplicate clicks and expose immediate loading state',()=>{
  assert.match(html,/if\(authRequestPending\)return/);
  assert.match(html,/button\.disabled=true/);
  assert.match(html,/auth-spinner/);
  assert.match(html,/finally\{authRequestPending=false/);
});

test('inline scripts in the login page parse successfully',()=>{
  const scripts=[...html.matchAll(/<script(?:\s[^>]*)?>([\s\S]*?)<\/script>/gi)]
    .map(match=>match[1]).filter(source=>source.trim());
  assert.ok(scripts.length>0,'expected inline scripts');
  for(const source of scripts)assert.doesNotThrow(()=>new vm.Script(source));
});

test('admin login uses the same inline animated feedback without changing its purple theme',async()=>{
  const adminAuth=fs.readFileSync(new URL('../admin-auth.js',import.meta.url),'utf8');
  assert.match(adminAuth,/#passwordFeedback\\.error/);
  assert.match(adminAuth,/#passwordFeedback\\.success/);
  assert.match(adminAuth,/showPasswordFeedback\\(e\\.message/);
  assert.match(adminAuth,/✓ Password correct\\. Signed in successfully\\./);
  assert.match(adminAuth,/background:#5146e5/);
  assert.match(adminAuth,/setTimeout\\(resolve,300\\)/);
  const page=adminAuth.match(/function loginPage\\(\\)\\{[\\s\\S]*?\\n\\}/)?.[0];
  assert.ok(page,'admin login page function exists');
  const script=page.match(/<script>([\\s\\S]*?)<\\/script>/)?.[1];
  assert.ok(script,'admin login inline script exists');
  assert.doesNotThrow(()=>new vm.Script(script));
});

test('business login feedback is positioned immediately after the password field',()=>{
  const password=html.indexOf('id="authPassword"');
  const feedback=html.indexOf('id="authMsg"');
  const submit=html.indexOf('id="authSubmit"');
  assert.ok(password>=0&&feedback>password&&submit>feedback);
  assert.ok(html.indexOf('id="toggleAuth"')>submit);
});
