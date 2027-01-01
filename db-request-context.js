import { AsyncLocalStorage } from 'node:async_hooks';
import { createHmac } from 'node:crypto';

export const requestDbContext = new AsyncLocalStorage();

export function signRequestAssertion({
  userId,
  sessionIds,
  secret = process.env.RLS_IDENTITY_HMAC_KEY,
  keyId = process.env.RLS_IDENTITY_KEY_ID || 'primary',
  issuedAt = Math.floor(Date.now() / 1000),
  ttlSeconds = 45
}) {
  const ids = [...new Set((sessionIds || []).map(value => String(value || '')).filter(Boolean))];
  if (!userId || ids.length === 0 || ids.length > 8) {
    throw new Error('A request assertion requires a user ID and one to eight session IDs.');
  }
  if (typeof secret !== 'string' || Buffer.byteLength(secret, 'utf8') < 32) {
    throw new Error('RLS_IDENTITY_HMAC_KEY must contain at least 32 bytes.');
  }
  if (!Number.isInteger(ttlSeconds) || ttlSeconds < 1 || ttlSeconds > 60) {
    throw new Error('Request assertion lifetime must be between 1 and 60 seconds.');
  }
  if (!Number.isInteger(issuedAt) || !keyId) {
    throw new Error('Request assertion issue time and key ID are required.');
  }

  const payload = Buffer.from(JSON.stringify({
    iss: 'reputetechs.in',
    aud: 'repute-db',
    actor_type: 'user',
    sub: String(userId),
    sids: ids,
    kid: String(keyId),
    iat: issuedAt,
    exp: issuedAt + ttlSeconds
  })).toString('base64url');
  const signature = createHmac('sha256', secret).update(payload).digest('hex');
  return payload + '.' + signature;
}

export function signPublicAssertion({
  scope,
  qrId,
  businessId,
  menuId,
  menuIds,
  customerPhoneHash,
  customerPhoneHashVersion = 'v1',
  orderId,
  interactionId,
  secret = process.env.RLS_PUBLIC_HMAC_KEY,
  keyId = process.env.RLS_PUBLIC_IDENTITY_KEY_ID || 'public-primary',
  issuedAt = Math.floor(Date.now() / 1000),
  ttlSeconds = 30
}) {
  if (!['qr_scan', 'public_menu', 'public_order'].includes(scope) || !qrId || !businessId) {
    throw new Error('A public assertion requires a supported scope, QR ID, and business ID.');
  }
  if (['public_menu', 'public_order'].includes(scope) && !menuId) {
    throw new Error('A public menu or public-order assertion requires a published menu ID.');
  }
  const allowedMenuIds = [...new Set((menuIds || []).map(value => String(value || '').trim()).filter(Boolean))].sort();
  if (scope === 'public_order' && (
    allowedMenuIds.length === 0 ||
    allowedMenuIds.length > 32 ||
    !allowedMenuIds.includes(String(menuId))
  )) {
    throw new Error('A public-order assertion requires one to 32 published menu IDs, including its primary menu ID.');
  }
  if (scope === 'public_order' && !/^[a-f0-9]{64}$/i.test(String(customerPhoneHash || ''))) {
    throw new Error('A public-order assertion requires a keyed HMAC-SHA-256 customer phone digest.');
  }
  if (scope === 'public_order' && !/^[a-z0-9][a-z0-9._-]{0,31}$/i.test(String(customerPhoneHashVersion || ''))) {
    throw new Error('A public-order assertion requires a valid customer phone hash key version.');
  }
  if (scope === 'public_order' && (!orderId || !interactionId)) {
    throw new Error('A public-order assertion requires one server-generated order ID and interaction ID.');
  }
  if (typeof secret !== 'string' || Buffer.byteLength(secret, 'utf8') < 32) {
    throw new Error('RLS_PUBLIC_HMAC_KEY must contain at least 32 bytes.');
  }
  if (!Number.isInteger(ttlSeconds) || ttlSeconds < 1 || ttlSeconds > 60) {
    throw new Error('Public assertion lifetime must be between 1 and 60 seconds.');
  }
  if (!Number.isInteger(issuedAt) || !keyId) {
    throw new Error('Public assertion issue time and key ID are required.');
  }

  const payload = Buffer.from(JSON.stringify({
    iss: 'reputetechs.in',
    aud: 'repute-db',
    actor_type: 'public',
    public_scope: scope,
    qr_id: String(qrId),
    business_id: String(businessId),
    ...(menuId ? { menu_id: String(menuId) } : {}),
    ...(scope === 'public_order' ? { menu_ids: allowedMenuIds } : {}),
    ...(customerPhoneHash ? { customer_phone_hash: String(customerPhoneHash).toLowerCase() } : {}),
    ...(scope === 'public_order' ? { customer_phone_hash_version: String(customerPhoneHashVersion) } : {}),
    ...(orderId ? { order_id: String(orderId) } : {}),
    ...(interactionId ? { interaction_id: String(interactionId) } : {}),
    kid: String(keyId),
    iat: issuedAt,
    exp: issuedAt + ttlSeconds
  })).toString('base64url');
  const signature = createHmac('sha256', secret).update(payload).digest('hex');
  return payload + '.' + signature;
}

