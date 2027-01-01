import 'dotenv/config';
import express from 'express';
import cors from 'cors';
import helmet from 'helmet';
import morgan from 'morgan';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { z } from 'zod';
import { prisma, lookupSessionIdentity } from './db.js';
import { createRequestIdentityMiddleware } from './request-identity-middleware.js';
import { hashPassword, verifyPassword, randomToken, tokenHash, setSessionCookie, clearSessionCookie, getCookie, encrypt } from './auth.js';
import { googleAuthUrl, exchangeCode, googleUser, googleAccounts, googleLocations, oauthState } from './google.js';
import { syncLocationReviews, mockSyncLocationReviews, analyzeAndDraft, publishGoogleReply } from './reviewPipeline.js';
import { startReviewSyncScheduler } from './scheduler.js';
import { startPlatformTrialAlertScheduler } from './platform-trial-alert-scheduler.js';
import { startTrialReminderScheduler } from './trial-reminder-scheduler.js';
import { aiReviewAnalysis } from './aiProvider.js';
import { whatsappConfigured, verifyMetaWebhook, verifyMetaSignature, sendText, sendTemplate } from './whatsapp.js';
import { businessPermissionMiddleware } from './business-permissions.js';
import { isPlanFeatureEnabled } from './feature-entitlements.js';
import { queueAdminPushEvent } from './admin-push.js';
import { ADMIN_TWO_FACTOR_ENABLED, getAdminTwoFactor, startAdminTwoFactorChallenge } from './admin-two-factor.js';
import { getAdminAccessForUser, getAdminAccessStatusForUser, hasAdminPermission } from './admin-access.js';
import { publishDueAnnouncements, startAnnouncementScheduler } from './announcement-service.js';
import { createRateLimiter, isAllowedFrontendAssetPath } from './security-middleware.js';
import { renderErrorPage } from './error-pages.js';
import { sendAdminPasswordResetEmail, sendAdminPasswordChangedEmail } from './admin-password-recovery-email.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const app = express();
import customerJourneyRouter from './customerJourney.js';

// Render terminates TLS at its edge proxy. Trust only the nearest proxy so
// Express rate limits use the originating client IP rather than the proxy IP.
app.set('trust proxy', 1);

// The request-scoped RLS identity path stays disabled until its database
// bootstrap function, restricted runtime role, and signing key are deployed.
// Setting the flag explicitly opts in; a missing/weak key prevents startup.
if (process.env.RLS_REQUEST_CONTEXT_ENABLED === 'true') {
  if (Buffer.byteLength(String(process.env.RLS_IDENTITY_HMAC_KEY || ''), 'utf8') < 32) {
    throw new Error('RLS_IDENTITY_HMAC_KEY must contain at least 32 bytes when RLS request context is enabled');
  }
  app.use(createRequestIdentityMiddleware({
    enabled: true,
    lookupSessionIdentity
  }));
}

const configuredFrontendOrigins = String(process.env.FRONTEND_ORIGIN || '')
  .split(',')
  .map(value => value.trim())
  .filter(Boolean)
  .map(value => {
    try { return new URL(value).origin; } catch { return null; }
  })
  .filter(Boolean);
const allowedFrontendOrigins = new Set([
  'https://reputetechs.in',
  'https://www.reputetechs.in',
  'https://repute-tech-in.onrender.com',
  ...configuredFrontendOrigins
]);
if (process.env.NODE_ENV !== 'production') {
  allowedFrontendOrigins.add('http://localhost:3000');
  allowedFrontendOrigins.add('http://localhost:5173');
  allowedFrontendOrigins.add('http://127.0.0.1:3000');
}

app.use(helmet({ contentSecurityPolicy: false }));
app.use(cors({
  origin(origin, callback) {
    if (!origin || allowedFrontendOrigins.has(origin)) return callback(null, true);
    return callback(new Error('Origin not allowed by CORS'));
  },
  credentials: true
}));

// Authentication endpoints receive separate per-IP limits to slow password
// guessing, automated account creation and repeated authenticator-code attempts.
app.use('/api/auth/login', createRateLimiter({
  name: 'auth-login', windowMs: 15 * 60 * 1000, max: 10,
  message: 'Too many sign-in attempts. Please wait 15 minutes and try again.'
}));
app.use('/api/auth/signup', createRateLimiter({
  name: 'auth-signup', windowMs: 60 * 60 * 1000, max: 5,
  message: 'Too many account creation attempts. Please wait and try again.'
}));
app.use('/api/auth/2fa/verify-login', createRateLimiter({
  name: 'auth-two-factor', windowMs: 10 * 60 * 1000, max: 8,
  message: 'Too many verification attempts. Please wait 10 minutes and try again.'
}));
app.use('/api/admin/two-factor/enable', createRateLimiter({
  name: 'admin-two-factor-enable', windowMs: 10 * 60 * 1000, max: 8,
  message: 'Too many verification attempts. Please wait 10 minutes and try again.'
}));
app.use('/api/admin/two-factor/disable', createRateLimiter({
  name: 'admin-two-factor-disable', windowMs: 10 * 60 * 1000, max: 5,
  message: 'Too many security-change attempts. Please wait 10 minutes and try again.'
}));
// Public QR feedback is anonymous; apply a per-IP limit to reduce review spam.
app.use('/api/customer/feedback', createRateLimiter({
  name: 'public-customer-feedback', windowMs: 15 * 60 * 1000, max: 10,
  message: 'Too many feedback submissions. Please wait 15 minutes and try again.'
}));
// Meta WhatsApp webhook: verification uses GET, event delivery uses POST with raw-body signature validation.
app.get('/api/whatsapp/webhook',(req,res)=>{
  const challenge=verifyMetaWebhook(req.query['hub.mode'],req.query['hub.verify_token'],req.query['hub.challenge']);
  if(challenge) return res.status(200).send(challenge);
  return res.sendStatus(403);
});
app.post('/api/whatsapp/webhook',express.raw({type:'application/json',limit:'2mb'}),async(req,res)=>{
  try{
    const signature=String(req.get('x-hub-signature-256')||'');
    if(!verifyMetaSignature(req.body,signature)) return res.sendStatus(401);
    const payload=JSON.parse(req.body.toString('utf8'));
    for(const entry of (payload.entry||[])) for(const change of (entry.changes||[])){
      const value=change.value||{};
      for(const status of (value.statuses||[])){
        const update={};
        if(status.status==='sent') update.status='SENT';
        if(status.status==='delivered') update.status='DELIVERED';
        if(status.status==='read') update.status='READ';
        if(status.status==='failed') { update.status='FAILED'; update.errorCode=String(status.errors?.[0]?.code||'UNKNOWN'); update.errorMessage=status.errors?.[0]?.title||'WhatsApp delivery failed'; }
        if(Object.keys(update).length){
          if(update.status==='DELIVERED') update.deliveredAt=new Date();
          if(update.status==='READ') update.readAt=new Date();
          await prisma.campaignMessage.updateMany({where:{providerMessageId:String(status.id)},data:update});
          const msg=await prisma.campaignMessage.findFirst({where:{providerMessageId:String(status.id)}});
          if(msg) await prisma.customerInteraction.create({data:{customerId:msg.customerId,type:`WHATSAPP_${update.status}`,channel:'WHATSAPP',metadata:{messageId:msg.id}}}).catch(()=>{});
        }
      }
    }
    res.sendStatus(200);
  }catch(e){ console.error('WhatsApp webhook error',e); res.sendStatus(400); }
});
app.use(express.json({limit:'1mb'}));
app.use(businessPermissionMiddleware);
app.use(morgan('dev'));

app.get('/health', (_req,res)=>res.json({ok:true,service:'repute-tech.in-api',version:'1.9.6'}));

async function sessionUser(req){
  const token=getCookie(req,'rp_session'); if(!token)return null;
  const s=await prisma.session.findUnique({where:{tokenHash:tokenHash(token)},include:{user:true}});
  if(!s || s.expiresAt<new Date()){if(s)await prisma.session.delete({where:{id:s.id}}).catch(()=>{});return null;}
  return s.user;
}
async function auth(req,res,next){try{const user=await sessionUser(req);if(!user)return res.status(401).json({error:'Authentication required'});req.user=user;next();}catch(e){next(e)}}
async function requireAdmin(req,res,permission){
  const accessStatus=await getAdminAccessStatusForUser(prisma,req.user.id);
  if(accessStatus&&!accessStatus.isActive){res.status(403).json({error:'Admin access has been deactivated.'});return false;}
  const access=await getAdminAccessForUser(prisma,req.user.id);
  if(!access){res.status(403).json({error:'An active Admin access grant is required.'});return false;}
  if(!permission){res.status(403).json({error:'A specific Admin permission is required.'});return false;}
  if(!hasAdminPermission(access,permission)){res.status(403).json({error:'This action requires the '+permission+' permission.'});return false;}
  return true;
}
async function isSuperAdminAccess(userId){
  const access=await getAdminAccessForUser(prisma,userId);
  return access?.role==='SUPER_ADMIN';
}

