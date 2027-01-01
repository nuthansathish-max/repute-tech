import express from 'express';
import { prisma } from './db.js';
import { getCookie, tokenHash, hashPassword } from './auth.js';
import { ADMIN_PERMISSION_CATALOG, getAdminRoutePermission, getAdminAccessForUser, getAdminAccessStatusForUser, hasAdminPermission } from './admin-access.js';
import { deflateRawSync } from 'node:zlib';
import crypto from 'node:crypto';
import { adminPushConfigured, adminPushPublicKey, ensureAdminPushTables, queueAdminPushEvent, queueAdminPushEventFromWorker } from './admin-push.js';
import { startAdminWebhookWorker } from './admin-webhook-worker.js';
import { startAdminPushDeliveryWorker } from './admin-push-worker.js';
import { ensureAnnouncementTable, publishDueAnnouncementsAsWorker } from './announcement-service.js';

const originalGet=express.application.get;
const originalPost=express.application.post;
const originalPatch=express.application.patch;
const originalDelete=express.application.delete;
let installed=false;
const ADMIN_FEATURE_KEYS=['GOOGLE','WHATSAPP','AI','REVIEWS','ORDERS','MENU','QR','BILLING'];
// All Admin schema objects are provisioned by versioned SQL migrations.
async function ensureAdminFeatureColumn(){ return true; }
async function ensureCustomPlanRequestColumns(){ return true; }
async function ensureWebhookTables(){ return true; }
function webhookId(){return crypto.randomUUID()}
function webhookSignature(secret,body){return 'sha256='+crypto.createHmac('sha256',secret).update(body).digest('hex')}
async function webhookRequest(url,secret,payload){
 const body=JSON.stringify(payload),controller=new AbortController(),timer=setTimeout(()=>controller.abort(),10000);
 try{const response=await fetch(url,{method:'POST',headers:{'content-type':'application/json','x-repute-webhook-signature':webhookSignature(secret,body),'x-repute-webhook-event':String(payload.event||'EVENT')},body,signal:controller.signal});const text=await response.text().catch(()=> '');return {ok:response.ok,status:response.status,error:response.ok?null:(text||('HTTP '+response.status)).slice(0,500)}}catch(e){return {ok:false,status:null,error:String(e?.message||e).slice(0,500)}}finally{clearTimeout(timer)}
}
startAdminPushDeliveryWorker({ prisma });
startAdminWebhookWorker({ prisma, enqueuePush: queueAdminPushEventFromWorker });

function crc32(buf){
  let crc=0xffffffff;
  for(const byte of buf){
    crc^=byte;
    for(let i=0;i<8;i++)crc=(crc>>>1)^((crc&1)?0xedb88320:0);
  }
  return (crc^0xffffffff)>>>0;
}
function dosDateTime(d=new Date()){
  const year=Math.max(1980,d.getFullYear());
  return {time:(d.getHours()<<11)|(d.getMinutes()<<5)|Math.floor(d.getSeconds()/2),date:((year-1980)<<9)|((d.getMonth()+1)<<5)|d.getDate()};
}
function makeZip(files){
  const chunks=[],central=[];let offset=0;const now=dosDateTime();
  for(const file of files){
    const name=Buffer.from(file.name,'utf8');
    const raw=Buffer.from(file.content,'utf8');
    const deflated=deflateRawSync(raw);
    const useDeflated=deflated.length<raw.length;
    const data=useDeflated?deflated:raw,method=useDeflated?8:0,crc=crc32(raw);
    const local=Buffer.alloc(30+name.length);
    local.writeUInt32LE(0x04034b50,0);local.writeUInt16LE(20,4);local.writeUInt16LE(0,6);local.writeUInt16LE(method,8);
    local.writeUInt16LE(now.time,10);local.writeUInt16LE(now.date,12);local.writeUInt32LE(crc,14);local.writeUInt32LE(data.length,18);local.writeUInt32LE(raw.length,22);
    local.writeUInt16LE(name.length,26);local.writeUInt16LE(0,28);name.copy(local,30);chunks.push(local,data);
    const cen=Buffer.alloc(46+name.length);
    cen.writeUInt32LE(0x02014b50,0);cen.writeUInt16LE(20,4);cen.writeUInt16LE(20,6);cen.writeUInt16LE(0,8);cen.writeUInt16LE(method,10);
    cen.writeUInt16LE(now.time,12);cen.writeUInt16LE(now.date,14);cen.writeUInt32LE(crc,16);cen.writeUInt32LE(data.length,20);cen.writeUInt32LE(raw.length,24);
    cen.writeUInt16LE(name.length,28);cen.writeUInt16LE(0,30);cen.writeUInt16LE(0,32);cen.writeUInt16LE(0,34);cen.writeUInt16LE(0,36);cen.writeUInt32LE(0,38);cen.writeUInt32LE(offset,42);name.copy(cen,46);
    central.push(cen);offset+=local.length+data.length;
  }
  const centralData=Buffer.concat(central);const end=Buffer.alloc(22);end.writeUInt32LE(0x06054b50,0);end.writeUInt16LE(0,4);end.writeUInt16LE(0,6);end.writeUInt16LE(files.length,8);end.writeUInt16LE(files.length,10);end.writeUInt32LE(centralData.length,12);end.writeUInt32LE(offset,16);end.writeUInt16LE(0,20);
  return Buffer.concat([...chunks,centralData,end]);
}
function exportJson(value){return JSON.stringify(value,(_,v)=>typeof v==='bigint'?String(v):v,null,2);}
function xmlEsc(v){return String(v??'').replace(/&/g,'&amp;').replace(/</g,'&lt;').replace(/>/g,'&gt;').replace(/"/g,'&quot;').replace(/'/g,'&apos;')}
function xlsxCell(v){
  if(v===null||v===undefined)return '<c t="inlineStr"><is><t></t></is></c>';
  if(typeof v==='number'&&Number.isFinite(v))return '<c><v>'+v+'</v></c>';
  if(typeof v==='boolean')return '<c t="b"><v>'+(v?1:0)+'</v></c>';
  return '<c t="inlineStr"><is><t xml:space="preserve">'+xmlEsc(String(v))+'</t></is></c>';
}
function xlsxColumn(n){
  let s='';
  while(n>=0){s=String.fromCharCode(65+(n%26))+s;n=Math.floor(n/26)-1}
  return s;
}
function xlsxSheet(rows){
  const safe=rows.length?rows:[['No data']];
  const body=safe.map((row,r)=>{
    const cells=row.map((v,i)=>'<c r="'+xlsxColumn(i)+(r+1)+'"'+xlsxCell(v).slice(2));
    return '<row r="'+(r+1)+'">'+cells.join('')+'</row>';
  }).join('');
  return '<?xml version="1.0" encoding="UTF-8" standalone="yes"?><worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheetData>'+body+'</sheetData></worksheet>';
}
function makeXlsx(sheets){
  const files=[];
  const sheetEntries=sheets.map((s,i)=>({name:s.name,rows:s.rows,index:i+1}));
  const workbook='<?xml version="1.0" encoding="UTF-8" standalone="yes"?><workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><sheets>'+sheetEntries.map(s=>'<sheet name="'+xmlEsc(s.name.slice(0,31))+'" sheetId="'+s.index+'" r:id="rId'+s.index+'"/>').join('')+'</sheets></workbook>';
  const rels='<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">'+sheetEntries.map(s=>'<Relationship Id="rId'+s.index+'" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet'+s.index+'.xml"/>').join('')+'</Relationships>';
  const types='<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/>'+sheetEntries.map(s=>'<Override PartName="/xl/worksheets/sheet'+s.index+'.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/>').join('')+'</Types>';
  files.push({name:'[Content_Types].xml',content:types},{name:'_rels/.rels',content:'<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="xl/workbook.xml"/></Relationships>'},{name:'xl/workbook.xml',content:workbook},{name:'xl/_rels/workbook.xml.rels',content:rels});
  for(const s of sheetEntries)files.push({name:'xl/worksheets/sheet'+s.index+'.xml',content:xlsxSheet(s.rows)});
  return makeZip(files);
}
function tableRows(headers,items,fields){return [headers,...items.map(item=>fields.map(field=>{const v=typeof field==='function'?field(item):item?.[field];if(v instanceof Date)return v.toISOString();return v}))]}


async function readAdminJsonBody(req){
  if(req.body && typeof req.body==='object')return req.body;
  return await new Promise(resolve=>{
    let raw='';
    req.on('data',chunk=>{raw+=chunk});
    req.on('end',()=>{try{resolve(raw?JSON.parse(raw):{})}catch{resolve({})}});
    req.on('error',()=>resolve({}));
  });
}
async function sessionUser(req){
  const token=getCookie(req,'rp_admin_session');
  if(!token)return null;
  const s=await prisma.session.findUnique({where:{tokenHash:tokenHash(token)},include:{user:true}});
  if(!s||s.expiresAt<new Date())return null;
  return s.user;
}
async function requireAdmin(req,res){
  const user=await sessionUser(req);
  if(!user){res.status(401).json({error:'Admin sign-in required'});return null;}
  const accessStatus=await getAdminAccessStatusForUser(prisma,user.id);
  if(accessStatus&&!accessStatus.isActive){res.status(403).json({error:'Admin access has been deactivated.'});return null;}
  const adminAccess=await getAdminAccessForUser(prisma,user.id);
  if(!adminAccess){res.status(403).json({error:'An active Admin access grant is required.'});return null;}
  if(adminAccess.role==='SUPER_ADMIN')return user;
  if(req.path==='/admin-panel'||req.path==='/api/admin/permissions/me')return user;
  const required=getAdminRoutePermission(req.path,req.method);
  if(!required){res.status(403).json({error:'This Admin endpoint has no delegated permission mapping and is restricted to Super Admin.'});return null;}
  const requiredAny=Array.isArray(required)?required:[required];
  if(!requiredAny.some(permission=>hasAdminPermission(adminAccess,permission))){res.status(403).json({error:'You do not have permission to access this Admin area. Required: '+requiredAny.join(' or ')});return null;}
  return user;
}
async function isSuperAdmin(user){const access=await getAdminAccessForUser(prisma,user.id);return access?.role==='SUPER_ADMIN';}
async function requireAdminPermission(req,res,permission){
  const user=await sessionUser(req);
  if(!user){res.status(401).json({error:'Admin sign-in required'});return null;}
  const accessStatus=await getAdminAccessStatusForUser(prisma,user.id);
  if(accessStatus&&!accessStatus.isActive){res.status(403).json({error:'Admin access has been deactivated.'});return null;}
  const adminAccess=await getAdminAccessForUser(prisma,user.id);
  if(!adminAccess){res.status(403).json({error:'An active Admin access grant is required.'});return null;}
  if(!hasAdminPermission(adminAccess,permission)){res.status(403).json({error:'This action requires the '+permission+' permission.'});return null;}
  return user;
}
async function requireAdminPermissions(req,res,permissions){
  for(const permission of permissions){const user=await requireAdminPermission(req,res,permission);if(!user)return null;}
  return await sessionUser(req);
}
function adminPage(){
 return `<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>reputetechs.in · SaaS Owner Console</title>
 <link rel="preconnect" href="https://fonts.googleapis.com"><link href="https://fonts.googleapis.com/css2?family=Inter:wght@400;500;600;700;800&display=swap" rel="stylesheet">
 <style>
 :root{--nav:#0b1220;--nav2:#111b2e;--primary:#4f46e5;--primary2:#7c3aed;--bg:#f4f7fb;--card:#fff;--line:#e4e9f2;--muted:#6b778c;--ink:#172033;--good:#08a57a;--warn:#e6a11a;--bad:#e0525b;--cyan:#16a6c9;--btn-ink:#172033;--btn-soft:#f8fafc;--btn-border:#dfe5ee}
 *{box-sizing:border-box}body{margin:0;background:var(--bg);color:var(--ink);font:13px Inter,system-ui,sans-serif}.app{min-height:100vh}.side{position:fixed;left:0;top:0;bottom:0;width:224px;background:var(--nav);color:#aeb9ca;padding:12px 10px 78px;overflow:auto;z-index:20}.side #adminLogoutWrap{position:fixed;left:0;bottom:0;width:224px;padding:10px;background:var(--nav);border-top:1px solid #263247;z-index:30}.side #adminLogout{color:#ff858c;background:rgba(224,82,91,.10);border:1px solid rgba(224,82,91,.28)}.side #adminLogout:hover{color:#fff;background:rgba(224,82,91,.22);border-color:rgba(224,82,91,.55)}.brand{font-weight:800;color:#fff;font-size:17px;padding:10px 10px 5px}.brand span{color:#7c83ff}.role{font-size:9px;color:#a7b2ff;letter-spacing:.13em;margin:2px 10px 15px}.group{font-size:9px;text-transform:uppercase;color:#6f7d93;letter-spacing:.1em;padding:10px 9px 5px;font-weight:800}.nav{display:flex;align-items:center;gap:9px;width:100%;border:0;background:transparent;color:#b9c3d4;text-align:left;padding:8px 9px;border-radius:7px;cursor:pointer;font:600 11px Inter}.nav:hover{background:#17233a;color:#fff}.nav.active{background:#5146e5;color:#fff;box-shadow:0 5px 18px #5146e540}.nav .ico{width:16px;text-align:center;opacity:.95}.nav .badge{margin-left:auto;font-size:8px;padding:3px 5px;border-radius:5px;background:#1b2a43;color:#aab8cc}.main{margin-left:224px;min-height:100vh}.top{height:62px;background:#fff;border-bottom:1px solid var(--line);display:flex;align-items:center;justify-content:space-between;padding:0 22px;position:sticky;top:0;z-index:10}.crumb{font-size:11px;color:var(--muted)}.top-actions{display:flex;align-items:center;gap:8px}.new-business-indicator{display:none;align-items:center;gap:7px;background:#f3efff;border-color:#c9b9ff;color:#5635b7}.new-business-indicator:not([hidden]){display:inline-flex}.new-business-indicator b{display:inline-flex;align-items:center;justify-content:center;min-width:19px;height:19px;padding:0 5px;border-radius:999px;background:#7653e8;color:#fff;font-size:10px}.search{width:260px;padding:9px 12px;border:1px solid var(--line);border-radius:8px;background:#f8fafc;font:12px Inter}.topbtn{height:38px;padding:0 14px;border:1px solid var(--btn-border);background:linear-gradient(180deg,#fff 0%,#f8fafc 100%);color:var(--btn-ink);border-radius:10px;font:700 11px Inter,system-ui,sans-serif;letter-spacing:.01em;cursor:pointer;box-shadow:0 1px 2px #0f172a0a,0 3px 10px #0f172a08;transition:transform .16s ease,box-shadow .16s ease,border-color .16s ease,background .16s ease}.topbtn:hover{transform:translateY(-1px);border-color:#cbd5e1;background:#fff;box-shadow:0 4px 14px #0f172a12}.topbtn:active{transform:translateY(0);box-shadow:0 1px 4px #0f172a10}.topbtn:focus-visible,.smallbtn:focus-visible,.admin-approve:focus-visible,.admin-reject:focus-visible,.admin-feature-toggle:focus-visible,.nav:focus-visible{outline:3px solid #4f46e533;outline-offset:2px}.primary{background:linear-gradient(135deg,var(--primary),var(--primary2));color:#fff;border-color:transparent;box-shadow:0 5px 16px #4f46e52e}.primary:hover{background:linear-gradient(135deg,#4338ca,#6d28d9);border-color:transparent;box-shadow:0 7px 20px #4f46e53d}.content{padding:18px 22px 34px;max-width:1500px}.admin-view-loading{display:flex;align-items:center;gap:11px;margin:0 0 14px;padding:13px 15px;border:1px solid #d9defa;border-radius:10px;background:linear-gradient(110deg,#fff,#f7f7ff);color:#475569;font-size:12px;font-weight:650}.admin-view-loading-spinner{width:17px;height:17px;flex:0 0 17px;border:2px solid #d9defa;border-top-color:#5146e5;border-radius:50%;animation:admin-view-spin .8s linear infinite}@keyframes admin-view-spin{to{transform:rotate(360deg)}}.page-head{display:flex;justify-content:space-between;gap:14px;align-items:flex-start;margin-bottom:16px}.page-head h1{font-size:23px;margin:0 0 4px}.page-head p{margin:0;color:var(--muted);font-size:12px}.live{display:inline-flex;align-items:center;gap:6px;padding:5px 9px;border-radius:999px;background:#eafaf5;color:#078663;font-size:10px;font-weight:800}.dot{width:6px;height:6px;border-radius:50%;background:var(--good)}.grid4{display:grid;grid-template-columns:repeat(4,1fr);gap:12px}.grid2{display:grid;grid-template-columns:repeat(2,1fr);gap:12px}.card{background:var(--card);border:1px solid var(--line);border-radius:10px;padding:14px;box-shadow:0 1px 2px #0f172a08}.metric-card{min-height:92px;position:relative;border-color:rgba(129,115,232,.72);box-shadow:0 0 0 1px rgba(129,115,232,.10),0 2px 7px rgba(75,60,170,.06);transition:border-color .16s ease,box-shadow .16s ease,background .16s ease}.metric-card.clickable{cursor:pointer;transition:transform .16s ease,box-shadow .16s ease,border-color .16s ease}.metric-card.clickable:hover{transform:translateY(-1px);border-color:rgba(129,115,232,.62);box-shadow:0 5px 14px #0f172a12}.metric-card.is-metric-selected{border-color:#6957df!important;box-shadow:0 0 0 3px rgba(129,115,232,.24),0 7px 18px rgba(75,60,170,.18);background:linear-gradient(145deg,rgba(129,115,232,.10),rgba(129,115,232,.025))}.metric-card.clickable:focus-visible,.metric-card[role=button]:focus-visible{outline:2px solid #8173e8;outline-offset:2px}.cpr-filter-card{transition:transform .16s ease,box-shadow .16s ease,border-color .16s ease}.cpr-filter-card.cpr-filter-active{border-color:#4f46e5;box-shadow:0 0 0 2px #4f46e51a,0 5px 14px #0f172a12}.cpr-filter-card:focus-visible{outline:3px solid #4f46e533;outline-offset:2px}.label{font-size:9px;text-transform:uppercase;letter-spacing:.07em;color:#7b879a;font-weight:800}.metric{font-size:24px;font-weight:800;margin-top:7px;letter-spacing:-.03em}.sub{font-size:10px;color:var(--muted);margin-top:5px}.accent{position:absolute;right:12px;top:12px;font-size:18px}.section{margin-top:14px}.section-title{display:flex;align-items:center;justify-content:space-between;margin:0 0 9px}.section-title h2{font-size:15px;margin:0}.section-title span{font-size:10px;color:var(--muted)}.toolbar{display:flex;gap:8px;flex-wrap:wrap;margin-bottom:10px}.input,.select{padding:9px 10px;border:1px solid var(--line);border-radius:7px;background:#fff;font:11px Inter}.input{flex:1;min-width:200px}.table{overflow:auto}.row{display:grid;grid-template-columns:1.8fr 1fr 1fr 1fr 82px;gap:10px;align-items:center;padding:11px 12px;border-bottom:1px solid var(--line);min-width:700px}.row.head{background:#f8fafc;color:#7a8698;font-size:9px;text-transform:uppercase;font-weight:800}.name{font-weight:800;font-size:11px}.pill{display:inline-block;padding:4px 7px;border-radius:999px;font-size:9px;font-weight:800;background:#eef2ff;color:#4c46b7}.pill.good{background:#eafaf5;color:#087e61}.pill.warn{background:#fff7df;color:#a66b00}.pill.bad{background:#fff0f1;color:#b53b46}.smallbtn{height:32px;padding:0 11px;border:1px solid var(--btn-border);background:var(--btn-soft);color:#344054;border-radius:9px;font:700 10px Inter,system-ui,sans-serif;letter-spacing:.01em;cursor:pointer;transition:transform .16s ease,box-shadow .16s ease,border-color .16s ease,background .16s ease}.smallbtn:hover{transform:translateY(-1px);border-color:#cbd5e1;background:#fff;box-shadow:0 4px 12px #0f172a12}.smallbtn:active{transform:translateY(0);box-shadow:none}.smallbtn:disabled{opacity:.55;cursor:wait;transform:none;box-shadow:none}.admin-feature-toggle{position:relative;min-width:88px;height:34px;padding:0 12px;border:1px solid transparent;border-radius:999px;font:800 10px Inter,system-ui,sans-serif;letter-spacing:.06em;text-transform:uppercase;text-align:center;cursor:pointer;transition:transform .18s ease,box-shadow .18s ease,background .18s ease,border-color .18s ease}.admin-feature-toggle:before{content:'';position:absolute;left:6px;top:6px;width:20px;height:20px;border-radius:50%;background:#fff;box-shadow:0 2px 5px #0f172a30;transition:transform .18s ease}.admin-feature-toggle.on{background:#0f9f78;border-color:#0f9f78;color:#fff;box-shadow:0 4px 12px #0f9f7826}.admin-feature-toggle.on:before{transform:translateX(56px)}.admin-feature-toggle.off{background:#dc2626;border-color:#dc2626;color:#fff;box-shadow:0 4px 12px #dc262626}.admin-feature-toggle.off:before{transform:translateX(0)}.admin-feature-toggle:hover{transform:translateY(-1px);box-shadow:0 5px 13px #0f172a18}.admin-feature-toggle:active{transform:translateY(0)}.admin-feature-toggle:disabled{transform:none;opacity:.65}.admin-feature-toggle.ff-switch{width:42px;min-width:42px;height:24px;padding:0;border:0;border-radius:999px;box-shadow:none;letter-spacing:0;background:#cbd5e1;vertical-align:middle}.admin-feature-toggle.ff-switch:before{left:3px;top:3px;width:18px;height:18px;box-shadow:0 1px 3px #0f172a35;transform:translateX(0)}.admin-feature-toggle.ff-switch.on{background:#4f46e5;border-color:#4f46e5;box-shadow:none}.admin-feature-toggle.ff-switch.on:before{transform:translateX(18px)}.admin-feature-toggle.ff-switch.off{background:#cbd5e1;border-color:#cbd5e1;box-shadow:none}.admin-feature-toggle.ff-switch.off:before{transform:translateX(0)}.admin-feature-toggle.ff-switch .ff-switch-state{position:absolute;inset:0;display:flex;align-items:center;justify-content:center;font-size:0}.admin-feature-toggle.ff-switch:hover{transform:none;box-shadow:0 0 0 3px #4f46e51a}.admin-feature-toggle.ff-switch:disabled{opacity:.6}.admin-feature-toggle.ff-switch.inherit{background:#e2e8f0;border:1px dashed #64748b;box-shadow:none}.admin-feature-toggle.ff-switch.inherit:before{transform:translateX(9px)}.admin-feature-toggle.inherit:not(.ff-switch){background:#e2e8f0;border:1px dashed #64748b;color:#334155;box-shadow:none}.admin-feature-toggle.inherit:not(.ff-switch):before{transform:translateX(0)}.admin-download-data,.admin-close-business{height:42px;padding:0 15px;border-radius:11px;font:800 11px Inter,system-ui,sans-serif;letter-spacing:.01em;cursor:pointer;display:inline-flex;align-items:center;justify-content:center;gap:9px;transition:transform .18s ease,box-shadow .18s ease,border-color .18s ease,background .18s ease;white-space:nowrap}.admin-download-data{border:1px solid #4f46e5!important;background:linear-gradient(135deg,#6366f1,#4f46e5)!important;color:#fff!important;opacity:1!important;filter:none!important;box-shadow:0 7px 18px rgba(79,70,229,.34)!important}.admin-download-data:hover{background:linear-gradient(135deg,#4338ca,#3730a3);border-color:#3730a3;transform:translateY(-1px);box-shadow:0 9px 21px rgba(79,70,229,.30)}.admin-download-data:active{transform:translateY(0);box-shadow:0 3px 8px rgba(79,70,229,.20)}.admin-download-data:disabled{opacity:1;cursor:wait;transform:none}.admin-close-business{border:1px solid #fecaca;background:#fff7f7;color:#b42318;box-shadow:0 4px 12px rgba(180,35,24,.08)}
.admin-close-business:hover{background:#feecec;border-color:#fca5a5;color:#991b1b;transform:translateY(-1px);box-shadow:0 8px 18px rgba(180,35,24,.13)}
.admin-close-business:active{transform:translateY(0);box-shadow:0 3px 8px rgba(180,35,24,.08)}
.btn-icon{width:18px;height:18px;border-radius:6px;display:inline-flex;align-items:center;justify-content:center;font-size:13px;line-height:1;font-weight:900}
.admin-download-data .btn-icon{background:rgba(255,255,255,.15)}
.admin-close-business .btn-icon{font-size:18px;background:#fee2e2;color:#b42318} .admin-paid{height:36px;padding:0 12px;border:1px solid #0f9f78;background:linear-gradient(135deg,#10b981,#059669);color:#fff;border-radius:9px;font:800 10px Inter,system-ui,sans-serif;letter-spacing:.02em;cursor:pointer;display:inline-flex;align-items:center;justify-content:center;gap:6px;box-shadow:0 4px 12px rgba(16,185,129,.22);transition:transform .16s ease,box-shadow .16s ease,background .16s ease,border-color .16s ease}.admin-paid:hover{background:linear-gradient(135deg,#059669,#047857);border-color:#047857;transform:translateY(-1px);box-shadow:0 7px 16px rgba(16,185,129,.28)}.admin-paid:active{transform:translateY(0);box-shadow:0 2px 7px rgba(16,185,129,.18)}.admin-paid:disabled{opacity:.65;cursor:wait;transform:none}.admin-paid .btn-icon{width:17px;height:17px;background:rgba(255,255,255,.16);border-radius:50%;font-size:10px}
.admin-delete-business{height:34px;padding:0 14px;border:1px solid #ef4444;background:linear-gradient(135deg,#dc2626,#b91c1c);color:#fff;border-radius:9px;font:800 10px Inter,system-ui,sans-serif;cursor:pointer;box-shadow:0 4px 12px #dc26262b}.admin-delete-business:hover{background:linear-gradient(135deg,#b91c1c,#991b1b);transform:translateY(-1px);box-shadow:0 7px 16px #dc26263d}.admin-delete-business:disabled{opacity:.6;cursor:wait}.admin-approve,.admin-reject{height:34px;border-radius:9px;padding:0 13px;font:800 10px Inter,system-ui,sans-serif;letter-spacing:.02em;cursor:pointer;transition:transform .16s ease,box-shadow .16s ease,background .16s ease,border-color .16s ease}.admin-approve{background:linear-gradient(135deg,#0f9f78,#0b8f6d);color:#fff;border:1px solid #0f9f78;box-shadow:0 4px 12px #0f9f7826}.admin-approve:hover{background:linear-gradient(135deg,#0b8f6d,#08775c);border-color:#08775c;transform:translateY(-1px);box-shadow:0 7px 16px #0f9f7833}.admin-reject{background:#fff7f7;color:#b42318;border:1px solid #f0b4b0;box-shadow:0 2px 7px #b423180d}.admin-reject:hover{background:#fff0ef;border-color:#e89b95;color:#9f1d14;transform:translateY(-1px);box-shadow:0 5px 13px #b4231814}.quick{display:grid;grid-template-columns:repeat(3,1fr);gap:10px}.quick .card{cursor:pointer}.quick strong{display:block;margin-bottom:5px}.notice{padding:10px 12px;border-radius:7px;background:#f7f9fc;color:var(--muted);font-size:10px}.empty{text-align:center;padding:20px;color:var(--muted)}.chart{height:245px;position:relative;overflow:hidden}.chart svg{width:100%;height:100%}.legend{display:flex;gap:14px;flex-wrap:wrap;font-size:9px;color:var(--muted);margin-top:4px}.legend i{display:inline-block;width:7px;height:7px;border-radius:50%;margin-right:4px}.fleet{margin-top:4px}.detail{display:grid;grid-template-columns:repeat(3,1fr);gap:9px}.kv{border:1px solid var(--line);border-radius:7px;padding:10px}.kv b{display:block;font-size:8px;text-transform:uppercase;color:#7b879a;margin-bottom:4px}.wide{grid-column:1/-1}.hidden{display:none!important}.mini-grid{display:grid;grid-template-columns:repeat(3,1fr);gap:10px}.bar{height:7px;border-radius:999px;background:#edf1f7;overflow:hidden;margin-top:8px}.bar span{display:block;height:100%;background:var(--primary);border-radius:999px}.risk{border-left:3px solid var(--warn)}.danger{border-left:3px solid var(--bad)}.ok{border-left:3px solid var(--good)} .clickable{cursor:pointer}.clickable:hover{border-color:#cfd5e5;box-shadow:0 4px 14px #0f172a10}.snapshot-grid{display:grid;grid-template-columns:repeat(4,1fr);gap:12px}.activity-bars{height:205px;display:flex;align-items:flex-end;gap:4px;padding:12px 8px 4px;border-top:1px solid var(--line);border-bottom:1px solid var(--line)}.activity-bar-wrap{flex:1;height:100%;display:flex;align-items:flex-end;justify-content:center;min-width:0}.activity-bar{width:100%;max-width:18px;border-radius:4px 4px 0 0;background:var(--primary);min-height:2px}.activity-label{font-size:8px;color:var(--muted);margin-top:5px;text-align:center}.mix-list{display:flex;flex-direction:column;gap:9px}.mix-row{display:grid;grid-template-columns:125px 1fr 28px;gap:8px;align-items:center;font-size:10px}.mix-bar{height:7px;border-radius:999px;background:#edf1f7;overflow:hidden}.mix-bar span{display:block;height:100%;background:var(--primary);border-radius:999px}.recent-list{display:flex;flex-direction:column;gap:8px;max-height:205px;overflow:auto}.recent-item{display:grid;grid-template-columns:74px 1fr;gap:8px;font-size:10px;padding-bottom:8px;border-bottom:1px solid var(--line)}.recent-item:last-child{border-bottom:0}.recent-time{color:var(--muted)}#audit .audit-summary{margin:0 0 12px}#audit .audit-summary .metric-card{min-height:88px}#audit .audit-detail{padding:13px 16px;background:#f8faff;border-bottom:1px solid var(--line);display:grid;grid-template-columns:repeat(3,minmax(0,1fr));gap:10px}#audit .audit-detail .audit-detail-item{min-width:0}#audit .audit-detail b{display:block;font-size:9px;text-transform:uppercase;letter-spacing:.05em;color:#7b879a;margin-bottom:4px}#audit .audit-detail pre{grid-column:1/-1;margin:0;padding:12px;border:1px solid var(--line);border-radius:8px;background:#fff;color:#344054;font:10px/1.5 ui-monospace,SFMono-Regular,monospace;white-space:pre-wrap;overflow-wrap:anywhere;max-height:260px;overflow:auto}#audit .audit-action{display:flex;align-items:center;gap:8px;flex-wrap:wrap}#audit .audit-category{font-size:9px;font-weight:800;letter-spacing:.04em}#audit .audit-detail-toggle{white-space:nowrap}@media(max-width:760px){#audit .audit-detail{grid-template-columns:1fr 1fr}}@media(max-width:480px){#audit .audit-detail{grid-template-columns:1fr}}@media(max-width:760px){.snapshot-grid{grid-template-columns:1fr 1fr}.mix-row{grid-template-columns:95px 1fr 24px}}@media(max-width:480px){.snapshot-grid{grid-template-columns:1fr}}
 @media(max-width:1050px){.side{width:190px}.side #adminLogoutWrap{width:190px}.main{margin-left:190px}.grid4{grid-template-columns:repeat(2,1fr)}.search{width:190px}.quick{grid-template-columns:1fr 1fr}}@media(max-width:760px){.side{width:64px;padding:10px 6px}.side #adminLogoutWrap{width:64px;padding:6px}.side #adminLogout{justify-content:center;padding:9px 5px}.side #adminLogout .txt{display:none}.brand{font-size:0;text-align:center}.brand:before{content:'R';font-size:18px}.brand span,.role,.group{display:none}.nav{justify-content:center;padding:9px 5px}.nav .txt,.nav .badge{display:none}.main{margin-left:64px}.top{padding:0 12px}.search{display:none}.content{padding:14px}.grid4,.grid2,.mini-grid{grid-template-columns:1fr 1fr}.detail{grid-template-columns:1fr}.page-head h1{font-size:19px}}@media(max-width:480px){.grid4,.grid2,.mini-grid,.quick{grid-template-columns:1fr}.top-actions .topbtn{display:none}.top-actions .new-business-indicator:not([hidden]){display:inline-flex!important}.page-head{flex-direction:column}.content{padding:12px 10px}}
 /* Feature Flags page-only visual refinement */
#featureflags>.grid4{gap:10px;margin-bottom:14px}
#featureflags>.grid4>.card{border-color:#e4e8f2;border-radius:12px;background:linear-gradient(180deg,#fff 0%,#fbfcff 100%);padding:13px 15px}
#featureflags>.grid4 .metric{font-size:25px;color:#182238}
#featureflags>.section.card{padding:16px;border-radius:13px;border-color:#e3e8f2;box-shadow:0 3px 12px #1e293b08}
#featureflags #ffPlanMatrix{gap:12px}
#featureflags #ffPlanMatrix>.card{padding:13px;border:1px solid #e4e8f2;border-radius:11px;box-shadow:0 2px 7px #1e293b06;transition:border-color .15s,box-shadow .15s}
#featureflags #ffPlanMatrix>.card:hover{border-color:#c7d2fe;box-shadow:0 5px 14px #4f46e50c}
#featureflags #ffPlanMatrix .section-title{padding-bottom:8px;border-bottom:1px solid #eef1f6;margin-bottom:8px}
#featureflags #ffPlanMatrix .section-title h3{color:#202b40}
#featureflags #ffPlanMatrix .sub{line-height:1.45;min-height:28px}
#featureflags #ffPlanMatrix .detail{gap:6px!important}
#featureflags #ffPlanMatrix .kv{padding:7px 8px!important;border-radius:8px;background:#fbfcff;border-color:#e9edf5;font-size:11px}
#featureflags #ffPlanMatrix .kv span{font-weight:600;color:#3b465b}
#featureflags #ffPlanMatrix .smallbtn{margin-top:11px!important;background:#f7f8ff;border-color:#dce2ff;color:#4338ca}
#featureflags #ffPlanMatrix .smallbtn:hover{background:#eef0ff;border-color:#c7d2fe}
#featureflags .notice{background:#f5f7fc;border:1px solid #e8edf5;line-height:1.5;margin:8px 0 12px}
#featureflags #ffRows{border:1px solid #e6eaf2;border-radius:10px;background:#fff}
#featureflags #ffRows .row{gap:8px;padding:10px 12px}
#featureflags #ffRows .row.head{background:#f6f8fc;border-bottom:1px solid #e4e8f0;letter-spacing:.035em}
#featureflags #ffRows .row:not(.head):hover{background:#fafbff}
#featureflags #ffRows [data-action="view-business"]{background:#f8f9ff;border-color:#e3e7fb;color:#303b55}
#featureflags .admin-feature-toggle.ff-switch{width:36px;min-width:36px;height:21px}
#featureflags .admin-feature-toggle.ff-switch:before{width:15px;height:15px;left:3px;top:3px}
#featureflags .admin-feature-toggle.ff-switch.on:before{transform:translateX(15px)}
#featureflags .toolbar .input,#featureflags .toolbar .select{border-color:#dfe5ef;background:#fff}
@media(max-width:760px){#featureflags #ffPlanMatrix{grid-template-columns:1fr!important}#featureflags>.grid4{gap:8px}#featureflags>.grid4>.card{padding:11px}#featureflags .section.card{padding:11px}#featureflags #ffRows{overflow:auto}#featureflags #ffRows .row{min-width:900px}#featureflags #ffPlanMatrix .sub{min-height:0}}
/* Payout ledger responsive cards and single Manage action */
#payouts .payout-table{overflow:visible}
#payouts .payout-head,#payouts .payout-row{display:grid;grid-template-columns:minmax(170px,1.35fr) minmax(110px,.9fr) minmax(105px,.8fr) minmax(120px,.9fr) 85px 95px 105px 100px;gap:10px;align-items:center;min-width:0;padding:11px 12px}
#payouts .payout-head{background:#f6f8fc;border-bottom:1px solid #e4e8f0}
#payouts .payout-row{border-bottom:1px solid #edf0f5}
#payouts .payout-row>div{min-width:0;overflow-wrap:anywhere}
#payouts .payout-manage-btn{min-width:84px;min-height:34px;font-weight:750}
#payouts .payout-modal-backdrop{position:fixed;inset:0;z-index:99999;background:rgba(12,18,32,.58);display:flex;align-items:center;justify-content:center;padding:16px}
#payouts .payout-modal{width:min(760px,100%);max-height:88vh;overflow:auto;background:#fff;border:1px solid #e4e7ef;border-radius:16px;padding:18px;box-shadow:0 20px 60px rgba(10,15,30,.28)}
#payouts .payout-modal-title{display:flex;justify-content:space-between;align-items:flex-start;gap:12px;margin-bottom:12px}
#payouts .payout-modal-title h3{margin:0;color:#202b40;font-size:17px}
#payouts .payout-modal-grid{display:grid;grid-template-columns:1fr 1fr;gap:9px}
#payouts .payout-modal-field{padding:10px;border:1px solid #e9edf4;border-radius:10px;background:#fafbfe;min-width:0}
#payouts .payout-modal-field small{display:block;color:#778197;font-size:10px;margin-bottom:4px}
#payouts .payout-modal-field strong{display:block;color:#263249;font-size:12px;overflow-wrap:anywhere}
#payouts .payout-refund-panel{margin-top:16px;padding:18px;border:1px solid #dfe4f2;border-radius:12px;background:#f8f9fd}
#payouts .payout-refund-panel[hidden]{display:none}
#payouts .payout-refund-heading{display:flex;justify-content:space-between;align-items:flex-start;gap:20px;margin-bottom:16px}
#payouts .payout-refund-heading h4{margin:0 0 4px;color:#202b40;font-size:15px}
#payouts .payout-refund-balance{padding:9px 12px;background:#fff;border:1px solid #e5e9f2;border-radius:8px;color:#59657a;white-space:nowrap}
#payouts .payout-refund-balance strong{color:#202b40;margin-left:5px}
#payouts .payout-refund-form{display:grid;grid-template-columns:1fr 1fr;gap:14px}
#payouts .payout-refund-form>label{display:flex;flex-direction:column;gap:7px;color:#354158;font-size:12px;font-weight:700}
#payouts .payout-refund-form input:not([type=checkbox]),#payouts .payout-refund-form select{width:100%;min-height:40px;padding:9px 11px;border:1px solid #d9dfeb;border-radius:8px;background:#fff;color:#253149;font:inherit;font-weight:500}
#payouts .payout-refund-form .payout-refund-reason,#payouts .payout-refund-form .payout-refund-confirm,#payouts .payout-refund-actions{grid-column:1/-1}
#payouts .payout-refund-form .payout-refund-confirm{display:flex;flex-direction:row;align-items:center;gap:9px;padding:11px 12px;border:1px solid #e3e7ef;border-radius:8px;background:#fff;font-weight:500}
#payouts .payout-refund-confirm input{width:16px;height:16px}
#payouts .payout-refund-actions{display:flex;justify-content:flex-end;gap:9px;padding-top:4px}
#payouts .payout-modal-actions{display:flex;gap:8px;flex-wrap:wrap;margin-top:15px;padding-top:13px;border-top:1px solid #edf0f5}
#payouts .payout-modal-actions .smallbtn{min-height:38px;padding:0 13px}
/* Subscription details action button appearance only */
#payouts .payout-modal-actions .payout-action-approve{
 background:linear-gradient(135deg,#6552e8 0%,#4934c9 100%)!important;
 color:#fff!important;border:1px solid #5140d2!important;border-radius:10px!important;
 font-weight:750!important;box-shadow:0 4px 11px rgba(83,65,207,.22)!important;
}
#payouts .payout-modal-actions .payout-action-reject{
 background:#fff5f5!important;color:#c13d4b!important;border:1px solid #f0c5ca!important;
 border-radius:10px!important;font-weight:700!important;box-shadow:none!important;
}
#payouts .payout-modal-actions .payout-action-business{
 background:#f3f6fb!important;color:#34445f!important;border:1px solid #d9e1ee!important;
 border-radius:10px!important;font-weight:700!important;box-shadow:none!important;
}
#payouts .payout-modal-actions .payout-action-approve:hover{filter:brightness(1.06)}
#payouts .payout-modal-actions .payout-action-reject:hover{background:#ffebed!important;border-color:#e7aab2!important}
#payouts .payout-modal-actions .payout-action-business:hover{background:#e9eef8!important;border-color:#c6d2e5!important}
@media(max-width:700px){
 #payouts .payout-head{display:none!important}
 #payouts .payout-row{display:grid!important;grid-template-columns:minmax(0,1fr) minmax(0,1fr)!important;gap:9px 12px;min-width:0!important;padding:13px!important;border:1px solid #e5e9f1;border-radius:12px;margin:9px 0;background:#fff;white-space:normal!important}
 #payouts .payout-row>div{min-width:0;white-space:normal!important;overflow-wrap:anywhere}
 #payouts .payout-business,#payouts .payout-manage{grid-column:1/-1}
 #payouts .payout-cell:before{content:attr(data-label);display:block;color:#8992a4;font-size:9px;font-weight:800;letter-spacing:.035em;text-transform:uppercase;margin-bottom:4px}
 #payouts .payout-business:before{display:none}
 #payouts .payout-manage:before{display:none}
 #payouts .payout-manage-btn{width:100%;min-height:40px}
 #payouts .payout-modal{padding:14px;border-radius:14px}
 #payouts .payout-modal-grid{grid-template-columns:1fr 1fr}
}
@media(max-width:700px){.health-table{overflow:visible!important}.health-table>.row.head{display:none!important}.health-table #healthRows>.row{display:grid!important;grid-template-columns:minmax(0,1fr) minmax(0,1fr)!important;min-width:0!important;gap:10px;padding:12px!important;white-space:normal!important}.health-table #healthRows>.row>div{min-width:0;overflow-wrap:anywhere;white-space:normal}.health-table #healthRows>.row>div:first-child,.health-table #healthRows>.row>div:nth-child(5),.health-table #healthRows>.row>div:last-child{grid-column:1/-1}.health-table #healthRows .pill{white-space:normal;overflow-wrap:anywhere}.health-table #healthRows .smallbtn{max-width:100%}} 
 

/* Device Push Notifications panel: visual refinement only */
#notifications #adminPushPanel{
 position:relative;isolation:isolate;overflow:hidden;
 padding:18px 20px 16px!important;
 border:1px solid #d9d2f4!important;border-radius:16px!important;
 background:linear-gradient(118deg,#fff 0%,#fbfaff 58%,#f4f0ff 100%);
 box-shadow:0 5px 20px rgba(47,35,91,.055);
}
#notifications #adminPushPanel:before{
 content:"";position:absolute;z-index:-1;right:-42px;top:-62px;
 width:170px;height:170px;border-radius:50%;
 background:radial-gradient(circle,rgba(118,83,232,.12),rgba(118,83,232,0) 70%);
 pointer-events:none;
}
#notifications #adminPushPanel .section-title{align-items:center;gap:12px;margin-bottom:9px}
#notifications #adminPushPanel .section-title>div{min-width:0}
#notifications #adminPushPanel .section-title h2{
 display:flex;align-items:center;gap:9px;margin:0 0 5px;
 color:#20243a;font-size:16px;font-weight:800;letter-spacing:-.02em
}
#notifications #adminPushPanel .section-title h2:before{
 content:"";display:inline-block;flex:0 0 32px;width:32px;height:32px;
 border-radius:10px;background:#eee9ff;
 background-image:url("data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 24 24' fill='none' stroke='%236b4bd5' stroke-width='1.8' stroke-linecap='round' stroke-linejoin='round'%3E%3Crect x='6' y='2' width='12' height='20' rx='2'/%3E%3Cpath d='M11 18h2'/%3E%3C/svg%3E");
 background-repeat:no-repeat;background-position:center;background-size:17px;
}
#notifications #adminPushPanel .section-title span:not(.pill){color:#69738a;font-size:11px;line-height:1.5}
#notifications #adminPushPanel #adminPushDeviceCount{
 padding:6px 10px;border:1px solid #e3def6;border-radius:999px;
 background:#f2efff;color:#5b43b2;font-size:10px;font-weight:800;
 white-space:nowrap
}
#notifications #adminPushPanel #adminPushMessage{
 display:flex;align-items:flex-start;gap:8px;margin:12px 0!important;
 padding:10px 12px;border:1px solid #e7e3f1;border-radius:11px;
 background:rgba(255,255,255,.82);color:#46516a;font-size:11px;line-height:1.5
}
#notifications #adminPushPanel #adminPushMessage:before{
 content:"";flex:0 0 7px;width:7px;height:7px;margin-top:4px;
 border-radius:50%;background:#8b79d8;box-shadow:0 0 0 3px #eeeaff
}
#notifications #adminPushPanel>div[style*="display:flex"]{gap:9px!important;align-items:center}
#notifications #adminPushPanel button{
 min-height:38px;padding:0 13px;border-radius:9px;font-size:11px;font-weight:750;
 transition:transform .15s ease,box-shadow .15s ease,background .15s ease
}
#notifications #adminPushPanel #adminPushEnable{
 border:1px solid #6246c8;background:linear-gradient(135deg,#684bd4,#795be0);
 color:#fff;box-shadow:0 4px 11px rgba(104,75,212,.19)
}
#notifications #adminPushPanel #adminPushTest{
 border:1px solid #d9d2f0;background:#fff;color:#5942a8
}
#notifications #adminPushPanel #adminPushDisable{
 border:1px solid #eadcdd;background:#fff;color:#a34b55
}
#notifications #adminPushPanel button:not(:disabled):active{transform:translateY(1px)}
#notifications #adminPushPanel button:disabled{opacity:.48;cursor:not-allowed;box-shadow:none}
#notifications #adminPushPanel>.sub:last-child{
 margin-top:12px!important;padding-top:10px;border-top:1px solid #e9e5f2;
 color:#778097;font-size:10px;line-height:1.55
}
@media(max-width:600px){
 #notifications #adminPushPanel{padding:14px!important;border-radius:14px!important}
 #notifications #adminPushPanel .section-title{align-items:flex-start}
 #notifications #adminPushPanel .section-title h2{font-size:14px}
 #notifications #adminPushPanel .section-title h2:before{flex-basis:30px;width:30px;height:30px}
 #notifications #adminPushPanel #adminPushDeviceCount{font-size:9px;padding:5px 8px}
 #notifications #adminPushPanel>div[style*="display:flex"]{display:grid!important;grid-template-columns:1fr 1fr;gap:8px!important}
 #notifications #adminPushPanel button{width:100%;min-height:42px;padding:0 8px;font-size:10px}
 #notifications #adminPushPanel #adminPushEnable{grid-column:1/-1}
 #notifications #adminPushPanel>.sub:last-child{font-size:10px}
}

/* Notifications & Alerts: responsive layout only */
#notifications{min-width:0}
#notifications>.grid4{grid-template-columns:repeat(4,minmax(0,1fr));gap:12px}
#notifications .section.card{min-width:0}
#notifications .section-title{gap:12px;align-items:center;flex-wrap:wrap}
#notifications .toolbar>*{min-width:0;max-width:100%;box-sizing:border-box}
#notifications #alertsRows article{min-width:0;overflow-wrap:anywhere}
#notifications #alertsRows article select,
#notifications #alertsRows article textarea{max-width:100%;box-sizing:border-box}
#notifications #adminPushPanel>div[style*="display:flex"]{align-items:center}
@media(max-width:900px){
 #notifications>.grid4{grid-template-columns:repeat(2,minmax(0,1fr))}
 #notifications .section.card{padding:14px}
 #notifications .toolbar{display:grid!important;grid-template-columns:repeat(2,minmax(0,1fr));gap:9px}
 #notifications .toolbar #alertsSearch{grid-column:1/-1}
 #notifications .toolbar .input{width:100%;min-width:0!important}
}
@media(max-width:600px){
 #notifications>.grid4{grid-template-columns:repeat(2,minmax(0,1fr));gap:8px}
 #notifications>.grid4>.card{padding:11px;min-width:0}
 #notifications>.grid4 .label{font-size:10px}
 #notifications>.grid4 .metric{font-size:21px}
 #notifications .section.card{padding:12px;margin-top:12px}
 #notifications .section-title{align-items:flex-start}
 #notifications .section-title>button{width:100%;min-height:42px}
 #notifications #adminPushPanel>div[style*="display:flex"]{display:grid!important;grid-template-columns:1fr;gap:8px}
 #notifications #adminPushPanel button{width:100%;min-height:42px}
 #notifications .toolbar{grid-template-columns:1fr}
 #notifications .toolbar #alertsSearch{grid-column:auto}
 #notifications #alertsRows article{padding:12px!important;border-radius:13px!important}
 #notifications #alertsRows article>div[style*="align-items:flex-end"]{display:grid!important;grid-template-columns:repeat(2,minmax(0,1fr));gap:9px!important}
 #notifications #alertsRows article>div[style*="align-items:flex-end"] label{min-width:0;width:100%;font-size:11px}
 #notifications #alertsRows article>div[style*="align-items:flex-end"] select{width:100%;min-width:0!important;min-height:40px}
 #notifications #alertsRows article>div[style*="align-items:flex-end"] button{width:100%;min-height:40px}
 #notifications #alertsRows article>div[style*="align-items:flex-end"] [data-alert-save],
 #notifications #alertsRows article>div[style*="align-items:flex-end"] [data-alert-view]{grid-column:1/-1}
 #notifications #alertsRows article p{font-size:13px;line-height:1.55}
 #notifications #alertsRows article details summary{padding:8px 0}
 #notifications #alertsRows article textarea{width:100%;min-height:76px}
 #notifications .alert-note{min-width:0;padding:11px!important}
}
@media(min-width:1200px){
 #notifications>.grid4{grid-template-columns:repeat(4,minmax(0,1fr))}
 #notifications .section.card{padding:20px}
 #notifications #alertsRows article{padding:18px!important}
}

/* Announcements dashboard: consistent desktop and mobile layout */
#announcements>.card{padding:20px;border:1px solid #e2e7f0;border-radius:14px;box-shadow:0 4px 18px rgba(22,34,55,.045)}
#announcements>.card>.section-title{align-items:center;gap:14px;flex-wrap:wrap;margin-bottom:10px}
#announcements>.card>.section-title h2{font-size:19px;font-weight:800;letter-spacing:-.025em;color:#182238}
#announcements>.card>.section-title>span{margin-left:auto;font-size:11px}
#announcements>.card>p.sub{font-size:12px;line-height:1.6;margin:0 0 18px}
#announcements>.card>.grid2{grid-template-columns:repeat(4,minmax(0,1fr));gap:12px;margin-bottom:16px}
#announcements>.card>.grid2>.card{padding:16px;border-radius:12px;border-color:#e6eaf2;background:linear-gradient(180deg,#fff,#fbfcff);min-width:0}
#announcements .label{font-size:10px;letter-spacing:.08em}
#announcements .metric{font-size:28px;margin-top:9px}
#announcements>.card>.card{padding:20px;border-radius:13px;border-color:#e2e7f0;box-shadow:0 2px 10px rgba(22,34,55,.035)}
#announcements>.card>.card .section-title{gap:12px;flex-wrap:wrap;margin-bottom:16px}
#announcements>.card>.card .section-title h2{font-size:16px;font-weight:750}
#announcements label{display:flex;flex-direction:column;gap:8px;min-width:0;color:#344054;font-size:12px;font-weight:650;line-height:1.4}
#announcements input:not([type=hidden]),#announcements select,#announcements textarea{display:block;width:100%;max-width:100%;min-width:0;min-height:42px;padding:10px 12px;border:1px solid #d8dfeb;border-radius:9px;background:#fff;color:#202b40;font:13px Inter,system-ui,sans-serif;box-shadow:0 1px 2px rgba(16,24,40,.035)}
#announcements textarea{min-height:116px;resize:vertical;line-height:1.55}
#announcements input:focus,#announcements select:focus,#announcements textarea:focus{outline:none;border-color:#8173e8;box-shadow:0 0 0 3px rgba(99,80,220,.12)}
#announcements #announcementBusinessWrap{padding:12px;border:1px solid #e5e8f0;border-radius:10px;background:#fafbff}
#announcements #announcementBusinessIds{min-height:125px}
#announcements #announcementSave,#announcements #announcementPublish{min-height:40px;padding:0 16px;border-radius:9px;font-size:12px}
#announcements #announcementMessage{font-size:12px;line-height:1.5}
#announcements #announcementRows{display:flex;flex-direction:column;gap:0}
#announcements #announcementRows>.row{grid-template-columns:minmax(180px,1.5fr) minmax(90px,.65fr) minmax(120px,.9fr) minmax(150px,1fr)!important;gap:14px;min-width:0;padding:15px 8px;align-items:start;white-space:normal}
#announcements #announcementRows>.row>div{min-width:0;overflow-wrap:anywhere;line-height:1.5}
#announcements #announcementRows .sub{font-size:11px;line-height:1.5}
#announcements #announcementRows>.empty{padding:28px 14px;text-align:center;border:1px dashed #d9dfeb;border-radius:10px;background:#fafbfe;color:#778197;font-size:12px}
@media(max-width:1000px){#announcements>.card>.grid2{grid-template-columns:repeat(2,minmax(0,1fr))}#announcements>.card{padding:16px}}
@media(max-width:650px){
#announcements>.card{padding:12px;border-radius:12px}
#announcements>.card>.section-title{align-items:flex-start}
#announcements>.card>.section-title>span{margin-left:0}
#announcements>.card>.grid2{grid-template-columns:repeat(2,minmax(0,1fr));gap:8px}
#announcements>.card>.grid2>.card{padding:12px}
#announcements>.card>.card{padding:14px}
#announcements>.card>.card .grid2{grid-template-columns:1fr}
#announcements #announcementRows>.row{grid-template-columns:1fr 1fr!important;gap:8px 12px;padding:13px 4px}
#announcements #announcementRows>.row>div:first-child,#announcements #announcementRows>.row>div:last-child{grid-column:1/-1}
}

/* Searchable multi-business picker for announcements */
#announcements .announcement-business-picker{border:1px solid #dfe4ee;border-radius:11px;background:#fff;overflow:hidden}
#announcements .announcement-business-toolbar{display:grid;grid-template-columns:minmax(0,1fr) auto auto;gap:9px;align-items:center;padding:10px;background:#f8f9fd;border-bottom:1px solid #e8ebf2}
#announcements .announcement-business-toolbar input{min-width:0}
#announcements .announcement-business-toolbar span{font-size:11px;font-weight:750;color:#5d52bd;white-space:nowrap}
#announcements .announcement-business-options{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:0;max-height:230px;overflow:auto;padding:5px}
#announcements .announcement-business-option{display:flex!important;flex-direction:row!important;align-items:center;gap:10px!important;padding:10px 11px;border-bottom:1px solid #f0f2f6;border-radius:7px;cursor:pointer;font-size:12px!important;font-weight:550!important}
#announcements .announcement-business-option:hover{background:#f7f6ff}
#announcements .announcement-business-option input{width:16px!important;height:16px!important;min-height:16px!important;flex:0 0 16px;accent-color:#6048d8}
#announcements .announcement-business-option span{overflow-wrap:anywhere}
#announcements .announcement-business-empty{padding:22px;text-align:center;color:#7b8495;font-size:12px}
@media(max-width:650px){#announcements .announcement-business-toolbar{grid-template-columns:minmax(0,1fr) auto}#announcements .announcement-business-toolbar span{grid-column:1/-1}#announcements .announcement-business-options{grid-template-columns:1fr;max-height:250px}}
#announcements .announcement-business-option span small{display:block;margin-top:3px;color:#7b8495;font-size:10px;font-weight:500}
#announcements #announcementAudience{min-height:42px}

 #metricModal.plan-modal-active{z-index:120;align-items:center;overflow-y:auto;background:rgba(8,13,27,.68);backdrop-filter:blur(5px)}
 #metricModal.plan-modal-active>.card{width:min(560px,96vw);max-height:min(88vh,820px);overflow-y:auto;border:1px solid #dedcfb;border-radius:18px;padding:22px;box-shadow:0 24px 70px #080d1b40}
 #metricModal.plan-modal-active #metricModalTitle{font-size:19px;letter-spacing:-.02em}
 #metricModal.plan-modal-active #metricModalBody{padding-top:12px}
 .plan-form-grid{display:grid;grid-template-columns:1fr 1fr;gap:14px}
 .plan-field{display:flex;flex-direction:column;gap:7px;min-width:0;color:#475467;font-size:11px;font-weight:750}
 .plan-field .input,.plan-field .select{width:100%;min-width:0;min-height:42px;font:12px Inter,system-ui,sans-serif;border-color:#d9dfeb;border-radius:9px}
 .plan-field textarea.input{resize:vertical;min-height:84px}
 .plan-field-wide{grid-column:1/-1}
 .plan-modal-hint{margin-top:14px;padding:10px 12px;border-radius:9px;background:#f5f4ff;color:#6256a5;line-height:1.5}
 .plan-modal-message{min-height:18px;margin-top:10px;color:#b42318;font-size:11px;line-height:1.5}
 .plan-modal-actions{display:flex;justify-content:flex-end;gap:9px;margin-top:12px;padding-top:14px;border-top:1px solid #edf0f5}
 .plan-delete-notice{padding:14px;border:1px solid #f3d4d4;border-radius:12px;background:#fff8f8;color:#7f1d1d;line-height:1.6}
 .plan-delete-notice strong{font-size:14px}.plan-delete-notice p{margin:7px 0 0;font-size:12px;color:#7f4141}
 @media(max-width:640px){#metricModal.plan-modal-active{padding:12px}#metricModal.plan-modal-active>.card{width:100%;max-height:90dvh;padding:16px;border-radius:15px}.plan-form-grid{grid-template-columns:1fr;gap:11px}.plan-field-wide{grid-column:auto}.plan-modal-actions{position:sticky;bottom:-16px;background:#fff;padding:12px 0 2px}.plan-modal-actions .smallbtn{min-height:40px}}

 #metricModal.business-action-modal-active{z-index:120;align-items:center;overflow-y:auto;background:rgba(8,13,27,.68);backdrop-filter:blur(5px)}
 #metricModal.business-action-modal-active>.card{width:min(540px,96vw);max-height:min(88vh,820px);overflow-y:auto;border:1px solid #dedcfb;border-radius:18px;padding:22px;box-shadow:0 24px 70px #080d1b40}
 @media(max-width:640px){#metricModal.business-action-modal-active{padding:12px}#metricModal.business-action-modal-active>.card{width:100%;max-height:90dvh;padding:16px;border-radius:15px}}
</style></head><body><div class="app">
 <aside class="side">
  <div class="brand">repute<span>techs.in</span></div><div class="role">SUPER ADMIN · PLATFORM OWNER</div>
  <div class="group">Platform Governance</div>
  <button class="nav active" data-view="overview"><span class="ico">◉</span><span class="txt">Master Overview</span></button>
  <button class="nav" data-view="tenants"><span class="ico">▦</span><span class="txt">Tenant Workspaces</span><span class="badge" id="tenantBadge">—</span></button>
  <button class="nav" data-view="users"><span class="ico">◉</span><span class="txt">Users & IAM</span><span class="badge" id="userBadge">—</span></button>
  <button class="nav" data-view="analytics"><span class="ico">⌁</span><span class="txt">Platform Analytics</span></button>
  <button class="nav" data-view="health"><span class="ico">!</span><span class="txt">Business Health</span><span class="badge" id="healthBadge">—</span></button>
  <button class="nav" data-view="subscriptions"><span class="ico">◈</span><span class="txt">Subscriptions & Plans</span></button>
  <button class="nav" data-view="revenue"><span class="ico">₹</span><span class="txt">Platform Revenue & Billing</span></button>
  <button class="nav" data-view="featureflags"><span class="ico">⚑</span><span class="txt">Feature Flags & Entitlements</span></button>
  <button class="nav" data-view="settings"><span class="ico">⚙</span><span class="txt">Platform Settings</span></button>
  <button class="nav" data-view="announcements"><span class="ico">◢</span><span class="txt">Announcements</span></button>
  <div class="group">Infrastructure & Gateways</div>
  <button class="nav" data-view="reviews"><span class="ico">✦</span><span class="txt">Reviews & AI Pipeline</span><span class="badge">94% AI</span></button>
  <button class="nav" data-view="ai"><span class="ico">AI</span><span class="txt">AI Usage & Tokens</span></button>
  <button class="nav" data-view="google"><span class="ico">G</span><span class="txt">Google Business API</span></button>
  <button class="nav" data-view="whatsapp"><span class="ico">▣</span><span class="txt">WhatsApp Cloud</span><span class="badge">SLA</span></button>
  <button class="nav" data-view="webhooks"><span class="ico">↯</span><span class="txt">Webhooks & Event Bus</span></button>
  <button class="nav" data-view="menuqr"><span class="ico">▦</span><span class="txt">Digital Menu & QR</span></button>
  <div class="group">Financials & Ledger</div>
  <button class="nav" data-view="orders"><span class="ico">▤</span><span class="txt">Platform Orders</span></button>
  <button class="nav" data-view="invoices"><span class="ico">▧</span><span class="txt">Invoices & GST Tax</span></button>
  <button class="nav" data-view="payouts"><span class="ico">⇄</span><span class="txt">Payouts & Gateways</span></button>
  <div class="group">Security & Config</div>
  <button class="nav" data-view="audit"><span class="ico">⌑</span><span class="txt">Audit Logs</span></button>
  
  <button class="nav" data-view="billing"><span class="ico">▣</span><span class="txt">Billing Tiers</span></button>
  <button class="nav" data-view="rbac"><span class="ico">♙</span><span class="txt">Admin Accounts & RBAC</span></button>
  <button class="nav" data-view="dangerous"><span class="ico">⚠</span><span class="txt">Dangerous Actions</span></button>
  <button class="nav" data-view="notifications"><span class="ico">♢</span><span class="txt">Notifications & Alerts</span></button>
  <button class="nav" data-view="kill"><span class="ico">!</span><span class="txt">Emergency Kill Switch</span></button>
  <div style="margin-top:12px"><button class="nav" onclick="location.href='/'"><span class="ico">↗</span><span class="txt">Business Dashboard</span></button></div><div id="adminLogoutWrap"><button class="nav" id="adminLogout" type="button"><span class="ico">↪</span><span class="txt">Logout</span></button></div>
 </aside>
 <main class="main">
  <header class="top"><div class="crumb">ROOT CLUSTER &nbsp; / &nbsp; <b>ap-south-1</b></div><div class="top-actions"><input class="search" id="globalSearch" placeholder="Quick search or command  ⌘K"><button class="topbtn new-business-indicator" id="newBusinessIndicator" type="button" hidden title="View businesses registered in the last 7 days">＋ New businesses <b id="newBusinessCount">0</b></button><button class="topbtn" id="maintenanceBtn" title="Platform maintenance control">Maint: OFF</button><button class="topbtn" id="exportBtn" title="Export tenant registry">⇩</button><button class="topbtn" id="refreshBtn" title="Refresh current admin view">◔</button><button class="topbtn primary" id="onboardBtn" onclick="show('tenants')" title="Open tenant workspace">▣ Onboard Business</button></div></header>
  <div class="content">
   <div class="page-head"><div><h1 id="title">Master Overview</h1><p id="desc">Platform-wide SaaS command center for reputetechs.in</p></div><span class="live"><span class="dot"></span> ap-south-1 · Direct Peering · IST Realtime</span></div>

   <section id="overview">
    <div class="grid4">
     <div class="card metric-card clickable" onclick="show('tenants')"><div class="label">Connected Businesses</div><div class="metric" id="ovBusinesses">—</div><div class="sub" id="ovBusinessSub">Live tenant registry · View all</div><div class="accent">▦</div></div>
     <div class="card metric-card clickable" onclick="openMetricPanel('active')"><div class="label">Active Subscriptions</div><div class="metric" id="ovActive">—</div><div class="sub">Currently active · View subscriptions</div><div class="accent">◈</div></div>
     <div class="card metric-card clickable" onclick="openMetricPanel('trials')"><div class="label">7-Day Trials</div><div class="metric" id="ovTrials">—</div><div class="sub">Trial businesses · View trial status</div><div class="accent">◷</div></div>
     <div class="card metric-card clickable" onclick="openMetricPanel('pending')"><div class="label">Pending Plan Requests</div><div class="metric" id="ovPending">—</div><div class="sub">Awaiting admin review · View requests</div><div class="accent">!</div></div>
    </div>
    <div class="section grid2">
     <div class="card"><div class="section-title"><h2>Platform Activity</h2><span>24H · verified audit events</span></div><div id="overviewActivity" class="activity-bars"><div class="empty">Loading verified activity…</div></div><div class="legend"><span><i style="background:#5146e5"></i>Administrative events recorded in the platform audit log</span></div></div>
     <div class="card"><div class="section-title"><h2>Gateway Health</h2><span>Current</span></div><div class="mini-grid"><div class="card ok"><div class="label">Google API</div><div class="metric" id="ovGoogle">—</div><div class="sub">Connections</div></div><div class="card ok"><div class="label">WhatsApp</div><div class="metric" id="ovWhatsApp">—</div><div class="sub">Connected</div></div><div class="card ok"><div class="label">Database</div><div class="metric" id="ovDb">—</div><div class="sub">Health</div></div></div><div class="notice" style="margin-top:10px">Existing Google publishing, WhatsApp connectivity and database services remain on their current production paths.</div></div>
    </div>
    <div class="section snapshot-grid">
     <div class="card metric-card"><div class="label">Platform Users</div><div class="metric" id="ovUsers">—</div><div class="sub">Registered users</div><div class="accent">◉</div></div>
     <div class="card metric-card clickable" onclick="show('orders')"><div class="label">Platform Orders</div><div class="metric" id="ovOrders">—</div><div class="sub">All recorded orders</div><div class="accent">▤</div></div>
     <div class="card metric-card clickable" onclick="show('reviews')"><div class="label">Reviews</div><div class="metric" id="ovReviews">—</div><div class="sub">All recorded reviews</div><div class="accent">✦</div></div>
     <div class="card metric-card"><div class="label">Plan Types</div><div class="metric" id="ovPlanTypes">—</div><div class="sub">Configured catalog plans</div><div class="accent">◈</div></div>
    </div>
    <div class="section grid2">
     <div class="card"><div class="section-title"><h2>Subscription Mix</h2><span>Current tenant subscriptions</span></div><div id="ovPlanMix" class="mix-list"><div class="empty">Loading plan mix…</div></div></div>
     <div class="card"><div class="section-title"><h2>Recent Platform Activity</h2><span>Latest audit events</span></div><div id="ovRecentActivity" class="recent-list"><div class="empty">Loading activity…</div></div></div>
    </div>
    <div class="section"><div class="section-title"><h2>Tenant Fleet Registry</h2><span>Live businesses</span></div><div class="card table"><div class="row head"><div>Tenant Business & Location</div><div>Owner</div><div>Subscription</div><div>Operating State</div><div></div></div><div id="overviewRows"></div></div></div>
   </section>

   <section id="users" class="hidden">
    <div class="toolbar">
     <input id="userSearch" class="input" placeholder="Search name, email or user ID">
     <select id="userRole" class="select"><option value="">All roles</option><option value="OWNER">Owner</option><option value="ADMIN">Admin</option><option value="SUPER_ADMIN">Super Admin</option></select>
     <select id="userBusiness" class="select"><option value="">All users</option><option value="business">Business users</option><option value="platform">Platform admins</option></select>
    </div>
    <div class="section grid4">
     <div class="card metric-card clickable" role="button" tabindex="0" data-admin-card="users-total"><div class="label">Total Users</div><div class="metric" id="userTotal">—</div><div class="sub">Registered platform accounts</div></div>
     <div class="card metric-card clickable" role="button" tabindex="0" data-admin-card="users-owners"><div class="label">Business Owners</div><div class="metric" id="userOwners">—</div><div class="sub">Owner accounts</div></div>
     <div class="card metric-card clickable" role="button" tabindex="0" data-admin-card="users-admins"><div class="label">Platform Admins</div><div class="metric" id="userAdmins">—</div><div class="sub">Admin and Super Admin</div></div>
     <div class="card metric-card clickable" role="button" tabindex="0" data-admin-card="users-memberships"><div class="label">Business Associations</div><div class="metric" id="userMemberships">—</div><div class="sub">Total business memberships</div></div>
    </div>
    <div class="section card table">
     <div class="row head" style="grid-template-columns:1.5fr 1.5fr 110px 130px 110px;min-width:760px"><div>User</div><div>Email</div><div>Role</div><div>Business Access</div><div>Created</div></div>
     <div id="userRows"></div>
    </div>
    <div id="userDetail" class="section hidden"></div>
   </section>
   <section id="tenants" class="hidden">
    <div class="toolbar"><input id="businessSearch" class="input" placeholder="Search business, owner, email, phone or type"><select id="businessStatus" class="select"><option value="">All subscription states</option><option>TRIAL</option><option>ACTIVE</option><option>INACTIVE</option></select><select id="businessOpenStatus" class="select"><option value="">All business states</option><option value="OPEN">Open businesses</option><option value="CLOSED">Closed businesses</option></select><select id="businessPlan" class="select"><option value="">All plans</option><option value="STARTER">Starter</option><option value="GROWTH_PRO">Growth Pro</option><option value="PRO_PLUS">Pro Plus</option></select><select id="businessSort" class="select"><option value="newest">Newest first</option><option value="oldest">Oldest first</option><option value="name_asc">Business name A–Z</option><option value="name_desc">Business name Z–A</option></select></div>
    <div id="businessList" class="card table"><div class="row head"><div>Tenant Business</div><div>Owner</div><div>Plan</div><div>Connection</div><div>Action</div></div><div id="allRows"></div></div>
    <div id="businessDetail" class="hidden"></div>
   </section>

   <section id="analytics" class="hidden">
    <div class="grid4">
     <div class="card metric-card clickable" onclick="show('tenants')" role="button" tabindex="0"><div class="label">Businesses</div><div class="metric" id="anBiz">—</div><div class="sub">Registered businesses · View all</div></div>
     <div class="card metric-card clickable" onclick="show('subscriptions')" role="button" tabindex="0"><div class="label">Active Subscriptions</div><div class="metric" id="anActive">—</div><div class="sub">Currently active · View subscriptions</div></div>
     <div class="card metric-card clickable" onclick="show('subscriptions')" role="button" tabindex="0"><div class="label">7-Day Trials</div><div class="metric" id="anTrials">—</div><div class="sub">Currently on trial · View subscriptions</div></div>
     <div class="card metric-card clickable" onclick="show('subscriptions')" role="button" tabindex="0"><div class="label">Pending Requests</div><div class="metric" id="anPending">—</div><div class="sub">Awaiting admin action · View requests</div></div>
    </div>
    <div class="section grid4">
     <div class="card metric-card clickable" onclick="show('revenue')"><div class="label">Paid Customer Order Revenue</div><div class="metric" id="anOrderRevenue">—</div><div class="sub">Paid customer orders · View billing</div></div>
     <div class="card metric-card clickable" onclick="show('revenue')"><div class="label">Paid Subscription Revenue</div><div class="metric" id="anSubscriptionRevenue">—</div><div class="sub">Paid subscriptions · View billing</div></div>
     <div class="card metric-card clickable" onclick="show('revenue')"><div class="label">This Month Revenue</div><div class="metric" id="anThisMonthRevenue">—</div><div class="sub">All paid software revenue this month</div></div>
     <div class="card metric-card clickable" onclick="show('revenue')"><div class="label">This Year Revenue</div><div class="metric" id="anThisYearRevenue">—</div><div class="sub">All paid software revenue this year</div></div>
    </div>
    <div class="section grid4">
     <div class="card metric-card clickable" onclick="show('revenue')"><div class="label">Overall Platform Revenue</div><div class="metric" id="anRevenue">—</div><div class="sub">All paid customer orders + subscriptions</div></div>
     <div class="card metric-card clickable" onclick="show('orders')"><div class="label">Paid Orders</div><div class="metric" id="anPaidOrders">—</div><div class="sub">Orders marked paid · View orders</div></div>
     <div class="card metric-card"><div class="label">Monthly Plan Revenue</div><div class="metric" id="anMonthlyRevenue">—</div><div class="sub">Paid monthly subscription plans</div></div>
     <div class="card metric-card"><div class="label">Yearly Plan Revenue</div><div class="metric" id="anYearlyRevenue">—</div><div class="sub">Paid yearly subscription plans</div></div>
    </div>
    <div class="section grid4">
     <div class="card metric-card"><div class="label">Overall Subscription Revenue</div><div class="metric" id="anSubscriptionOverallRevenue">—</div><div class="sub">All paid subscription plans only</div></div>
     <div class="card metric-card"><div class="label">This Week Subscription Revenue</div><div class="metric" id="anSubscriptionWeekRevenue">—</div><div class="sub">Paid subscription plans this week</div></div>
     <div class="card metric-card"><div class="label">This Month Subscription Revenue</div><div class="metric" id="anSubscriptionMonthRevenue">—</div><div class="sub">Paid subscription plans this month</div></div>
     <div class="card metric-card"><div class="label">This Year Subscription Revenue</div><div class="metric" id="anSubscriptionYearRevenue">—</div><div class="sub">Paid subscription plans this year</div></div>
    </div>
    <div class="section grid2">
     <div class="card"><div class="section-title"><h2>Revenue by Plan</h2><span>Paid subscription requests</span></div><div id="anPlanRevenue" class="mix-list"><div class="empty">Loading revenue data…</div></div></div>
     <div class="card"><div class="section-title"><h2>Operational Mix</h2><span>Current platform counts</span></div><div class="label">Active subscriptions</div><div class="bar"><span id="activeBar" style="width:0"></span></div><div class="label" style="margin-top:13px">Trial subscriptions</div><div class="bar"><span id="trialBar" style="width:0"></span></div><div class="label" style="margin-top:13px">Pending requests</div><div class="bar"><span id="pendingBar" style="width:0"></span></div></div>
    </div>
   </section>

<section id="subscriptions" class="hidden">   <div id="customPlanRequests" class="card" style="margin-bottom:14px"><div class="section-title"><div><h2>Custom Plan Requests & Enterprise Quotations</h2><span>Review custom and enterprise subscription requests</span></div><span class="pill warn">Super Admin Review</span></div><div class="grid4"><div class="card metric-card clickable cpr-filter-card" data-cpr-filter="ALL" tabindex="0" role="button"><div class="label">All Requests</div><div class="metric" id="cprAll">—</div><div class="sub">View all custom requests</div></div><div class="card metric-card clickable cpr-filter-card" data-cpr-filter="PENDING" tabindex="0" role="button"><div class="label">Pending Review</div><div class="metric" id="cprPending">—</div><div class="sub">View pending requests</div></div><div class="card metric-card clickable cpr-filter-card" data-cpr-filter="APPROVED" tabindex="0" role="button"><div class="label">Approved</div><div class="metric" id="cprApproved">—</div><div class="sub">View approved requests</div></div><div class="card metric-card clickable cpr-filter-card" data-cpr-filter="REJECTED" tabindex="0" role="button"><div class="label">Rejected</div><div class="metric" id="cprRejected">—</div><div class="sub">View rejected requests</div></div></div><div class="grid2" style="margin-top:12px"><div class="card table"><div class="section-title"><div><h2>Inbound Request Queue</h2><span>Custom plan requests</span></div><input id="cprSearch" class="input" placeholder="Search business / plan"></div><div class="row head"><div>Business</div><div>Plan</div><div>Billing</div><div>Amount</div><div>Status</div><div>Submitted</div></div><div id="cprRows"><div class="empty">Loading requests…</div></div></div><div class="card"><div class="section-title"><div><h2>Live Inspector</h2><span id="cprRef">Select a request</span></div></div><div id="cprInspector" class="empty">Select a request from the queue.</div></div></div></div><div class="grid4"><div class="card metric-card clickable" onclick="document.getElementById('planRows')?.scrollIntoView({behavior:'smooth',block:'start'})" role="button" tabindex="0"><div class="label">Catalog Plans</div><div class="metric" id="planCount">—</div><div class="sub">View all catalog plans</div></div><div class="card metric-card clickable" onclick="document.querySelectorAll('#planRows .row').forEach(r=>{r.style.display=(r.querySelector('.pill')?.textContent||'').trim().toUpperCase()==='ACTIVE'?'':'none'});document.getElementById('planRows')?.scrollIntoView({behavior:'smooth',block:'start'})" role="button" tabindex="0"><div class="label">Active Plans</div><div class="metric" id="planActive">—</div><div class="sub">View active plans</div></div><div class="card metric-card clickable" onclick="openMetricPanel('pending')" role="button" tabindex="0"><div class="label">Pending Requests</div><div class="metric" id="planPending">—</div><div class="sub">View pending subscription requests</div></div><div class="card metric-card clickable" onclick="openMetricPanel('trials')" role="button" tabindex="0"><div class="label">Trial Policy</div><div class="metric">7 days</div><div class="sub">View businesses on trial</div></div></div><div class="section card table"><div class="row head"><div>Plan</div><div>Price</div><div>Interval</div><div>State</div><div></div></div><div id="planRows"></div></div><div class="section card"><div class="section-title"><div><h2>Plan-Level Default Entitlements</h2><span>Applies to all businesses on each plan unless a business-specific override is set</span></div><span id="ffPlanConfiguredCount">0 / 6</span></div><div id="ffPlanMatrix" class="grid2"><div class="empty">Loading plan catalog…</div></div></div><div class="section card"><div class="section-title"><div><h2>All Unpaid Subscription Bills</h2><span>Payment status is not PAID · rejected requests are excluded</span></div><span id="unpaidBillSummary">Loading…</span></div><div class="card table"><div class="row head" style="grid-template-columns:1.4fr 1.1fr 1.1fr 90px 100px 100px 95px 110px;min-width:1050px"><div>Business</div><div>Owner</div><div>Plan</div><div>Amount</div><div>Payment</div><div>Request</div><div>Requested</div><div>Action</div></div><div id="unpaidBillRows"></div></div></div></section>
   <section id="revenue" class="hidden">
    <div class="grid4">
     <div class="card metric-card"><div class="label">Overall Platform Revenue</div><div class="metric" id="revValue">—</div><div class="sub">All paid customer orders + subscriptions</div></div>
     <div class="card metric-card"><div class="label">This Month Revenue</div><div class="metric" id="revMonth">—</div><div class="sub">All paid software revenue this month</div></div>
     <div class="card metric-card"><div class="label">This Year Revenue</div><div class="metric" id="revYear">—</div><div class="sub">All paid software revenue this year</div></div>
     <div class="card metric-card"><div class="label">Paid Orders</div><div class="metric" id="revPaid">—</div><div class="sub">Customer orders marked paid</div></div>
    </div>
    <div class="section grid4">
     <div class="card metric-card"><div class="label">Paid Customer Order Revenue</div><div class="metric" id="revOrderRevenue">—</div><div class="sub">Paid customer orders only</div></div>
     <div class="card metric-card"><div class="label">Paid Subscription Revenue</div><div class="metric" id="revSubscriptionRevenue">—</div><div class="sub">Paid subscriptions only</div></div>
     <div class="card metric-card"><div class="label">Pending Orders</div><div class="metric" id="revPending">—</div><div class="sub">Orders awaiting payment</div></div>
     <div class="card metric-card"><div class="label">Billing Model</div><div class="metric">SaaS</div><div class="sub">Subscription + platform orders</div></div>
    </div>
    <div class="section notice">Revenue figures are calculated from verified PAID customer orders and PAID subscription requests. Monthly and yearly totals use the India (Asia/Kolkata) calendar period.</div>
   </section>

   <section id="reviews" class="hidden"><div class="grid4"><div class="card metric-card clickable" role="button" tabindex="0" data-admin-card="reviews-total"><div class="label">Total Reviews</div><div class="metric" id="reviewCount">—</div></div><div class="card metric-card clickable" role="button" tabindex="0" data-admin-card="reviews-approved"><div class="label">Approved</div><div class="metric" id="reviewApproved">—</div></div><div class="card metric-card clickable" role="button" tabindex="0" data-admin-card="reviews-published"><div class="label">Published</div><div class="metric" id="reviewPublished">—</div></div><div class="card metric-card clickable" role="button" tabindex="0" data-admin-card="reviews-failed"><div class="label">Failed</div><div class="metric" id="reviewFailed">—</div></div></div><div class="section card"><div class="section-title"><h2>Reviews & AI Pipeline</h2><span>Existing production workflow</span></div><div class="mini-grid"><div class="card ok"><div class="label">AI pipeline</div><div class="metric">94%</div><div class="sub">UI reference indicator</div></div><div class="card"><div class="label">Google publish</div><div class="metric">LIVE</div><div class="sub">Existing business workflow</div></div><div class="card"><div class="label">Failures</div><div class="metric" id="reviewFailed2">—</div><div class="sub">Recorded failed replies</div></div></div></div></section>
   <section id="ai" class="hidden"><div class="grid4"><div class="card metric-card clickable" role="button" tabindex="0" data-admin-card="ai-generated" aria-pressed="false"><div class="label">AI Replies Generated</div><div class="metric" id="aiRepliesGenerated">—</div><div class="sub">Existing review AI workflow</div></div><div class="card metric-card clickable" role="button" tabindex="0" data-admin-card="ai-pending" aria-pressed="false"><div class="label">Pending Approval</div><div class="metric" id="aiPending">—</div><div class="sub">AI replies awaiting admin action</div></div><div class="card metric-card clickable" role="button" tabindex="0" data-admin-card="ai-published" aria-pressed="false"><div class="label">Published AI Replies</div><div class="metric" id="aiPublished">—</div><div class="sub">Replies published to Google</div></div><div class="card metric-card clickable" role="button" tabindex="0" data-admin-card="ai-provider" aria-pressed="false"><div class="label">Provider Mode</div><div class="metric" id="aiProviderMode">—</div><div class="sub">Current production configuration</div></div></div><div class="section"><div class="section-title"><h2>AI Usage by Business</h2><span id="aiBusinessSummary">—</span></div><div class="card table"><div class="row head" style="grid-template-columns:1.5fr 1fr 1fr 1fr 1fr;min-width:760px"><div>Business</div><div>Total Reviews</div><div>AI Replies</div><div>Pending</div><div>Published</div></div><div id="aiBusinessRows"><div class="empty">Loading…</div></div></div></div><div class="section"><div class="section-title"><h2>AI Telemetry</h2><span>Read-only</span></div><div class="card"><div class="detail"><div class="kv"><b>Token telemetry</b><span id="aiTokenStatus">Not available from the current AI provider response.</span></div><div class="kv"><b>Failed AI replies</b><span id="aiErrors">0 replies marked FAILED. Provider/API error details are not recorded here.</span></div><div class="kv"><b>Safety policy</b><span>Active in the existing AI provider prompt and reply workflow.</span></div></div></div></div></section>
   <section id="google" class="hidden"><div class="grid4"><div class="card metric-card clickable" role="button" tabindex="0" data-admin-card="google-connections" aria-pressed="false"><div class="label">Google Connections</div><div class="metric" id="googleCount">—</div><div class="sub">View connected business accounts</div></div><div class="card metric-card clickable" role="button" tabindex="0" data-admin-card="google-accounts" aria-pressed="false"><div class="label">Google Accounts</div><div class="metric" id="googleAccounts">—</div><div class="sub">View account records</div></div><div class="card metric-card clickable" role="button" tabindex="0" data-admin-card="google-syncs" aria-pressed="false"><div class="label">Syncs Recorded</div><div class="metric" id="googleSyncCount">—</div><div class="sub">Recent review sync history</div></div><div class="card metric-card clickable" role="button" tabindex="0" data-admin-card="google-failed" aria-pressed="false"><div class="label">Failed Syncs</div><div class="metric" id="googleFailedCount">—</div><div class="sub">Recorded failed sync attempts</div></div></div><div class="section notice" id="googleStatusNote">Loading recorded Google connection and review-sync information…</div><div class="section card"><div class="section-title"><h2>Google Business Connections</h2><span>Existing records · latest 100</span></div><div id="googleConnectionRows" class="table"><div class="empty">Loading…</div></div></div><div class="section card"><div class="section-title"><h2>Review Sync History</h2><span id="googleSyncFilterLabel">Latest recorded events</span></div><div id="googleSyncRows" class="table"><div class="empty">Loading…</div></div></div></section>
   <section id="whatsapp" class="hidden"><div class="grid4"><div class="card metric-card"><div class="label">WhatsApp Connections</div><div class="metric" id="waCount">—</div></div><div class="card metric-card"><div class="label">Connected & Active</div><div class="metric" id="waConnected">—</div></div><div class="card metric-card"><div class="label">SLA</div><div class="metric">99.2%</div><div class="sub">UI reference indicator</div></div><div class="card metric-card"><div class="label">Cloud API</div><div class="metric">ONLINE</div></div></div><div class="section grid2"><div class="card"><div class="section-title"><h2>WhatsApp Cloud Mesh</h2><span>Realtime shell</span></div><div class="chart"><svg viewBox="0 0 800 245" preserveAspectRatio="none"><path d="M0 190 C80 195 100 130 180 158 S300 115 370 135 S480 80 560 118 S670 70 800 92" fill="none" stroke="#16a6c9" stroke-width="3"/><path d="M0 214 C100 206 150 190 220 196 S330 168 410 178 S520 145 600 160 S710 130 800 140" fill="none" stroke="#5146e5" stroke-width="2" stroke-dasharray="6 5"/></svg></div></div><div class="card"><div class="section-title"><h2>Gateway State</h2><span>Current</span></div><div class="kv ok"><b>Connection layer</b><span class="pill good">CONNECTED DATA SOURCE</span></div><div class="kv" style="margin-top:8px"><b>Control actions</b>Not enabled in this phase</div></div></div></section>
   <section id="webhooks" class="hidden">
    <div class="grid4">
     <div class="card metric-card clickable" role="button" tabindex="0" data-admin-card="webhooks-events"><div class="label">Event Bus</div><div class="metric" id="webhookEventCount">—</div><div class="sub">Verified audit events · last 24 hours</div></div>
     <div class="card metric-card clickable" role="button" tabindex="0" data-admin-card="webhooks-endpoint"><div class="label">Webhooks</div><div class="metric" id="webhookEndpointStatus">—</div><div class="sub">Live delivery endpoint</div></div>
     <div class="card metric-card clickable" role="button" tabindex="0" data-admin-card="webhooks-retries"><div class="label">Retry Queue</div><div class="metric" id="webhookRetryQueue">—</div><div class="sub">Failed deliveries awaiting retry</div></div>
     <div class="card metric-card clickable" role="button" tabindex="0" data-admin-card="webhooks-gateway"><div class="label">Gateway</div><div class="metric" id="webhookGateway">—</div><div class="sub">Database / delivery health</div></div>
    </div>
    <div class="section"><div class="card">
      <div class="section-title"><h2>Webhook Configuration</h2><span>HMAC-SHA256 signed delivery</span></div>
      <div class="toolbar"><input class="input" id="webhookUrl" placeholder="https://your-domain.com/webhook" autocomplete="off"><input class="input" id="webhookSecret" placeholder="Secret (optional — auto-generated if blank)" autocomplete="off"><button class="smallbtn" id="webhookSave">Save & Enable</button><button class="smallbtn" id="webhookTest">Send Test Event</button><button class="smallbtn" id="webhookDisable" style="border-color:#efb4b4;color:#b42318">Disable Old Endpoint</button></div>
      <div class="sub" id="webhookConfigMessage">Configure a real HTTPS endpoint to receive Repute Tech events.</div>
    </div></div>
    <div class="section"><div class="section-title"><h2>Recent Webhook Deliveries</h2><button class="smallbtn" id="webhooksRefresh">Refresh</button></div><div id="webhookDeliveries" class="table-wrap"><div class="empty">Loading webhook deliveries…</div></div></div>
    <div class="section"><div class="section-title"><h2>Recent Event Activity</h2></div><div id="webhookEvents" class="table-wrap"><div class="empty">Loading event activity…</div></div></div>
   </section>

   <section id="orders" class="hidden"><div class="grid4"><div class="card metric-card clickable" role="button" tabindex="0" data-admin-card="orders-total"><div class="label">Total Orders</div><div class="metric" id="orderCount">—</div></div><div class="card metric-card clickable" role="button" tabindex="0" data-admin-card="orders-pending"><div class="label">Pending</div><div class="metric" id="orderPending">—</div></div><div class="card metric-card clickable" role="button" tabindex="0" data-admin-card="orders-paid"><div class="label">Paid</div><div class="metric" id="orderPaid">—</div></div><div class="card metric-card clickable" role="button" tabindex="0" data-admin-card="orders-value"><div class="label">Order Value</div><div class="metric" id="orderValue">—</div></div></div><div class="section notice">Platform order governance is read-only here. Business owners continue to manage individual orders from their existing dashboard.</div></section>
   <section id="invoices" class="hidden"><div class="grid4"><div class="card metric-card"><div class="label">Invoices</div><div class="metric">—</div><div class="sub">No invoice ledger endpoint</div></div><div class="card metric-card"><div class="label">GST</div><div class="metric">READY</div></div><div class="card metric-card"><div class="label">Tax Rules</div><div class="metric">—</div></div><div class="card metric-card"><div class="label">Exports</div><div class="metric">UI</div></div></div><div class="section notice">Invoice/GST calculations are not connected to the current admin API, so this page does not invent financial values.</div></section>
   <section id="payouts" class="hidden">
    <div class="grid4">
     <div class="card metric-card clickable" role="button" tabindex="0" data-payout-card="received" aria-label="Show all recorded subscription payments"><div class="label">Subscription Payments Received</div><div class="metric" id="payReceived">—</div><div class="sub">Verified PAID subscription requests · View records</div></div>
     <div class="card metric-card clickable" role="button" tabindex="0" data-payout-card="outstanding" aria-label="Show approved unpaid subscription bills"><div class="label">Outstanding Subscription Bills</div><div class="metric" id="payOutstanding">—</div><div class="sub">Approved requests not yet paid · View bills</div></div>
     <div class="card metric-card clickable" role="button" tabindex="0" data-payout-card="paid-month" aria-label="Show subscription payments received this month"><div class="label">Paid This Month</div><div class="metric" id="payMonth">—</div><div class="sub">Based on recorded payment dates · View records</div></div>
     <div class="card metric-card clickable" role="button" tabindex="0" data-payout-card="refunded" aria-label="Show all subscription refunds"><div class="label">Refunds Recorded</div><div class="metric" id="payRefunded">—</div><div class="sub">Manual subscription refunds · View history</div></div>
     <div class="card metric-card"><div class="label">Online Gateways</div><div class="metric" style="font-size:19px">Not connected</div><div class="sub">Manual payments only · no gateway integration</div></div>
     <div class="card metric-card clickable" role="button" tabindex="0" data-payout-card="refund-month" aria-label="Show subscription refunds recorded this month"><div class="label">Refunds This Month</div><div class="metric" id="payRefundedMonth">—</div><div class="sub">Current calendar month · View refunds</div></div>
    </div>
    <div class="section card">
     <div class="section-title"><div><h2>Manual Subscription Payment Management</h2><span>Record money received by Repute Tech from business owners</span></div><span class="pill">ADMIN CONTROL</span></div>
     <div class="notice">Only mark a bill paid after money has actually reached Repute Tech. This ledger is for software subscriptions only. Customer orders and business-owner POS payments are excluded.</div>
     <div class="toolbar" style="margin-top:12px"><input class="input" id="paySearch" placeholder="Search business, owner, plan or reference"><select class="select" id="payRequestFilter"><option value="ALL">All request statuses</option><option value="PENDING">Awaiting approval</option><option value="APPROVED">Approved</option><option value="REJECTED">Rejected</option></select><select class="select" id="payFilter"><option value="ALL">All payment statuses</option><option value="PENDING">Pending / unpaid</option><option value="PAID">Paid</option><option value="FAILED">Failed</option><option value="EXPIRED">Expired</option></select><button class="smallbtn" id="payRefresh">Refresh ledger</button><button class="smallbtn" id="payExport">Export CSV</button></div>
     <div class="table payout-table"><div class="row head payout-head"><div>Business / Owner</div><div>Plan / Billing</div><div>Request status</div><div>Payment date / Method</div><div>Amount</div><div>Payment</div><div>Reference</div><div>Manage</div></div><div id="payLedgerRows"><div class="empty">Loading subscription requests…</div></div></div>
    </div>
    <div class="section grid2">
     <div class="card"><div class="section-title"><h2>Payment audit trail</h2><span>Append-only admin records</span></div><div class="sub">Each payment confirmation stores the confirming admin, timestamp, amount received, method, transaction reference and notes in the platform audit log. Corrections do not erase previous audit entries.</div></div>
     <div class="card"><div class="section-title"><h2>Gateway & payout status</h2><span class="pill warn">DISABLED</span></div><div class="name">No online gateway or automated payout is connected.</div><div class="sub">Razorpay, Cashfree, Stripe, settlement tracking and money transfers remain disabled. No gateway or payout figures are fabricated.</div></div>
    </div>
    <div class="section card" id="payoutReconciliation">
     <div class="section-title"><div><h2>Payment reconciliation</h2><span>Checks subscription ledger entries against their recorded payment audit details</span></div><button class="smallbtn" id="payReconcileRefresh">Refresh checks</button></div>
     <div class="grid4" style="margin-top:10px">
      <div class="card"><div class="label">Overdue Bills (7+ days)</div><div class="metric" id="payOverdueCount">—</div><div class="sub" id="payOverdueAmount">Amount: —</div></div>
      <div class="card"><div class="label">Failed / Expired</div><div class="metric" id="payFailedExpired">—</div><div class="sub">Payments needing follow-up</div></div>
      <div class="card"><div class="label">Missing Payment Details</div><div class="metric" id="payMissingDetails">—</div><div class="sub">Includes older records without audit metadata</div></div>
      <div class="card"><div class="label">Amount Mismatches</div><div class="metric" id="payAmountMismatch">—</div><div class="sub">Recorded amount differs from plan price</div></div>
     </div>
     <div class="section-title" style="margin-top:14px"><h3>Items to review</h3><span class="sub">No automatic payment status changes are made</span></div>
     <div id="payReconciliationRows"><div class="empty">Loading reconciliation checks…</div></div>
    </div>
   </section>

   <section id="notifications" class="hidden">
    <div class="grid4">
     <button type="button" class="card metric-card clickable alert-metric" data-alert-metric="ALL" aria-label="Show all open alerts" style="border:1px solid #7653e8;text-align:left;color:inherit;width:100%"><div class="label">Open Alerts</div><div class="metric" id="alertTotal">—</div><div class="sub">Tap to view all alerts</div></button>
     <button type="button" class="card metric-card clickable alert-metric" data-alert-metric="HIGH" aria-label="Filter high priority alerts" style="border:1px solid #7653e8;text-align:left;color:inherit;width:100%"><div class="label">High Priority</div><div class="metric" id="alertHigh">—</div><div class="sub">Tap to review high priority</div></button>
     <button type="button" class="card metric-card clickable alert-metric" data-alert-metric="MEDIUM" aria-label="Filter medium priority alerts" style="border:1px solid #7653e8;text-align:left;color:inherit;width:100%"><div class="label">Medium Priority</div><div class="metric" id="alertMedium">—</div><div class="sub">Tap to review medium priority</div></button>
     <button type="button" class="card metric-card clickable alert-metric" data-alert-metric="SOURCES" aria-label="Show live alert source status" style="border:1px solid #7653e8;text-align:left;color:inherit;width:100%"><div class="label">Sources Checked</div><div class="metric" id="alertSources">—</div><div class="sub">Tap to inspect live sources</div></button>
    </div>
    <div class="section card" id="adminPushPanel" style="border:1px solid #7653e8">
     <div class="section-title"><div><h2>Device push notifications</h2><span>Receive important Repute Tech alerts on this device, even when the dashboard is closed</span></div><span class="pill" id="adminPushDeviceCount">Checking device…</span></div>
     <div class="sub" id="adminPushMessage" role="status" aria-live="polite" style="margin-bottom:10px">Checking push notification support…</div>
     <div style="display:flex;gap:8px;flex-wrap:wrap"><button type="button" class="smallbtn" id="adminPushEnable" disabled>Enable on this device</button><button type="button" class="smallbtn" id="adminPushTest" disabled>Send test notification</button><button type="button" class="smallbtn" id="adminPushDisable" disabled>Disable on this device</button></div>
     <div class="sub" style="margin-top:8px">Important business, order, subscription, review, webhook and integration events can be sent to registered admin devices. Your browser must allow notifications.</div>
    </div>
    <div class="section card" style="border:1px solid #7653e8">
     <div class="section-title"><div><h2>Alerts & Delivery Command Center</h2><span>One place to monitor platform events, prioritize risks and coordinate admin response</span></div><button class="smallbtn" id="alertsRefresh">Refresh alerts</button></div>
     <div class="toolbar" style="margin-bottom:12px;display:flex;gap:10px;flex-wrap:wrap">
      <input class="input" id="alertsSearch" placeholder="Search alerts or business" style="flex:1;min-width:180px">
      <select class="input" id="alertsSeverity" style="min-width:150px"><option value="">All priorities</option><option value="HIGH">High priority</option><option value="MEDIUM">Medium priority</option><option value="INFO">Information</option></select>
      <select class="input" id="alertsCategory" style="min-width:170px"><option value="">All categories</option><option value="BUSINESS">Business health</option><option value="NEW_BUSINESS">New business</option><option value="PAYMENT">Orders & payments</option><option value="WEBHOOK">Webhooks</option><option value="REVIEWS">Reviews pipeline</option><option value="INTEGRATION">Integrations</option></select>
      <select class="input" id="alertsStatus" style="min-width:150px"><option value="OPEN" selected>Open alerts</option><option value="ACKNOWLEDGED">Acknowledged</option><option value="RESOLVED">Resolved</option><option value="ALL">All statuses</option></select>
     </div>
     <div id="alertsSourceMessage" class="notice" style="margin-bottom:12px">Loading verified platform signals…</div>
     <div id="alertsRows"><div class="empty">Loading alerts…</div></div>
    </div>
    <div class="section card" style="border:1px solid #7653e8"><div class="section-title"><div><h2>Alert handling notes</h2><span>Choose a note to see its operational details and available actions</span></div></div><div class="detail" style="display:grid;grid-template-columns:repeat(auto-fit,minmax(190px,1fr));gap:10px">
     <button type="button" class="kv alert-note" data-alert-note="source" aria-expanded="false" style="text-align:left;cursor:pointer;color:inherit"><b>Data source　＋</b><span>Inspect the live endpoint checks behind the current alert list.</span><span class="alert-note-detail hidden" id="alertNoteSource">The dashboard checks Business Health, Platform Orders, Reviews, Webhooks & Event Bus, and Integrations. Select Sources Checked above to inspect each endpoint's response status. A failed source means the alert count may be incomplete.</span></button>
     <button type="button" class="kv alert-note" data-alert-note="ack" aria-expanded="false" style="text-align:left;cursor:pointer;color:inherit"><b>Read / dismiss　＋</b><span>Review how acknowledgement works safely.</span><span class="alert-note-detail hidden" id="alertNoteAck">Each alert has a saved handling status: Open, Acknowledged or Resolved. Choose a status and assignee, add an internal note, then select Save handling. These changes are stored per alert and remain available after refresh.</span></button>
     <button type="button" class="kv alert-note" data-alert-note="delivery" aria-expanded="false" style="text-align:left;cursor:pointer;color:inherit"><b>Delivery　＋</b><span>Understand what this dashboard does and does not send.</span><span class="alert-note-detail hidden" id="alertNoteDelivery">Important platform events can be sent as browser push notifications to admin devices that have enabled permission. The server records whether the push service accepted a message; this is not a read receipt and cannot prove that a person viewed it.</span></button>
    </div></div>   </section>

   <section id="health" class="hidden">
    <div class="grid4">
     <div class="card metric-card health-kpi" data-health-filter="ATTENTION" role="button" tabindex="0" title="Show businesses needing attention"><div class="label">Needs Attention</div><div class="metric" id="healthAttention">—</div><div class="sub">Businesses with one or more risk signals</div></div>
     <div class="card metric-card health-kpi" data-health-filter="PAYMENT" role="button" tabindex="0" title="Show businesses with payment issues"><div class="label">Payment Issues</div><div class="metric" id="healthPayments">—</div><div class="sub">Approved subscriptions not paid</div></div>
     <div class="card metric-card health-kpi" data-health-filter="TRIAL" role="button" tabindex="0" title="Show trials ending soon"><div class="label">Trials Ending Soon</div><div class="metric" id="healthTrials">—</div><div class="sub">7 days or less remaining</div></div>
     <div class="card metric-card health-kpi" data-health-filter="BLOCKED" role="button" tabindex="0" title="Show businesses with blocked features"><div class="label">Blocked Features</div><div class="metric" id="healthBlocked">—</div><div class="sub">Businesses with admin-disabled features</div></div>
    </div>
    <div class="section-title" style="margin-top:14px"><h2>Business Health & Risk Center</h2><span>Subscription, registration and latest recorded order/review signals</span></div>
    <div class="card">
      <div class="toolbar">
       <input id="healthSearch" class="input" placeholder="Search business, owner or risk">
       <select id="healthFilter" class="select"><option value="">All risk levels</option><option value="HIGH">High</option><option value="MEDIUM">Medium</option><option value="HEALTHY">Healthy</option></select>
       <button class="smallbtn" id="healthRefresh">↻ Refresh</button>
      </div>
    </div>
    <div class="card table section health-table">
      <div class="row head" style="grid-template-columns:1.3fr 1.05fr 1.1fr 105px 1.2fr 1.3fr 100px;min-width:1120px">
       <div>Business</div><div>Owner</div><div>Subscription & Payment</div><div>Registered</div><div>Order / Review Activity</div><div>Risk</div><div>Action</div>
      </div>
      <div id="healthRows"></div>
    </div>
   </section>
   <section id="audit" class="hidden"><div class="page-head"><div><h1>Audit Logs</h1><p>Read-only security and administration history · latest 100 recorded events</p></div><span class="pill">READ ONLY</span></div><div class="grid4 audit-summary"><div class="card metric-card clickable" role="button" tabindex="0" data-audit-card="ALL" aria-label="Show all loaded audit events"><div class="label">Loaded Events</div><div class="metric" id="auditTotal">—</div><div class="sub">Latest 100 records</div></div><div class="card metric-card clickable" role="button" tabindex="0" data-audit-card="TODAY" aria-label="Show audit events recorded today"><div class="label">Today</div><div class="metric" id="auditToday">—</div><div class="sub">Recorded since midnight</div></div><div class="card metric-card clickable" role="button" tabindex="0" data-audit-card="SUBSCRIPTION" aria-label="Filter subscription audit events"><div class="label">Subscription Events</div><div class="metric" id="auditSubscriptions">—</div><div class="sub">In the loaded records</div></div><div class="card metric-card clickable" role="button" tabindex="0" data-audit-card="FEATURE" aria-label="Filter feature change audit events"><div class="label">Feature Changes</div><div class="metric" id="auditFeatures">—</div><div class="sub">In the loaded records</div></div></div><div class="card section"><div class="toolbar"><input id="auditSearch" class="input" placeholder="Search action, actor, business, entity or details"><select id="auditCategory" class="select"><option value="">All categories</option><option value="FEATURE">Feature Control</option><option value="SUBSCRIPTION">Subscriptions & Payments</option><option value="BUSINESS">Business</option><option value="USER">Users & Access</option><option value="SECURITY">Security & Settings</option><option value="OTHER">Other</option></select><select id="auditPeriod" class="select"><option value="ALL">All loaded dates</option><option value="24H">Last 24 hours</option><option value="7D">Last 7 days</option><option value="30D">Last 30 days</option></select><button class="smallbtn" id="auditRefresh">↻ Refresh</button><button class="smallbtn" id="auditExport">⇩ Export CSV</button></div><div class="notice">Read-only history from existing audit records. Filters and export apply to the latest 100 records returned by the platform; no business data or operations are changed.</div><div class="sub" id="auditResultCount" style="margin-top:8px">Loading audit events…</div></div><div class="card table section"><div class="row head" style="grid-template-columns:1.3fr .85fr 1fr 1.3fr 130px 88px;min-width:1120px"><div>Action</div><div>Category</div><div>Actor</div><div>Business / Entity</div><div>Time</div><div>Details</div></div><div id="auditRows"></div></div></section>
   <section id="billing" class="hidden"><div class="grid4"><div class="card metric-card"><div class="label">Starter</div><div class="metric">₹499</div><div class="sub">Monthly</div></div><div class="card metric-card"><div class="label">Growth Pro</div><div class="metric">₹999</div><div class="sub">Monthly</div></div><div class="card metric-card"><div class="label">Pro Plus</div><div class="metric">₹1499</div><div class="sub">Monthly</div></div><div class="card metric-card"><div class="label">Yearly Plans</div><div class="metric">3</div><div class="sub">₹4999 · ₹9999 · ₹12999</div></div></div><div class="section notice">Billing tiers mirror the existing six-plan catalog. Editing controls are not enabled in this phase.</div></section>
   <section id="featureflags" class="hidden"><div class="grid4"><div class="card metric-card clickable" role="button" tabindex="0" data-admin-card="flags-controls"><div class="label">Feature Controls</div><div class="metric">8</div><div class="sub">View the eight business-level switches</div></div><div class="card metric-card clickable" role="button" tabindex="0" data-admin-card="flags-businesses"><div class="label">Businesses</div><div class="metric" id="ffBusinessCount">—</div><div class="sub">Loaded from current business records</div></div><div class="card metric-card clickable" role="button" tabindex="0" data-admin-card="flags-disabled"><div class="label">Overrides OFF</div><div class="metric" id="ffDisabledCount">—</div><div class="sub">Explicit business-level blocks</div></div></div><div class="card section"><div class="section-title"><h2>Per-Business Feature Flags</h2><span>Changes are audited</span></div><div class="toolbar"><input id="ffSearch" class="input" placeholder="Search business or owner"><select id="ffPlanFilter" class="select"><option value="">All plans</option><option value="STARTER">Starter</option><option value="GROWTH">Growth</option><option value="PRO">Pro</option><option value="OTHER">Other / no plan</option></select><button class="smallbtn" id="ffRefresh">↻ Refresh</button></div><div class="notice">Plan defaults are saved to each plan record. A business-specific override takes precedence over its plan default. Changes are recorded in Audit Logs.</div><div id="ffRows" class="table section"><div class="empty">Loading verified business records…</div></div></div></section><section id="settings" class="hidden"><div class="page-head"><div><h1>Platform Settings</h1><p>Save and reload supported platform identity settings. Changes here do not modify business-owner settings.</p></div><span class="pill">SUPER ADMIN</span></div><div class="grid2"><div class="card"><div class="section-title"><h2>General Settings</h2><span>Platform identity</span></div><label class="label" for="platformSettingName">Platform Name</label><input id="platformSettingName" maxlength="80" value="reputetechs.in" style="width:100%;margin:6px 0 12px;padding:11px;border-radius:9px;border:1px solid var(--line);background:var(--panel);color:var(--text)"><label class="label" for="platformSettingTagline">Platform Tagline</label><input id="platformSettingTagline" maxlength="160" placeholder="Optional tagline" style="width:100%;margin:6px 0 12px;padding:11px;border-radius:9px;border:1px solid var(--line);background:var(--panel);color:var(--text)"><div style="display:flex;gap:8px;flex-wrap:wrap"><button class="smallbtn" id="platformSettingsSave">Save Settings</button><button class="smallbtn" id="platformSettingsReload">Reload Saved Values</button></div><div id="platformSettingsMessage" class="notice" style="margin-top:12px">Loading saved platform settings…</div></div><div class="card"><div class="section-title"><h2>Security Settings</h2><span>Access & protection</span></div><div class="label">Current behavior</div><div class="metric" style="font-size:18px">Existing controls preserved</div><div class="sub">Sign-in, session expiry, and role checks are unchanged. Security switches are not exposed without a verified implementation.</div></div><div class="card"><div class="section-title"><h2>System Configuration</h2><span>Runtime region</span></div><div class="label">Region</div><div class="metric">ap-south-1</div><div class="sub">Mumbai · India Standard Time (IST)</div><div class="notice" style="margin-top:12px">Read-only information; environment variables and server settings are not changed.</div></div><div class="card"><div class="section-title"><h2>Integration Settings</h2><span>Connected services</span></div><div class="label">Google connections</div><div class="metric" id="settingsGoogleStatus">Loading…</div><div class="label" style="margin-top:12px">WhatsApp connected</div><div class="metric" id="settingsWhatsAppStatus">Loading…</div><div class="sub">Live counts from the existing integration status endpoint. Manage connections in their existing dashboards.</div></div><div class="card"><div class="section-title"><h2>Maintenance Controls</h2><span>Platform availability</span></div><div class="metric">Unavailable · No global maintenance service</div><div class="sub">A global maintenance switch is intentionally not enabled because no safe existing platform-wide maintenance mechanism is configured.</div></div><div class="card"><div class="section-title"><h2>Change Safety</h2><span>Current scope</span></div><div class="label">Saved values</div><div class="sub">Platform name and tagline are stored persistently in the admin settings table. Only a SUPER_ADMIN can save changes. No other dashboards, business records, plans, or integrations are changed.</div></div></div></section><section id="announcements" class="hidden"><div class="card"><div class="section-title"><h2>Announcements</h2><span>Business-owner communications</span><button class="smallbtn" id="announcementNew">New announcement</button></div><p class="sub">Create platform notices for business owners only. Admin accounts are excluded.</p><div class="grid2"><div class="card"><div class="label">Published</div><div class="metric" id="announcementStatPUBLISHED">0</div></div><div class="card"><div class="label">Scheduled</div><div class="metric" id="announcementStatSCHEDULED">0</div></div><div class="card"><div class="label">Drafts</div><div class="metric" id="announcementStatDRAFT">0</div></div><div class="card"><div class="label">Expired</div><div class="metric" id="announcementStatEXPIRED">0</div></div></div><div class="card" style="margin-top:12px"><input type="hidden" id="announcementId"><div class="section-title"><h2>Create / Edit Announcement</h2><span>Owner dashboard notifications</span></div><div class="grid2"><label>Title<input id="announcementTitle" maxlength="120" placeholder="Announcement title"></label><label>Audience<select id="announcementAudience"><option value="ALL">All business owners</option><option value="SELECTED">Selected businesses</option><optgroup label="Business categories"><option value="TYPE_RESTAURANT">Restaurants</option><option value="TYPE_HOTEL">Hotels</option><option value="TYPE_CAFE">Cafes</option><option value="TYPE_SALON">Salons</option><option value="TYPE_OTHER">Other businesses</option></optgroup><optgroup label="Trial businesses"><option value="TRIAL_ACTIVE">Active trials</option><option value="TRIAL_ENDING_SOON">Trials ending in next 7 days</option><option value="TRIAL_EXPIRED">Expired trials</option></optgroup><optgroup label="Subscription businesses"><option value="SUBSCRIPTION_ACTIVE">Active subscriptions</option><option value="SUBSCRIPTION_ENDING_SOON">Subscriptions ending in next 7 days</option><option value="SUBSCRIPTION_EXPIRED">Expired subscriptions</option></optgroup><option value="NO_SUBSCRIPTION">Businesses without a subscription</option><option value="CUSTOM_PLAN">Custom plan businesses</option></select></label></div><label>Message<textarea id="announcementBody" rows="4" maxlength="2000" placeholder="Write your announcement"></textarea></label><div id="announcementBusinessWrap" style="display:none;margin-top:10px"><label for="announcementBusinessSearch">Find businesses</label><div class="announcement-business-picker"><div class="announcement-business-toolbar"><input id="announcementBusinessSearch" type="search" placeholder="Search business name..."><button type="button" class="smallbtn" id="announcementSelectVisible">Select visible</button><span id="announcementBusinessCount">0 selected</span></div><div id="announcementBusinessOptions" class="announcement-business-options"></div></div><select id="announcementBusinessIds" multiple hidden></select><div class="sub">Tick each business that should receive this announcement.</div></div><div class="grid2" style="margin-top:10px"><label>Schedule (optional)<input id="announcementSchedule" type="datetime-local"></label><label>Expiry (optional)<input id="announcementExpiry" type="datetime-local"></label></div><div style="display:flex;gap:8px;flex-wrap:wrap;margin-top:12px"><button class="btn" id="announcementSave">Save draft</button><button class="btn primary" id="announcementPublish">Publish now</button></div><div id="announcementMessage" class="notice" style="display:none;margin-top:10px"></div></div><div class="card" style="margin-top:12px"><div class="section-title"><h2>Announcement history</h2><span>Manage existing notices</span></div><div id="announcementRows"></div></div></div></section><section id="menuqr" class="hidden"><div class="card"><div class="section-title"><h2>Digital Menu & QR</h2><span>Infrastructure & Gateways</span></div><p class="sub">Digital menu and QR platform operations.</p><div class="grid2"><div class="card"><div class="label">Digital Menu</div><div class="metric">Connected</div><div class="sub">Existing business menu functionality remains unchanged</div></div><div class="card"><div class="label">QR</div><div class="metric">Connected</div><div class="sub">Existing QR generation functionality remains unchanged</div></div></div><div class="notice" style="margin-top:12px">This section is added to the Super Admin navigation without changing any existing business-owner or admin functionality.</div></div></section><section id="rbac" class="hidden"><iframe id="adminAccessFrame" title="Admin accounts and role-based access" data-src="/admin-access?embedded=1" loading="eager" style="display:block;width:100%;height:1120px;border:0;border-radius:12px;background:transparent" referrerpolicy="same-origin"></iframe></section><section id="dangerous" class="hidden"><iframe id="dangerousActionsFrame" title="Dangerous Actions security workspace" src="/admin-dangerous-actions?embedded=1" loading="lazy" style="display:block;width:100%;height:1480px;border:0;border-radius:12px;background:transparent" referrerpolicy="same-origin"></iframe></section><section id="notifications" class="hidden"><div class="card"><div class="section-title"><h2>Notifications & Alerts</h2><span>Security & Config</span></div><p class="sub">Platform operational notifications and alert status.</p><div class="grid2"><div class="card"><div class="label">Alerts</div><div class="metric">0</div><div class="sub">No active platform alerts</div></div><div class="card"><div class="label">Status</div><div class="metric">Healthy</div><div class="sub">Existing software behavior unchanged</div></div></div><div class="notice" style="margin-top:12px">This section is added to the Super Admin navigation without changing any existing business-owner or admin functionality.</div></div></section><section id="kill" class="hidden"><div class="card danger"><div class="section-title"><h2>Emergency Kill Switch</h2><span>Security & Config</span></div><div class="kv"><b>Global state</b><span class="pill good">OFF · NORMAL OPERATIONS</span></div><div class="notice" style="margin-top:10px">No destructive or global shutdown action is wired to this UI. This prevents accidental changes to live business operations.</div></div></section>
  </div>
 </main></div>
 <div id="metricModal" class="hidden" style="position:fixed;inset:0;background:#0b122080;z-index:100;display:flex;align-items:center;justify-content:center;padding:20px">
  <div class="card" style="width:min(920px,96vw);max-height:86vh;overflow:auto">
   <div class="section-title"><h2 id="metricModalTitle">Details</h2><button class="smallbtn" onclick="closeMetricPanel()">Close</button></div>
   <div id="metricModalBody"><div class="empty">Loading…</div></div>
  </div>
 </div>
 <script>
 const ADMIN_FEATURE_KEYS=['GOOGLE','WHATSAPP','AI','REVIEWS','ORDERS','MENU','QR','BILLING'];
 let rows=[],users=[],currentView='overview';
 const $=id=>document.getElementById(id);
 const esc=s=>String(s??'').replace(/[&<>"]/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;'}[c]||c));
 const money=v=>'₹'+Number(v||0).toLocaleString('en-IN',{maximumFractionDigits:0});
 const date=v=>v?new Date(v).toLocaleDateString('en-IN'):'—';
 document.addEventListener('click',e=>{if(e.target.closest?.('[data-business-action-close]')){e.preventDefault();closeBusinessActionModal();return}const del=e.target.closest?.('[data-business-delete-confirm]');if(del){e.preventDefault();confirmBusinessDelete(del.dataset.businessDeleteConfirm,del);return}const pw=e.target.closest?.('[data-owner-password-save]');if(pw){e.preventDefault();saveOwnerPassword(pw.dataset.ownerPasswordSave,pw);return}const availability=e.target.closest?.('[data-business-availability-confirm]');if(availability){e.preventDefault();confirmBusinessAvailability(availability.dataset.businessAvailabilityConfirm,availability.dataset.open==='true',availability);return}const flag=e.target.closest?.('[data-feature-flag-confirm]');if(flag){e.preventDefault();confirmFeatureFlag(flag.dataset.feature,flag.dataset.featureFlagConfirm,flag.dataset.enabled==='true',flag);return}const feature=e.target.closest?.('[data-business-feature-confirm]');if(feature){e.preventDefault();const id=feature.dataset.businessFeatureConfirm,key=feature.dataset.feature,enabled=feature.dataset.enabled==='true',source=document.querySelector('[data-admin-feature="'+CSS.escape(key)+'"]');confirmBusinessFeature(key,id,enabled,feature,source);return}if(e.target?.id==='metricModal'&&e.target.classList.contains('business-action-modal-active'))closeBusinessActionModal()});
document.addEventListener('click',e=>{const card=e.target.closest?.('.metric-card');if(!card)return;document.querySelectorAll('.metric-card.is-metric-selected').forEach(x=>x.classList.remove('is-metric-selected'));card.classList.add('is-metric-selected')});\n document.addEventListener('input',e=>{if(e.target?.id==='auditSearch'){window.__auditTodayOnly=false;renderAudit()}}); document.addEventListener('input',e=>{if(e.target?.id==='cprSearch')renderCustomPlanRequests()}); document.addEventListener('click',e=>{const card=e.target.closest?.('.cpr-filter-card');if(!card)return;window.__cprFilter=card.dataset.cprFilter||'ALL';if($('cprSearch'))$('cprSearch').value='';renderCustomPlanRequests();$('cprRows')?.scrollIntoView({behavior:'smooth',block:'nearest'})}); document.addEventListener('keydown',e=>{if(e.key!=='Enter'&&e.key!==' ')return;const card=e.target.closest?.('.cpr-filter-card');if(!card)return;e.preventDefault();window.__cprFilter=card.dataset.cprFilter||'ALL';if($('cprSearch'))$('cprSearch').value='';renderCustomPlanRequests();$('cprRows')?.scrollIntoView({behavior:'smooth',block:'nearest'})});
 document.addEventListener('change',e=>{if(e.target?.id==='auditCategory'||e.target?.id==='auditPeriod'){window.__auditTodayOnly=false;renderAudit()}});\n document.addEventListener('keydown',e=>{if(e.key!=='Enter'&&e.key!==' ')return;const metric=e.target.closest?.('[data-audit-card]');if(!metric)return;e.preventDefault();applyAuditMetric(metric)}); document.addEventListener('click',e=>{
  const metric=e.target.closest?.('[data-audit-card]');if(metric){applyAuditMetric(metric);return}
  if(e.target?.id==='auditRefresh')loadAudit().catch(err=>{if($('auditRows'))$('auditRows').innerHTML='<div class="empty">'+esc(err.message)+'</div>'});
  if(e.target?.id==='auditExport')exportAudit();
  const auditDetailButton=e.target.closest?.('[data-audit-details]');if(auditDetailButton){const key=auditDetailButton.dataset.auditDetails;auditExpandedId=auditExpandedId===key?null:key;renderAudit();}
  if(e.target?.id==='webhooksRefresh')loadWebhooks().catch(err=>{if($('webhookEvents'))$('webhookEvents').innerHTML='<div class="empty">'+esc(err.message)+'</div>'});
  if(e.target?.id==='webhookSave'){const b=e.target;b.disabled=true;api('/admin/webhooks-event-bus/config',{method:'POST',body:JSON.stringify({url:$('webhookUrl').value,secret:$('webhookSecret').value})}).then(()=>{ $('webhookConfigMessage').textContent='Webhook endpoint saved and enabled.';return loadWebhooks()}).catch(err=>{$('webhookConfigMessage').textContent=err.message}).finally(()=>{b.disabled=false})}
  if(e.target?.id==='webhookTest'){const b=e.target;b.disabled=true;api('/admin/webhooks-event-bus/test',{method:'POST'}).then(()=>{ $('webhookConfigMessage').textContent='Test event delivered successfully.';return loadWebhooks()}).catch(err=>{$('webhookConfigMessage').textContent=err.message}).finally(()=>{b.disabled=false})}
  if(e.target?.id==='webhookDisable'){const b=e.target;if(!confirm('Disable the configured webhook destination? Delivery history will be kept and device push notifications will remain enabled.'))return;b.disabled=true;api('/admin/webhooks-event-bus/disable',{method:'POST'}).then(()=>{ $('webhookConfigMessage').textContent='Webhook destination disabled. Delivery history is preserved; device push notifications remain separate.';return loadWebhooks()}).catch(err=>{$('webhookConfigMessage').textContent=err.message}).finally(()=>{b.disabled=false})}
});
 async function api(path,opt={}){const r=await fetch('/api'+path,{credentials:'include',...opt,headers:{'Content-Type':'application/json',...(opt.headers||{})}});const d=await r.json().catch(()=>({}));if(!r.ok)throw Error(d.error||'Request failed');return d}
 function statusPill(s){const x=String(s||'NO SUBSCRIPTION');return '<span class="pill '+(x==='ACTIVE'?'good':x==='TRIAL'?'warn':x==='FAILED'?'bad':'')+'">'+esc(x)+'</span>'}
 function row(b){return '<div class="row"><div><div class="name">'+esc(b.name)+'</div><div class="sub">'+esc(b.type||'')+' · '+(b.isOpen?'OPEN':'CLOSED')+'</div></div><div>'+esc(b.ownerName||'No owner')+'<div class="sub">'+esc(b.ownerEmail||'')+'</div></div><div>'+statusPill(b.subscription?.status)+'<div class="sub">'+esc(b.subscription?.plan||'No plan')+'</div></div><div><button class="smallbtn" data-business-id="'+esc(b.id)+'" data-action="view-business" title="View operating state">'+(b.isOpen?'OPEN':'CLOSED')+'</button></div><div><button class="smallbtn" data-business-id="'+esc(b.id)+'" data-action="view-business">View</button></div></div>'}
 function renderRows(){
  const q=($('businessSearch')?.value||'').trim().toLowerCase();
  const st=$('businessStatus')?.value||'';
  const openSt=$('businessOpenStatus')?.value||'';
  const plan=$('businessPlan')?.value||'';
  const sort=$('businessSort')?.value||'newest';
  const filtered=rows.filter(b=>{
   const hay=[b.name,b.ownerName,b.ownerEmail,b.phone,b.type,b.slug,b.subscription?.plan,b.subscription?.status].join(' ').toLowerCase();
   return (!q||hay.includes(q))&&(!st||b.subscription?.status===st)&&(!openSt||(openSt==='OPEN'?b.isOpen===true:b.isOpen===false))&&(!plan||b.subscription?.plan===plan);
  }).slice().sort((a,b)=>{
   if(sort==='oldest')return new Date(a.createdAt||0)-new Date(b.createdAt||0);
   if(sort==='name_asc')return String(a.name||'').localeCompare(String(b.name||''),undefined,{sensitivity:'base'});
   if(sort==='name_desc')return String(b.name||'').localeCompare(String(a.name||''),undefined,{sensitivity:'base'});
   return new Date(b.createdAt||0)-new Date(a.createdAt||0);
  });
  if($('tenantBadge'))$('tenantBadge').textContent=rows.length;
  if($('overviewRows'))$('overviewRows').innerHTML=filtered.slice(0,8).map(row).join('')||'<div class="empty">No businesses found.</div>';
  if($('allRows'))$('allRows').innerHTML=filtered.map(row).join('')||'<div class="empty">No businesses found.</div>';
 }
 function renderUsers(){
  const q=($('userSearch')?.value||'').trim().toLowerCase();
  const role=$('userRole')?.value||'';
  const scope=$('userBusiness')?.value||'';
  const filtered=users.filter(u=>{
   const hay=[u.id,u.name,u.email,u.role].join(' ').toLowerCase();
   const isPlatform=Boolean(u.adminRole);
   const roleMatches=!role||u.role===role||u.adminRole===role;
   return (!q||hay.includes(q))&&roleMatches&&(!scope||(scope==='platform'?isPlatform:u.businessCount>0));
  });
  if($('userBadge'))$('userBadge').textContent=users.length;
  if($('userTotal'))$('userTotal').textContent=users.length;
  if($('userOwners'))$('userOwners').textContent=users.filter(u=>u.role==='OWNER').length;
  if($('userAdmins'))$('userAdmins').textContent=users.filter(u=>u.adminRole).length;
  if($('userMemberships'))$('userMemberships').textContent=users.reduce((sum,u)=>sum+Number(u.businessCount||0),0);
  if($('userRows'))$('userRows').innerHTML=filtered.map(u=>'<div class="row user-click-row" data-user-id="'+esc(u.id)+'" style="grid-template-columns:1.5fr 1.5fr 110px 130px 110px;min-width:760px;cursor:pointer"><div><div class="name">'+esc(u.name||'Unnamed user')+'</div><div class="sub">'+esc(u.id)+'</div></div><div>'+esc(u.email||'')+'</div><div>'+statusPill(u.adminRole&&u.adminRole!==u.role?u.adminRole+' + '+u.role:(u.adminRole||u.role))+'</div><div>'+Number(u.businessCount||0)+' business'+(Number(u.businessCount||0)===1?'':'es')+'</div><div>'+date(u.createdAt)+'</div></div>').join('')||'<div class="empty">No users found.</div>'; 
 $('userRows')?.querySelectorAll('.user-click-row').forEach(row=>row.addEventListener('click',()=>{const u=users.find(x=>x.id===row.dataset.userId);if(!u)return;const d=$('userDetail');if(d){d.classList.remove('hidden');d.innerHTML='<div class="card"><div class="section-title">'+esc(u.name||'Unnamed user')+'</div><div class="kv"><b>Email</b>'+esc(u.email||'—')+'</div><div class="kv"><b>Role</b>'+esc(u.role||'—')+'</div><div class="kv"><b>Business Access</b>'+Number(u.businessCount||0)+' business'+(Number(u.businessCount||0)===1?'':'es')+'</div><div class="kv"><b>Created</b>'+date(u.createdAt)+'</div></div>';d.scrollIntoView({behavior:'smooth',block:'nearest'})}}));
 }
 async function loadUsers(){
  try{
   const d=await api('/admin/users');
   users=d.users||[];
   renderUsers();
  }catch(e){
   $('userRows').innerHTML='<div class="empty">'+esc(e.message)+'</div>';
  }
 }
 async function openBusiness(id){
  try{
   if(currentView!=='tenants')await show('tenants');
   const d=await api('/admin/businesses/'+encodeURIComponent(id));
   const b=d;
   const sub=b.subscription||{};
   const owner=(b.members||[]).find(m=>m.role==='OWNER')?.user||null;
   const ownerPhone=b.phone||'';
   const address=b.address||'';
   const members=(b.members||[]).map(m=>'<div class="kv"><b>Member · '+esc(m.role)+'</b>'+esc(m.user?.name||'')+'<div class="sub">'+esc(m.user?.email||'')+'</div></div>').join('');
   const subscriptionDays=sub.currentPeriodEnd?Math.max(0,Math.ceil((new Date(sub.currentPeriodEnd).getTime()-Date.now())/(24*60*60*1000))):null;
   const approvedSubscriptionHistory=(b.planRequests||[]).filter(x=>x.status==='APPROVED').sort((a,b)=>new Date(b.approvedAt||b.createdAt||0)-new Date(a.approvedAt||a.createdAt||0));
   const latestTakenSubscription=approvedSubscriptionHistory[0]||null;
   const nextSubscriptionRequest=(b.planRequests||[]).find(x=>x.status==='PENDING')||null;
   const flags=b.featureFlags||{};
   const flagOn=k=>flags[k]!==false;
   const featureRow=(key,label,subtext)=>{
     const hasOverride=Object.prototype.hasOwnProperty.call(flags,key);
     const on=flagOn(key);
     const state=hasOverride?(on?'on':'off'):'inherit';
     return '<div class="kv" style="display:flex;align-items:center;justify-content:space-between;gap:12px"><div><b>'+esc(label)+'</b><div class="sub">'+esc(subtext)+'</div><div class="sub">'+(hasOverride?(on?'Explicit business override: ON':'Explicit business override: OFF'):'No business override · plan entitlement applies')+'</div></div><button type="button" title="'+(hasOverride?(on?'Explicitly enabled':'Explicitly disabled'):'No business override — plan entitlement applies')+'" aria-label="'+esc(label)+' '+(hasOverride?(on?'explicitly enabled':'explicitly disabled'):'using plan default')+'" class="admin-feature-toggle '+state+'" data-admin-feature="'+esc(key)+'" data-business-id="'+esc(b.id)+'" data-admin-enabled="'+(on?'true':'false')+'">'+(hasOverride?(on?'ON':'OFF'):'PLAN')+'</button></div>';
   };
   const pending=d.pendingPlanRequest;
   const waStatus=b.whatsappStatus||'NOT CONNECTED';
   const healthFeatureKeys=['GOOGLE','WHATSAPP','AI','REVIEWS','ORDERS','MENU','QR','BILLING'];
   const healthEnabledFeatures=healthFeatureKeys.filter(k=>flags[k]!==false).length;
   const healthLastActivity=b.recentActivity?.[0]?.createdAt||null;
   $('businessDetail').innerHTML='<div class="section card"><div class="section-title"><div><h2>'+esc(b.name)+'</h2><div class="sub">Business Management Center · '+esc(b.id)+'</div></div><div style="display:flex;gap:7px;align-items:center"><button class="admin-download-data" data-action="download-business-data" data-business-id="'+esc(b.id)+'"><span class="btn-icon">⇩</span><span>Download Data</span></button><button class="admin-close-business" onclick="closeBusiness()"><span class="btn-icon">×</span><span>Close</span></button></div></div>'+
    '<div class="wide"><div class="section-title"><h2>Business Account Overview</h2><span>Account information</span></div><div class="detail">'+
    '<div class="kv"><b>Account Created</b>'+date(b.createdAt)+'</div>'+ 
    '<div class="kv"><b>Business Status</b>'+statusPill(b.isOpen?\'OPEN\':\'CLOSED\')+'</div>'+ 
    '<div class="kv"><b>Subscription Status</b>'+statusPill(sub.status||\'—\')+'</div>'+ 
    '<div class="kv"><b>Plan</b>'+esc(sub.plan||\'—\')+'</div>'+ 
    '<div class="kv"><b>Billing Interval</b>'+esc(sub.billingInterval||\'—\')+'</div>'+ 
    '<div class="kv"><b>Subscription End</b>'+date(sub.currentPeriodEnd)+'</div>'+
    '<div class="kv"><b>Payment Status</b><div style="margin-top:5px">'+statusPill(b.latestPlanRequest?.paymentStatus==='MANUAL'?'PENDING':(b.latestPlanRequest?.paymentStatus||'—'))+'</div><div class="sub">Latest plan request</div></div>'+ 
    '<div class="kv"><b>Trial Started</b>'+date(sub.trialStartedAt)+'</div>'+
    '<div class="kv"><b>Trial Ends</b>'+date(sub.trialEndsAt)+'</div>'+
    '<div class="kv"><b>Trial Status</b><div style="margin-top:5px">'+(sub.status==='TRIAL'?(sub.trialEndsAt&&new Date(sub.trialEndsAt)>=new Date()?'<span class="pill warn">ACTIVE TRIAL</span>':'<span class="pill bad">TRIAL EXPIRED</span>'):'<span class="pill">'+esc(sub.status||'NO SUBSCRIPTION')+'</span>')+'</div><div class="sub">'+(sub.status==='TRIAL'&&sub.trialEndsAt?Math.max(0,Math.ceil((new Date(sub.trialEndsAt).getTime()-Date.now())/86400000))+' day(s) remaining':'Not currently in trial')+'</div></div>'+
    '</div></div>'+
    '<div class="wide"><div class="section-title"><h2>Owner & Business Contact</h2><span>Primary business information</span></div><div class="detail">'+
    '<div class="kv"><b>Business Type</b>'+esc(b.type||'—')+'</div>'+
    '<div class="kv"><b>Owner Name</b>'+esc(owner?.name||'—')+'</div>'+
    '<div class="kv"><b>Owner Email</b>'+esc(owner?.email||'—')+'</div>'+
    '<div class="kv"><b>Owner Phone</b>'+esc(ownerPhone||'—')+(ownerPhone?'<div style="margin-top:7px"><a class="smallbtn" href="tel:'+esc(ownerPhone)+'">🤙 Call Owner</a></div>':'')+'</div>'+
    '<div class="kv"><b>Business Address</b>'+esc(address||'—')+'</div>'+
    '</div></div>'+
    '<div class="wide"><div class="section-title"><h2>Business Health Overview</h2><span>Selected business snapshot</span></div><div class="detail">'+
    '<div class="kv"><b>Business Status</b><div style="margin-top:5px">'+statusPill(b.isOpen?'OPEN':'CLOSED')+'</div></div>'+
    '<div class="kv"><b>Subscription</b><div style="margin-top:5px">'+statusPill(sub.status||'—')+'</div><div class="sub">'+esc(sub.plan||'—')+'</div></div>'+
    '<div class="kv"><b>Customers</b><div style="font-size:20px;font-weight:800;margin-top:5px">'+Number(b.customerCount||0)+'</div><div class="sub">Customers recorded</div></div>'+
    '<div class="kv"><b>Orders</b><div style="font-size:20px;font-weight:800;margin-top:5px">'+Number(b.revenue?.orderCount||0)+'</div><div class="sub">Orders recorded</div></div>'+
    '<div class="kv"><b>Paid Revenue</b><div style="font-size:20px;font-weight:800;margin-top:5px">'+money(b.revenue?.paidRevenue||0)+'</div><div class="sub">Recorded paid orders</div></div>'+
    '<div class="kv"><b>Feature Availability</b><div style="font-size:20px;font-weight:800;margin-top:5px">'+healthEnabledFeatures+'/'+healthFeatureKeys.length+'</div><div class="sub">Platform features enabled</div></div>'+
    '<div class="kv"><b>Last Activity</b><div style="font-weight:800;margin-top:5px">'+(healthLastActivity?date(healthLastActivity):'—')+'</div><div class="sub">Latest recorded business activity</div></div>'+
    '<div class="kv"><b>Account Created</b><div style="font-weight:800;margin-top:5px">'+date(b.createdAt)+'</div><div class="sub">Business account age</div></div>'+
    '</div></div>'+
    '<div class="detail">'+
    '<div class="kv"><b>Business Type</b>'+esc(b.type||'—')+'</div>'+
    '<div class="kv"><b>Owner</b>'+esc(owner?.name||'—')+'<div class="sub">'+esc(owner?.email||'')+'</div></div>'+
    '<div class="kv"><b>Phone</b>'+esc(ownerPhone||'—')+(ownerPhone?'<div style="margin-top:7px"><a class="smallbtn" href="tel:'+esc(ownerPhone)+'">🤙 Call Owner</a></div>':'')+'</div>'+
    '<div class="kv"><b>Business Address</b>'+esc(address||'—')+'</div>'+
    '<div class="kv"><b>Business Availability</b><div style="margin-top:5px">'+statusPill(b.isOpen?'OPEN':'CLOSED')+'</div><button class="smallbtn" style="margin-top:8px" data-admin-status="'+esc(b.id)+'" data-admin-open="'+(b.isOpen?'false':'true')+'">'+(b.isOpen?'Turn OFF Business':'Turn ON Business')+'</button></div>'+
    '<div class="kv"><b>Plan</b>'+esc(sub.plan||'—')+'</div>'+
    '<div class="kv"><b>Subscription</b>'+statusPill(sub.status)+(subscriptionDays!==null?'<div class="sub">'+subscriptionDays+' day'+(subscriptionDays===1?'':'s')+' left · ends '+date(sub.currentPeriodEnd)+'</div>':'')+'</div>'+
    '<div class="kv"><b>WhatsApp Connection</b>'+statusPill(waStatus)+(b.whatsappConnected?'<div class="sub">Connected and configured</div>':'<div class="sub">No active connection</div>')+'</div>'+
    '<div class="kv"><b>Google Business</b><div style="margin-top:5px">'+(b.googleConnections>0?'<span class="pill good">CONNECTED</span>':'<span class="pill">NOT CONNECTED</span>')+'</div><div class="sub">'+b.googleConnections+' connection'+(b.googleConnections===1?'':'s')+'</div></div>'+
    '<div class="wide"><div class="section-title"><h2>Business Revenue</h2><span>Recorded customer orders</span></div><div class="detail">'+
      '<div class="kv"><b>Total Order Value</b><div style="font-size:20px;font-weight:800;margin-top:5px">'+money(b.revenue?.totalOrderValue||0)+'</div><div class="sub">'+Number(b.revenue?.orderCount||0)+' order'+(Number(b.revenue?.orderCount||0)===1?'':'s')+' recorded</div></div>'+
      '<div class="kv"><b>Paid Revenue</b><div style="font-size:20px;font-weight:800;margin-top:5px">'+money(b.revenue?.paidRevenue||0)+'</div><div class="sub">'+Number(b.revenue?.paidOrderCount||0)+' paid order'+(Number(b.revenue?.paidOrderCount||0)===1?'':'s')+'</div></div>'+
      '<div class="kv"><b>Revenue Status</b><div style="margin-top:5px">'+statusPill(Number(b.revenue?.paidRevenue||0)>0?'REVENUE RECORDED':'NO PAID REVENUE')+'</div><div class="sub">Based on recorded order payment status</div></div>'+
    '</div></div>'+
    '<div class="wide"><div class="section-title"><h2>Financial Overview</h2><span>Revenue generated by this business</span></div>'+
      '<div class="grid4">'+
      '<div class="card metric-card"><div class="label">Paid Order Revenue</div><div class="metric">'+money(b.revenue?.paidRevenue||0)+'</div><div class="sub">'+Number(b.revenue?.paidOrderCount||0)+' paid order'+(Number(b.revenue?.paidOrderCount||0)===1?'':'s')+' of '+Number(b.revenue?.orderCount||0)+' total</div></div>'+
      '<div class="card metric-card"><div class="label">Subscription Revenue</div><div class="metric">'+money(b.revenue?.subscriptionRevenue||0)+'</div><div class="sub">Paid subscription plans only</div></div>'+
      '<div class="card metric-card"><div class="label">Total Business Revenue</div><div class="metric">'+money(b.revenue?.totalRevenue||0)+'</div><div class="sub">Paid orders + subscriptions</div></div>'+
      '<div class="card metric-card"><div class="label">Customers</div><div class="metric">'+Number(b.customerCount||0)+'</div><div class="sub">Registered customers</div></div>'+
      '</div>'+
      '<div class="detail" style="margin-top:10px">'+
      '<div class="kv"><b>Total Order Value</b><div style="font-size:18px;font-weight:800;margin-top:5px">'+money(b.revenue?.totalOrderValue||0)+'</div><div class="sub">All recorded customer orders</div></div>'+
      '<div class="kv"><b>Paid Order Revenue</b><div style="font-size:18px;font-weight:800;margin-top:5px">'+money(b.revenue?.paidRevenue||0)+'</div><div class="sub">Orders marked paid</div></div>'+
      '<div class="kv"><b>Subscription Revenue</b><div style="font-size:18px;font-weight:800;margin-top:5px">'+money(b.revenue?.subscriptionRevenue||0)+'</div><div class="sub">Approved paid subscriptions</div></div>'+
      '<div class="kv"><b>Revenue Composition</b><div class="sub" style="margin-top:6px">Customer orders '+money(b.revenue?.paidRevenue||0)+' · Subscriptions '+money(b.revenue?.subscriptionRevenue||0)+'</div></div>'+
      '</div></div>'+
    '<div class="wide"><div class="section-title"><h2>Subscription & Payment History</h2><span>Latest 50 subscription requests</span></div>'+
      '<div class="card table"><div class="row head" style="grid-template-columns:1.3fr 1fr 90px 100px 110px 110px 110px;min-width:900px"><div>Plan</div><div>Billing</div><div>Amount</div><div>Status</div><div>Payment</div><div>Requested</div><div>Approved</div></div>'+
      ((b.planRequests||[]).map(x=>'<div class="row" style="grid-template-columns:1.3fr 1fr 90px 100px 110px 110px 110px;min-width:900px"><div><div class="name">'+esc(x.planName||x.planCode||'—')+'</div><div class="sub">'+esc(x.planCode||'')+'</div></div><div>'+esc(x.billingInterval||'—')+'</div><div>'+money(x.price||0)+'</div><div>'+statusPill(x.status||'—')+'</div><div>'+statusPill(x.paymentStatus==='MANUAL'?'PENDING':(x.paymentStatus||'—'))+'</div><div>'+date(x.createdAt)+'</div><div>'+date(x.approvedAt)+'</div></div>').join('')||'<div class="empty">No subscription payment history for this business.</div>')+
      '</div></div>'+
    '<div class="wide"><div class="section-title"><h2>Subscription Timeline</h2><span>Previous subscription taken and next subscription</span></div>'+
      '<div class="detail">'+
      '<div class="kv"><b>Previous / Current Subscription</b>'+(latestTakenSubscription?'<div style="font-size:18px;font-weight:800;margin-top:5px">'+esc(latestTakenSubscription.planName||latestTakenSubscription.planCode||'—')+'</div><div class="sub">'+money(latestTakenSubscription.price||0)+' · '+esc(latestTakenSubscription.billingInterval||'—')+'</div><div class="sub" style="margin-top:6px">Taken / approved: '+date(latestTakenSubscription.approvedAt||latestTakenSubscription.createdAt)+'</div><div class="sub">Subscription ends: '+date(sub.currentPeriodEnd)+'</div><div style="margin-top:6px">'+statusPill(latestTakenSubscription.paymentStatus==='PAID'?'PAID':(latestTakenSubscription.paymentStatus==='MANUAL'?'PENDING':(latestTakenSubscription.paymentStatus||'—')))+'</div>':'<div class="sub" style="margin-top:5px">No previous subscription recorded.</div>')+'</div>'+
      '<div class="kv"><b>Next Subscription</b>'+(nextSubscriptionRequest?'<div style="font-size:18px;font-weight:800;margin-top:5px">Awaiting approval</div><div class="sub">Requested plan: '+esc(nextSubscriptionRequest.planName||nextSubscriptionRequest.planCode||'—')+'</div><div class="sub">'+money(nextSubscriptionRequest.price||0)+' · '+esc(nextSubscriptionRequest.billingInterval||'—')+'</div><div class="sub" style="margin-top:6px">Requested: '+date(nextSubscriptionRequest.createdAt)+'</div><div style="margin-top:6px">'+statusPill('PENDING APPROVAL')+'</div>':'<div style="font-size:18px;font-weight:800;margin-top:5px">Not scheduled</div><div class="sub" style="margin-top:6px">'+(sub.currentPeriodEnd?'Next renewal / payment date: '+date(sub.currentPeriodEnd):'No next renewal date available')+'</div>')+'</div>'+
      '</div></div>'+
    '<div class="wide"><div class="section-title"><h2>Customer Data</h2><span>'+Number(b.customerCount||0)+' customer'+(Number(b.customerCount||0)===1?'':'s')+' · selected business only</span></div>'+
      '<div class="toolbar" style="margin:0 0 10px"><input id="adminCustomerSearch" class="input" type="search" placeholder="Search customer name, phone or email…" aria-label="Search customers"><select id="adminCustomerOrderFilter" class="select" aria-label="Filter customers by orders"><option value="">All customers</option><option value="HAS_ORDERS">With orders</option><option value="NO_ORDERS">No orders</option></select></div>'+
      '<div class="card table"><div class="row head" style="grid-template-columns:1.4fr 1.1fr 1.5fr 1fr 90px"><div>Customer</div><div>Phone</div><div>Email</div><div>Orders</div><div>Created</div></div>'+
      '<div id="adminCustomerRows">'+
      ((b.customers||[]).map(c=>'<div class="row admin-customer-row" data-customer-search="'+esc([c.name,c.phone,c.email].filter(Boolean).join(' ').toLowerCase())+'" data-customer-orders="'+Number(c._count?.orders||0)+'" style="grid-template-columns:1.4fr 1.1fr 1.5fr 1fr 90px"><div><div class="name">'+esc(c.name||'Unnamed customer')+'</div><div class="sub">'+esc(c.id||'')+'</div></div><div>'+esc(c.phone||'—')+'</div><div>'+esc(c.email||'—')+'</div><div>'+Number(c._count?.orders||0)+'</div><div>'+date(c.createdAt)+'</div></div>').join('')||'<div class="empty">No customers recorded for this business.</div>')+
      '</div><div id="adminCustomerEmpty" class="empty hidden">No customers match the selected filters.</div></div></div>'+
    '<div class="wide"><div class="section-title"><h2>Recent Activity</h2><span>Latest activity · selected business only</span></div>'+
      '<div class="recent-list">'+
      ((b.recentActivity||[]).map(a=>'<div class="recent-item"><div class="recent-time">'+date(a.createdAt)+'</div><div><b>'+esc(a.type==='ORDER'?'Order '+(a.orderNumber||''):'Customer activity')+'</b><div class="sub">'+esc(a.customerName||'Unnamed customer')+(a.type==='ORDER'?' · '+money(a.total||0)+' · '+esc(a.status||''):' · '+esc(a.activity||'')+(a.channel?' · '+esc(a.channel):''))+'</div></div></div>').join('')||'<div class="empty">No recent activity recorded for this business.</div>')+
      '</div></div>'+
    '<div class="wide"><div class="section-title"><h2>Subscription Management</h2><span>Admin actions</span></div>'+
      '<div class="detail">'+
        '<div class="kv"><b>Current Plan</b>'+esc(sub.plan||'—')+'</div>'+
        '<div class="kv"><b>Subscription Status</b>'+statusPill(sub.status||'NO SUBSCRIPTION')+'</div>'+
        '<div class="kv"><b>Billing Interval</b>'+esc(sub.billingInterval||'—')+'</div>'+
        '<div class="kv"><b>Price</b>'+money(sub.monthlyPrice||0)+'</div>'+
        '<div class="kv"><b>Subscription End</b>'+date(sub.currentPeriodEnd)+'</div>'+
        '<div class="kv"><b>Trial Started</b>'+date(sub.trialStartedAt)+'</div>'+
        '<div class="kv"><b>Trial Ends</b>'+date(sub.trialEndsAt)+'</div>'+
        '<div class="kv"><b>Latest Payment Status</b>'+statusPill(b.latestPlanRequest?.paymentStatus==='MANUAL'?'PENDING':(b.latestPlanRequest?.paymentStatus||'—'))+'</div>'+
      '</div>'+
      (pending?'<div class="kv warn" style="margin-top:10px"><b>Pending Plan Request</b>'+esc(pending.planName||pending.planCode)+' · '+money(pending.price)+' · '+esc(pending.billingInterval)+'<div class="sub">Requested '+date(pending.createdAt)+'</div><div style="margin-top:9px"><label class="sub" style="display:block;margin-bottom:5px">Payment Status</label><select class="select" data-action="payment-status" data-request-id="'+esc(pending.id)+'" data-business-id="'+esc(b.id)+'"><option value="PENDING" '+(pending.paymentStatus==='MANUAL'||pending.paymentStatus==='PENDING'?'selected':'')+'>PENDING</option><option value="PAID" '+(pending.paymentStatus==='PAID'?'selected':'')+'>PAID</option><option value="FAILED" '+(pending.paymentStatus==='FAILED'?'selected':'')+'>FAILED</option><option value="EXPIRED" '+(pending.paymentStatus==='EXPIRED'?'selected':'')+'>EXPIRED</option></select></div><div style="margin-top:9px"><button class="smallbtn admin-approve" data-action="approve-subscription" data-request-id="'+esc(pending.id)+'">✓ Approve Subscription</button><button class="smallbtn admin-reject" data-action="reject-subscription" data-request-id="'+esc(pending.id)+'" data-business-id="'+esc(b.id)+'" style="margin-left:5px">✕ Reject</button></div></div>':'<div class="notice" style="margin-top:10px">No pending subscription request for this business.</div>')+
    '</div>'+
    '<div class="wide"><div class="section-title"><h2>Business Feature Controls</h2><span>Admin control state</span></div><div class="detail">'+
      featureRow('GOOGLE','Google Business API','Allow this business to use Google integration')+
      featureRow('WHATSAPP','WhatsApp Cloud','Allow WhatsApp automation and messaging')+
      featureRow('AI','AI Replies','Allow AI-assisted review reply features')+
      featureRow('REVIEWS','Reviews','Allow review management features')+
      featureRow('ORDERS','Orders','Allow customer order management')+
      featureRow('MENU','Digital Menu','Allow menu management and publishing')+
      featureRow('QR','QR & Public Links','Allow QR/public menu features')+
      featureRow('BILLING','Billing & POS','Allow billing and POS features')+
    '</div></div>'+
    '<div class="wide"><div class="section-title"><h2>Account Security</h2><span>Owner access</span></div><div class="kv"><b>Owner Login</b>'+esc(owner?.email||'—')+'<div class="sub">Changing the owner password signs out all existing owner sessions.</div><button class="smallbtn" style="margin-top:8px" data-admin-reset="'+esc(b.id)+'">Change Owner Password</button></div></div>'+
    '<div class="wide"><div class="section-title"><h2>Danger Zone</h2><span>Permanent action</span></div><div class="kv danger"><b>Delete Business</b><div class="sub">Permanently removes this business and its business data. This cannot be undone.</div><button class="smallbtn admin-delete-business" style="margin-top:9px" data-admin-delete-business="'+esc(b.id)+'">Delete Business</button></div></div>'+
    '<div class="wide"><div class="section-title"><h2>Members / Owners</h2><span>'+((b.members||[]).length)+' account(s)</span></div><div class="detail">'+(members||'<div class="empty">No members.</div>')+'</div></div>'+
    '</div></div>';
   $('businessDetail').classList.remove('hidden');
   $('businessDetail').querySelectorAll('[data-admin-feature]').forEach(button=>button.addEventListener('click',e=>{e.preventDefault();toggleAdminFeature(button.dataset.adminFeature,button.dataset.businessId,button)}));
   const customerSearch=$('businessDetail').querySelector('#adminCustomerSearch');
   const customerOrderFilter=$('businessDetail').querySelector('#adminCustomerOrderFilter');
   const customerRows=$('businessDetail').querySelectorAll('.admin-customer-row');
   const customerEmpty=$('businessDetail').querySelector('#adminCustomerEmpty');
   const filterCustomers=()=>{
     const q=(customerSearch?.value||'').trim().toLowerCase();
     const mode=customerOrderFilter?.value||'';
     let visible=0;
     customerRows.forEach(row=>{
       const hay=row.dataset.customerSearch||'';
       const orders=Number(row.dataset.customerOrders||0);
       const matchesText=!q||hay.includes(q);
       const matchesOrders=!mode||(mode==='HAS_ORDERS'&&orders>0)||(mode==='NO_ORDERS'&&orders===0);
       const show=matchesText&&matchesOrders;
       row.style.display=show?'':'none';
       if(show)visible++;
     });
     if(customerEmpty)customerEmpty.classList.toggle('hidden',visible!==0||customerRows.length===0);
   };
   if(customerSearch)customerSearch.addEventListener('input',filterCustomers);
   if(customerOrderFilter)customerOrderFilter.addEventListener('change',filterCustomers);
    const exportButton=$('businessDetail').querySelector('[data-action="download-business-data"]');
    if(exportButton)exportButton.addEventListener('click',()=>downloadBusinessData(exportButton.dataset.businessId,exportButton));
  }catch(e){
   $('businessDetail').innerHTML='<div class="card danger"><b>Unable to load business</b><div class="sub">'+esc(e.message)+'</div></div>';
   $('businessDetail').classList.remove('hidden');
  }
 }

 async function downloadBusinessData(id,button){
  if(!id)return;
  if(button){button.disabled=true;button.textContent='Preparing…'}
  try{
   const r=await fetch('/api/admin/businesses/'+encodeURIComponent(id)+'/export',{credentials:'include'});
   if(!r.ok){const d=await r.json().catch(()=>({}));throw Error(d.error||'Download failed')}
   const blob=await r.blob();
   const url=URL.createObjectURL(blob);const a=document.createElement('a');a.href=url;
   const disposition=r.headers.get('Content-Disposition')||'';const match=disposition.match(/filename="([^"]+)"/);a.download=match?.[1]||'business-data.xlsx';
   document.body.appendChild(a);a.click();a.remove();setTimeout(()=>URL.revokeObjectURL(url),1000);
  }catch(e){alert('Unable to download business data: '+e.message)}
  finally{if(button){button.disabled=false;button.textContent='⇩ Download Data'}}
 }

 function toggleBusinessAvailability(id,isOpen,button){
  if(!id)return;
  const action=isOpen?'Turn ON':'Turn OFF';
  openBusinessActionModal(action+' business','<div class="plan-delete-notice"><strong>'+action+' this business?</strong><p>This changes the business availability shown to its customers. Existing business data will not be deleted.</p></div><div id="businessActionMessage" class="plan-modal-message" role="status"></div><div class="plan-modal-actions"><button class="smallbtn" data-business-action-close>Cancel</button><button class="smallbtn primary" data-business-availability-confirm="'+esc(id)+'" data-open="'+String(Boolean(isOpen))+'">Confirm '+action+'</button></div>');
 }
 async function confirmBusinessAvailability(id,isOpen,button){
  if(button){button.disabled=true;button.textContent='Updating…'}
  try{await api('/admin/businesses/'+encodeURIComponent(id)+'/status',{method:'POST',body:JSON.stringify({isOpen})});closeBusinessActionModal();await loadBusinesses();await openBusiness(id)}
  catch(e){businessActionMessage('Unable to update business status: '+e.message,true);if(button){button.disabled=false;button.textContent='Confirm '+(isOpen?'Turn ON':'Turn OFF')}}
 }
 function toggleAdminFeature(key,id,button){
  if(!ADMIN_FEATURE_KEYS.includes(key)||!id||!button)return;
  const current=button.dataset.adminEnabled==='true',enabled=!current;
  openBusinessActionModal((enabled?'Enable ':'Disable ')+key,'<div class="plan-delete-notice"><strong>'+(enabled?'Enable ':'Disable ')+esc(key)+' for this business?</strong><p>This saves a business-specific feature override. The plan-level default and other businesses remain unchanged.</p></div><div id="businessActionMessage" class="plan-modal-message" role="status"></div><div class="plan-modal-actions"><button class="smallbtn" data-business-action-close>Cancel</button><button class="smallbtn primary" data-business-feature-confirm="'+esc(id)+'" data-feature="'+esc(key)+'" data-enabled="'+String(enabled)+'">Confirm</button></div>');
 }
 async function confirmBusinessFeature(key,id,enabled,button,source){
  button.disabled=true;button.textContent='Saving…';
  try{
   const d=await api('/admin/businesses/'+encodeURIComponent(id)+'/features',{method:'POST',body:JSON.stringify({feature:key,enabled})}),saved=Boolean(d.enabled);
   if(source){source.dataset.adminEnabled=String(saved);source.textContent=saved?'ON':'OFF';source.classList.remove('inherit');source.classList.toggle('on',saved);source.classList.toggle('off',!saved);source.title=saved?'Explicitly enabled':'Explicitly disabled';source.setAttribute('aria-label',key+' '+(saved?'explicitly enabled':'explicitly disabled'))}
   closeBusinessActionModal();
  }catch(e){businessActionMessage('Unable to update feature: '+e.message,true);button.disabled=false;button.textContent='Confirm'}
 }
 function openBusinessActionModal(title,html){const modal=$('metricModal'),heading=$('metricModalTitle'),body=$('metricModalBody');if(!modal||!heading||!body)return;heading.textContent=title;body.innerHTML=html;modal.classList.add('business-action-modal-active');modal.classList.remove('hidden')}
 function closeBusinessActionModal(){const modal=$('metricModal');if(modal){modal.classList.remove('business-action-modal-active');modal.classList.add('hidden')}}
 function businessActionMessage(message,isError=false){const node=$('businessActionMessage');if(node){node.textContent=message;node.classList.toggle('bad',isError)}}
 function deleteBusiness(id,button){if(!id)return;openBusinessActionModal('Permanently delete business','<div class="plan-delete-notice"><strong>This action cannot be undone.</strong><p>All data belonging to this business will be permanently removed. Type DELETE below to confirm.</p></div><label class="plan-field" style="margin-top:14px"><span>Confirmation phrase</span><input class="input" id="businessDeletePhrase" autocomplete="off" placeholder="Type DELETE"></label><div id="businessActionMessage" class="plan-modal-message" role="status"></div><div class="plan-modal-actions"><button class="smallbtn" data-business-action-close>Cancel</button><button class="smallbtn admin-reject" data-business-delete-confirm="'+esc(id)+'">Delete business</button></div>')}
 async function confirmBusinessDelete(id,button){const phrase=$('businessDeletePhrase')?.value;if(phrase!=='DELETE'){businessActionMessage('Type DELETE exactly to confirm.',true);return}button.disabled=true;button.textContent='Deleting…';try{await api('/admin/businesses/'+encodeURIComponent(id)+'/delete',{method:'POST',body:JSON.stringify({confirmation:'DELETE'})});closeBusinessActionModal();closeBusiness();await loadBusinesses()}catch(e){businessActionMessage(e.message||'Unable to delete business.',true);button.disabled=false;button.textContent='Delete business'}}
 function resetOwnerPassword(id){if(!id)return;openBusinessActionModal('Reset owner password','<div class="plan-form-grid"><label class="plan-field plan-field-wide"><span>New password</span><input class="input" id="ownerNewPassword" type="password" minlength="8" autocomplete="new-password" placeholder="At least 8 characters"></label><label class="plan-field plan-field-wide"><span>Confirm new password</span><input class="input" id="ownerConfirmPassword" type="password" minlength="8" autocomplete="new-password" placeholder="Re-enter password"></label></div><div class="sub plan-modal-hint">All existing owner sessions will be signed out after the password is changed.</div><div id="businessActionMessage" class="plan-modal-message" role="status"></div><div class="plan-modal-actions"><button class="smallbtn" data-business-action-close>Cancel</button><button class="smallbtn primary" data-owner-password-save="'+esc(id)+'">Change password</button></div>')}
 async function saveOwnerPassword(id,button){const password=$('ownerNewPassword')?.value||'',confirmation=$('ownerConfirmPassword')?.value||'';if(password.length<8){businessActionMessage('Password must be at least 8 characters.',true);return}if(password!==confirmation){businessActionMessage('Passwords do not match.',true);return}button.disabled=true;button.textContent='Changing…';try{await api('/admin/businesses/'+encodeURIComponent(id)+'/reset-password',{method:'POST',body:JSON.stringify({password})});businessActionMessage('Password changed. Existing owner sessions were signed out.');await openBusiness(id);closeBusinessActionModal()}catch(e){businessActionMessage(e.message||'Unable to change owner password.',true);button.disabled=false;button.textContent='Change password'}}
 async function markSubscriptionPaid(id,button){
 if(!id)return;
 if(!confirm('Confirm that the subscription payment has been received?'))return;
 if(button){button.disabled=true;button.textContent='Updating…';}
 try{
  await api('/admin/plan-requests/'+encodeURIComponent(id)+'/payment-status',{method:'POST',body:JSON.stringify({paymentStatus:'PAID'})});
  alert('Payment marked as PAID and added to platform revenue.');
  await loadUnpaidBills();
  await loadOrders();
 }catch(e){
  alert('Unable to mark payment as PAID: '+e.message);
  if(button){button.disabled=false;button.innerHTML='<span class="btn-icon">✓</span><span>Mark Paid</span>';}
 }
}
async function changePlanPaymentStatus(id,select){
 if(!id||!select)return;
 const old=select.value;select.disabled=true;
 try{await api('/admin/plan-requests/'+encodeURIComponent(id)+'/payment-status',{method:'POST',body:JSON.stringify({paymentStatus:select.value})});alert('Payment status updated successfully.');await openBusiness(select.dataset.businessId||'');}
 catch(e){select.value=old;alert('Unable to update payment status: '+e.message)}finally{select.disabled=false}
}
async function rejectPlanRequest(id,button,businessId){
  const reason=prompt('Reason for rejecting this subscription request:');
  if(reason===null)return;
  if(!reason.trim()){alert('Please enter a rejection reason.');return}
  if(button){button.disabled=true;button.textContent='Rejecting…'}
  try{
   await api('/admin/pending-plan-requests/'+encodeURIComponent(id)+'/reject',{method:'POST',body:JSON.stringify({reason:reason.trim()})});
   alert('Subscription request rejected.');
   await loadBusinesses();
   if($('payouts')&&!$('payouts').classList.contains('hidden'))await loadPayoutLedger();
   if(businessId)await openBusiness(businessId);
  }catch(e){alert('Unable to reject subscription: '+e.message);if(button){button.disabled=false;button.textContent='Reject'}}
 }
 function closeBusiness(){if($('businessDetail')){$('businessDetail').classList.add('hidden');$('businessDetail').innerHTML='';}}
 async function loadBusinesses(){try{const d=await api('/admin/businesses');rows=d.businesses||[];$('ovBusinesses').textContent=rows.length;$('ovActive').textContent=rows.filter(x=>x.subscription?.status==='ACTIVE').length;$('ovTrials').textContent=rows.filter(x=>x.subscription?.status==='TRIAL').length;$('ovPending').textContent=d.pendingPlanRequests||0;renderRows()}catch(e){$('overviewRows').innerHTML='<div class="empty">'+esc(e.message)+'</div>'}}
 let featurePlans=[];
 const PLAN_ENTITLEMENT_KEYS=[['GOOGLE','Google Business'],['WHATSAPP','WhatsApp marketing'],['AI','AI reply suggestions'],['AIINSIGHTS','AI Insights'],['REVIEWS','Reviews'],['ORDERS','Orders'],['MENU','Digital menu'],['QR','Smart QR'],['BILLING','Billing / POS'],['CUSTOMERS','Customer CRM'],['BASICANALYTICS','Basic Analytics'],['ADVANCEDANALYTICS','Advanced Analytics'],['USAGELIMITS','Higher usage limits']];
async function loadFeaturePlanDefaults(){
 const host=$('ffPlanMatrix');if(!host)return;host.innerHTML='<div class="empty">Loading plan catalog…</div>';
 try{
  const d=await api('/admin/plans');featurePlans=d.plans||[];const keys=PLAN_ENTITLEMENT_KEYS;
  if($('ffPlanConfiguredCount'))$('ffPlanConfiguredCount').textContent=featurePlans.filter(p=>p.features&&typeof p.features==='object'&&!Array.isArray(p.features)&&keys.some(([k])=>Object.prototype.hasOwnProperty.call(p.features,k))).length+' / '+featurePlans.length;
  host.innerHTML=featurePlans.length?featurePlans.map(p=>{
   let f=p.features||{};if(typeof f==='string'){try{f=JSON.parse(f)}catch{f={}}}
   const isArray=Array.isArray(f),norm=v=>String(v||'').toUpperCase().replace(/[^A-Z0-9]/g,'');
   const starter=featurePlans.find(x=>norm(x.code)==='STARTER'||norm(x.name)==='STARTER');
   const growth=featurePlans.find(x=>norm(x.code)==='GROWTH'||norm(x.name)==='GROWTHPRO');
   const legacyHas=(plan,key,seen=new Set())=>{if(!plan||seen.has(plan.id))return false;seen.add(plan.id);let raw=plan.features||{};if(typeof raw==='string'){try{raw=JSON.parse(raw)}catch{raw=[]}}
    if(!Array.isArray(raw))return Object.entries(raw).some(([k,v])=>v===true&&norm(k)===key);
    for(const item of raw){const k=norm(item),map={AIREPLYSUGGESTIONS:'AI',AIREPLIES:'AI',SMARTQR:'QR',DIGITALMENU:'MENU',CUSTOMERCRM:'CUSTOMERS',WHATSAPPMARKETING:'WHATSAPP',HIGHERUSAGELIMITS:'USAGELIMITS'};
     if((map[k]||k)===key)return true;
     if(k==='EVERYTHINGINSTARTER'&&legacyHas(starter,key,seen))return true;
     if(k==='EVERYTHINGINGROWTHPRO'&&legacyHas(growth,key,seen))return true;
    }return false;
   };
   const initial=key=>{const aliases={AI:['AI','AIREPLYSUGGESTIONS','AIREPLIES'],QR:['QR','SMARTQR'],MENU:['MENU','DIGITALMENU'],CUSTOMERS:['CUSTOMERS','CUSTOMERCRM'],WHATSAPP:['WHATSAPP','WHATSAPPMARKETING'],BILLING:['BILLING','BILLINGPOS','POS'],GOOGLE:['GOOGLE','GOOGLEBUSINESS'],USAGELIMITS:['USAGELIMITS','HIGHERUSAGELIMITS']};
    if(!isArray)return aliases[key]?aliases[key].some(k=>f[k]===true):f[key]===true;return legacyHas(p,key);
   };
   return '<div class="card"><div class="section-title"><h3 style="margin:0;font-size:13px">'+esc(p.name)+'</h3><span>'+esc(p.code)+' · '+esc(p.billingInterval||'')+'</span></div><div class="sub">Changes apply to existing and new businesses on this plan, unless a business-specific override is set.</div><div class="detail" style="grid-template-columns:1fr 1fr;gap:8px;margin-top:10px">'+keys.map(([k,label])=>{const enabled=initial(k);return '<div class="kv" style="display:flex;align-items:center;justify-content:space-between;gap:8px;padding:7px"><span>'+label+'</span><button type="button" class="admin-feature-toggle ff-switch '+(enabled?'on':'off')+'" data-plan-feature="'+k+'" data-plan-id="'+esc(p.id)+'" data-enabled="'+(enabled?'true':'false')+'" aria-label="'+label+' default for '+esc(p.name)+'">'+(enabled?'ON':'OFF')+'</button></div>'}).join('')+'</div><button class="smallbtn" style="margin-top:10px" data-save-plan-features="'+esc(p.id)+'">Save '+esc(p.name)+' defaults</button></div>';
  }).join(''):'<div class="empty">No plans were found in the plan catalog. No plan defaults were changed.</div>';
 }catch(e){host.innerHTML='<div class="empty">Unable to load plan catalog: '+esc(e.message)+'</div>'}
}
async function savePlanFeatureDefaults(planId,button){
 const plan=featurePlans.find(p=>p.id===planId);if(!plan)return;const features={};
 document.querySelectorAll('[data-plan-feature][data-plan-id="'+CSS.escape(planId)+'"]').forEach(b=>features[b.dataset.planFeature]=b.dataset.enabled==='true');
 button.disabled=true;
 try{const result=await api('/admin/plans/'+encodeURIComponent(planId)+'/features',{method:'POST',body:JSON.stringify({features})});plan.features=result.features;
  if($('ffPlanConfiguredCount'))$('ffPlanConfiguredCount').textContent=featurePlans.filter(p=>p.features&&typeof p.features==='object'&&!Array.isArray(p.features)&&PLAN_ENTITLEMENT_KEYS.some(([k])=>Object.prototype.hasOwnProperty.call(p.features,k))).length+' / '+featurePlans.length;
  alert('Plan defaults saved for '+plan.name+'. Business-specific overrides remain unchanged.');
 }catch(e){alert('Unable to save plan defaults: '+e.message)}finally{button.disabled=false}
}
 function renderFeatureFlags(){
  const host=$('ffRows');if(!host)return;
  const q=String($('ffSearch')?.value||'').trim().toLowerCase();
  const pf=String($('ffPlanFilter')?.value||'').toUpperCase();
  const keys=[['GOOGLE','Google'],['WHATSAPP','WhatsApp'],['AI','AI'],['REVIEWS','Reviews'],['ORDERS','Orders'],['MENU','Menu'],['QR','QR'],['BILLING','Billing']];
  const matches=(rows||[]).filter(b=>{
   const hay=[b.name,b.ownerName,b.ownerEmail,b.type].join(' ').toLowerCase();
   const plan=String(b.subscription?.plan||'').toUpperCase();
   const planMatch=!pf||(pf==='STARTER'?plan.includes('STARTER'):pf==='GROWTH'?plan.includes('GROWTH'):pf==='PRO'?plan.includes('PRO'):!plan);
   return (!q||hay.includes(q))&&planMatch&&(!window.__ffOnlyDisabled||keys.some(([k])=>b.featureFlags?.[k]===false));
  });
  const disabled=(rows||[]).reduce((n,b)=>n+keys.filter(([k])=>b.featureFlags?.[k]===false).length,0);
  if($('ffBusinessCount'))$('ffBusinessCount').textContent=(rows||[]).length;
  if($('ffDisabledCount'))$('ffDisabledCount').textContent=disabled;
  host.innerHTML=matches.length?'<div class="row head" style="grid-template-columns:minmax(170px,1.5fr) repeat(8,minmax(68px,.55fr));min-width:900px"><div>Business / Plan</div>'+keys.map(([,label])=>'<div>'+label+'</div>').join('')+'</div>'+matches.map(b=>'<div class="row" style="grid-template-columns:minmax(170px,1.5fr) repeat(8,minmax(68px,.55fr));min-width:900px"><div><button class="smallbtn" data-action="view-business" data-business-id="'+esc(b.id)+'">'+esc(b.name||'Unnamed business')+'</button><div class="sub">'+esc(b.ownerName||b.ownerEmail||'Owner not assigned')+' · '+esc(b.subscription?.plan||'No plan')+'</div></div>'+keys.map(([key,label])=>{const hasOverride=Object.prototype.hasOwnProperty.call(b.featureFlags||{},key);const on=b.featureFlags?.[key]!==false;const state=hasOverride?(on?'on':'off'):'inherit';const stateLabel=hasOverride?(on?'enabled':'disabled'):'using plan default';return '<div><button type="button" class="admin-feature-toggle ff-switch '+state+'" aria-label="'+esc(label)+' '+stateLabel+' for '+esc(b.name)+'" title="'+(hasOverride?(on?'Explicitly enabled':'Explicitly disabled'):'No business override — plan entitlement applies')+'" data-ff-toggle="'+key+'" data-business-id="'+esc(b.id)+'" data-enabled="'+(on?'true':'false')+'"><span class="ff-switch-state">'+(hasOverride?(on?'ON':'OFF'):'PLAN')+'</span></button></div>'}).join('')+'</div>').join(''):'<div class="empty">No businesses match these filters.</div>';
 }
 function updateFeatureFlag(key,id,button){
  if(!ADMIN_FEATURE_KEYS.includes(key)||!id||!button)return;
  const enabled=button.dataset.enabled!=='true';
  openBusinessActionModal((enabled?'Enable ':'Disable ')+key,'<div class="plan-delete-notice"><strong>'+(enabled?'Enable ':'Disable ')+esc(key)+' for this business?</strong><p>This changes only this business-specific feature override. Other businesses and plan defaults are unchanged.</p></div><div id="businessActionMessage" class="plan-modal-message" role="status"></div><div class="plan-modal-actions"><button class="smallbtn" data-business-action-close>Cancel</button><button class="smallbtn primary" data-feature-flag-confirm="'+esc(id)+'" data-feature="'+esc(key)+'" data-enabled="'+String(enabled)+'">Confirm</button></div>');
 }
 async function confirmFeatureFlag(key,id,enabled,button){
  button.disabled=true;button.textContent='Saving…';
  try{const d=await api('/admin/businesses/'+encodeURIComponent(id)+'/features',{method:'POST',body:JSON.stringify({feature:key,enabled})});const b=(rows||[]).find(x=>x.id===id);if(b)b.featureFlags={...(b.featureFlags||{}),[key]:Boolean(d.enabled)};closeBusinessActionModal();renderFeatureFlags()}
  catch(e){businessActionMessage('Unable to update feature: '+e.message,true);button.disabled=false;button.textContent='Confirm'}
 }
 document.addEventListener('input',e=>{if(e.target?.id==='ffSearch')renderFeatureFlags()});
 document.addEventListener('change',e=>{if(e.target?.id==='ffPlanFilter')renderFeatureFlags()});
 document.addEventListener('click',e=>{
  const planEdit=e.target.closest?.('[data-plan-edit]');if(planEdit){e.preventDefault();editPlan(planEdit.dataset.planEdit);return}
  const planDelete=e.target.closest?.('[data-plan-delete]');if(planDelete){e.preventDefault();deletePlan(planDelete.dataset.planDelete,planDelete.dataset.planName||'this plan');return}
  if(e.target.closest?.('[data-plan-modal-close]')){e.preventDefault();closePlanModal();return}
  const planSave=e.target.closest?.('[data-plan-save]');if(planSave){e.preventDefault();savePlanChanges(planSave.dataset.planSave,planSave);return}
  const planDeleteConfirm=e.target.closest?.('[data-plan-delete-confirm]');if(planDeleteConfirm){e.preventDefault();confirmDeletePlan(planDeleteConfirm.dataset.planDeleteConfirm,planDeleteConfirm);return}
  if(e.target?.id==='metricModal'&&e.target.classList.contains('plan-modal-active')){closePlanModal();return}
  const planToggle=e.target.closest?.('[data-plan-feature]');if(planToggle){e.preventDefault();const next=planToggle.dataset.enabled!=='true';planToggle.dataset.enabled=next?'true':'false';planToggle.classList.toggle('on',next);planToggle.classList.toggle('off',!next);planToggle.textContent=next?'ON':'OFF';return}
  const savePlan=e.target.closest?.('[data-save-plan-features]');if(savePlan){e.preventDefault();savePlanFeatureDefaults(savePlan.dataset.savePlanFeatures,savePlan);return}
  const toggle=e.target.closest?.('[data-ff-toggle]');
  if(toggle){e.preventDefault();updateFeatureFlag(toggle.dataset.ffToggle,toggle.dataset.businessId,toggle);return}
  if(e.target?.id==='ffRefresh'){loadBusinesses().then(renderFeatureFlags).catch(err=>{if($('ffRows'))$('ffRows').innerHTML='<div class="empty">'+esc(err.message)+'</div>'});return}
  const view=e.target.closest?.('[data-action="view-business"]');
  if(view&&view.closest('#ffRows')){e.preventDefault();openBusiness(view.dataset.businessId)}
 });
 function closeMetricPanel(){const m=$('metricModal');if(m){m.classList.remove('plan-modal-active');m.classList.add('hidden')}}
 function openAdminCardSummary(title,lines,notice){const modal=$('metricModal'),heading=$('metricModalTitle'),body=$('metricModalBody');if(!modal||!heading||!body)return;heading.textContent=title;body.innerHTML='<div class="detail">'+lines.map(([label,value])=>'<div class="kv"><b>'+esc(label)+'</b>'+esc(value??'—')+'</div>').join('')+'</div><div class="notice" style="margin-top:12px">'+esc(notice)+'</div>';modal.classList.remove('hidden')}
 function runAdminMetricCard(key){
  const scroll=id=>$(id)?.scrollIntoView({behavior:'smooth',block:'center'});
  if(key.startsWith('google-')){const mode=key.slice(7);if(mode==='accounts')googleConnectionFilter='ACCOUNTS';else if(mode==='connections')googleConnectionFilter='ALL';else googleSyncFilter=mode==='failed'?'FAILED':'ALL';document.querySelectorAll('#google [data-admin-card^="google-"]').forEach(card=>{const selected=card.dataset.adminCard===key;card.classList.toggle('is-metric-selected',selected);card.setAttribute('aria-pressed',selected?'true':'false')});if(mode==='failed'||mode==='syncs'){renderGoogleSync();$('googleSyncRows')?.scrollIntoView({behavior:'smooth',block:'center'})}else{$('googleConnectionRows')?.scrollIntoView({behavior:'smooth',block:'center'})}return}
  if(key.startsWith('users-')){const mode=key.slice(6);document.querySelectorAll('#users [data-admin-card^="users-"]').forEach(card=>{const selected=card.dataset.adminCard===key;card.classList.toggle('is-metric-selected',selected);card.setAttribute('aria-pressed',selected?'true':'false')});if($('userSearch'))$('userSearch').value='';if($('userRole'))$('userRole').value=mode==='owners'?'OWNER':'';if($('userBusiness'))$('userBusiness').value=mode==='admins'?'platform':mode==='memberships'?'business':'';renderUsers();scroll('userRows');return}
  if(key==='flags-controls'){window.__ffOnlyDisabled=false;scroll('ffRows');return}
  if(key==='flags-businesses'||key==='flags-disabled'){window.__ffOnlyDisabled=key==='flags-disabled';if($('ffSearch'))$('ffSearch').value='';if($('ffPlanFilter'))$('ffPlanFilter').value='';renderFeatureFlags();scroll('ffRows');return}
  if(key.startsWith('ai-')){const mode=key==='ai-pending'?'PENDING':key==='ai-published'?'PUBLISHED':key==='ai-generated'?'GENERATED':'ALL';document.querySelectorAll('#ai [data-admin-card^="ai-"]').forEach(card=>{const selected=card.dataset.adminCard===key;card.classList.toggle('is-metric-selected',selected);card.setAttribute('aria-pressed',selected?'true':'false')});if(key==='ai-provider'){scroll('aiTokenStatus');return}window.__aiUsageFilter=mode;renderAiUsageRows(mode);scroll('aiBusinessRows');return}
  if(key==='webhooks-events'){scroll('webhookEvents');return}
  if(key==='webhooks-endpoint'||key==='webhooks-gateway'){scroll('webhookUrl');return}
  if(key==='webhooks-retries'){document.querySelectorAll('#webhookDeliveries [data-webhook-status]').forEach(row=>row.style.display=row.dataset.webhookStatus==='FAILED'?'':'none');scroll('webhookDeliveries');return}
  if(key.startsWith('reviews-')){const failed=key==='reviews-failed';openAdminCardSummary('Reviews & AI Pipeline', [['Total reviews',$('reviewCount')?.textContent],['Approved',$('reviewApproved')?.textContent],['Published',$('reviewPublished')?.textContent],['Failed',$('reviewFailed')?.textContent]],failed?'Failed reply count is based on the existing review status endpoint. This Admin section exposes summary counts only; it does not provide individual review records here.':'These are the verified summary counts returned by the existing review status endpoint. Individual review records are not exposed in this Admin section.');return}
  if(key.startsWith('orders-')){openAdminCardSummary('Platform Orders · Read-only summary', [['Total orders',$('orderCount')?.textContent],['Pending orders',$('orderPending')?.textContent],['Paid orders',$('orderPaid')?.textContent],['Order value',$('orderValue')?.textContent]],'This Admin dashboard provides platform-wide order totals only. Individual customer orders remain managed by business owners in their existing dashboard; no order records or controls are exposed here.');return}
 }
 document.addEventListener('click',e=>{const card=e.target.closest?.('[data-admin-card]');if(!card)return;e.preventDefault();runAdminMetricCard(card.dataset.adminCard)});
 document.addEventListener('keydown',e=>{if(e.key!=='Enter'&&e.key!==' ')return;const card=e.target.closest?.('[data-admin-card]');if(!card)return;e.preventDefault();runAdminMetricCard(card.dataset.adminCard)});

async function openMetricPanel(kind){
 const m=$('metricModal'),title=$('metricModalTitle'),body=$('metricModalBody');
 if(!m)return;
 m.classList.remove('hidden');
 title.textContent=kind==='trials'?'7-Day Trial Businesses':kind==='pending'?'Pending Plan Requests':'Active Subscriptions';
 body.innerHTML='<div class="empty">Loading verified data…</div>';
 try{
  if(kind==='trials'){
   const d=await api('/admin/trials');
   body.innerHTML=d.trials.length?'<div class="table"><div class="row head" style="grid-template-columns:1.5fr 1fr 1fr 1fr 1fr 120px;min-width:900px"><div>Business</div><div>Owner</div><div>Plan</div><div>Trial Ends</div><div>Days Left</div><div>Action</div></div>'+d.trials.map(x=>'<div class="row" style="grid-template-columns:1.5fr 1fr 1fr 1fr 1fr 120px;min-width:900px"><div><div class="name">'+esc(x.businessName)+'</div><div class="sub">'+esc(x.businessType||'')+' · '+(x.isOpen?'OPEN':'CLOSED')+'</div></div><div>'+esc(x.ownerName||'No owner')+'<div class="sub">'+esc(x.ownerEmail||'')+'</div></div><div>'+esc(x.plan||'—')+'<div class="sub">'+esc(x.billingInterval||'')+'</div></div><div>'+date(x.trialEndsAt)+'</div><div><span class="pill '+(x.daysRemaining>2?'good':'warn')+'">'+x.daysRemaining+' day'+(x.daysRemaining===1?'':'s')+' left</span></div><div><button class="smallbtn" data-action="view-business" data-business-id="'+esc(x.businessId)+'" class="payout-action-business">View Business</button>'+(x.ownerEmail?'<a class="smallbtn" href="mailto:'+esc(x.ownerEmail)+'" style="margin-left:4px">Email</a>':'')+'</div></div>').join('')+'</div>':'<div class="empty">No businesses are currently on a 7-day trial.</div>';
  }else if(kind==='pending'){
   const d=await api('/admin/pending-plan-requests');
   body.innerHTML=d.requests.length?'<div class="table"><div class="row head" style="grid-template-columns:1.4fr 1fr 1fr 90px 90px 190px;min-width:980px"><div>Business</div><div>Owner</div><div>Requested Plan</div><div>Price</div><div>Requested</div><div>Actions</div></div>'+d.requests.map(x=>'<div class="row" style="grid-template-columns:1.4fr 1fr 1fr 90px 90px 190px;min-width:980px"><div><div class="name">'+esc(x.businessName)+'</div><div class="sub">'+esc(x.businessType||'')+'</div></div><div>'+esc(x.ownerName||x.requesterName||'No owner')+'<div class="sub">'+esc(x.ownerEmail||x.requesterEmail||'')+'</div></div><div>'+esc(x.planName||x.planCode||'—')+'<div class="sub">'+esc(x.billingInterval||'')+'</div></div><div>'+money(x.price)+'</div><div>'+date(x.createdAt)+'</div><div><button class="smallbtn" data-action="view-business" data-business-id="'+esc(x.businessId)+'">View Business</button><button class="smallbtn" data-action="approve-subscription" data-request-id="'+esc(x.id)+'" style="margin-left:4px">Approve</button>'+(x.contact?'<a class="smallbtn" href="tel:'+esc(x.contact)+'" style="margin-left:4px">🤙 Call</a>':'')+'</div></div>').join('')+'</div>':'<div class="empty">No pending plan requests.</div>';
  }else{
   const d=await api('/admin/active-subscriptions');
   body.innerHTML=d.subscriptions.length?'<div class="table"><div class="row head" style="grid-template-columns:1.4fr 1fr 1fr 90px 110px 170px;min-width:980px"><div>Business</div><div>Owner</div><div>Plan</div><div>Price</div><div>Days Left</div><div>Actions</div></div>'+d.subscriptions.map(x=>'<div class="row" style="grid-template-columns:1.4fr 1fr 1fr 90px 110px 170px;min-width:980px"><div><div class="name">'+esc(x.businessName)+'</div><div class="sub">'+esc(x.businessType||'')+' · '+(x.isOpen?'OPEN':'CLOSED')+'</div></div><div>'+esc(x.ownerName||'No owner')+'<div class="sub">'+esc(x.ownerEmail||'')+'</div></div><div>'+esc(x.plan||'—')+'<div class="sub">'+esc(x.billingInterval||'')+'</div></div><div>'+money(x.monthlyPrice)+'</div><div><span class="pill '+(x.daysRemaining>7?'good':x.daysRemaining>2?'warn':'bad')+'">'+x.daysRemaining+' day'+(x.daysRemaining===1?'':'s')+' left</span><div class="sub">Ends '+date(x.currentPeriodEnd)+'</div></div><div><button class="smallbtn" data-action="view-business" data-business-id="'+esc(x.businessId)+'">View Business</button>'+(x.ownerEmail?'<a class="smallbtn" href="mailto:'+esc(x.ownerEmail)+'" style="margin-left:4px">Email</a>':'')+'</div></div>').join('')+'</div>':'<div class="empty">No active subscriptions found.</div>';
  } }catch(e){body.innerHTML='<div class="card danger"><b>Unable to load details</b><div class="sub">'+esc(e.message)+'</div></div>'}
}
async function approvePlanRequest(id,button){
 if(!id)return;
 if(!confirm('Approve this subscription and start its paid billing period now?'))return;
 const old=button?.textContent;
 if(button){button.disabled=true;button.textContent='Approving…';}
 try{
  await api('/admin/pending-plan-requests/'+encodeURIComponent(id)+'/approve',{method:'POST',body:JSON.stringify({})});
  alert('Subscription approved successfully.');
  await openMetricPanel('pending');
  await loadBusinesses();
  if($('payouts')&&!$('payouts').classList.contains('hidden'))await loadPayoutLedger();
 }catch(e){
  alert('Unable to approve subscription: '+e.message);
  if(button){button.disabled=false;button.textContent=old||'Approve';}
 }
}
async function loadAnalyticsUsers(){const d=await api('/admin/users');users=d.users||[];const q=($('globalSearch')?.value||'').toLowerCase();if($('anUsers'))$('anUsers').textContent=users.length;return users.filter(u=>!q||[u.name,u.email,u.role].join(' ').toLowerCase().includes(q))}
 async function saveCustomQuote(id){const name=$('cprPlanName')?.value.trim();const billing=$('cprBilling')?.value;const price=Number($('cprPrice')?.value);const details=$('cprDetails')?.value.trim();if(!name||!['MONTH','YEAR'].includes(billing)||!Number.isFinite(price)||price<0){alert('Enter a valid custom plan name, billing period and price.');return}try{await api('/admin/custom-plan-requests/'+encodeURIComponent(id)+'/quote',{method:'POST',body:JSON.stringify({planName:name,billingInterval:billing,price,customDetails:details})});alert('Custom quotation saved.');await loadCustomPlanRequests()}catch(e){alert('Unable to save quotation: '+e.message)}}
async function approveCustomPlan(id,button){if(!confirm('Approve this custom plan and activate it after the current trial?'))return;if(button){button.disabled=true;button.textContent='Approving…'}try{await api('/admin/pending-plan-requests/'+encodeURIComponent(id)+'/approve',{method:'POST',body:JSON.stringify({})});alert('Custom plan approved and activated.');await loadCustomPlanRequests();await loadBusinesses()}catch(e){alert('Unable to approve custom plan: '+e.message);if(button){button.disabled=false;button.textContent='Approve & Activate'}}}
async function updateCustomPaymentStatus(id){const status=$('cprPaymentStatus')?.value;if(!['PENDING','PAID','FAILED','EXPIRED'].includes(status))return alert('Select a valid payment status.');try{await api('/admin/plan-requests/'+encodeURIComponent(id)+'/payment-status',{method:'POST',body:JSON.stringify({paymentStatus:status})});alert('Custom plan payment status updated.');await loadCustomPlanRequests()}catch(e){alert('Unable to update payment status: '+e.message)}}
async function rejectCustomPlan(id,button){const reason=prompt('Reason for rejecting this custom plan request:');if(reason===null)return;if(!reason.trim())return alert('Please enter a rejection reason.');if(button){button.disabled=true;button.textContent='Rejecting…'}try{await api('/admin/pending-plan-requests/'+encodeURIComponent(id)+'/reject',{method:'POST',body:JSON.stringify({reason:reason.trim()})});alert('Custom plan request rejected.');await loadCustomPlanRequests()}catch(e){alert('Unable to reject custom plan: '+e.message);if(button){button.disabled=false;button.textContent='Reject'}}}
async function loadCustomPlanRequests(){const host=$('cprRows');if(!host)return;try{const d=await api('/admin/custom-plan-requests');const a=d.requests||[];window.__cpr=a;$('cprAll').textContent=a.length;$('cprPending').textContent=a.filter(x=>String(x.status||'PENDING').toUpperCase()==='PENDING').length;$('cprApproved').textContent=a.filter(x=>String(x.status||'').toUpperCase()==='APPROVED').length;$('cprRejected').textContent=a.filter(x=>String(x.status||'').toUpperCase()==='REJECTED').length;renderCustomPlanRequests()}catch(e){host.innerHTML='<div class="empty">'+esc(e.message)+'</div>'}}
function renderCustomPlanRequests(){const a=window.__cpr||[],q=($('cprSearch')?.value||'').toLowerCase(),filter=window.__cprFilter||'ALL',rows=a.filter(x=>{const text=[x.businessName,x.ownerName,x.planName,x.planCode].join(' ').toLowerCase();const status=String(x.status||'PENDING').toUpperCase();return(!q||text.includes(q))&&(filter==='ALL'||status===filter)});$('cprRows').innerHTML=rows.length?rows.map((x,i)=>'<div class="row cpr-row" data-cpr="'+i+'" style="cursor:pointer"><div><div class="name">'+esc(x.businessName||'Business')+'</div><div class="sub">'+esc(x.ownerName||x.requesterName||'')+'</div></div><div>'+esc(x.planName||x.planCode||'—')+'</div><div>'+esc(x.billingInterval||'Monthly')+'</div><div>'+money(x.price)+'</div><div>'+statusPill(x.status||'PENDING')+'</div><div>'+date(x.createdAt)+'</div></div>').join(''):'<div class="empty">No requests found for this filter.</div>';document.querySelectorAll('.cpr-filter-card').forEach(el=>el.classList.toggle('cpr-filter-active',el.dataset.cprFilter===filter));if(rows[0])inspectCustomPlan(rows[0])}
function inspectCustomPlan(x){$('cprRef').textContent='Request '+String(x.id||'').slice(-8);const payment=String(x.paymentStatus||'PENDING').toUpperCase();$('cprInspector').innerHTML='<div class="name">'+esc(x.businessName||'Business')+'</div><div class="sub">'+esc(x.ownerName||x.requesterName||'')+' · '+esc(x.ownerEmail||x.requesterEmail||'')+'</div><div class="section"><div class="row" style="grid-template-columns:1fr 1fr;min-width:0;padding:8px 0"><div>Requested Plan</div><div>'+esc(x.planName||x.planCode||'—')+'</div></div><div class="row" style="grid-template-columns:1fr 1fr;min-width:0;padding:8px 0"><div>Billing Period</div><div>'+esc(x.billingInterval||'Monthly')+'</div></div><div class="row" style="grid-template-columns:1fr 1fr;min-width:0;padding:8px 0"><div>Quoted Amount</div><div>'+money(x.price)+'</div></div><div class="row" style="grid-template-columns:1fr 1fr;min-width:0;padding:8px 0"><div>Submitted</div><div>'+date(x.createdAt)+'</div></div><div class="row" style="grid-template-columns:1fr 1fr;min-width:0;padding:8px 0"><div>Status</div><div>'+statusPill(x.status||'PENDING')+'</div></div><div class="row" style="grid-template-columns:1fr 1fr;min-width:0;padding:8px 0"><div>Payment Status</div><div>'+statusPill(payment==='MANUAL'?'PENDING':payment)+'</div></div></div><div class="sub" style="margin-top:10px"><b>Requirements</b><div style="margin-top:5px">'+esc(x.customDetails||'No custom requirements provided.')+'</div></div>'+(String(x.status||'').toUpperCase()==='PENDING'?'<div style="margin-top:12px;display:grid;gap:8px"><input id="cprPlanName" class="input" value="'+esc(x.planName||'Custom Plan / Enterprise')+'" placeholder="Custom plan name"><select id="cprBilling" class="select"><option value="MONTH" '+(x.billingInterval==='MONTH'?'selected':'')+'>Monthly</option><option value="YEAR" '+(x.billingInterval==='YEAR'?'selected':'')+'>Yearly</option></select><input id="cprPrice" class="input" type="number" min="0" step="1" value="'+Number(x.price||0)+'" placeholder="Quoted price"><textarea id="cprDetails" class="input" rows="3" maxlength="1500" placeholder="Quotation / custom requirements">'+esc(x.customDetails||'')+'</textarea><label class="sub" style="font-weight:700">Payment status</label><select id="cprPaymentStatus" class="select"><option value="PENDING" '+(payment==='PENDING'||payment==='MANUAL'?'selected':'')+'>Pending</option><option value="PAID" '+(payment==='PAID'?'selected':'')+'>Paid</option><option value="FAILED" '+(payment==='FAILED'?'selected':'')+'>Failed</option><option value="EXPIRED" '+(payment==='EXPIRED'?'selected':'')+'>Expired</option></select><div><button class="smallbtn" data-action="save-custom-quote" data-request-id="'+esc(x.id)+'">Save Quote</button><button class="smallbtn" data-action="update-custom-payment" data-request-id="'+esc(x.id)+'" style="margin-left:5px">Update Payment</button><button class="smallbtn admin-approve" data-action="approve-custom-plan" data-request-id="'+esc(x.id)+'" style="margin-left:5px">Approve & Activate</button><button class="smallbtn admin-reject" data-action="reject-custom-plan" data-request-id="'+esc(x.id)+'" style="margin-left:5px">Reject</button></div></div>':'')}
function openPlanModal(title,html){const modal=$('metricModal'),heading=$('metricModalTitle'),body=$('metricModalBody');if(!modal||!heading||!body)return;heading.textContent=title;body.innerHTML=html;modal.classList.add('plan-modal-active');modal.classList.remove('hidden');}
function closePlanModal(){const modal=$('metricModal');if(modal){modal.classList.remove('plan-modal-active');modal.classList.add('hidden')}}
async function editPlan(id){try{const d=await api('/admin/plans');const p=(d.plans||[]).find(x=>x.id===id);if(!p){openPlanModal('Edit subscription plan','<div class="notice bad">Plan not found. Refresh the page and try again.</div><div class="plan-modal-actions"><button class="smallbtn" data-plan-modal-close>Close</button></div>');return}openPlanModal('Edit subscription plan',
'<div class="plan-form-grid">'+
'<label class="plan-field"><span>Plan name</span><input class="input" id="planEditName" maxlength="100" value="'+esc(p.name)+'" required></label>'+
'<label class="plan-field"><span>Plan price (INR)</span><input class="input" id="planEditPrice" type="number" min="0" step="0.01" value="'+Number(p.price||0)+'" required></label>'+
'<label class="plan-field"><span>Billing period</span><select class="select" id="planEditInterval"><option value="MONTH" '+(p.billingInterval==='MONTH'?'selected':'')+'>Monthly</option><option value="YEAR" '+(p.billingInterval==='YEAR'?'selected':'')+'>Yearly</option></select></label>'+
'<label class="plan-field"><span>Availability</span><select class="select" id="planEditActive"><option value="true" '+(p.active?'selected':'')+'>Active — available for new subscriptions</option><option value="false" '+(!p.active?'selected':'')+'>Inactive — hidden from new subscriptions</option></select></label>'+
'<label class="plan-field plan-field-wide"><span>Description</span><textarea class="input" id="planEditDescription" rows="3" maxlength="1000" placeholder="Optional plan description">'+esc(p.description||'')+'</textarea></label></div>'+
'<div class="sub plan-modal-hint">Plan code and existing subscription history will remain unchanged.</div><div id="planEditMessage" class="plan-modal-message" role="status"></div><div class="plan-modal-actions"><button class="smallbtn" data-plan-modal-close>Cancel</button><button class="smallbtn primary" data-plan-save="'+esc(id)+'">Save changes</button></div>');}catch(e){openPlanModal('Edit subscription plan','<div class="notice bad">'+esc(e.message||'Unable to load plan.')+'</div><div class="plan-modal-actions"><button class="smallbtn" data-plan-modal-close>Close</button></div>')}}
async function savePlanChanges(id,button){const name=$('planEditName')?.value.trim(),price=Number($('planEditPrice')?.value),billingInterval=$('planEditInterval')?.value,description=$('planEditDescription')?.value||'',active=$('planEditActive')?.value==='true',message=$('planEditMessage');if(!name||!Number.isFinite(price)||price<0||!['MONTH','YEAR'].includes(billingInterval)){if(message)message.textContent='Enter a valid plan name, non-negative price and billing period.';return}button.disabled=true;button.textContent='Saving…';if(message)message.textContent='';try{await api('/admin/plans/'+encodeURIComponent(id),{method:'PATCH',body:JSON.stringify({name,price,billingInterval,description,active})});if(message)message.textContent='Plan updated successfully.';await loadPlans();closePlanModal()}catch(e){if(message)message.textContent=e.message||'Unable to update plan.';button.disabled=false;button.textContent='Save changes'}}
function deletePlan(id,name){openPlanModal('Deactivate subscription plan','<div class="plan-delete-notice"><strong>Deactivate '+esc(name)+'?</strong><p>This plan will no longer be offered to new subscribers. Existing subscriptions, payment records and history will be preserved.</p></div><div id="planDeleteMessage" class="plan-modal-message" role="status"></div><div class="plan-modal-actions"><button class="smallbtn" data-plan-modal-close>Cancel</button><button class="smallbtn admin-reject" data-plan-delete-confirm="'+esc(id)+'">Deactivate plan</button></div>')}
async function confirmDeletePlan(id,button){const message=$('planDeleteMessage');button.disabled=true;button.textContent='Deactivating…';try{await api('/admin/plans/'+encodeURIComponent(id)+'/delete',{method:'POST',body:JSON.stringify({})});if(message)message.textContent='Plan deactivated. Historical records are preserved.';await loadPlans();closePlanModal()}catch(e){if(message)message.textContent=e.message||'Unable to deactivate plan.';button.disabled=false;button.textContent='Deactivate plan'}}
async function loadPlans(){const d=await api('/admin/plans');$('planCount').textContent=d.plans.length;$('planActive').textContent=d.plans.filter(x=>x.active).length;$('planPending').textContent=d.pending;$('planRows').innerHTML=d.plans.map(p=>'<div class="row"><div><div class="name">'+esc(p.name)+'</div><div class="sub">'+esc(p.code)+'</div></div><div>'+money(p.price)+'</div><div>'+esc(p.billingInterval)+'</div><div>'+statusPill(p.active?'ACTIVE':'INACTIVE')+'</div><div><button class="smallbtn" data-plan-edit="'+esc(p.id)+'">Edit</button><button class="smallbtn admin-reject" data-plan-delete="'+esc(p.id)+'" data-plan-name="'+esc(p.name)+'" style="margin-left:5px">Delete</button></div></div>').join('')||'<div class="empty">No plans.</div>'}
 async function loadUnpaidBills(){
  const d=await api('/admin/unpaid-bills');
  const bills=d.bills||[];
  $('unpaidBillSummary').textContent=bills.length+' bill'+(bills.length===1?'':'s')+' · '+money(d.totalAmount||0)+' outstanding';
  $('unpaidBillRows').innerHTML=bills.length?bills.map(x=>'<div class="row" style="grid-template-columns:1.4fr 1.1fr 1.1fr 90px 100px 100px 95px 110px;min-width:1050px"><div><div class="name">'+esc(x.businessName)+'</div><div class="sub">'+esc(x.businessType||'')+'</div></div><div>'+esc(x.ownerName||'No owner')+'<div class="sub">'+esc(x.ownerEmail||'')+'</div></div><div>'+esc(x.planName||x.planCode||'—')+'<div class="sub">'+esc(x.billingInterval||'')+'</div></div><div>'+money(x.price)+'</div><div>'+statusPill(x.paymentStatus)+'</div><div>'+statusPill(x.status)+'</div><div>'+date(x.createdAt)+'</div><div><button class="admin-paid" data-action="mark-subscription-paid" data-request-id="'+esc(x.id)+'"><span class="btn-icon">✓</span><span>Mark Paid</span></button><button class="smallbtn" data-action="view-business" data-business-id="'+esc(x.businessId)+'" style="margin-left:4px">View</button></div></div>').join(''):'<div class="empty">No unpaid subscription bills.</div>';
 }
 async function loadAnalytics(){
  const d=await api('/admin/analytics');
  $('anBiz').textContent=d.businesses??0;
  $('anActive').textContent=d.activeSubscriptions??0;
  $('anTrials').textContent=d.trialSubscriptions??0;
  $('anPending').textContent=d.pendingRequests??0;
  $('anOrderRevenue').textContent=money(d.paidOrderRevenue??0);
  $('anSubscriptionRevenue').textContent=money(d.paidSubscriptionRevenue??0);
  $('anThisMonthRevenue').textContent=money(d.thisMonthRevenue??0);
  $('anThisYearRevenue').textContent=money(d.thisYearRevenue??0);
  $('anRevenue').textContent=money(d.totalRevenue??0);
  $('anSubscriptionOverallRevenue').textContent=money(d.paidSubscriptionRevenue??0);
  $('anSubscriptionWeekRevenue').textContent=money(d.thisWeekSubscriptionRevenue??0);
  $('anSubscriptionMonthRevenue').textContent=money(d.thisMonthSubscriptionRevenue??0);
  $('anSubscriptionYearRevenue').textContent=money(d.thisYearSubscriptionRevenue??0);
  $('anMonthlyRevenue').textContent=money(d.monthlyRevenue??0);
  $('anYearlyRevenue').textContent=money(d.yearlyRevenue??0);
  $('anPaidOrders').textContent=d.paidOrders??0;
  const total=Number(d.businesses)||1;
  $('activeBar').style.width=Math.min(100,(Number(d.activeSubscriptions||0)/total)*100)+'%';
  $('trialBar').style.width=Math.min(100,(Number(d.trialSubscriptions||0)/total)*100)+'%';
  $('pendingBar').style.width=Math.min(100,(Number(d.pendingRequests||0)/total)*100)+'%';
  const plans=d.byPlan||[];
  const max=Math.max(1,...plans.map(x=>Number(x.revenue||0)));
  $('anPlanRevenue').innerHTML=plans.length?plans.map(x=>'<div class="mix-row"><span>'+esc(x.plan)+'</span><div class="mix-bar"><span style="width:'+Math.round(Number(x.revenue||0)/max*100)+'%"></span></div><b>'+money(x.revenue||0)+'</b><div class="sub">'+x.count+' paid request'+(x.count===1?'':'s')+'</div></div>').join(''):'<div class="empty">No paid subscription revenue recorded yet.</div>';
 }
 async function loadOrders(){const d=await api('/admin/orders');const setText=(id,value)=>{const el=$(id);if(el)el.textContent=value};setText('orderCount',d.count);setText('orderPending',d.pending);setText('orderPaid',d.paid);setText('orderValue',money(d.value));setText('revValue',money(d.totalRevenue??0));setText('revMonth',money(d.thisMonthRevenue??0));setText('revYear',money(d.thisYearRevenue??0));setText('revOrderRevenue',money(d.paidOrderRevenue??0));setText('revSubscriptionRevenue',money(d.paidSubscriptionRevenue??d.subscriptionRevenue??0));setText('revPaid',d.paid);setText('revPending',d.pending);setText('anOrders',d.count)}
 async function loadReviews(){const d=await api('/admin/reviews');$('reviewCount').textContent=d.count;$('reviewApproved').textContent=d.approved;$('reviewPublished').textContent=d.published;$('reviewFailed').textContent=d.failed;$('reviewFailed2').textContent=d.failed;$('anReviews').textContent=d.count}
 async function loadIntegrations(){const d=await api('/admin/integrations');$('googleCount').textContent=d.google;$('googleAccounts').textContent=d.googleAccounts;$('waCount').textContent=d.whatsapp;$('waConnected').textContent=d.whatsappConnected;$('ovGoogle').textContent=d.google;$('ovWhatsApp').textContent=d.whatsappConnected}
 let googleSyncData=null,googleSyncFilter='ALL',googleConnectionFilter='ALL';
 function googleDate(value){if(!value)return 'Not recorded';const d=new Date(value);return Number.isNaN(d.getTime())?'Not recorded':d.toLocaleString('en-IN')}
 function renderGoogleSync(){
  const data=googleSyncData||{},connections=data.connections||[],logs=data.syncLogs||[];
  const visibleConnections=googleConnectionFilter==='ACCOUNTS'?connections.filter(x=>Boolean(x.googleAccountId)):connections;
  const filtered=logs.filter(x=>googleSyncFilter==='FAILED'?String(x.status||'').toUpperCase()==='FAILED':googleSyncFilter==='SUCCESS'?String(x.status||'').toUpperCase()!=='FAILED':true);
  $('googleSyncFilterLabel').textContent=googleSyncFilter==='FAILED'?'Failed sync events':googleSyncFilter==='SUCCESS'?'Non-failed sync events':'Latest recorded events';
  $('googleConnectionRows').innerHTML=visibleConnections.length?'<div class="row head" style="grid-template-columns:1.4fr 1.2fr 1fr 1fr;min-width:720px"><div>Business / Owner</div><div>Google Account</div><div>Connection Updated</div><div>Token Expiry</div></div>'+visibleConnections.map(x=>'<div class="row" style="grid-template-columns:1.4fr 1.2fr 1fr 1fr;min-width:720px"><div><b>'+esc(x.businessName||'Business not linked')+'</b><div class="sub">'+esc(x.ownerName||x.ownerEmail||'Owner not available')+'</div></div><div>'+esc(x.googleAccountId||'Account ID not recorded')+'</div><div>'+esc(googleDate(x.updatedAt))+'</div><div>'+esc(googleDate(x.expiresAt))+'</div></div>').join(''):'<div class="empty">No Google connection records found.</div>';
  $('googleSyncRows').innerHTML=filtered.length?'<div class="row head" style="grid-template-columns:1.2fr 1fr .7fr .7fr 1.6fr;min-width:850px"><div>Business / Location</div><div>Time</div><div>Status</div><div>Imported / Updated</div><div>Error details</div></div>'+filtered.map(x=>'<div class="row" style="grid-template-columns:1.2fr 1fr .7fr .7fr 1.6fr;min-width:850px"><div><b>'+esc(x.businessName||'Business unavailable')+'</b><div class="sub">'+esc(x.locationName||'Location not specified')+'</div></div><div>'+esc(googleDate(x.createdAt))+'</div><div>'+esc(String(x.status||'UNKNOWN'))+'</div><div>'+Number(x.imported||0)+' / '+Number(x.updated||0)+'</div><div>'+esc(x.error||'No error recorded')+'</div></div>').join(''):'<div class="empty">No matching review-sync log records.</div>';
 }
 async function loadGoogleReviewSync(){
  const d=await api('/admin/google-review-sync');googleSyncData=d;
  $('googleCount').textContent=Number(d.googleConnections||0);$('googleAccounts').textContent=Number(d.googleAccounts||0);$('googleSyncCount').textContent=Number(d.syncCount||0);$('googleFailedCount').textContent=Number(d.failedSyncCount||0);
  const latest=d.latestSyncAt?googleDate(d.latestSyncAt):'No sync timestamp recorded';
  $('googleStatusNote').textContent='Connection records: '+Number(d.googleConnections||0)+' · Accounts with IDs: '+Number(d.googleAccounts||0)+' · Latest review sync: '+latest+'. These are stored records, not a live Google API health check.';
  renderGoogleSync();
 }
 async function loadPlatformSettings(){const message=$('platformSettingsMessage');try{const d=await api('/admin/platform-settings');$('platformSettingName').value=d.settings?.platformName||'reputetechs.in';$('platformSettingTagline').value=d.settings?.platformTagline||'';$('platformSettingName').disabled=!d.canEdit;$('platformSettingTagline').disabled=!d.canEdit;$('platformSettingsSave').disabled=!d.canEdit;message.textContent=d.canEdit?'Saved values loaded. You can edit and save these platform identity fields.':'Saved values loaded. Only a Super Admin can change them.';const integrations=await api('/admin/integrations');$('settingsGoogleStatus').textContent=Number(integrations.googleAccounts||0)+' Google accounts · '+Number(integrations.google||0)+' connections';$('settingsWhatsAppStatus').textContent=Number(integrations.whatsappConnected||0)+' connected · '+Number(integrations.whatsapp||0)+' total connections'}catch(e){message.textContent='Unable to load settings: '+e.message;$('settingsGoogleStatus').textContent='Status unavailable';$('settingsWhatsAppStatus').textContent='Status unavailable'}}
 $('platformSettingsReload')?.addEventListener('click',()=>loadPlatformSettings());
 $('platformSettingsSave')?.addEventListener('click',async()=>{const b=$('platformSettingsSave'),m=$('platformSettingsMessage');b.disabled=true;m.textContent='Saving…';try{const d=await api('/admin/platform-settings',{method:'POST',body:JSON.stringify({platformName:$('platformSettingName').value,platformTagline:$('platformSettingTagline').value})});m.textContent=d.message||'Platform settings saved.';await loadPlatformSettings()}catch(e){m.textContent='Save failed: '+e.message}finally{b.disabled=false}});

 async function loadAiUsage(){const d=await api('/admin/ai-usage');$('aiRepliesGenerated').textContent=d.aiRepliesGenerated??0;$('aiPending').textContent=d.pendingApproval??0;$('aiPublished').textContent=d.publishedAiReplies??0;$('aiProviderMode').textContent=d.providerMode||'LOCAL';$('aiBusinessSummary').textContent=Number(d.businessCount||0)+' businesses · '+Number(d.reviewsProcessed||0)+' total reviews · includes businesses with zero AI replies';$('aiTokenStatus').textContent=d.tokenTelemetry||'Not available';$('aiErrors').textContent=Number(d.failedReplies||0)+' replies marked FAILED. Provider/API error details are not recorded here.';window.__aiUsageBusinesses=d.businesses||[];renderAiUsageRows(window.__aiUsageFilter||'ALL')}
 function renderAiUsageRows(filter='ALL'){const list=window.__aiUsageBusinesses||[];const filtered=list.filter(x=>filter==='PENDING'?Number(x.pending||0)>0:filter==='PUBLISHED'?Number(x.published||0)>0:filter==='GENERATED'?Number(x.aiReplies||0)>0:true);$('aiBusinessRows').innerHTML=filtered.map(x=>'<div class="row" data-ai-pending="'+Number(x.pending||0)+'" data-ai-published="'+Number(x.published||0)+'" data-ai-generated="'+Number(x.aiReplies||0)+'" style="grid-template-columns:1.5fr 1fr 1fr 1fr 1fr;min-width:760px"><div><div class="name">'+esc(x.businessName||'Unnamed business')+'</div><div class="sub">'+esc(x.businessId||'')+'</div></div><div>'+Number(x.reviewsProcessed||0)+'</div><div>'+Number(x.aiReplies||0)+'</div><div>'+Number(x.pending||0)+'</div><div>'+Number(x.published||0)+'</div></div>').join('')||'<div class="empty">No businesses match this AI usage filter.</div>';const note=$('aiBusinessSummary');if(note)note.textContent=Number(list.length||0)+' businesses · '+filtered.length+' shown'+(filter==='ALL'?' · includes businesses with zero AI replies':'');}
 let auditLogs=[],auditExpandedId=null;
 function applyAuditMetric(card){const type=card.dataset.auditCard||'ALL';window.__auditTodayOnly=type==='TODAY';if($('auditSearch'))$('auditSearch').value='';if($('auditCategory'))$('auditCategory').value=type==='SUBSCRIPTION'?'SUBSCRIPTION':type==='FEATURE'?'FEATURE':'';if($('auditPeriod'))$('auditPeriod').value='ALL';document.querySelectorAll('[data-audit-card]').forEach(x=>x.classList.toggle('is-metric-selected',x===card));renderAudit();$('auditRows')?.scrollIntoView({behavior:'smooth',block:'nearest'})}\n function auditCategory(x){const a=String(x.action||'').toUpperCase();if(a.includes('FEATURE')||a.includes('ENTITLEMENT')||a.includes('FLAG'))return 'FEATURE';if(a.includes('PLAN')||a.includes('SUBSCRIPTION')||a.includes('PAYMENT')||a.includes('REFUND'))return 'SUBSCRIPTION';if(a.includes('BUSINESS'))return 'BUSINESS';if(a.includes('USER')||a.includes('OWNER')||a.includes('ACCESS')||a.includes('PASSWORD')||a.includes('MEMBER'))return 'USER';if(a.includes('2FA')||a.includes('AUTH')||a.includes('SECURITY')||a.includes('SETTING'))return 'SECURITY';return 'OTHER'}
 function auditText(x){return [x.action,x.entity,x.actor,x.entityId,JSON.stringify(x.metadata||{})].filter(Boolean).join(' ').toLowerCase()}
 function auditFilteredLogs(){const q=String($('auditSearch')?.value||'').trim().toLowerCase(),cat=String($('auditCategory')?.value||''),period=String($('auditPeriod')?.value||'ALL'),now=new Date(),today=new Date(now.getFullYear(),now.getMonth(),now.getDate()).getTime(),cutoff=window.__auditTodayOnly?today:period==='24H'?now.getTime()-86400000:period==='7D'?now.getTime()-7*86400000:period==='30D'?now.getTime()-30*86400000:0;return auditLogs.filter(x=>{const time=new Date(x.createdAt||0).getTime();return (!q||auditText(x).includes(q))&&(!cat||auditCategory(x)===cat)&&(!cutoff||(Number.isFinite(time)&&time>=cutoff))})}
 function renderAudit(){const now=new Date(),today=new Date(now.getFullYear(),now.getMonth(),now.getDate()).getTime();$('auditTotal').textContent=auditLogs.length;$('auditToday').textContent=auditLogs.filter(x=>new Date(x.createdAt||0).getTime()>=today).length;$('auditSubscriptions').textContent=auditLogs.filter(x=>auditCategory(x)==='SUBSCRIPTION').length;$('auditFeatures').textContent=auditLogs.filter(x=>auditCategory(x)==='FEATURE').length;const filtered=auditFilteredLogs();$('auditResultCount').textContent='Showing '+filtered.length+' of '+auditLogs.length+' loaded events';$('auditRows').innerHTML=filtered.map((x,index)=>{const m=x.metadata&&typeof x.metadata==='object'?x.metadata:{},business=m.businessName||m.businessId||((x.entity==='Business')?x.entityId:'—'),key=String(x.id||x.createdAt+'-'+index),expanded=auditExpandedId===key,metadata=JSON.stringify(m,null,2)||'{}';return '<div class="row" style="grid-template-columns:1.3fr .85fr 1fr 1.3fr 130px 88px;min-width:1120px"><div><div class="name">'+esc(x.action||'Event')+'</div><div class="sub">'+esc(x.entity||'Platform')+(x.entityId?' · '+esc(x.entityId):'')+'</div></div><div><span class="pill audit-category">'+esc(auditCategory(x))+'</span></div><div>'+esc(x.actor||'System')+'</div><div>'+esc(business)+'</div><div>'+esc(new Date(x.createdAt).toLocaleString('en-IN',{dateStyle:'medium',timeStyle:'short'}))+'</div><div><button type="button" class="smallbtn audit-detail-toggle" data-audit-details="'+esc(key)+'">'+(expanded?'Hide':'Details')+'</button></div></div>'+(expanded?'<div class="audit-detail"><div class="audit-detail-item"><b>Full timestamp</b>'+esc(new Date(x.createdAt).toLocaleString('en-IN',{dateStyle:'full',timeStyle:'medium'}))+'</div><div class="audit-detail-item"><b>Actor</b>'+esc(x.actor||'System')+(x.actorUserId?'<div class="sub">User ID: '+esc(x.actorUserId)+'</div>':'')+'</div><div class="audit-detail-item"><b>Entity reference</b>'+esc(x.entity||'Platform')+' · '+esc(x.entityId||'—')+'</div><pre>'+esc(metadata)+'</pre></div>':'')}).join('')||'<div class="empty">No audit events match the current filters.</div>'}
 function exportAudit(){const records=auditFilteredLogs();if(!records.length){alert('There are no audit events to export for the current filters.');return}const headers=['Timestamp','Action','Category','Actor','Actor User ID','Entity','Entity ID','Metadata'];const rows=[headers,...records.map(x=>[x.createdAt||'',x.action||'',auditCategory(x),x.actor||'System',x.actorUserId||'',x.entity||'',x.entityId||'',JSON.stringify(x.metadata||{})])];const csv=rows.map(row=>row.map(value=>'"'+String(value??'').replace(/"/g,'""')+'"').join(',')).join('\\r\\n');const blob=new Blob(['\uFEFF',csv],{type:'text/csv;charset=utf-8;'}),url=URL.createObjectURL(blob),link=document.createElement('a');link.href=url;link.download='reputetechs-audit-logs-'+new Date().toISOString().slice(0,10)+'.csv';document.body.appendChild(link);link.click();link.remove();URL.revokeObjectURL(url)}
 async function loadAudit(){const d=await api('/admin/audit');auditLogs=d.logs||[];auditExpandedId=null;renderAudit()}
 async function loadWebhooks(){
  const d=await api('/admin/webhooks-event-bus');
  $('webhookEventCount').textContent=d.eventCount24h??0;$('webhookEndpointStatus').textContent=d.webhookConfigured?'CONFIGURED':'NOT CONFIGURED';$('webhookRetryQueue').textContent=d.retryQueue??0;$('webhookGateway').textContent=d.gateway?'ONLINE':'ERROR';$('webhookGateway').style.color=d.gateway?'var(--good)':'var(--bad)';
  $('webhookUrl').value=d.endpoint?.url||'';$('webhookSecret').value='';$('webhookConfigMessage').textContent=d.endpoint?.enabled?'Webhook endpoint is enabled and receiving new platform events.':'Configure a real HTTPS endpoint to receive Repute Tech events.';
  const deliveries=d.recentDeliveries||[];$('webhookDeliveries').innerHTML=deliveries.length?'<div class="row" style="grid-template-columns:1.3fr 1fr 70px 70px 1.5fr 150px;min-width:900px;font-weight:700"><div>Event</div><div>Status</div><div>Attempts</div><div>HTTP</div><div>Error</div><div>Time</div></div>'+deliveries.map(x=>'<div class="row" data-webhook-status="'+esc(x.status||'').toUpperCase()+'" style="grid-template-columns:1.3fr 1fr 70px 70px 1.5fr 150px;min-width:900px"><div><b>'+esc(x.eventType||'Event')+'</b></div><div>'+esc(x.status||'—')+'</div><div>'+Number(x.attempts||0)+'</div><div>'+esc(x.responseCode||'—')+'</div><div>'+esc(x.error||'—')+'</div><div>'+esc(x.createdAt?new Date(x.createdAt).toLocaleString('en-IN'):'—')+'</div></div>').join(''):'<div class="empty">No webhook deliveries yet.</div>';
  const events=d.recentEvents||[];$('webhookEvents').innerHTML=events.length?'<div class="row" style="grid-template-columns:1.35fr 1fr 1fr 150px;min-width:720px;font-weight:700"><div>Event</div><div>Entity</div><div>Actor</div><div>Time</div></div>'+events.map(x=>'<div class="row" data-webhook-event="'+esc(x.action||'')+'" style="grid-template-columns:1.35fr 1fr 1fr 150px"><div><b>'+esc(x.action||'Event')+'</b></div><div>'+esc(x.entity||'Platform')+(x.entityId?'<div class="sub">'+esc(x.entityId)+'</div>':'')+'</div><div>'+esc(x.actor||'System')+'</div><div>'+esc(x.createdAt?new Date(x.createdAt).toLocaleString('en-IN'):'—')+'</div></div>').join(''):'<div class="empty">No verified platform events recorded yet.</div>';
 } async function loadSystem(){const d=await api('/admin/system');$('ovDb').textContent=d.database?'ONLINE':'ERROR';$('ovDb').style.color=d.database?'var(--good)':'var(--bad)'}
 async function loadOverviewInsights(businessesReady){
  try{
   // Kick off the independent insight requests immediately, alongside the
   // other Overview loaders. Wait for businesses only before using its rows.
   const insightsPromise=Promise.all([api('/admin/users'),api('/admin/orders'),api('/admin/reviews'),api('/admin/audit')]);
   if(businessesReady)await businessesReady;
   const [u,o,r,a]=await insightsPromise;
   users=u.users||[];
   const logs=a.logs||[];
   $('ovUsers').textContent=users.length;
   $('ovOrders').textContent=o.count??0;
   $('ovReviews').textContent=r.count??0;
   const planCounts={};
   rows.forEach(b=>{const p=b.subscription?.plan;if(p)planCounts[p]=(planCounts[p]||0)+1});
   $('ovPlanTypes').textContent=Object.keys(planCounts).length;
   const total=rows.length||1;
   const mix=Object.entries(planCounts).sort((a,b)=>b[1]-a[1]);
   $('ovPlanMix').innerHTML=mix.length?mix.map(([p,n])=>'<div class="mix-row"><span>'+esc(p)+'</span><div class="mix-bar"><span style="width:'+Math.round(n/total*100)+'%"></span></div><b>'+n+'</b></div>').join(''):'<div class="empty">No tenant subscriptions recorded.</div>';
   const now=Date.now(),since=now-24*60*60*1000,buckets=Array(12).fill(0);
   logs.forEach(x=>{const t=new Date(x.createdAt).getTime();if(Number.isFinite(t)&&t>=since){const i=Math.min(11,Math.floor((t-since)/(2*60*60*1000)));buckets[i]++}});
   const max=Math.max(1,...buckets);
   $('overviewActivity').innerHTML=buckets.map((n,i)=>'<div class="activity-bar-wrap"><div style="width:100%;height:100%;display:flex;flex-direction:column;align-items:center;justify-content:flex-end"><div class="activity-bar" title="'+n+' audit events">'+Math.max(2,Math.round(n/max*100))+'%</div><div class="activity-label">'+(i%3===0?(i*2)+'h':'')+'</div></div></div>').join('');
   const recent=logs.slice(0,8);
   $('ovRecentActivity').innerHTML=recent.length?recent.map(x=>'<div class="recent-item"><div class="recent-time">'+date(x.createdAt)+'</div><div><b>'+esc(x.action||'Event')+'</b><div class="sub">'+esc(x.entity||'Platform')+' · '+esc(x.actor||'System')+'</div></div></div>').join(''):'<div class="empty">No audit events recorded yet.</div>';
  }catch(e){
   $('ovUsers').textContent='—';$('ovOrders').textContent='—';$('ovReviews').textContent='—';$('ovPlanTypes').textContent='—';
   $('ovPlanMix').innerHTML='<div class="empty">'+esc(e.message)+'</div>';$('ovRecentActivity').innerHTML='<div class="empty">'+esc(e.message)+'</div>';$('overviewActivity').innerHTML='<div class="empty">Verified activity unavailable.</div>';
  }
 }
 const titles={health:['Business Health','Business risk, subscription and activity monitoring'],users:['Users & IAM','Platform users, roles and business access overview'],overview:['Master Overview','Platform-wide SaaS command center for reputetechs.in'],tenants:['Tenant Workspaces','Live registry of businesses, owners, subscriptions and health'],analytics:['Platform Analytics','Platform-wide operational telemetry'],subscriptions:['Subscriptions & Plans','Plan catalog, trials and subscription governance'],revenue:['Platform Revenue & Billing','Verified platform order and billing overview'],reviews:['Reviews & AI Pipeline','Review processing and publishing overview'],ai:['AI Usage & Tokens','AI and token telemetry workspace'],google:['Google Business API','Google Business connection and publishing health'],whatsapp:['WhatsApp Cloud','WhatsApp Cloud API and gateway health'],webhooks:['Webhooks & Event Bus','Webhook and event delivery monitoring'],orders:['Platform Orders','Platform-wide order governance'],invoices:['Invoices & GST Tax','Invoice and tax governance workspace'],payouts:['Payouts & Gateways','Payout and gateway monitoring'],audit:['Audit Logs','Administrative security trail'],billing:['Billing Tiers','Subscription tier reference'],featureflags:['Feature Flags & Entitlements','Platform feature availability and entitlement governance'],settings:['Platform Settings','Platform-wide operational configuration'],announcements:['Announcements','Platform owner announcements and notices'],menuqr:['Digital Menu & QR','Digital menu and QR platform operations'],rbac:['Admin Accounts & RBAC','Administrator roles and access governance'],dangerous:['Dangerous Actions','Protected high-impact administrative operations'],notifications:['Notifications & Alerts','Platform notifications and operational alerts'],kill:['Emergency Kill Switch','Emergency operational controls']};
 let platformAlerts=[];

 function pushUiMessage(message){const el=$('adminPushMessage');if(el)el.textContent=message;}
 function pushBase64UrlToBytes(value){const padding='='.repeat((4-value.length%4)%4);const base64=(value+padding).replace(/-/g,'+').replace(/_/g,'/');const raw=atob(base64);return Uint8Array.from([...raw].map(c=>c.charCodeAt(0)));}
 async function loadAdminPushSettings(){
  const count=$('adminPushDeviceCount'),enable=$('adminPushEnable'),test=$('adminPushTest'),disable=$('adminPushDisable');
  const config=await api('/admin/push-config');
  window.__adminPushConfig=config;
  if(count)count.textContent=String(config.deviceCount||0)+' device(s) registered';
  if(!config.configured){pushUiMessage('Push delivery is not configured on the server yet.');if(enable)enable.disabled=true;if(test)test.disabled=true;if(disable)disable.disabled=true;return;}
  const supported='serviceWorker' in navigator&&'PushManager' in window&&'Notification' in window&&window.isSecureContext;
  if(!supported){pushUiMessage('This browser does not support secure device push notifications. Open the Super Admin page in a supported browser.');if(enable)enable.disabled=true;if(test)test.disabled=true;if(disable)disable.disabled=true;return;}
  let registration=await navigator.serviceWorker.getRegistration('/');
  let subscription=registration?await registration.pushManager.getSubscription():null;
  if(subscription){await api('/admin/push-subscriptions',{method:'POST',body:JSON.stringify(subscription.toJSON())});}
  const permission=Notification.permission;
  if(enable)enable.disabled=Boolean(subscription)||permission==='denied';
  if(test)test.disabled=!subscription;
  if(disable)disable.disabled=!subscription;
  pushUiMessage(subscription?'Push notifications are enabled on this device. Test one now to confirm the push service accepts it.':permission==='denied'?'Notifications are blocked in browser settings. Allow them for reputetechs.in, then refresh this page.':'Push is ready. Enable it on this device to receive important admin alerts.');
 }
 async function enableAdminPush(){
  const config=window.__adminPushConfig;
  if(!config?.configured||!config.publicKey)throw new Error('Push delivery is not configured on the server. Refresh the page and try again.');
  if(!('serviceWorker' in navigator)||!('PushManager' in window)||!('Notification' in window)||!window.isSecureContext)throw new Error('This browser does not support secure device push notifications.');
  const permission=await Notification.requestPermission();
  if(permission!=='granted')throw new Error('Notification permission was not granted. Check your browser site settings.');
  const registration=await navigator.serviceWorker.register('/admin-push-sw.js',{scope:'/'});
  let subscription=await registration.pushManager.getSubscription();
  if(!subscription)subscription=await registration.pushManager.subscribe({userVisibleOnly:true,applicationServerKey:pushBase64UrlToBytes(config.publicKey)});
  await api('/admin/push-subscriptions',{method:'POST',body:JSON.stringify(subscription.toJSON())});
  await loadAdminPushSettings();
  pushUiMessage('Push notifications are enabled. Send a test notification to verify this device.');
 }
 async function disableAdminPush(){
  const registration=await navigator.serviceWorker.getRegistration('/');
  const subscription=registration?await registration.pushManager.getSubscription():null;
  if(subscription){await api('/admin/push-unsubscribe',{method:'POST',body:JSON.stringify({endpoint:subscription.endpoint})});await subscription.unsubscribe();}
  await loadAdminPushSettings();
  pushUiMessage('Push notifications are disabled on this device.');
 }
 async function testAdminPush(){
  const result=await api('/admin/push-test',{method:'POST',body:JSON.stringify({})});
  pushUiMessage(result.queued>0?'Test notification accepted by the push service. Check this device.':'No registered device subscription was found.');
 }
 document.addEventListener('click',e=>{
  const enable=e.target.closest?.('#adminPushEnable');if(enable){enable.disabled=true;pushUiMessage('Requesting notification permission…');enableAdminPush().catch(err=>pushUiMessage('Could not enable push: '+err.message)).finally(()=>{enable.disabled=false;loadAdminPushSettings().catch(()=>{})});return;}
  const disable=e.target.closest?.('#adminPushDisable');if(disable){disable.disabled=true;disableAdminPush().catch(err=>pushUiMessage('Could not disable push: '+err.message)).finally(()=>loadAdminPushSettings().catch(()=>{}));return;}
  const test=e.target.closest?.('#adminPushTest');if(test){test.disabled=true;pushUiMessage('Sending test notification…');testAdminPush().catch(err=>pushUiMessage('Test notification failed: '+err.message)).finally(()=>loadAdminPushSettings().catch(()=>{}));return;}
 });
 function renderPlatformAlerts(){
  const q=String($('alertsSearch')?.value||'').trim().toLowerCase(),severity=String($('alertsSeverity')?.value||''),category=String($('alertsCategory')?.value||'');
  const status=String($('alertsStatus')?.value||'OPEN');
  const keyFor=a=>a.alertKey||([a.category,a.businessId||a.view||'platform',a.title].join(':'));
  const stateFor=a=>(window.__alertActions||{})[keyFor(a)]||{status:'OPEN',assignedToUserId:'',notes:''};
  const list=platformAlerts.filter(a=>{const state=stateFor(a),currentStatus=state.status||'OPEN';return (status==='ALL'||currentStatus===status)&&(!q||[a.title,a.message,a.business,a.category].join(' ').toLowerCase().includes(q))&&(!severity||a.severity===severity)&&(!category||a.category===category)});
  const checkedLabel=window.__alertLastChecked?new Date(window.__alertLastChecked).toLocaleString('en-IN'):'Not checked yet';
  const openCount=platformAlerts.filter(a=>(stateFor(a).status||'OPEN')==='OPEN').length;
  const assignedToMe=platformAlerts.filter(a=>{const state=stateFor(a);return state.assignedToUserId&&state.assignedToUserId===window.__alertCurrentUserId&&state.status!=='RESOLVED'});
  const assignmentNotice=window.__alertCurrentUserId?'<div class="notice" style="margin-bottom:12px;border-left:4px solid #7653e8;border-radius:12px;padding:12px 14px"><b>Assigned to you · '+assignedToMe.length+'</b>'+(assignedToMe.length?'<div class="sub" style="margin-top:5px">'+assignedToMe.map(a=>esc(a.title)+(a.business?' · '+esc(a.business):'')).join('<br>')+'</div>':'<div class="sub" style="margin-top:5px">No unresolved alerts are assigned to your account.</div>')+'</div>':'';
  const overview='<div class="notice" style="display:flex;justify-content:space-between;align-items:center;gap:10px;flex-wrap:wrap;margin-bottom:12px;border-radius:12px;padding:12px 14px"><div><b>'+list.length+' matching alert'+(list.length===1?'':'s')+'</b><span class="sub"> · '+openCount+' currently open · '+assignedToMe.length+' assigned to you</span></div><span class="sub">Last source check: '+esc(checkedLabel)+'</span></div>';
  $('alertsRows').innerHTML=overview+assignmentNotice+list.map(a=>{
   const high=a.severity==='HIGH',medium=a.severity==='MEDIUM',tone=high?'bad':medium?'warn':'good',edge=high?'#dc3545':medium?'#d99a18':'#7653e8';
   const key=keyFor(a),state=stateFor(a),admins=window.__alertAdmins||[];
   const icon=(a.businessId||a.category==='BUSINESS'||a.category==='NEW_BUSINESS')?'🏢':a.category==='PAYMENT'?'₹':a.category==='REVIEWS'?'★':a.category==='WEBHOOK'?'↗':a.category==='INTEGRATION'?'🔌':'◈';
   const stateTone=state.status==='RESOLVED'?'good':state.status==='ACKNOWLEDGED'?'warn':'';
   const updated=state.updatedAt?'Updated '+esc(new Date(state.updatedAt).toLocaleString('en-IN'))+(state.updatedBy?' · '+esc(state.updatedBy):''):'Handling not yet saved';
   return '<article class="card" style="margin:0 0 12px;border:1px solid var(--border,#e5e7eb);border-left:5px solid '+edge+';border-radius:15px;padding:15px;box-shadow:0 5px 18px rgba(20,20,40,.045)">'+
    '<div style="display:flex;justify-content:space-between;align-items:flex-start;gap:12px;flex-wrap:wrap"><div style="display:flex;gap:11px;align-items:flex-start;min-width:0"><span aria-hidden="true" style="display:grid;place-items:center;width:40px;height:40px;flex:0 0 40px;border-radius:12px;background:'+(high?'#fff0f0':medium?'#fff8e8':'#f3efff')+';font-size:19px">'+icon+'</span><div style="min-width:0"><div style="display:flex;gap:6px;flex-wrap:wrap;align-items:center"><span class="pill '+tone+'">'+esc(a.severity||'INFO')+' priority</span><span class="pill">'+esc(a.categoryLabel||a.category||'Platform')+'</span><span class="pill '+stateTone+'">'+esc(state.status||'OPEN')+'</span></div><h3 style="margin:8px 0 3px;line-height:1.3">'+esc(a.title)+'</h3><div class="sub">'+(a.business?'Business · '+esc(a.business):'Platform-wide alert')+'</div></div></div><span class="sub" style="white-space:nowrap">Source checked</span></div>'+
    '<p style="margin:13px 0 8px;line-height:1.55">'+esc(a.message)+'</p>'+
    (a.business?'<div style="display:flex;gap:8px;align-items:center;flex-wrap:wrap;margin:8px 0"><span class="sub">Affected business</span>'+(a.businessId?'<button type="button" class="smallbtn alert-business-link" data-alert-business="'+esc(a.businessId)+'" style="font-weight:700;border-color:#7653e8;color:#5b35c8;background:#f5f1ff">View '+esc(a.business)+' ↗</button>':'<b>'+esc(a.business)+'</b>')+'</div>':'')+
    '<div style="display:flex;gap:9px;flex-wrap:wrap;align-items:flex-end;margin-top:13px;padding-top:12px;border-top:1px solid var(--border,#e5e7eb)"><label class="sub">Status<select class="input" data-alert-status="'+esc(key)+'" style="display:block;min-width:145px;margin-top:4px"><option value="OPEN" '+(state.status==='OPEN'?'selected':'')+'>Open</option><option value="ACKNOWLEDGED" '+(state.status==='ACKNOWLEDGED'?'selected':'')+'>Acknowledged</option><option value="RESOLVED" '+(state.status==='RESOLVED'?'selected':'')+'>Resolved</option></select></label><label class="sub">Assigned to<select class="input" data-alert-assignee="'+esc(key)+'" style="display:block;min-width:165px;margin-top:4px"><option value="">Unassigned</option>'+admins.map(u=>'<option value="'+esc(u.id)+'" '+(state.assignedToUserId===u.id?'selected':'')+'>'+esc(u.name||u.email)+'</option>').join('')+'</select></label><button class="smallbtn" data-alert-save="'+esc(key)+'">Save handling</button>'+(a.view?'<button class="smallbtn" data-alert-view="'+esc(a.view)+'">Open related dashboard ↗</button>':'')+'</div>'+
    '<details style="margin-top:12px"><summary style="cursor:pointer;font-weight:600;color:var(--text,#333);padding:5px 0">Internal notes & activity</summary><div style="padding-top:9px"><textarea class="input" data-alert-notes="'+esc(key)+'" rows="2" maxlength="1000" placeholder="Add an internal note for the admin team…" style="width:100%;box-sizing:border-box">'+esc(state.notes||'')+'</textarea><div class="sub" data-alert-action-message="'+esc(key)+'" style="margin-top:6px">'+updated+'</div></div></details></article>';
  }).join('')||'<div class="empty" style="padding:24px;text-align:center;border:1px dashed var(--border,#ddd);border-radius:14px">No alerts match these filters. This means no matching condition was returned by the available sources; it does not guarantee every system is healthy.</div>';
 }
 async function loadNotifications(){
  const sources=[{name:'business health',path:'/admin/business-health'},{name:'new business registrations',path:'/admin/new-businesses'},{name:'orders & payments',path:'/admin/orders'},{name:'reviews pipeline',path:'/admin/reviews'},{name:'webhook delivery',path:'/admin/webhooks-event-bus'},{name:'integrations',path:'/admin/integrations'}];
  const results=await Promise.all(sources.map(async s=>{try{return {name:s.name,path:s.path,data:await api(s.path)}}catch(e){return {name:s.name,path:s.path,error:e.message}}}));
  const checkedAt=new Date().toISOString();
  window.__alertLastChecked=checkedAt;
  window.__alertSourceStatuses=results.map(x=>({name:x.name,path:x.path,status:x.data?'Responding':'Unavailable',detail:x.data?'Endpoint returned data':String(x.error||'No response'),checkedAt}));
  const ok=results.filter(x=>x.data),failed=results.filter(x=>x.error),get=n=>results.find(x=>x.name===n)?.data,alerts=[];
  try{const actionData=await api('/admin/alert-actions');window.__alertActions=actionData.actions||{};window.__alertAdmins=actionData.admins||[];window.__alertCurrentUserId=actionData.currentUserId||'';window.__alertCurrentUserName=actionData.currentUserName||'';}catch(e){window.__alertActions={};window.__alertAdmins=[];$('alertsSourceMessage').textContent='Alert handling storage unavailable: '+e.message+'. Live condition detection continues; changes cannot be saved.';}
  const health=get('business health');
  if(health)for(const b of (health.businesses||[])){const risks=b.risks||[];if(b.riskLevel==='HIGH'||b.riskLevel==='MEDIUM')alerts.push({severity:b.riskLevel==='HIGH'?'HIGH':'MEDIUM',category:'BUSINESS',categoryLabel:'Business health',title:b.riskLevel==='HIGH'?'Business needs attention':'Business health follow-up',message:risks.join(' · ')||'Risk signal reported by Business Health.',business:b.businessName,businessId:b.businessId,view:'health'});}
  const newBusinesses=get('new business registrations');if(newBusinesses)for(const b of (newBusinesses.businesses||[])){const registeredAt=b.createdAt?new Date(b.createdAt):null,registeredLabel=registeredAt&&!Number.isNaN(registeredAt.getTime())?registeredAt.toLocaleString('en-IN'):'Registration time unavailable';alerts.push({severity:'INFO',category:'NEW_BUSINESS',categoryLabel:'New business',title:'New business registered',message:'Registered: '+registeredLabel+' · Owner: '+(b.ownerName||'Name not provided')+' ('+(b.ownerEmail||'Email not provided')+') · Plan: '+(b.subscription?.plan||'No subscription recorded')+'. Review this registration and mark it resolved when checked.',business:b.name||'Unnamed business',businessId:b.id,view:'tenants',alertKey:'NEW_BUSINESS:'+b.id});}
  const orders=get('orders');if(orders&&Number(orders.pending||0)>0)alerts.push({severity:'MEDIUM',category:'PAYMENT',categoryLabel:'Orders & payments',title:'Orders awaiting action',message:Number(orders.pending)+' order(s) are currently marked pending. Review the platform order summary and follow up as appropriate.',view:'orders'});
  const reviews=get('reviews');if(reviews&&Number(reviews.failed||0)>0)alerts.push({severity:'HIGH',category:'REVIEWS',categoryLabel:'Reviews pipeline',title:'Failed review replies recorded',message:Number(reviews.failed)+' review reply record(s) have FAILED status in the current database.',view:'reviews'});
  const hooks=get('webhook delivery');if(hooks&&Number(hooks.retryQueue||0)>0)alerts.push({severity:'HIGH',category:'WEBHOOK',categoryLabel:'Webhooks',title:'Webhook retries waiting',message:Number(hooks.retryQueue)+' failed webhook delivery record(s) are eligible for retry.',view:'webhooks'});
  if(hooks&&!hooks.webhookConfigured)alerts.push({severity:'INFO',category:'WEBHOOK',categoryLabel:'Webhooks',title:'Webhook endpoint is not configured',message:'No enabled webhook endpoint was reported. Configure one only if external event delivery is required.',view:'webhooks'});
  const integrations=get('integrations');if(integrations&&Number(integrations.google||0)===0)alerts.push({severity:'INFO',category:'INTEGRATION',categoryLabel:'Integrations',title:'No Google connection records found',message:'The integrations API reports zero Google connection records. Verify whether this is expected.',view:'google'});
  if(integrations&&Number(integrations.whatsapp||0)>0&&Number(integrations.whatsappConnected||0)===0)alerts.push({severity:'MEDIUM',category:'INTEGRATION',categoryLabel:'Integrations',title:'WhatsApp connections are not marked connected',message:integrations.whatsapp+' WhatsApp connection record(s) exist and none currently report CONNECTED.',view:'whatsapp'});
  const priority={HIGH:0,MEDIUM:1,INFO:2};platformAlerts=alerts.sort((a,b)=>priority[a.severity]-priority[b.severity]);
  const statusFor=a=>{const key=a.alertKey||([a.category,a.businessId||a.view||'platform',a.title].join(':'));return (window.__alertActions||{})[key]?.status||'OPEN'};
  const openAlerts=alerts.filter(a=>statusFor(a)==='OPEN');
  $('alertTotal').textContent=openAlerts.length;$('alertHigh').textContent=openAlerts.filter(a=>a.severity==='HIGH').length;$('alertMedium').textContent=openAlerts.filter(a=>a.severity==='MEDIUM').length;$('alertSources').textContent=ok.length+'/'+sources.length;
  const checkedLabel=new Date(checkedAt).toLocaleString();
  $('alertsSourceMessage').textContent=(failed.length?'Partial data: '+ok.length+' of '+sources.length+' sources loaded. Unavailable: '+failed.map(x=>x.name+' ('+x.error+')').join('; ')+'. Alert totals may be incomplete.':'All '+sources.length+' configured data sources responded. Live alerts are derived from current records; important new events can also be sent to registered admin devices.')+' Last checked: '+checkedLabel+'.';
  renderPlatformAlerts();
  renderAlertSourceDetails();
  loadAdminPushSettings().catch(error=>{const message=$('adminPushMessage');if(message)message.textContent='Device push settings unavailable: '+error.message});
 }
 document.addEventListener('change',e=>{
  if(e.target?.matches?.('[data-alert-status],[data-alert-assignee]')){const key=e.target.dataset.alertStatus||e.target.dataset.alertAssignee;const msg=document.querySelector('[data-alert-action-message="'+CSS.escape(key)+'"]');if(msg)msg.textContent='Unsaved handling change — tap Save handling.';}
 });
 document.addEventListener('click',async e=>{
  const save=e.target.closest?.('[data-alert-save]');if(!save)return;
  const key=save.dataset.alertSave,statusEl=document.querySelector('[data-alert-status="'+CSS.escape(key)+'"]'),assigneeEl=document.querySelector('[data-alert-assignee="'+CSS.escape(key)+'"]'),notesEl=document.querySelector('[data-alert-notes="'+CSS.escape(key)+'"]'),msg=document.querySelector('[data-alert-action-message="'+CSS.escape(key)+'"]');
  save.disabled=true;if(msg)msg.textContent='Saving…';
  try{const result=await api('/admin/alert-actions',{method:'POST',body:JSON.stringify({alertKey:key,status:statusEl?.value||'OPEN',assignedToUserId:assigneeEl?.value||null,notes:notesEl?.value||''})});window.__alertActions=window.__alertActions||{};window.__alertActions[key]={status:result.status||statusEl?.value||'OPEN',assignedToUserId:result.assignedToUserId||'',notes:result.notes??notesEl?.value??'',updatedAt:result.updatedAt,updatedBy:result.updatedBy||''};if(msg)msg.textContent='Saved '+new Date(result.updatedAt).toLocaleString()+(result.updatedBy?' by '+result.updatedBy:'');renderPlatformAlerts();}
  catch(err){if(msg)msg.textContent='Not saved: '+err.message;}
  finally{save.disabled=false;}
 });
 document.addEventListener('input',e=>{if(e.target?.id==='alertsSearch')renderPlatformAlerts()});
 document.addEventListener('change',e=>{if(['alertsSeverity','alertsCategory','alertsStatus'].includes(e.target?.id))renderPlatformAlerts()});
 document.addEventListener('click',e=>{if(e.target?.id==='alertsRefresh'){e.preventDefault();const btn=e.target;btn.disabled=true;loadNotifications().catch(err=>{$('alertsSourceMessage').textContent='Could not load alert sources: '+err.message}).finally(()=>{btn.disabled=false});}const businessLink=e.target.closest?.('[data-alert-business]');if(businessLink){e.preventDefault();const id=businessLink.dataset.alertBusiness;businessLink.disabled=true;businessLink.textContent='Opening business…';openBusiness(id).catch(err=>{businessLink.disabled=false;businessLink.textContent='Could not open — retry';const card=businessLink.closest('.card');const note=card?.querySelector('[data-alert-action-message]');if(note)note.textContent='Could not open business details: '+err.message;});return;}const view=e.target.closest?.('[data-alert-view]');if(view){e.preventDefault();show(view.dataset.alertView)}});
 function renderAlertSourceDetails(){
  let panel=$('alertSourceDetails');
  if(!panel){panel=document.createElement('div');panel.id='alertSourceDetails';panel.className='notice';panel.style.marginBottom='12px';panel.style.display='none';$('alertsSourceMessage')?.after(panel);}
  const rows=window.__alertSourceStatuses||[];
  panel.innerHTML='<b>Live source status</b><div class="sub" style="margin-top:4px">Last checked: '+esc(window.__alertLastChecked?new Date(window.__alertLastChecked).toLocaleString():'Not checked yet')+'</div><div style="display:grid;gap:7px;margin-top:9px">'+rows.map(s=>'<div style="display:flex;gap:8px;align-items:flex-start;flex-wrap:wrap"><span class="pill '+(s.status==='Responding'?'good':'bad')+'">'+esc(s.status)+'</span><b>'+esc(s.name)+'</b><span class="sub">'+esc(s.path)+' · '+esc(s.detail)+'</span></div>').join('')+'</div>';
 }
 document.addEventListener('click',e=>{
  const metric=e.target.closest?.('[data-alert-metric]');
  if(metric){
   e.preventDefault();
   const type=metric.dataset.alertMetric;
   const sourcePanel=$('alertSourceDetails');
   if(type==='SOURCES'){
    if(sourcePanel){sourcePanel.style.display=sourcePanel.style.display==='none'?'block':'none';sourcePanel.scrollIntoView({behavior:'smooth',block:'center'});}
    return;
   }
   if(sourcePanel)sourcePanel.style.display='none';
   $('alertsSearch').value='';
   $('alertsCategory').value='';
   $('alertsStatus').value='OPEN';
   $('alertsSeverity').value=type==='ALL'?'':type;
   renderPlatformAlerts();
   $('alertsRows').scrollIntoView({behavior:'smooth',block:'start'});
   document.querySelectorAll('[data-alert-metric]').forEach(x=>x.style.outline=x===metric?'2px solid #7653e8':'');
   return;
  }
  const note=e.target.closest?.('[data-alert-note]');
  if(note){
   e.preventDefault();
   const key=note.dataset.alertNote,detail=$('alertNote'+key.charAt(0).toUpperCase()+key.slice(1));
   if(detail){const open=detail.classList.toggle('hidden')===false;note.setAttribute('aria-expanded',open?'true':'false');const label=note.querySelector('b');if(label)label.textContent=label.textContent.replace(/[＋−]$/,'').trim()+(open?'　−':'　＋');}
  }
 });
 async function loadHealth(){
  const d=await api('/admin/business-health');
  $('healthAttention').textContent=d.summary?.attention??0;
  $('healthPayments').textContent=d.summary?.paymentIssues??0;
  $('healthTrials').textContent=d.summary?.trialsEndingSoon??0;
  $('healthBlocked').textContent=d.summary?.blockedFeatures??0;
  if($('healthBadge'))$('healthBadge').textContent=d.summary?.attention??0;
  window.__healthBusinesses=d.businesses||[];renderHealth(window.__healthBusinesses);
 }
 function renderHealth(items){
  const q=String($('healthSearch')?.value||'').toLowerCase().trim();
  const filter=String($('healthFilter')?.value||'');
  const cardFilter=String(window.__healthCardFilter||'');
  const filtered=items.filter(x=>{
   const hay=[x.businessName,x.ownerName,x.ownerEmail,x.riskLevel,(x.risks||[]).join(' ')].join(' ').toLowerCase();
   const risks=x.risks||[];
   const cardMatch=!cardFilter||
    (cardFilter==='ATTENTION'&&(x.riskLevel!=='HEALTHY'||risks.length>0))||
    (cardFilter==='PAYMENT'&&risks.includes('PAYMENT DUE'))||
    (cardFilter==='TRIAL'&&risks.includes('TRIAL ENDING'))||
    (cardFilter==='BLOCKED'&&risks.some(r=>String(r).includes('FEATURE')));
   return cardMatch&&(!q||hay.includes(q))&&(!filter||x.riskLevel===filter);
  });
  document.querySelectorAll('.health-kpi').forEach(card=>{const active=card.dataset.healthFilter===cardFilter;card.style.cursor='pointer';card.style.outline=active?'2px solid #7653e8':'';card.style.outlineOffset=active?'1px':'';card.setAttribute('aria-pressed',active?'true':'false')});
  $('healthRows').innerHTML=filtered.map(x=>{
   const riskClass=x.riskLevel==='HIGH'?'bad':x.riskLevel==='MEDIUM'?'warn':'good';
   const risks=(x.risks||[]).map(r=>'<span class="pill '+riskClass+'" style="margin:2px">'+esc(r)+'</span>').join('');
   return '<div class="row" style="grid-template-columns:1.3fr 1.05fr 1.1fr 105px 1.2fr 1.3fr 100px;min-width:1120px">'+
    '<div><b>'+esc(x.businessName)+'</b><div class="sub">'+esc(x.businessType||'')+'</div></div>'+
    '<div>'+esc(x.ownerName||'—')+'<div class="sub">'+esc(x.ownerEmail||'')+'</div></div>'+
    '<div>'+esc(x.subscriptionLabel||'No subscription')+'<div class="sub">'+esc(x.paymentLabel||'')+'</div></div>'+
    '<div>'+ (x.registeredAt?date(x.registeredAt):'—') +'</div>'+
    '<div>'+esc(x.activityLabel||'No order/review activity recorded')+'</div>'+
    '<div>'+('<span class="pill '+riskClass+'">'+esc(x.riskLevel)+'</span>')+'<div style="margin-top:5px">'+risks+'</div></div>'+
    '<div><button class="smallbtn" data-action="view-business" data-business-id="'+esc(x.businessId)+'">View</button></div>'+
   '</div>';
  }).join('')||'<div class="empty">No businesses match this health filter.</div>';
 }
 document.addEventListener('input',e=>{if(e.target?.id==='healthSearch')renderHealth(window.__healthBusinesses||[])});
 document.addEventListener('change',e=>{if(e.target?.id==='healthFilter')renderHealth(window.__healthBusinesses||[])});
 document.addEventListener('keydown',e=>{const kpi=e.target.closest?.('.health-kpi');if(kpi&&(e.key==='Enter'||e.key===' ')){e.preventDefault();window.__healthCardFilter=window.__healthCardFilter===kpi.dataset.healthFilter?'':kpi.dataset.healthFilter;renderHealth(window.__healthBusinesses||[])}});
 document.addEventListener('click',e=>{const kpi=e.target.closest?.('.health-kpi');if(kpi){e.preventDefault();window.__healthCardFilter=window.__healthCardFilter===kpi.dataset.healthFilter?'':kpi.dataset.healthFilter;renderHealth(window.__healthBusinesses||[]);return;}const refresh=e.target.closest?.('#healthRefresh');if(refresh){e.preventDefault();loadHealth().catch(err=>{if($('healthRows'))$('healthRows').innerHTML='<div class="empty">'+esc(err.message)+'</div>'});return;}const view=e.target.closest?.('[data-action="view-business"]');if(view&&view.closest('#healthRows')){e.preventDefault();openBusiness(view.dataset.businessId);return;}});
 async function show(view){
   const section=$(view);
   if(!section)return;
   currentView=view;
   document.querySelectorAll('main section').forEach(s=>s.classList.add('hidden'));
   document.querySelectorAll('.nav[data-view]').forEach(btn=>btn.classList.toggle('active',btn.dataset.view===view));
   $('title').textContent=titles[view]?.[0]||view;
   $('desc').textContent=titles[view]?.[1]||'';
   section.classList.remove('hidden');
   section.hidden=false;
   if(section.dataset.adminBlocked==='true')return;
   if(view==='rbac'){
    const frame=$('adminAccessFrame');
    if(frame&&!frame.dataset.initialized){
     frame.dataset.initialized='true';
     frame.src=frame.dataset.src;
    }
   }
   section.querySelectorAll('.admin-view-loading').forEach(node=>node.remove());
   const loading=document.createElement('div');
   loading.className='admin-view-loading';
   loading.setAttribute('role','status');
   loading.setAttribute('aria-live','polite');
   loading.innerHTML='<span class="admin-view-loading-spinner" aria-hidden="true"></span><span>Loading '+esc(titles[view]?.[0]||'dashboard')+'…</span>';
   section.prepend(loading);
   try{
    // Start independent requests together so dashboard navigation does not
    // serialize unrelated API round-trips behind the slowest endpoint.
    if(view==='overview'){
     const businessesReady=loadBusinesses();
     await Promise.all([businessesReady,loadIntegrations(),loadSystem(),loadOverviewInsights(businessesReady)]);
    }else if(view==='analytics'){
     await Promise.all([loadBusinesses(),loadAnalytics()]);
    }else if(view==='featureflags'){
     await Promise.all([loadBusinesses(),loadFeaturePlanDefaults()]);
     renderFeatureFlags();
    }else if(view==='tenants'){
     await loadBusinesses();
     closeBusiness();
    }else if(view==='subscriptions'){
     await Promise.all([loadPlans(),loadFeaturePlanDefaults(),loadCustomPlanRequests(),loadUnpaidBills()]);
    }else if(view==='billing'){
     await loadPlans();
    }else if(view==='google'){
     await Promise.all([loadIntegrations(),loadGoogleReviewSync()]);
    }else if(view==='whatsapp'){
     await loadIntegrations();
    }else if(view==='settings'){
     await loadPlatformSettings();
    }else{
     const loaders={
      notifications:loadNotifications,health:loadHealth,users:loadUsers,
      payouts:loadPayoutLedger,orders:loadOrders,revenue:loadOrders,
      reviews:loadReviews,ai:loadAiUsage,webhooks:loadWebhooks,audit:loadAudit
     };
     if(loaders[view])await loaders[view]();
    }
   }catch(e){
    const existing=section.querySelector('.admin-load-error');
    if(!existing){
     const n=document.createElement('div');
     n.className='card danger admin-load-error';
     n.style.marginBottom='12px';
     n.innerHTML='<b>Unable to load this section</b><div class="sub">'+esc(e.message)+'</div>';
     section.prepend(n);
    }
   }finally{
    loading.remove();
   }
  }
  async function refreshCurrent(){await show(currentView)}
 window.show=show;
 async function refreshNewBusinessIndicator(){try{const d=await api('/admin/new-businesses'),count=Number(d.pendingCount||0),button=$('newBusinessIndicator');if(!button)return;const countNode=$('newBusinessCount');if(countNode)countNode.textContent=String(count);button.hidden=false;button.title=count+' unreviewed business registration(s) from the last 7 days';}catch(e){const button=$('newBusinessIndicator');if(button){button.hidden=false;button.title='Unable to check new business registrations. Select to open Notifications & Alerts and retry.';}}}
 $('newBusinessIndicator')?.addEventListener('click',async()=>{await show('notifications');const category=$('alertsCategory'),status=$('alertsStatus'),severity=$('alertsSeverity'),search=$('alertsSearch');if(category)category.value='NEW_BUSINESS';if(status)status.value='ALL';if(severity)severity.value='';if(search)search.value='';if(typeof renderPlatformAlerts==='function')renderPlatformAlerts();$('alertsRows')?.scrollIntoView({behavior:'smooth',block:'start'});});
 refreshNewBusinessIndicator();setInterval(refreshNewBusinessIndicator,60000);
 document.querySelectorAll('.nav[data-view]').forEach(b=>b.addEventListener('click',()=>show(b.dataset.view)));
 document.addEventListener('click',e=>{
  const statusBtn=e.target.closest('[data-admin-status]');
  if(statusBtn){e.preventDefault();toggleBusinessAvailability(statusBtn.dataset.adminStatus,statusBtn.dataset.adminOpen==='true',statusBtn);return}
  const resetBtn=e.target.closest('[data-admin-reset]');
  if(resetBtn){e.preventDefault();resetOwnerPassword(resetBtn.dataset.adminReset);return}
  const deleteBtn=e.target.closest('[data-admin-delete-business]');
  if(deleteBtn){e.preventDefault();deleteBusiness(deleteBtn.dataset.adminDeleteBusiness,deleteBtn);return}
  const viewBtn=e.target.closest('[data-action="view-business"]');
  if(viewBtn){e.preventDefault();openBusiness(viewBtn.dataset.businessId);return}
  const paidBtn=e.target.closest('[data-action="mark-subscription-paid"]');
  if(paidBtn){e.preventDefault();markSubscriptionPaid(paidBtn.dataset.requestId,paidBtn);return}
  const approveBtn=e.target.closest('[data-action="approve-subscription"]');
  if(approveBtn){e.preventDefault();approvePlanRequest(approveBtn.dataset.requestId,approveBtn);return}
  const openCustomQueue=e.target.closest('[data-action="open-custom-plan-queue"]');
  if(openCustomQueue){e.preventDefault();show('subscriptions').then(()=>{loadCustomPlanRequests().then(()=>$('cprRows')?.scrollIntoView({behavior:'smooth',block:'start'}))});return}
  const cprFilter=e.target.closest('.cpr-filter-card');
  if(cprFilter){e.preventDefault();e.stopPropagation();window.__cprFilter=cprFilter.dataset.cprFilter||'ALL';if($('cprSearch'))$('cprSearch').value='';renderCustomPlanRequests();return;}
  const cprRow=e.target.closest('.cpr-row');
  if(cprRow){e.preventDefault();const arr=window.__cpr||[];const q=($('cprSearch')?.value||'').toLowerCase();const rows=arr.filter(x=>[x.businessName,x.ownerName,x.planName,x.planCode].join(' ').toLowerCase().includes(q));const x=rows[Number(cprRow.dataset.cpr)];if(x)inspectCustomPlan(x);return}
  const saveQuote=e.target.closest('[data-action="save-custom-quote"]');
  if(saveQuote){e.preventDefault();saveCustomQuote(saveQuote.dataset.requestId);return}
  const approveCustom=e.target.closest('[data-action="approve-custom-plan"]');
  if(approveCustom){e.preventDefault();approveCustomPlan(approveCustom.dataset.requestId,approveCustom);return}
  const updateCustomPayment=e.target.closest('[data-action="update-custom-payment"]');if(updateCustomPayment){e.preventDefault();updateCustomPaymentStatus(updateCustomPayment.dataset.requestId);return}
  const rejectCustom=e.target.closest('[data-action="reject-custom-plan"]');
  if(rejectCustom){e.preventDefault();rejectCustomPlan(rejectCustom.dataset.requestId, rejectCustom);return}
  const rejectBtn=e.target.closest('[data-action="reject-subscription"]');
  if(rejectBtn){e.preventDefault();rejectPlanRequest(rejectBtn.dataset.requestId,rejectBtn,rejectBtn.dataset.businessId);return}
 });
 function closePayoutManager(){document.querySelector('#payouts .payout-modal-backdrop')?.remove()}
 function openPayoutManager(id){
  const x=(window.__paymentLedger||[]).find(r=>r.id===id);if(!x)return;
  closePayoutManager();
  const req=String(x.requestStatus||'PENDING').toUpperCase(),pay=String(x.paymentStatus||'PENDING').toUpperCase();
  let actions='';
  if(req==='PENDING'&&x.isCustom)actions='<button class="smallbtn primary payout-action-approve" data-action="open-custom-plan-queue">Open Custom Plan Request</button><button class="smallbtn payout-action-reject" data-action="reject-subscription" data-request-id="'+esc(x.id)+'" data-business-id="'+esc(x.businessId)+'">Reject</button>';
  else if(req==='PENDING')actions='<button class="smallbtn primary payout-action-approve" data-action="approve-subscription" data-request-id="'+esc(x.id)+'">Approve Request</button><button class="smallbtn payout-action-reject" data-action="reject-subscription" data-request-id="'+esc(x.id)+'" data-business-id="'+esc(x.businessId)+'">Reject Request</button>';
  else if(req==='APPROVED'&&pay!=='PAID')actions='<button class="smallbtn primary" data-action="record-subscription-payment" data-request-id="'+esc(x.id)+'">Record Payment</button><select class="select" style="max-width:150px" data-action="payout-payment-status" data-request-id="'+esc(x.id)+'"><option value="PENDING" '+(pay==='PENDING'?'selected':'')+'>Pending</option><option value="FAILED" '+(pay==='FAILED'?'selected':'')+'>Failed</option><option value="EXPIRED" '+(pay==='EXPIRED'?'selected':'')+'>Expired</option></select>';
  else if(req==='APPROVED'&&pay==='PAID')actions='<span class="sub">Payment recorded</span><button class="smallbtn" data-action="record-subscription-refund" data-request-id="'+esc(x.id)+'" '+(Number(x.refundBalance??(x.amountReceived??x.price))<=0?'disabled':'')+'>Record Refund</button>';
  actions+='<button class="smallbtn payout-action-business" data-action="view-business" data-business-id="'+esc(x.businessId)+'">View Business</button>';
  const fields=[['Business',x.businessName],['Owner',x.ownerName],['Owner email',x.ownerEmail],['Plan',x.planName||x.planCode],['Billing period',x.billingInterval],['Request status',req],['Payment status',pay],['Amount',money(x.amountReceived??x.price)],['Requested on',date(x.createdAt)],['Payment date',date(x.paidAt)],['Payment method',x.paymentMethod||'—'],['Reference',x.reference||'—'],['Refunded so far',money(x.refundedAmount||0)],['Remaining refundable balance',money(x.refundBalance??(x.amountReceived??x.price))]];
  const refundHistory=(x.refunds||[]).length?'<div class="payout-modal-field" style="margin-top:10px"><small>Refund history</small>'+x.refunds.map(r=>'<div class="sub" style="padding:5px 0;border-top:1px solid #edf0f5"><strong>'+money(r.amount)+'</strong> · '+esc(r.method||'—')+' · '+date(r.createdAt)+'<div>'+esc(r.reason||'')+(r.reference?' · Ref: '+esc(r.reference):'')+'</div></div>').join('')+'</div>':'<div class="payout-modal-field" style="margin-top:10px"><small>Refund history</small><strong>No refunds recorded</strong></div>';
  const backdrop=document.createElement('div');backdrop.className='payout-modal-backdrop';backdrop.innerHTML='<div class="payout-modal" role="dialog" aria-modal="true" aria-label="Subscription request details"><div class="payout-modal-title"><div><h3>Subscription Details</h3><div class="sub">Review the request and choose an action</div></div><button class="smallbtn" data-action="close-payout-manager" aria-label="Close">Close</button></div><div class="payout-modal-grid">'+fields.map(([k,v])=>'<div class="payout-modal-field"><small>'+esc(k)+'</small><strong>'+esc(v??'—')+'</strong></div>').join('')+'</div>'+(x.customDetails?'<div class="payout-modal-field" style="margin-top:9px"><small>Custom plan requirements</small><strong>'+esc(x.customDetails)+'</strong></div>':'')+refundHistory+'<div class="payout-refund-panel" data-refund-form-panel hidden><div class="payout-refund-heading"><div><h4>Record Subscription Refund</h4><div class="sub">Enter the details of money already returned to the business owner</div></div><div class="payout-refund-balance">Remaining refundable: <strong data-refund-remaining></strong></div></div><form class="payout-refund-form"><label>Refund amount (₹)<input name="amount" type="number" min="0.01" step="0.01" required></label><label>Refund method<select name="method" required><option value="">Select method</option><option value="UPI">UPI</option><option value="BANK_TRANSFER">Bank Transfer</option><option value="CASH">Cash</option><option value="OTHER">Other</option></select></label><label>Transaction / UTR reference <span class="sub">(Optional)</span><input name="reference" type="text" maxlength="160" placeholder="Enter transaction reference"></label><label class="payout-refund-reason">Reason for refund<input name="reason" type="text" maxlength="500" required placeholder="Enter the reason for this refund"></label><label class="payout-refund-confirm"><input name="confirmReturned" type="checkbox" required><span>I confirm this amount has already been returned to the business owner.</span></label><div class="payout-refund-actions"><button type="button" class="smallbtn" data-action="cancel-subscription-refund">Cancel</button><button type="submit" class="smallbtn primary">Record Refund</button></div></form></div><div class="payout-modal-actions">'+actions+'</div></div>';
  backdrop.addEventListener('click',e=>{if(e.target===backdrop)closePayoutManager()});
  $('payouts').appendChild(backdrop);
 }
 async function loadPayoutLedger(){
  const d=await api('/admin/subscription-payment-ledger');
  const records=d.records||[];
  window.__paymentLedger=records;
  $('payReceived').textContent=money(d.totalReceived||0);
  $('payOutstanding').textContent=money(d.outstanding||0);
  $('payMonth').textContent=money(d.thisMonthReceived||0);
  $('payRefunded').textContent=money(d.totalRefunded||0);
  const now=new Date(),monthRefunds=records.reduce((total,record)=>total+(Array.isArray(record.refunds)?record.refunds.reduce((sum,refund)=>{const created=refund.createdAt?new Date(refund.createdAt):null;return sum+(created&&!Number.isNaN(created.getTime())&&created.getFullYear()===now.getFullYear()&&created.getMonth()===now.getMonth()?Number(refund.amount)||0:0)},0):0),0);
  $('payRefundedMonth').textContent=money(monthRefunds);
  renderPayoutLedger();
  renderPayoutReconciliation(d.reconciliation||{});
 }
 function renderPayoutReconciliation(data){
  const issues=Array.isArray(data.issues)?data.issues:[];
  $('payOverdueCount').textContent=String(data.overdueCount||0);
  $('payOverdueAmount').textContent='Amount: '+money(data.overdueAmount||0);
  $('payFailedExpired').textContent=String((data.failedCount||0)+(data.expiredCount||0));
  $('payMissingDetails').textContent=String(data.missingDetailsCount||0);
  $('payAmountMismatch').textContent=String(data.amountMismatchCount||0);
  $('payReconciliationRows').innerHTML=issues.length?'<div class="table-wrap"><div class="row head" style="display:grid;grid-template-columns:1.3fr 1fr 1.2fr 1fr;gap:10px;padding:10px"><div>Business</div><div>Issue</div><div>Plan / Amount</div><div>Age / Status</div></div>'+issues.map(x=>'<div class="row" style="display:grid;grid-template-columns:1.3fr 1fr 1.2fr 1fr;gap:10px;padding:10px;border-top:1px solid #edf0f5;align-items:center"><div><strong>'+esc(x.businessName||'Business')+'</strong><div class="sub">'+esc(x.ownerEmail||'')+'</div></div><div>'+statusPill(x.severity||'WARN')+'<div class="sub">'+esc(x.issue)+'</div></div><div>'+esc(x.planName||'—')+'<div class="sub">'+money(x.amount??0)+' · expected '+money(x.expectedAmount??0)+'</div></div><div>'+esc(x.ageLabel||'—')+'<div class="sub">'+esc(x.paymentStatus||x.requestStatus||'')+'</div></div></div>').join('')+'</div>':'<div class="empty">No reconciliation issues found in the current subscription ledger.</div>';
 }
 function renderPayoutLedger(){
  const records=window.__paymentLedger||[],q=($('paySearch')?.value||'').toLowerCase(),filter=$('payFilter')?.value||'ALL',requestFilter=$('payRequestFilter')?.value||'ALL';
  const cardFilter=window.__payoutCardFilter||'';
  const now=new Date(),monthStart=new Date(now.getFullYear(),now.getMonth(),1),nextMonth=new Date(now.getFullYear(),now.getMonth()+1,1);
  const inCurrentMonth=value=>{const d=value?new Date(value):null;return !!d&&!Number.isNaN(d.getTime())&&d>=monthStart&&d<nextMonth};
  const hasRefund=x=>Number(x.refundedAmount||0)>0||(Array.isArray(x.refunds)&&x.refunds.some(ref=>Number(ref.amount)>0));
  const hasRefundThisMonth=x=>Array.isArray(x.refunds)&&x.refunds.some(ref=>Number(ref.amount)>0&&inCurrentMonth(ref.createdAt));
  const filtered=records.filter(x=>{
   const textMatch=[x.businessName,x.ownerName,x.ownerEmail,x.planName,x.reference,x.paymentMethod,x.requesterEmail].join(' ').toLowerCase().includes(q);
   if(!textMatch)return false;
   if(cardFilter==='received')return x.paymentStatus==='PAID';
   if(cardFilter==='outstanding')return x.requestStatus==='APPROVED'&&x.paymentStatus!=='PAID';
   if(cardFilter==='paid-month')return x.paymentStatus==='PAID'&&inCurrentMonth(x.paidAt);
   if(cardFilter==='refunded')return hasRefund(x);
   if(cardFilter==='refund-month')return hasRefundThisMonth(x);
   return (filter==='ALL'||x.paymentStatus===filter)&&(requestFilter==='ALL'||x.requestStatus===requestFilter);
  });
  $('payLedgerRows').innerHTML=filtered.length?filtered.map(x=>{
   const requestStatus=String(x.requestStatus||'PENDING').toUpperCase(),paymentStatus=String(x.paymentStatus||'PENDING').toUpperCase();
   return '<div class="row payout-row"><div class="payout-cell payout-business" data-label="Business / Owner"><div class="name">'+esc(x.businessName||'Business')+'</div><div class="sub">'+esc(x.ownerName||'')+' · '+esc(x.ownerEmail||'')+'</div></div><div class="payout-cell" data-label="Plan / Billing">'+esc(x.planName||x.planCode)+(x.isCustom?' · Custom':'')+'<div class="sub">'+esc(x.billingInterval||'')+'</div></div><div class="payout-cell" data-label="Request status">'+statusPill(requestStatus)+'<div class="sub">'+date(x.createdAt)+'</div></div><div class="payout-cell" data-label="Payment date / Method">'+date(x.paidAt)+'<div class="sub">'+esc(x.paymentMethod||'—')+'</div></div><div class="payout-cell" data-label="Amount">'+money(x.amountReceived??x.price)+(Number(x.refundedAmount||0)>0?'<div class="sub">Refunded '+money(x.refundedAmount)+'</div>':'')+'</div><div class="payout-cell" data-label="Payment">'+statusPill(paymentStatus)+'</div><div class="payout-cell" data-label="Reference">'+esc(x.reference||'—')+'</div><div class="payout-cell payout-manage" data-label="Actions"><button class="smallbtn primary payout-manage-btn" data-action="manage-payout-request" data-request-id="'+esc(x.id)+'">Manage</button></div></div>';
  }).join(''):'<div class="empty">No matching subscription requests.</div>';
 }
 function openSubscriptionRefundForm(id){
  const row=(window.__paymentLedger||[]).find(x=>x.id===id);if(!row)return;
  if(String(row.paymentStatus||'').toUpperCase()!=='PAID')return alert('Only recorded PAID subscription payments can be refunded.');
  const remaining=Number(row.refundBalance??(row.amountReceived??row.price));
  if(!Number.isFinite(remaining)||remaining<=0)return alert('No refundable balance remains for this payment.');
  const panel=document.querySelector('#payouts .payout-refund-panel');if(!panel)return;
  const form=panel.querySelector('form');form.dataset.requestId=id;
  form.querySelector('[name="amount"]').max=String(remaining);
  form.querySelector('[name="amount"]').value=String(remaining);
  panel.querySelector('[data-refund-remaining]').textContent=money(remaining);
  panel.hidden=false;panel.scrollIntoView({behavior:'smooth',block:'nearest'});
 }
 async function submitSubscriptionRefund(form){
  const id=form.dataset.requestId,row=(window.__paymentLedger||[]).find(x=>x.id===id);if(!row)return;
  const remaining=Number(row.refundBalance??(row.amountReceived??row.price));
  const amount=Number(form.elements.amount.value),method=form.elements.method.value,reference=form.elements.reference.value.trim(),reason=form.elements.reason.value.trim();
  if(String(row.paymentStatus||'').toUpperCase()!=='PAID')return alert('Only recorded PAID subscription payments can be refunded.');
  if(!Number.isFinite(amount)||amount<=0||amount>remaining+0.001)return alert('Enter a valid refund amount up to the remaining refundable balance.');
  if(!method)return alert('Select a refund method.');
  if(!reason)return alert('Refund reason is required.');
  if(!form.elements.confirmReturned.checked)return alert('Confirm that the money has already been returned before recording this refund.');
  const button=form.querySelector('[type="submit"]');button.disabled=true;button.textContent='Saving…';
  try{
   await api('/admin/plan-requests/'+encodeURIComponent(id)+'/refunds',{method:'POST',body:JSON.stringify({amount,method,reference,reason})});
   alert('Refund recorded in the subscription audit history.');
   await loadPayoutLedger();
   if(window.__paymentLedger?.some(x=>x.id===id))openPayoutManager(id);
  }catch(e){alert('Unable to record refund: '+e.message);button.disabled=false;button.textContent='Record Refund'}
 }
 async function recordSubscriptionPayment(id,button){
  const row=(window.__paymentLedger||[]).find(x=>x.id===id);if(!row)return;
  if(row.paymentStatus==='PAID')return alert('This subscription request is already marked paid. Duplicate confirmation is blocked.');
  const amountText=prompt('Enter the amount actually received (₹):',String(row.price||''));
  if(amountText===null)return;
  const amount=Number(amountText);if(!Number.isFinite(amount)||amount<=0)return alert('Enter a valid amount greater than zero.');
  const method=prompt('Payment method: UPI, Bank Transfer, Cash or Other','UPI');if(method===null)return;
  if(!method.trim())return alert('Payment method is required.');
  const reference=prompt('Transaction / UTR / reference number (optional):','');if(reference===null)return;
  const notes=prompt('Internal payment note (optional):','');if(notes===null)return;
  if(!confirm('Confirm ₹'+amount.toLocaleString('en-IN')+' received for '+row.businessName+'? This will mark the subscription payment as PAID.'))return;
  if(button){button.disabled=true;button.textContent='Saving…'}
  try{
   await api('/admin/plan-requests/'+encodeURIComponent(id)+'/payment-status',{method:'POST',body:JSON.stringify({paymentStatus:'PAID',paymentDetails:{amountReceived:amount,paymentMethod:method.trim(),reference:reference.trim(),notes:notes.trim()}})});
   alert('Payment recorded with admin audit details.');
   await loadPayoutLedger();await loadUnpaidBills();await loadOrders();
  }catch(e){alert('Unable to record payment: '+e.message);if(button){button.disabled=false;button.textContent='Record payment'}}
 }
 document.addEventListener('keydown',e=>{
  const card=e.target.closest?.('[data-payout-card]');
  if(card&&(e.key==='Enter'||e.key===' ')){e.preventDefault();applyPayoutCardFilter(card)}
 });
 $('paySearch')?.addEventListener('input',()=>{window.__payoutCardFilter='';document.querySelectorAll('[data-payout-card]').forEach(el=>el.classList.remove('is-metric-selected'));renderPayoutLedger()});
 const clearPayoutCardFilter=()=>{window.__payoutCardFilter='';document.querySelectorAll('[data-payout-card]').forEach(el=>el.classList.remove('is-metric-selected'));renderPayoutLedger()};
 $('payFilter')?.addEventListener('change',clearPayoutCardFilter);
 $('payRequestFilter')?.addEventListener('change',clearPayoutCardFilter);
 $('payRefresh')?.addEventListener('click',()=>loadPayoutLedger().catch(e=>alert(e.message)));
 $('payReconcileRefresh')?.addEventListener('click',()=>loadPayoutLedger().catch(e=>alert(e.message)));
 $('payExport')?.addEventListener('click',()=>{
  const records=window.__paymentLedger||[],headers=['Business','Owner','Email','Plan','Billing interval','Amount received','Refunded amount','Refund balance','Payment status','Paid at','Method','Reference','Notes','Request ID'];
  const data=records.map(x=>[x.businessName,x.ownerName,x.ownerEmail,x.planName,x.billingInterval,x.amountReceived??x.price,x.refundedAmount||0,x.refundBalance??(x.amountReceived??x.price),x.paymentStatus,x.paidAt,x.paymentMethod,x.reference,x.notes,x.id]);
  const csv=[headers,...data].map(r=>r.map(v=>'"'+String(v??'').replace(/"/g,'""')+'"').join(',')).join('\\n');
  const blob=new Blob([csv],{type:'text/csv;charset=utf-8'}),url=URL.createObjectURL(blob),a=document.createElement('a');a.href=url;a.download='reputetechs-subscription-payment-ledger.csv';a.click();setTimeout(()=>URL.revokeObjectURL(url),1000);
 });
 function applyPayoutCardFilter(card){
  const key=card?.dataset?.payoutCard;if(!key)return;
  window.__payoutCardFilter=key;
  $('paySearch').value='';
  $('payFilter').value='ALL';
  $('payRequestFilter').value='ALL';
  renderPayoutLedger();
  document.querySelectorAll('[data-payout-card]').forEach(el=>el.classList.toggle('is-metric-selected',el===card));
  $('payLedgerRows').scrollIntoView({behavior:'smooth',block:'start'});
 }
 document.addEventListener('click',e=>{
  const summary=e.target.closest('[data-payout-card]');if(summary){applyPayoutCardFilter(summary);return}
  const manage=e.target.closest('[data-action="manage-payout-request"]');if(manage){e.preventDefault();openPayoutManager(manage.dataset.requestId);return}
  const close=e.target.closest('[data-action="close-payout-manager"]');if(close){e.preventDefault();closePayoutManager();return}
  const modalAction=e.target.closest('#payouts .payout-modal [data-action]');
  if(modalAction&&modalAction.dataset.action!=='close-payout-manager'&&modalAction.dataset.action!=='manage-payout-request'&&modalAction.dataset.action!=='record-subscription-refund'&&modalAction.dataset.action!=='cancel-subscription-refund'){closePayoutManager()}
  const refund=e.target.closest('[data-action="record-subscription-refund"]');if(refund){e.preventDefault();openSubscriptionRefundForm(refund.dataset.requestId);return}
  const cancelRefund=e.target.closest('[data-action="cancel-subscription-refund"]');if(cancelRefund){e.preventDefault();const panel=cancelRefund.closest('[data-refund-form-panel]');if(panel)panel.hidden=true;return}
  const b=e.target.closest('[data-action="record-subscription-payment"]');if(b){e.preventDefault();recordSubscriptionPayment(b.dataset.requestId,b)}
 });
 document.addEventListener('submit',e=>{const form=e.target.closest('#payouts .payout-refund-form');if(!form)return;e.preventDefault();submitSubscriptionRefund(form)});
 async function changePayoutPaymentStatus(id,select){
  if(!id||!select)return;const status=select.value;select.disabled=true;
  try{await api('/admin/plan-requests/'+encodeURIComponent(id)+'/payment-status',{method:'POST',body:JSON.stringify({paymentStatus:status})});alert('Subscription payment status updated.');await loadPayoutLedger();}
  catch(e){alert('Unable to update payment status: '+e.message);await loadPayoutLedger();}
  finally{select.disabled=false}
 }
 document.addEventListener('change',e=>{
  const payoutSelect=e.target.closest('[data-action="payout-payment-status"]');
  if(payoutSelect){changePayoutPaymentStatus(payoutSelect.dataset.requestId,payoutSelect);return}
  const paymentSelect=e.target.closest('[data-action="payment-status"]');
  if(paymentSelect){changePlanPaymentStatus(paymentSelect.dataset.requestId,paymentSelect);return}
 });
 $('refreshBtn').addEventListener('click',()=>refreshCurrent());
 $('exportBtn').addEventListener('click',()=>{
  const headers=['Business','Type','Owner','Email','Plan','Subscription','Open'];
  const data=rows.map(b=>[b.name||'',b.type||'',b.ownerName||'',b.ownerEmail||'',b.subscription?.plan||'',b.subscription?.status||'',b.isOpen?'OPEN':'CLOSED']);
  const csv=[headers,...data].map(r=>r.map(v=>'"'+String(v).replace(/"/g,'""')+'"').join(',')).join('\\n');
  const blob=new Blob([csv],{type:'text/csv;charset=utf-8'});const url=URL.createObjectURL(blob);const a=document.createElement('a');a.href=url;a.download='reputetechs-tenant-registry.csv';a.click();setTimeout(()=>URL.revokeObjectURL(url),1000);
 });
 $('maintenanceBtn').addEventListener('click',()=>alert('Maintenance Mode is not connected to a platform-wide maintenance service yet. It is intentionally read-only until the backend control is implemented.'));
 $('globalSearch').addEventListener('keydown',e=>{
  if(e.key==='Enter'){
   const q=e.target.value.trim().toLowerCase();
   if(!q)return;
   const routes=[['business','tenants'],['tenant','tenants'],['order','orders'],['review','reviews'],['plan','subscriptions'],['subscription','subscriptions'],['audit','audit'],['google','google'],['whatsapp','whatsapp'],['analytics','analytics'],['billing','billing'],['revenue','revenue'],['feature','featureflags'],['entitlement','featureflags'],['setting','settings'],['announcement','announcements'],['menu','menuqr'],['qr','menuqr'],['rbac','rbac'],['admin account','rbac'],['dangerous','dangerous'],['notification','notifications'],['alert','notifications']];
   const hit=routes.find(x=>q.includes(x[0]));
   if(hit)show(hit[1]);else alert('No matching Admin section found for: '+e.target.value);
  }
 });
 $('businessSearch').addEventListener('input',renderRows);$('businessStatus').addEventListener('change',renderRows);$('businessOpenStatus').addEventListener('change',renderRows);$('businessPlan').addEventListener('change',renderRows);$('businessSort').addEventListener('change',renderRows);$('userSearch').addEventListener('input',renderUsers);$('userRole').addEventListener('change',renderUsers);$('userBusiness').addEventListener('change',renderUsers);loadBusinesses();loadIntegrations();loadSystem();loadOverviewInsights();
 </script><script>
 document.addEventListener('click',async function(e){const button=e.target.closest('#adminLogout');if(!button)return;e.preventDefault();button.disabled=true;const label=button.querySelector('.txt');if(label)label.textContent='Signing out…';try{const response=await fetch('/api/admin/logout',{method:'POST',credentials:'same-origin',headers:{'Content-Type':'application/json'}});if(!response.ok)throw new Error('Unable to end the admin session. Please try again.');location.replace('/admin-login')}catch(error){button.disabled=false;if(label)label.textContent='Logout';const note=document.createElement('div');note.textContent=error.message;note.style.cssText='position:fixed;right:16px;bottom:16px;z-index:9999;background:#7f1d1d;color:#fff;padding:12px 16px;border-radius:10px;font-size:13px';document.body.appendChild(note);setTimeout(()=>note.remove(),4500)}});
 </script><script src="/admin-announcements.js"></script></body></html>`;
}
function install(app){
 if(installed)return;installed=true;

 originalGet.call(app,'/api/admin/push-config',async(req,res,next)=>{try{
  const user=await requireAdmin(req,res);if(!user)return;
  await ensureAdminPushTables(prisma);
  const lastDeliveryQuery=process.env.RLS_REQUEST_CONTEXT_ENABLED==='true'
   ? prisma.$queryRawUnsafe('SELECT * FROM private.get_own_admin_push_delivery_status()')
   : prisma.$queryRawUnsafe('SELECT "status","createdAt","lastError" FROM "AdminPushDelivery" WHERE "userId"=$1 ORDER BY "createdAt" DESC LIMIT 1',user.id);
  const [devices,last]=await Promise.all([
   prisma.$queryRawUnsafe('SELECT COUNT(*)::int AS count FROM "AdminPushSubscription" WHERE "userId"=$1 AND "enabled"=TRUE',user.id),
   lastDeliveryQuery
  ]);
  res.json({configured:adminPushConfigured(),publicKey:adminPushPublicKey(),deviceCount:Number(devices?.[0]?.count||0),lastDelivery:last?.[0]||null});
 }catch(e){next(e)}});
 originalPost.call(app,'/api/admin/push-subscriptions',async(req,res,next)=>{try{
  const user=await requireAdmin(req,res);if(!user)return;
  if(!adminPushConfigured())return res.status(503).json({error:'Device push delivery is not configured on the server.'});
  await ensureAdminPushTables(prisma);
  const body=await readAdminJsonBody(req),endpoint=String(body.endpoint||'').trim(),p256dh=String(body.keys?.p256dh||''),auth=String(body.keys?.auth||'');
  let parsed;try{parsed=new URL(endpoint)}catch{parsed=null}
  if(!parsed||parsed.protocol!=='https:'||endpoint.length>2048||!p256dh||!auth)return res.status(400).json({error:'Invalid browser push subscription.'});
  await prisma.$executeRawUnsafe(
   `INSERT INTO "AdminPushSubscription" ("id","userId","endpoint","p256dh","auth","expirationTime","userAgent","enabled","updatedAt")
    VALUES ($1,$2,$3,$4,$5,$6,$7,TRUE,CURRENT_TIMESTAMP)
    ON CONFLICT ("endpoint") DO UPDATE SET "userId"=$2,"p256dh"=$4,"auth"=$5,"expirationTime"=$6,"userAgent"=$7,"enabled"=TRUE,"updatedAt"=CURRENT_TIMESTAMP`,
   crypto.randomUUID(),user.id,endpoint,p256dh,auth,body.expirationTime?Number(body.expirationTime):null,String(req.headers['user-agent']||'').slice(0,300)
  );
  res.json({ok:true});
 }catch(e){next(e)}});
 originalPost.call(app,'/api/admin/push-unsubscribe',async(req,res,next)=>{try{
  const user=await requireAdmin(req,res);if(!user)return;
  await ensureAdminPushTables(prisma);
  const body=await readAdminJsonBody(req),endpoint=String(body.endpoint||'').trim();
  if(!endpoint)return res.status(400).json({error:'Device endpoint is required.'});
  await prisma.$executeRawUnsafe('DELETE FROM "AdminPushSubscription" WHERE "userId"=$1 AND "endpoint"=$2',user.id,endpoint);
  res.json({ok:true});
 }catch(e){next(e)}});
 originalPost.call(app,'/api/admin/push-test',async(req,res,next)=>{try{
  const user=await requireAdmin(req,res);if(!user)return;
  if(!adminPushConfigured())return res.status(503).json({error:'Device push delivery is not configured on the server.'});
  const result=await queueAdminPushEvent(prisma,{eventKey:'ADMIN_PUSH_TEST:'+user.id+':'+crypto.randomUUID(),title:'Repute Tech test notification',body:'Device push notifications are working for this admin device.',category:'TEST',url:'/admin-panel'},{userId:user.id});
  if(!result.queued)return res.status(400).json({error:'No device subscription is registered for this account.'});
  res.json({ok:true,queued:result.queued});
 }catch(e){next(e)}});
 originalGet.call(app,'/admin-panel',async(req,res,next)=>{try{if(!await sessionUser(req))return res.redirect('/admin-login');const user=await requireAdmin(req,res);if(!user)return;res.set('Cache-Control','no-store, no-cache, must-revalidate, proxy-revalidate');res.set('Pragma','no-cache');res.set('Expires','0');const rbacScript=`<script>(async()=>{try{const r=await fetch('/api/admin/permissions/me',{credentials:'include',cache:'no-store'});if(!r.ok)throw new Error('Admin permissions could not be loaded.');const d=await r.json(),p=new Set(d.permissions||[]),superAdmin=d.role==='SUPER_ADMIN';const map={overview:['MASTER_OVERVIEW_VIEW'],tenants:['TENANTS_VIEW'],users:['USERS_VIEW'],analytics:['PLATFORM_ANALYTICS_VIEW'],health:['BUSINESS_HEALTH_VIEW'],subscriptions:['SUBSCRIPTIONS_VIEW'],revenue:['REVENUE_VIEW','BILLING_VIEW'],featureflags:['FEATURE_FLAGS_VIEW'],settings:[],announcements:['ANNOUNCEMENTS_VIEW'],reviews:['REVIEWS_VIEW'],ai:['AI_USAGE_VIEW'],google:['GOOGLE_API_VIEW'],whatsapp:['WHATSAPP_API_VIEW'],webhooks:['WEBHOOKS_VIEW'],menuqr:['MENU_QR_VIEW'],orders:['ORDERS_VIEW'],invoices:['INVOICES_VIEW'],payouts:['PAYOUTS_VIEW'],audit:['AUDIT_LOGS_VIEW'],billing:['BILLING_TIERS_VIEW'],rbac:[],dangerous:[],notifications:['NOTIFICATIONS_VIEW'],kill:[]};const renderBlockedDashboard=(view)=>{const section=document.getElementById(view);if(!section)return;section.dataset.adminBlocked='true';section.hidden=true;section.classList.add('hidden');if(section.querySelector('.access-blocked-wrap'))return;const nav=document.querySelector('.side [data-view="'+view+'"]');const dashboardName=nav?.querySelector('.txt')?.textContent?.trim()||'this dashboard';const wrap=document.createElement('div');wrap.className='access-blocked-wrap';const card=document.createElement('div');card.className='access-blocked-card';const icon=document.createElement('div');icon.className='access-blocked-icon';icon.setAttribute('aria-hidden','true');icon.textContent='🔒';const badge=document.createElement('div');badge.className='access-blocked-badge';badge.textContent='ACCESS RESTRICTED';const heading=document.createElement('h2');heading.textContent='Dashboard blocked by owner';const message=document.createElement('p');message.textContent='Your Admin account has not been granted access to this dashboard. Its content is protected and cannot be opened with your current permissions.';const detail=document.createElement('p');detail.className='access-blocked-detail';detail.textContent='Requested area: '+dashboardName;const help=document.createElement('div');help.className='access-blocked-help';help.textContent='Please contact the Repute Tech owner or customer care to enquire about access.';card.append(icon,badge,heading,message,detail,help);wrap.append(card);section.replaceChildren(wrap);};if(!document.getElementById('adminBlockedDashboardStyles')){const style=document.createElement('style');style.id='adminBlockedDashboardStyles';style.textContent='.access-blocked-wrap{min-height:58vh;display:grid;place-items:center;padding:28px 12px}.access-blocked-card{width:min(620px,100%);padding:clamp(24px,4vw,42px);text-align:center;background:linear-gradient(155deg,#fff 0%,#fff7f7 100%);border:1px solid #f2b8bd;border-top:4px solid #dc454f;border-radius:18px;box-shadow:0 16px 42px rgba(127,29,29,.09)}.access-blocked-icon{width:68px;height:68px;margin:0 auto 16px;display:grid;place-items:center;border-radius:20px;background:#fee8e9;color:#b4232d;font-size:30px}.access-blocked-badge{display:inline-flex;padding:6px 11px;border-radius:999px;background:#fee8e9;color:#a61b28;font-size:10px;font-weight:800;letter-spacing:.12em}.access-blocked-card h2{margin:16px 0 10px;color:#8f1d27;font-size:clamp(20px,3vw,26px)}.access-blocked-card p{max-width:470px;margin:0 auto;color:#596273;line-height:1.7;font-size:13px}.access-blocked-card .access-blocked-detail{margin-top:18px;padding:11px 14px;border:1px solid #f3d1d3;border-radius:10px;background:#fff;color:#8f1d27;font-weight:700}.access-blocked-help{margin-top:18px;color:#7f2930;font-size:12px;font-weight:650}@media(max-width:640px){.access-blocked-wrap{min-height:50vh;padding:18px 8px}.access-blocked-card{border-radius:14px}}';document.head.append(style);}for(const [view,required] of Object.entries(map)){const allowed=superAdmin||(required.length>0&&required.some(k=>p.has(k)));const nav=document.querySelector('.side [data-view="'+view+'"]');if(nav)nav.hidden=!allowed;const section=document.getElementById(view);if(section){if(allowed){delete section.dataset.adminBlocked;section.hidden=false;}else{renderBlockedDashboard(view);}}}for(const group of document.querySelectorAll('.side .group')){let n=group.nextElementSibling,visible=false;while(n&&!n.classList.contains('group')){if(n.matches('.nav')&&!n.hidden)visible=true;n=n.nextElementSibling;}group.hidden=!visible;}const role=document.querySelector('.side .role');if(role)role.textContent=superAdmin?'SUPER ADMIN · PLATFORM OWNER':'ADMIN · LIMITED ACCESS';const exportBtn=document.getElementById('exportBtn');if(exportBtn)exportBtn.hidden=!(superAdmin||p.has('TENANTS_EXPORT'));const onboard=document.getElementById('onboardBtn');if(onboard)onboard.hidden=!(superAdmin||p.has('TENANTS_MANAGE'));const maintenance=document.getElementById('maintenanceBtn');if(maintenance)maintenance.hidden=!superAdmin;}catch(e){const main=document.querySelector('.content');if(main)main.innerHTML='<div class="card">Unable to verify your permissions. Refresh the page or contact a Super Admin.</div>';}})();</script>`;
res.type('html').send(adminPage().replace('</body>',rbacScript+'<script src="/manual-subscription-upi-admin.js"></script></body>'))}catch(e){next(e)}});
 originalGet.call(app,'/api/admin/permissions/me',async(req,res,next)=>{try{const user=await requireAdmin(req,res);if(!user)return;const access=await getAdminAccessForUser(prisma,user.id);res.set('Cache-Control','no-store');res.json({role:access.role,permissions:access.permissions,catalog:ADMIN_PERMISSION_CATALOG.filter(item=>!item.superAdminOnly)})}catch(e){next(e)}});
 originalGet.call(app,'/api/admin/new-businesses',async(req,res,next)=>{try{
  const user=await requireAdmin(req,res);if(!user)return;
  const since=new Date(Date.now()-7*24*60*60*1000);
  const [businesses,actions]=await Promise.all([
   prisma.business.findMany({where:{createdAt:{gte:since}},include:{subscription:{select:{plan:true,status:true}},members:{where:{role:'OWNER'},include:{user:{select:{name:true,email:true}}}}},orderBy:{createdAt:'desc'}}),
   prisma.$queryRawUnsafe('SELECT "alertKey","status" FROM "AdminAlertAction" WHERE "alertKey" LIKE \'NEW_BUSINESS:%\'')
  ]);
  const statusByKey=new Map(actions.map(x=>[x.alertKey,x.status]));
  const mapped=businesses.map(b=>{const owner=b.members?.[0]?.user;return {id:b.id,name:b.name,createdAt:b.createdAt,ownerName:owner?.name||null,ownerEmail:owner?.email||null,subscription:b.subscription?{plan:b.subscription.plan,status:b.subscription.status}:null,reviewStatus:statusByKey.get('NEW_BUSINESS:'+b.id)||'OPEN'};});
  res.json({businesses:mapped,pendingCount:mapped.filter(b=>b.reviewStatus!=='RESOLVED').length,windowDays:7});
 }catch(e){next(e)}});
 originalGet.call(app,'/api/admin/businesses',async(req,res,next)=>{try{
  const user=await requireAdmin(req,res);if(!user)return;
  if(process.env.RLS_ADMIN_TENANTS_LIST_ENABLED==='true'){
   const rows=await prisma.$queryRawUnsafe('SELECT private.get_admin_businesses_overview() AS "data"');
   if(!rows[0]?.data)throw new Error('Admin tenant overview unavailable');
   return res.json(rows[0].data);
  }
  const businesses=await prisma.business.findMany({select:{id:true,name:true,type:true,slug:true,isOpen:true,createdAt:true,adminFeatureFlags:true,subscription:{select:{plan:true,status:true,billingInterval:true,monthlyPrice:true,currentPeriodEnd:true}},members:{where:{role:'OWNER'},take:1,select:{user:{select:{name:true,email:true}}}},_count:{select:{members:true}}},orderBy:{createdAt:'desc'}});
  const mapped=businesses.map(b=>{const owner=b.members[0]?.user;return {id:b.id,name:b.name,type:b.type,slug:b.slug,isOpen:b.isOpen,createdAt:b.createdAt,memberCount:b._count.members,ownerName:owner?.name||null,ownerEmail:owner?.email||null,featureFlags:b.adminFeatureFlags||{},subscription:b.subscription?{plan:b.subscription.plan,status:b.subscription.status,billingInterval:b.subscription.billingInterval,monthlyPrice:b.subscription.monthlyPrice,currentPeriodEnd:b.subscription.currentPeriodEnd}:null}});
  const pendingPlanRequests=await prisma.planRequest.count({where:{status:'PENDING'}});
  res.json({businesses:mapped,pendingPlanRequests,adminRole:user.role});
 }catch(e){next(e)}});
 originalGet.call(app,'/api/admin/businesses/:businessId',async(req,res,next)=>{try{
  const user=await requireAdmin(req,res);if(!user)return;
  if(process.env.RLS_ADMIN_TENANT_DETAIL_ENABLED==='true'){
   const rows=await prisma.$queryRawUnsafe('SELECT private.get_admin_business_detail($1) AS "data"',req.params.businessId);
   if(!rows[0]?.data)return res.status(404).json({error:'Business not found'});
   return res.json(rows[0].data);
  }
  const b=await prisma.business.findUnique({where:{id:req.params.businessId},select:{id:true,name:true,type:true,slug:true,logoUrl:true,phone:true,website:true,isOpen:true,createdAt:true,subscription:{select:{plan:true,status:true,billingInterval:true,currentPeriodEnd:true,trialStartedAt:true,trialEndsAt:true}},locations:{select:{address:true}},members:{select:{id:true,role:true,user:{select:{id:true,name:true,email:true,role:true,createdAt:true}}}}}});
  if(!b)return res.status(404).json({error:'Business not found'});
  const members=b.members.map(m=>({id:m.id,role:m.role,user:m.user}));
  let savedBusinessAddress=null;
  try{
   const addressRows=await prisma.$queryRawUnsafe('SELECT address FROM "BusinessDetails" WHERE business_id = $1',b.id);
   savedBusinessAddress=addressRows?.[0]?.address||null;
  }catch(e){
   console.error('Admin business address lookup failed:',e?.message||e);
  }
  const flagRows=await prisma.$queryRawUnsafe('SELECT "adminFeatureFlags" FROM "Business" WHERE "id" = $1',b.id);
  let featureFlags=flagRows?.[0]?.adminFeatureFlags||{};
  if(typeof featureFlags==='string'){try{featureFlags=JSON.parse(featureFlags)}catch{featureFlags={}}}
  const pendingPlanRequest=await prisma.planRequest.findFirst({where:{businessId:b.id,status:'PENDING'},orderBy:{createdAt:'asc'}}); 
  const latestPlanRequest=await prisma.planRequest.findFirst({where:{businessId:b.id},orderBy:{createdAt:'desc'}});
  const planRequests=await prisma.planRequest.findMany({where:{businessId:b.id},orderBy:{createdAt:'desc'},take:50,select:{id:true,planCode:true,planName:true,price:true,billingInterval:true,status:true,paymentStatus:true,createdAt:true,approvedAt:true,rejectedAt:true}});

  let revenue={orderCount:0,paidOrderCount:0,totalOrderValue:0,paidRevenue:0,subscriptionRevenue:0,totalRevenue:0};
  try{
   const [orderCount,paidOrderCount,orderValue,paidOrderValue]=await Promise.all([
    prisma.order.count({where:{businessId:b.id}}),
    prisma.order.count({where:{businessId:b.id,paymentStatus:'PAID'}}),
    prisma.order.aggregate({where:{businessId:b.id},_sum:{total:true}}),
    prisma.order.aggregate({where:{businessId:b.id,paymentStatus:'PAID'},_sum:{total:true}})
   ]);
   const paidOrderRevenue=Number(paidOrderValue._sum.total||0);
   const paidSubscriptionAgg=await prisma.planRequest.aggregate({where:{businessId:b.id,status:'APPROVED',paymentStatus:'PAID'},_sum:{price:true}});
   const subscriptionRevenue=Number(paidSubscriptionAgg._sum.price||0);
   revenue={orderCount,paidOrderCount,totalOrderValue:Number(orderValue._sum.total||0),paidRevenue:paidOrderRevenue,subscriptionRevenue,totalRevenue:paidOrderRevenue+subscriptionRevenue};
  }catch(e){
   console.error('Admin business revenue load failed:',e?.message||e);
  }
  const customerCount=await prisma.customer.count({where:{businessId:b.id}});
  const customers=await prisma.customer.findMany({
   where:{businessId:b.id},
   orderBy:[{lastInteractionAt:'desc'},{createdAt:'desc'}],
   take:100,
   select:{id:true,name:true,phone:true,email:true,lastInteractionAt:true,createdAt:true,_count:{select:{orders:true}}}
  });
  const [recentOrders,recentInteractions]=await Promise.all([
   prisma.order.findMany({
    where:{businessId:b.id},
    orderBy:{createdAt:'desc'},
    take:10,
    select:{id:true,orderNumber:true,customerId:true,customerName:true,customerPhone:true,total:true,status:true,paymentStatus:true,createdAt:true}
   }),
   prisma.customerInteraction.findMany({
    where:{customer:{businessId:b.id}},
    orderBy:{createdAt:'desc'},
    take:10,
    select:{id:true,type:true,channel:true,createdAt:true,customer:{select:{id:true,name:true,phone:true,email:true}}}
   })
  ]);
  const recentActivity=[
   ...recentOrders.map(x=>({type:'ORDER',createdAt:x.createdAt,customerId:x.customerId,customerName:x.customerName,customerPhone:x.customerPhone,orderNumber:x.orderNumber,total:Number(x.total||0),status:x.status,paymentStatus:x.paymentStatus})),
   ...recentInteractions.map(x=>({type:'CUSTOMER_ACTIVITY',createdAt:x.createdAt,customerId:x.customerId,customerName:x.customer?.name||null,customerPhone:x.customer?.phone||null,channel:x.channel,activity:x.type}))
  ].sort((a,z)=>new Date(z.createdAt)-new Date(a.createdAt)).slice(0,20);
  res.json({
   id:b.id,name:b.name,type:b.type,slug:b.slug,logoUrl:b.logoUrl,
   phone:b.phone,website:b.website,isOpen:b.isOpen,createdAt:b.createdAt,
   address:savedBusinessAddress||b.locations?.[0]?.address||null,
   subscription:b.subscription,members,
   revenue,
   customerCount,
   customers,
   planRequests,
   recentActivity,
   featureFlags,
   googleConnections:0,
   whatsappConnected:false,
   whatsappStatus:'NOT CONNECTED',
   pendingPlanRequest:pendingPlanRequest?{id:pendingPlanRequest.id,planCode:pendingPlanRequest.planCode,planName:pendingPlanRequest.planName,price:pendingPlanRequest.price,billingInterval:pendingPlanRequest.billingInterval,paymentStatus:pendingPlanRequest.paymentStatus,createdAt:pendingPlanRequest.createdAt}:null,
   latestPlanRequest:latestPlanRequest?{id:latestPlanRequest.id,planCode:latestPlanRequest.planCode,planName:latestPlanRequest.planName,price:latestPlanRequest.price,billingInterval:latestPlanRequest.billingInterval,status:latestPlanRequest.status,paymentStatus:latestPlanRequest.paymentStatus,createdAt:latestPlanRequest.createdAt,approvedAt:latestPlanRequest.approvedAt,rejectedAt:latestPlanRequest.rejectedAt}:null
  });
 } catch(e) { next(e); }
 });

 originalGet.call(app,'/api/admin/businesses/:businessId/export',async(req,res,next)=>{try{
  const user=await requireAdminPermission(req,res,'TENANTS_EXPORT');if(!user)return;
const businessId=String(req.params.businessId||'');
  let b,members,locations,reviews,menus,menuItems,qrCodes,qrScans,customers,customerInteractions,consents,campaigns,whatsappConnection,campaignMessages,planRequests,subscription,notifications,reviewSyncLogs,orders,orderItems,googleConnections;
  if(process.env.RLS_ADMIN_TENANT_EXPORT_ENABLED==='true'){
   const rows=await prisma.$queryRawUnsafe('SELECT private.get_admin_business_export($1) AS "data"',businessId);
   const data=rows?.[0]?.data||null;
   if(!data||!data.business)return res.status(404).json({error:'Business not found'});
   b=data.business;
   members=data.members||[];locations=data.locations||[];reviews=data.reviews||[];menus=data.menus||[];
   menuItems=data.menuItems||[];qrCodes=data.qrCodes||[];qrScans=data.qrScans||[];customers=data.customers||[];
   customerInteractions=data.customerInteractions||[];consents=data.consents||[];campaigns=data.campaigns||[];
   whatsappConnection=data.whatsappConnection||null;campaignMessages=data.campaignMessages||[];
   planRequests=data.planRequests||[];subscription=data.subscription||null;notifications=data.notifications||[];
   reviewSyncLogs=data.reviewSyncLogs||[];orders=data.orders||[];orderItems=data.orderItems||[];
   googleConnections=data.googleConnections||[];
  }else{
   b=await prisma.business.findUnique({where:{id:businessId},select:{id:true,name:true,type:true,slug:true,phone:true,website:true,isOpen:true,createdAt:true,aiTone:true,aiLanguage:true,aiAutoDraft:true,aiRequireApproval:true}});
   if(!b)return res.status(404).json({error:'Business not found'});
   [members,locations,reviews,menus,menuItems,qrCodes,qrScans,customers,customerInteractions,consents,campaigns,whatsappConnection,campaignMessages,planRequests,subscription,notifications,reviewSyncLogs,orders,orderItems,googleConnections]=await Promise.all([
    prisma.businessMember.findMany({where:{businessId},select:{id:true,userId:true,role:true,user:{select:{id:true,name:true,email:true,role:true,createdAt:true}}}}),
    prisma.location.findMany({where:{businessId},select:{id:true,name:true,address:true,googleLocationId:true,googleAccountId:true,lastReviewSyncAt:true}}),
    prisma.review.findMany({where:{businessId},select:{id:true,locationId:true,authorName:true,rating:true,text:true,sentiment:true,replyStatus:true,source:true,createdAt:true,publishedAt:true}}),
    prisma.menu.findMany({where:{businessId},select:{id:true,name:true,isPublished:true,createdAt:true,updatedAt:true}}),
    prisma.menuItem.findMany({where:{menu:{businessId}},select:{id:true,menuId:true,name:true,description:true,price:true,available:true,category:true}}),
    prisma.smartQr.findMany({where:{businessId},select:{id:true,name:true,slug:true,destination:true,scanCount:true,isActive:true}}),
    prisma.qrScan.findMany({where:{qr:{businessId}},select:{id:true,qrId:true,scannedAt:true,source:true,userAgent:true,referrer:true}}),
    prisma.customer.findMany({where:{businessId},select:{id:true,name:true,phone:true,email:true,notes:true,lastInteractionAt:true,createdAt:true}}),
    prisma.customerInteraction.findMany({where:{customer:{businessId}},select:{id:true,customerId:true,type:true,channel:true,createdAt:true}}),
    prisma.consent.findMany({where:{customer:{businessId}},select:{id:true,customerId:true,type:true,granted:true,grantedAt:true,revokedAt:true}}),
    prisma.campaign.findMany({where:{businessId},select:{id:true,name:true,message:true,status:true,scheduledAt:true,sentCount:true,deliveredCount:true,failedCount:true}}),
    prisma.whatsAppConnection.findUnique({where:{businessId},select:{id:true,businessId:true,phoneNumberId:true,wabaId:true,displayPhone:true,tokenExpiresAt:true,connectedAt:true,status:true}}),
    prisma.campaignMessage.findMany({where:{campaign:{businessId}},select:{id:true,campaignId:true,customerId:true,toPhone:true,status:true,sentAt:true,deliveredAt:true,readAt:true,createdAt:true}}),
    prisma.planRequest.findMany({where:{businessId},select:{id:true,planCode:true,planName:true,price:true,billingInterval:true,status:true,paymentStatus:true,createdAt:true,approvedAt:true,rejectedAt:true}}),
    prisma.subscription.findUnique({where:{businessId},select:{id:true,plan:true,status:true,monthlyPrice:true,billingInterval:true,provider:true,currentPeriodEnd:true,trialStartedAt:true,trialEndsAt:true}}),
    prisma.notification.findMany({where:{businessId},select:{id:true,userId:true,type:true,title:true,message:true,readAt:true,createdAt:true}}),
    prisma.reviewSyncLog.findMany({where:{businessId},select:{id:true,locationId:true,status:true,provider:true,imported:true,updated:true,error:true,createdAt:true}}),
    prisma.order.findMany({where:{businessId},select:{id:true,orderNumber:true,customerId:true,customerName:true,customerPhone:true,fulfilmentType:true,status:true,paymentStatus:true,paymentMethod:true,total:true,createdAt:true,updatedAt:true}}),
    prisma.orderItem.findMany({where:{order:{businessId}},select:{id:true,orderId:true,menuItemId:true,itemName:true,quantity:true,unitPrice:true,lineTotal:true}}),
    prisma.googleConnection.findMany({where:{businessId},select:{id:true,userId:true,businessId:true,googleAccountId:true,expiresAt:true,scope:true,createdAt:true,updatedAt:true}})
   ]);
  }
  const sheets=[
   {name:'Business Info',rows:[['Field','Value'],['Business ID',b.id],['Business Name',b.name],['Business Type',b.type],['Slug',b.slug],['Phone',b.phone],['Website',b.website],['Status',b.isOpen?'OPEN':'CLOSED'],['Created',b.createdAt],['AI Tone',b.aiTone],['AI Language',b.aiLanguage],['AI Auto Draft',b.aiAutoDraft],['AI Require Approval',b.aiRequireApproval]]},
   {name:'Owners Members',rows:tableRows(['Member ID','User ID','Name','Email','Role','User Created'],members,[x=>x.id,x=>x.userId,x=>x.user?.name,x=>x.user?.email,x=>x.role,x=>x.user?.createdAt])},
   {name:'Locations',rows:tableRows(['ID','Name','Address','Google Location ID','Google Account ID','Last Review Sync'],locations,['id','name','address','googleLocationId','googleAccountId','lastReviewSyncAt'])},
   {name:'Customers',rows:tableRows(['ID','Name','Phone','Email','Notes','Last Interaction','Created'],customers,['id','name','phone','email','notes','lastInteractionAt','createdAt'])},
   {name:'Customer Activity',rows:tableRows(['ID','Customer ID','Type','Channel','Created'],customerInteractions,['id','customerId','type','channel','createdAt'])},
   {name:'Customer Consents',rows:tableRows(['ID','Customer ID','Type','Granted','Granted At','Revoked At'],consents,['id','customerId','type','granted','grantedAt','revokedAt'])},
   {name:'Orders',rows:tableRows(['ID','Order Number','Customer ID','Customer Name','Phone','Fulfilment','Status','Payment Status','Payment Method','Total','Created','Updated'],orders,['id','orderNumber','customerId','customerName','customerPhone','fulfilmentType','status','paymentStatus','paymentMethod',x=>Number(x.total||0),'createdAt','updatedAt'])},
   {name:'Order Items',rows:tableRows(['ID','Order ID','Menu Item ID','Item Name','Quantity','Unit Price','Line Total'],orderItems,['id','orderId','menuItemId','itemName','quantity',x=>Number(x.unitPrice||0),x=>Number(x.lineTotal||0)])},
   {name:'Reviews',rows:tableRows(['ID','Location ID','Author','Rating','Text','Sentiment','Reply Status','Source','Created','Published'],reviews,['id','locationId','authorName','rating','text','sentiment','replyStatus','source','createdAt','publishedAt'])},
   {name:'Menus',rows:tableRows(['ID','Name','Published','Created','Updated'],menus,['id','name','isPublished','createdAt','updatedAt'])},
   {name:'Menu Items',rows:tableRows(['ID','Menu ID','Name','Description','Price','Available','Category'],menuItems,['id','menuId','name','description',x=>Number(x.price||0),'available','category'])},
   {name:'QR Codes',rows:tableRows(['ID','Name','Slug','Destination','Scan Count','Active'],qrCodes,['id','name','slug',x=>exportJson(x.destination), 'scanCount','isActive'])},
   {name:'QR Scans',rows:tableRows(['ID','QR ID','Scanned At','Source','User Agent','Referrer'],qrScans,['id','qrId','scannedAt','source','userAgent','referrer'])},
   {name:'Campaigns',rows:tableRows(['ID','Name','Message','Status','Scheduled','Sent','Delivered','Failed'],campaigns,['id','name','message','status','scheduledAt','sentCount','deliveredCount','failedCount'])},
   {name:'Campaign Messages',rows:tableRows(['ID','Campaign ID','Customer ID','To Phone','Status','Sent','Delivered','Read','Created'],campaignMessages,['id','campaignId','customerId','toPhone','status','sentAt','deliveredAt','readAt','createdAt'])},
   {name:'Subscription',rows:tableRows(['ID','Plan','Status','Monthly Price','Interval','Provider','Current Period End','Trial Started','Trial Ends'],subscription?[subscription]:[],['id','plan','status',x=>Number(x.monthlyPrice||0),'billingInterval','provider','currentPeriodEnd','trialStartedAt','trialEndsAt'])},
   {name:'Plan Requests',rows:tableRows(['ID','Plan Code','Plan Name','Price','Interval','Status','Payment Status','Requested','Approved','Rejected'],planRequests,['id','planCode','planName',x=>Number(x.price||0),'billingInterval','status','paymentStatus','createdAt','approvedAt','rejectedAt'])},
   {name:'Google Connections',rows:tableRows(['ID','User ID','Business ID','Google Account ID','Expires','Scope','Created','Updated'],googleConnections,['id','userId','businessId','googleAccountId','expiresAt','scope','createdAt','updatedAt'])},
   {name:'WhatsApp Connection',rows:tableRows(['ID','Business ID','Phone Number ID','WABA ID','Display Phone','Token Expires','Connected','Status'],whatsappConnection?[whatsappConnection]:[],['id','businessId','phoneNumberId','wabaId','displayPhone','tokenExpiresAt','connectedAt','status'])},
   {name:'Notifications',rows:tableRows(['ID','User ID','Type','Title','Message','Read At','Created'],notifications,['id','userId','type','title','message','readAt','createdAt'])},
   {name:'Review Sync Logs',rows:tableRows(['ID','Location ID','Status','Provider','Imported','Updated','Error','Created'],reviewSyncLogs,['id','locationId','status','provider','imported','updated','error','createdAt'])}
  ];
  const xlsx=makeXlsx(sheets);
  await prisma.auditLog.create({data:{actorUserId:user.id,action:'ADMIN_BUSINESS_DATA_EXPORTED',entity:'Business',entityId:b.id,metadata:{businessName:b.name,format:'xlsx',sheetCount:sheets.length}}});
  const safeName=String(b.name||'business').replace(/[^a-z0-9_-]+/gi,'-').replace(/^-+|-+$/g,'').slice(0,60)||'business';
  res.status(200).set({'Content-Type':'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet','Content-Disposition':'attachment; filename="'+safeName+'-data.xlsx"','Content-Length':String(xlsx.length),'Cache-Control':'no-store'}).send(xlsx);
 }catch(e){next(e)}});

 originalPost.call(app,'/api/admin/businesses/:businessId/status',async(req,res,next)=>{try{
  const user=await requireAdmin(req,res);if(!user)return;
  const body=await readAdminJsonBody(req);
  const isOpen=body?.isOpen;
  if(typeof isOpen!=='boolean')return res.status(400).json({error:'isOpen must be true or false'});
  let business,updated;
  if(process.env.RLS_ADMIN_TENANT_MUTATIONS_ENABLED==='true'){
    const rows=await prisma.$queryRawUnsafe('SELECT private.set_admin_business_status($1,$2) AS "data"',req.params.businessId,isOpen);
    business=rows?.[0]?.data||null;
    if(!business)return res.status(404).json({error:'Business not found'});
    updated={isOpen:Boolean(business.isOpen)};
  }else{
    business=await prisma.business.findUnique({where:{id:req.params.businessId},select:{id:true,name:true}});
    if(!business)return res.status(404).json({error:'Business not found'});
    updated=await prisma.business.update({where:{id:business.id},data:{isOpen}});
  }
  await prisma.auditLog.create({data:{actorUserId:user.id,action:isOpen?'ADMIN_BUSINESS_OPENED':'ADMIN_BUSINESS_CLOSED',entity:'Business',entityId:business.id,metadata:{isOpen}}});
  if(!isOpen)await queueAdminPushEvent(prisma,{eventKey:'BUSINESS_CLOSED:'+business.id+':'+new Date().toISOString(),title:'Business marked closed',body:`${business.name} has been marked closed in the Super Admin dashboard.`,category:'BUSINESS',url:'/admin-panel'}).catch(e=>console.error('Business health push queue failed:',e?.message||e));
  res.json({ok:true,isOpen:Boolean(updated.isOpen)});
}catch(e){next(e)}});

 originalPost.call(app,'/api/admin/businesses/:businessId/features',async(req,res,next)=>{try{
  const user=await requireAdmin(req,res);if(!user)return;
  const body=await readAdminJsonBody(req);
  const feature=String(body?.feature||'').toUpperCase();
  const enabled=body?.enabled;
  if(!ADMIN_FEATURE_KEYS.includes(feature))return res.status(400).json({error:'Unknown feature control'});
  if(typeof enabled!=='boolean')return res.status(400).json({error:'enabled must be true or false'});
  let business,flags;
  if(process.env.RLS_ADMIN_TENANT_MUTATIONS_ENABLED==='true'){
    const rows=await prisma.$queryRawUnsafe('SELECT private.set_admin_business_feature_flag($1,$2,$3) AS "data"',req.params.businessId,feature,enabled);
    const result=rows?.[0]?.data||null;
    if(!result)return res.status(404).json({error:'Business not found'});
    business={id:result.id,name:result.name};
    flags=result.featureFlags||{};
  }else{
    business=await prisma.business.findUnique({where:{id:req.params.businessId},select:{id:true,name:true}});
    if(!business)return res.status(404).json({error:'Business not found'});
    const currentRows=await prisma.$queryRawUnsafe('SELECT COALESCE("adminFeatureFlags", \'{}\'::jsonb) AS flags FROM "Business" WHERE "id" = $1',business.id);
    flags=currentRows?.[0]?.flags||{};
    if(typeof flags==='string'){try{flags=JSON.parse(flags)}catch{flags={}}}
    flags={...flags,[feature]:enabled};
    await prisma.$executeRawUnsafe('UPDATE "Business" SET "adminFeatureFlags" = $1::jsonb WHERE "id" = $2',JSON.stringify(flags),business.id);
  }
  if(feature==='WHATSAPP'){
    const connection=await prisma.whatsAppConnection.findUnique({where:{businessId:business.id}});
    if(connection){
      const nextStatus=enabled?(connection.accessTokenEnc?'CONNECTED':'DISCONNECTED'):'DISABLED';
      await prisma.whatsAppConnection.update({where:{businessId:business.id},data:{status:nextStatus}});
    }
  }
  await prisma.auditLog.create({data:{actorUserId:user.id,action:enabled?'ADMIN_FEATURE_ENABLED':'ADMIN_FEATURE_DISABLED',entity:'Business',entityId:business.id,metadata:{feature,enabled}}});
  if(!enabled)await queueAdminPushEvent(prisma,{eventKey:'BUSINESS_FEATURE_DISABLED:'+business.id+':'+feature+':'+new Date().toISOString().slice(0,16),title:'Business feature disabled',body:`${feature} was disabled for ${business.name}.`,category:'BUSINESS',url:'/admin-panel'}).catch(e=>console.error('Feature status push queue failed:',e?.message||e));
  res.json({ok:true,feature,enabled,flags});
}catch(e){next(e)}});

 originalPost.call(app,'/api/admin/businesses/:businessId/delete',async(_req,res)=>res.status(410).json({error:'Direct business deletion is disabled. Use the Dangerous Actions approval workflow; a second Super Admin must approve.'}));

 originalPost.call(app,'/api/admin/businesses/:businessId/reset-password',async(req,res,next)=>{try{
  const user=await requireAdmin(req,res);if(!user)return;
  const body=await readAdminJsonBody(req);
  const password=typeof body?.password==='string'?body.password:'';
  if(password.length<8||password.length>200)return res.status(400).json({error:'Password must be between 8 and 200 characters'});
  const passwordHash=hashPassword(password);
  const adminToken=getCookie(req,'rp_admin_session');
  const adminTokenHash=adminToken?tokenHash(adminToken):null;
  const rows=await prisma.$queryRawUnsafe(
    'SELECT private.reset_admin_business_owner_password($1,$2,$3,$4) AS "data"',
    req.params.businessId,passwordHash,adminTokenHash,crypto.randomUUID()
  );
  const result=rows?.[0]?.data||null;
  if(!result)return res.status(404).json({error:'Business not found'});
  if(!Number(result.ownerCount||0))return res.status(400).json({error:'No business owner account found'});
  res.json({ok:true});
}catch(e){next(e)}});

 originalGet.call(app,'/api/admin/subscription-payment-ledger',async(req,res,next)=>{try{
  const user=await requireAdminPermission(req,res,'PAYMENTS_VIEW');if(!user)return;
  await ensureCustomPlanRequestColumns();
  const requests=await prisma.planRequest.findMany({include:{business:{include:{members:{where:{role:'OWNER'},include:{user:{select:{name:true,email:true}}}}}},user:{select:{name:true,email:true}}},orderBy:{createdAt:'desc'}});
  const ids=requests.map(x=>x.id);
  const logs=ids.length?await prisma.auditLog.findMany({where:{entity:'PlanRequest',entityId:{in:ids},action:'ADMIN_SUBSCRIPTION_PAYMENT_RECORDED'},orderBy:{createdAt:'desc'}}):[];
  const refundLogs=ids.length?await prisma.auditLog.findMany({where:{entity:'PlanRequest',entityId:{in:ids},action:'ADMIN_SUBSCRIPTION_REFUND_RECORDED'},orderBy:{createdAt:'desc'}}):[];
  const latest=new Map();for(const log of logs){if(!latest.has(log.entityId))latest.set(log.entityId,log.metadata||{})}
  const refundsByRequest=new Map();for(const log of refundLogs){const list=refundsByRequest.get(log.entityId)||[];list.push({amount:Number(log.metadata?.amount||0),method:log.metadata?.method||'',reference:log.metadata?.reference||'',reason:log.metadata?.reason||'',createdAt:log.createdAt});refundsByRequest.set(log.entityId,list)}
  const records=requests.map(x=>{const owner=x.business.members[0]?.user,meta=latest.get(x.id)||{},refunds=refundsByRequest.get(x.id)||[],refundedAmount=refunds.reduce((sum,item)=>sum+item.amount,0),paidAmount=Number(meta.amountReceived??x.price??0);return {id:x.id,businessId:x.businessId,businessName:x.business.name,businessType:x.business.type,ownerName:owner?.name||x.ownerName||x.user?.name||null,ownerEmail:owner?.email||x.user?.email||null,requesterName:x.user?.name||null,requesterEmail:x.user?.email||null,planCode:x.planCode,planName:x.planName,billingInterval:x.billingInterval,price:Number(x.price||0),isCustom:Boolean(x.isCustom),customDetails:x.customDetails||'',requestStatus:x.status,paymentStatus:x.paymentStatus==='MANUAL'?'PENDING':x.paymentStatus,paidAt:x.paidAt,approvedAt:x.approvedAt,rejectedAt:x.rejectedAt,rejectionReason:x.rejectionReason,amountReceived:meta.amountReceived??null,paymentMethod:meta.paymentMethod||null,reference:meta.reference||null,notes:meta.notes||null,refunds,refundedAmount,refundBalance:Math.max(0,paidAmount-refundedAmount),createdAt:x.createdAt}}).map(x=>x.paymentStatus==='PAID'&&!x.amountReceived?{...x,amountReceived:x.price,refundBalance:Math.max(0,x.price-x.refundedAmount)}:x);
  const approved=records.filter(x=>x.requestStatus==='APPROVED');
  const now=new Date(),monthStart=new Date(now.getFullYear(),now.getMonth(),1);
  const totalReceived=approved.filter(x=>x.paymentStatus==='PAID').reduce((sum,x)=>sum+Number(x.amountReceived??x.price??0),0);
  const thisMonthReceived=approved.filter(x=>x.paymentStatus==='PAID'&&x.paidAt&&new Date(x.paidAt)>=monthStart).reduce((sum,x)=>sum+Number(x.amountReceived??x.price??0),0);
  const outstanding=approved.filter(x=>x.paymentStatus!=='PAID').reduce((sum,x)=>sum+Number(x.price||0),0);
  const totalRefunded=records.reduce((sum,x)=>sum+Number(x.refundedAmount||0),0);
  const reconciliationIssues=[];
  let overdueCount=0,overdueAmount=0,failedCount=0,expiredCount=0,missingDetailsCount=0,amountMismatchCount=0;
  for(const record of records){
   const ageDays=Math.max(0,Math.floor((now.getTime()-new Date(record.createdAt).getTime())/86400000));
   const meta=latest.get(record.id)||{};
   const base={businessName:record.businessName,ownerEmail:record.ownerEmail,planName:record.planName||record.planCode,amount:Number(record.amountReceived??record.price??0),expectedAmount:Number(record.price||0),paymentStatus:record.paymentStatus,requestStatus:record.requestStatus,ageLabel:ageDays+' day'+(ageDays===1?'':'s')};
   if(record.requestStatus==='APPROVED'&&record.paymentStatus!=='PAID'&&ageDays>=7){
    overdueCount++;overdueAmount+=Number(record.price||0);
    reconciliationIssues.push({...base,issue:'Bill overdue for 7+ days',severity:'WARN'});
   }
   if(record.paymentStatus==='FAILED'){
    failedCount++;reconciliationIssues.push({...base,issue:'Payment marked failed — follow up required',severity:'HIGH'});
   }
   if(record.paymentStatus==='EXPIRED'){
    expiredCount++;reconciliationIssues.push({...base,issue:'Payment expired — renewal or retry may be needed',severity:'WARN'});
   }
   if(record.paymentStatus==='PAID'){
    const reasons=[];
    const hasAuditDetails=Object.keys(meta).length>0;
    if(!hasAuditDetails||meta.amountReceived==null||!meta.paymentMethod){
     missingDetailsCount++;
     reasons.push('Historical payment method / reference details were not captured');
    }
    if(meta.amountReceived!=null&&Math.abs(Number(meta.amountReceived)-Number(record.price||0))>0.01){
     amountMismatchCount++;
     reasons.push('Recorded amount differs from plan price');
    }
    if(!record.paidAt)reasons.push('Payment date unavailable');
    if(reasons.length){
     const mismatch=reasons.some(reason=>reason==='Recorded amount differs from plan price');
     reconciliationIssues.push({...base,amount:meta.amountReceived??record.amountReceived??record.price,issue:reasons.join(' · '),severity:mismatch?'HIGH':'WARN',ageLabel:record.paidAt?'Paid '+new Date(record.paidAt).toLocaleDateString('en-IN'):'Historical date unavailable'});
    }
   }
  }
  reconciliationIssues.sort((a,b)=>(a.severity==='HIGH'?0:1)-(b.severity==='HIGH'?0:1));
  const reconciliation={overdueCount,overdueAmount,failedCount,expiredCount,missingDetailsCount,amountMismatchCount,issues:reconciliationIssues.slice(0,100)};
  res.json({records,totalReceived,thisMonthReceived,outstanding,totalRefunded,reconciliation});
 }catch(e){next(e)}});
 originalPost.call(app,'/api/admin/plan-requests/:requestId/refunds',async(req,res,next)=>{try{
  const user=await requireAdminPermission(req,res,'PAYMENTS_REFUND');if(!user)return;
  const body=await readAdminJsonBody(req);
  const request=await prisma.planRequest.findUnique({where:{id:req.params.requestId}});
  if(!request)return res.status(404).json({error:'Plan request not found'});
  if(request.status!=='APPROVED'||request.paymentStatus!=='PAID')return res.status(400).json({error:'Only approved, paid subscription payments can be refunded'});
  const amount=Number(body?.amount);
  if(!Number.isFinite(amount)||amount<=0)return res.status(400).json({error:'Enter a valid refund amount greater than zero'});
  const method=String(body?.method||'').trim().slice(0,40);
  const reference=String(body?.reference||'').trim().slice(0,120);
  const reason=String(body?.reason||'').trim().slice(0,500);
  if(!method)return res.status(400).json({error:'Refund method is required'});
  if(!reason)return res.status(400).json({error:'Refund reason is required'});
  const paymentLogs=await prisma.auditLog.findMany({where:{entity:'PlanRequest',entityId:request.id,action:'ADMIN_SUBSCRIPTION_PAYMENT_RECORDED'},orderBy:{createdAt:'desc'},take:1});
  const originalAmount=Number(paymentLogs[0]?.metadata?.amountReceived??request.price??0);
  const result=await prisma.$transaction(async tx=>{
   const existing=await tx.auditLog.findMany({where:{entity:'PlanRequest',entityId:request.id,action:'ADMIN_SUBSCRIPTION_REFUND_RECORDED'}});
   const alreadyRefunded=existing.reduce((sum,log)=>sum+Number(log.metadata?.amount||0),0);
   const remaining=Math.max(0,originalAmount-alreadyRefunded);
   if(amount>remaining+0.001)throw new Error('Refund exceeds remaining refundable balance of ₹'+remaining.toFixed(2));
   const created=await tx.auditLog.create({data:{actorUserId:user.id,action:'ADMIN_SUBSCRIPTION_REFUND_RECORDED',entity:'PlanRequest',entityId:request.id,metadata:{businessId:request.businessId,amount,method,reference,reason,originalAmount,remainingAfter:Math.max(0,remaining-amount)}}});
   return {id:created.id,amount,method,reference,reason,createdAt:created.createdAt,refundedAmount:alreadyRefunded+amount,refundBalance:Math.max(0,remaining-amount)};
  });
  res.json({ok:true,refund:result});
 }catch(e){if(String(e?.message||'').startsWith('Refund exceeds remaining'))return res.status(400).json({error:e.message});next(e)}});

 originalPost.call(app,'/api/admin/plan-requests/:requestId/payment-status',async(req,res,next)=>{try{
  const user=await requireAdminPermission(req,res,'PAYMENTS_VERIFY');if(!user)return;
  await ensureCustomPlanRequestColumns();
  const body=await readAdminJsonBody(req);
  const paymentStatus=String(body?.paymentStatus||'').trim().toUpperCase();
  if(paymentStatus==='PAID'&&!(await requireAdminPermission(req,res,'PAYMENTS_APPROVE')))return;
  const allowed=['PENDING','PAID','FAILED','EXPIRED'];
  if(paymentStatus==='MANUAL')return res.status(400).json({error:'MANUAL is no longer a valid payment status; use PENDING'});
  if(!allowed.includes(paymentStatus))return res.status(400).json({error:'Invalid payment status'});
  const request=await prisma.planRequest.findUnique({where:{id:req.params.requestId}});
  if(!request)return res.status(404).json({error:'Plan request not found'});
  const details=body?.paymentDetails&&typeof body.paymentDetails==='object'?body.paymentDetails:null;
  if(details&&paymentStatus!=='PAID')return res.status(400).json({error:'Payment details can only be submitted when marking a bill PAID'});
  if(details&&request.paymentStatus==='PAID')return res.status(409).json({error:'This subscription payment is already recorded; duplicate confirmation blocked'});
  const amountReceived=details?Number(details.amountReceived):null;
  if(details&&(!Number.isFinite(amountReceived)||amountReceived<=0))return res.status(400).json({error:'Enter a valid amount received'});
  const paymentMethod=details?String(details.paymentMethod||'').trim().slice(0,40):null;
  if(details&&!paymentMethod)return res.status(400).json({error:'Payment method is required'});
  const reference=details?String(details.reference||'').trim().slice(0,120):null;
  const notes=details?String(details.notes||'').trim().slice(0,1000):null;
  const paidAt=paymentStatus==='PAID'?(request.paymentStatus==='PAID'&&request.paidAt?request.paidAt:new Date()):null;
  const updated=await prisma.$transaction(async tx=>{
   const changed=await tx.planRequest.update({where:{id:request.id},data:{paymentStatus,paidAt}});
   await tx.auditLog.create({data:{actorUserId:user.id,action:'ADMIN_PLAN_PAYMENT_STATUS_CHANGED',entity:'PlanRequest',entityId:request.id,metadata:{businessId:request.businessId,paymentStatus,paidAt:paidAt?.toISOString()||null}}});
   if(details)await tx.auditLog.create({data:{actorUserId:user.id,action:'ADMIN_SUBSCRIPTION_PAYMENT_RECORDED',entity:'PlanRequest',entityId:request.id,metadata:{businessId:request.businessId,amountReceived,paymentMethod,reference,notes,paidAt:paidAt.toISOString(),planCode:request.planCode,planName:request.planName,billingInterval:request.billingInterval}}});
   return changed;
  });
  await queueAdminPushEvent(prisma,{eventKey:'PLAN_PAYMENT_STATUS:'+request.id+':'+paymentStatus+':'+updated.updatedAt.toISOString(),title:'Subscription payment status updated',body:`A subscription payment status changed to ${paymentStatus}.`,category:'PAYMENT',url:'/admin-panel'}).catch(e=>console.error('Payment status push queue failed:',e?.message||e));
  res.json({ok:true,request:updated});
}catch(e){next(e)}});

 originalPost.call(app,'/api/admin/pending-plan-requests/:requestId/reject',async(req,res,next)=>{try{
  const user=await requireAdminPermission(req,res,'SUBSCRIPTIONS_ACTIVATE');if(!user)return;
  const body=await readAdminJsonBody(req);
  const reason=String(body?.reason||'').trim();
  if(!reason)return res.status(400).json({error:'Rejection reason is required'});
  const request=await prisma.planRequest.findUnique({where:{id:req.params.requestId}});
  if(!request)return res.status(404).json({error:'Plan request not found'});
  if(request.status!=='PENDING')return res.status(400).json({error:'This plan request is no longer pending'});
  const rejected=await prisma.planRequest.update({where:{id:request.id},data:{status:'REJECTED',rejectionReason:reason,rejectedAt:new Date()}});
  await prisma.auditLog.create({data:{actorUserId:user.id,action:'REJECT_PLAN_REQUEST',entity:'PlanRequest',entityId:request.id,metadata:{businessId:request.businessId,reason}}});
  await queueAdminPushEvent(prisma,{eventKey:'PLAN_REQUEST_REJECTED:'+request.id,title:'Subscription request rejected',body:'A pending subscription request was rejected.',category:'SUBSCRIPTION',url:'/admin-panel'}).catch(e=>console.error('Plan rejection push queue failed:',e?.message||e));
  res.json({ok:true,request:rejected});
}catch(e){next(e)}});

 originalGet.call(app,'/api/admin/trials',async(req,res,next)=>{try{
  const user=await requireAdminPermission(req,res,'SUBSCRIPTIONS_VIEW');if(!user)return;
  const subs=await prisma.subscription.findMany({where:{status:'TRIAL'},include:{business:{include:{members:{where:{role:'OWNER'},include:{user:{select:{name:true,email:true}}}}}}},orderBy:{trialEndsAt:'asc'}});
  const now=Date.now();
  const trials=subs.map(s=>{const owner=s.business.members[0]?.user;const daysRemaining=Math.max(0,Math.ceil((new Date(s.trialEndsAt||0).getTime()-now)/(24*60*60*1000)));return {id:s.id,businessId:s.businessId,businessName:s.business.name,businessType:s.business.type,isOpen:s.business.isOpen,ownerName:owner?.name||null,ownerEmail:owner?.email||null,plan:s.plan,billingInterval:s.billingInterval,monthlyPrice:s.monthlyPrice,trialStartedAt:s.trialStartedAt,trialEndsAt:s.trialEndsAt,daysRemaining}});
  res.json({trials});
 }catch(e){next(e)}});

 originalGet.call(app,'/api/admin/pending-plan-requests',async(req,res,next)=>{try{
  const user=await requireAdminPermission(req,res,'SUBSCRIPTIONS_VIEW');if(!user)return;
  await ensureCustomPlanRequestColumns();
  const requests=await prisma.planRequest.findMany({where:{status:'PENDING',isCustom:false},include:{business:{include:{members:{where:{role:'OWNER'},include:{user:{select:{name:true,email:true}}}}}},user:{select:{name:true,email:true}}},orderBy:{createdAt:'asc'}});
  const mapped=requests.map(x=>{const owner=x.business.members[0]?.user;return {id:x.id,businessId:x.businessId,businessName:x.business.name,businessType:x.business.type,ownerName:owner?.name||null,ownerEmail:owner?.email||null,requesterName:x.user?.name||null,requesterEmail:x.user?.email||null,planCode:x.planCode,planName:x.planName,price:x.price,billingInterval:x.billingInterval,status:x.status,paymentStatus:x.paymentStatus,createdAt:x.createdAt}});
  res.json({requests:mapped});
 }catch(e){next(e)}});

 originalPost.call(app,'/api/admin/custom-plan-requests/:requestId/quote',async(req,res,next)=>{try{
  const user=await requireAdminPermission(req,res,'SUBSCRIPTIONS_MANAGE');if(!user)return;
  const body=await readAdminJsonBody(req);const planName=String(body?.planName||'').trim();const billingInterval=String(body?.billingInterval||'').trim().toUpperCase();const price=Number(body?.price);const customDetails=String(body?.customDetails||'').trim().slice(0,1500);
  if(!planName||planName.length>80||!['MONTH','YEAR'].includes(billingInterval)||!Number.isFinite(price)||price<0)return res.status(400).json({error:'Invalid custom quotation'});
  const request=await prisma.planRequest.findUnique({where:{id:req.params.requestId}});
  if(!request||!request.isCustom)return res.status(404).json({error:'Custom plan request not found'});
  if(request.status!=='PENDING')return res.status(400).json({error:'This custom plan request is no longer pending'});
  const updated=await prisma.planRequest.update({where:{id:request.id},data:{planName,price,billingInterval,customDetails}});
  await prisma.auditLog.create({data:{actorUserId:user.id,action:'UPDATE_CUSTOM_PLAN_QUOTE',entity:'PlanRequest',entityId:request.id,metadata:{businessId:request.businessId,planName,billingInterval,price}}});
  res.json({ok:true,request:updated});
 }catch(e){next(e)}});

 originalGet.call(app,'/api/admin/custom-plan-requests',async(req,res,next)=>{try{
  const user=await requireAdminPermission(req,res,'SUBSCRIPTIONS_VIEW');if(!user)return;
  const requests=await prisma.planRequest.findMany({where:{isCustom:true},include:{business:{include:{members:{where:{role:'OWNER'},include:{user:{select:{name:true,email:true}}}}}},user:{select:{name:true,email:true}}},orderBy:{createdAt:'desc'}});
  const mapped=requests.map(x=>{const owner=x.business.members[0]?.user;return {id:x.id,businessId:x.businessId,businessName:x.business.name,businessType:x.business.type,ownerName:owner?.name||null,ownerEmail:owner?.email||null,requesterName:x.user?.name||null,requesterEmail:x.user?.email||null,planCode:x.planCode,planName:x.planName,price:x.price,billingInterval:x.billingInterval,status:x.status,paymentStatus:x.paymentStatus,customDetails:x.customDetails||'',createdAt:x.createdAt}});
  res.json({requests:mapped});
 }catch(e){next(e)}});

 originalGet.call(app,'/api/admin/active-subscriptions',async(req,res,next)=>{try{
  const user=await requireAdminPermission(req,res,'SUBSCRIPTIONS_VIEW');if(!user)return;
  const subs=await prisma.subscription.findMany({where:{status:'ACTIVE'}});
  const businessIds=[...new Set(subs.map(s=>s.businessId).filter(Boolean))];
  const businesses=businessIds.length?await prisma.business.findMany({where:{id:{in:businessIds}},include:{members:{where:{role:'OWNER'},include:{user:{select:{name:true,email:true}}}}}}):[];
  const businessMap=new Map(businesses.map(b=>[b.id,b]));
  const now=Date.now();
  const subscriptions=subs.map(s=>{const business=businessMap.get(s.businessId);const owner=business?.members?.[0]?.user;const daysRemaining=Math.max(0,Math.ceil((new Date(s.currentPeriodEnd||0).getTime()-now)/(24*60*60*1000)));return {id:s.id,businessId:s.businessId,businessName:business?.name||'Unknown Business',businessType:business?.type||null,isOpen:business?.isOpen??false,ownerName:owner?.name||null,ownerEmail:owner?.email||null,plan:s.plan,billingInterval:s.billingInterval,monthlyPrice:s.monthlyPrice,currentPeriodEnd:s.currentPeriodEnd,daysRemaining,status:s.status}});
  res.json({subscriptions});
 }catch(e){next(e)}});

 originalGet.call(app,'/api/admin/unpaid-bills',async(req,res,next)=>{try{
  const user=await requireAdminPermission(req,res,'BILLING_VIEW');if(!user)return;
  const requests=await prisma.planRequest.findMany({
   where:{paymentStatus:{not:'PAID'},status:'APPROVED'},
   include:{business:{include:{members:{where:{role:'OWNER'},include:{user:{select:{name:true,email:true}}}}}},user:{select:{name:true,email:true}}},
   orderBy:{createdAt:'asc'}
  });
  const bills=requests.map(x=>{
   const owner=x.business.members[0]?.user;
   return {
    id:x.id,businessId:x.businessId,businessName:x.business.name,businessType:x.business.type,
    ownerName:owner?.name||x.ownerName||x.user?.name||null,
    ownerEmail:owner?.email||x.user?.email||null,
    planCode:x.planCode,planName:x.planName,price:x.price,billingInterval:x.billingInterval,
    status:x.status,paymentStatus:x.paymentStatus==='MANUAL'?'PENDING':x.paymentStatus,contact:x.contact,createdAt:x.createdAt,updatedAt:x.updatedAt
   };
  });
  const totalAmount=bills.reduce((sum,x)=>sum+Number(x.price||0),0);
  res.json({bills,totalAmount});
 }catch(e){next(e)}});

 originalPost.call(app,'/api/admin/pending-plan-requests/:requestId/approve',async(req,res,next)=>{try{
  const user=await requireAdminPermission(req,res,'SUBSCRIPTIONS_ACTIVATE');if(!user)return;
  const request=await prisma.planRequest.findUnique({where:{id:req.params.requestId},include:{business:true}});
  if(!request)return res.status(404).json({error:'Plan request not found'});
  if(request.status!=='PENDING')return res.status(400).json({error:'This plan request is no longer pending'});
  const now=new Date();
  const periodEnd=new Date(now);
  if(request.billingInterval==='YEAR')periodEnd.setFullYear(periodEnd.getFullYear()+1);
  else periodEnd.setMonth(periodEnd.getMonth()+1);
  const result=await prisma.$transaction(async tx=>{
    const subscription=await tx.subscription.upsert({
      where:{businessId:request.businessId},
      create:{businessId:request.businessId,plan:request.planCode,status:'ACTIVE',monthlyPrice:request.price,billingInterval:request.billingInterval,provider:'manual',currentPeriodEnd:periodEnd},
      update:{plan:request.planCode,status:'ACTIVE',monthlyPrice:request.price,billingInterval:request.billingInterval,provider:'manual',currentPeriodEnd:periodEnd,trialStartedAt:null,trialEndsAt:null}
    });
    const approved=await tx.planRequest.update({where:{id:request.id},data:{status:'APPROVED',approvedAt:now,approvedByUserId:user.id,paymentStatus:request.isCustom?(request.paymentStatus||'PENDING'):'PENDING'}});
    await tx.auditLog.create({data:{actorUserId:user.id,action:'APPROVE_PLAN_REQUEST',entity:'PlanRequest',entityId:request.id,metadata:{businessId:request.businessId,planCode:request.planCode}}});
    return {subscription,approved};
  });
  await queueAdminPushEvent(prisma,{eventKey:'PLAN_REQUEST_APPROVED:'+result.approved.id,title:'Subscription request approved',body:`${result.approved.planName} subscription request was approved.`,category:'SUBSCRIPTION',url:'/admin-panel'}).catch(e=>console.error('Plan approval push queue failed:',e?.message||e));
  res.json({ok:true,subscription:result.subscription,request:result.approved});
 }catch(e){next(e)}});

 originalGet.call(app,'/api/admin/users',async(req,res,next)=>{
  try {
   const user=await requireAdmin(req,res); if(!user)return;
   const [users,accessRows]=await Promise.all([
    prisma.user.findMany({include:{memberships:true},orderBy:{createdAt:'desc'}}),
    prisma.$queryRawUnsafe('SELECT "userId","role" FROM "AdminAccess" WHERE "isActive"=TRUE')
   ]);
   const accessRoles=new Map((accessRows||[]).map(row=>[row.userId,row.role]));
   const mapped=users.map(u=>({id:u.id,name:u.name,email:u.email,role:u.role,adminRole:accessRoles.get(u.id)||null,businessCount:u.memberships.length,createdAt:u.createdAt}));
   res.json({users:mapped});
  } catch(e) { next(e); }
 });
 originalPost.call(app,'/api/admin/plans/:planId/features',async(req,res,next)=>{try{
  const user=await requireAdmin(req,res);if(!user)return;
  const body=await readAdminJsonBody(req),requested=body?.features;
  const planKeys=['GOOGLE','WHATSAPP','AI','AIINSIGHTS','REVIEWS','ORDERS','MENU','QR','BILLING','CUSTOMERS','BASICANALYTICS','ADVANCEDANALYTICS','USAGELIMITS'];
  if(!requested||typeof requested!=='object'||Array.isArray(requested))return res.status(400).json({error:'features must be an object'});
  for(const key of planKeys){if(Object.prototype.hasOwnProperty.call(requested,key)&&typeof requested[key]!=='boolean')return res.status(400).json({error:'Each feature default must be true or false'});}
  if(Object.keys(requested).some(key=>!planKeys.includes(key)))return res.status(400).json({error:'Unsupported plan entitlement key'});
  const plan=await prisma.planCatalog.findUnique({where:{id:req.params.planId}});if(!plan)return res.status(404).json({error:'Plan not found'});
  const catalog=await prisma.planCatalog.findMany({select:{id:true,code:true,name:true,features:true}});
  const norm=v=>String(v||'').toUpperCase().replace(/[^A-Z0-9]/g,'');
  const byCode=key=>catalog.find(p=>norm(p.code)===key||norm(p.name)===key);
  const labelMap={REVIEWS:'REVIEWS',AIREPLYSUGGESTIONS:'AI',AIREPLIES:'AI',AIREPLYDRAFTS:'AI',SMARTQR:'QR',DIGITALMENU:'MENU',CUSTOMERCRM:'CUSTOMERS',WHATSAPPMARKETING:'WHATSAPP',WHATSAPPCAMPAIGNS:'WHATSAPP',HIGHERUSAGELIMITS:'USAGELIMITS'};
  const inherited=new Set();
  const collect=(source,seen=new Set())=>{if(!source||seen.has(source.id))return;seen.add(source.id);let old=source.features;if(typeof old==='string'){try{old=JSON.parse(old)}catch{old=[]}}
   if(Array.isArray(old)){for(const label of old){const key=norm(label);if(key==='EVERYTHINGINSTARTER'){collect(byCode('STARTER'),seen);continue}if(key==='EVERYTHINGINGROWTHPRO'){collect(byCode('GROWTH')||byCode('GROWTHPRO'),seen);continue}inherited.add(labelMap[key]||key)}}
   else if(old&&typeof old==='object'){for(const [key,value] of Object.entries(old))if(value===true)inherited.add(norm(key))}
  };
  collect(plan);const features={};for(const key of planKeys)features[key]=inherited.has(key);
  let previous=plan.features;if(typeof previous==='string'){try{previous=JSON.parse(previous)}catch{previous=[]}}
  if(Array.isArray(previous))for(const label of previous){const key=norm(label);if(!['EVERYTHINGINSTARTER','EVERYTHINGINGROWTHPRO'].includes(key)&&!Object.values(labelMap).includes(key)&&!planKeys.includes(key))features[key]=true}
  else if(previous&&typeof previous==='object')for(const [key,value] of Object.entries(previous))if(!planKeys.includes(key)&&typeof value==='boolean')features[key]=value;
  Object.assign(features,requested);
  const saved=await prisma.planCatalog.update({where:{id:plan.id},data:{features}});
  await prisma.auditLog.create({data:{actorUserId:user.id,action:'ADMIN_PLAN_ENTITLEMENTS_UPDATED',entity:'PlanCatalog',entityId:plan.id,metadata:{planCode:plan.code,features:requested}}});
  res.json({ok:true,planId:saved.id,features:saved.features});
 }catch(e){next(e)}});
 originalPatch.call(app,'/api/admin/plans/:planId',async(req,res,next)=>{try{
  const user=await requireAdminPermission(req,res,'BILLING_TIERS_MANAGE');if(!user)return;
  const body=await readAdminJsonBody(req);
  const current=await prisma.planCatalog.findUnique({where:{id:req.params.planId}});if(!current)return res.status(404).json({error:'Plan not found'});
  const name=String(body?.name??'').trim().slice(0,100),price=Number(body?.price),billingInterval=String(body?.billingInterval||'').toUpperCase(),description=String(body?.description??'').trim().slice(0,1000);
  if(!name)return res.status(400).json({error:'Plan name is required'});
  if(!Number.isFinite(price)||price<0||price>10000000)return res.status(400).json({error:'Enter a valid plan price'});
  if(!['MONTH','YEAR'].includes(billingInterval))return res.status(400).json({error:'Billing interval must be MONTH or YEAR'});
  if(typeof body?.active!=='boolean')return res.status(400).json({error:'Active status is required'});
  const updated=await prisma.planCatalog.update({where:{id:current.id},data:{name,price,billingInterval,description:description||null,active:body.active}});
  await prisma.auditLog.create({data:{actorUserId:user.id,action:'ADMIN_PLAN_UPDATED',entity:'PlanCatalog',entityId:current.id,metadata:{planCode:current.code,before:{name:current.name,price:Number(current.price),billingInterval:current.billingInterval,description:current.description,active:current.active},after:{name:updated.name,price:Number(updated.price),billingInterval:updated.billingInterval,description:updated.description,active:updated.active}}}});
  res.json({ok:true,plan:updated});
 }catch(e){next(e)}});
 originalPost.call(app,'/api/admin/plans/:planId/delete',async(req,res,next)=>{try{
  const user=await requireAdminPermission(req,res,'BILLING_TIERS_MANAGE');if(!user)return;
  const plan=await prisma.planCatalog.findUnique({where:{id:req.params.planId}});if(!plan)return res.status(404).json({error:'Plan not found'});
  if(!plan.active)return res.json({ok:true,active:false,alreadyInactive:true});
  const updated=await prisma.planCatalog.update({where:{id:plan.id},data:{active:false}});
  await prisma.auditLog.create({data:{actorUserId:user.id,action:'ADMIN_PLAN_DEACTIVATED',entity:'PlanCatalog',entityId:plan.id,metadata:{planCode:plan.code,planName:plan.name,reason:'Admin requested plan deletion; safely deactivated to preserve historical records'}}});
  res.json({ok:true,active:updated.active,preservedHistory:true});
 }catch(e){next(e)}});
 originalGet.call(app,'/api/admin/plans',async(req,res,next)=>{try{
  const user=await requireAdminPermission(req,res,'BILLING_TIERS_VIEW');if(!user)return;
  if(process.env.RLS_ADMIN_PLAN_CATALOG_ENABLED==='true'){
   const rows=await prisma.$queryRawUnsafe('SELECT private.get_admin_plan_catalog() AS "data"');
   if(!rows[0]?.data)throw new Error('Admin plan catalogue unavailable');
   return res.json(rows[0].data);
  }
  const plans=await prisma.planCatalog.findMany({orderBy:{price:'asc'}});
  const pending=await prisma.planRequest.count({where:{status:'PENDING'}});
  res.json({plans,pending});
 }catch(e){ next(e); }
 });
 originalGet.call(app,'/api/admin/analytics',async(req,res,next)=>{try{
  const user=await requireAdminPermission(req,res,'PLATFORM_ANALYTICS_VIEW');if(!user)return;
  const now=new Date();
  const parts=new Intl.DateTimeFormat('en-CA',{timeZone:'Asia/Kolkata',year:'numeric',month:'2-digit',day:'2-digit'}).formatToParts(now);
  const istYear=parts.find(x=>x.type==='year').value;
  const istMonth=parts.find(x=>x.type==='month').value;
  const istDay=parts.find(x=>x.type==='day').value;
  const monthStart=new Date(istYear+'-'+istMonth+'-01T00:00:00+05:30');
  const yearStart=new Date(istYear+'-01-01T00:00:00+05:30');
  const istMidnightUtc=Date.UTC(Number(istYear),Number(istMonth)-1,Number(istDay));
  const istWeekday=new Date(istMidnightUtc).getUTCDay();
  const weekStart=new Date(istMidnightUtc-((istWeekday+6)%7)*86400000-330*60000);
  // Keep the dashboard's existing figures, but aggregate them in two SQL
  // round-trips instead of queuing 13 Prisma operations on the small DB pool.
  const [statsRows,planRows]=await Promise.all([
   prisma.$queryRawUnsafe(`SELECT
    (SELECT COUNT(*) FROM "Business") AS "businesses",
    (SELECT COUNT(*) FROM "Subscription" WHERE "status"='ACTIVE') AS "activeSubscriptions",
    (SELECT COUNT(*) FROM "Subscription" WHERE "status"='TRIAL') AS "trialSubscriptions",
    (SELECT COUNT(*) FROM "PlanRequest" WHERE "status"='PENDING') AS "pendingRequests",
    (SELECT COUNT(*) FROM "User") AS "users",
    (SELECT COUNT(*) FROM "Order" WHERE "paymentStatus"='PAID') AS "paidOrders",
    (SELECT COALESCE(SUM("total"),0) FROM "Order" WHERE "paymentStatus"='PAID') AS "paidOrderRevenue",
    (SELECT COALESCE(SUM("total"),0) FROM "Order" WHERE "paymentStatus"='PAID' AND "createdAt">=$2) AS "thisMonthOrderRevenue",
    (SELECT COALESCE(SUM("total"),0) FROM "Order" WHERE "paymentStatus"='PAID' AND "createdAt">=$3) AS "thisYearOrderRevenue",
    (SELECT COALESCE(SUM("price"),0) FROM "PlanRequest" WHERE "status"='APPROVED' AND "paymentStatus"='PAID') AS "paidSubscriptionRevenue",
    (SELECT COALESCE(SUM("price"),0) FROM "PlanRequest" WHERE "status"='APPROVED' AND "paymentStatus"='PAID' AND ("paidAt">=$1 OR ("paidAt" IS NULL AND "createdAt">=$1))) AS "thisWeekSubscriptionRevenue",
    (SELECT COALESCE(SUM("price"),0) FROM "PlanRequest" WHERE "status"='APPROVED' AND "paymentStatus"='PAID' AND ("paidAt">=$2 OR ("paidAt" IS NULL AND "createdAt">=$2))) AS "thisMonthSubscriptionRevenue",
    (SELECT COALESCE(SUM("price"),0) FROM "PlanRequest" WHERE "status"='APPROVED' AND "paymentStatus"='PAID' AND ("paidAt">=$3 OR ("paidAt" IS NULL AND "createdAt">=$3))) AS "thisYearSubscriptionRevenue"`,
    weekStart,monthStart,yearStart),
   prisma.$queryRawUnsafe(`SELECT COALESCE("planName","planCode",'Unknown') AS "plan",
    COALESCE(SUM("price"),0) AS "revenue",COUNT(*) AS "count",
    COALESCE(SUM("price") FILTER (WHERE "billingInterval"='MONTH'),0) AS "monthlyRevenue",
    COALESCE(SUM("price") FILTER (WHERE "billingInterval"='YEAR'),0) AS "yearlyRevenue"
    FROM "PlanRequest" WHERE "status"='APPROVED' AND "paymentStatus"='PAID'
    GROUP BY COALESCE("planName","planCode",'Unknown')`)
  ]);
  const stats=statsRows[0]||{};
  const businesses=Number(stats.businesses||0);
  const activeSubscriptions=Number(stats.activeSubscriptions||0);
  const trialSubscriptions=Number(stats.trialSubscriptions||0);
  const pendingRequests=Number(stats.pendingRequests||0);
  const users=Number(stats.users||0);
  const paidOrders=Number(stats.paidOrders||0);
  const paidOrderRevenue=Number(stats.paidOrderRevenue||0);
  const paidSubscriptionRevenue=Number(stats.paidSubscriptionRevenue||0);
  const thisWeekSubscriptionRevenue=Number(stats.thisWeekSubscriptionRevenue||0);
  const thisMonthRevenue=Number(stats.thisMonthOrderRevenue||0)+Number(stats.thisMonthSubscriptionRevenue||0);
  const thisYearRevenue=Number(stats.thisYearOrderRevenue||0)+Number(stats.thisYearSubscriptionRevenue||0);
  const monthlyRevenue=planRows.reduce((sum,x)=>sum+Number(x.monthlyRevenue||0),0);
  const yearlyRevenue=planRows.reduce((sum,x)=>sum+Number(x.yearlyRevenue||0),0);
  const byPlan=planRows.map(x=>({plan:x.plan,revenue:Number(x.revenue||0),count:Number(x.count||0)})).sort((a,b)=>b.revenue-a.revenue);
  res.json({businesses,activeSubscriptions,trialSubscriptions,pendingRequests,users,orders:paidOrders,paidOrders,paidOrderRevenue,paidSubscriptionRevenue,thisWeekSubscriptionRevenue,thisMonthRevenue,thisYearRevenue,totalRevenue:paidOrderRevenue+paidSubscriptionRevenue,monthlyRevenue,yearlyRevenue,byPlan});
 }catch(e){next(e);}});
 originalGet.call(app,'/api/admin/orders',async(req,res,next)=>{try{
  const user=await requireAdmin(req,res);if(!user)return;
  const now=new Date();
  const parts=new Intl.DateTimeFormat('en-CA',{timeZone:'Asia/Kolkata',year:'numeric',month:'2-digit'}).formatToParts(now);
  const istYear=parts.find(x=>x.type==='year').value;
  const istMonth=parts.find(x=>x.type==='month').value;
  const monthStart=new Date(istYear+'-'+istMonth+'-01T00:00:00+05:30');
  const yearStart=new Date(istYear+'-01-01T00:00:00+05:30');
  const [count,pending,paid,sum,paidOrderAgg,monthOrderAgg,yearOrderAgg,subscriptionRevenue,monthSub,yearSub]=await Promise.all([
   prisma.order.count(),
   prisma.order.count({where:{status:'PENDING'}}),
   prisma.order.count({where:{paymentStatus:'PAID'}}),
   prisma.order.aggregate({_sum:{total:true}}),
   prisma.order.aggregate({where:{paymentStatus:'PAID'},_sum:{total:true}}),
   prisma.order.aggregate({where:{paymentStatus:'PAID',createdAt:{gte:monthStart}},_sum:{total:true}}),
   prisma.order.aggregate({where:{paymentStatus:'PAID',createdAt:{gte:yearStart}},_sum:{total:true}}),
   prisma.planRequest.aggregate({where:{status:'APPROVED',paymentStatus:'PAID'},_sum:{price:true}}),
   prisma.planRequest.aggregate({where:{status:'APPROVED',paymentStatus:'PAID',OR:[{paidAt:{gte:monthStart}},{paidAt:null,createdAt:{gte:monthStart}}]},_sum:{price:true}}),
   prisma.planRequest.aggregate({where:{status:'APPROVED',paymentStatus:'PAID',OR:[{paidAt:{gte:yearStart}},{paidAt:null,createdAt:{gte:yearStart}}]},_sum:{price:true}})
  ]);
  const orderValue=Number(sum._sum.total||0);
  const paidOrderRevenue=Number(paidOrderAgg._sum.total||0);
  const paidSubscriptionRevenue=Number(subscriptionRevenue._sum.price||0);
  const thisMonthOrderRevenue=Number(monthOrderAgg._sum.total||0);
  const thisMonthSubscriptionRevenue=Number(monthSub._sum.price||0);
  const thisYearOrderRevenue=Number(yearOrderAgg._sum.total||0);
  const thisYearSubscriptionRevenue=Number(yearSub._sum.price||0);
  res.json({count,pending,paid,value:orderValue,paidOrderRevenue,subscriptionRevenue:paidSubscriptionRevenue,paidSubscriptionRevenue,totalRevenue:paidOrderRevenue+paidSubscriptionRevenue,thisMonthRevenue:thisMonthOrderRevenue+thisMonthSubscriptionRevenue,thisYearRevenue:thisYearOrderRevenue+thisYearSubscriptionRevenue});
 }catch(e){ next(e); }
 });
 originalGet.call(app,'/api/admin/reviews',async(req,res,next)=>{try{
  const user=await requireAdmin(req,res);if(!user)return;
  const [count,approved,published,failed]=await Promise.all([
   prisma.review.count(),
   prisma.review.count({where:{replyStatus:'APPROVED'}}),
   prisma.review.count({where:{replyStatus:'PUBLISHED'}}),
   prisma.review.count({where:{replyStatus:'FAILED'}})
  ]);
  res.json({count,approved,published,failed});
 }catch(e){ next(e); }
 });
 originalGet.call(app,'/api/admin/ai-usage',async(req,res,next)=>{try{
  const user=await requireAdmin(req,res);if(!user)return;
  const [reviews,generated,pending,published,failed]=await Promise.all([
   prisma.review.count(),
   prisma.review.count({where:{aiReply:{not:null}}}),
   prisma.review.count({where:{replyStatus:'PENDING_APPROVAL',aiReply:{not:null}}}),
   prisma.review.count({where:{replyStatus:'PUBLISHED',aiReply:{not:null}}}),
   prisma.review.count({where:{replyStatus:'FAILED',aiReply:{not:null}}})
  ]);
  const [activity,businesses,allReviews]=await Promise.all([
   prisma.review.findMany({where:{aiReply:{not:null}},select:{businessId:true,replyStatus:true},take:10000}),
   prisma.business.findMany({select:{id:true,name:true},orderBy:{name:'asc'}}),
   prisma.review.findMany({select:{businessId:true}})
  ]);
  const stats=new Map(businesses.map(b=>[b.id,{businessId:b.id,reviewsProcessed:0,aiReplies:0,pending:0,published:0,businessName:b.name||'Unnamed business'}]));
  for(const x of allReviews){if(!x.businessId)continue;const s=stats.get(x.businessId);if(s)s.reviewsProcessed++;}
  for(const x of activity){if(!x.businessId)continue;const s=stats.get(x.businessId)||{businessId:x.businessId,reviewsProcessed:0,aiReplies:0,pending:0,published:0,businessName:'Unnamed business'};s.aiReplies++;if(x.replyStatus==='PENDING_APPROVAL')s.pending++;if(x.replyStatus==='PUBLISHED')s.published++;stats.set(x.businessId,s)}
  const rows=[...stats.values()].sort((a,b)=>b.aiReplies-a.aiReplies||a.businessName.localeCompare(b.businessName));
  res.json({reviewsProcessed:reviews,aiRepliesGenerated:generated,pendingApproval:pending,publishedAiReplies:published,failedReplies:failed,businessCount:rows.length,businesses:rows,providerMode:process.env.OPENAI_API_KEY?'OPENAI':'LOCAL FALLBACK',tokenTelemetry:'Not available from the current AI provider response; no token values are fabricated.'});
 }catch(e){next(e)}});
 originalGet.call(app,'/api/admin/business-health',async(req,res,next)=>{try{
  const user=await requireAdmin(req,res);if(!user)return;
  const now=new Date(), soon=new Date(now.getTime()+7*24*60*60*1000), stale=new Date(now.getTime()-30*24*60*60*1000);
  const [businesses,subs,payments,activityRows,flagRows]=await Promise.all([
   prisma.business.findMany({select:{id:true,name:true,type:true,isOpen:true,createdAt:true,members:{where:{role:'OWNER'},select:{userId:true,user:{select:{name:true,email:true}}}}},orderBy:{name:'asc'}}),
   prisma.subscription.findMany({select:{businessId:true,status:true,plan:true,billingInterval:true,trialEndsAt:true,currentPeriodEnd:true}}),
   prisma.planRequest.findMany({where:{status:'APPROVED',paymentStatus:{not:'PAID'}},select:{businessId:true,paymentStatus:true,price:true,billingInterval:true,planName:true,createdAt:true},orderBy:{createdAt:'desc'}}),
   prisma.$queryRawUnsafe('SELECT "businessId", MAX("createdAt") AS "lastActivityAt" FROM (SELECT "businessId","createdAt" FROM "Order" UNION ALL SELECT "businessId","createdAt" FROM "Review") AS activity GROUP BY "businessId"'),
   prisma.$queryRawUnsafe('SELECT "id", COALESCE("adminFeatureFlags", \'{}\'::jsonb) AS flags FROM "Business"')
  ]);
  const subMap=new Map(subs.map(x=>[x.businessId,x]));
  const payMap=new Map();
  for(const x of payments){if(!payMap.has(x.businessId))payMap.set(x.businessId,x);}
  const latest=new Map((activityRows||[]).map(x=>[x.businessId,x.lastActivityAt]));
  const flagsMap=new Map((flagRows||[]).map(x=>{let f=x.flags||{};if(typeof f==='string'){try{f=JSON.parse(f)}catch{f={}}}return [x.id,f]}));
  const rows=businesses.map(b=>{
   const sub=subMap.get(b.id), payment=payMap.get(b.id), last=latest.get(b.id);
   const risks=[];
   if(payment)risks.push('PAYMENT DUE');
   if(sub?.status==='TRIAL'&&sub.trialEndsAt&&new Date(sub.trialEndsAt)<now)risks.push('TRIAL EXPIRED');
   else if(sub?.status==='TRIAL'&&sub.trialEndsAt&&new Date(sub.trialEndsAt)<=soon)risks.push('TRIAL ENDING');
   if(!sub||(!['ACTIVE','TRIAL'].includes(sub.status)))risks.push('NO ACTIVE SUBSCRIPTION');
   const businessCreated=b.createdAt?new Date(b.createdAt):null;
   const newlyRegistered=businessCreated&&businessCreated>new Date(now.getTime()-7*24*60*60*1000);
   if(last&&new Date(last)<stale)risks.push('LOW ACTIVITY');
   if(!last)risks.push(newlyRegistered?'NEW · NO ACTIVITY YET':'NO ACTIVITY');
   if(!b.isOpen)risks.push('BUSINESS CLOSED');
   const flags=flagsMap.get(b.id)||{};
   const blocked=Object.entries(flags).filter(([k,v])=>v===false).map(([k])=>k);
   if(blocked.length)risks.push(blocked.length+' FEATURE'+(blocked.length>1?'S':'')+' BLOCKED');
   let riskLevel='HEALTHY';
   if(risks.some(x=>['PAYMENT DUE','TRIAL EXPIRED','NO ACTIVE SUBSCRIPTION','NO ACTIVITY','BUSINESS CLOSED'].includes(x)||x.includes('FEATURE')))riskLevel='HIGH';
   else if(risks.length)riskLevel='MEDIUM';
   const owner=b.members?.[0]?.user;
   const paymentLabel=payment?'Unpaid approved request · '+String(payment.planName||'Plan')+' · '+String(payment.paymentStatus||'PENDING')+' · ₹'+Number(payment.price||0).toLocaleString('en-IN'):'No unpaid approved request';
   return {businessId:b.id,businessName:b.name||'Unnamed business',businessType:b.type||'',registeredAt:businessCreated?businessCreated.toISOString():null,ownerName:owner?.name||'',ownerEmail:owner?.email||'',riskLevel,risks,blockedFeatures:blocked,subscriptionLabel:sub?((sub.status==='TRIAL'&&sub.trialEndsAt&&new Date(sub.trialEndsAt)<now?'TRIAL EXPIRED · ':String(sub.plan||'').replace(/_/g,' ')+' · ')+(sub.billingInterval||'')):'No subscription',paymentLabel,activityLabel:last?'Latest recorded order/review · '+new Date(last).toLocaleDateString('en-IN'):(newlyRegistered?'Recently registered · no order/review activity yet':'No recorded order/review activity')};
  });
  const summary={attention:rows.filter(x=>x.riskLevel!=='HEALTHY').length,paymentIssues:rows.filter(x=>x.risks.includes('PAYMENT DUE')).length,trialsEndingSoon:rows.filter(x=>x.risks.includes('TRIAL ENDING')).length,blockedFeatures:rows.filter(x=>x.blockedFeatures.length>0).length};
  res.json({summary,businesses:rows});
 }catch(e){next(e)}});
 originalGet.call(app,'/api/admin/platform-settings',async(req,res,next)=>{try{
  const user=await requireAdmin(req,res);if(!user)return;
  const rows=process.env.RLS_ADMIN_PLATFORM_SETTINGS_READ_ENABLED==='true'
   ? await prisma.$queryRawUnsafe('SELECT * FROM private.get_admin_platform_settings()')
   : await prisma.$queryRawUnsafe('SELECT "key","value","updatedAt" FROM "AdminPlatformSetting" WHERE "key" = ANY($1::text[])',['platformName','platformTagline']);
  const settings={platformName:'reputetechs.in',platformTagline:''};
  for(const row of rows){if(row.key in settings)settings[row.key]=row.value}
  res.json({settings,canEdit:await isSuperAdmin(user)});
 }catch(e){next(e)}});
 originalPost.call(app,'/api/admin/platform-settings',async(req,res,next)=>{try{
  const user=await requireAdmin(req,res);if(!user)return;
  if(!(await isSuperAdmin(user)))return res.status(403).json({error:'Super Admin access required to save platform settings.'});
  const body=await readAdminJsonBody(req);
  const platformName=String(body.platformName??'').trim();
  const platformTagline=String(body.platformTagline??'').trim();
  if(!platformName||platformName.length>80)return res.status(400).json({error:'Platform name must be 1–80 characters.'});
  if(platformTagline.length>160)return res.status(400).json({error:'Platform tagline must be 160 characters or fewer.'});
  for(const [key,value] of [['platformName',platformName],['platformTagline',platformTagline]]){
   if(process.env.RLS_REQUEST_CONTEXT_ENABLED==='true'){
    await prisma.$queryRawUnsafe('SELECT private.set_admin_platform_setting($1,$2)',key,value);
   }else{
    await prisma.$executeRawUnsafe('INSERT INTO "AdminPlatformSetting" ("key","value","updatedByUserId","updatedAt") VALUES ($1,$2,$3,CURRENT_TIMESTAMP) ON CONFLICT ("key") DO UPDATE SET "value"=EXCLUDED."value","updatedByUserId"=EXCLUDED."updatedByUserId","updatedAt"=CURRENT_TIMESTAMP',key,value,user.id);
   }
  }
  await prisma.auditLog.create({data:{actorUserId:user.id,action:'PLATFORM_SETTINGS_UPDATED',entity:'AdminPlatformSetting',entityId:'platform',metadata:{keys:['platformName','platformTagline']}}});
  res.json({ok:true,message:'Platform settings saved.'});
 }catch(e){next(e)}});
 originalGet.call(app,'/api/admin/integrations',async(req,res,next)=>{try{
  const user=await requireAdmin(req,res);if(!user)return;
  const [google,googleAccounts,whatsapp,whatsappConnected]=await Promise.all([
   prisma.googleConnection.count(),
   prisma.googleConnection.count({where:{googleAccountId:{not:null}}}),
   prisma.whatsAppConnection.count(),
   prisma.whatsAppConnection.count({where:{status:'CONNECTED'}})
  ]);
  res.json({google,googleAccounts,whatsapp,whatsappConnected});
 }catch(e){ next(e); }
 });
 originalGet.call(app,'/api/admin/google-review-sync',async(req,res,next)=>{try{
  const user=await requireAdmin(req,res);if(!user)return;
  const [googleConnections,googleAccounts,connections,syncLogs,allSyncCount,failedSyncCount,latestLog,latestLocation]=await Promise.all([
   prisma.googleConnection.count(),
   prisma.googleConnection.count({where:{googleAccountId:{not:null}}}),
   prisma.googleConnection.findMany({orderBy:{updatedAt:'desc'},take:100,select:{id:true,businessId:true,userId:true,googleAccountId:true,expiresAt:true,updatedAt:true,business:{select:{name:true}},user:{select:{name:true,email:true}}}}),
   prisma.reviewSyncLog.findMany({orderBy:{createdAt:'desc'},take:100}),
   prisma.reviewSyncLog.count(),
   prisma.reviewSyncLog.count({where:{status:{equals:'FAILED',mode:'insensitive'}}}),
   prisma.reviewSyncLog.findFirst({orderBy:{createdAt:'desc'},select:{createdAt:true}}),
   prisma.location.findFirst({where:{lastReviewSyncAt:{not:null}},orderBy:{lastReviewSyncAt:'desc'},select:{lastReviewSyncAt:true}})
  ]);
  const businessIds=[...new Set(syncLogs.map(x=>x.businessId).filter(Boolean))],locationIds=[...new Set(syncLogs.map(x=>x.locationId).filter(Boolean))];
  const [businesses,locations]=await Promise.all([
   businessIds.length?prisma.business.findMany({where:{id:{in:businessIds}},select:{id:true,name:true}}):[],
   locationIds.length?prisma.location.findMany({where:{id:{in:locationIds}},select:{id:true,name:true}}):[]
  ]);
  const businessNames=new Map(businesses.map(x=>[x.id,x.name])),locationNames=new Map(locations.map(x=>[x.id,x.name]));
  res.json({googleConnections,googleAccounts,connections:connections.map(x=>({id:x.id,businessName:x.business?.name||'Business not linked',ownerName:x.user?.name||'',ownerEmail:x.user?.email||'',googleAccountId:x.googleAccountId,expiresAt:x.expiresAt,updatedAt:x.updatedAt})),syncLogs:syncLogs.map(x=>({id:x.id,businessName:businessNames.get(x.businessId)||'Business unavailable',locationName:locationNames.get(x.locationId)||'',status:x.status,provider:x.provider,imported:x.imported,updated:x.updated,error:x.error,createdAt:x.createdAt})),syncCount:allSyncCount,failedSyncCount,latestSyncAt:latestLog?.createdAt||latestLocation?.lastReviewSyncAt||null});
 }catch(e){next(e)}});
 originalGet.call(app,'/api/admin/menus',async(req,res,next)=>{try{
  const user=await requireAdmin(req,res);if(!user)return;
  const [menus,published,qr,scans]=await Promise.all([
   prisma.menu.count(),
   prisma.menu.count({where:{isPublished:true}}),
   prisma.smartQr.count(),
   prisma.qrScan.count()
  ]);
  res.json({menus,published,qr,scans});
 }catch(e){ next(e); }
 });
 originalGet.call(app,'/api/admin/webhooks-event-bus',async(req,res,next)=>{try{
 const user=await requireAdmin(req,res);if(!user)return;await ensureWebhookTables();
 if(process.env.RLS_WEBHOOK_SUMMARY_ENABLED==='true'){
  const summaryRows=await prisma.$queryRawUnsafe('SELECT private.get_admin_webhook_event_bus_summary() AS "data"');
  if(!summaryRows[0]?.data)throw new Error('Webhook event-bus summary unavailable');
  return res.json(summaryRows[0].data);
 }
 const since=new Date(Date.now()-86400000);
 const [eventCount24h,logs,endpoints,deliveries,retry]=await Promise.all([
  prisma.auditLog.count({where:{createdAt:{gte:since}}}),prisma.auditLog.findMany({orderBy:{createdAt:'desc'},take:25}),
  prisma.$queryRawUnsafe(`SELECT "id","url","enabled" FROM "AdminWebhookEndpoint" ORDER BY "createdAt" DESC LIMIT 1`),
  prisma.$queryRawUnsafe(`SELECT "eventType","status","attempts","responseCode","error","createdAt" FROM "AdminWebhookDelivery" ORDER BY "createdAt" DESC LIMIT 25`),
  prisma.$queryRawUnsafe(`SELECT COUNT(*)::int AS "count" FROM "AdminWebhookDelivery" d JOIN "AdminWebhookEndpoint" e ON e."id"=d."endpointId" WHERE e."enabled"=true AND d."status"='FAILED' AND d."nextAttemptAt"<=CURRENT_TIMESTAMP`)
 ]);
 const endpoint=endpoints[0]||null;const ids=[...new Set(logs.map(x=>x.actorUserId).filter(Boolean))];const actors=ids.length?await prisma.user.findMany({where:{id:{in:ids}},select:{id:true,name:true,email:true}}):[];const map=new Map(actors.map(x=>[x.id,x.name||x.email]));await prisma.$queryRawUnsafe('SELECT 1');
 res.json({eventCount24h,webhookConfigured:Boolean(endpoint?.enabled),endpoint:endpoint?{url:endpoint.url,enabled:endpoint.enabled}:null,retryQueue:Number(retry[0]?.count||0),gateway:true,recentDeliveries:deliveries,recentEvents:logs.map(x=>({...x,actor:x.actorUserId?map.get(x.actorUserId)||'Unknown':'System'}))});
}catch(e){next(e)}});
 originalPost.call(app,'/api/admin/webhooks-event-bus/config',async(req,res,next)=>{try{
 const user=await requireAdmin(req,res);if(!user)return;await ensureWebhookTables();const body=await readAdminJsonBody(req),url=String(body?.url||'').trim(),secret=String(body?.secret||'').trim();let parsed;try{parsed=new URL(url)}catch{parsed=null}
 if(!parsed||parsed.protocol!=='https:')return res.status(400).json({error:'Webhook URL must be a valid HTTPS URL'});
 if(process.env.RLS_WEBHOOK_MANAGE_ENABLED==='true'){
  await prisma.$queryRawUnsafe('SELECT private.configure_admin_webhook_endpoint($1,$2,$3,$4)',webhookId(),url,secret,crypto.randomBytes(32).toString('hex'));
  return res.json({ok:true});
 }
 const existing=await prisma.$queryRawUnsafe(`SELECT "id","secret" FROM "AdminWebhookEndpoint" ORDER BY "createdAt" DESC LIMIT 1`),endpointSecret=secret||existing[0]?.secret||crypto.randomBytes(32).toString('hex'),id=existing[0]?.id||webhookId();
 await prisma.$executeRawUnsafe(`INSERT INTO "AdminWebhookEndpoint"("id","url","secret","enabled","lastEventAt") VALUES($1,$2,$3,true,CURRENT_TIMESTAMP) ON CONFLICT ("id") DO UPDATE SET "url"=$2,"secret"=$3,"enabled"=true,"updatedAt"=CURRENT_TIMESTAMP`,id,url,endpointSecret);
 res.json({ok:true});
}catch(e){next(e)}});
 originalPost.call(app,'/api/admin/webhooks-event-bus/disable',async(req,res,next)=>{try{
 const user=await requireAdmin(req,res);if(!user)return;await ensureWebhookTables();
 if(process.env.RLS_WEBHOOK_MANAGE_ENABLED==='true'){
  const rows=await prisma.$queryRawUnsafe('SELECT private.disable_admin_webhook_endpoint() AS "disabledCount"');
  return res.json({ok:true,disabled:Number(rows[0]?.disabledCount||0)>0});
 }
 const result=await prisma.$executeRawUnsafe(`UPDATE "AdminWebhookEndpoint" SET "enabled"=false,"updatedAt"=CURRENT_TIMESTAMP WHERE "enabled"=true`);
 res.json({ok:true,disabled:Number(result||0)>0});
}catch(e){next(e)}});
 originalPost.call(app,'/api/admin/webhooks-event-bus/test',async(req,res,next)=>{try{
 const user=await requireAdmin(req,res);if(!user)return;await ensureWebhookTables();
 if(process.env.RLS_WEBHOOK_MANAGE_ENABLED==='true'){
  const endpointRows=await prisma.$queryRawUnsafe('SELECT * FROM private.get_admin_webhook_test_credentials()');
  const endpoint=endpointRows[0];if(!endpoint)return res.status(400).json({error:'Configure and enable a webhook endpoint first'});
  const payload={event:'WEBHOOK_TEST',version:1,id:webhookId(),occurredAt:new Date().toISOString(),entity:'Platform',entityId:null,actorUserId:user.id,metadata:{source:'reputetechs.in admin dashboard'}},result=await webhookRequest(endpoint.url,endpoint.secret,payload);
  await prisma.$queryRawUnsafe('SELECT private.record_admin_webhook_test_delivery($1,$2,$3,$4::jsonb,$5,$6::integer,$7::text,$8::timestamptz)',webhookId(),endpoint.id,payload.id,JSON.stringify(payload),result.ok?'DELIVERED':'FAILED',result.status??null,result.error??null,result.ok?new Date():null);
  if(!result.ok)return res.status(502).json({error:'Webhook test failed'+(result.status?' (HTTP '+result.status+')':'' )+(result.error?': '+result.error:'')});
  return res.json({ok:true});
 }
 const endpoint=(await prisma.$queryRawUnsafe(`SELECT "id","url","secret" FROM "AdminWebhookEndpoint" WHERE "enabled"=true ORDER BY "createdAt" DESC LIMIT 1`))[0];if(!endpoint)return res.status(400).json({error:'Configure and enable a webhook endpoint first'});
 const payload={event:'WEBHOOK_TEST',version:1,id:webhookId(),occurredAt:new Date().toISOString(),entity:'Platform',entityId:null,actorUserId:user.id,metadata:{source:'reputetechs.in admin dashboard'}},result=await webhookRequest(endpoint.url,endpoint.secret,payload);
 await prisma.$executeRawUnsafe(`INSERT INTO "AdminWebhookDelivery"("id","endpointId","auditId","eventType","payload","status","attempts","responseCode","error","deliveredAt") VALUES($1,$2,$3,$4,$5::jsonb,$6,1,$7,$8,$9)`,webhookId(),endpoint.id,payload.id,payload.event,JSON.stringify(payload),result.ok?'DELIVERED':'FAILED',result.status,result.error,result.ok?new Date():null);
 if(!result.ok)return res.status(502).json({error:'Webhook test failed'+(result.status?' (HTTP '+result.status+')':'' )+(result.error?': '+result.error:'')});res.json({ok:true});
}catch(e){next(e)}});
 originalGet.call(app,'/api/admin/audit',async(req,res,next)=>{try{
  const user=await requireAdmin(req,res);if(!user)return;
  if(process.env.RLS_ADMIN_AUDIT_ENABLED==='true'){
   const logs=await prisma.$queryRawUnsafe('SELECT * FROM private.get_admin_audit_logs()');
   return res.json({logs});
  }
  const logs=await prisma.auditLog.findMany({orderBy:{createdAt:'desc'},take:100});
  const ids=[...new Set(logs.map(x=>x.actorUserId).filter(Boolean))];
  const actors=ids.length?await prisma.user.findMany({where:{id:{in:ids}},select:{id:true,name:true,email:true}}):[];
  const map=new Map(actors.map(x=>[x.id,x.name||x.email]));
  res.json({logs:logs.map(x=>({...x,actor:x.actorUserId?map.get(x.actorUserId)||'Unknown':'System'}))});
 }catch(e){ next(e); }
 });
 originalGet.call(app,'/api/admin/alert-actions',async(req,res,next)=>{try{
  const user=await requireAdmin(req,res);if(!user)return;
  const [rows,alertUsers]=await Promise.all([
   process.env.RLS_ADMIN_ALERT_ACTIONS_ENABLED==='true'
    ? prisma.$queryRawUnsafe('SELECT * FROM private.get_admin_alert_actions()')
    : prisma.$queryRawUnsafe('SELECT "alertKey","status","assignedToUserId","notes","updatedByUserId","updatedAt" FROM "AdminAlertAction"'),
   prisma.$queryRawUnsafe('SELECT * FROM private.get_admin_alert_user_names()')
  ]);
  const admins=(alertUsers||[]).filter(row=>row.isActiveAdmin).map(row=>({id:row.id,name:row.name,email:row.email}));
  const actorMap=new Map((alertUsers||[]).map(row=>[row.id,row.name||row.email]));
  const actions={};for(const row of rows)actions[row.alertKey]={status:row.status,assignedToUserId:row.assignedToUserId||'',notes:row.notes||'',updatedAt:row.updatedAt,updatedBy:row.updatedBy||actorMap.get(row.updatedByUserId)||''};
  res.json({actions,admins,currentUserId:user.id,currentUserName:user.name||user.email});
 }catch(e){next(e)}});
 originalPost.call(app,'/api/admin/alert-actions',async(req,res,next)=>{try{
  const user=await requireAdmin(req,res);if(!user)return;
  const body=await readAdminJsonBody(req),alertKey=String(body.alertKey||'').trim(),status=String(body.status||'OPEN').toUpperCase(),assignedToUserId=body.assignedToUserId?String(body.assignedToUserId):null,notes=String(body.notes||'').trim();
  if(!alertKey||alertKey.length>500)return res.status(400).json({error:'Invalid alert key.'});
  if(!['OPEN','ACKNOWLEDGED','RESOLVED'].includes(status))return res.status(400).json({error:'Invalid alert status.'});
  if(notes.length>1000)return res.status(400).json({error:'Handling notes must be 1000 characters or fewer.'});
  const saved=(await prisma.$queryRawUnsafe('SELECT private.upsert_admin_alert_action($1,$2,$3,$4) AS "ok"',alertKey,status,assignedToUserId,notes))[0];
  if(!saved?.ok)return res.status(400).json({error:'Choose an active admin account.'});
  await prisma.auditLog.create({data:{actorUserId:user.id,action:'ADMIN_ALERT_HANDLING_UPDATED',entity:'AdminAlertAction',entityId:alertKey,metadata:{status,assignedToUserId,notesLength:notes.length}}});
  res.json({ok:true,status,assignedToUserId,notes,updatedAt:new Date().toISOString(),updatedBy:user.name||user.email});
 }catch(e){next(e)}});
 originalGet.call(app,'/api/admin/system',async(req,res,next)=>{try{
  const user=await requireAdmin(req,res);if(!user)return;
  await prisma.$queryRawUnsafe('SELECT 1');
  res.json({database:true,environment:process.env.NODE_ENV||'production'});
 }catch(e){res.json({database:false,environment:process.env.NODE_ENV||'production'})}});

 originalGet.call(app,'/api/admin/announcements',async(req,res,next)=>{try{
  const user=await requireAdmin(req,res);if(!user)return;await ensureAnnouncementTable(prisma);await publishDueAnnouncementsAsWorker(prisma);
  if(process.env.RLS_ADMIN_ANNOUNCEMENTS_ENABLED==='true'){
   const rows=await prisma.$queryRawUnsafe('SELECT private.get_admin_announcements_overview() AS "data"');
   if(!rows[0]?.data)throw new Error('Admin announcements overview unavailable');
   return res.json(rows[0].data);
  }
  const [announcements,businesses]=await Promise.all([prisma.$queryRawUnsafe('SELECT * FROM "AdminAnnouncement" ORDER BY "createdAt" DESC LIMIT 100'),prisma.business.findMany({orderBy:{name:'asc'},select:{id:true,name:true,type:true}})]);
  res.json({announcements,businesses});
 }catch(e){next(e)}});
 originalPost.call(app,'/api/admin/announcements',async(req,res,next)=>{try{
  const user=await requireAdmin(req,res);if(!user)return;await ensureAnnouncementTable(prisma);const body=await readAdminJsonBody(req);
  const title=String(body.title||'').trim(),message=String(body.message||'').trim(),audience=String(body.audience||'ALL'),ids=Array.isArray(body.businessIds)?[...new Set(body.businessIds.map(String))]:[];
  if(!title||title.length>120||!message||message.length>2000)return res.status(400).json({error:'Enter a title (max 120) and message (max 2000).'});
  if(!['ALL','SELECTED','TYPE_RESTAURANT','TYPE_HOTEL','TYPE_CAFE','TYPE_SALON','TYPE_OTHER','TRIAL_ACTIVE','TRIAL_ENDING_SOON','TRIAL_EXPIRED','SUBSCRIPTION_ACTIVE','SUBSCRIPTION_ENDING_SOON','SUBSCRIPTION_EXPIRED','NO_SUBSCRIPTION','CUSTOM_PLAN'].includes(audience)||(audience==='SELECTED'&&!ids.length))return res.status(400).json({error:'Choose a valid audience and businesses.'});
  if(audience==='SELECTED'&&await prisma.business.count({where:{id:{in:ids}}})!==ids.length)return res.status(400).json({error:'A selected business was not found.'});
  const publishAt=body.publishAt?new Date(body.publishAt):null,expiresAt=body.expiresAt?new Date(body.expiresAt):null;
  if((publishAt&&!Number.isFinite(publishAt.getTime()))||(expiresAt&&!Number.isFinite(expiresAt.getTime()))||(publishAt&&expiresAt&&expiresAt<=publishAt))return res.status(400).json({error:'Check schedule and expiry dates.'});
  const id=crypto.randomUUID(),status=publishAt&&publishAt>Date.now()?'SCHEDULED':'DRAFT';
  await prisma.$executeRawUnsafe('INSERT INTO "AdminAnnouncement"("id","title","message","audience","businessIds","status","publishAt","expiresAt","createdByUserId") VALUES($1,$2,$3,$4,$5::jsonb,$6,$7,$8,$9)',id,title,message,audience,JSON.stringify(ids),status,publishAt,expiresAt,user.id);
  await prisma.auditLog.create({data:{actorUserId:user.id,action:'ANNOUNCEMENT_CREATED',entity:'AdminAnnouncement',entityId:id,metadata:{audience,status}}});res.status(201).json({ok:true,id,status});
 }catch(e){next(e)}});
 originalPatch.call(app,'/api/admin/announcements/:id',async(req,res,next)=>{try{
  const user=await requireAdmin(req,res);if(!user)return;await ensureAnnouncementTable(prisma);const body=await readAdminJsonBody(req);
  const found=await prisma.$queryRawUnsafe('SELECT "status" FROM "AdminAnnouncement" WHERE "id"=$1',req.params.id);if(!found.length)return res.status(404).json({error:'Announcement not found.'});
  if(!['DRAFT','SCHEDULED'].includes(found[0].status))return res.status(409).json({error:'Only drafts and scheduled announcements can be edited.'});
  const title=String(body.title||'').trim(),message=String(body.message||'').trim(),audience=String(body.audience||'ALL'),ids=Array.isArray(body.businessIds)?[...new Set(body.businessIds.map(String))]:[];
  if(!title||title.length>120||!message||message.length>2000)return res.status(400).json({error:'Enter a title and message within the length limits.'});
  if(!['ALL','SELECTED'].includes(audience)||(audience==='SELECTED'&&!ids.length))return res.status(400).json({error:'Choose a valid audience and businesses.'});
  if(audience==='SELECTED'&&await prisma.business.count({where:{id:{in:ids}}})!==ids.length)return res.status(400).json({error:'A selected business was not found.'});
  const publishAt=body.publishAt?new Date(body.publishAt):null,expiresAt=body.expiresAt?new Date(body.expiresAt):null;
  if((publishAt&&!Number.isFinite(publishAt.getTime()))||(expiresAt&&!Number.isFinite(expiresAt.getTime()))||(publishAt&&expiresAt&&expiresAt<=publishAt))return res.status(400).json({error:'Check schedule and expiry dates.'});
  const status=publishAt&&publishAt>Date.now()?'SCHEDULED':'DRAFT';
  await prisma.$executeRawUnsafe('UPDATE "AdminAnnouncement" SET "title"=$2,"message"=$3,"audience"=$4,"businessIds"=$5::jsonb,"status"=$6,"publishAt"=$7,"expiresAt"=$8,"updatedAt"=CURRENT_TIMESTAMP WHERE "id"=$1',req.params.id,title,message,audience,JSON.stringify(ids),status,publishAt,expiresAt);
  res.json({ok:true,status});
 }catch(e){next(e)}});
 originalPost.call(app,'/api/admin/announcements/:id/publish',async(req,res,next)=>{try{
  const user=await requireAdmin(req,res);if(!user)return;await ensureAnnouncementTable(prisma);
  const found=await prisma.$queryRawUnsafe('SELECT "status" FROM "AdminAnnouncement" WHERE "id"=$1',req.params.id);if(!found.length)return res.status(404).json({error:'Announcement not found.'});
  if(!['DRAFT','SCHEDULED'].includes(found[0].status))return res.status(409).json({error:'This announcement cannot be published again.'});
  await prisma.$executeRawUnsafe('UPDATE "AdminAnnouncement" SET "status"=\'PUBLISHED\',"publishAt"=CURRENT_TIMESTAMP,"publishedAt"=CURRENT_TIMESTAMP,"updatedAt"=CURRENT_TIMESTAMP WHERE "id"=$1',req.params.id);
  const delivery=await publishDueAnnouncementsAsWorker(prisma);await prisma.auditLog.create({data:{actorUserId:user.id,action:'ANNOUNCEMENT_PUBLISHED',entity:'AdminAnnouncement',entityId:req.params.id,metadata:delivery}});res.json({ok:true,delivery});
 }catch(e){next(e)}});
 originalGet.call(app,'/api/admin/announcements/:id/delivery-history',async(req,res,next)=>{try{
  const user=await requireAdmin(req,res);if(!user)return;await ensureAnnouncementTable(prisma);
  const found=await prisma.$queryRawUnsafe('SELECT "id","title","status" FROM "AdminAnnouncement" WHERE "id"=$1',req.params.id);
  if(!found.length)return res.status(404).json({error:'Announcement not found.'});
  const businesses=await prisma.$queryRawUnsafe(`SELECT n."businessId",COALESCE(b."name",'Business no longer exists') AS "businessName",COUNT(*)::int AS "notificationCount",COUNT(*) FILTER (WHERE n."readAt" IS NOT NULL)::int AS "readCount",COUNT(*) FILTER (WHERE n."readAt" IS NULL)::int AS "unreadCount",MIN(n."createdAt") AS "firstCreatedAt",MAX(n."createdAt") AS "lastCreatedAt" FROM "Notification" n LEFT JOIN "Business" b ON b."id"=n."businessId" WHERE n."type"=$1 GROUP BY n."businessId",b."name" ORDER BY MAX(n."createdAt") DESC`,'ANNOUNCEMENT:'+req.params.id);
  const totalNotifications=businesses.reduce((sum,row)=>sum+Number(row.notificationCount||0),0);
  res.json({announcement:found[0],businesses,businessesNotified:businesses.length,totalNotifications});
 }catch(e){next(e)}});
 originalDelete.call(app,'/api/admin/announcements/:id',async(req,res,next)=>{try{
  const user=await requireAdmin(req,res);if(!user)return;await ensureAnnouncementTable(prisma);
  const found=await prisma.$queryRawUnsafe('SELECT "status" FROM "AdminAnnouncement" WHERE "id"=$1',req.params.id);if(!found.length)return res.status(404).json({error:'Announcement not found.'});
  if(found[0].status==='PUBLISHED')return res.status(409).json({error:'Published notices remain in owner notification history and cannot be deleted.'});
  await prisma.$executeRawUnsafe('DELETE FROM "AdminAnnouncement" WHERE "id"=$1',req.params.id);res.json({ok:true});
 }catch(e){next(e)}});

}
express.application.get=function(path,...handlers){install(this);return originalGet.call(this,path,...handlers)};
express.application.post=function(path,...handlers){install(this);return originalPost.call(this,path,...handlers)};