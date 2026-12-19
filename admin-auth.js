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
  return '<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Admin Login · reputetechs.in</title><style>body{margin:0;background:#f6f7fb;color:#171a2b;font-family:Inter,system-ui,sans-serif;min-height:100vh;display:grid;place-items:center}.card{width:min(420px,92vw);background:#fff;border:1px solid #e6e8ef;border-radius:16px;padding:28px;box-shadow:0 15px 45px rgba(16,21,43,.12)}h1{margin:0 0 8px;font-size:24px}.sub{color:#667085;font-size:13px}.form{display:grid;gap:10px;margin-top:18px}input{width:100%;box-sizing:border-box;padding:12px;border:1px solid #d9dce5;border-radius:9px;font:inherit;transition:border-color .22s ease,box-shadow .22s ease}input.auth-error{border-color:#d94841;box-shadow:inset 0 -2px 0 #d94841}input.auth-success{border-color:#36b86b;box-shadow:inset 0 -2px 0 #36b86b}button{padding:12px;border:0;border-radius:9px;background:#5146e5;color:#fff;font-weight:700;font-size:14px}#passwordFeedback{display:block;max-height:0;overflow:hidden;box-sizing:border-box;opacity:0;transform:translateY(-16px) scale(.98);transform-origin:top;padding:0 10px;border:0;margin:0;border-radius:8px;font-size:12px;line-height:1.45;will-change:max-height,opacity,transform,padding,margin,border-width;border-width:0}
#passwordFeedback.visible{max-height:140px;opacity:1;transform:translateY(0) scale(1);padding:9px 10px;margin-top:1px;border-width:1px}
#passwordFeedback.enter{animation:adminFeedbackReveal .52s cubic-bezier(.18,.78,.24,1) both}
@keyframes adminFeedbackReveal{0%{opacity:0;transform:translateY(-16px) scale(.98);max-height:0;padding-top:0;padding-bottom:0;margin-top:0;border-width:0}68%{opacity:1;transform:translateY(3px) scale(1)}100%{opacity:1;transform:translateY(0) scale(1);max-height:140px;padding-top:9px;padding-bottom:9px;margin-top:1px;border-width:1px}}#passwordFeedback.error{background:#fff0ef;border:1px solid #f1c7c3;color:#b42318}#passwordFeedback.success{background:#edf7ed;border:1px solid #c9e2c7;color:#28633a}#passwordFeedback .feedback-line{display:block;width:100%;height:3px;border-radius:99px;margin:0 0 7px;background:linear-gradient(90deg,#d94841 0%,#d94841 100%);transform-origin:left;animation:feedbackSlide .38s .08s cubic-bezier(.2,.7,.2,1) both}#passwordFeedback.success .feedback-line{background:linear-gradient(90deg,#36b86b,#36b86b)}#passwordFeedback .feedback-copy{display:flex;align-items:center;gap:7px}#passwordFeedback .feedback-check{display:none;width:20px;height:20px;border-radius:50%;align-items:center;justify-content:center;background:#25c76a;color:white;font-weight:900;box-shadow:0 0 0 4px rgba(37,199,106,.12),0 0 14px rgba(37,199,106,.35)}#passwordFeedback.success .feedback-check{display:inline-flex;animation:feedbackPop .38s .48s cubic-bezier(.2,.8,.2,1) both}@keyframes adminFeedbackDrop{0%{opacity:0;transform:translateY(-16px);max-height:0;padding-top:0;padding-bottom:0}65%{opacity:1;transform:translateY(3px)}100%{opacity:1;transform:translateY(0);max-height:110px;padding-top:9px;padding-bottom:9px}}@keyframes feedbackSlide{from{transform:scaleX(0);opacity:.5}to{transform:scaleX(1);opacity:1}}@keyframes feedbackPop{0%{transform:scale(.4);opacity:0}75%{transform:scale(1.15)}100%{transform:scale(1);opacity:1}}#login:disabled{opacity:.72;cursor:wait}#msg{display:none}</style></head><body><div class="card"><h1>reputetechs.in</h1><div style="font-weight:800;font-size:18px">SaaS Admin Login</div><p class="sub">Restricted to authorized platform administrators.</p><div class="form"><input id="email" type="email" autocomplete="username" placeholder="Admin email"><input id="password" type="password" autocomplete="current-password" placeholder="Password"><div id="passwordFeedback" aria-live="polite"><span class="feedback-line"></span><span class="feedback-copy"><span class="feedback-check">✓</span><span id="passwordFeedbackText"></span></span></div><button id="login">Sign in to Admin Panel</button><div id="msg"></div></div></div><script>let loginPending=false;function showPasswordFeedback(message,type){const el=document.getElementById("passwordFeedback"),input=document.getElementById("password");el.className="";el.replaceChildren();const line=document.createElement("span");line.className="feedback-line";const copy=document.createElement("span");copy.className="feedback-copy";const check=document.createElement("span");check.className="feedback-check";check.textContent="✓";const messageNode=document.createElement("span");messageNode.id="passwordFeedbackText";messageNode.textContent=message;copy.append(check,messageNode);el.append(line,copy);void el.offsetWidth;el.className="visible enter "+type;input.classList.remove("auth-error","auth-success");input.classList.add(type==="success"?"auth-success":"auth-error");}async function login(){if(loginPending)return;const button=document.getElementById("login"),msg=document.getElementById("msg"),password=document.getElementById("password").value;msg.textContent="";if(!password){showPasswordFeedback("Please enter your password.","error");document.getElementById("password").focus();return;}loginPending=true;button.disabled=true;button.textContent="Signing in…";try{let r=await fetch("/api/auth/login",{method:"POST",headers:{"Content-Type":"application/json"},credentials:"include",body:JSON.stringify({email:document.getElementById("email").value,password})});let d=await r.json().catch(()=>({}));if(!r.ok)throw new Error(d.error||"Invalid email or password");if(d.twoFactorRequired){showPasswordFeedback("✓ Password correct. Continue to verification…","success");await new Promise(resolve=>setTimeout(resolve,1100));location.href="/admin-2fa-login";return}if(d.twoFactorSetupRequired){showPasswordFeedback("✓ Password correct. Continue to secure setup…","success");await new Promise(resolve=>setTimeout(resolve,1100));location.href="/admin-two-factor";return}r=await fetch("/api/admin/session",{method:"POST",credentials:"include"});d=await r.json().catch(()=>({}));if(!r.ok)throw new Error(d.error||"Admin access denied");showPasswordFeedback("✓ Password correct. Signed in successfully.","success");await new Promise(resolve=>setTimeout(resolve,1100));location.href="/admin-panel"}catch(e){showPasswordFeedback(e.message||"Unable to sign in. Please try again.","error");}finally{loginPending=false;button.disabled=false;button.textContent="Sign in to Admin Panel";}}document.getElementById("login").onclick=login;document.addEventListener("keydown",e=>{if(e.key==="Enter")login()});</script></body></html>';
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
