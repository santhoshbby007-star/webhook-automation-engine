const test = require('node:test');
const assert = require('node:assert/strict');
const mongoose = require('mongoose');
const jwt = require('jsonwebtoken');

process.env.JWT_SECRET = 'test-jwt-secret-12345';

const {
  socketAuthMiddleware,
  setIO,
  emitDeliveryUpdate,
} = require('../src/realtime/socket');
const {
  enqueueSingleDelivery,
  processWebhookJob,
  handleWorkerFailed,
} = require('../src/queues/webhookQueue');

test('socketAuthMiddleware rejects missing/invalid tokens and attaches orgId on valid JWT', () => {
  let errMissing = null;
  socketAuthMiddleware({ handshake: { auth: {} } }, (err) => {
    errMissing = err;
  });
  assert.ok(errMissing instanceof Error);

  let errInvalid = null;
  socketAuthMiddleware({ handshake: { auth: { token: 'bad.jwt' } } }, (err) => {
    errInvalid = err;
  });
  assert.ok(errInvalid instanceof Error);

  const noOrgToken = jwt.sign({ userId: new mongoose.Types.ObjectId().toString() }, process.env.JWT_SECRET);
  let errNoOrg = null;
  socketAuthMiddleware({ handshake: { auth: { token: noOrgToken } } }, (err) => {
    errNoOrg = err;
  });
  assert.ok(errNoOrg instanceof Error);

  const orgId = new mongoose.Types.ObjectId().toString();
  const userId = new mongoose.Types.ObjectId().toString();
  const validToken = jwt.sign({ userId, orgId, role: 'admin', email: 'a@b.io' }, process.env.JWT_SECRET);
  const socket = { handshake: { auth: { token: validToken } } };
  let errValid = null;
  socketAuthMiddleware(socket, (err) => {
    errValid = err;
  });
  assert.equal(errValid, undefined);
  assert.equal(socket.orgId, orgId);
  assert.equal(socket.user.userId, userId);
});

test('emitDeliveryUpdate emits delivery:update strictly to org:${orgId} room', (t) => {
  const emitted = [];
  setIO({
    to(room) {
      return {
        emit(event, payload) {
          emitted.push({ room, event, payload });
        },
      };
    },
  });

  t.after(() => {
    setIO(null);
  });

  const orgId = new mongoose.Types.ObjectId().toString();
  const sent = emitDeliveryUpdate(orgId, { eventId: 'evt_1', status: 'delivered' });
  assert.equal(sent, true);
  assert.deepEqual(emitted, [
    {
      room: `org:${orgId}`,
      event: 'delivery:update',
      payload: { eventId: 'evt_1', status: 'delivered' },
    },
  ]);
});

test('enqueueSingleDelivery, processWebhookJob, and handleWorkerFailed emit delivery:update events', async () => {
  const orgId = new mongoose.Types.ObjectId().toString();
  const endpointId = new mongoose.Types.ObjectId().toString();
  const targetUrl = 'https://receiver.acme.io/webhooks';
  const events = [];

  const mockEmit = (targetOrgId, payload) => {
    events.push({ targetOrgId: String(targetOrgId), payload });
  };

  const mockLogModel = {
    async create(data) {
      return {
        _id: new mongoose.Types.ObjectId(),
        createdAt: new Date(),
        updatedAt: new Date(),
        ...data,
      };
    },
    async updateOne() {},
  };

  const enqueued = await enqueueSingleDelivery(
    {
      orgId,
      endpointId,
      targetUrl,
      eventId: 'evt_rt_1',
      eventType: 'invoice.paid',
      payload: { total: 4200 },
    },
    {
      DeliveryLog: mockLogModel,
      queue: { async add() { return { id: 'job_rt_1' }; } },
      emitDeliveryUpdate: mockEmit,
    }
  );

  assert.equal(events.length, 1);
  assert.equal(events[0].targetOrgId, orgId);
  assert.equal(events[0].payload.status, 'pending');
  assert.equal(events[0].payload.targetUrl, targetUrl);

  const job = {
    id: 'job_rt_1',
    attemptsMade: 0,
    opts: { attempts: 5 },
    data: {
      orgId,
      endpointId,
      targetUrl,
      eventId: 'evt_rt_1',
      eventType: 'invoice.paid',
      payload: { total: 4200 },
      deliveryLogId: String(enqueued.deliveryLogId),
    },
  };

  await processWebhookJob(job, {
    WebhookEndpoint: {
      async findOne() {
        return { _id: endpointId, orgId, targetUrl, secretKey: 'a'.repeat(64) };
      },
    },
    DeliveryLog: mockLogModel,
    axios: { async post() { return { status: 200 }; } },
    nowFn: () => 1000,
    emitDeliveryUpdate: mockEmit,
  });

  assert.equal(events.length, 2);
  assert.equal(events[1].payload.status, 'delivered');
  assert.equal(events[1].payload.responseCode, 200);
  assert.equal(events[1].payload.targetUrl, targetUrl);

  await assert.rejects(() =>
    processWebhookJob(job, {
      WebhookEndpoint: {
        async findOne() {
          return { _id: endpointId, orgId, targetUrl, secretKey: 'a'.repeat(64) };
        },
      },
      DeliveryLog: mockLogModel,
      axios: {
        async post() {
          const err = new Error('Server error');
          err.response = { status: 500 };
          throw err;
        },
      },
      nowFn: () => 1000,
      emitDeliveryUpdate: mockEmit,
    })
  );

  assert.equal(events.length, 3);
  assert.equal(events[2].payload.status, 'retrying');
  assert.equal(events[2].payload.responseCode, 500);

  await handleWorkerFailed(
    { ...job, attemptsMade: 5 },
    new Error('Exhausted'),
    {
      dlq: { async add() {} },
      DeliveryLog: mockLogModel,
      emitDeliveryUpdate: mockEmit,
    }
  );

  assert.equal(events.length, 4);
  assert.equal(events[3].payload.status, 'dlq');
  assert.equal(events[3].payload.attemptCount, 5);
});