export function signWorkerAssertion({
  workerName,
  scopes,
  secret = process.env.RLS_WORKER_HMAC_KEY,
  keyId = process.env.RLS_WORKER_IDENTITY_KEY_ID || 'worker-primary',
  issuedAt = Math.floor(Date.now() / 1000),
  ttlSeconds = 45
}) {
  const allowedScopes = [...new Set((scopes || []).map(value => String(value || '')).filter(Boolean))];
  if (!workerName || allowedScopes.length === 0 || allowedScopes.length > 16) {
    throw new Error('A worker assertion requires a worker name and one to sixteen scopes.');
  }
  if (typeof secret !== 'string' || Buffer.byteLength(secret, 'utf8') < 32) {
    throw new Error('RLS_WORKER_HMAC_KEY must contain at least 32 bytes.');
  }
  if (!Number.isInteger(ttlSeconds) || ttlSeconds < 1 || ttlSeconds > 60) {
    throw new Error('Worker assertion lifetime must be between 1 and 60 seconds.');
  }
  if (!Number.isInteger(issuedAt) || !keyId) {
    throw new Error('Worker assertion issue time and key ID are required.');
  }

  const payload = Buffer.from(JSON.stringify({
    iss: 'reputetechs.in',
    aud: 'repute-db',
    actor_type: 'worker',
    worker: String(workerName),
    scopes: allowedScopes,
    kid: String(keyId),
    iat: issuedAt,
    exp: issuedAt + ttlSeconds
  })).toString('base64url');
  const signature = createHmac('sha256', secret).update(payload).digest('hex');
  return payload + '.' + signature;
}

const RAW_QUERY_METHODS = new Set([
  '$queryRaw',
  '$queryRawUnsafe',
  '$executeRaw',
  '$executeRawUnsafe'
]);

async function setAssertion(tx, assertion) {
  await tx.$queryRawUnsafe(
    "SELECT set_config('app.request_assertion', $1, TRUE)",
    assertion
  );
}

function assertionFor(context) {
  if (typeof context?.getAssertion === 'function') return context.getAssertion();
  return context?.assertion || null;
}

function runScopedOperation(baseClient, storage, operation) {
  const context = storage.getStore();
  const assertion = assertionFor(context);
  // Preserve PrismaPromise laziness when no request context is active.
  if (!assertion) return operation(baseClient);
  if (context.tx) {
    return setAssertion(context.tx, assertion).then(() => operation(context.tx));
  }

  return baseClient.$transaction(async tx => {
    await setAssertion(tx, assertion);
    return storage.run({ ...context, tx }, () => operation(tx));
  });
}

/**
 * Wraps Prisma model/raw operations so a signed request assertion is installed
 * transaction-locally on the same connection as the operation. This factory is
 * intentionally separate from db.js until its integration tests and request
 * middleware are complete.
 */
export function createRequestScopedPrisma(baseClient, storage = requestDbContext) {
  const delegateCache = new WeakMap();

  function wrapDelegate(model, delegate) {
    const cached = delegateCache.get(delegate);
    if (cached) return cached;

    const wrapped = new Proxy(delegate, {
      get(target, method) {
        const value = Reflect.get(target, method, target);
        if (typeof value !== 'function') return value;

        return (...args) => runScopedOperation(
          baseClient,
          storage,
          tx => tx[model][method](...args)
        );
      }
    });

    delegateCache.set(delegate, wrapped);
    return wrapped;
  }

  return new Proxy(baseClient, {
    get(target, property) {
      if (property === '$transaction') {
        return (arg, options) => {
          const context = storage.getStore();
          const assertion = assertionFor(context);
          if (!assertion) return target.$transaction(arg, options);

          if (context.tx) {
            if (typeof arg === 'function') return arg(createRequestScopedPrisma(context.tx, storage));
            throw new Error('Batch Prisma transactions are not supported inside an active request transaction.');
          }

          if (typeof arg !== 'function') {
            throw new Error('Convert batch Prisma transactions to interactive transactions before enabling request-scoped RLS.');
          }

          return target.$transaction(async tx => {
            await setAssertion(tx, assertion);
            const scopedTx = createRequestScopedPrisma(tx, storage);
            return storage.run({ ...context, tx }, () => arg(scopedTx));
          }, options);
        };
      }

      if (typeof property === 'string' && RAW_QUERY_METHODS.has(property)) {
        return (...args) => runScopedOperation(
          target,
          storage,
          tx => tx[property](...args)
        );
      }

      if (
        typeof property === 'string' &&
        !property.startsWith('$') &&
        !property.startsWith('_')
      ) {
        const delegate = Reflect.get(target, property, target);
        if (delegate && typeof delegate === 'object') {
          return wrapDelegate(property, delegate);
        }
      }

      const value = Reflect.get(target, property, target);
      return typeof value === 'function' ? value.bind(target) : value;
    }
  });
}
