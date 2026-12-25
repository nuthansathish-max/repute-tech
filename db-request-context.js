import { AsyncLocalStorage } from 'node:async_hooks';

export const requestDbContext = new AsyncLocalStorage();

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

async function runScopedOperation(baseClient, storage, operation) {
  const context = storage.getStore();
  if (!context?.assertion) return operation(baseClient);
  if (context.tx) return operation(context.tx);

  return baseClient.$transaction(async tx => {
    await setAssertion(tx, context.assertion);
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
          if (!context?.assertion) return target.$transaction(arg, options);

          if (context.tx) {
            if (typeof arg === 'function') return arg(context.tx);
            throw new Error('Batch Prisma transactions are not supported inside an active request transaction.');
          }

          if (typeof arg !== 'function') {
            throw new Error('Convert batch Prisma transactions to interactive transactions before enabling request-scoped RLS.');
          }

          return target.$transaction(async tx => {
            await setAssertion(tx, context.assertion);
            return storage.run({ ...context, tx }, () => arg(tx));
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
