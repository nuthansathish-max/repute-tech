import express from 'express';
import crypto from 'node:crypto';
import { PrismaClient } from '@prisma/client';
import { getCookie, tokenHash } from './auth.js';
import { queueAdminPushEvent } from './admin-push.js';
import { hasGlobalSuperAdminAccess } from './admin-access.js';

// Isolated business-account flow. This module does not modify review, QR, order,
// Google, or existing dashboard business data. It adds only business selection
// and creation endpoints/UI.
const prisma = new PrismaClient();
const originalGet = express.application.get;
const originalPost = express.application.post;
let installed = false;
let installing = false;

const CATEGORIES = [
  {id:'restaurant_hotel_cafe', label:'Restaurant / Hotel / Café', icon:'restaurant', description:'Restaurants, hotels, cafés and dining businesses'},
  {id:'medical_clinic', label:'Medical / Clinic', icon:'medical_services', description:'Doctors, clinics, hospitals and healthcare'},
  {id:'theater', label:'Theater', icon:'theaters', description:'Cinema halls, theaters and entertainment venues'},
  {id:'grocery_supermarket', label:'Grocery Shop / Supermarket', icon:'shopping_cart', description:'Grocery stores, supermarkets and daily needs'},
  {id:'clothing', label:'Clothing / Cloth Shop', icon:'checkroom', description:'Clothing, fashion and textile shops'},
  {id:'salon_beauty', label:'Salon / Beauty Parlour', icon:'content_cut', description:'Salons, beauty parlours and grooming'},
  {id:'photography', label:'Photography', icon:'photo_camera', description:'Photo studios, photographers and media'},
  {id:'gaming_cafe', label:'Gaming Café', icon:'sports_esports', description:'Gaming cafés and esports spaces'},
  {id:'automobile_works', label:'Automobile Works', icon:'directions_car', description:'Garages, workshops and automobile services'},
  {id:'commercial_industries', label:'Commercial Industries', icon:'factory', description:'Commercial, industrial and B2B businesses'},
  {id:'gym_fitness', label:'Gym / Fitness', icon:'fitness_center', description:'Gyms, fitness centres and wellness businesses'},
  {id:'small_local_shop', label:'Small Local Shops', icon:'storefront', description:'Local shops and neighbourhood businesses'},
  {id:'other_businesses', label:'Other Businesses', icon:'business', description:'Any other type of business'}
];

function slugify(value){
  const base=String(value||'business').toLowerCase().trim().replace(/[^a-z0-9]+/g,'-').replace(/^-+|-+$/g,'').slice(0,48)||'business';
  return `${base}-${crypto.randomBytes(4).toString('hex')}`;
}

async function currentUser(req){
  const token=getCookie(req,'rp_session');
  if(!token)return null;
  const session=await prisma.session.findUnique({where:{tokenHash:tokenHash(token)},include:{user:true}});
  if(!session || session.expiresAt<new Date())return null;
  return session.user;
}

async function readJsonBody(req){
  if(req.body && typeof req.body==='object')return req.body;
  return await new Promise(resolve=>{
    let raw='';
    req.on('data',chunk=>{raw+=chunk});
    req.on('end',()=>{
      try{resolve(raw?JSON.parse(raw):{})}catch{resolve({})}
    });
    req.on('error',()=>resolve({}));
  });
}

async function ensureCategoryTable(){
  await prisma.$executeRawUnsafe(`CREATE TABLE IF NOT EXISTS "BusinessCategory" ("business_id" TEXT PRIMARY KEY, "category" TEXT NOT NULL, "custom_category" TEXT, "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP)`);
}

async function ensureBusinessDetailsTable(){
  await prisma.$executeRawUnsafe(`CREATE TABLE IF NOT EXISTS "BusinessDetails" ("business_id" TEXT PRIMARY KEY, "owner_count" INTEGER NOT NULL DEFAULT 1, "address" TEXT, "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP, "updated_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP)`);
}

async function ensureCustomPlanColumns(){await prisma.$executeRawUnsafe(`ALTER TABLE "PlanRequest" ADD COLUMN IF NOT EXISTS "isCustom" BOOLEAN NOT NULL DEFAULT FALSE`);await prisma.$executeRawUnsafe(`ALTER TABLE "PlanRequest" ADD COLUMN IF NOT EXISTS "customDetails" TEXT`)}

async function ensureTrialColumns(){
  await prisma.$executeRawUnsafe(`ALTER TABLE "Subscription" ADD COLUMN IF NOT EXISTS "trialStartedAt" TIMESTAMP(3)`);
  await prisma.$executeRawUnsafe(`ALTER TABLE "Subscription" ADD COLUMN IF NOT EXISTS "trialEndsAt" TIMESTAMP(3)`);
}

function mappedPrismaType(category){
  if(category==='restaurant_hotel_cafe')return 'RESTAURANT';
  if(category==='salon_beauty')return 'SALON';
  return 'OTHER';
}

