const crypto = require('crypto');
const { redis } = require('../config/redis');

const SLIDING_WINDOW_LUA = `
local key = KEYS[1]
local now = tonumber(ARGV[1])
local window_ms = tonumber(ARGV[2])
local limit = tonumber(ARGV[3])
local member = ARGV[4]

redis.call('ZREMRANGEBYSCORE', key, '-inf', now - window_ms)

local current_count = redis.call('ZCARD', key)
if current_count >= limit then
  local oldest = redis.call('ZRANGE', key, 0, 0, 'WITHSCORES')
  local retry_after_ms = 0
  if oldest[2] ~= nil then
    retry_after_ms = math.max(0, (tonumber(oldest[2]) + window_ms) - now)
  end
  redis.call('PEXPIRE', key, window_ms)
  return { 0, current_count, retry_after_ms }
end

redis.call('ZADD', key, now, member)
redis.call('PEXPIRE', key, window_ms)
return { 1, current_count + 1, 0 }
`;

function createRateLimiter(options = {}) {
  const redisClient = options.redisClient || redis;
  const keyPrefix = options.keyPrefix || 'rate_limit';
  const nowFn = typeof options.nowFn === 'function' ? options.nowFn : () => Date.now();
  const hasExplicitLimit = options.limit !== undefined;
  const hasExplicitWindowMs = options.windowMs !== undefined;

  return async function rateLimiterMiddleware(req, res, next) {
    try {
      if (!req.orgId) {
        return res.status(401).json({ error: 'Organization context is required for rate limiting' });
      }

      const limit = hasExplicitLimit ? Number(options.limit) : Number(process.env.RATE_LIMIT_MAX) || 60;
      const windowMs = hasExplicitWindowMs
        ? Number(options.windowMs)
        : Number(process.env.RATE_LIMIT_WINDOW_MS) || 60000;

      const now = nowFn();
      const member = `${now}:${crypto.randomUUID()}`;
      const key = `${keyPrefix}:${req.orgId}`;

      const result = await redisClient.eval(SLIDING_WINDOW_LUA, 1, key, now, windowMs, limit, member);
      const allowed = Number(result[0]);
      const count = Number(result[1]);
      const retryAfterMs = Number(result[2]);

      const remaining = Math.max(0, limit - count);
      const retryAfterSeconds = allowed ? 0 : Math.max(1, Math.ceil(retryAfterMs / 1000));

      res.set('X-RateLimit-Limit', String(limit));
      res.set('X-RateLimit-Remaining', String(remaining));
      res.set('Retry-After', String(retryAfterSeconds));

      if (!allowed) {
        return res.status(429).json({
          error: 'Too Many Requests',
          retryAfterSeconds,
        });
      }

      return next();
    } catch (err) {
      return next(err);
    }
  };
}

const rateLimiter = createRateLimiter();
rateLimiter.createRateLimiter = createRateLimiter;
rateLimiter.SLIDING_WINDOW_LUA = SLIDING_WINDOW_LUA;

module.exports = rateLimiter;
