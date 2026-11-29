import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';

const flow=fs.readFileSync(new URL('../business-account-flow.js',import.meta.url),'utf8');
const index=fs.readFileSync(new URL('../index.html',import.meta.url),'utf8');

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

test('expired-trial Buy Now goes to profile and plan setup, then payment',()=>{
  assert.match(index,/location\.href='\/subscription-setup\?businessId='/);
  assert.match(index,/subscriptionRequestId/);
  assert.match(index,/Complete your subscription payment/);
});
