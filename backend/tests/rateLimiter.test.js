const test = require('node:test');
const assert = require('node:assert/strict');
const mongoose = require('mongoose');
const jwt = require('jsonwebtoken');

process.env.JWT_SECRET = 'test-jwt-secret-12345';
process.env.JWT_EXPIRES_IN = '1h';

const rateLimiter = require('../src/middleware/rateLimiter');
const { createRateLimiter, SLIDING_WINDOW_LUA } = rateLimiter;
const { redis } = require('../src/config/redis');
const { WebhookEndpoint } = require('../src/models');
const app = require('../src/app');

function createMockRedis() {
  const zsets = new Map();
  const expirations = new Map();
  const evalKeys = [];

  function getZSet(key) {
    if (!zsets.has(key)) {
      zsets.set(key, new Map());
    }
    return zsets.get(key);
  }

  return {
    zsets,
    expirations,
    evalKeys,
    async eval(script, numKeys, key, nowRaw, windowMsRaw, limitRaw, member) {
      assert.equal(script, SLIDING_WINDOW_LUA);
      assert.equal(numKeys, 1);
      evalKeys.push(key);

      const now = Number(nowRaw);
      const windowMs = Number(windowMsRaw);
      const limit = Number(limitRaw);
      const set = getZSet(key);

      // ZREMRANGEBYSCORE key -inf (now - windowMs)
      const cutoff = now - windowMs;
      for (const [m, score] of set.entries()) {
        if (score <= cutoff) {
          set.delete(m);
        }
      }

      // ZCARD key
      const currentCount = set.size;
      if (currentCount >= limit) {
        let oldestScore = null;
        for (const score of set.values()) {
          if (oldestScore === null || score < oldestScore) {
            oldestScore = score;
          }
        }
        const retryAfterMs = oldestScore !== null ? Math.max(0, oldestScore + windowMs - now) : 0;
        expirations.set(key, windowMs);
        return [0, currentCount, retryAfterMs];
      }

      // ZADD key now member
      set.set(member, now);
      // PEXPIRE key windowMs
      expirations.set(key, windowMs);
      return [1, currentCount + 1, 0];
    },
  };
}

function makeMockRes() {
  const headers = {};
  return {
    headers,
    statusCode: null,
    body: null,
    set(name, value) {
      headers[name] = value;
      return this;
    },
    status(code) {
      this.statusCode = code;
      return this;
    },
    json(payload) {
      this.body = payload;
      return this;
    },
  };
}

test('SLIDING_WINDOW_LUA contains required Redis sorted-set commands', () => {
  assert.match(SLIDING_WINDOW_LUA, /ZREMRANGEBYSCORE/);
  assert.match(SLIDING_WINDOW_LUA, /ZADD/);
  assert.match(SLIDING_WINDOW_LUA, /ZCARD/);
  assert.match(SLIDING_WINDOW_LUA, /PEXPIRE/);
});

test('Default configuration enforces 60 requests / 60s keyed by rate_limit:${orgId} and attaches headers', async () => {
  const mockRedis = createMockRedis();
  const orgId = new mongoose.Types.ObjectId().toString();
  const middleware = createRateLimiter({
    redisClient: mockRedis,
    nowFn: () => 1000000,
  });

  const req = { orgId };
  const res = makeMockRes();
  let nextCalled = false;

  await middleware(req, res, () => {
    nextCalled = true;
  });

  assert.equal(nextCalled, true);
  assert.deepEqual(mockRedis.evalKeys, [`rate_limit:${orgId}`]);
  assert.equal(mockRedis.expirations.get(`rate_limit:${orgId}`), 60000);
  assert.equal(res.headers['X-RateLimit-Limit'], '60');
  assert.equal(res.headers['X-RateLimit-Remaining'], '59');
  assert.equal(res.headers['Retry-After'], '0');
});

test('Concurrent same-millisecond requests do not collide and exceed limit cleanly with 429', async () => {
  const mockRedis = createMockRedis();
  const orgId = new mongoose.Types.ObjectId().toString();
  const fixedNow = 2000000;
  const middleware = createRateLimiter({
    redisClient: mockRedis,
    limit: 5,
    windowMs: 60000,
    nowFn: () => fixedNow,
  });

  // Fire 8 concurrent requests at the exact same millisecond
  const results = await Promise.all(
    Array.from({ length: 8 }, async () => {
      const res = makeMockRes();
      let nextCalled = false;
      await middleware({ orgId }, res, () => {
        nextCalled = true;
      });
      return { res, nextCalled };
    })
  );

  const allowedCount = results.filter((r) => r.nextCalled).length;
  const blocked = results.filter((r) => !r.nextCalled);

  assert.equal(allowedCount, 5);
  assert.equal(blocked.length, 3);
  assert.equal(mockRedis.zsets.get(`rate_limit:${orgId}`).size, 5);

  for (const { res } of blocked) {
    assert.equal(res.statusCode, 429);
    assert.equal(res.headers['X-RateLimit-Limit'], '5');
    assert.equal(res.headers['X-RateLimit-Remaining'], '0');
    assert.equal(res.headers['Retry-After'], '60');
    assert.equal(res.body.error, 'Too Many Requests');
  }
});

