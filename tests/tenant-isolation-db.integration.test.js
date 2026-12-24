import test from 'node:test';
import assert from 'node:assert/strict';
import { PrismaClient } from '@prisma/client';
import { createTenantGuard } from '../tenantAuth.js';

const databaseUrl = process.env.TENANT_ISOLATION_DATABASE_URL || process.env.DATABASE_URL;
const enabled = process.env.RUN_TENANT_DB_INTEGRATION === 'true';
const prisma = new PrismaClient({ datasources: { db: { url: databaseUrl } } });

function response(){
  return { statusCode:200, body:null,
    status(code){this.statusCode=code;return this;},
    json(body){this.body=body;return this;}
  };
}

// Admin access DDL is unrelated to this tenant test. Intercept only its setup
// statements; all business/resource/membership reads remain real PostgreSQL.
const db = Object.create(prisma);
db.$executeRawUnsafe = async (sql,...args) => {
  if (/CREATE TABLE IF NOT EXISTS "Admin(?:Access|Permission|Invitation)"/.test(sql)) return 0;
  return prisma.$executeRawUnsafe(sql,...args);
};
db.$queryRawUnsafe = async (sql,...args) => {
  if (/SELECT "id","userId","role","isActive" FROM "AdminAccess"/.test(sql)) return [];
  if (/SELECT "permission" FROM "AdminPermission"/.test(sql)) return [];
  return prisma.$queryRawUnsafe(sql,...args);
};

test('two-business database tenant isolation: own resources pass; foreign resources fail closed', {skip:!enabled}, async()=>{
  const suffix = `tenant-it-${process.pid}-${Date.now()}`;
  const ids = { users:[], businesses:[], customers:[], menus:[], reviews:[], orders:[], qrs:[] };
  const guard = createTenantGuard({prisma:db,sessionUser:async req=>req.testUser});
  async function run(userId,path,params={},body={},method='GET'){
    const req={path,method,params,body,testUser:{id:userId}};
    const res=response(); let called=false;
    await guard(req,res,()=>{called=true;});
    return {req,res,called};
  }
  try {
    const userA=await prisma.user.create({data:{email:`${suffix}-a@example.invalid`,name:'Tenant Test A'}});
    const userB=await prisma.user.create({data:{email:`${suffix}-b@example.invalid`,name:'Tenant Test B'}});
    ids.users.push(userA.id,userB.id);
    const businessA=await prisma.business.create({data:{name:'Tenant Test A',type:'RESTAURANT',slug:`${suffix}-a`}});
    const businessB=await prisma.business.create({data:{name:'Tenant Test B',type:'RESTAURANT',slug:`${suffix}-b`}});
    ids.businesses.push(businessA.id,businessB.id);
    await prisma.businessMember.create({data:{userId:userA.id,businessId:businessA.id,role:'OWNER'}});
    await prisma.businessMember.create({data:{userId:userB.id,businessId:businessB.id,role:'OWNER'}});

    const customerA=await prisma.customer.create({data:{businessId:businessA.id,name:'Customer A'}});
    const customerB=await prisma.customer.create({data:{businessId:businessB.id,name:'Customer B'}});
    ids.customers.push(customerA.id,customerB.id);
    const menuA=await prisma.menu.create({data:{businessId:businessA.id,name:'Menu A'}});
    const menuB=await prisma.menu.create({data:{businessId:businessB.id,name:'Menu B'}});
    ids.menus.push(menuA.id,menuB.id);
    const reviewA=await prisma.review.create({data:{businessId:businessA.id,authorName:'Reviewer A',rating:5}});
    const reviewB=await prisma.review.create({data:{businessId:businessB.id,authorName:'Reviewer B',rating:4}});
    ids.reviews.push(reviewA.id,reviewB.id);
    const orderA=await prisma.order.create({data:{businessId:businessA.id,menuId:menuA.id,customerId:customerA.id,orderNumber:`${suffix}-A`,customerName:'Order A',total:'10.00'}});
    const orderB=await prisma.order.create({data:{businessId:businessB.id,menuId:menuB.id,customerId:customerB.id,orderNumber:`${suffix}-B`,customerName:'Order B',total:'20.00'}});
    ids.orders.push(orderA.id,orderB.id);
    const qrA=await prisma.smartQr.create({data:{businessId:businessA.id,name:'QR A',slug:`${suffix}-qr-a`,destination:{type:'menu'}}});
    const qrB=await prisma.smartQr.create({data:{businessId:businessB.id,name:'QR B',slug:`${suffix}-qr-b`,destination:{type:'menu'}}});
    ids.qrs.push(qrA.id,qrB.id);

    const ownCases=[
      ['/api/reviews/'+reviewA.id,{id:reviewA.id}],
      ['/api/orders/'+orderA.id,{id:orderA.id}],
      ['/api/qr/'+qrA.id,{id:qrA.id}],
      ['/api/menus/'+menuA.id,{menuId:menuA.id}],
      ['/api/customers/'+customerA.id,{customerId:customerA.id}]
    ];
    for(const [path,params] of ownCases){
      const result=await run(userA.id,path,params);
      assert.equal(result.called,true,`owner should access own resource ${path}`);
      assert.equal(result.req.businessId,businessA.id);
    }

    for(const method of ['GET','PATCH','DELETE']){
      const foreignCases=[
        ['/api/reviews/'+reviewB.id,{id:reviewB.id}],
        ['/api/orders/'+orderB.id,{id:orderB.id}],
        ['/api/qr/'+qrB.id,{id:qrB.id}],
        ['/api/menus/'+menuB.id,{menuId:menuB.id}],
        ['/api/customers/'+customerB.id,{customerId:customerB.id}]
      ];
      for(const [path,params] of foreignCases){
        const result=await run(userA.id,path,params,{businessId:businessA.id},method);
        assert.equal(result.called,false,`foreign resource must be blocked: ${method} ${path}`);
        assert.equal(result.res.statusCode,403,`foreign resource should return 403: ${method} ${path}`);
      }
    }

    const missing=await run(userA.id,'/api/reviews/'+suffix+'-missing',{id:suffix+'-missing'},{businessId:businessA.id},'PATCH');
    assert.equal(missing.called,false);
    assert.equal(missing.res.statusCode,404);
  } finally {
    // Delete only fixture rows created by this test; cascading relations clean children.
    for(const id of ids.orders) await prisma.order.deleteMany({where:{id}});
    for(const id of ids.reviews) await prisma.review.deleteMany({where:{id}});
    for(const id of ids.qrs) await prisma.smartQr.deleteMany({where:{id}});
    for(const id of ids.menus) await prisma.menu.deleteMany({where:{id}});
    for(const id of ids.customers) await prisma.customer.deleteMany({where:{id}});
    for(const id of ids.businesses) await prisma.business.deleteMany({where:{id}});
    for(const id of ids.users) await prisma.user.deleteMany({where:{id}});
  }
});

test.after(async()=>{await prisma.$disconnect();});
