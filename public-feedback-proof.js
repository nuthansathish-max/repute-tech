import crypto from 'node:crypto';

const secret = process.env.SESSION_SECRET || (process.env.NODE_ENV === 'production'
  ? (() => { throw new Error('SESSION_SECRET must be configured in production'); })()
  : 'dev-only-change-me');

const PROOF_TTL_MS = 2 * 60 * 60 * 1000;

export function createPublicFeedbackProof({ businessId, slug, now = Date.now() }) {
  const payload = {
    businessId: String(businessId || ''),
    slug: String(slug || ''),
    exp: Math.floor((now + PROOF_TTL_MS) / 1000)
  };
  if (!payload.businessId || !payload.slug) throw new TypeError('Business and QR slug are required');
  const encoded = Buffer.from(JSON.stringify(payload)).toString('base64url');
  const signature = crypto.createHmac('sha256', secret).update(encoded).digest('base64url');
  return `${encoded}.${signature}`;
}

export function verifyPublicFeedbackProof(token, businessId, now = Date.now()) {
  if (typeof token !== 'string' || token.length > 2048) return null;
  const [encoded, suppliedSignature, extra] = token.split('.');
  if (!encoded || !suppliedSignature || extra !== undefined) return null;
  const expected = crypto.createHmac('sha256', secret).update(encoded).digest();
  let supplied;
  try { supplied = Buffer.from(suppliedSignature, 'base64url'); } catch { return null; }
  if (supplied.length !== expected.length || !crypto.timingSafeEqual(supplied, expected)) return null;
  try {
    const payload = JSON.parse(Buffer.from(encoded, 'base64url').toString('utf8'));
    if (!payload || typeof payload.businessId !== 'string' || typeof payload.slug !== 'string' ||
        !payload.businessId || !payload.slug || !Number.isInteger(payload.exp) ||
        payload.exp <= Math.floor(now / 1000) || payload.businessId !== String(businessId || '')) return null;
    return { businessId: payload.businessId, slug: payload.slug, exp: payload.exp };
  } catch {
    return null;
  }
}
