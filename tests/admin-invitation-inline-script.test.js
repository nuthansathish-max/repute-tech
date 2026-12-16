import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { Script } from 'node:vm';

const source = await readFile(new URL('../admin-invitations.js', import.meta.url), 'utf8');

function buildGeneratedManagementScript() {
  const startMarker = '  const script = `';
  const endMarker = '\n  `;\n\n  return script;';
  const start = source.indexOf(startMarker);
  const end = source.indexOf(endMarker, start);
  assert.notEqual(start, -1, 'management script template exists');
  assert.ok(end > start, 'management script template has a closing delimiter');

  // Evaluate the same template-literal interpolation that managementScript()
  // performs at runtime. Parsing only the raw template body misses escaping
  // errors introduced when JavaScript turns template escapes into output.
  const template = source.slice(start + startMarker.length, end);
  return new Function('catalog', 'templates', 'return `' + template + '`;')('[]', '{}');
}

test('generated Admin access management asset is valid JavaScript after template interpolation', () => {
  const generatedScript = buildGeneratedManagementScript();
  assert.match(generatedScript, /window\.__adminAccessLoaded = true;/);
  assert.ok(generatedScript.includes('box.innerHTML ='), 'permission editor markup is included in the generated asset');
  try {
    new Script(generatedScript, { filename: 'generated-admin-access-ui.js' });
  } catch (error) {
    assert.fail('Generated browser asset failed to parse: ' + error.stack);
  }
});


test('permission editor keeps save controls visible and verifies persisted grants before closing', () => {
  assert.ok(source.includes('class=permission-actions'));
  assert.ok(source.includes('position:sticky;top:0'));
  assert.ok(source.includes('Saving permissions…'));
  assert.ok(source.includes('const verified=await api("/api/admin/access/"+button.dataset.perms+"/permissions")'));
  assert.ok(source.includes('Save failed: "+error.message'));
  assert.ok(source.includes('Permissions saved and verified.'));
});

test('invitation composer sends a server-created, single-use invitation URL through the user email app', () => {
  assert.ok(source.includes('function invitationMailto(invitation)'));
  assert.ok(source.includes('invitation.inviteUrl'));
  assert.ok(source.includes('window.top.location.href = mailto;'));
  assert.ok(source.includes('return { id, email, name, expiresAt, inviteUrl };'));
  assert.ok(!source.includes('sendAdminInvitationEmail'));
});

test('acceptance waits for explicit Super Admin approval and new Admins start inactive', () => {
  assert.ok(source.includes('VALUES ($1,$2,') && source.includes(',FALSE,$3)'));
  assert.ok(source.includes('ADMIN_INVITATION_ACCEPTED_PENDING_APPROVAL'));
  assert.ok(source.includes('/api/admin/invitations/:id/approve'));
  assert.ok(source.includes('/api/admin/invitations/:id/reject'));
  assert.ok(source.includes('ADMIN_INVITATION_APPROVED'));
  assert.ok(source.includes('ADMIN_INVITATION_REJECTED'));
});

test('Admin access loading uses a single aggregated data query and bounded script-load fallback', () => {
  assert.ok(source.includes('window.__adminAccessLoaded = true;'));
  assert.ok(source.includes('},20000)'));
  assert.ok(source.includes('COALESCE((SELECT json_agg(json_build_object('));
  assert.ok(!source.includes('getAdminAccessStatusForUser(prisma, user.id)'));
  assert.ok(!source.includes('getAdminAccessForUser(prisma, user.id)'));
});

test('approval copy reflects the temporary 2FA pause', () => {
  assert.ok(source.includes('They will start with no delegated dashboard or payment permissions.'));
  assert.ok(!source.includes('complete two-factor authentication before entering the Admin dashboard'));
});

test('Admin access page loads the UI from its dedicated static asset while data APIs remain protected', () => {
  assert.ok(source.includes('src="/admin-access-ui.js" defer'));
  assert.ok(source.includes('id="adminAccessUiScript"'));
  assert.ok(source.includes('Admin controls script failed to download'));
  assert.ok(source.includes("originalGet.call(app, '/admin-access-ui.js'"));
  assert.ok(source.includes("res.type('application/javascript').send(managementScript())"));
  assert.ok(source.includes("originalGet.call(app, '/api/admin/access'"));
  assert.ok(source.includes('const actor = await requireSuperAdmin(req, res); if (!actor) return;'));
  assert.ok(source.includes('window.__adminAccessLoaded = true;'));
});


test('custom permission template label reflects saved grants and manual checkbox edits', () => {
  assert.ok(source.includes("effectivePermissions.size ? 'customised permissions' : 'no permissions'"));
  assert.ok(source.includes('const updateCustomTemplateLabel=()=>'));
  assert.ok(source.includes('templateSelect.value="CUSTOM"'));
});
