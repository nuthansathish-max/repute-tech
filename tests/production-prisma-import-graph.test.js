import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('../', import.meta.url));
const entrypoint = path.join(root, 'production.js');

function localSpecifiers(source) {
  const found = new Set();
  const patterns = [
    /\bimport\s+(?:[\s\S]*?\s+from\s*)?['"]((?:\.\.\/|\.\/)[^'"]+)['"]/g,
    /\bexport\s+[\s\S]*?\s+from\s*['"]((?:\.\.\/|\.\/)[^'"]+)['"]/g,
    /\bimport\s*\(\s*['"]((?:\.\.\/|\.\/)[^'"]+)['"]\s*\)/g
  ];
  for (const pattern of patterns) {
    for (const match of source.matchAll(pattern)) found.add(match[1]);
  }
  return [...found];
}

async function resolveLocalImport(fromFile, specifier) {
  const base = path.resolve(path.dirname(fromFile), specifier);
  const candidates = path.extname(base)
    ? [base]
    : [base, base + '.js', base + '.mjs', base + '.cjs'];
  for (const candidate of candidates) {
    try {
      const stat = await import('node:fs/promises').then(fs => fs.stat(candidate));
      if (stat.isFile()) return candidate;
    } catch {}
  }
  throw new Error(`Unable to resolve local import ${specifier} from ${path.relative(root, fromFile)}`);
}

async function productionImportGraph() {
  const pending = [entrypoint];
  const visited = new Set();
  while (pending.length) {
    const current = pending.pop();
    if (visited.has(current)) continue;
    visited.add(current);
    const source = await readFile(current, 'utf8');
    for (const specifier of localSpecifiers(source)) {
      const resolved = await resolveLocalImport(current, specifier);
      if (/\.(?:js|mjs|cjs)$/i.test(resolved)) pending.push(resolved);
    }
  }
  return [...visited];
}

