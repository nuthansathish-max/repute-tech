import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';

const html=fs.readFileSync(new URL('../index.html',import.meta.url),'utf8');

test('login and signup provide animated red and green inline feedback',()=>{
  assert.match(html,/#authMsg\.auth-error/);
  assert.match(html,/#authMsg\.auth-success/);
  assert.match(html,/max-height \.3s ease/);
  assert.match(html,/showAuthFeedback\(e\.message\|\|/);
  assert.match(html,/void el\.offsetWidth/);
  assert.match(html,/Password correct\. Signed in successfully\./);
});

test('signup shows live password strength without replacing the existing UI theme',()=>{
  assert.match(html,/authPasswordFeedback/);
  assert.match(html,/Strong\. Long beats clever\./);
  assert.match(html,/Keep going/);
  assert.match(html,/--bg:#f6f3e9/);
  assert.match(html,/--p:#71866c/);
});


test('signup password strength uses animated underline, glowing tick and created state',()=>{
  assert.match(html,/auth-strength-track/);
  assert.match(html,/auth-strength-check/);
  assert.match(html,/auth-strength-fill/);
  assert.match(html,/auth-strength-status/);
  assert.ok(html.includes("#authPasswordFeedback.visible{max-height:104px;"));
  assert.doesNotMatch(html,/margin:-23px auto/);
  assert.match(html,/Strong\. Long beats clever\./);
  assert.match(html,/@keyframes authCheckPop/);
  assert.match(html,/showSignupCreated\(\)/);
  assert.match(html,/setTimeout\(\(\)=>\{location\.href=d\.onboardingUrl\|\|'\/business-setup';\},850\)/);
});

test('Admin password feedback animates its red and green input states',()=>{
  const adminAuth=fs.readFileSync(new URL('../admin-auth.js',import.meta.url),'utf8');
  assert.match(adminAuth,/@keyframes feedbackSlide/);
  assert.match(adminAuth,/@keyframes feedbackPop/);
  assert.match(adminAuth,/feedback-check/);
  assert.ok(adminAuth.includes("el.replaceChildren()"));
  assert.match(adminAuth,/input\.classList\.add\(type==="success"\?"auth-success":"auth-error"\)/);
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

test('admin login uses animated inline feedback and preserves its purple theme',()=>{
  const adminAuth=fs.readFileSync(new URL('../admin-auth.js',import.meta.url),'utf8');
  assert.ok(adminAuth.includes('#passwordFeedback.error'));
  assert.ok(adminAuth.includes('#passwordFeedback.success'));
  assert.ok(adminAuth.includes('showPasswordFeedback(e.message'));
  assert.ok(adminAuth.includes('✓ Password correct. Signed in successfully.'));
  assert.ok(adminAuth.includes('background:#5146e5'));
  assert.ok(adminAuth.includes('setTimeout(resolve,1100)'));
  const start=adminAuth.indexOf('function loginPage(){');
  const scriptStart=adminAuth.indexOf('<script>',start)+8;
  const scriptEnd=adminAuth.indexOf('</script>',scriptStart);
  assert.ok(start>=0&&scriptStart>=8&&scriptEnd>scriptStart);
  assert.doesNotThrow(()=>new vm.Script(adminAuth.slice(scriptStart,scriptEnd)));
});

test('business login feedback is positioned immediately after the password field',()=>{
  const password=html.indexOf('id="authPassword"');
  const feedback=html.indexOf('id="authMsg"');
  const submit=html.indexOf('id="authSubmit"');
  assert.ok(password>=0&&feedback>password&&submit>feedback);
  assert.ok(html.indexOf('id="toggleAuth"')>submit);
});


test('signup strength meter progresses with password length and character variety',()=>{
  assert.match(html,/const lengthProgress=Math\.min\(value\.length\/12,1\)\*55/);
  assert.match(html,/const varietyProgress=\(variety\/4\)\*45/);
  assert.match(html,/fill\.style\.width=\(strong\?100:strengthScore\)\+'%'/);
  assert.match(html,/const strong=value\.length>=8&&variety>=3/);
  assert.match(html,/transition:width \.34s cubic-bezier/);
});

test('admin feedback collapses and reflows before replaying each animation',()=>{
  const adminAuth=fs.readFileSync(new URL('../admin-auth.js',import.meta.url),'utf8');
  assert.match(adminAuth,/el\.className="";el\.replaceChildren\(\)/);
  assert.match(adminAuth,/void el\.offsetWidth;el\.className="visible \"\+type/);
});


test('business login feedback slides below password and shows a success tick',()=>{
  assert.match(html,/#authMsg \.auth-feedback-line/);
  assert.match(html,/#authMsg\.auth-success \.auth-feedback-check/);
  assert.match(html,/function showAuthFeedback\(message,type\).*el\.replaceChildren\(\)/);
  assert.match(html,/void el\.offsetWidth;el\.className='sub auth-visible '/);
});


test('business login feedback CSS is valid and its animated line is rendered',()=>{
  const style=html.slice(html.indexOf('<style>'),html.indexOf('</style>'));
  assert.doesNotMatch(style,/\\\\n\\s*#authMsg/);
  assert.match(style,/#authMsg \.auth-feedback-line\{display:block/);
  assert.match(style,/@keyframes authFeedbackSlide/);
  assert.match(style,/@keyframes authCheckPop/);
});

test('admin login feedback line has a visible block box for its animation',()=>{
  const adminAuth=fs.readFileSync(new URL('../admin-auth.js',import.meta.url),'utf8');
  assert.match(adminAuth,/#passwordFeedback \.feedback-line\{display:block;width:100%;height:3px/);
  assert.match(adminAuth,/@keyframes feedbackSlide/);
  assert.match(adminAuth,/@keyframes feedbackPop/);
});


test('both login feedback panels slide down as complete panels and delay success navigation for the tick',()=>{
  assert.match(html,/#authMsg\.auth-visible\{[^}]*animation:authFeedbackDrop \.52s/);
  assert.match(html,/@keyframes authFeedbackDrop/);
  assert.match(html,/#authMsg\.auth-success \.auth-feedback-check\{display:inline-flex;animation:authCheckPop \.38s \.48s/);
  assert.match(html,/if\(d\.twoFactorRequired\)\{showAuthFeedback\([\s\S]*?setTimeout\(resolve,1100\)/);
  const adminAuth=fs.readFileSync(new URL('../admin-auth.js',import.meta.url),'utf8');
  assert.match(adminAuth,/#passwordFeedback\.visible\{[^}]*animation:adminFeedbackDrop \.52s/);
  assert.match(adminAuth,/@keyframes adminFeedbackDrop/);
  assert.match(adminAuth,/#passwordFeedback\.success \.feedback-check\{display:inline-flex;animation:feedbackPop \.38s \.48s/);
  assert.match(adminAuth,/setTimeout\(resolve,1100\)/);
});


test('business and admin feedback panels use measured-height slide animations instead of max-height-only effects',()=>{\n  assert.match(html,/el\.animate\(\[\{height:'0px',opacity:0,transform:'translateY\(-12px\)'\}/);\n  assert.match(html,/const targetHeight=el\.scrollHeight/);\n  assert.match(html,/panel\.onfinish=\(\)=>\{el\.style\.height='auto';\}/);\n  const adminAuth=fs.readFileSync(new URL('../admin-auth.js',import.meta.url),'utf8');\n  assert.match(adminAuth,/el\.animate\(\[\{height:"0px",opacity:0,transform:"translateY\(-12px\)"\}/);\n  assert.match(adminAuth,/const targetHeight=el\.scrollHeight/);\n  assert.match(adminAuth,/panel\.onfinish=\(\)=>\{el\.style\.height="auto";\}/);\n  assert.match(html,/auth-feedback-line/);\n  assert.match(adminAuth,/feedback-check/);\n});\n