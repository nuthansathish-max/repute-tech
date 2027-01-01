import express from 'express';
import crypto from 'node:crypto';
import { prisma } from './db.js';
import { getCookie, tokenHash, randomToken, hashPassword, setSessionCookie } from './auth.js';
import { ADMIN_DELEGABLE_PERMISSION_KEYS, ADMIN_PERMISSION_CATALOG, ADMIN_PERMISSION_TEMPLATES, ensureAdminAccessTables } from './admin-access.js';

// Invitation routes are registered before the main app's JSON middleware because
// this module wraps Express route registration. Parse JSON locally on every
// invitation/permission endpoint that reads req.body.
export const parseAdminInvitationJson = express.json({ limit: '1mb' });
const originalGet = express.application.get;
const originalPost = express.application.post;
const originalPatch = express.application.patch;
let installed = false;
const newId = () => crypto.randomUUID();
const normalizeEmail = value => String(value || '').trim().toLowerCase();

async function getSessionUser(req, cookieName) {
  const token = getCookie(req, cookieName);
  if (!token) return null;
  const session = await prisma.session.findUnique({ where: { tokenHash: tokenHash(token) }, include: { user: true } });
  return session && session.expiresAt > new Date() ? session.user : null;
}
async function requireSuperAdmin(req, res) {
  const user = await getSessionUser(req, 'rp_admin_session');
  if (!user) { res.status(401).json({ error: 'Admin sign-in required.' }); return null; }
  await ensureAdminAccessTables(prisma);
  const accessRows = await prisma.$queryRawUnsafe(
    'SELECT "role","isActive" FROM "AdminAccess" WHERE "userId"=$1 LIMIT 1',
    user.id
  );
  const access = accessRows?.[0];
  if (access && !access.isActive) { res.status(403).json({ error: 'Admin access has been deactivated.' }); return null; }
  if (!access || access.role !== 'SUPER_ADMIN') {
    res.status(403).json({ error: 'Super Admin permission required.' }); return null;
  }
  return user;
}
async function audit(actor, action, entity, id, metadata) {
  return prisma.auditLog.create({ data: { actorUserId: actor, action, entity, entityId: id || null, metadata: metadata || {} } });
}
function getInviteUrl(token) {
  const base = String(process.env.APP_BASE_URL || process.env.FRONTEND_URL || 'https://repute-tech-in.onrender.com').trim();
  const url = new URL(base);
  if (url.protocol !== 'https:') throw new Error('APP_BASE_URL must use HTTPS');
  url.pathname = '/admin-invite'; url.search = '';
  url.hash = 'token=' + encodeURIComponent(token);
  return url.toString();
}
async function createInvitation(actor, email, name, replaceId) {
  await ensureAdminAccessTables(prisma);
  email = normalizeEmail(email); name = String(name || '').trim();
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) { const e = new Error('Enter a valid email address.'); e.status = 400; throw e; }
  if (name.length < 2 || name.length > 80) { const e = new Error('Name must be between 2 and 80 characters.'); e.status = 400; throw e; }
  const existing = await prisma.user.findUnique({ where: { email } });
  if (existing) {
    const existingGrant = await prisma.$queryRawUnsafe('SELECT "id","role","isActive" FROM "AdminAccess" WHERE "userId"=$1 LIMIT 1', existing.id);
    if (existingGrant?.length) {
      const e = new Error('This account already has an Admin access record. Review or reactivate the existing account instead of creating another invitation.');
      e.status = 409;
      throw e;
    }
  }

  const token = randomToken(), digest = tokenHash(token), id = newId();
  const inviteUrl = getInviteUrl(token);
  const expiresAt = new Date(Date.now() + 86400000);
  await prisma.$transaction(async tx => {
    if (replaceId) {
      const revoked = await tx.$queryRawUnsafe(
        'UPDATE "AdminInvitation" SET "status"=\'REVOKED\',"revokedAt"=CURRENT_TIMESTAMP,"updatedAt"=CURRENT_TIMESTAMP WHERE "id"=$1 AND "status"=\'PENDING\' RETURNING "id"',
        replaceId
      );
      if (!revoked?.length) { const e = new Error('Pending invitation not found.'); e.status = 409; throw e; }
    } else {
      await tx.$executeRawUnsafe(
        'UPDATE "AdminInvitation" SET "status"=\'EXPIRED\',"updatedAt"=CURRENT_TIMESTAMP WHERE LOWER("email")=$1 AND "status"=\'PENDING\' AND "expiresAt"<=CURRENT_TIMESTAMP',
        email
      );
      const pending = await tx.$queryRawUnsafe('SELECT "id" FROM "AdminInvitation" WHERE LOWER("email")=$1 AND "status"=\'PENDING\' LIMIT 1', email);
      if (pending?.length) { const e = new Error('A pending invitation already exists. Use Resend instead.'); e.status = 409; throw e; }
    }
    await tx.$executeRawUnsafe(
      'INSERT INTO "AdminInvitation" ("id","email","name","tokenHash","status","invitedByUserId","expiresAt") VALUES ($1,$2,$3,$4,\'PENDING\',$5,$6)',
      id, email, name, digest, actor.id, expiresAt
    );
    await tx.auditLog.create({ data: { actorUserId: actor.id, action: replaceId ? 'ADMIN_INVITATION_RESENT' : 'ADMIN_INVITATION_CREATED', entity: 'AdminInvitation', entityId: id, metadata: { email, expiresAt: expiresAt.toISOString() } } });
  });

  return { id, email, name, expiresAt, inviteUrl };
}
function escapeHtml(value) {
  return String(value ?? '').replace(/[&<>"']/g, c => ({ '&':'&amp;', '<':'&lt;', '>':'&gt;', '"':'&quot;', "'":'&#39;' }[c]));
}
function invitePage() {
  return [
    '<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Accept Admin invitation</title>',
    '<style>body{margin:0;min-height:100vh;display:grid;place-items:center;background:#f4f6fb;color:#182033;font:14px system-ui}.card{width:min(440px,92vw);padding:28px;background:#fff;border:1px solid #ddd9ff;border-radius:16px}h1{font-size:23px}p{color:#687386;line-height:1.5}label{display:block;margin:16px 0 6px;font-weight:650}input{width:100%;box-sizing:border-box;padding:12px;border:1px solid #d9deea;border-radius:9px;font:inherit}button{width:100%;padding:12px;margin-top:18px;border:0;border-radius:9px;background:#5146e5;color:white;font-weight:750}#message{min-height:20px;margin-top:12px;color:#b42318}</style></head><body>',
    '<main class="card"><h1>reputetechs.in Admin invitation</h1><p>Accept this secure invitation to request Admin access. If you already have a reputetechs.in account, sign in with the invited email before accepting so your existing business access remains unchanged. A Super Admin will review your request before Admin access is activated.</p>',
    '<label>Password (at least 12 characters)</label><input id="password" type="password" minlength="12" autocomplete="new-password"><label>Confirm password</label><input id="confirm" type="password" minlength="12" autocomplete="new-password"><button id="accept">Accept invitation</button><div id="message" role="alert"></div><p>Invitation links expire after 24 hours and can only be used once.</p></main>',
    '<script>const token=new URLSearchParams(location.hash.slice(1)).get("token")||"";document.getElementById("accept").onclick=async()=>{const m=document.getElementById("message"),p=document.getElementById("password").value,c=document.getElementById("confirm").value,b=document.getElementById("accept");m.textContent="";if(p.length&&p.length<12){m.textContent="Use at least 12 characters.";return}if(p!==c){m.textContent="Passwords do not match.";return}b.disabled=true;try{const r=await fetch("/api/admin/invitations/accept",{method:"POST",credentials:"include",headers:{"Content-Type":"application/json"},body:JSON.stringify({token,password:p})});const d=await r.json().catch(()=>({}));if(!r.ok)throw new Error(d.error||"Invitation could not be accepted.");m.style.color="#087e61";m.textContent="Your acceptance is submitted. Admin access is waiting for Super Admin approval. You can sign in after approval.";setTimeout(()=>location.href="/admin-login",2200)}catch(e){m.textContent=e.message;b.disabled=false}};</script></body></html>'
  ].join('');
}
function managementScript() {
  const catalog = JSON.stringify(ADMIN_PERMISSION_CATALOG.filter(item => !item.superAdminOnly));
  const templates = JSON.stringify(ADMIN_PERMISSION_TEMPLATES);
  const script = `
  (() => {
  window.__adminAccessLoaded = true;
  const catalog = ${catalog};
  const templates = ${templates};
  const keys = catalog.map(item=>item.key);
  const status = document.getElementById("status");
  async function api(url,opt={}) {
    const controller = new AbortController();
    const timeout = setTimeout(()=>controller.abort(),15000);
    try {
      const response = await fetch(url,{credentials:"include",headers:{"Content-Type":"application/json"},...opt,signal:controller.signal});
      const data = await response.json().catch(()=>({}));
      if(!response.ok) throw new Error(data.error||"Request failed ("+response.status+")");
      return data;
    } catch(error) {
      if(error.name==="AbortError") throw new Error("The Admin access request timed out. Please retry.");
      throw error;
    } finally { clearTimeout(timeout); }
  }
  function esc(value) {
    return String(value??"").replace(/[&<>"]/g,char=>({"&":"&amp;","<":"&lt;",">":"&gt;",'"':"&quot;"}[char]));
  }
  function invitationMailto(invitation) {
    const subject = "Your reputetechs.in Admin invitation";
    const nl = String.fromCharCode(10);
    const body = "Hello "+invitation.name+","+nl+nl+
      "You are invited to join the reputetechs.in Admin platform."+nl+nl+
      "Open this secure, single-use link to accept your invitation:"+nl+
      invitation.inviteUrl+nl+nl+
      "The link expires in 24 hours. After you accept, a Super Admin must approve your Admin access. New Admin accounts start with no payment permissions."+nl+nl+
      "If you already have a reputetechs.in account, sign in with the invited email before opening the link so your existing business access remains unchanged."+nl+nl+
      "Regards,"+nl+"reputetechs.in Team";
    return "mailto:"+encodeURIComponent(invitation.email)+"?subject="+encodeURIComponent(subject)+"&body="+encodeURIComponent(body);
  }
  function openInvitationEmail(invitation) {
    const mailto = invitationMailto(invitation);
    status.textContent = "Invitation created. Opening your email app with the secure link filled in. Review it and tap Send.";
    window.top.location.href = mailto;
  }
  async function load() {
    const admins = document.getElementById("admins");
    const invites = document.getElementById("invites");
    const approvals = document.getElementById("approvalRequests");
    admins.textContent = invites.textContent = approvals.textContent = "Loading…";
    try {
      const data = await api("/api/admin/access");
      invites.innerHTML = data.invitations.length ? data.invitations.map(item =>
        "<div class=item><div><b>"+esc(item.name)+"</b><div class=muted>"+esc(item.email)+" · Expires "+new Date(item.expiresAt).toLocaleString()+"</div></div><div class=actions><button data-resend='"+esc(item.id)+"'>Compose resend email</button><button class=danger data-revoke='"+esc(item.id)+"'>Revoke</button></div></div>"
      ).join("") : "No pending invitations.";
      approvals.innerHTML = data.approvalRequests.length ? data.approvalRequests.map(item =>
        "<div class=item><div><b>"+esc(item.name)+"</b><div class=muted>"+esc(item.email)+" · Accepted "+new Date(item.acceptedAt).toLocaleString()+"</div></div><div class=actions><button class=success data-approve='"+esc(item.id)+"'>Approve Admin access</button><button class=danger data-reject='"+esc(item.id)+"'>Reject request</button></div></div>"
      ).join("") : "No Admin approval requests.";
      admins.innerHTML = data.admins.length ? data.admins.map(item =>
        "<div class=item><div><b>"+esc(item.name)+"</b><div class=muted>"+esc(item.email)+" · "+esc(item.role)+" · "+(item.isActive?"Active":"Inactive")+"</div></div><div class=actions>"+(item.role==="SUPER_ADMIN"?"<span class=muted>Owner-protected account</span>":"<button data-perms='"+esc(item.userId)+"'>Configure access</button><button class=danger data-toggle='"+esc(item.userId)+"' data-active='"+item.isActive+"'>"+(item.isActive?"Deactivate":"Reactivate")+"</button>")+"</div></div>"
      ).join("") : "No Admin access records.";
    } catch(error) {
      admins.textContent = invites.textContent = approvals.textContent = "Could not load Admin access: "+error.message;
      const retry = document.createElement("button"); retry.type="button"; retry.textContent="Retry"; retry.onclick=load; admins.appendChild(retry);
    }
  }
  document.getElementById("send").onclick = async () => {
    const name = document.getElementById("name").value.trim();
    const emailInput = document.getElementById("email");
    const email = emailInput.value.trim().toLowerCase();
    if(name.length<2){status.textContent="Enter the administrator full name (at least 2 characters).";return;}
    if(!email||!emailInput.checkValidity()){status.textContent="Enter a valid email address.";emailInput.focus();return;}
    const button = document.getElementById("send"); button.disabled=true;
    try {
      const result = await api("/api/admin/invitations",{method:"POST",body:JSON.stringify({name,email})});
      openInvitationEmail(result.invitation);
      await load();
    } catch(error) { status.textContent=error.message; }
    finally { button.disabled=false; }
  };
  document.addEventListener("click",async event=>{
    const button=event.target.closest("button"); if(!button)return;
    try {
      if(button.dataset.revoke){
        await api("/api/admin/invitations/"+button.dataset.revoke+"/revoke",{method:"POST"});
        status.textContent="Pending invitation revoked. Its secure link can no longer be used."; await load();
      } else if(button.dataset.resend){
        const result=await api("/api/admin/invitations/"+button.dataset.resend+"/resend",{method:"POST"});
        openInvitationEmail(result.invitation); await load();
      } else if(button.dataset.approve){
        if(!confirm("Approve Admin access for this person? They will start with no delegated dashboard or payment permissions."))return;
        await api("/api/admin/invitations/"+button.dataset.approve+"/approve",{method:"POST"});
        status.textContent="Admin access approved. Payment permissions remain off until you grant them."; await load();
      } else if(button.dataset.reject){
        if(!confirm("Reject this Admin access request? The person will not receive Admin access."))return;
        await api("/api/admin/invitations/"+button.dataset.reject+"/reject",{method:"POST"});
        status.textContent="Admin access request rejected."; await load();
      } else if(button.dataset.toggle){
        await api("/api/admin/access/"+button.dataset.toggle+"/status",{method:"PATCH",body:JSON.stringify({isActive:button.dataset.active!=="true"})});
        await load();
      } else if(button.dataset.perms){
        const data=await api("/api/admin/access/"+button.dataset.perms+"/permissions");
        const box=document.createElement("section"); box.className="panel";
        const groups=[...new Set(catalog.map(item=>item.group))];
        const effectivePermissions=new Set(data.permissions);
        const impliedViews={TENANTS_MANAGE:'TENANTS_VIEW',TENANTS_EXPORT:'TENANTS_VIEW',USERS_MANAGE:'USERS_VIEW',PLATFORM_ANALYTICS_EXPORT:'PLATFORM_ANALYTICS_VIEW',BUSINESS_HEALTH_MANAGE:'BUSINESS_HEALTH_VIEW',SUBSCRIPTIONS_MANAGE:'SUBSCRIPTIONS_VIEW',BILLING_MANAGE:'BILLING_VIEW',FEATURE_FLAGS_MANAGE:'FEATURE_FLAGS_VIEW',ANNOUNCEMENTS_MANAGE:'ANNOUNCEMENTS_VIEW',REVIEWS_MANAGE:'REVIEWS_VIEW',AI_USAGE_MANAGE:'AI_USAGE_VIEW',GOOGLE_API_MANAGE:'GOOGLE_API_VIEW',WHATSAPP_API_MANAGE:'WHATSAPP_API_VIEW',WEBHOOKS_MANAGE:'WEBHOOKS_VIEW',MENU_QR_MANAGE:'MENU_QR_VIEW',ORDERS_MANAGE:'ORDERS_VIEW',INVOICES_MANAGE:'INVOICES_VIEW',PAYOUTS_MANAGE:'PAYOUTS_VIEW',AUDIT_LOGS_EXPORT:'AUDIT_LOGS_VIEW',BILLING_TIERS_MANAGE:'BILLING_TIERS_VIEW',NOTIFICATIONS_MANAGE:'NOTIFICATIONS_VIEW',PAYMENTS_CONFIGURE_UPI:'PAYMENTS_VIEW',PAYMENTS_VERIFY:'PAYMENTS_VIEW',PAYMENTS_APPROVE:'PAYMENTS_VIEW',PAYMENTS_REFUND:'PAYMENTS_VIEW',SUBSCRIPTIONS_ACTIVATE:'PAYMENTS_VIEW',PAYMENTS_EXPORT:'PAYMENTS_VIEW'};
        for(const [action,view] of Object.entries(impliedViews))if(effectivePermissions.has(action))effectivePermissions.add(view);
        box.innerHTML = '<h3>Access permissions · ' + esc(data.email) + '</h3><p class=muted>Choose a role template, then customise individual dashboard and action permissions. New dashboards are denied by default.</p><label class=field>Permission template<select id="permissionTemplate"><option value="CUSTOM">Custom Admin · ' + (effectivePermissions.size ? 'customised permissions' : 'no permissions') + '</option>' +
          Object.entries(templates).filter(([key])=>key!=="CUSTOM").map(([key,item])=>'<option value="' + key + '">' + esc(item.label) + '</option>').join('') +
          '</select></label><div id="templateDescription" class=muted style="margin:8px 0"></div><div class=permission-actions><button id="savePermissions" class=primary type=button>Save permissions</button><button id="closePermissions" type=button>Close</button><span id="permissionSaveStatus" class=muted role=status aria-live=polite></span></div>' +
          groups.map(group=>'<section style="border-top:1px solid #edf0f5;padding-top:10px;margin-top:12px"><h4 style="margin:0 0 8px">' + esc(group) + '</h4><div class=permissions>' +
            catalog.filter(item=>item.group===group).map(item=>'<label><input type=checkbox data-permission value="' + item.key + '" ' + (effectivePermissions.has(item.key)?"checked":"") + '><span>' + esc(item.dashboard) + ' — ' + esc(item.action) + '</span></label>').join('') +
          '</div></section>').join('') +
          '<section style="border-top:1px solid #edf0f5;padding-top:10px;margin-top:12px"><h4>Owner-only areas</h4><p class=muted>Platform Settings, Admin Accounts & RBAC, Dangerous Actions and Emergency Kill Switch remain Super Admin only.</p></section>';
        const templateSelect=box.querySelector("#permissionTemplate"),templateDescription=box.querySelector("#templateDescription");
        const customOption=templateSelect.querySelector('option[value="CUSTOM"]');
        const updateTemplateDescription=()=>{const item=templates[templateSelect.value];templateDescription.textContent=item?.description||"Customise every permission individually."};
        const updateCustomTemplateLabel=()=>{if(customOption)customOption.textContent="Custom Admin · "+(box.querySelectorAll("[data-permission]:checked").length?"customised permissions":"no permissions")};
        templateSelect.addEventListener("change",()=>{const selected=templates[templateSelect.value]?.permissions||[];box.querySelectorAll("[data-permission]").forEach(input=>{input.checked=selected.includes(input.value)});updateCustomTemplateLabel();updateTemplateDescription()});
        box.querySelectorAll("[data-permission]").forEach(input=>input.addEventListener("change",()=>{templateSelect.value="CUSTOM";updateCustomTemplateLabel();updateTemplateDescription()}));
        updateCustomTemplateLabel();
        updateTemplateDescription();
        const host=document.getElementById("permissionEditor"); host.replaceChildren(box);
        box.querySelector("#closePermissions").onclick=()=>host.replaceChildren();
        box.querySelector("#savePermissions").onclick=async()=>{
          const saveButton=box.querySelector("#savePermissions");
          const saveStatus=box.querySelector("#permissionSaveStatus");
          const permissions=[...box.querySelectorAll("[data-permission]:checked")].map(input=>input.value);
          saveButton.disabled=true;
          saveButton.textContent="Saving…";
          saveStatus.textContent="Saving permissions…";
          try {
            const result=await api("/api/admin/access/"+button.dataset.perms+"/permissions",{method:"PATCH",body:JSON.stringify({permissions})});
            if(!result?.ok)throw new Error("The server did not confirm the permission update.");
            const verified=await api("/api/admin/access/"+button.dataset.perms+"/permissions");
            const saved=new Set(verified.permissions||[]);
            if(saved.size!==new Set(permissions).size||permissions.some(permission=>!saved.has(permission)))throw new Error("The saved permissions could not be verified. Please retry.");
            host.replaceChildren();
            status.textContent="Permissions saved and verified.";
            await load();
          } catch(error) {
            saveStatus.textContent="Save failed: "+error.message;
            saveButton.disabled=false;
            saveButton.textContent="Save permissions";
          }
        };
      }
    } catch(error) { status.textContent=error.message; }
  });
  load();
  })();
  `;

  return script;
}

function managementPage() {
  const html = `<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Admin Access · reputetechs.in</title>
  <style>
  *{box-sizing:border-box}body{margin:0;background:transparent;color:#182033;font:13px system-ui}.wrap{width:100%;max-width:none;margin:0;padding:0}.panel{background:#fff;border:1px solid #ddd9ff;border-radius:14px;padding:18px;margin-bottom:14px}.grid{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:12px}.field{display:grid;gap:6px}input{padding:10px;border:1px solid #d9deea;border-radius:8px;font:inherit}button{padding:9px 12px;border:1px solid #d9deea;border-radius:8px;background:#fff;font-weight:700;cursor:pointer}.primary{background:#5146e5;color:#fff;border-color:#5146e5}.danger{color:#b42318;border-color:#fecaca}.success{color:#087e61;border-color:#a7e6d0}.item{padding:12px 0;border-bottom:1px solid #edf0f5;display:flex;justify-content:space-between;gap:10px;align-items:center}.muted{color:#687386}.permissions{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:8px;margin:12px 0}.permissions label{display:flex;gap:7px;align-items:center}.permission-actions{position:sticky;top:0;z-index:5;display:flex;align-items:center;gap:8px;flex-wrap:wrap;padding:10px 0;background:#fff;border-bottom:1px solid #e8ebf2}.permission-actions #permissionSaveStatus{font-size:12px}.permission-actions button:disabled{opacity:.65;cursor:wait}.actions{display:flex;gap:7px;flex-wrap:wrap}@media(max-width:650px){.grid{grid-template-columns:1fr}.item{align-items:flex-start;flex-direction:column}}
  </style></head><body><main class="wrap">
    <header class="panel"><h1>Admin Access Management</h1><div class="muted">Invite administrators, approve accepted requests and manage individual permissions.</div></header>
  <section class="panel"><h2>Invite an Admin</h2><div class="grid"><label class="field">Full name<input id="name" maxlength="80" autocomplete="name" required></label><label class="field">Email<input id="email" type="email" maxlength="254" autocomplete="email" required></label></div><p><button class="primary" id="send" type="button">Compose invitation email</button></p><div id="status" class="muted" role="status" aria-live="polite"></div></section>
  <section class="panel"><h2>Pending invitations</h2><div id="invites" class="muted">Loading…</div></section>
  <section class="panel"><h2>Approval requests</h2><div class="muted">People who accepted their secure invitation appear here until a Super Admin approves or rejects access.</div><div id="approvalRequests" class="muted">Loading…</div></section>
  <section class="panel"><h2>Admin accounts</h2><div id="admins" class="muted">Loading…</div></section>
  <div id="permissionEditor"></div></main></body></html>`;
  return html.replace("</body>", `<script>
    window.__adminAccessLoaded=false;
    setTimeout(function(){
      if(window.__adminAccessLoaded)return;
      var status=document.getElementById("status");
      status.textContent="Admin controls are taking too long to load. Refresh this section to retry.";
      document.querySelectorAll("#invites,#approvalRequests,#admins").forEach(function(el){el.textContent="Admin data did not load."});
      var retry=document.createElement("button");retry.type="button";retry.textContent="Retry";retry.onclick=function(){location.reload()};status.appendChild(retry);
    },20000);
    window.addEventListener("error",function(event){
      if(event.target&&event.target.id==="adminAccessUiScript"){
        var status=document.getElementById("status");
        status.textContent="Admin controls script failed to download. Check the connection and retry.";
        document.querySelectorAll("#invites,#approvalRequests,#admins").forEach(function(el){el.textContent="Admin controls failed to load."});
      }
    },true);
  </script><script id="adminAccessUiScript" src="/admin-access-ui.js" defer></script></body>`);
}

function install(app) {
  if (installed) return;
  installed = true;
  originalGet.call(app, '/admin-invite', (req, res) => { res.set('Cache-Control', 'no-store'); res.set('Referrer-Policy', 'no-referrer'); res.type('html').send(invitePage()); });
  // This asset contains UI code only. All data and mutation endpoints below
  // independently enforce Super Admin authorization, so the script download
  // must not perform a second database-backed session check.
  originalGet.call(app, '/admin-access-ui.js', (req, res) => {
    res.set('Cache-Control', 'no-store');
    res.type('application/javascript').send(managementScript());
  });
  originalGet.call(app, '/admin-access', async (req, res, next) => {
    try { const actor = await requireSuperAdmin(req, res); if (!actor) return; res.set('Cache-Control', 'no-store'); res.type('html').send(managementPage()); }
    catch (e) { next(e); }
  });
  originalGet.call(app, '/api/admin/access', async (req, res, next) => {
    try {
      const actor = await requireSuperAdmin(req, res); if (!actor) return;
      // requireSuperAdmin has already verified the AdminAccess tables. Fetch the
      // three independent lists concurrently so one slow query does not serialize
      // the entire Admin Accounts screen.
      const rows = await prisma.$queryRawUnsafe(`
        SELECT
          COALESCE((SELECT json_agg(json_build_object('id',i."id",'email',i."email",'name',i."name",'expiresAt',i."expiresAt",'createdAt',i."createdAt") ORDER BY i."createdAt" DESC)
            FROM "AdminInvitation" i WHERE i."status"='PENDING' AND i."expiresAt">CURRENT_TIMESTAMP), '[]'::json) AS "invitations",
          COALESCE((SELECT json_agg(json_build_object('id',i."id",'email',i."email",'name',i."name",'acceptedAt',i."acceptedAt",'userId',u."id") ORDER BY i."acceptedAt" DESC)
            FROM "AdminInvitation" i JOIN "User" u ON u."id"=i."acceptedUserId" JOIN "AdminAccess" a ON a."userId"=u."id"
            WHERE i."status"='ACCEPTED' AND a."role"='ADMIN' AND a."isActive"=FALSE), '[]'::json) AS "approvalRequests",
          COALESCE((SELECT json_agg(json_build_object('userId',a."userId",'role',a."role",'isActive',a."isActive",'name',u."name",'email',u."email") ORDER BY a."createdAt" DESC)
            FROM "AdminAccess" a JOIN "User" u ON u."id"=a."userId"
            WHERE NOT (a."role"='ADMIN' AND a."isActive"=FALSE AND EXISTS (
              SELECT 1 FROM "AdminInvitation" i WHERE i."acceptedUserId"=a."userId" AND i."status"='ACCEPTED'
            ))), '[]'::json) AS "admins"
      `);
      const data = rows?.[0] || {};
      res.json({ invitations: data.invitations || [], approvalRequests: data.approvalRequests || [], admins: data.admins || [] });
    } catch (e) { next(e); }
  });
  originalPost.call(app, '/api/admin/invitations', parseAdminInvitationJson, async (req, res, next) => {
    try { const actor = await requireSuperAdmin(req, res); if (!actor) return; const result = await createInvitation(actor, req.body?.email, req.body?.name); res.status(201).json({ ok: true, invitation: result }); }
    catch (e) { res.status(e.status || 500).json({ error: e.status ? e.message : 'Invitation could not be created.' }); }
  });
  originalPost.call(app, '/api/admin/invitations/:id/resend', async (req, res, next) => {
    try {
      const actor = await requireSuperAdmin(req, res); if (!actor) return;
      const old = await prisma.$queryRawUnsafe('SELECT "email","name" FROM "AdminInvitation" WHERE "id"=$1 AND "status"=\'PENDING\' LIMIT 1', req.params.id);
      if (!old?.length) return res.status(404).json({ error: 'Pending invitation not found.' });
      const result = await createInvitation(actor, old[0].email, old[0].name, req.params.id);
      res.json({ ok: true, invitation: result });
    } catch (e) { res.status(e.status || 500).json({ error: e.status ? e.message : 'Could not prepare a replacement invitation.' }); }
  });
  originalPost.call(app, '/api/admin/invitations/:id/revoke', async (req, res, next) => {
    try {
      const actor = await requireSuperAdmin(req, res); if (!actor) return;
      const rows = await prisma.$queryRawUnsafe('UPDATE "AdminInvitation" SET "status"=\'REVOKED\',"revokedAt"=CURRENT_TIMESTAMP,"updatedAt"=CURRENT_TIMESTAMP WHERE "id"=$1 AND "status"=\'PENDING\' RETURNING "email"', req.params.id);
      if (!rows?.length) return res.status(404).json({ error: 'Pending invitation not found.' });
      await audit(actor.id, 'ADMIN_INVITATION_REVOKED', 'AdminInvitation', req.params.id, { email: rows[0].email });
      res.json({ ok: true });
    } catch (e) { next(e); }
  });
  originalPost.call(app, '/api/admin/invitations/:id/approve', async (req, res, next) => {
    try {
      const actor = await requireSuperAdmin(req, res); if (!actor) return;
      const invitations = await prisma.$queryRawUnsafe('SELECT "acceptedUserId","email" FROM "AdminInvitation" WHERE "id"=$1 AND "status"=\'ACCEPTED\' LIMIT 1', req.params.id);
      const invite = invitations?.[0];
      if (!invite?.acceptedUserId) return res.status(404).json({ error: 'Pending approval request not found.' });
      await prisma.$transaction(async tx => {
        const rows = await tx.$queryRawUnsafe('UPDATE "AdminAccess" SET "isActive"=TRUE,"updatedAt"=CURRENT_TIMESTAMP WHERE "userId"=$1 AND "role"=\'ADMIN\' AND "isActive"=FALSE RETURNING "id"', invite.acceptedUserId);
        if (!rows?.length) { const error = new Error('The pending Admin account could not be activated.'); error.status = 409; throw error; }
        await tx.auditLog.create({ data: { actorUserId: actor.id, action: 'ADMIN_INVITATION_APPROVED', entity: 'AdminInvitation', entityId: req.params.id, metadata: { email: invite.email, userId: invite.acceptedUserId } } });
      });
      res.json({ ok: true });
    } catch (e) { res.status(e.status || 500).json({ error: e.status ? e.message : 'Could not approve this Admin request.' }); }
  });
  originalPost.call(app, '/api/admin/invitations/:id/reject', async (req, res, next) => {
    try {
      const actor = await requireSuperAdmin(req, res); if (!actor) return;
      const invitations = await prisma.$queryRawUnsafe('SELECT "acceptedUserId","email" FROM "AdminInvitation" WHERE "id"=$1 AND "status"=\'ACCEPTED\' LIMIT 1', req.params.id);
      const invite = invitations?.[0];
      if (!invite?.acceptedUserId) return res.status(404).json({ error: 'Pending approval request not found.' });
      await prisma.$transaction(async tx => {
        const rows = await tx.$queryRawUnsafe('UPDATE "AdminInvitation" SET "status"=\'REVOKED\',"revokedAt"=CURRENT_TIMESTAMP,"updatedAt"=CURRENT_TIMESTAMP WHERE "id"=$1 AND "status"=\'ACCEPTED\' RETURNING "id"', req.params.id);
        if (!rows?.length) { const error = new Error('This approval request has already been handled.'); error.status = 409; throw error; }
        await tx.$executeRawUnsafe('DELETE FROM "AdminAccess" WHERE "userId"=$1 AND "role"=\'ADMIN\'', invite.acceptedUserId);
        await tx.auditLog.create({ data: { actorUserId: actor.id, action: 'ADMIN_INVITATION_REJECTED', entity: 'AdminInvitation', entityId: req.params.id, metadata: { email: invite.email, userId: invite.acceptedUserId } } });
      });
      res.json({ ok: true });
    } catch (e) { res.status(e.status || 500).json({ error: e.status ? e.message : 'Could not reject this Admin request.' }); }
  });
  originalPost.call(app, '/api/admin/invitations/accept', parseAdminInvitationJson, async (req, res, next) => {
    try {
      const token = String(req.body?.token || ''), password = String(req.body?.password || '');
      if (!/^[a-f0-9]{64}$/i.test(token) || password.length > 200) return res.status(400).json({ error: 'This invitation is invalid or has expired.' });
      await ensureAdminAccessTables(prisma);
      const digest = tokenHash(token);
      const rlsInvitationBootstrapEnabled = process.env.RLS_REQUEST_CONTEXT_ENABLED === 'true';
      const found = rlsInvitationBootstrapEnabled
        ? await prisma.$queryRawUnsafe('SELECT "id","email","name","invitedByUserId" FROM private.lookup_admin_invitation($1)', digest)
        : await prisma.$queryRawUnsafe('SELECT "id","email","name","invitedByUserId" FROM "AdminInvitation" WHERE "tokenHash"=$1 AND "status"=\'PENDING\' AND "expiresAt">CURRENT_TIMESTAMP LIMIT 1', digest);
      const invite = found?.[0];
      if (!invite) return res.status(400).json({ error: 'This invitation is invalid or has expired.' });
      const existing = await prisma.user.findUnique({ where: { email: invite.email } });
      const signedIn = await getSessionUser(req, 'rp_session');
      if (existing && (!signedIn || signedIn.id !== existing.id)) return res.status(401).json({ error: 'Sign in to your existing account using the invited email, then accept again.' });
      if ((!existing || !existing.passwordHash) && password.length < 12) return res.status(400).json({ error: 'Use a password with at least 12 characters.' });
      const rlsInvitationBootstrapEnabled = process.env.RLS_REQUEST_CONTEXT_ENABLED === 'true';
      const invitationSessionToken = existing ? null : randomToken();
      const invitationSessionExpiresAt = invitationSessionToken ? new Date(Date.now() + 14 * 864e5) : null;
      const user = await prisma.$transaction(async tx => {
        let account = existing;
        if (rlsInvitationBootstrapEnabled) {
          if (!account) account = await tx.user.create({ data: { email: invite.email, name: invite.name, passwordHash: hashPassword(password), role: 'OWNER' } });
          else if (!account.passwordHash) account = await tx.user.update({ where: { id: account.id }, data: { passwordHash: hashPassword(password) } });

          const accepted = await tx.$queryRawUnsafe(
            'SELECT "id","invitedByUserId" FROM private.accept_admin_invitation($1,$2,$3)',
            digest, account.id, newId()
          );
          if (!accepted?.length) {
            const error = new Error('This invitation is invalid or has expired.');
            error.code = 'ADMIN_INVITATION_INVALID';
            throw error;
          }
          if (invitationSessionToken) {
            const sessionRows = await tx.$queryRawUnsafe(
              'SELECT private.create_invitation_session($1,$2,$3,$4,$5) AS created',
              digest, account.id, newId(), tokenHash(invitationSessionToken), invitationSessionExpiresAt
            );
            if (sessionRows?.[0]?.created !== true) {
              const error = new Error('The invitation session could not be created safely.');
              error.code = 'ADMIN_INVITATION_SESSION_FAILED';
              throw error;
            }
          }
        } else {
          const used = await tx.$queryRawUnsafe(
            'UPDATE "AdminInvitation" SET "status"=\'ACCEPTED\',"acceptedAt"=CURRENT_TIMESTAMP,"updatedAt"=CURRENT_TIMESTAMP WHERE "id"=$1 AND "tokenHash"=$2 AND "status"=\'PENDING\' AND "expiresAt">CURRENT_TIMESTAMP RETURNING "id"',
            invite.id, digest
          );
          if (!used?.length) return null;
          if (!account) account = await tx.user.create({ data: { email: invite.email, name: invite.name, passwordHash: hashPassword(password), role: 'OWNER' } });
          else if (!account.passwordHash) account = await tx.user.update({ where: { id: account.id }, data: { passwordHash: hashPassword(password) } });
          await tx.$executeRawUnsafe('UPDATE "AdminInvitation" SET "acceptedUserId"=$1 WHERE "id"=$2', account.id, invite.id);
          await tx.$executeRawUnsafe('INSERT INTO "AdminAccess" ("id","userId","role","isActive","grantedByUserId") VALUES ($1,$2,\'ADMIN\',FALSE,$3) ON CONFLICT ("userId") DO UPDATE SET "role"=\'ADMIN\',"isActive"=FALSE,"grantedByUserId"=EXCLUDED."grantedByUserId","updatedAt"=CURRENT_TIMESTAMP WHERE "AdminAccess"."role"=\'ADMIN\'', newId(), account.id, invite.invitedByUserId);
          await tx.$executeRawUnsafe('DELETE FROM "AdminPermission" WHERE "adminAccessId" IN (SELECT "id" FROM "AdminAccess" WHERE "userId"=$1 AND "role"=\'ADMIN\')', account.id);
          const access = await tx.$queryRawUnsafe('SELECT "id" FROM "AdminAccess" WHERE "userId"=$1 AND "role"=\'ADMIN\' AND "isActive"=FALSE LIMIT 1', account.id);
          if (!access?.length) throw new Error('Pending Admin access could not be created.');
          if (invitationSessionToken) {
            await tx.session.create({ data: { tokenHash: tokenHash(invitationSessionToken), userId: account.id, expiresAt: invitationSessionExpiresAt } });
          }
        }
        await tx.auditLog.create({ data: { actorUserId: account.id, action: 'ADMIN_INVITATION_ACCEPTED_PENDING_APPROVAL', entity: 'AdminInvitation', entityId: invite.id, metadata: { invitedByUserId: invite.invitedByUserId } } });
        return account;
      });
      if (!user) return res.status(400).json({ error: 'This invitation is invalid or has expired.' });
      if (invitationSessionToken) setSessionCookie(res, invitationSessionToken);
      res.json({ ok: true, pendingApproval: true });
    } catch (e) {
      if (e?.code === 'ADMIN_INVITATION_INVALID') return res.status(400).json({ error: 'This invitation is invalid or has expired.' });
      if (e?.code === 'ADMIN_INVITATION_SESSION_FAILED') return res.status(500).json({ error: 'Could not safely create the invitation session.' });
      next(e);
    }
  });
  originalGet.call(app, '/api/admin/access/:userId/permissions', async (req, res, next) => {
    try {
      const actor = await requireSuperAdmin(req, res); if (!actor) return;
      const rows = await prisma.$queryRawUnsafe('SELECT "id","role" FROM "AdminAccess" WHERE "userId"=$1 LIMIT 1', req.params.userId);
      if (!rows?.length) return res.status(404).json({ error: 'Admin account not found.' });
      if (rows[0].role === 'SUPER_ADMIN') return res.status(409).json({ error: 'Super Admin permissions are controlled by secure owner provisioning.' });
      const grants = await prisma.$queryRawUnsafe('SELECT "permission" FROM "AdminPermission" WHERE "adminAccessId"=$1', rows[0].id);
      const user = await prisma.user.findUnique({ where: { id: req.params.userId }, select: { email: true } });
      res.json({ email: user?.email, permissions: (grants || []).map(row => row.permission).filter(permission => ADMIN_DELEGABLE_PERMISSION_KEYS.includes(permission)) });
    } catch (e) { next(e); }
  });
  originalPatch.call(app, '/api/admin/access/:userId/permissions', parseAdminInvitationJson, async (req, res, next) => {
    try {
      const actor = await requireSuperAdmin(req, res); if (!actor) return;
      const requested = req.body?.permissions;
      if (!Array.isArray(requested) || requested.some(p => !ADMIN_DELEGABLE_PERMISSION_KEYS.includes(p))) return res.status(400).json({ error: 'Choose valid permissions.' });
      const rows = await prisma.$queryRawUnsafe('SELECT "id","role" FROM "AdminAccess" WHERE "userId"=$1 LIMIT 1', req.params.userId);
      if (!rows?.length) return res.status(404).json({ error: 'Admin account not found.' });
      if (rows[0].role === 'SUPER_ADMIN') return res.status(409).json({ error: 'Super Admin permissions are controlled by secure owner provisioning.' });
      await prisma.$transaction(async tx => {
        await tx.$executeRawUnsafe('DELETE FROM "AdminPermission" WHERE "adminAccessId"=$1', rows[0].id);
        for (const p of [...new Set(requested)]) await tx.$executeRawUnsafe('INSERT INTO "AdminPermission" ("id","adminAccessId","permission","grantedByUserId") VALUES ($1,$2,$3,$4)', newId(), rows[0].id, p, actor.id);
        await tx.auditLog.create({ data: { actorUserId: actor.id, action: 'ADMIN_PERMISSIONS_UPDATED', entity: 'AdminAccess', entityId: rows[0].id, metadata: { userId: req.params.userId, permissions: [...new Set(requested)] } } });
      });
      res.json({ ok: true });
    } catch (e) { next(e); }
  });
  originalPatch.call(app, '/api/admin/access/:userId/status', parseAdminInvitationJson, async (req, res, next) => {
    try {
      const actor = await requireSuperAdmin(req, res); if (!actor) return;
      if (typeof req.body?.isActive !== 'boolean') return res.status(400).json({ error: 'Choose an active status.' });
      const rows = await prisma.$queryRawUnsafe('UPDATE "AdminAccess" SET "isActive"=$2,"updatedAt"=CURRENT_TIMESTAMP WHERE "userId"=$1 AND "role"=\'ADMIN\' RETURNING "id"', req.params.userId, req.body.isActive);
      if (!rows?.length) return res.status(404).json({ error: 'Admin account not found.' });
      await audit(actor.id, req.body.isActive ? 'ADMIN_ACCESS_REACTIVATED' : 'ADMIN_ACCESS_DEACTIVATED', 'AdminAccess', rows[0].id, { userId: req.params.userId });
      res.json({ ok: true });
    } catch (e) { next(e); }
  });
}
express.application.get = function(path, ...handlers) { install(this); return originalGet.call(this, path, ...handlers); };
express.application.post = function(path, ...handlers) { install(this); return originalPost.call(this, path, ...handlers); };
express.application.patch = function(path, ...handlers) { install(this); return originalPatch.call(this, path, ...handlers); };
