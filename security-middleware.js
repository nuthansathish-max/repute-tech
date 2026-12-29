const buckets = new Map();

export function createRateLimiter({ windowMs, max, name = 'default', message = 'Too many requests. Please try again later.' }) {
  if (!Number.isFinite(windowMs) || windowMs <= 0 || !Number.isInteger(max) || max <= 0) {
    throw new TypeError('A positive windowMs and positive integer max are required');
  }

  let requestsSinceCleanup = 0;
  return function rateLimit(req, res, next) {
    const clientIp = req.ip || req.socket?.remoteAddress || 'unknown';
    const key = `${name}:${clientIp}`;
    const now = Date.now();
    let bucket = buckets.get(key);

    if (!bucket || bucket.resetAt <= now) {
      bucket = { count: 0, resetAt: now + windowMs };
      buckets.set(key, bucket);
    }

    bucket.count += 1;
    const remaining = Math.max(0, max - bucket.count);
    const resetSeconds = Math.max(0, Math.ceil((bucket.resetAt - now) / 1000));
    res.setHeader('RateLimit-Policy', `${max};w=${Math.ceil(windowMs / 1000)}`);
    res.setHeader('RateLimit-Limit', String(max));
    res.setHeader('RateLimit-Remaining', String(remaining));
    res.setHeader('RateLimit-Reset', String(resetSeconds));

    requestsSinceCleanup += 1;
    if (requestsSinceCleanup >= 128) {
      requestsSinceCleanup = 0;
      for (const [ip, entry] of buckets) {
        if (entry.resetAt <= now) buckets.delete(ip);
      }
      while (buckets.size > 20000) buckets.delete(buckets.keys().next().value);
    }

    if (bucket.count > max) {
      res.setHeader('Retry-After', String(resetSeconds));
      return res.status(429).json({ error: message, retryAfterSeconds: resetSeconds });
    }
    return next();
  };
}


// Only explicitly reviewed browser assets may be served from the repository root.
// Backend modules, configuration, schemas and project metadata remain private.
const PUBLIC_FRONTEND_ASSETS = new Set([
  '/index.html',
  '/app-enhancements.js',
  '/orders-ui.js',
  '/kitchen-display.html',
  '/kitchen-display.js',
  '/auth-enhancements.js',
  '/reliability-enhancements.js',
  '/manual-subscription-upi-owner.js',
  '/subscription-kyc-wizard.js',
  '/stable-action-controls.js',
  '/review-action-finalizer.js',
  '/runtime-stability-fix.js',
  '/review-sync-fix.js',
  '/menu-image-ui.js',
  '/admin-announcements.js',
  '/manual-subscription-upi-admin.js'
]);

export function isAllowedFrontendAssetPath(requestPath) {
  return typeof requestPath === 'string' && PUBLIC_FRONTEND_ASSETS.has(requestPath);
}