async function businessScope(req){
  return await isSuperAdminAccess(req.user.id)?{}:{members:{some:{userId:req.user.id}}};
}
async function canAccessReviewBusiness(req,businessId){
  if(!businessId)return false;
  return Boolean(await prisma.business.findFirst({where:{id:String(businessId),...(await businessScope(req))},select:{id:true}}));
}
function signedState(userId){const raw=`${userId}.${Date.now()}`;const sig=tokenHash(raw);return Buffer.from(`${raw}.${sig}`).toString('base64url')}
function verifyState(state){const raw=Buffer.from(state,'base64url').toString();const parts=raw.split('.');if(parts.length!==3)return null;const [userId,ts,sig]=parts;if(Date.now()-Number(ts)>10*60*1000)return null;if(sig!==tokenHash(`${userId}.${ts}`))return null;return userId}

const signupSchema=z.object({name:z.string().min(2).max(80),email:z.string().email(),password:z.string().min(8).max(200)});
app.post('/api/auth/signup',async(req,res,next)=>{try{const p=signupSchema.safeParse(req.body);if(!p.success)return res.status(400).json({error:z.flattenError(p.error)});const email=p.data.email.toLowerCase();const exists=await prisma.user.findUnique({where:{email}});if(exists)return res.status(409).json({error:'Email already registered'});const user=await prisma.user.create({data:{name:p.data.name,email,passwordHash:hashPassword(p.data.password)}});const token=randomToken();await prisma.session.create({data:{tokenHash:tokenHash(token),userId:user.id,expiresAt:new Date(Date.now()+14*864e5)}});setSessionCookie(res,token);res.status(201).json({user:{id:user.id,name:user.name,email:user.email,role:user.role},onboardingRequired:true,onboardingUrl:'/business-setup'})}catch(e){next(e)}});
app.post('/api/auth/login',async(req,res,next)=>{try{const p=z.object({email:z.string().email(),password:z.string().min(1)}).safeParse(req.body);if(!p.success)return res.status(400).json({error:'Invalid login'});const user=await prisma.user.findUnique({where:{email:p.data.email.toLowerCase()}});if(!user?.passwordHash||!verifyPassword(p.data.password,user.passwordHash))return res.status(401).json({error:'Invalid email or password'});const accessStatus=await getAdminAccessStatusForUser(prisma,user.id);const adminAccess=await getAdminAccessForUser(prisma,user.id);if(ADMIN_TWO_FACTOR_ENABLED && adminAccess){const twoFactor=await getAdminTwoFactor(user.id);if(twoFactor?.enabled){clearSessionCookie(res);await startAdminTwoFactorChallenge(user.id,res);return res.json({twoFactorRequired:true,user:{id:user.id,name:user.name,email:user.email,role:user.role}})}const setupToken=randomToken();await prisma.session.create({data:{tokenHash:tokenHash(setupToken),userId:user.id,expiresAt:new Date(Date.now()+15*60*1000)}});setSessionCookie(res,setupToken,1);return res.json({twoFactorSetupRequired:true,user:{id:user.id,name:user.name,email:user.email,role:user.role}})}const token=randomToken();await prisma.session.create({data:{tokenHash:tokenHash(token),userId:user.id,expiresAt:new Date(Date.now()+14*864e5)}});setSessionCookie(res,token);res.json({user:{id:user.id,name:user.name,email:user.email,role:user.role}})}catch(e){next(e)}});

const adminRecoveryResponse={ok:true,message:'If an eligible Admin account exists, a recovery link will be sent.'};
app.post('/api/admin/recovery/request',createRateLimiter({
  name:'admin-password-recovery-request',windowMs:15*60*1000,max:5,
  message:'Too many recovery requests. Please wait 15 minutes and try again.'
}),async(req,res,next)=>{
  res.set('Cache-Control','no-store');
  try{
    const email=String(req.body?.email||'').trim().toLowerCase();
    if(!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email))return res.status(202).json(adminRecoveryResponse);
    const user=await prisma.user.findUnique({where:{email},select:{id:true,email:true,name:true}});
    if(!user)return res.status(202).json(adminRecoveryResponse);
    const accessStatus=await getAdminAccessStatusForUser(prisma,user.id);
    const adminAccess=await getAdminAccessForUser(prisma,user.id);
    if(!adminAccess||(accessStatus&&!accessStatus.isActive))return res.status(202).json(adminRecoveryResponse);

    const now=new Date();
    await prisma.adminPasswordReset.updateMany({where:{userId:user.id,usedAt:null},data:{usedAt:now}});
    const rawToken=randomToken();
    const expiresAt=new Date(Date.now()+30*60*1000);
    await prisma.adminPasswordReset.create({data:{userId:user.id,tokenHash:tokenHash(rawToken),expiresAt}});
    await prisma.auditLog.create({data:{actorUserId:null,action:'ADMIN_PASSWORD_RESET_REQUESTED',entity:'User',entityId:user.id,metadata:{delivery:'EMAIL_OR_TEST_PREVIEW'}}});

    const testPreviewAllowed=process.env.RENDER_SERVICE_NAME==='reputetech-admin-testing'
      && process.env.ADMIN_RECOVERY_TEST_MODE==='true'
      && String(process.env.ADMIN_RECOVERY_TEST_EMAIL||'').trim().toLowerCase()===email;
    const baseUrl=process.env.ADMIN_RECOVERY_BASE_URL
      || (process.env.RENDER_SERVICE_NAME==='reputetech-admin-testing'
        ? 'https://reputetech-admin-testing.onrender.com'
        : 'https://reputetechs.in');
    const parsedBase=new URL(baseUrl);
    if(parsedBase.protocol!=='https:')throw new Error('Admin recovery base URL must use HTTPS');
    const resetUrl=new URL('/admin-reset-password',parsedBase.origin);
    resetUrl.hash='token='+encodeURIComponent(rawToken);

    const emailConfigured=Boolean(process.env.RESEND_API_KEY&&process.env.RESEND_FROM&&process.env.RESEND_REPLY_TO);
    if(testPreviewAllowed&&!emailConfigured){
      return res.status(202).json({...adminRecoveryResponse,testOnlyResetUrl:resetUrl.toString()});
    }
    try{
      await sendAdminPasswordResetEmail({to:user.email,name:user.name,resetUrl:resetUrl.toString(),expiresAt});
    }catch(emailError){
      console.warn('Admin password recovery email unavailable:',String(emailError?.message||'email delivery failed').slice(0,180));
      if(testPreviewAllowed){
        return res.status(202).json({...adminRecoveryResponse,testOnlyResetUrl:resetUrl.toString()});
      }
      await prisma.adminPasswordReset.updateMany({where:{tokenHash:tokenHash(rawToken),usedAt:null},data:{usedAt:new Date()}});
    }
    return res.status(202).json(adminRecoveryResponse);
  }catch(error){next(error)}
});

app.post('/api/admin/recovery/reset',createRateLimiter({
  name:'admin-password-recovery-reset',windowMs:15*60*1000,max:10,
  message:'Too many password reset attempts. Please wait 15 minutes and try again.'
}),async(req,res,next)=>{
  res.set('Cache-Control','no-store');
  try{
    const token=String(req.body?.token||'');
    const password=String(req.body?.password||'');
    if(!/^[a-f0-9]{64}$/i.test(token)||password.length<8||password.length>200){
      return res.status(400).json({error:'This recovery link is invalid or expired. Request a new link.'});
    }
    const now=new Date();
    const reset=await prisma.adminPasswordReset.findFirst({
      where:{tokenHash:tokenHash(token),usedAt:null,expiresAt:{gt:now}},
      include:{user:{select:{id:true,email:true,name:true}}}
    });
    if(!reset)return res.status(400).json({error:'This recovery link is invalid or expired. Request a new link.'});
    const accessStatus=await getAdminAccessStatusForUser(prisma,reset.userId);
    const adminAccess=await getAdminAccessForUser(prisma,reset.userId);
    if(!adminAccess||(accessStatus&&!accessStatus.isActive))return res.status(400).json({error:'This recovery link is invalid or expired. Request a new link.'});
    const passwordHash=hashPassword(password);
    try{
      await prisma.$transaction(async tx=>{
        const claimed=await tx.adminPasswordReset.updateMany({
          where:{id:reset.id,usedAt:null,expiresAt:{gt:now}},
          data:{usedAt:now}
        });
        if(claimed.count!==1)throw new Error('RECOVERY_TOKEN_ALREADY_USED');
        await tx.user.update({where:{id:reset.userId},data:{passwordHash}});
        await tx.session.deleteMany({where:{userId:reset.userId}});
        await tx.adminPasswordReset.updateMany({
          where:{userId:reset.userId,id:{not:reset.id},usedAt:null},
          data:{usedAt:now}
        });
        await tx.auditLog.create({data:{
          actorUserId:null,action:'ADMIN_PASSWORD_RESET_COMPLETED',entity:'User',entityId:reset.userId,
          metadata:{method:'ONE_TIME_EMAIL_LINK',sessionsRevoked:true}
        }});
      });
    }catch(error){
      if(error?.message==='RECOVERY_TOKEN_ALREADY_USED')return res.status(400).json({error:'This recovery link is invalid or expired. Request a new link.'});
      throw error;
    }
    await sendAdminPasswordChangedEmail({to:reset.user.email,name:reset.user.name}).catch(error=>{
      console.warn('Admin password change notification unavailable:',String(error?.message||'email delivery failed').slice(0,180));
    });
    clearSessionCookie(res);
    const clearAdminCookie=['rp_admin_session=','Max-Age=0','Path=/','HttpOnly','SameSite=Lax'];
    if(process.env.NODE_ENV==='production')clearAdminCookie.push('Secure');
    res.append('Set-Cookie',clearAdminCookie.join('; '));
    return res.json({ok:true});
  }catch(error){next(error)}
});

