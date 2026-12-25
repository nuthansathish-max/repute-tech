import { getCookie, tokenHash } from './auth.js';
import { requestDbContext, signRequestAssertion } from './db-request-context.js';

export function createRequestIdentityMiddleware({
  enabled = process.env.RLS_REQUEST_CONTEXT_ENABLED === 'true',
  lookupSessionIdentity,
  tokenHashFn = tokenHash,
  signAssertion = signRequestAssertion,
  storage = requestDbContext
} = {}) {
  if (typeof lookupSessionIdentity !== 'function') {
    throw new TypeError('lookupSessionIdentity must be provided.');
  }

  return async function requestIdentityMiddleware(req, _res, next) {
    if (!enabled) return next();

    const readCookie = name => {
      try {
        return getCookie(req, name);
      } catch {
        return null;
      }
    };
    const sessionTokens = [
      readCookie('rp_session'),
      readCookie('rp_admin_session')
    ].filter(Boolean);

    if (!sessionTokens.length) return next();

    try {
      const identities = await Promise.all(
        sessionTokens.map(token => lookupSessionIdentity(tokenHashFn(token)))
      );
      const valid = identities.filter(identity =>
        identity && identity.user_id && identity.session_id
      );
      if (!valid.length) return next();

      const userIds = [...new Set(valid.map(identity => String(identity.user_id)))];
      // If the two browser cookies belong to different users, fail closed by
      // declining to establish a database identity for this request.
      if (userIds.length !== 1) return next();

      const sessionIds = [...new Set(valid.map(identity => String(identity.session_id)))];
      const identity = { userId: userIds[0], sessionIds };
      const getAssertion = () => signAssertion(identity);
      const assertion = getAssertion();
      return storage.run({ ...identity, assertion, getAssertion }, () => next());
    } catch (error) {
      return next(error);
    }
  };
}
