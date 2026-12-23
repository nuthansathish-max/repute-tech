import test from 'node:test';
import assert from 'node:assert/strict';
import { sendAdminPasswordResetEmail, sendAdminPasswordChangedEmail } from '../admin-password-recovery-email.js';

const env={RESEND_API_KEY:'re_test_key',RESEND_FROM:'Repute Tech <no-reply@example.com>',RESEND_REPLY_TO:'support@example.com'};

test('Admin reset email sends a HTTPS one-time link through Resend',async()=>{
  let sent;
  const result=await sendAdminPasswordResetEmail({
    to:'admin@example.com',name:'Admin User',resetUrl:'https://reputetechs.in/admin-reset-password?token=abc',
    expiresAt:new Date('2030-01-01T00:00:00Z')
  },{env,fetchImpl:async(url,options)=>{sent={url,options};return {ok:true,json:async()=>({id:'email_123'})};}});
  assert.deepEqual(result,{id:'email_123'});
  assert.equal(sent.url,'https://api.resend.com/emails');
  const body=JSON.parse(sent.options.body);
  assert.equal(body.to[0],'admin@example.com');
  assert.match(body.text,/admin-reset-password/);
  assert.match(body.html,/Reset Admin password/);
  assert.equal(sent.options.headers.Authorization,'Bearer re_test_key');
});

test('Admin reset email rejects non-HTTPS links',async()=>{
  await assert.rejects(()=>sendAdminPasswordResetEmail({
    to:'admin@example.com',name:'Admin',resetUrl:'http://example.com/reset',expiresAt:new Date()
  },{env,fetchImpl:async()=>({ok:true,json:async()=>({id:'x'})})}),/HTTPS/);
});

test('Admin recovery email requires server-side Resend configuration',async()=>{
  await assert.rejects(()=>sendAdminPasswordResetEmail({
    to:'admin@example.com',name:'Admin',resetUrl:'https://reputetechs.in/reset',expiresAt:new Date()
  },{env:{},fetchImpl:async()=>({ok:true,json:async()=>({id:'x'})})}),/RESEND_API_KEY/);
});

test('password-change notice uses the same Resend transport',async()=>{
  let body;
  await sendAdminPasswordChangedEmail({to:'admin@example.com',name:'Admin'},{env,fetchImpl:async(_url,options)=>{body=JSON.parse(options.body);return {ok:true,json:async()=>({id:'email_456'})};}});
  assert.equal(body.subject,'Your Repute Tech Admin password was changed');
});