app.post('/api/auth/logout',async(req,res,next)=>{try{const token=getCookie(req,'rp_session');if(token)await prisma.session.deleteMany({where:{tokenHash:tokenHash(token)}});clearSessionCookie(res);res.json({ok:true})}catch(e){next(e)}});
app.get('/api/auth/me',async(req,res,next)=>{try{const user=await sessionUser(req);if(!user)return res.status(401).json({error:'Not signed in'});res.json({user:{id:user.id,name:user.name,email:user.email,role:user.role}})}catch(e){next(e)}});

app.get('/auth/google',auth,(req,res,next)=>{try{res.redirect(googleAuthUrl(signedState(req.user.id)))}catch(e){next(e)}});
app.get('/auth/google/callback',async(req,res,next)=>{try{const userId=verifyState(String(req.query.state||''));if(!userId)return res.status(400).send('Invalid or expired Google OAuth state.');const token=await exchangeCode(String(req.query.code||''));const profile=await googleUser(token.access_token);await prisma.googleConnection.create({data:{userId,accessTokenEnc:encrypt(token.access_token),refreshTokenEnc:token.refresh_token?encrypt(token.refresh_token):undefined,expiresAt:token.expires_in?new Date(Date.now()+token.expires_in*1000):undefined,scope:token.scope}});const accounts=await googleAccounts(token.access_token);const first=accounts.accounts?.[0];let locations=[];if(first)locations=(await googleLocations(token.access_token,first.name)).locations||[];res.redirect(`/settings?google=connected&accounts=${encodeURIComponent(JSON.stringify({profile,accounts:accounts.accounts||[],locations}))}`)}catch(e){next(e)}});

app.get('/api/google/status',auth,async(req,res,next)=>{try{const c=await prisma.googleConnection.findFirst({where:{userId:req.user.id},orderBy:{createdAt:'desc'}});res.json({connected:!!c,expiresAt:c?.expiresAt||null,scope:c?.scope||null})}catch(e){next(e)}});

app.get('/api/businesses/:businessId/owner-profile',auth,async(req,res,next)=>{try{
  const adminAccess=await getAdminAccessForUser(prisma,req.user.id);const isAdmin=adminAccess?hasAdminPermission(adminAccess,'TENANTS_VIEW'):false;
  const business=await prisma.business.findFirst({where:{id:String(req.params.businessId),...(isAdmin?{}:{members:{some:{userId:req.user.id}}})},select:{id:true}});
  if(!business)return res.status(403).json({error:'Business access denied'});
  const members=await prisma.businessMember.findMany({where:{businessId:business.id},include:{user:{select:{id:true,name:true,email:true,role:true}}}});
  const owner=members.find(m=>String(m.role||'').toUpperCase()==='OWNER')||members[0];
  if(!owner?.user)return res.status(404).json({error:'Business owner information not found'});
  res.set('Cache-Control','no-store');res.json({businessId:business.id,name:owner.user.name,email:owner.user.email,role:owner.role||owner.user.role});
}catch(e){next(e)}});
app.get('/api/businesses',auth,async (req,res,next)=>{try{const selected=String(getCookie(req,'rp_business_id')||req.query.businessId||'').trim();const where=await businessScope(req);const businesses=await prisma.business.findMany({where,include:{locations:true,subscription:true},orderBy:{name:'asc'}});if(selected){const index=businesses.findIndex(b=>b.id===selected);if(index>0){const [chosen]=businesses.splice(index,1);businesses.unshift(chosen);}}res.json(businesses);}catch(e){next(e)}});
app.get('/api/businesses/:businessId/dashboard',auth,async (req,res,next)=>{try{
 const {businessId}=req.params; const allowed=await prisma.business.findFirst({where:{id:businessId,...(await businessScope(req))}});if(!allowed)return res.status(404).json({error:'Business not found'});
 const [business,reviews,customers,qr,campaigns,totalReviews]=await Promise.all([prisma.business.findUnique({where:{id:businessId},include:{locations:true,subscription:true}}),prisma.review.findMany({where:{businessId},orderBy:{createdAt:'desc'},take:10}),prisma.customer.count({where:{businessId}}),prisma.smartQr.aggregate({where:{businessId},_sum:{scanCount:true}}),prisma.campaign.aggregate({where:{businessId},_sum:{sentCount:true,deliveredCount:true}}),prisma.review.count({where:{businessId}})]);
 const avg=reviews.length?reviews.reduce((s,r)=>s+r.rating,0)/reviews.length:0;const positive=reviews.filter(r=>r.rating>=4).length;
 const featureKeys=['REVIEWS','AI','QR','MENU','CUSTOMERS','WHATSAPP','ADVANCEDANALYTICS','ORDERS','BILLING'];
 const featureEntitlements=Object.fromEntries(await Promise.all(featureKeys.map(async feature=>[feature,await isPlanFeatureEnabled(businessId,feature)])));
 res.json({business,recentReviews:reviews,featureEntitlements,metrics:{reviewCount:totalReviews,averageRating:Number(avg.toFixed(1)),customers,qrScans:qr._sum.scanCount??0,messagesSent:campaigns._sum.sentCount??0,messagesDelivered:campaigns._sum.deliveredCount??0,positiveRate:reviews.length?Math.round(positive/reviews.length*100):0}});
}catch(e){next(e)}});

