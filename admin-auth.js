import express from 'express';
import { prisma } from './db.js';
import { getCookie, tokenHash, randomToken } from './auth.js';
import { getAdminAccessForUser, getAdminAccessStatusForUser } from './admin-access.js';
import { ADMIN_TWO_FACTOR_ENABLED } from './admin-two-factor.js';

const originalGet=express.application.get;
const originalPost=express.application.post;
let installed=false;

async function createAdminSessionFromUser(req,res){
  const token=getCookie(req,'rp_session');
  if(!token)return res.status(401).json({error:'Please sign in first'});
  const s=await prisma.session.findUnique({where:{tokenHash:tokenHash(token)},include:{user:true}});
  if(!s||s.expiresAt<new Date())return res.status(401).json({error:'Please sign in first'});
  const accessStatus=await getAdminAccessStatusForUser(prisma,s.user.id);
  if(accessStatus&&!accessStatus.isActive)return res.status(403).json({error:'Admin access has been deactivated.'});
  const adminAccess=await getAdminAccessForUser(prisma,s.user.id);
  if(!adminAccess)return res.status(403).json({error:'An active Admin access grant is required.'});
  if(ADMIN_TWO_FACTOR_ENABLED && adminAccess){
    const twoFactorRows=await prisma.$queryRawUnsafe('SELECT "enabled" FROM "AdminTwoFactor" WHERE "userId"=$1 LIMIT 1',s.user.id).catch(()=>[]);
    if(!twoFactorRows?.[0]?.enabled)return res.status(403).json({error:'Set up two-factor authentication before opening the Admin dashboard.'});
  }
  const adminToken=randomToken();
  await prisma.session.create({data:{tokenHash:tokenHash(adminToken),userId:s.user.id,expiresAt:new Date(Date.now()+86400000)}});
  const parts=[`rp_admin_session=${adminToken}`,'Max-Age=86400','Path=/','HttpOnly','SameSite=Lax'];
  if(process.env.NODE_ENV==='production')parts.push('Secure');
  res.setHeader('Set-Cookie',parts.join('; '));
  res.json({ok:true,user:{id:s.user.id,name:s.user.name,email:s.user.email,role:adminAccess?.role||s.user.role}});
}

function loginPage(){
function showPasswordFeedback(message,type){const el=document.getElementById("passwordFeedback"),input=document.getElementById("password");el.className="";el.replaceChildren();const line=document.createElement("span");line.className="feedback-line";const copy=document.createElement("span");copy.className="feedback-copy";const check=document.createElement("span");check.className="feedback-check";check.textContent="✓";const messageNode=document.createElement("span");messageNode.id="passwordFeedbackText";messageNode.textContent=message;copy.append(check,messageNode);el.append(line,copy);void el.offsetWidth;el.className="visible "+type;input.classList.remove("auth-error","auth-success");input.classList.add(type==="success"?"auth-success":"auth-error");}
}

function install(app){
  if(installed)return;
  installed=true;
  originalGet.call(app,'/admin-login',async(req,res,next)=>{try{res.type('html').send(loginPage())}catch(e){next(e)}});
  originalPost.call(app,'/api/admin/session',async(req,res,next)=>{try{await createAdminSessionFromUser(req,res)}catch(e){next(e)}});
  originalPost.call(app,'/api/admin/logout',async(req,res,next)=>{try{
    const token=getCookie(req,'rp_admin_session');
    if(token)await prisma.session.deleteMany({where:{tokenHash:tokenHash(token)}});
    const clearParts=['rp_admin_session=','Max-Age=0','Path=/','HttpOnly','SameSite=Lax'];
    if(process.env.NODE_ENV==='production')clearParts.push('Secure');
    res.setHeader('Set-Cookie',clearParts.join('; '));
    res.json({ok:true});
  }catch(e){next(e)}});
}
express.application.get=function(path,...handlers){install(this);return originalGet.call(this,path,...handlers)};
express.application.post=function(path,...handlers){install(this);return originalPost.call(this,path,...handlers)};
