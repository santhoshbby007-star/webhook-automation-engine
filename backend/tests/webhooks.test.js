const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const mongoose = require('mongoose');
const jwt = require('jsonwebtoken');

process.env.JWT_SECRET = 'test-jwt-secret-12345';
process.env.JWT_EXPIRES_IN = '1h';

const { createBullMQConnection, redis } = require('../src/config/redis');
const { WebhookEndpoint, DeliveryLog } = require('../src/models');
const {
  DEFAULT_ATTEMPTS,
  DEFAULT_BACKOFF,
  DELIVERY_TIMEOUT_MS,
  setWebhookQueue,
  computeWebhookSignature,
  enqueueWebhookDelivery,
  processWebhookJob,
  handleWorkerFailed,
} = require('../src/queues/webhookQueue');
const app = require('../src/app');

function makeToken(orgId, userId = new mongoose.Types.ObjectId().toString()) {
  return jwt.sign({ userId, orgId, role: 'admin', email: 'admin@acme.io' }, process.env.JWT_SECRET);
}

test('createBullMQConnection sets maxRetriesPerRequest: null', async () => {
  const conn = createBullMQConnection();
  assert.equal(conn.options.maxRetriesPerRequest, null);
  assert.equal(conn.options.lazyConnect, true);
  conn.disconnect();
});

test('endpointRoutes CRUD: auth, create with 32-byte hex secret, list, toggle, cross-tenant isolation, delete', async (t) => {
  const store = [];
  const origCreate = WebhookEndpoint.create;
  const origFind = WebhookEndpoint.find;
  const origFindOne = WebhookEndpoint.findOne;
  const origFindOneAndDelete = WebhookEndpoint.findOneAndDelete;

  WebhookEndpoint.create = async (data) => {
    const doc = {
      _id: new mongoose.Types.ObjectId(),
      createdAt: new Date(),
      isActive: data.isActive ?? true,
      subscribedEvents: data.subscribedEvents ?? [],
      ...data,
      async save() {
        return this;
      },
    };
    store.push(doc);
    return doc;
  };

  WebhookEndpoint.find = (query) => {
    const matches = store.filter((e) => String(e.orgId) === String(query.orgId));
    return {
      sort: async () => [...matches].reverse(),
    };
  };

  WebhookEndpoint.findOne = async (query) => {
    return (
      store.find((e) => String(e._id) === String(query._id) && String(e.orgId) === String(query.orgId)) ||
      null
    );
  };

  WebhookEndpoint.findOneAndDelete = async (query) => {
    const idx = store.findIndex(
      (e) => String(e._id) === String(query._id) && String(e.orgId) === String(query.orgId)
    );
    if (idx === -1) return null;
    const [removed] = store.splice(idx, 1);
    return removed;
  };

  const server = app.listen(0);
  await new Promise((resolve) => server.once('listening', resolve));
  const { port } = server.address();
  const baseUrl = `http://127.0.0.1:${port}`;

  t.after(async () => {
    WebhookEndpoint.create = origCreate;
    WebhookEndpoint.find = origFind;
    WebhookEndpoint.findOne = origFindOne;
    WebhookEndpoint.findOneAndDelete = origFindOneAndDelete;
    await new Promise((resolve) => server.close(resolve));
  });

  const orgA = new mongoose.Types.ObjectId().toString();
  const orgB = new mongoose.Types.ObjectId().toString();
  const tokenA = makeToken(orgA);
  const tokenB = makeToken(orgB);

  // 1. Auth required
  const unauthRes = await fetch(`${baseUrl}/api/endpoints`);
  assert.equal(unauthRes.status, 401);

  // 2. Create endpoint without secretKey -> auto-generates 32-byte hex (64 hex chars)
  const createRes = await fetch(`${baseUrl}/api/endpoints`, {
    method: 'POST',
    headers: { authorization: `Bearer ${tokenA}`, 'content-type': 'application/json' },
    body: JSON.stringify({
      targetUrl: 'https://hooks.tenant-a.io/events',
      subscribedEvents: ['invoice.paid', 'customer.created'],
    }),
  });
  assert.equal(createRes.status, 201);
  const { endpoint } = await createRes.json();
  assert.equal(endpoint.orgId, orgA);
  assert.equal(endpoint.isActive, true);
  assert.match(endpoint.secretKey, /^[a-f0-9]{64}$/);

  // 3. List endpoints strictly scoped to req.orgId
  const listARes = await fetch(`${baseUrl}/api/endpoints`, {
    headers: { authorization: `Bearer ${tokenA}` },
  });
  assert.equal(listARes.status, 200);
  const listABody = await listARes.json();
  assert.equal(listABody.endpoints.length, 1);

  const listBRes = await fetch(`${baseUrl}/api/endpoints`, {
    headers: { authorization: `Bearer ${tokenB}` },
  });
  assert.equal(listBRes.status, 200);
  assert.equal((await listBRes.json()).endpoints.length, 0);

  // 4. Cross-tenant toggle returns 404
  const crossToggleRes = await fetch(`${baseUrl}/api/endpoints/${endpoint._id}/toggle`, {
    method: 'PATCH',
    headers: { authorization: `Bearer ${tokenB}` },
  });
  assert.equal(crossToggleRes.status, 404);

  // 5. Same-tenant toggle flips isActive
  const toggleRes = await fetch(`${baseUrl}/api/endpoints/${endpoint._id}/toggle`, {
    method: 'PATCH',
    headers: { authorization: `Bearer ${tokenA}` },
  });
  assert.equal(toggleRes.status, 200);
  assert.equal((await toggleRes.json()).endpoint.isActive, false);

  // 6. Delete endpoint
  const delRes = await fetch(`${baseUrl}/api/endpoints/${endpoint._id}`, {
    method: 'DELETE',
    headers: { authorization: `Bearer ${tokenA}` },
  });
  assert.equal(delRes.status, 200);
  assert.deepEqual(await delRes.json(), { deleted: true, id: endpoint._id });
  assert.equal(store.length, 0);
});