app.get('/api/businesses/:businessId/reviews',auth,async (req,res,next)=>{try{if(!(await canAccessReviewBusiness(req,req.params.businessId)))return res.status(404).json({error:'Business not found'});res.json(await prisma.review.findMany({where:{businessId:req.params.businessId},orderBy:{createdAt:'desc'},take:100}));}catch(e){next(e)}});
const reviewSchema=z.object({businessId:z.string(),locationId:z.string().optional(),authorName:z.string().min(1),rating:z.number().int().min(1).max(5),text:z.string().optional(),googleReviewId:z.string().optional()});
app.post('/api/reviews',auth,async(req,res,next)=>{try{const p=reviewSchema.safeParse(req.body);if(!p.success)return res.status(400).json({error:z.flattenError(p.error)});if(!(await canAccessReviewBusiness(req,p.data.businessId)))return res.status(404).json({error:'Business not found'});if(p.data.locationId){const location=await prisma.location.findFirst({where:{id:p.data.locationId,businessId:p.data.businessId},select:{id:true}});if(!location)return res.status(400).json({error:'The selected location does not belong to this business'});}res.status(201).json(await prisma.review.create({data:p.data}));}catch(e){next(e)}});
app.post('/api/reviews/:id/analyze',auth,async(req,res,next)=>{try{const r=await prisma.review.findUnique({where:{id:req.params.id},include:{business:true}});if(!r)return res.status(404).json({error:'Review not found'});if(!(await canAccessReviewBusiness(req,r.businessId)))return res.status(404).json({error:'Review not found'});const result=await aiReviewAnalysis(r,r.business.name,req.body?.tone||'WARM'); const updated=await prisma.review.update({where:{id:r.id},data:{sentiment:result.sentiment,topics:result.topics,aiReply:result.reply,replyStatus:'PENDING_APPROVAL'}}); res.json({review:updated,analysis:result});}catch(e){next(e)}});
app.post('/api/reviews/:id/ai-reply',auth,async(req,res,next)=>{try{const r=await prisma.review.findUnique({where:{id:req.params.id},include:{business:true}});if(!r)return res.status(404).json({error:'Review not found'});if(!(await canAccessReviewBusiness(req,r.businessId)))return res.status(404).json({error:'Review not found'});const result=await aiReviewAnalysis(r,r.business.name,req.body?.tone||'WARM'); const updated=await prisma.review.update({where:{id:r.id},data:{sentiment:result.sentiment,topics:result.topics,aiReply:result.reply,replyStatus:'PENDING_APPROVAL'}}); res.json({review:updated,analysis:result});}catch(e){next(e)}});
app.post('/api/reviews/:id/approve',auth,async(req,res,next)=>{try{const r=await prisma.review.findUnique({where:{id:req.params.id}});if(!r)return res.status(404).json({error:'Review not found'});if(!(await canAccessReviewBusiness(req,r.businessId)))return res.status(404).json({error:'Review not found'});res.json(await prisma.review.update({where:{id:r.id},data:{replyStatus:'APPROVED'}}));}catch(e){next(e)}});
app.post('/api/reviews/:id/publish',auth,async(req,res,next)=>{try{const review=await prisma.review.findUnique({where:{id:req.params.id}});if(!review)return res.status(404).json({error:'Review not found'});if(!(await canAccessReviewBusiness(req,review.businessId)))return res.status(404).json({error:'Review not found'});if(review.replyStatus!=='APPROVED')return res.status(400).json({error:'Reply must be approved before publishing'});if(!req.body?.confirm)return res.status(400).json({error:'Owner confirmation is required before publishing to Google'});const connection=await prisma.googleConnection.findFirst({where:{userId:req.user.id,businessId:review.businessId},orderBy:{createdAt:'desc'}})||await prisma.googleConnection.findFirst({where:{userId:req.user.id,businessId:null},orderBy:{createdAt:'desc'}});if(!connection)return res.status(400).json({error:'Google is not connected for this business'});const result=await publishGoogleReply({prisma,review,connection,replyText:req.body.replyText||review.aiReply});await prisma.auditLog.create({data:{actorUserId:req.user.id,action:'PUBLISH_GOOGLE_REPLY',entity:'Review',entityId:review.id}});await queueAdminPushEvent(prisma,{eventKey:'GOOGLE_REPLY_PUBLISHED:'+review.id,title:'Google review reply published',body:'A review reply was successfully published to Google.',category:'REVIEWS',url:'/admin-panel'}).catch(e=>console.error('Google reply push queue failed:',e?.message||e));res.json({ok:true,result});}catch(e){next(e)}});
app.post('/api/businesses/:businessId/google/sync',auth,async(req,res,next)=>{try{const business=await prisma.business.findFirst({where:{id:req.params.businessId,...(await businessScope(req))},include:{locations:true}});if(!business)return res.status(404).json({error:'Business not found'});const locationId=req.body?.locationId||business.locations[0]?.id;if(!locationId)return res.status(400).json({error:'No location found'});const location=business.locations.find(l=>l.id===locationId);if(!location)return res.status(404).json({error:'Location not found'});let result;if(process.env.MOCK_GOOGLE_REVIEWS==='true'){result=await mockSyncLocationReviews({prisma,businessId:business.id,location});}else{const connection=await prisma.googleConnection.findFirst({where:{userId:req.user.id,businessId:business.id},orderBy:{createdAt:'desc'}})||await prisma.googleConnection.findFirst({where:{userId:req.user.id},orderBy:{createdAt:'desc'}});if(!connection)return res.status(400).json({error:'Connect Google first'});result=await syncLocationReviews({prisma,businessId:business.id,location,connection});}await prisma.auditLog.create({data:{actorUserId:req.user.id,action:'SYNC_GOOGLE_REVIEWS',entity:'Location',entityId:location.id,metadata:result}});if(Number(result?.imported||0)>0)await queueAdminPushEvent(prisma,{eventKey:'GOOGLE_REVIEWS_SYNCED:'+location.id+':'+new Date().toISOString().slice(0,16),title:'New Google reviews synced',body:`${Number(result.imported)} new review(s) synced for ${location.name}.`,category:'REVIEWS',url:'/admin-panel'}).catch(e=>console.error('Google review sync push queue failed:',e?.message||e));res.json({ok:true,location,result});}catch(e){next(e)}});
app.get('/api/businesses/:businessId/google/sync-history',auth,async(req,res,next)=>{try{if(!(await canAccessReviewBusiness(req,req.params.businessId)))return res.status(404).json({error:'Business not found'});res.json(await prisma.reviewSyncLog.findMany({where:{businessId:req.params.businessId},orderBy:{createdAt:'desc'},take:20}));}catch(e){next(e)}});

app.get('/api/businesses/:businessId/qr',auth,async(req,res,next)=>{try{res.json(await prisma.smartQr.findMany({where:{businessId:req.params.businessId},orderBy:{name:'asc'}}));}catch(e){next(e)}});
app.post('/api/qr',auth,async(req,res,next)=>{try{const s=z.object({businessId:z.string(),name:z.string().min(1),slug:z.string().min(2),destination:z.record(z.string(), z.any())});const p=s.safeParse(req.body);if(!p.success)return res.status(400).json({error:z.flattenError(p.error)});let slug=p.data.slug;let suffix=2;while(await prisma.smartQr.findUnique({where:{slug},select:{id:true}})){slug=p.data.slug+'-'+suffix++;}res.status(201).json(await prisma.smartQr.create({data:{...p.data,slug}}));}catch(e){next(e)}});
app.post('/api/businesses/:businessId/qr',auth,async(req,res,next)=>{try{const businessId=String(req.params.businessId);const adminAccess=await getAdminAccessForUser(prisma,req.user.id);const globalAdmin=adminAccess?.role==='SUPER_ADMIN';const business=await prisma.business.findFirst({where:{id:businessId,...(globalAdmin?{}:{members:{some:{userId:req.user.id}}})},select:{id:true}});if(!business)return res.status(403).json({error:'Business access denied'});const p=z.object({name:z.string().trim().min(1).max(100),slug:z.string().trim().min(2).max(100).regex(/^[a-z0-9-]+$/i,'Slug may contain only letters, numbers and hyphens')}).safeParse(req.body);if(!p.success)return res.status(400).json({error:p.error.issues[0]?.message||'Invalid QR details'});const existing=await prisma.smartQr.findFirst({where:{businessId,slug:p.data.slug}});if(existing)return res.status(409).json({error:'That QR slug already exists'});const destination={type:'review-hub',url:`${req.protocol}://${req.get('host')}/q/${encodeURIComponent(p.data.slug)}`};const qr=await prisma.smartQr.create({data:{businessId,name:p.data.name,slug:p.data.slug,destination}});res.status(201).json({...qr,qrUrl:destination.url,qrImageUrl:`https://api.qrserver.com/v1/create-qr-code/?size=320x320&data=${encodeURIComponent(destination.url)}`});}catch(e){next(e)}});
app.post('/api/qr/:id/scan',async(req,res,next)=>{try{const updated=await prisma.smartQr.updateMany({where:{id:req.params.id,isActive:true},data:{scanCount:{increment:1}}});if(!updated.count)return res.status(404).json({error:'QR not found'});const qr=await prisma.smartQr.findUnique({where:{id:req.params.id},select:{scanCount:true}});res.json({ok:true,scanCount:qr?.scanCount??0});}catch(e){next(e)}});
app.get('/api/businesses/:businessId/campaigns',auth,async(req,res,next)=>{try{res.json(await prisma.campaign.findMany({where:{businessId:req.params.businessId},orderBy:{scheduledAt:'desc'}}));}catch(e){next(e)}});
app.post('/api/campaigns',auth,async(req,res,next)=>{try{const s=z.object({businessId:z.string(),name:z.string().min(1),message:z.string().min(1),scheduledAt:z.string().datetime().optional()});const p=s.safeParse(req.body);if(!p.success)return res.status(400).json({error:z.flattenError(p.error)});res.status(201).json(await prisma.campaign.create({data:{businessId:p.data.businessId,name:p.data.name,message:p.data.message,scheduledAt:p.data.scheduledAt?new Date(p.data.scheduledAt):undefined}}));}catch(e){next(e)}});


// Google location management
app.post('/api/businesses/:businessId/google/import-locations',auth,async(req,res,next)=>{try{
 const business=await prisma.business.findFirst({where:{id:req.params.businessId,...(await businessScope(req))}}); if(!business)return res.status(404).json({error:'Business not found'});
 const connection=await prisma.googleConnection.findFirst({where:{userId:req.user.id},orderBy:{createdAt:'desc'}}); if(!connection)return res.status(400).json({error:'Connect Google first'});
 const access=await (await import('./reviewPipeline.js')).getValidGoogleAccessToken(prisma,connection);
 const accounts=await googleAccounts(access); const account=(accounts.accounts||[])[0]; if(!account)return res.status(400).json({error:'No Google Business account found'});
 const locations=(await googleLocations(access,account.name)).locations||[]; const saved=[];
 for(const g of locations){ const googleId=g.name?.split('/').pop(); if(!googleId)continue; const loc=await prisma.location.upsert({where:{id: `${business.id}-${googleId}`},create:{id:`${business.id}-${googleId}`,businessId:business.id,name:g.title||'Google location',address:g.storefrontAddress?.addressLines?.join(', ')||null,googleLocationId:googleId,googleAccountId:account.name},update:{name:g.title||'Google location',address:g.storefrontAddress?.addressLines?.join(', ')||null,googleLocationId:googleId,googleAccountId:account.name}}); saved.push(loc); }
 await prisma.googleConnection.update({where:{id:connection.id},data:{businessId:business.id,googleAccountId:account.name}});
 res.json({ok:true,account,locations:saved});
}catch(e){next(e)}});


