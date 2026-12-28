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
