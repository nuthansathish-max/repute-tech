// Keep every PrismaClient in this Node process on a small application-side pool.
// This service loads several route modules, each of which has its own PrismaClient.
// When the configured Supabase shared pooler URL is in session mode (5432), use
// transaction mode (6543) so idle Prisma clients do not reserve one Supabase session
// connection each. Prisma's pgbouncer flag disables unsupported prepared statements.
import 'dotenv/config';

export function normalizeDatabaseUrl(value) {
  const raw = String(value || '').trim();
  if (!raw) return raw;

  try {
    const u = new URL(raw);
    if (u.hostname.endsWith('.pooler.supabase.com') && u.port === '5432') {
      u.port = '6543';
      u.searchParams.set('pgbouncer', 'true');
    } else if (u.hostname.endsWith('.pooler.supabase.com') && u.port === '6543') {
      u.searchParams.set('pgbouncer', 'true');
    }
    u.searchParams.set('connection_limit', '1');
    u.searchParams.set('pool_timeout', '30');
    return u.toString();
  } catch {
    return raw;
  }
}

process.env.DATABASE_URL = normalizeDatabaseUrl(process.env.DATABASE_URL);