// Smart QR public customer hub + scan analytics

app.get('/api/businesses/:businessId/qr/:qrId/analytics',auth,async(req,res,next)=>{try{const qr=await prisma.smartQr.findFirst({where:{id:req.params.qrId,businessId:req.params.businessId}});if(!qr)return res.status(404).json({error:'QR not found'});const since=new Date(Date.now()-30*864e5);const scans=await prisma.qrScan.findMany({where:{qrId:qr.id,scannedAt:{gte:since}},orderBy:{scannedAt:'asc'}});const byDay={};for(const x of scans){const d=x.scannedAt.toISOString().slice(0,10);byDay[d]=(byDay[d]||0)+1}res.json({qr,periodDays:30,total:scans.length,daily:Object.entries(byDay).map(([date,count])=>({date,count}))});}catch(e){next(e)}});

// Digital menu CRUD
app.get('/api/businesses/:businessId/menus',auth,async(req,res,next)=>{try{res.json(await prisma.menu.findMany({where:{businessId:req.params.businessId},include:{items:true},orderBy:{createdAt:'desc'}}));}catch(e){next(e)}});
app.post('/api/menus',auth,async(req,res,next)=>{try{const p=z.object({businessId:z.string(),name:z.string().min(1),isPublished:z.boolean().optional()}).safeParse(req.body);if(!p.success)return res.status(400).json({error:z.flattenError(p.error)});const menu=await prisma.menu.create({data:p.data});res.status(201).json(menu);}catch(e){next(e)}});
app.post('/api/menus/:menuId/items',auth,async(req,res,next)=>{try{const p=z.object({name:z.string().min(1),description:z.string().optional(),price:z.coerce.number().nonnegative(),imageUrl:z.string().url().optional(),available:z.boolean().optional(),category:z.string().optional()}).safeParse(req.body);if(!p.success)return res.status(400).json({error:z.flattenError(p.error)});res.status(201).json(await prisma.menuItem.create({data:{menuId:req.params.menuId,...p.data}}));}catch(e){next(e)}});
app.patch('/api/menus/:menuId',auth,async(req,res,next)=>{try{const p=z.object({name:z.string().min(1).optional(),isPublished:z.boolean().optional()}).safeParse(req.body);if(!p.success)return res.status(400).json({error:z.flattenError(p.error)});res.json(await prisma.menu.update({where:{id:req.params.menuId},data:p.data,include:{items:true}}));}catch(e){next(e)}});
app.get('/m/:menuId',async(req,res,next)=>{try{const menu=await prisma.menu.findFirst({where:{id:req.params.menuId,isPublished:true},include:{business:true,items:{where:{available:true},orderBy:{category:'asc'}}}});if(!menu)return res.status(404).send('Menu not found');res.json({business:menu.business.name,menu:menu.name,items:menu.items});}catch(e){next(e)}});

// Customer CRM + consent-safe interactions
app.get('/api/businesses/:businessId/customers',auth,async(req,res,next)=>{try{const q=String(req.query.q||'').trim();res.json(await prisma.customer.findMany({where:{businessId:req.params.businessId,...(q?{OR:[{name:{contains:q,mode:'insensitive'}},{phone:{contains:q}},{email:{contains:q,mode:'insensitive'}}]}:{})},include:{consents:true},orderBy:{lastInteractionAt:'desc'},take:200}));}catch(e){next(e)}});
app.post('/api/customers',auth,async(req,res,next)=>{try{const p=z.object({businessId:z.string(),name:z.string().optional(),phone:z.string().optional(),email:z.string().email().optional()}).safeParse(req.body);if(!p.success)return res.status(400).json({error:z.flattenError(p.error)});res.status(201).json(await prisma.customer.create({data:p.data}));}catch(e){next(e)}});
app.post('/api/customers/:customerId/consent',auth,async(req,res,next)=>{try{const p=z.object({type:z.enum(['WHATSAPP_MARKETING','EMAIL_MARKETING']),granted:z.boolean()}).safeParse(req.body);if(!p.success)return res.status(400).json({error:z.flattenError(p.error)});res.json(await prisma.consent.upsert({where:{customerId_type:{customerId:req.params.customerId,type:p.data.type}},create:{customerId:req.params.customerId,type:p.data.type,granted:p.data.granted,grantedAt:p.data.granted?new Date():null},update:{granted:p.data.granted,grantedAt:p.data.granted?new Date():undefined,revokedAt:p.data.granted?null:new Date()}}));}catch(e){next(e)}});
app.post('/api/customers/:customerId/interactions',auth,async(req,res,next)=>{try{const p=z.object({type:z.string().min(1),channel:z.string().optional(),metadata:z.record(z.string(), z.any()).optional()}).safeParse(req.body);if(!p.success)return res.status(400).json({error:z.flattenError(p.error)});const interaction=await prisma.customerInteraction.create({data:{customerId:req.params.customerId,...p.data}});await prisma.customer.update({where:{id:req.params.customerId},data:{lastInteractionAt:new Date()}});res.status(201).json(interaction);}catch(e){next(e)}});
// Analytics
app.get('/api/businesses/:businessId/analytics',auth,async(req,res,next)=>{try{
 const businessId=req.params.businessId; const allowed=await prisma.business.findFirst({where:{id:businessId,...(await businessScope(req))}}); if(!allowed)return res.status(404).json({error:'Business not found'});
 const days=Math.min(365,Math.max(7,Number(req.query.days||30))); const since=new Date(Date.now()-days*864e5);
 const reviews=await prisma.review.findMany({where:{businessId,createdAt:{gte:since}},select:{rating:true,sentiment:true,topics:true,createdAt:true}});
 const byDay={}; for(let i=days-1;i>=0;i--){const d=new Date(Date.now()-i*864e5).toISOString().slice(0,10);byDay[d]={date:d,reviews:0,ratingTotal:0};}
 for(const r of reviews){const d=r.createdAt.toISOString().slice(0,10);if(byDay[d]){byDay[d].reviews++;byDay[d].ratingTotal+=r.rating;}}
 const topicCounts={}; for(const r of reviews)for(const t of r.topics||[])topicCounts[t]=(topicCounts[t]||0)+1;
 const sentiments={positive:0,neutral:0,negative:0}; for(const r of reviews)if(r.sentiment)sentiments[r.sentiment.toLowerCase()]++;
 res.json({periodDays:days,totalReviews:reviews.length,averageRating:reviews.length?Number((reviews.reduce((a,r)=>a+r.rating,0)/reviews.length).toFixed(2)):0,sentiments,topTopics:Object.entries(topicCounts).sort((a,b)=>b[1]-a[1]).slice(0,10).map(([topic,count])=>({topic,count})),daily:Object.values(byDay).map(x=>({...x,averageRating:x.reviews?Number((x.ratingTotal/x.reviews).toFixed(2)):0}))});
}catch(e){next(e)}});

// Notifications
app.get('/api/notifications',auth,async(req,res,next)=>{try{await publishDueAnnouncements(prisma);res.json(await prisma.notification.findMany({where:{userId:req.user.id},orderBy:{createdAt:'desc'},take:50}));}catch(e){next(e)}});
app.post('/api/notifications/:id/read',auth,async(req,res,next)=>{try{const n=await prisma.notification.findFirst({where:{id:req.params.id,userId:req.user.id}});if(!n)return res.status(404).json({error:'Notification not found'});res.json(await prisma.notification.update({where:{id:n.id},data:{readAt:new Date()}}));}catch(e){next(e)}});

// Admin monitoring
app.get('/api/admin/overview',auth,async(req,res,next)=>{try{if(!(await requireAdmin(req,res,'MASTER_OVERVIEW_VIEW')))return;const [businesses,users,reviews,customers,campaigns,syncs]=await Promise.all([prisma.business.count(),prisma.user.count(),prisma.review.count(),prisma.customer.count(),prisma.campaign.count(),prisma.reviewSyncLog.findMany({orderBy:{createdAt:'desc'},take:10,include:{}})]);res.json({businesses,users,reviews,customers,campaigns,recentSyncs:syncs});}catch(e){next(e)}});
app.post('/api/admin/sync-now',auth,async(req,res,next)=>{try{if(!(await requireAdmin(req,res,'GOOGLE_API_MANAGE')))return;const result=await scheduler.runNow();res.json({ok:true,result});}catch(e){next(e)}});

