const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const mongoose = require('mongoose');
const jwt = require('jsonwebtoken');
const bcrypt = require('bcryptjs');

process.env.JWT_SECRET = 'test-jwt-secret-12345';
process.env.JWT_EXPIRES_IN = '1h';

const { Organization, User, WebhookEndpoint, DeliveryLog } = require('../src/models');
const authMiddleware = require('../src/middleware/authMiddleware');
const app = require('../src/app');

function hasCompoundIndex(schema, expectedFields) {
  const indexes = schema.indexes();
  return indexes.some(([fields]) => {
    const keys = Object.keys(fields);
    const expectedKeys = Object.keys(expectedFields);
    if (keys.length !== expectedKeys.length) return false;
    return expectedKeys.every((k, idx) => keys[idx] === k && fields[k] === expectedFields[k]);
  });
}

test('docker-compose.yml exists and defines MongoDB 7 and Redis 7', () => {
  const composePath = path.resolve(__dirname, '../../docker-compose.yml');
  const content = fs.readFileSync(composePath, 'utf8');
  assert.match(content, /image:\s*mongo:7\b/);
  assert.match(content, /image:\s*redis:7(?:-alpine)?\b/);
  assert.match(content, /27017:27017/);
  assert.match(content, /6379:6379/);
});

test('Organization schema defaults, validation, and fields', async () => {
  const org = new Organization({ name: 'Acme Corp' });
  await org.validate();
  assert.equal(org.planTier, 'free');
  assert.ok(org.apiKey.startsWith('whk_live_'));

  const invalidOrg = new Organization({ name: 'Bad', planTier: 'platinum' });
  await assert.rejects(() => invalidOrg.validate(), (err) => Boolean(err.errors.planTier));
});

test('User schema validation and { orgId: 1, createdAt: -1 } compound index', async () => {
  assert.equal(hasCompoundIndex(User.schema, { orgId: 1, createdAt: -1 }), true);

  const orgId = new mongoose.Types.ObjectId();
  const user = new User({
    email: 'Admin@Example.com',
    passwordHash: 'hashed',
    role: 'admin',
    orgId,
  });
  await user.validate();
  assert.equal(user.email, 'admin@example.com');

  const missingOrg = new User({ email: 'a@b.com', passwordHash: 'hashed' });
  await assert.rejects(() => missingOrg.validate(), (err) => Boolean(err.errors.orgId));
});

test('WebhookEndpoint schema validation, defaults, and { orgId: 1, createdAt: -1 } compound index', async () => {
  assert.equal(hasCompoundIndex(WebhookEndpoint.schema, { orgId: 1, createdAt: -1 }), true);

  const orgId = new mongoose.Types.ObjectId();
  const ep = new WebhookEndpoint({
    orgId,
    targetUrl: 'https://example.com/webhooks',
    subscribedEvents: ['invoice.paid'],
  });
  await ep.validate();
  assert.equal(ep.isActive, true);
  assert.match(ep.secretKey, /^[a-f0-9]{64}$/);

  const badUrl = new WebhookEndpoint({ orgId, targetUrl: 'ftp://invalid.com/hook' });
  await assert.rejects(() => badUrl.validate(), (err) => Boolean(err.errors.targetUrl));
});

test('DeliveryLog schema validation, defaults, and { orgId: 1, createdAt: -1 } compound index', async () => {
  assert.equal(hasCompoundIndex(DeliveryLog.schema, { orgId: 1, createdAt: -1 }), true);

  const orgId = new mongoose.Types.ObjectId();
  const endpointId = new mongoose.Types.ObjectId();
  const log = new DeliveryLog({
    orgId,
    endpointId,
    eventId: 'evt_123',
  });
  await log.validate();
  assert.equal(log.status, 'pending');
  assert.equal(log.attemptCount, 0);
  assert.equal(log.responseCode, null);
  assert.equal(log.latencyMs, null);
});

