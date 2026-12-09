// Use one shared PrismaClient for this Node process (db.js singleton). Keep a
// bounded but concurrent pool for the single Render instance; connection_limit=1
// serialized all API queries after the route modules were consolidated to one client.
// Supabase's transaction pooler (6543) is used for pooled URLs, with pgbouncer mode
// enabled so Prisma avoids unsupported prepared statements.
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
    u.searchParams.set('connection_limit', '5');
    u.searchParams.set('pool_timeout', '30');
    return u.toString();
  } catch {
    return raw;
  }
}

process.env.DATABASE_URL = normalizeDatabaseUrl(process.env.DATABASE_URL);