// v1.4 business management, AI settings, entitlements and public customer hub
const businessAccess = async (req, businessId) => prisma.business.findFirst({
  where: { id: businessId, ...(await businessScope(req)) }
});

app.get('/api/me/businesses', auth, async (req,res,next)=>{try{
  const businesses = await prisma.business.findMany({where:await businessScope(req),include:{locations:true,subscription:true},orderBy:{name:'asc'}});
  res.json(businesses);
}catch(e){next(e)}});

app.get('/api/business/:businessId/members', auth, async (req,res,next)=>{try{
  const b=await businessAccess(req,req.params.businessId); if(!b)return res.status(404).json({error:'Business not found'});
  const members=await prisma.businessMember.findMany({where:{businessId:b.id},include:{user:{select:{id:true,name:true,email:true,role:true,createdAt:true}}}}); res.json(members);
}catch(e){next(e)}});

app.post('/api/business/:businessId/members', auth, async (req,res,next)=>{try{
  const b=await businessAccess(req,req.params.businessId); if(!b)return res.status(404).json({error:'Business not found'});
  const membership=await prisma.businessMember.findFirst({where:{businessId:b.id,userId:req.user.id,role:{in:['OWNER','MANAGER']}}});
  if(!await isSuperAdminAccess(req.user.id)&&!membership)return res.status(403).json({error:'Only a business owner, manager or Super Admin can manage members.'});
  const p=z.object({email:z.string().email(),name:z.string().min(1).max(80),role:z.enum(['MANAGER','STAFF'])}).safeParse(req.body); if(!p.success)return res.status(400).json({error:z.flattenError(p.error)});
  let u=await prisma.user.findUnique({where:{email:p.data.email}}); if(!u) u=await prisma.user.create({data:{email:p.data.email,name:p.data.name,role:p.data.role}});
  const m=await prisma.businessMember.upsert({where:{userId_businessId:{userId:u.id,businessId:b.id}},create:{userId:u.id,businessId:b.id,role:p.data.role},update:{role:p.data.role}});
  await prisma.auditLog.create({data:{actorUserId:req.user.id,action:'UPSERT_BUSINESS_MEMBER',entity:'BusinessMember',entityId:m.id,metadata:{businessId:b.id,userId:u.id,role:p.data.role}}});
  res.status(201).json(m);
}catch(e){next(e)}});

app.get('/api/business/:businessId/ai-settings', auth, async (req,res,next)=>{try{
  const b=await businessAccess(req,req.params.businessId); if(!b)return res.status(404).json({error:'Business not found'});
  res.json({tone:b.aiTone,language:b.aiLanguage,instructions:b.aiInstructions||'',autoDraft:b.aiAutoDraft,requireApproval:b.aiRequireApproval});
}catch(e){next(e)}});
app.put('/api/business/:businessId/ai-settings', auth, async (req,res,next)=>{try{
  const b=await businessAccess(req,req.params.businessId); if(!b)return res.status(404).json({error:'Business not found'});
  const p=z.object({tone:z.string().min(2).max(60),language:z.string().min(2).max(40),instructions:z.string().max(2000),autoDraft:z.boolean(),requireApproval:z.boolean()}).safeParse(req.body); if(!p.success)return res.status(400).json({error:z.flattenError(p.error)});
  const updated=await prisma.business.update({where:{id:b.id},data:{aiTone:p.data.tone,aiLanguage:p.data.language,aiInstructions:p.data.instructions,aiAutoDraft:p.data.autoDraft,aiRequireApproval:p.data.requireApproval}});
  await prisma.auditLog.create({data:{actorUserId:req.user.id,action:'UPDATE_AI_SETTINGS',entity:'Business',entityId:b.id,metadata:p.data}});
  res.json({tone:updated.aiTone,language:updated.aiLanguage,instructions:updated.aiInstructions||'',autoDraft:updated.aiAutoDraft,requireApproval:updated.aiRequireApproval});
}catch(e){next(e)}});

const planFeatures = {
  STARTER:['Reviews','AI reply drafts','Smart QR'],
  GROWTH:['Reviews','AI replies','Smart QR','Digital Menu','Customer CRM'],
  PRO:['Reviews','AI replies','Smart QR','Digital Menu','Customer CRM','WhatsApp campaigns','Analytics'],
  HIGH_TRAFFIC:['Reviews','AI replies','Smart QR','Digital Menu','Customer CRM','WhatsApp campaigns','Analytics','Multi-location'],
  ALL_IN_ONE_YEARLY:['Reviews','AI replies','Smart QR','Digital Menu','Customer CRM','WhatsApp campaigns','Analytics','Multi-location','Priority support']
};
function hasFeature(sub, feature){ return !!sub && !!(planFeatures[sub.plan]||[]).includes(feature); }
app.get('/api/business/:businessId/entitlements',auth,async(req,res,next)=>{try{
  const b=await businessAccess(req,req.params.businessId); if(!b)return res.status(404).json({error:'Business not found'}); const sub=await prisma.subscription.findUnique({where:{businessId:b.id}});
  res.json({plan:sub?.plan||null,status:sub?.status||'NONE',features:Object.fromEntries([...new Set(Object.values(planFeatures).flat())].map(f=>[f,hasFeature(sub,f)]))});
}catch(e){next(e)}});

app.get('/api/notifications',auth,async(req,res,next)=>{try{const rows=await prisma.notification.findMany({where:{userId:req.user.id},orderBy:{createdAt:'desc'},take:50});res.json(rows);}catch(e){next(e)}});
app.post('/api/notifications/:id/read',auth,async(req,res,next)=>{try{const row=await prisma.notification.updateMany({where:{id:req.params.id,userId:req.user.id},data:{readAt:new Date()}});res.json({ok:row.count===1});}catch(e){next(e)}});

// Public customer hub: intentionally contains no authenticated business data.
app.get('/public/qr/:slug',async(req,res,next)=>{try{
  const qr=await prisma.smartQr.findUnique({where:{slug:req.params.slug},include:{business:{include:{menus:{where:{isPublished:true},include:{items:{where:{available:true}}}}}}}}); if(!qr||!qr.isActive)return res.status(404).json({error:'QR not found'});
  await prisma.$transaction(async tx=>{
    await tx.qrScan.create({data:{qrId:qr.id,source:String(req.query.source||'direct'),userAgent:req.get('user-agent')||null,referrer:req.get('referer')||null}});
    await tx.smartQr.update({where:{id:qr.id},data:{scanCount:{increment:1}}});
  });
  res.json({business:{id:qr.business.id,name:qr.business.name,type:qr.business.type,logoUrl:qr.business.logoUrl,phone:qr.business.phone,website:qr.business.website},destination:qr.destination,menus:qr.business.menus});
}catch(e){next(e)}});

app.get('/public/menu/:menuId',async(req,res,next)=>{try{const menu=await prisma.menu.findFirst({where:{id:req.params.menuId,isPublished:true},include:{business:{select:{id:true,name:true,logoUrl:true,phone:true}},items:{where:{available:true},orderBy:{category:'asc'}}}});if(!menu)return res.status(404).json({error:'Menu not found'});res.json(menu);}catch(e){next(e)}});