test('enqueueWebhookDelivery filters active subscribed endpoints and enqueues BullMQ jobs with 5 exponential retries', async () => {
  const orgId = new mongoose.Types.ObjectId().toString();
  const epExact = {
    _id: new mongoose.Types.ObjectId(),
    orgId,
    isActive: true,
    subscribedEvents: ['order.created'],
  };
  const epWildcard = {
    _id: new mongoose.Types.ObjectId(),
    orgId,
    isActive: true,
    subscribedEvents: ['*'],
  };
  const epInactive = {
    _id: new mongoose.Types.ObjectId(),
    orgId,
    isActive: false,
    subscribedEvents: ['order.created'],
  };
  const epOtherEvent = {
    _id: new mongoose.Types.ObjectId(),
    orgId,
    isActive: true,
    subscribedEvents: ['invoice.paid'],
  };

  let capturedQuery = null;
  const createdLogs = [];
  const addedJobs = [];

  const mockEndpointModel = {
    async find(query) {
      capturedQuery = query;
      return [epExact, epWildcard, epInactive, epOtherEvent].filter(
        (ep) =>
          ep.orgId === query.orgId &&
          ep.isActive === query.isActive &&
          ep.subscribedEvents.some((ev) => query.subscribedEvents.$in.includes(ev))
      );
    },
  };

  const mockDeliveryLogModel = {
    async create(data) {
      const doc = { _id: new mongoose.Types.ObjectId(), ...data };
      createdLogs.push(doc);
      return doc;
    },
  };

  const mockQueue = {
    async add(name, data, opts) {
      addedJobs.push({ name, data, opts });
      return { id: `job_${addedJobs.length}` };
    },
  };

  const result = await enqueueWebhookDelivery(
    {
      orgId,
      eventId: 'evt_100',
      eventType: 'order.created',
      payload: { orderId: 42 },
    },
    {
      WebhookEndpoint: mockEndpointModel,
      DeliveryLog: mockDeliveryLogModel,
      queue: mockQueue,
    }
  );

  assert.equal(result.matchedEndpoints, 2);
  assert.deepEqual(capturedQuery.subscribedEvents.$in, ['order.created', '*']);
  assert.equal(createdLogs.length, 2);
  assert.equal(createdLogs[0].status, 'pending');
  assert.equal(addedJobs.length, 2);
  assert.equal(addedJobs[0].opts.attempts, DEFAULT_ATTEMPTS);
  assert.deepEqual(addedJobs[0].opts.backoff, DEFAULT_BACKOFF);
  assert.equal(addedJobs[0].data.deliveryLogId, String(createdLogs[0]._id));
});