test('authMiddleware rejects missing/invalid/expired/missing-orgId tokens and attaches req.orgId on valid token', () => {
  const makeRes = () => {
    const res = {
      statusCode: null,
      body: null,
      status(code) {
        this.statusCode = code;
        return this;
      },
      json(payload) {
        this.body = payload;
        return this;
      },
    };
    return res;
  };

  // Missing header
  const res1 = makeRes();
  let nextCalled = false;
  authMiddleware({ headers: {} }, res1, () => {
    nextCalled = true;
  });
  assert.equal(res1.statusCode, 401);
  assert.equal(nextCalled, false);

  // Invalid token
  const res2 = makeRes();
  authMiddleware({ headers: { authorization: 'Bearer invalid.token.here' } }, res2, () => {
    nextCalled = true;
  });
  assert.equal(res2.statusCode, 401);
  assert.equal(nextCalled, false);

  // Missing orgId in payload
  const noOrgToken = jwt.sign({ userId: new mongoose.Types.ObjectId().toString() }, process.env.JWT_SECRET);
  const res3 = makeRes();
  authMiddleware({ headers: { authorization: `Bearer ${noOrgToken}` } }, res3, () => {
    nextCalled = true;
  });
  assert.equal(res3.statusCode, 401);
  assert.equal(nextCalled, false);

  // Expired token
  const expiredToken = jwt.sign(
    { userId: new mongoose.Types.ObjectId().toString(), orgId: new mongoose.Types.ObjectId().toString() },
    process.env.JWT_SECRET,
    { expiresIn: -10 }
  );
  const res4 = makeRes();
  authMiddleware({ headers: { authorization: `Bearer ${expiredToken}` } }, res4, () => {
    nextCalled = true;
  });
  assert.equal(res4.statusCode, 401);
  assert.equal(nextCalled, false);

  // Valid token
  const orgId = new mongoose.Types.ObjectId().toString();
  const userId = new mongoose.Types.ObjectId().toString();
  const validToken = jwt.sign({ userId, orgId, role: 'admin', email: 'admin@acme.com' }, process.env.JWT_SECRET);
  const req = { headers: { authorization: `Bearer ${validToken}` } };
  const res5 = makeRes();
  authMiddleware(req, res5, () => {
    nextCalled = true;
  });
  assert.equal(nextCalled, true);
  assert.equal(req.orgId, orgId);
  assert.equal(req.user.userId, userId);
  assert.equal(req.user.orgId, orgId);
});