// WhatsApp Business campaign foundation (consent required; provider adapter is configured by env)
app.get('/api/businesses/:businessId/whatsapp/campaigns',auth,async(req,res,next)=>{try{const rows=await prisma.campaign.findMany({where:{businessId:req.params.businessId},orderBy:{scheduledAt:'desc'}});res.json(rows);}catch(e){next(e)}});
app.post('/api/whatsapp/campaigns/preview',auth,async(req,res,next)=>{try{const p=z.object({businessId:z.string(),message:z.string().min(1),customerIds:z.array(z.string()).min(1)}).safeParse(req.body);if(!p.success)return res.status(400).json({error:z.flattenError(p.error)});const customers=await prisma.customer.findMany({where:{id:{in:p.data.customerIds},businessId:p.data.businessId},include:{consents:true}});const eligible=customers.filter(c=>c.phone&&c.consents.some(x=>x.type==='WHATSAPP_MARKETING'&&x.granted));res.json({eligibleCount:eligible.length,excludedCount:customers.length-eligible.length,eligible:eligible.map(c=>({id:c.id,name:c.name,phone:c.phone}))});}catch(e){next(e)}});
app.post('/api/whatsapp/campaigns/send',auth,async(req,res,next)=>{try{
  const p=z.object({businessId:z.string(),name:z.string().min(1),message:z.string().min(1),customerIds:z.array(z.string()).min(1),templateName:z.string().optional(),templateLanguage:z.string().default('en_US')}).safeParse(req.body);
  if(!p.success)return res.status(400).json({error:z.flattenError(p.error)});
  const allowed=await prisma.business.findFirst({where:{id:p.data.businessId,...(await businessScope(req))}});
  if(!allowed)return res.status(403).json({error:'Business access denied'});
  const customers=await prisma.customer.findMany({where:{id:{in:p.data.customerIds},businessId:p.data.businessId},include:{consents:true}});
  const eligible=customers.filter(c=>c.phone&&c.consents.some(x=>x.type==='WHATSAPP_MARKETING'&&x.granted));
  const campaign=await prisma.campaign.create({data:{businessId:p.data.businessId,name:p.data.name,message:p.data.message,status:whatsappConfigured()?'SENDING':'SIMULATED',sentCount:0,deliveredCount:0,failedCount:0}});
  let sent=0,failed=0;
  for(const c of eligible){
    const msg=await prisma.campaignMessage.create({data:{campaignId:campaign.id,customerId:c.id,toPhone:c.phone,status:'QUEUED'}});
    try{
      const result=p.data.templateName
        ? await sendTemplate(c.phone,p.data.templateName,p.data.templateLanguage)
        : await sendText(c.phone,p.data.message);
      const providerMessageId=result?.messages?.[0]?.id||null;
      await prisma.campaignMessage.update({where:{id:msg.id},data:{status:'SENT',providerMessageId,sentAt:new Date()}});
      await prisma.customerInteraction.create({data:{customerId:c.id,type:'CAMPAIGN_SENT',channel:'WHATSAPP',metadata:{campaignId:campaign.id,messageId:msg.id}}});
      sent++;
    }catch(err){
      await prisma.campaignMessage.update({where:{id:msg.id},data:{status:'FAILED',errorMessage:String(err.message||err)}});
      failed++;
    }
  }
  const updated=await prisma.campaign.update({where:{id:campaign.id},data:{status:failed&&sent?'PARTIAL':failed?'FAILED':'SENT',sentCount:sent,failedCount:failed}});
  res.status(201).json({campaign:updated,providerConfigured:whatsappConfigured(),eligibleCount:eligible.length,excludedCount:customers.length-eligible.length});
}catch(e){next(e)}});

app.get('/api/whatsapp/status/:businessId',auth,async(req,res,next)=>{try{
  const business=await prisma.business.findFirst({where:{id:req.params.businessId,...(await businessScope(req))},include:{whatsappConnection:true}});
  if(!business)return res.status(404).json({error:'Business not found'});
  res.json({configured:whatsappConfigured(),connection:business.whatsappConnection});
}catch(e){next(e)}});

app.post('/api/whatsapp/connection',auth,async(req,res,next)=>{try{
  const p=z.object({businessId:z.string(),phoneNumberId:z.string().optional(),wabaId:z.string().optional(),displayPhone:z.string().optional()}).safeParse(req.body);
  if(!p.success)return res.status(400).json({error:z.flattenError(p.error)});
  const business=await prisma.business.findFirst({where:{id:p.data.businessId,...(await businessScope(req))}});
  if(!business)return res.status(403).json({error:'Business access denied'});
  const connection=await prisma.whatsAppConnection.upsert({where:{businessId:business.id},create:{businessId:business.id,phoneNumberId:p.data.phoneNumberId,status:whatsappConfigured()?'CONNECTED':'CONFIG_PENDING',wabaId:p.data.wabaId,displayPhone:p.data.displayPhone,connectedAt:new Date()},update:{phoneNumberId:p.data.phoneNumberId,wabaId:p.data.wabaId,displayPhone:p.data.displayPhone,status:whatsappConfigured()?'CONNECTED':'CONFIG_PENDING',connectedAt:new Date()}});
  await prisma.auditLog.create({data:{actorUserId:req.user.id,action:'WHATSAPP_CONNECTION_UPDATED',entity:'WhatsAppConnection',entityId:connection.id,metadata:{businessId:business.id}}});
  await queueAdminPushEvent(prisma,{eventKey:'WHATSAPP_CONNECTION_UPDATED:'+connection.id+':'+connection.connectedAt.toISOString(),title:'WhatsApp connection updated',body:`WhatsApp connection status is now ${connection.status} for ${business.name}.`,category:'INTEGRATION',url:'/admin-panel'}).catch(e=>console.error('WhatsApp connection push queue failed:',e?.message||e));
  res.json(connection);
}catch(e){next(e)}});


// Plans and manual approval workflow. No payment provider is connected.
app.get('/api/plans',async(_req,res,next)=>{try{const plans=await prisma.planCatalog.findMany({where:{active:true},orderBy:{price:'asc'}});res.json(plans.map(p=>{let features=p.features;if(typeof features==='string'){try{features=JSON.parse(features)}catch{features=[]}}if(!Array.isArray(features)){features=features&&typeof features==='object'?Object.entries(features).filter(([,enabled])=>enabled===true).map(([key])=>key):[]}return {...p,features}}));}catch(e){next(e)}});
app.get('/api/admin/plans',auth,async(req,res,next)=>{try{if(!(await requireAdmin(req,res,'BILLING_TIERS_VIEW')))return;res.json(await prisma.planCatalog.findMany({orderBy:{price:'asc'}}));}catch(e){next(e)}});
app.put('/api/admin/plans/:code',auth,async(req,res,next)=>{try{if(!(await requireAdmin(req,res,'BILLING_TIERS_MANAGE')))return;const p=z.object({name:z.string().min(2).max(80),price:z.number().nonnegative(),billingInterval:z.enum(['MONTH','YEAR']),description:z.string().max(500).optional(),features:z.array(z.string()).default([]),active:z.boolean().default(true)}).safeParse(req.body);if(!p.success)return res.status(400).json({error:z.flattenError(p.error)});const existing=await prisma.planCatalog.findUnique({where:{code:req.params.code}});if(!existing)return res.status(404).json({error:'Plan not found'});const updated=await prisma.planCatalog.update({where:{code:req.params.code},data:p.data});await prisma.auditLog.create({data:{actorUserId:req.user.id,action:'UPDATE_PLAN',entity:'PlanCatalog',entityId:updated.id,metadata:p.data}});res.json(updated);}catch(e){next(e)}});

app.post('/api/plan-requests',auth,async(req,res,next)=>{try{
  const p=z.object({businessId:z.string(),planCode:z.string(),ownerName:z.string().min(2).max(100),contact:z.string().min(3).max(120)}).safeParse(req.body);
  if(!p.success)return res.status(400).json({error:z.flattenError(p.error)});
  const business=await businessAccess(req,p.data.businessId); if(!business)return res.status(403).json({error:'Business access denied'});
  const plan=await prisma.planCatalog.findUnique({where:{code:p.data.planCode}}); if(!plan||!plan.active)return res.status(400).json({error:'Plan unavailable'});
  const existing=await prisma.planRequest.findFirst({where:{businessId:business.id,status:'PENDING'},orderBy:{createdAt:'desc'}});
  let request;
  if(existing){
    if(existing.userId!==req.user.id)return res.status(409).json({error:'A pending subscription request already exists for this business. The business owner must continue it.'});
    const table=await prisma.$queryRawUnsafe('SELECT to_regclass($1) AS name','public."SubscriptionPaymentSubmission"');
    if(table?.[0]?.name){
      const submitted=await prisma.$queryRawUnsafe('SELECT "id" FROM "SubscriptionPaymentSubmission" WHERE "planRequestId"=$1 AND "status" IN (\'PENDING\',\'APPROVED\') LIMIT 1',existing.id);
      if(submitted.length)return res.status(409).json({error:'A payment for this request is already under review. Please wait for manual verification.',request:existing});
    }
    request=await prisma.planRequest.update({where:{id:existing.id},data:{planCode:plan.code,planName:plan.name,price:plan.price,billingInterval:plan.billingInterval,ownerName:p.data.ownerName,contact:p.data.contact,paymentStatus:'MANUAL'}});
  }else{
    request=await prisma.planRequest.create({data:{businessId:business.id,userId:req.user.id,planCode:plan.code,planName:plan.name,price:plan.price,billingInterval:plan.billingInterval,ownerName:p.data.ownerName,contact:p.data.contact,status:'PENDING',paymentStatus:'MANUAL'}});
  }
  await prisma.notification.create({data:{userId:req.user.id,businessId:business.id,type:'PLAN_REQUEST_SUBMITTED',title:'Plan request submitted',message:`Your ${plan.name} request is waiting for platform approval.`}});
  await queueAdminPushEvent(prisma,{eventKey:'PLAN_REQUEST_SUBMITTED:'+request.id,title:'New subscription request',body:`${request.planName} subscription request received for ${business.name}.`,category:'SUBSCRIPTION',url:'/admin-panel'}).catch(e=>console.error('Plan request push queue failed:',e?.message||e));
  res.status(201).json({ok:true,request});
}catch(e){next(e)}});