test('configured production entrypoint has no standalone Prisma clients in its reachable import graph', async () => {
  const packageJson = JSON.parse(await readFile(path.join(root, 'package.json'), 'utf8'));
  const dockerfile = await readFile(path.join(root, 'Dockerfile'), 'utf8');
  assert.equal(packageJson.scripts.start, 'node production.js');
  assert.equal(packageJson.scripts.dev, 'node --watch production.js');
  assert.match(dockerfile, /CMD\s+\["npm","start"\]/);

  const graph = await productionImportGraph();
  const standaloneClients = [];
  const computedDynamicImports = [];
  const runtimeDdlModules = [];
  for (const file of graph) {
    const source = await readFile(file, 'utf8');
    const relative = path.relative(root, file);
    if (/\bimport\s*\(\s*(?!['"])/.test(source)) computedDynamicImports.push(relative);
    if (/\b(?:CREATE|ALTER|DROP)\s+(?:TABLE|INDEX|TYPE|FUNCTION|POLICY|ROLE)\b/i.test(source)) runtimeDdlModules.push(relative);
    if (path.basename(file) !== 'db.js' && /new\s+PrismaClient\s*\(/.test(source)) standaloneClients.push(relative);
  }
  assert.deepEqual(standaloneClients, []);
  assert.deepEqual(computedDynamicImports, []);
  assert.deepEqual(runtimeDdlModules, []);
  assert.ok(graph.includes(path.join(root, 'server (1).js')));
  assert.ok(!graph.includes(path.join(root, 'bootstrap (1).js')));
  assert.ok(!graph.includes(path.join(root, 'public-hub.js')));
});


test('production startup preflights RLS before workers and keeps scheduled Admin work out of business notification reads', async () => {
  const server = await readFile(path.join(root, 'server.js'), 'utf8');
  const liveServer = await readFile(path.join(root, 'server (1).js'), 'utf8');
  const adminManagement = await readFile(path.join(root, 'admin-management.js'), 'utf8');
  const adminInvitations = await readFile(path.join(root, 'admin-invitations.js'), 'utf8');
  const workerContext = await readFile(path.join(root, 'worker-db-context.js'), 'utf8');

  const preflight = server.indexOf('await assertRestrictedRlsRuntimeRole(prisma, { workerEnabled: workerRlsEnabled })');
  const workerConfig = server.indexOf('assertWorkerDbContextConfiguration()');
  const adminWorkerImport = server.indexOf("await import('./admin-management.js')");
  assert.ok(preflight > -1 && preflight < adminWorkerImport,
    'restricted runtime role must be checked before importing modules that start Admin workers');
  assert.ok(workerConfig > -1 && workerConfig < adminWorkerImport,
    'all per-worker keys must be validated before Admin workers start');
  assert.match(server, /workerRlsEnabled\s*!==\s*requestRlsEnabled/);

  const identityMiddleware = liveServer.indexOf('app.use(createRequestIdentityMiddleware');
  const corsMiddleware = liveServer.indexOf('app.use(cors(');
  const notificationRoute = liveServer.indexOf("app.get('/api/notifications'");
  assert.ok(identityMiddleware > -1 && identityMiddleware < corsMiddleware,
    'request identity must be installed before application middleware and routes');
  assert.ok(identityMiddleware < notificationRoute,
    'request identity must be installed before business notification routes');

  for (const scheduler of [
    'startReviewSyncScheduler({prisma})',
    'startPlatformTrialAlertScheduler({prisma})',
    'startTrialReminderScheduler({prisma,intervalMinutes:60})',
    'startAnnouncementScheduler({prisma,intervalMinutes:1})'
  ]) {
    assert.ok(liveServer.includes(scheduler), 'production startup must register ' + scheduler);
  }

  const notificationLine = liveServer.split('\n').find(line => line.includes("app.get('/api/notifications'"));
  assert.ok(notificationLine);
  assert.doesNotMatch(notificationLine, /publishDueAnnouncements/,
    'business notification reads must not trigger platform-wide announcement publication');
  assert.match(adminManagement, /publishDueAnnouncementsAsWorker/);
  assert.match(adminManagement, /enqueuePush:\s*queueAdminPushEventFromWorker/);
  assert.match(workerContext, /RLS_WORKER_CONTEXT_ENABLED/);
  assert.match(workerContext, /admin_push_enqueue/);
  const invitationRlsBranch = adminInvitations.split('if (rlsInvitationBootstrapEnabled)')[1]?.split('} else {')[0] || '';
  assert.match(invitationRlsBranch, /private\.accept_admin_invitation/);
  assert.match(invitationRlsBranch, /private\.create_invitation_session/);
  assert.doesNotMatch(invitationRlsBranch, /INSERT INTO "AdminAccess"/,
    'the RLS-enabled invitation path must use the token-scoped Admin access bootstrap helper');
  assert.doesNotMatch(invitationRlsBranch, /tx\.session\.create/,
    'the RLS-enabled invitation path must use the token-scoped session bootstrap helper');
  assert.match(adminInvitations, /private\.lookup_admin_invitation/);
  assert.match(adminInvitations, /tx\.session\.create/,
    'the legacy session path remains available while request RLS is disabled');
});


test('reviewed browser asset allowlist contains no server-side secret material', async () => {
  const middleware = await readFile(path.join(root, 'security-middleware.js'), 'utf8');
  const allowlist = middleware.match(/const PUBLIC_FRONTEND_ASSETS = new Set\(\[([\s\S]*?)\]\);/);
  assert.ok(allowlist, 'public frontend asset allowlist must be explicit');
  const assets = [...allowlist[1].matchAll(/'([^']+)'/g)].map(match => match[1]);
  assert.ok(assets.length > 0);

  const serverSecretNames = /\b(?:DATABASE_URL|SUPABASE_SECRET_KEY|SUPABASE_SERVICE_ROLE_KEY|SESSION_SECRET|GOOGLE_CLIENT_SECRET|RESEND_API_KEY|VAPID_PRIVATE_KEY|RLS_[A-Z0-9_]*(?:HMAC_KEY|SECRET)|OPENAI_API_KEY|GEMINI_API_KEY|SMTP_PASS)\b/i;
  const privateKeyMaterial = /\b(?:sk_live_[A-Za-z0-9]{12,}|sk_test_[A-Za-z0-9]{12,}|AIza[0-9A-Za-z_-]{30,}|-----BEGIN (?:RSA |EC )?PRIVATE KEY-----)\b/;
  const jwtMaterial = /\beyJ[A-Za-z0-9_-]{20,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\b/;

  for (const assetPath of assets) {
    const diskPath = path.join(root, assetPath.replace(/^\//, ''));
    const source = await readFile(diskPath, 'utf8');
    assert.doesNotMatch(source, serverSecretNames, assetPath + ' must not reference server-side secret environment variables');
    assert.doesNotMatch(source, privateKeyMaterial, assetPath + ' must not contain private key material');
    assert.doesNotMatch(source, jwtMaterial, assetPath + ' must not contain hard-coded JWTs');
  }
});
