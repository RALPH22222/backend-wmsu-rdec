/**
 * Lightweight in-memory fixed-window rate limiter keyed by authenticated user ID (falling back to IP).
 * Zero external dependencies; prunes expired entries automatically to keep memory bounded.
 */
const createRateLimiter = ({ windowMs = 15 * 60 * 1000, max = 10, message = 'Too many requests. Please wait a few minutes and try again.' } = {}) => {
  const buckets = new Map();

  const prune = (now) => {
    for (const [key, entry] of buckets) {
      if (entry.resetAt <= now) buckets.delete(key);
    }
  };

  return (req, res, next) => {
    const now = Date.now();
    if (buckets.size > 1000) prune(now);

    const key = req.user?.id ? `user:${req.user.id}` : `ip:${req.ip || 'unknown'}`;
    const existing = buckets.get(key);
    const entry = existing && existing.resetAt > now ? existing : { count: 0, resetAt: now + windowMs };
    entry.count += 1;
    buckets.set(key, entry);

    const remaining = Math.max(0, max - entry.count);
    const retryAfterSeconds = Math.max(1, Math.ceil((entry.resetAt - now) / 1000));
    res.set('X-RateLimit-Limit', String(max));
    res.set('X-RateLimit-Remaining', String(remaining));

    if (entry.count > max) {
      res.set('Retry-After', String(retryAfterSeconds));
      return res.status(429).json({ success: false, code: 'RATE_LIMIT_EXCEEDED', message });
    }
    return next();
  };
};

module.exports = { createRateLimiter };