test('processWebhookJob signs payload with X-Webhook-Signature, posts via axios (5s timeout), and updates DeliveryLog', async () => {
  const orgId = new mongoose.Types.ObjectId().toString();
  const endpointId = new mongoose.Types.ObjectId().toString();
  const deliveryLogId = new mongoose.Types.ObjectId().toString();
  const secretKey = 'a'.repeat(64);
  const targetUrl = 'https://receiver.example.com/webhook';

  const updates = [];
  let capturedPost = null;
  let tick = 1000;

  const mockDeps = {
    WebhookEndpoint: {
      async findOne(query) {
        assert.equal(query._id, endpointId);
        assert.equal(query.orgId, orgId);
        return { _id: endpointId, orgId, targetUrl, secretKey };
      },
    },
    DeliveryLog: {
      async updateOne(filter, update) {
        updates.push({ filter, update });
      },
    },
    axios: {
      async post(url, body, config) {
        capturedPost = { url, body, config };
        tick += 45;
        return { status: 200 };
      },
    },
    nowFn: () => tick,
  };

  const job = {
    id: 'job_1',
    attemptsMade: 0,
    opts: { attempts: 5 },
    data: {
      orgId,
      endpointId,
      eventId: 'evt_sig_1',
      eventType: 'invoice.paid',
      payload: { amount: 9900 },
      deliveryLogId,
    },
  };

  const res = await processWebhookJob(job, mockDeps);
  assert.equal(res.status, 'delivered');
  assert.equal(res.responseCode, 200);
  assert.equal(res.latencyMs, 45);
  assert.equal(capturedPost.url, targetUrl);
  assert.equal(capturedPost.config.timeout, DELIVERY_TIMEOUT_MS);

  // Verify HMAC-SHA256 signature header format t=<timestamp>,v1=<hex>
  const sigHeader = capturedPost.config.headers['X-Webhook-Signature'];
  const match = /^t=(\d+),v1=([a-f0-9]{64})$/.exec(sigHeader);
  assert.ok(match);
  const expected = computeWebhookSignature(capturedPost.body, secretKey, Number(match[1]));
  assert.equal(sigHeader, expected.header);

  assert.equal(updates.length, 1);
  assert.equal(updates[0].update.$set.status, 'delivered');
  assert.equal(updates[0].update.$set.attemptCount, 1);
  assert.equal(updates[0].update.$set.responseCode, 200);

  // Failure case updates DeliveryLog to 'retrying' and re-throws
  const failingDeps = {
    ...mockDeps,
    axios: {
      async post() {
        tick += 120;
        const err = new Error('Request failed with status code 503');
        err.response = { status: 503 };
        throw err;
      },
    },
  };

  await assert.rejects(() => processWebhookJob(job, failingDeps), /503/);
  assert.equal(updates[1].update.$set.status, 'retrying');
  assert.equal(updates[1].update.$set.responseCode, 503);
  assert.equal(updates[1].update.$set.attemptCount, 1);
});

test('handleWorkerFailed only moves exhausted jobs (attempts === 5) to webhook-dlq and marks DeliveryLog as dlq', async () => {
  const dlqJobs = [];
  const logUpdates = [];
  const mockDeps = {
    dlq: {
      async add(name, data) {
        dlqJobs.push({ name, data });
      },
    },
    DeliveryLog: {
      async updateOne(filter, update) {
        logUpdates.push({ filter, update });
      },
    },
  };

  const orgId = new mongoose.Types.ObjectId().toString();
  const deliveryLogId = new mongoose.Types.ObjectId().toString();

  // Intermediate failure (attempt 3 of 5) -> do NOT move to DLQ
  const movedIntermediate = await handleWorkerFailed(
    { id: 'j1', attemptsMade: 3, opts: { attempts: 5 }, data: { orgId, deliveryLogId } },
    new Error('Temporary 500'),
    mockDeps
  );
  assert.equal(movedIntermediate, false);
  assert.equal(dlqJobs.length, 0);

  // Exhausted failure (attempt 5 of 5) -> move to DLQ + set DeliveryLog status to 'dlq'
  const movedFinal = await handleWorkerFailed(
    {
      id: 'j1',
      attemptsMade: 5,
      opts: { attempts: 5 },
      data: { orgId, endpointId: 'ep1', eventId: 'evt1', deliveryLogId },
    },
    new Error('Permanent 500'),
    mockDeps
  );
  assert.equal(movedFinal, true);
  assert.equal(dlqJobs.length, 1);
  assert.equal(dlqJobs[0].data.originalJobId, 'j1');
  assert.equal(dlqJobs[0].data.failedReason, 'Permanent 500');
  assert.equal(logUpdates.length, 1);
  assert.equal(logUpdates[0].update.$set.status, 'dlq');
  assert.equal(logUpdates[0].update.$set.attemptCount, 5);
});

