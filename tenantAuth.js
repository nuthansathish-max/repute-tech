import { hasGlobalSuperAdminAccess } from './admin-access.js';

export function createTenantGuard({prisma, sessionUser}){
  const publicApiPrefixes=['/api/auth/','/api/customer/','/api/whatsapp/webhook/','/api/plans/'];
  const publicApiExact=new Set(['/api/auth/config-status','/api/auth/login','/api/auth/signup','/api/auth/logout','/api/auth/me','/api/public/orders']);

  const isPublic=(path)=>{
    if(publicApiExact.has(path)) return true;
    if(publicApiPrefixes.some(prefix=>path.startsWith(prefix))) return true;
    if(path==='/api/qr' || path==='/api/qr/') return false;
    if(path.startsWith('/api/qr/') && path.endsWith('/scan')) return true;
    // These handlers perform their own session + business-membership checks.
    // Excluding them here prevents the generic guard from rejecting valid
    // parameterized requests before their handlers can resolve the business.
    if(path==='/api/business/status') return true;
    if(/^\/api\/businesses\/[^/]+\/(?:status|orders)$/.test(path)) return true;
    return false;
  };

  const needsTenant=(req)=>{
    const path=req.path;
    if(!path.startsWith('/api/')) return false;
    if(isPublic(path)) return false;
    if(path==='/api/businesses' || path==='/api/me/businesses') return false;
    if(path==='/api/google/status') return false;
    if(path==='/api/notifications' || path.startsWith('/api/notifications/')) return false;
    if(path==='/api/plan-requests' && req.method==='GET') return false;
    if(path.startsWith('/api/admin/')) return false;
    return true;
  };

  function targetsExistingResource(req){
    const path=String(req.path||'');
    if(req.params?.qrId || req.params?.menuId || req.params?.customerId) return true;
    if(!req.params?.id) return false;
    return path.includes('/reviews/') || path.includes('/plan-requests/') ||
      (path.includes('/qr/') && !path.endsWith('/scan')) || path.startsWith('/api/orders/');
  }

  async function resolveBusinessId(req){
    if(req.params.businessId) return String(req.params.businessId);

    // Resolve the tenant from the target resource before considering any
    // caller-supplied businessId. A body value must never change the scope
    // of an existing review, plan request, QR code, order, menu, or customer.
    if(req.params.id){
      const id=String(req.params.id);
      if(req.path.includes('/reviews/')){
        const row=await prisma.review.findUnique({where:{id},select:{businessId:true}});
        return row?.businessId||null;
      }
      if(req.path.includes('/plan-requests/')){
        const row=await prisma.planRequest.findUnique({where:{id},select:{businessId:true}});
        return row?.businessId||null;
      }
      if(req.path.includes('/qr/')){
        const row=await prisma.smartQr.findUnique({where:{id},select:{businessId:true}});
        return row?.businessId||null;
      }
      if(req.path.startsWith('/api/orders/')){
        const row=await prisma.order.findUnique({where:{id},select:{businessId:true}});
        return row?.businessId||null;
      }
    }

    if(req.params.qrId){
      const row=await prisma.smartQr.findUnique({where:{id:String(req.params.qrId)},select:{businessId:true}});
      return row?.businessId||null;
    }
    if(req.params.menuId){
      const row=await prisma.menu.findUnique({where:{id:String(req.params.menuId)},select:{businessId:true}});
      return row?.businessId||null;
    }
    if(req.params.customerId){
      const row=await prisma.customer.findUnique({where:{id:String(req.params.customerId)},select:{businessId:true}});
      return row?.businessId||null;
    }

    // Body tenant IDs are accepted only for create-style routes that do not
    // target an existing tenant-owned resource.
    if(req.body?.businessId) return String(req.body.businessId);
    return null;
  }

  function adminFeatureForPath(path){
    path=String(path||'').toLowerCase();
    if(path.includes('google')) return 'GOOGLE';
    if(path.includes('whatsapp')) return 'WHATSAPP';
    if(path.includes('ai')) return 'AI';
    if(path.includes('review')) return 'REVIEWS';
    if(path.includes('order')) return 'ORDERS';
    if(path.includes('billing')||path.includes('pos')||path.includes('invoice')) return 'BILLING';
    if(path.includes('menu')) return 'MENU';
    if(path.includes('qr')) return 'QR';
    return null;
  }

  async function enforceAdminFeature(req,user,businessId){
    const feature=adminFeatureForPath(req.path);
    if(!feature||!businessId) return true;
    const rows=await prisma.$queryRawUnsafe(
      `SELECT COALESCE("adminFeatureFlags", '{}'::jsonb) AS flags FROM "Business" WHERE "id"=$1 LIMIT 1`,
      String(businessId)
    );
    let flags=rows?.[0]?.flags??{};
    if(typeof flags==='string'){try{flags=JSON.parse(flags)}catch{flags={}}}
    if(!flags||typeof flags!=='object'||Array.isArray(flags))flags={};
    if(flags[feature]===false){
      req.adminFeatureDisabled=feature;
      return false;
    }
    return true;
  }

  return async function tenantGuard(req,res,next){
    try{
      if(!needsTenant(req)) return next();
      const user=await sessionUser(req);
      if(!user) return res.status(401).json({error:'Authentication required'});
      req.user=req.user||user;
      if(await hasGlobalSuperAdminAccess(prisma,user.id)) return next();
      let businessId=await resolveBusinessId(req);
      // A missing target resource must not fall through to the user's first
      // business (or a caller-supplied body businessId). Fail closed instead.
      if(!businessId && targetsExistingResource(req)){
        return res.status(404).json({error:'Resource not found'});
      }
      if(!businessId){
        const owned=await prisma.business.findFirst({
          where:{members:{some:{userId:user.id}}},
          orderBy:{createdAt:'asc'},
          select:{id:true}
        });
        businessId=owned?.id||null;
      }
      if(!businessId) return res.status(400).json({error:'Business context is required'});
      if(!(await enforceAdminFeature(req,user,businessId))){
        const feature=req.adminFeatureDisabled||'FEATURE';
        return res.status(403).json({
          error:`This feature has been disabled by the platform administrator.`,
          feature,
          featureDisabled:true
        });
      }
      const member=await prisma.businessMember.findUnique({where:{userId_businessId:{userId:user.id,businessId}},select:{id:true,role:true}});
      if(!member) return res.status(403).json({error:'Business access denied'});
      req.businessId=businessId;
      req.businessMember=member;
      next();
    }catch(err){next(err)}
  };
}