test('Sliding window expires old timestamps as time advances and isolates tenants', async () => {
  const mockRedis = createMockRedis();
  let currentTime = 100000;
  const orgA = new mongoose.Types.ObjectId().toString();
  const orgB = new mongoose.Types.ObjectId().toString();

  const middleware = createRateLimiter({
    redisClient: mockRedis,
    limit: 2,
    windowMs: 10000,
    nowFn: () => currentTime,
  });

  // 2 requests for orgA at t=100000
  for (let i = 0; i < 2; i++) {
    let nextCalled = false;
    await middleware({ orgId: orgA }, makeMockRes(), () => {
      nextCalled = true;
    });
    assert.equal(nextCalled, true);
  }

  // 3rd request for orgA at t=105000 is blocked with Retry-After = 5s
  const blockedRes = makeMockRes();
  currentTime = 105000;
  await middleware({ orgId: orgA }, blockedRes, () => {
    assert.fail('Should not allow 3rd request within window');
  });
  assert.equal(blockedRes.statusCode, 429);
  assert.equal(blockedRes.headers['Retry-After'], '5');

  // orgB is completely unaffected
  const orgBRes = makeMockRes();
  let orgBNext = false;
  await middleware({ orgId: orgB }, orgBRes, () => {
    orgBNext = true;
  });
  assert.equal(orgBNext, true);
  assert.equal(orgBRes.headers['X-RateLimit-Remaining'], '1');

  // Advance past window (t=110001): orgA's earlier entries expire
  currentTime = 110001;
  const recoveredRes = makeMockRes();
  let recoveredNext = false;
  await middleware({ orgId: orgA }, recoveredRes, () => {
    recoveredNext = true;
  });
  assert.equal(recoveredNext, true);
  assert.equal(recoveredRes.headers['X-RateLimit-Remaining'], '1');
});

test('POST /api/events/trigger enforces authMiddleware + rateLimiter over HTTP', async (t) => {
  const mockRedis = createMockRedis();
  const origEval = redis.eval;
  const origEndpointFind = WebhookEndpoint.find;
  const origLimit = process.env.RATE_LIMIT_MAX;
  const origWindow = process.env.RATE_LIMIT_WINDOW_MS;

  redis.eval = (...args) => mockRedis.eval(...args);
  WebhookEndpoint.find = async () => [];
  process.env.RATE_LIMIT_MAX = '2';
  process.env.RATE_LIMIT_WINDOW_MS = '60000';

  const server = app.listen(0);
  await new Promise((resolve) => server.once('listening', resolve));
  const { port } = server.address();
  const baseUrl = `http://127.0.0.1:${port}`;

  t.after(async () => {
    redis.eval = origEval;
    WebhookEndpoint.find = origEndpointFind;
    if (origLimit === undefined) delete process.env.RATE_LIMIT_MAX;
    else process.env.RATE_LIMIT_MAX = origLimit;
    if (origWindow === undefined) delete process.env.RATE_LIMIT_WINDOW_MS;
    else process.env.RATE_LIMIT_WINDOW_MS = origWindow;
    await new Promise((resolve) => server.close(resolve));
  });

  // 1. Unauthenticated request returns 401
  const unauthRes = await fetch(`${baseUrl}/api/events/trigger`, { method: 'POST' });
  assert.equal(unauthRes.status, 401);

  const orgId = new mongoose.Types.ObjectId().toString();
  const userId = new mongoose.Types.ObjectId().toString();
  const token = jwt.sign({ userId, orgId, role: 'admin', email: 'admin@acme.io' }, process.env.JWT_SECRET);

  // 2. First request succeeds with 202 and headers
  const res1 = await fetch(`${baseUrl}/api/events/trigger`, {
    method: 'POST',
    headers: {
      authorization: `Bearer ${token}`,
      'content-type': 'application/json',
    },
    body: JSON.stringify({ eventId: 'evt_custom_1' }),
  });
  assert.equal(res1.status, 202);
  assert.deepEqual(await res1.json(), {
    status: 'accepted',
    eventId: 'evt_custom_1',
    orgId,
  });
  assert.equal(res1.headers.get('x-ratelimit-limit'), '2');
  assert.equal(res1.headers.get('x-ratelimit-remaining'), '1');
  assert.equal(res1.headers.get('retry-after'), '0');

  // 3. Second request succeeds and generates eventId
  const res2 = await fetch(`${baseUrl}/api/events/trigger`, {
    method: 'POST',
    headers: {
      authorization: `Bearer ${token}`,
      'content-type': 'application/json',
    },
    body: JSON.stringify({}),
  });
  assert.equal(res2.status, 202);
  const body2 = await res2.json();
  assert.equal(body2.status, 'accepted');
  assert.equal(body2.orgId, orgId);
  assert.ok(body2.eventId.startsWith('evt_'));
  assert.equal(res2.headers.get('x-ratelimit-remaining'), '0');

  // 4. Third request exceeds limit and returns 429
  const res3 = await fetch(`${baseUrl}/api/events/trigger`, {
    method: 'POST',
    headers: {
      authorization: `Bearer ${token}`,
      'content-type': 'application/json',
    },
    body: JSON.stringify({}),
  });
  assert.equal(res3.status, 429);
  assert.equal(res3.headers.get('x-ratelimit-limit'), '2');
  assert.equal(res3.headers.get('x-ratelimit-remaining'), '0');
  assert.ok(Number(res3.headers.get('retry-after')) >= 1);
  assert.deepEqual(mockRedis.evalKeys, [
    `rate_limit:${orgId}`,
    `rate_limit:${orgId}`,
    `rate_limit:${orgId}`,
  ]);
});