test('logRoutes GET /api/logs and POST /api/logs/:logId/replay enforce tenant scoping and replay failed/DLQ logs', async (t) => {
  const orgA = new mongoose.Types.ObjectId().toString();
  const orgB = new mongoose.Types.ObjectId().toString();
  const endpointA = new mongoose.Types.ObjectId();

  const logDlq = {
    _id: new mongoose.Types.ObjectId(),
    orgId: orgA,
    endpointId: endpointA,
    eventId: 'evt_fail_1',
    eventType: 'invoice.paid',
    payload: { id: 1 },
    status: 'dlq',
    attemptCount: 5,
    createdAt: new Date(),
  };
  const logDelivered = {
    _id: new mongoose.Types.ObjectId(),
    orgId: orgA,
    endpointId: endpointA,
    eventId: 'evt_ok_1',
    eventType: 'invoice.paid',
    payload: { id: 2 },
    status: 'delivered',
    attemptCount: 1,
    createdAt: new Date(),
  };
  const logStore = [logDlq, logDelivered];

  const origLogFind = DeliveryLog.find;
  const origLogFindOne = DeliveryLog.findOne;
  const origLogCreate = DeliveryLog.create;
  const origEpFindOne = WebhookEndpoint.findOne;
  const origEval = redis.eval;

  const replayedJobs = [];

  setWebhookQueue({
    name: 'webhook-delivery',
    async add(name, data, opts) {
      replayedJobs.push({ queueName: this.name, name, data, opts });
      return { id: `replay_job_${replayedJobs.length}` };
    },
  });

  DeliveryLog.find = (filter) => {
    const matches = logStore.filter((item) => {
      if (String(item.orgId) !== String(filter.orgId)) return false;
      if (filter.status && item.status !== filter.status) return false;
      return true;
    });
    return {
      sort: () => ({
        skip: () => ({
          limit: async () => matches,
        }),
      }),
    };
  };

  DeliveryLog.findOne = async (query) => {
    return (
      logStore.find(
        (l) => String(l._id) === String(query._id) && String(l.orgId) === String(query.orgId)
      ) || null
    );
  };

  DeliveryLog.create = async (data) => {
    const doc = { _id: new mongoose.Types.ObjectId(), createdAt: new Date(), ...data };
    logStore.push(doc);
    return doc;
  };

  WebhookEndpoint.findOne = async (query) => {
    if (String(query._id) === String(endpointA) && String(query.orgId) === orgA) {
      return { _id: endpointA, orgId: orgA, targetUrl: 'https://a.io/hook', secretKey: 'k' };
    }
    return null;
  };

  const server = app.listen(0);
  await new Promise((resolve) => server.once('listening', resolve));
  const { port } = server.address();
  const baseUrl = `http://127.0.0.1:${port}`;

  t.after(async () => {
    setWebhookQueue(null);
    DeliveryLog.find = origLogFind;
    DeliveryLog.findOne = origLogFindOne;
    DeliveryLog.create = origLogCreate;
    WebhookEndpoint.findOne = origEpFindOne;
    redis.eval = origEval;
    await new Promise((resolve) => server.close(resolve));
  });

  const tokenA = makeToken(orgA);
  const tokenB = makeToken(orgB);

  // 1. GET /api/logs filtered by status=dlq for orgA
  const listRes = await fetch(`${baseUrl}/api/logs?status=dlq`, {
    headers: { authorization: `Bearer ${tokenA}` },
  });
  assert.equal(listRes.status, 200);
  const listBody = await listRes.json();
  assert.equal(listBody.logs.length, 1);
  assert.equal(listBody.logs[0].eventId, 'evt_fail_1');

  // 2. Cross-tenant replay returns 404
  const crossReplayRes = await fetch(`${baseUrl}/api/logs/${logDlq._id}/replay`, {
    method: 'POST',
    headers: { authorization: `Bearer ${tokenB}` },
  });
  assert.equal(crossReplayRes.status, 404);

  // 3. Replaying already-delivered log returns 400
  const deliveredReplayRes = await fetch(`${baseUrl}/api/logs/${logDelivered._id}/replay`, {
    method: 'POST',
    headers: { authorization: `Bearer ${tokenA}` },
  });
  assert.equal(deliveredReplayRes.status, 400);

  // 4. Replaying DLQ log creates a new pending DeliveryLog and adds job to webhook-delivery
  const replayRes = await fetch(`${baseUrl}/api/logs/${logDlq._id}/replay`, {
    method: 'POST',
    headers: { authorization: `Bearer ${tokenA}` },
  });
  assert.equal(replayRes.status, 202);
  const replayBody = await replayRes.json();
  assert.equal(replayBody.status, 'replayed');
  assert.equal(replayBody.originalLogId, String(logDlq._id));
  assert.equal(replayBody.jobId, 'replay_job_1');
  assert.equal(replayedJobs.length, 1);
  assert.equal(replayedJobs[0].opts.attempts, 5);
  assert.deepEqual(replayedJobs[0].opts.backoff, { type: 'exponential', delay: 3000 });
});
