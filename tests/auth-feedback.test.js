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
  const scripts=[...html.matchAll(/<script(?:\\s[^>]*)?>([\\s\\S]*?)<\\/script>/gi)]
    .map(match=>match[1]).filter(source=>source.trim());
  assert.ok(scripts.length>0,'expected inline scripts');
  for(const source of scripts)assert.doesNotThrow(()=>new vm.Script(source));
});