app.get('/api/plan-requests',auth,async(req,res,next)=>{try{
  const adminAccess=await getAdminAccessForUser(prisma,req.user.id);
  const isAdmin=adminAccess?hasAdminPermission(adminAccess,'PAYMENTS_VIEW'):false;
  const selected=String(getCookie(req,'rp_business_id')||req.query.businessId||'').trim();
  let where;
  if(selected){
    const business=await prisma.business.findFirst({where:{id:selected,...(isAdmin?{}:{members:{some:{userId:req.user.id}}})},select:{id:true}});
    if(!business)return res.status(403).json({error:'Business access denied'});
    where={businessId:business.id};
  }else if(isAdmin){
    where={};
  }else{
    const owned=await prisma.business.findMany({where:{members:{some:{userId:req.user.id}}},select:{id:true}});
    where={businessId:{in:owned.map(b=>b.id)}};
  }
  res.json(await prisma.planRequest.findMany({where,include:{business:{select:{id:true,name:true,slug:true}},user:{select:{id:true,name:true,email:true}}},orderBy:{createdAt:'desc'}}));
}catch(e){next(e)}});

app.post('/api/admin/plan-requests/:id/approve',auth,async(req,res,next)=>{try{
  if(!(await requireAdmin(req,res,'SUBSCRIPTIONS_ACTIVATE')))return;
  const request=await prisma.planRequest.findUnique({where:{id:req.params.id}}); if(!request)return res.status(404).json({error:'Plan request not found'});
  if(request.status!=='PENDING')return res.status(400).json({error:`Request is already ${request.status}`});
  const updated=await prisma.$transaction(async tx=>{
    const r=await tx.planRequest.update({where:{id:request.id},data:{status:'APPROVED',approvedAt:new Date(),approvedByUserId:req.user.id}});
    await tx.notification.create({data:{userId:r.userId,businessId:r.businessId,type:'PLAN_REQUEST_APPROVED',title:'Plan approved',message:`Your ${r.planName} plan has been approved and is ready to be published.`}});
    await tx.auditLog.create({data:{actorUserId:req.user.id,action:'APPROVE_PLAN_REQUEST',entity:'PlanRequest',entityId:r.id,metadata:{businessId:r.businessId,planCode:r.planCode}}});
    return r;
  });
  await queueAdminPushEvent(prisma,{eventKey:'PLAN_REQUEST_APPROVED:'+updated.id,title:'Subscription request approved',body:`${updated.planName} has been approved and is ready for activation.`,category:'SUBSCRIPTION',url:'/admin-panel'}).catch(e=>console.error('Plan approval push queue failed:',e?.message||e));
  res.json({ok:true,request:updated});
}catch(e){next(e)}});

app.post('/api/admin/plan-requests/:id/reject',auth,async(req,res,next)=>{try{
  if(!(await requireAdmin(req,res,'SUBSCRIPTIONS_ACTIVATE')))return;
  const request=await prisma.planRequest.findUnique({where:{id:req.params.id}}); if(!request)return res.status(404).json({error:'Plan request not found'});
  if(request.status!=='PENDING')return res.status(400).json({error:`Request is already ${request.status}`});
  const reason=String(req.body?.reason||'').trim().slice(0,500)||null;
  const updated=await prisma.planRequest.update({where:{id:request.id},data:{status:'REJECTED',rejectedAt:new Date(),rejectionReason:reason}});
  await prisma.notification.create({data:{userId:request.userId,businessId:request.businessId,type:'PLAN_REQUEST_REJECTED',title:'Plan request rejected',message:reason?`Your ${request.planName} request was rejected: ${reason}`:`Your ${request.planName} request was rejected.`}});
  await prisma.auditLog.create({data:{actorUserId:req.user.id,action:'REJECT_PLAN_REQUEST',entity:'PlanRequest',entityId:request.id,metadata:{reason}}});
  await queueAdminPushEvent(prisma,{eventKey:'PLAN_REQUEST_REJECTED:'+request.id,title:'Subscription request rejected',body:`${request.planName} request was rejected for ${request.businessId}.`,category:'SUBSCRIPTION',url:'/admin-panel'}).catch(e=>console.error('Plan rejection push queue failed:',e?.message||e));
  res.json({ok:true,request:updated});
}catch(e){next(e)}});

app.post('/api/admin/plan-requests/:id/publish',auth,async(req,res,next)=>{try{
  if(!(await requireAdmin(req,res,'SUBSCRIPTIONS_ACTIVATE')))return;
  const request=await prisma.planRequest.findUnique({where:{id:req.params.id}}); if(!request)return res.status(404).json({error:'Plan request not found'});
  if(request.status!=='APPROVED')return res.status(400).json({error:'Only approved requests can be published'});
  const updated=await prisma.$transaction(async tx=>{
    const r=await tx.planRequest.update({where:{id:request.id},data:{status:'PUBLISHED',publishedAt:new Date(),publishedByUserId:req.user.id}});
    await tx.subscription.upsert({where:{businessId:r.businessId},create:{businessId:r.businessId,plan:r.planCode,status:'ACTIVE',monthlyPrice:r.price,billingInterval:r.billingInterval,provider:'manual'},update:{plan:r.planCode,status:'ACTIVE',monthlyPrice:r.price,billingInterval:r.billingInterval,provider:'manual',providerPlanId:null,providerSubscriptionId:null}});
    await tx.notification.create({data:{userId:r.userId,businessId:r.businessId,type:'PLAN_PUBLISHED',title:'Plan activated',message:`Your ${r.planName} plan is now active.`}});
    await tx.auditLog.create({data:{actorUserId:req.user.id,action:'PUBLISH_PLAN_REQUEST',entity:'PlanRequest',entityId:r.id,metadata:{businessId:r.businessId,planCode:r.planCode}}});
    return r;
  });
  await queueAdminPushEvent(prisma,{eventKey:'PLAN_REQUEST_PUBLISHED:'+updated.id,title:'Subscription activated',body:`${updated.planName} subscription is now active.`,category:'SUBSCRIPTION',url:'/admin-panel'}).catch(e=>console.error('Plan activation push queue failed:',e?.message||e));
  res.json({ok:true,request:updated});
}catch(e){next(e)}});



// Customer journey routes must be registered before the final middleware and server startup.
app.use('/api/customer', customerJourneyRouter);

// Final middleware and server startup must be registered after every route.
// The application currently keeps its browser assets beside server modules. Serve
// only the reviewed browser-file allowlist; never expose the repository directory.
const frontend=__dirname;
const serveApprovedFrontendAsset=express.static(frontend,{dotfiles:'deny',index:false,fallthrough:true});
app.use((req,res,next)=>{
  if(!isAllowedFrontendAssetPath(req.path)) return next();
  return serveApprovedFrontendAsset(req,res,next);
});
// Requests for unapproved files (including backend .js/.json/.prisma files) must
// return 404 rather than falling through to the single-page application shell.
app.use((req,res,next)=>{
  if(path.extname(req.path)||req.path.split('/').some(segment=>segment.startsWith('.'))){
    if(req.path.startsWith('/api/')) return res.status(404).json({error:'Not found'});
    return res.status(404).type('html').set('Cache-Control','no-store').send(renderErrorPage(404));
  }
  return next();
});
app.get('/{*splat}',(req,res,next)=>req.path.startsWith('/api/')?next():res.sendFile(path.join(frontend,'index.html')));
app.use((err,req,res,next)=>{
  console.error(err);
  if(res.headersSent) return next(err);
  const requestedStatus=Number(err.statusCode||err.status||500);
  const status=[400,401,403,404,429,500,503].includes(requestedStatus)?requestedStatus:500;
  if(req.path.startsWith('/api/')) {
    // Keep actionable client errors, but never return unexpected server/provider/DB details.
    const publicMessage = status >= 500
      ? 'An unexpected server error occurred. Please try again later.'
      : (err.message || 'Request failed');
    return res.status(status).json({error:publicMessage});
  }
  return res.status(status).type('html').set('Cache-Control','no-store').send(renderErrorPage(status));
});

const scheduler=startReviewSyncScheduler({prisma});
const platformTrialAlertScheduler=startPlatformTrialAlertScheduler({prisma});
const trialReminderScheduler=startTrialReminderScheduler({prisma,intervalMinutes:60});
const announcementScheduler=startAnnouncementScheduler({prisma,intervalMinutes:1});
const port=Number(process.env.PORT||4000);
const server=app.listen(port,()=>console.log(`repute-tech.in running on port ${port}`));
server.on('error',err=>console.error('Server error',err));

process.on('SIGTERM',async()=>{server.close();await prisma.$disconnect();});
process.on('SIGINT',async()=>{server.close();await prisma.$disconnect();});
