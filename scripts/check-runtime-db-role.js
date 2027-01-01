import { PrismaClient } from '@prisma/client';
import { inspectRuntimeDatabaseRole } from '../runtime-db-role-diagnostic.js';

const prisma = new PrismaClient();

try {
  const report = await inspectRuntimeDatabaseRole(prisma);
  process.stdout.write(JSON.stringify(report, null, 2) + '\n');
  if (!report.safeForRestrictedRls) process.exitCode = 2;
} catch {
  // Never print Prisma connection errors: they may contain connection details.
  process.stderr.write('Runtime database role diagnostic failed; connection details were not printed.\n');
  process.exitCode = 1;
} finally {
  await prisma.$disconnect();
}