async function businessesFor(user){
  const where=await hasGlobalSuperAdminAccess(prisma,user.id)?{}:{members:{some:{userId:user.id}}};
  return prisma.business.findMany({where,include:{locations:true,subscription:true},orderBy:{createdAt:'asc'}});
}

function setupPage(){
  const cards=CATEGORIES.map((c,i)=>`<button class="category-card ${i===0?'selected':''}" data-id="${c.id}" onclick="selectCategory(this)"><span class="icon material-symbols-outlined">${c.icon}</span><span class="check">✓</span><strong>${c.label}</strong><small>${c.description}</small></button>`).join('');
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Business Setup · reputetechs.in</title><link rel="preconnect" href="https://fonts.googleapis.com"><link href="https://fonts.googleapis.com/css2?family=Inter:wght@400;500;600;700;800&family=Material+Symbols+Outlined:opsz,wght,FILL,GRAD@20..48,400,0,0" rel="stylesheet"><style>
:root{--bg:#f8f9fa;--card:#fff;--ink:#191c1d;--muted:#666b75;--line:#e5e7eb;--p:#4f46e5;--p2:#7c3aed}*{box-sizing:border-box}body{margin:0;background:var(--bg);color:var(--ink);font-family:Inter,system-ui,sans-serif}.wrap{max-width:760px;margin:auto;padding:28px 18px 44px}.brand{font-weight:800;font-size:20px;margin-bottom:30px}.brand span{color:var(--p)}h1{font-size:30px;line-height:1.15;margin:0 0 8px}p{color:var(--muted);font-size:14px;line-height:1.6}.card{background:var(--card);border:1px solid var(--line);border-radius:18px;padding:18px;margin-top:18px}.grid{display:grid;grid-template-columns:repeat(2,1fr);gap:12px}.category-card{position:relative;text-align:left;min-height:145px;padding:15px;border:1px solid var(--line);border-radius:16px;background:#fff;cursor:pointer;display:flex;flex-direction:column;gap:7px;transition:.15s}.category-card.selected{border:2px solid var(--p);box-shadow:0 5px 18px rgba(79,70,229,.12)}.icon{font-size:25px;color:var(--p);background:#eef2ff;border-radius:11px;padding:8px;width:43px}.category-card strong{font-size:14px}.category-card small{font-size:11.5px;color:var(--muted);line-height:1.35}.check{position:absolute;right:12px;top:12px;width:21px;height:21px;border-radius:50%;border:2px solid #c7cbd3;color:transparent;text-align:center;font-size:12px;line-height:18px}.selected .check{background:var(--p);border-color:var(--p);color:#fff}.field{display:grid;gap:7px;margin-top:14px}.field label{font-size:12px;font-weight:700}.field input{width:100%;padding:12px;border:1px solid var(--line);border-radius:10px;font:inherit}.field textarea#businessAddress{width:100%;padding:12px;border:1px solid var(--line);border-radius:10px;font:inherit;resize:vertical;min-height:82px}.btn{border:0;border-radius:11px;background:linear-gradient(90deg,var(--p),var(--p2));color:#fff;padding:12px 16px;font-weight:700;cursor:pointer;width:100%;margin-top:14px}.msg{margin-top:10px;font-size:13px;color:#b42318}.hidden{display:none}@media(max-width:560px){.grid{grid-template-columns:1fr 1fr}.category-card{min-height:155px}h1{font-size:26px}}

:root{--bg:#f4f5ff;--ink:#171a35;--muted:#667085;--line:#e7e8f2;--p:#5145e5;--p2:#9333ea}
body{background:radial-gradient(ellipse at 10% 0%,#e9e8ff 0,transparent 36%),radial-gradient(ellipse at 100% 12%,#fce7f3 0,transparent 30%),#f6f7fc}
.wrap{max-width:1040px;padding:30px 22px 60px}.brand{font-size:21px;letter-spacing:-.5px;margin-bottom:25px;color:#25234d}.brand span{color:#6d28d9}
.hero{padding:25px 27px;border-radius:22px;background:linear-gradient(115deg,#17384a 0%,#0f766e 58%,#c0782d 100%);color:#fff;box-shadow:0 18px 45px rgba(15,76,80,.16);margin-bottom:20px;position:relative;overflow:hidden}.hero h1{font-size:28px;max-width:700px;margin:0 0 8px}.hero p{color:#e7e7ff;margin:0;max-width:720px}.steps{display:flex;gap:8px;flex-wrap:wrap;margin-top:18px}.steps span{padding:7px 11px;border-radius:30px;background:rgba(255,255,255,.13);border:1px solid rgba(255,255,255,.2);font-size:11px;font-weight:700}.steps span.active{background:#fff;color:#4338ca}
.card{border:1px solid #e6e7f2;border-radius:20px;padding:22px;margin-top:16px;box-shadow:0 8px 28px rgba(25,28,65,.045)}.section-head{display:flex;justify-content:space-between;align-items:flex-start;gap:12px;margin-bottom:15px}.section-head h2{font-size:18px;color:#211f46;margin:0 0 5px}.section-head p{margin:0;font-size:12px}.section-kicker{font-size:10px;font-weight:800;letter-spacing:1px;text-transform:uppercase;color:#6d28d9;background:#f1efff;padding:6px 9px;border-radius:30px;white-space:nowrap}
#planGrid{grid-template-columns:repeat(3,minmax(0,1fr))!important;gap:12px}#planGrid .category-card{min-height:150px;padding:16px;border-radius:16px;background:linear-gradient(160deg,#fff,#faf9ff);border:1px solid #e3e2f2}#planGrid .category-card strong{font-size:15px;color:#25234d}#planGrid .category-card b{font-size:18px;color:#4338ca;margin:2px 0}#planGrid .category-card small{font-size:11px;line-height:1.5}#planGrid .category-card.selected{border:2px solid #635bdf;background:linear-gradient(145deg,#f2f0ff,#fff);box-shadow:0 8px 22px rgba(79,70,229,.13)}
.plan-note{background:linear-gradient(90deg,#eef2ff,#faf5ff);border:1px solid #ddd6fe;border-radius:12px;padding:11px 13px;color:#4338ca;font-size:12px;line-height:1.5;margin-bottom:14px}
#categoryGrid{display:grid;grid-template-columns:repeat(3,minmax(0,1fr));gap:11px}.category-card[data-id]{min-height:130px;padding:14px;border-radius:15px;border:1px solid #e6e8f0;background:#fff}.category-card[data-id] strong{font-size:13px;color:#242342}.category-card[data-id] small{font-size:11px}.category-card[data-id] .icon{font-size:23px;background:#f0efff;color:#5b4de3;width:42px;border-radius:12px}.category-card[data-id].selected{border:2px solid #6659e8;background:linear-gradient(145deg,#f4f2ff,#fff);box-shadow:0 7px 18px rgba(79,70,229,.1)}
.details-grid{display:grid;grid-template-columns:1fr 1fr;gap:0 16px}.field{margin-top:13px}.field label{font-size:12px;color:#34345a}.field input,.field textarea#businessAddress,.field textarea#customPlanDetails{padding:13px 14px;border:1px solid #dfe2ed;border-radius:11px;background:#fbfcff;font-size:13px;outline:none}.field input:focus,.field textarea:focus{border-color:#7770e8;box-shadow:0 0 0 3px rgba(99,91,219,.1)}.field.address-field{grid-column:1/-1}.btn{padding:14px 18px;border-radius:12px;background:linear-gradient(100deg,#4f46e5,#7c3aed 70%,#a855f7);box-shadow:0 8px 18px rgba(79,70,229,.18);font-size:14px}.privacy-note{margin-top:12px;padding:11px 13px;border-radius:12px;background:#f0fdf4;border:1px solid #bbf7d0;color:#166534;font-size:11px;line-height:1.5}
@media(max-width:720px){.wrap{padding:18px 12px 38px}.hero{padding:21px 18px}.hero h1{font-size:23px}.card{padding:16px}#planGrid{grid-template-columns:repeat(2,minmax(0,1fr))!important}#categoryGrid{grid-template-columns:repeat(2,minmax(0,1fr))}.category-card[data-id]{min-height:140px}}
@media(max-width:420px){#planGrid{grid-template-columns:1fr!important}#categoryGrid{grid-template-columns:1fr 1fr}.details-grid{grid-template-columns:1fr}.field.address-field{grid-column:auto}.category-card[data-id]{padding:11px;min-height:142px}}
 /* Balanced Repute Tech palette: teal, ocean blue and warm amber */
 :root{--bg:#f4f7f6;--ink:#172b33;--muted:#66777b;--line:#dfe9e6;--p:#0f766e;--p2:#256d85}
 body{background:radial-gradient(ellipse at 0% 0%,#e3f3ef 0,transparent 36%),radial-gradient(ellipse at 100% 10%,#fff0df 0,transparent 30%),#f4f7f6}
 .brand{color:#17384a}.brand span{color:#0f766e}
 .hero{background:linear-gradient(115deg,#17384a 0%,#0f766e 58%,#c0782d 100%);box-shadow:0 18px 45px rgba(15,76,80,.16)}
 .hero p{color:#e6f5f1}.steps span.active{color:#0f766e}
 .section-head h2{color:#17384a}.section-kicker{color:#9a5b19;background:#fff2df}
 #planGrid .category-card{background:linear-gradient(160deg,#fff,#f4faf8);border-color:#dfe9e6}
 #planGrid .category-card strong{color:#17384a}
 #planGrid .category-card b{color:#0f766e}
 #planGrid .category-card.selected{border:2px solid #0f766e;background:linear-gradient(145deg,#e7f5f1,#fff);box-shadow:0 8px 22px rgba(15,118,110,.13)}
 .plan-note{background:linear-gradient(90deg,#e9f6f2,#fff5e8);border-color:#d7e9df;color:#315e59}
 #categoryGrid .category-card[data-id]{border-color:#e0e9e6;background:linear-gradient(155deg,#fff,#fbfdfc)}
 #categoryGrid .category-card[data-id] strong{color:#203b43}
 #categoryGrid .category-card[data-id] .icon{background:#e7f4f1;color:#0f766e}
 #categoryGrid .category-card[data-id]:nth-child(3n + 2) .icon{background:#fff1df;color:#b56b1f}
 #categoryGrid .category-card[data-id]:nth-child(3n) .icon{background:#eaf1fb;color:#356b9a}
 #categoryGrid .category-card[data-id].selected{border:2px solid #0f766e;background:linear-gradient(145deg,#eaf7f2,#fff);box-shadow:0 7px 18px rgba(15,118,110,.11)}
 .selected .check{background:#0f766e;border-color:#0f766e}
 .field label{color:#29434a}
 .field input,.field textarea#businessAddress,.field textarea#customPlanDetails{border-color:#dce7e3;background:#fbfdfc}
 .field input:focus,.field textarea:focus{border-color:#0f9488;box-shadow:0 0 0 3px rgba(15,118,110,.11)}
 .btn{background:linear-gradient(100deg,#0f766e,#256d85 72%,#c0782d);box-shadow:0 8px 18px rgba(15,118,110,.17)}
 .privacy-note{background:#edf8f2;border-color:#cce8d8;color:#236246}

</style></head><body><div class="wrap"><div class="brand">repute<span>techs.in</span></div><div class="hero"><h1 id="pageTitle">Build your Repute Tech workspace</h1><p id="pageSubtitle">Choose the right subscription, tell us about your business, and get a workspace tailored to the way you operate.</p><div class="steps"><span class="active">1 · Choose plan</span><span>2 · Business type</span><span>3 · Business details</span><span>4 · Review & continue</span></div></div><div class="card"><div class="section-head"><div><h2>Choose your subscription</h2><p>Compare plans and choose what fits your business today.</p></div><span class="section-kicker">7-day free trial</span></div><div class="plan-note"><b>Every eligible plan includes a 7-day free trial.</b> No subscription payment is required during the trial. Select based on your expected business volume and the tools you need.</div><div id="planGrid" class="grid"><div style="grid-column:1/-1;padding:18px;text-align:center;color:var(--muted)">Loading available subscription plans…</div></div></div><div class="card"><div class="section-head"><div><h2>What type of business do you run?</h2><p>We use this to tailor your tools and workspace.</p></div><span class="section-kicker">Business profile</span></div><div id="categoryGrid">${cards}</div><div id="customPlanField" class="field hidden"><label>Custom plan requirements</label><textarea id="customPlanDetails" maxlength="1000" rows="4" placeholder="Tell us about your required features, expected business volume, number of users/locations, or other requirements"></textarea></div><div id="otherField" class="field hidden"><label>Enter your business type</label><input id="customCategory" placeholder="e.g. Travel agency"></div></div><div class="card"><div class="section-head"><div><h2>Business details</h2><p>These details help us set up and identify your business correctly.</p></div><span class="section-kicker">Your information</span></div><div class="details-grid"><div class="field"><label>Business name</label><input id="businessName" minlength="2" maxlength="100" placeholder="Enter your business name"></div><div class="field"><label>Business phone number</label><input id="businessPhone" type="tel" inputmode="tel" maxlength="20" placeholder="Enter your business phone number"></div><div class="field address-field"><label>Full business address</label><textarea id="businessAddress" maxlength="500" rows="3" placeholder="Shop/building, street, area, city, state and PIN code"></textarea><small style="font-size:11.5px;color:var(--muted);line-height:1.45">Add the full address so your business profile is accurate. You can update it later in Account Settings.</small></div></div><div class="privacy-note">🔒 Your business details stay linked to this account. Existing reviews, customers, menus, QR codes and orders are not deleted when you update this profile.</div><button class="btn" id="createBtn">Create business & continue</button><div id="msg" class="msg"></div></div><script>
const setupContext={mode:'create',businessId:'',name:'',phone:'',address:'',category:'restaurant_hotel_cafe',customCategory:''};let selected='restaurant_hotel_cafe';let selectedPlan='';const $=id=>document.getElementById(id);const esc=s=>String(s??'').replace(/[&<>\\"']/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','\\"':'&quot;',"'":'&#039;'}[c]));
function selectPlan(el){document.querySelectorAll('#planGrid [data-plan]').forEach(x=>x.classList.remove('selected'));el.classList.add('selected');selectedPlan=el.dataset.plan;$('customPlanField').classList.toggle('hidden',selectedPlan!=='CUSTOM');$('msg').textContent=''}
async function loadAvailablePlans(){const grid=$('planGrid');try{const data=await req('/public/plan-catalog');const plans=Array.isArray(data.plans)?data.plans:[];grid.innerHTML=plans.map((p,i)=>'<button type="button" class="category-card '+(i===0?'selected':'')+'" data-plan="'+esc(p.code)+'" onclick="selectPlan(this)"><strong>'+esc(p.name)+'</strong><b>₹'+Number(p.price||0).toLocaleString('en-IN')+' / '+(p.billingInterval==='YEAR'?'year':'month')+'</b><small>'+esc(p.description||'7-day free trial included')+'</small></button>').join('')+'<button type="button" class="category-card" data-plan="CUSTOM" onclick="selectPlan(this)"><strong>Custom Plan / Enterprise</strong><b>Request a quotation</b><small>For tailored features, limits or enterprise requirements</small></button>';selectedPlan=plans[0]?.code||'CUSTOM';if(!plans.length)grid.querySelector('[data-plan="CUSTOM"]')?.classList.add('selected');}catch(e){grid.innerHTML='<div style="grid-column:1/-1;color:#b42318;padding:12px">Unable to load subscription plans. Please refresh and try again.</div>';selectedPlan='';}}
function selectCategory(el){document.querySelectorAll('.category-card[data-id]').forEach(x=>x.classList.remove('selected'));el.classList.add('selected');selected=el.dataset.id;$(\'otherField\').classList.toggle('hidden',selected!==\'other_businesses\');$(\'msg\').textContent=''}
async function req(path,opt={}){const r=await fetch('/api'+path,{credentials:'same-origin',headers:{'Content-Type':'application/json',...(opt.headers||{})},...opt});let d={};try{d=await r.json()}catch{}if(!r.ok)throw new Error(d.error||'Request failed');return d}
if(setupContext.mode==='existing'){$('businessName').value=setupContext.name||'';$('businessPhone').value=setupContext.phone||'';$('businessAddress').value=setupContext.address||'';selected=setupContext.category||'restaurant_hotel_cafe';document.querySelectorAll('.category-card[data-id]').forEach(x=>x.classList.toggle('selected',x.dataset.id===selected));if(selected==='other_businesses'){$('otherField').classList.remove('hidden');$('customCategory').value=setupContext.customCategory||'';}}
loadAvailablePlans();
$(\'businessName\').addEventListener('input',()=>$(\'msg\').textContent='');
$(\'createBtn\').onclick=async()=>{const name=$(\'businessName\').value.trim();$(\'msg\').textContent='';if(name.length<2){$(\'msg\').textContent='Please enter a valid business name.';return}if(name.length>100){$(\'msg\').textContent='Business name must be 100 characters or less.';return}if(selected==='other_businesses'&&!$(\'customCategory\').value.trim()){$(\'msg\').textContent='Please enter your business type.';return}try{$(\'createBtn\').disabled=true;$(\'createBtn\').textContent='Creating…';const businessPhone=$(\'businessPhone\').value.trim();const address=$(\'businessAddress\').value.trim();const customPlanDetails=$(\'customPlanDetails\')?.value.trim()||'';if(!selectedPlan){$('msg').textContent='Subscription plans are still loading. Please refresh and try again.';return}if(selectedPlan==='CUSTOM'&&customPlanDetails.length<10){$(\'msg\').textContent='Please describe your custom plan requirements.';return}if(businessPhone.length<7||businessPhone.length>20){$(\'msg\').textContent='Please enter a valid business phone number.';return}if(address.length<3||address.length>500){$(\'msg\').textContent='Business address must be between 3 and 500 characters.';return}if(setupContext.mode==='existing'){const saved=await req('/businesses/update-subscription-profile',{method:'POST',body:JSON.stringify({businessId:setupContext.businessId,name,category:selected,customCategory:$('customCategory').value.trim(),planCode:selectedPlan,phone:businessPhone,address,customPlanDetails})});location.href='/?businessId='+encodeURIComponent(setupContext.businessId)+'&subscriptionRequestId='+encodeURIComponent(saved.request.id)}else{await req('/businesses/create',{method:'POST',body:JSON.stringify({name,category:selected,customCategory:$('customCategory').value.trim(),planCode:selectedPlan,phone:businessPhone,address,customPlanDetails})});location.href='/'}}catch(e){$(\'msg\').textContent=e.message;$(\'createBtn\').disabled=false;$(\'createBtn\').textContent='Create business & continue'}};
</script></body></html>`;
}

function install(app){
  if(installed||installing)return; installing=true;
  originalGet.call(app,'/business-setup',async(req,res,next)=>{try{const user=await currentUser(req);if(!user)return res.redirect('/');await ensureCategoryTable();res.type('html').send(setupPage())}catch(e){next(e)}});
  originalGet.call(app,'/subscription-setup',async(req,res,next)=>{try{
    const user=await currentUser(req);if(!user)return res.redirect('/');
    const businessId=String(req.query.businessId||'').trim();if(!businessId)return res.status(400).send('Business selection is required.');
    const business=await prisma.business.findFirst({where:{id:businessId,members:{some:{userId:user.id,role:'OWNER'}}},select:{id:true,name:true,phone:true}});
    if(!business)return res.status(403).send('Business access denied.');
    await ensureCategoryTable();await ensureBusinessDetailsTable();
    const cat=await prisma.$queryRawUnsafe('SELECT category,custom_category FROM "BusinessCategory" WHERE business_id=$1',businessId);
    const details=await prisma.$queryRawUnsafe('SELECT address FROM "BusinessDetails" WHERE business_id=$1',businessId);
    const context={mode:'existing',businessId:business.id,name:business.name,phone:business.phone||'',address:details[0]?.address||'',category:cat[0]?.category||'restaurant_hotel_cafe',customCategory:cat[0]?.custom_category||''};
    let page=setupPage();page=page.replace("const setupContext={mode:'create',businessId:'',name:'',phone:'',address:'',category:'restaurant_hotel_cafe',customCategory:''};let selected='restaurant_hotel_cafe';let selectedPlan='';","const setupContext="+JSON.stringify(context).replace(/</g,'\\u003c')+";let selected=setupContext.category;let selectedPlan='';");
    page=page.replace('<h1 id="pageTitle">Build your Repute Tech workspace</h1>','<h1 id="pageTitle">Renew your subscription & update your business profile</h1>');
    page=page.replace('Choose the right subscription, tell us about your business, and get a workspace tailored to the way you operate.','Your existing business account stays the same. Confirm your details, choose a plan and continue to payment.');
    page=page.replace('Create business & continue','Save details & continue to payment');
    res.type('html').send(page);
  }catch(e){next(e)}});
  originalGet.call(app,'/api/business-categories',async(req,res,next)=>{try{await ensureCategoryTable();res.json(CATEGORIES)}catch(e){next(e)}});
  originalGet.call(app,'/api/public/plan-catalog',async(req,res,next)=>{try{const plans=await prisma.planCatalog.findMany({where:{active:true},select:{code:true,name:true,price:true,billingInterval:true,description:true},orderBy:[{price:'asc'},{name:'asc'}]});res.set('Cache-Control','no-store, no-cache, must-revalidate');res.json({plans})}catch(e){next(e)}});
  originalGet.call(app,'/api/businesses',async(req,res,next)=>{try{const user=await currentUser(req);if(!user)return res.status(401).json({error:'Authentication required'});const bs=await businessesFor(user);await ensureCategoryTable();const byId=new Map();for(const b of bs){const rows=await prisma.$queryRawUnsafe('SELECT category, custom_category FROM "BusinessCategory" WHERE business_id = $1',b.id);if(rows[0])byId.set(b.id,rows[0]);}const selected=getCookie(req,'rp_business_id');bs.sort((a,b)=>String(a.id)===String(selected)?-1:String(b.id)===String(selected)?1:0);res.json(bs.map(b=>{const c=byId.get(b.id);const label=c?.category==='other_businesses'?(c.custom_category||'Other Businesses'):CATEGORIES.find(x=>x.id===c?.category)?.label||b.type;return {...b,category:c?.category||null,customCategory:c?.custom_category||null,categoryLabel:label}}))}catch(e){next(e)}});
  originalPost.call(app,'/api/businesses/select',async(req,res,next)=>{try{const user=await currentUser(req);if(!user)return res.status(401).json({error:'Authentication required'});const body=await readJsonBody(req);const id=String(body?.businessId||'');const globalAdmin=await hasGlobalSuperAdminAccess(prisma,user.id);const allowed=await prisma.business.findFirst({where:{id,...(globalAdmin?{}:{members:{some:{userId:user.id}}})}});if(!allowed)return res.status(404).json({error:'Business not found'});res.setHeader('Set-Cookie',`rp_business_id=${encodeURIComponent(id)}; Path=/; HttpOnly; SameSite=Lax; Max-Age=1209600`);res.json({ok:true,businessId:id})}catch(e){next(e)}});

  originalGet.call(app,'/api/businesses/subscription-profile',async(req,res,next)=>{try{
    const user=await currentUser(req);if(!user)return res.status(401).json({error:'Authentication required'});
    const businessId=String(req.query.businessId||'').trim();if(!businessId)return res.status(400).json({error:'Business selection is required'});
    const business=await prisma.business.findFirst({where:{id:businessId,members:{some:{userId:user.id,role:'OWNER'}}},select:{id:true,name:true,phone:true,type:true}});
    if(!business)return res.status(403).json({error:'Only the business owner can manage its subscription'});
    await ensureCategoryTable();await ensureBusinessDetailsTable();
    const cat=await prisma.$queryRawUnsafe('SELECT category,custom_category FROM "BusinessCategory" WHERE business_id=$1',businessId);
    const details=await prisma.$queryRawUnsafe('SELECT address,owner_count FROM "BusinessDetails" WHERE business_id=$1',businessId);
    res.set('Cache-Control','no-store, no-cache, must-revalidate');
    res.json({businessId:business.id,name:business.name,phone:business.phone||'',type:business.type||'',category:cat[0]?.category||'restaurant_hotel_cafe',customCategory:cat[0]?.custom_category||'',address:details[0]?.address||'',ownerCount:details[0]?.owner_count||1});
  }catch(e){next(e)}});
  originalPost.call(app,'/api/businesses/update-subscription-profile',async(req,res,next)=>{try{
    const user=await currentUser(req);if(!user)return res.status(401).json({error:'Authentication required'});
    const body=await readJsonBody(req),businessId=String(body?.businessId||'').trim(),name=String(body?.name||'').trim(),category=String(body?.category||''),custom=String(body?.customCategory||'').trim(),phone=String(body?.phone||'').trim(),address=String(body?.address||'').trim(),planCode=String(body?.planCode||'').trim(),customPlanDetails=String(body?.customPlanDetails||'').trim();
    if(!businessId)return res.status(400).json({error:'Business selection is required'});
    if(name.length<2||name.length>100)return res.status(400).json({error:'Business name must be between 2 and 100 characters'});
    if(phone.length<7||phone.length>20)return res.status(400).json({error:'Business phone number must be between 7 and 20 characters'});
    if(address.length<3||address.length>500)return res.status(400).json({error:'Business address must be between 3 and 500 characters'});
    if(!CATEGORIES.some(x=>x.id===category))return res.status(400).json({error:'Invalid business type'});
    if(category==='other_businesses'&&!custom)return res.status(400).json({error:'Please enter your business type'});
    const isCustom=planCode==='CUSTOM',plan=isCustom?null:await prisma.planCatalog.findUnique({where:{code:planCode}});
    if(!isCustom&&(!plan||!plan.active))return res.status(400).json({error:'Please select an available subscription plan'});
    if(isCustom&&customPlanDetails.length<10)return res.status(400).json({error:'Please describe your custom plan requirements'});
    const owned=await prisma.business.findFirst({where:{id:businessId,members:{some:{userId:user.id,role:'OWNER'}}},select:{id:true}});
    if(!owned)return res.status(403).json({error:'Only this business owner can update its subscription profile'});
    await ensureCategoryTable();await ensureBusinessDetailsTable();await ensureCustomPlanColumns();
    const existing=await prisma.planRequest.findFirst({where:{businessId,userId:user.id,status:'PENDING'},orderBy:{createdAt:'desc'}});
    if(existing){const table=await prisma.$queryRawUnsafe('SELECT to_regclass($1) AS name','public."SubscriptionPaymentSubmission"');if(table?.[0]?.name){const open=await prisma.$queryRawUnsafe('SELECT id FROM "SubscriptionPaymentSubmission" WHERE "planRequestId"=$1 AND status IN ($2,$3) LIMIT 1',existing.id,'PENDING','APPROVED');if(open.length)return res.status(409).json({error:'Your payment is already under manual review. Please wait before changing your selected plan.'})}}
    await prisma.$transaction(async tx=>{
      await tx.business.update({where:{id:businessId},data:{name,type:mappedPrismaType(category),phone}});
      await tx.$executeRawUnsafe('INSERT INTO "BusinessCategory" ("business_id","category","custom_category") VALUES ($1,$2,$3) ON CONFLICT ("business_id") DO UPDATE SET "category"=EXCLUDED."category","custom_category"=EXCLUDED."custom_category"',businessId,category,category==='other_businesses'?custom:null);
      await tx.$executeRawUnsafe('INSERT INTO "BusinessDetails" ("business_id","owner_count","address") VALUES ($1,1,$2) ON CONFLICT ("business_id") DO UPDATE SET "address"=EXCLUDED."address","updated_at"=CURRENT_TIMESTAMP',businessId,address);
    });
    const data={planCode:isCustom?'CUSTOM':plan.code,planName:isCustom?'Custom Plan / Enterprise':plan.name,price:isCustom?0:plan.price,billingInterval:isCustom?'MONTH':plan.billingInterval,ownerName:String(user.name||'Business Owner'),contact:phone,paymentStatus:'MANUAL',isCustom,customDetails:isCustom?customPlanDetails:null};
    const request=existing?await prisma.planRequest.update({where:{id:existing.id},data}):await prisma.planRequest.create({data:{businessId,userId:user.id,...data,status:'PENDING'}});
    await prisma.notification.create({data:{userId:user.id,businessId,type:'PLAN_REQUEST_SUBMITTED',title:'Subscription request submitted',message:isCustom?'Your custom plan request is waiting for platform review.':'Your '+plan.name+' subscription request is ready for payment review.'}});
    await prisma.auditLog.create({data:{actorUserId:user.id,action:'BUSINESS_PROFILE_UPDATED_FOR_SUBSCRIPTION',entity:'Business',entityId:businessId,metadata:{planCode:data.planCode,category,addressUpdated:true}}});
    await queueAdminPushEvent(prisma,{eventKey:'PLAN_REQUEST_SUBMITTED:'+request.id,title:'Subscription request received',body:request.planName+' subscription request received for '+name+'.',category:'SUBSCRIPTION',url:'/admin-panel'}).catch(e=>console.error('Plan request push queue failed:',e?.message||e));
    res.setHeader('Set-Cookie','rp_business_id='+encodeURIComponent(businessId)+'; Path=/; HttpOnly; SameSite=Lax; Max-Age=1209600');
    res.status(201).json({ok:true,businessId,request});
  }catch(e){next(e)}});
  originalPost.call(app,'/api/businesses/create',async(req,res,next)=>{try{const user=await currentUser(req);if(!user)return res.status(401).json({error:'Authentication required'});const body=await readJsonBody(req);const name=String(body?.name||'').trim();const category=String(body?.category||'');const custom=String(body?.customCategory||'').trim();const customPlanDetails=String(body?.customPlanDetails||'').trim();const phone=String(body?.phone||'').trim();const address=String(body?.address||'').trim();const planCode=String(body?.planCode||'STARTER');if(name.length<2||name.length>100)return res.status(400).json({error:'Business name must be between 2 and 100 characters'});if(phone.length<7||phone.length>20)return res.status(400).json({error:'Business phone number must be between 7 and 20 characters'});if(address.length<3||address.length>500)return res.status(400).json({error:'Business address must be between 3 and 500 characters'});if(!CATEGORIES.some(x=>x.id===category))return res.status(400).json({error:'Invalid business type'});if(category==='other_businesses'&&!custom)return res.status(400).json({error:'Please enter your business type'});if(planCode==='CUSTOM'&&customPlanDetails.length<10)return res.status(400).json({error:'Please describe your custom plan requirements'});await ensureCategoryTable();await ensureBusinessDetailsTable();await ensureTrialColumns();await ensureCustomPlanColumns();const isCustom=planCode==='CUSTOM';const plan=isCustom?null:await prisma.planCatalog.findUnique({where:{code:planCode}});if(!isCustom&&(!plan||!plan.active))return res.status(400).json({error:'Please select an available subscription plan'});const business=await prisma.business.create({data:{name,type:mappedPrismaType(category),slug:slugify(name),phone,members:{create:{userId:user.id,role:'OWNER'}}}});await prisma.$executeRawUnsafe(`INSERT INTO "BusinessCategory" ("business_id","category","custom_category") VALUES ($1,$2,$3)`,business.id,category,category==='other_businesses'?custom:null);await prisma.$executeRawUnsafe(`INSERT INTO "BusinessDetails" ("business_id","owner_count","address") VALUES ($1,$2,$3)`,business.id,1,address);const trialStart=new Date();const trialEnd=new Date(trialStart.getTime()+7*24*60*60*1000);await prisma.subscription.create({data:{businessId:business.id,plan:isCustom?'CUSTOM_PENDING':plan.code,status:'TRIAL',monthlyPrice:isCustom?0:plan.price,billingInterval:isCustom?'MONTH':plan.billingInterval,provider:'trial',trialStartedAt:trialStart,trialEndsAt:trialEnd}});if(isCustom){await prisma.planRequest.create({data:{businessId:business.id,userId:user.id,planCode:'CUSTOM',planName:'Custom Plan / Enterprise',price:0,billingInterval:'MONTH',ownerName:String(user.name||'Business Owner'),contact:phone,status:'PENDING',paymentStatus:'PENDING',isCustom:true,customDetails:customPlanDetails}})}else{await prisma.planRequest.create({data:{businessId:business.id,userId:user.id,planCode:plan.code,planName:plan.name,price:plan.price,billingInterval:plan.billingInterval,ownerName:String(user.name||'Business Owner'),contact:phone,status:'PENDING',paymentStatus:'PENDING',isCustom:false}})}await queueAdminPushEvent(prisma,{eventKey:'NEW_BUSINESS:'+business.id,title:'New business registered',body:'A new business has joined Repute Tech and is ready for onboarding review.',category:'NEW_BUSINESS',url:'/admin-panel'}).catch(e=>console.error('New business push queue failed:',e?.message||e));res.setHeader('Set-Cookie',`rp_business_id=${encodeURIComponent(business.id)}; Path=/; HttpOnly; SameSite=Lax; Max-Age=1209600`);res.status(201).json({ok:true,businessId:business.id,business})}catch(e){next(e)}});
  installed=true;installing=false;
}

express.application.get=function(path,...handlers){if(handlers.length===0)return originalGet.call(this,path);install(this);return originalGet.call(this,path,...handlers)};
express.application.post=function(path,...handlers){install(this);return originalPost.call(this,path,...handlers)};
