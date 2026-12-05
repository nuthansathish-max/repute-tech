// One Prisma client per Node process. Sharing this instance prevents each
// independently registered Express module from opening its own connection pool.
import { PrismaClient } from '@prisma/client';

const globalForPrisma = globalThis;
export const prisma = globalForPrisma.__reputeTechPrisma || new PrismaClient();
globalForPrisma.__reputeTechPrisma = prisma;
