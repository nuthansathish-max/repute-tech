import test from 'node:test';
import assert from 'node:assert/strict';
import { createTenantGuard } from '../tenantAuth.js';

function makeResponse(){
  return {
    statusCode:200,
    payload:null,
    status(code){this.statusCode=code;return this;},
    json(value){this.payload=value;return this;}
  };
}

function makePrisma({reviewBusinessId='business-b', member=null}={}){
  const calls={memberLookups:[], reviewLookups:[], fallbackLookups:0};
  return {
    calls,
    $executeRawUnsafe:async()=>0,
    $queryRawUnsafe:async()=>[],
    review:{findUnique:async(args)=>{calls.reviewLookups.push(args);return reviewBusinessId?{businessId:reviewBusinessId}:null;}},
    planRequest:{findUnique:async()=>null},
    smartQr:{findUnique:async()=>null},
    order:{findUnique:async()=>null},
    menu:{findUnique:async()=>null},
    customer:{findUnique:async()=>null},
    businessMember:{findUnique:async(args)=>{calls.memberLookups.push(args);return member;}},
    business:{findFirst:async()=>{calls.fallbackLookups++;return {id:'business-a'};}}
  };
}

test('tenant guard scopes an existing resource by its owner, not a conflicting body businessId', async()=>{
  const prisma=makePrisma({reviewBusinessId:'business-b',member:null});
  const guard=createTenantGuard({prisma,sessionUser:async()=>({id:'user-a'})});
  const req={path:'/api/reviews/review-b',method:'PATCH',params:{id:'review-b'},body:{businessId:'business-a'}};
  const res=makeResponse();
  let nextCalled=false;

  await guard(req,res,()=>{nextCalled=true;});

  assert.equal(nextCalled,false);
  assert.equal(res.statusCode,403);
  assert.deepEqual(prisma.calls.memberLookups[0].where,{
    userId_businessId:{userId:'user-a',businessId:'business-b'}
  });
  assert.equal(prisma.calls.reviewLookups.length,1);
  assert.equal(prisma.calls.fallbackLookups,0);
});

test('tenant guard still accepts an explicit body businessId for create-style routes', async()=>{
  const prisma=makePrisma({reviewBusinessId:null,member:{id:'membership-a',role:'OWNER'}});
  const guard=createTenantGuard({prisma,sessionUser:async()=>({id:'user-a'})});
  const req={path:'/api/custom-action',method:'POST',params:{},body:{businessId:'business-a'}};
  const res=makeResponse();
  let nextCalled=false;

  await guard(req,res,()=>{nextCalled=true;});

  assert.equal(nextCalled,true);
  assert.equal(req.businessId,'business-a');
  assert.equal(req.businessMember.role,'OWNER');
  assert.equal(prisma.calls.fallbackLookups,0);
});

test('tenant guard fails closed for an unknown resource instead of falling back to the first business', async()=>{
  const prisma=makePrisma({reviewBusinessId:null,member:{id:'membership-a',role:'OWNER'}});
  const guard=createTenantGuard({prisma,sessionUser:async()=>({id:'user-a'})});
  const req={path:'/api/reviews/missing-review',method:'PATCH',params:{id:'missing-review'},body:{businessId:'business-a'}};
  const res=makeResponse();
  let nextCalled=false;

  await guard(req,res,()=>{nextCalled=true;});

  assert.equal(nextCalled,false);
  assert.equal(res.statusCode,404);
  assert.deepEqual(res.payload,{error:'Resource not found'});
  assert.equal(prisma.calls.memberLookups.length,0);
  assert.equal(prisma.calls.fallbackLookups,0);
});
