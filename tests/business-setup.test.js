import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';

const flow=fs.readFileSync(new URL('../business-account-flow.js',import.meta.url),'utf8');
const index=fs.readFileSync(new URL('../index.html',import.meta.url),'utf8');
const wizard=fs.readFileSync(new URL('../subscription-kyc-wizard.js',import.meta.url),'utf8');

test('onboarding offers plan, business type and business detail sections',()=>{
  assert.match(flow,/<h2>Choose your subscription<\/h2>/);
  assert.match(flow,/<h2>What type of business do you run\?<\/h2>/);
  assert.match(flow,/<h2>Business details<\/h2>/);
  assert.match(flow,/id="businessName"/);
  assert.match(flow,/id="businessPhone"/);
  assert.match(flow,/id="businessAddress"/);
});

test('existing owner subscription setup updates the same owned business',()=>{
  assert.match(flow,/\/subscription-setup/);
  assert.match(flow,/\/api\/businesses\/update-subscription-profile/);
  assert.match(flow,/members:\{some:\{userId:user\.id,role:'OWNER'\}\}/);
  assert.match(flow,/tx\.business\.update\(\{where:\{id:businessId\}/);
  assert.doesNotMatch(flow,/deleteMany|business\.delete\(/);
});

test('existing dashboard has a guided, clickable subscription KYC flow',()=>{
  for(const step of ['Choose plan','Business type','Business details','Review'])assert.ok(index.includes(step));
  for(let n=0;n<4;n++)assert.ok(index.includes('data-kyc-panel="'+n+'"'));
  assert.match(index,/id="kycNext"/);
  assert.match(index,/id="kycBack"/);
  assert.match(index,/data-kyc-step="3"/);
  assert.match(index,/subscription-kyc-wizard\.js/);
  assert.match(wizard,/state\.unlocked/);
  assert.match(wizard,/showPage\('subscriptionPayment'\)/);
  assert.match(wizard,/loadSubscriptionPayment\(\)/);
  assert.match(wizard,/state\.planCode==='CUSTOM'/);
});

test('existing owner profile is prefilled through an owner-only API and preserved on renewal',()=>{
  assert.match(flow,/\/api\/businesses\/subscription-profile/);
  assert.match(flow,/members:\{some:\{userId:user\.id,role:'OWNER'\}\}/);
  assert.match(wizard,/businesses\/subscription-profile\?businessId=/);
  assert.match(wizard,/businesses\/update-subscription-profile/);
  assert.match(wizard,/Your existing reviews, customers, menus, QR codes, orders/);
  assert.doesNotMatch(wizard,/deleteMany|business\.delete\(/);
});

test('expired-trial Buy Now opens the dashboard wizard without creating another account',()=>{
  assert.ok(index.includes("function continueAfterTrial(){if(!businessId){toast('Your business could not be identified. Please refresh and try again.');return}showPage('pricing')}"));
  assert.doesNotMatch(index,/function continueAfterTrial\(\)\{[^}]*location\.href='\/subscription-setup/);
  assert.match(index,/Complete your subscription payment/);
});

test('dashboard subscription wizard JavaScript parses',()=>{
  assert.doesNotThrow(()=>new vm.Script(wizard,{filename:'subscription-kyc-wizard.js'}));
});