test('HTTP endpoints: /health, /api/auth/register, /api/auth/login, /api/auth/me with tenant scoping', async (t) => {
  const orgStore = [];
  const userStore = [];
  let deletedOrgIds = [];
  let lastMeUserQuery = null;
  let lastMeOrgQuery = null;

  const origUserFindOne = User.findOne;
  const origUserCreate = User.create;
  const origOrgFindOne = Organization.findOne;
  const origOrgCreate = Organization.create;
  const origOrgDeleteOne = Organization.deleteOne;

  User.findOne = (query) => {
    lastMeUserQuery = query;
    const found = userStore.find((u) => {
      if (query.email && u.email !== query.email) return false;
      if (query._id && u._id.toString() !== query._id.toString()) return false;
      if (query.orgId && u.orgId.toString() !== query.orgId.toString()) return false;
      return true;
    }) || null;

    const result = found ? { ...found } : null;
    const promise = Promise.resolve(result);
    promise.select = async (fields) => {
      if (!result) return null;
      if (fields === '-passwordHash') {
        const copy = { ...result };
        delete copy.passwordHash;
        return copy;
      }
      return result;
    };
    return promise;
  };

  let failNextUserCreate = false;
  User.create = async (data) => {
    if (failNextUserCreate) {
      failNextUserCreate = false;
      throw new Error('Simulated DB failure on user creation');
    }
    const doc = {
      _id: new mongoose.Types.ObjectId(),
      createdAt: new Date(),
      ...data,
    };
    userStore.push(doc);
    return doc;
  };

  Organization.create = async (data) => {
    const doc = {
      _id: new mongoose.Types.ObjectId(),
      apiKey: `whk_live_${orgStore.length + 1}`,
      planTier: data.planTier || 'free',
      createdAt: new Date(),
      ...data,
    };
    orgStore.push(doc);
    return doc;
  };

  Organization.findOne = async (query) => {
    lastMeOrgQuery = query;
    return orgStore.find((o) => o._id.toString() === query._id.toString()) || null;
  };

  Organization.deleteOne = async (query) => {
    deletedOrgIds.push(query._id.toString());
    const idx = orgStore.findIndex((o) => o._id.toString() === query._id.toString());
    if (idx !== -1) orgStore.splice(idx, 1);
    return { deletedCount: 1 };
  };

  const server = app.listen(0);
  await new Promise((resolve) => server.once('listening', resolve));
  const { port } = server.address();
  const baseUrl = `http://127.0.0.1:${port}`;

  t.after(async () => {
    User.findOne = origUserFindOne;
    User.create = origUserCreate;
    Organization.findOne = origOrgFindOne;
    Organization.create = origOrgCreate;
    Organization.deleteOne = origOrgDeleteOne;
    await new Promise((resolve) => server.close(resolve));
  });

  // 1. Health check
  const healthRes = await fetch(`${baseUrl}/health`);
  assert.equal(healthRes.status, 200);
  assert.deepEqual(await healthRes.json(), { status: 'ok' });

  // 2. Register creates Organization + Admin User and returns JWT
  const regRes = await fetch(`${baseUrl}/api/auth/register`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      organizationName: 'Tenant One',
      email: 'Owner@TenantOne.io',
      password: 'Password123!',
      planTier: 'pro',
    }),
  });
  assert.equal(regRes.status, 201);
  const regBody = await regRes.json();
  assert.ok(regBody.token);
  assert.equal(regBody.organization.name, 'Tenant One');
  assert.equal(regBody.organization.planTier, 'pro');
  assert.ok(regBody.organization.apiKey.startsWith('whk_live_'));
  assert.equal(regBody.user.email, 'owner@tenantone.io');
  assert.equal(regBody.user.role, 'admin');
  assert.equal(regBody.user.passwordHash, undefined);

  const decoded = jwt.verify(regBody.token, process.env.JWT_SECRET);
  assert.equal(decoded.orgId, regBody.organization.id);
  assert.equal(decoded.userId, regBody.user.id);
  assert.equal(decoded.role, 'admin');

  // Password stored as bcrypt hash
  assert.equal(await bcrypt.compare('Password123!', userStore[0].passwordHash), true);

  // 3. Duplicate email returns 409
  const dupRes = await fetch(`${baseUrl}/api/auth/register`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      organizationName: 'Tenant Two',
      email: 'owner@tenantone.io',
      password: 'Password123!',
    }),
  });
  assert.equal(dupRes.status, 409);

  // 4. Compensating rollback if User.create fails
  failNextUserCreate = true;
  const failRegRes = await fetch(`${baseUrl}/api/auth/register`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      organizationName: 'Rollback Org',
      email: 'rollback@example.com',
      password: 'Password123!',
    }),
  });
  assert.equal(failRegRes.status, 500);
  assert.equal(deletedOrgIds.length, 1);
  assert.equal(orgStore.length, 1);

  // 5. Login with wrong password returns 401
  const badLoginRes = await fetch(`${baseUrl}/api/auth/login`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ email: 'owner@tenantone.io', password: 'WrongPassword!' }),
  });
  assert.equal(badLoginRes.status, 401);

  // 6. Login with valid credentials returns 200 + JWT
  const loginRes = await fetch(`${baseUrl}/api/auth/login`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ email: 'owner@tenantone.io', password: 'Password123!' }),
  });
  assert.equal(loginRes.status, 200);
  const loginBody = await loginRes.json();
  assert.ok(loginBody.token);
  assert.equal(loginBody.user.orgId, regBody.organization.id);

  // 7. Protected /api/auth/me without token returns 401
  const unauthMeRes = await fetch(`${baseUrl}/api/auth/me`);
  assert.equal(unauthMeRes.status, 401);

  // 8. Protected /api/auth/me scopes queries strictly to req.orgId
  const meRes = await fetch(`${baseUrl}/api/auth/me`, {
    headers: { authorization: `Bearer ${loginBody.token}` },
  });
  assert.equal(meRes.status, 200);
  const meBody = await meRes.json();
  assert.equal(meBody.organization.id, regBody.organization.id);
  assert.equal(lastMeUserQuery.orgId, regBody.organization.id);
  assert.equal(lastMeOrgQuery._id, regBody.organization.id);
});
