// One Prisma client per Node process. Sharing this instance prevents each
// independently registered Express module from opening its own connection pool.
import { PrismaClient } from '@prisma/client';
import { createRequestScopedPrisma } from './db-request-context.js';

const globalForPrisma = globalThis;
const basePrisma = globalForPrisma.__reputeTechPrisma || new PrismaClient();
globalForPrisma.__reputeTechPrisma = basePrisma;
export const prisma = createRequestScopedPrisma(basePrisma);

// Called only by the opt-in request identity middleware after its DB helper
// migration has been applied. The helper returns no token hash or secret.
export async function lookupSessionIdentity(tokenHash) {
  if (!tokenHash) return null;
  const rows = await basePrisma.$queryRawUnsafe(
    'SELECT user_id, session_id FROM private.lookup_session_identity($1)',
    tokenHash
  );
  return rows?.[0] || null;
}
