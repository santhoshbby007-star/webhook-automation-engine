const crypto = require('crypto');
const axios = require('axios');
const { Queue, Worker } = require('bullmq');
const { createBullMQConnection } = require('../config/redis');
const { WebhookEndpoint, DeliveryLog } = require('../models');
const { emitDeliveryUpdate } = require('../realtime/socket');

const WEBHOOK_QUEUE_NAME = 'webhook-delivery';
const WEBHOOK_DLQ_NAME = 'webhook-dlq';
const DEFAULT_ATTEMPTS = 5;
const DEFAULT_BACKOFF = { type: 'exponential', delay: 3000 };
const DELIVERY_TIMEOUT_MS = 5000;

let queueConnection = null;
let dlqConnection = null;
let workerConnection = null;
let webhookQueue = null;
let webhookDlq = null;
let webhookWorker = null;

function getWebhookQueue() {
  if (!webhookQueue) {
    queueConnection = createBullMQConnection();
    webhookQueue = new Queue(WEBHOOK_QUEUE_NAME, { connection: queueConnection });
    webhookQueue.on('error', (err) => {
      console.error('[WebhookQueue] Error:', err.message);
    });
  }
  return webhookQueue;
}

function setWebhookQueue(queueInstance) {
  webhookQueue = queueInstance;
}

function getWebhookDlq() {
  if (!webhookDlq) {
    dlqConnection = createBullMQConnection();
    webhookDlq = new Queue(WEBHOOK_DLQ_NAME, { connection: dlqConnection });
    webhookDlq.on('error', (err) => {
      console.error('[WebhookDLQ] Error:', err.message);
    });
  }
  return webhookDlq;
}

function computeWebhookSignature(rawBody, secretKey, timestamp = Math.floor(Date.now() / 1000)) {
  const v1 = crypto.createHmac('sha256', secretKey).update(`${timestamp}.${rawBody}`).digest('hex');
  return {
    timestamp,
    signature: v1,
    header: `t=${timestamp},v1=${v1}`,
  };
}

async function enqueueSingleDelivery({ orgId, endpointId, targetUrl, eventId, eventType, payload }, deps = {}) {
  const DeliveryLogModel = deps.DeliveryLog || DeliveryLog;
  const queue = deps.queue || getWebhookQueue();
  const emitUpdate = deps.emitDeliveryUpdate || emitDeliveryUpdate;

  const deliveryLog = await DeliveryLogModel.create({
    orgId,
    endpointId,
    targetUrl: targetUrl || null,
    eventId,
    eventType: eventType || '*',
    payload: payload ?? {},
    status: 'pending',
    attemptCount: 0,
  });

  emitUpdate(orgId, {
    _id: String(deliveryLog._id),
    orgId: String(orgId),
    endpointId: String(endpointId),
    targetUrl: targetUrl || deliveryLog.targetUrl || null,
    eventId,
    eventType: eventType || '*',
    status: 'pending',
    attemptCount: 0,
    responseCode: null,
    latencyMs: null,
    errorMessage: null,
    createdAt: deliveryLog.createdAt || new Date().toISOString(),
    updatedAt: deliveryLog.updatedAt || new Date().toISOString(),
  });

  const job = await queue.add(
    'deliver-webhook',
    {
      orgId: String(orgId),
      endpointId: String(endpointId),
      targetUrl: targetUrl || null,
      eventId,
      eventType: eventType || '*',
      payload: payload ?? {},
      deliveryLogId: String(deliveryLog._id),
    },
    {
      attempts: DEFAULT_ATTEMPTS,
      backoff: DEFAULT_BACKOFF,
      removeOnComplete: 1000,
      removeOnFail: false,
    }
  );

  return {
    jobId: job.id,
    deliveryLogId: deliveryLog._id,
    endpointId,
  };
}

async function enqueueWebhookDelivery({ orgId, eventId, eventType, payload }, deps = {}) {
  const WebhookEndpointModel = deps.WebhookEndpoint || WebhookEndpoint;
  const eventFilter = eventType && eventType !== '*' ? [eventType, '*'] : ['*'];

  const endpoints = await WebhookEndpointModel.find({
    orgId,
    isActive: true,
    subscribedEvents: { $in: eventFilter },
  });

  const jobs = [];
  for (const endpoint of endpoints) {
    const enqueued = await enqueueSingleDelivery(
      {
        orgId,
        endpointId: endpoint._id,
        targetUrl: endpoint.targetUrl,
        eventId,
        eventType,
        payload,
      },
      deps
    );
    jobs.push(enqueued);
  }

  return {
    matchedEndpoints: endpoints.length,
    jobs,
  };
}

async function processWebhookJob(job, deps = {}) {
  const WebhookEndpointModel = deps.WebhookEndpoint || WebhookEndpoint;
  const DeliveryLogModel = deps.DeliveryLog || DeliveryLog;
  const httpClient = deps.axios || axios;
  const nowFn = deps.nowFn || Date.now;
  const emitUpdate = deps.emitDeliveryUpdate || emitDeliveryUpdate;

  const { orgId, endpointId, eventId, eventType, payload, deliveryLogId } = job.data;
  const endpoint = await WebhookEndpointModel.findOne({ _id: endpointId, orgId });
  if (!endpoint) {
    throw new Error(`WebhookEndpoint ${endpointId} not found for org ${orgId}`);
  }

  const rawBody = JSON.stringify({
    eventId,
    eventType,
    orgId,
    payload,
  });

  const { header } = computeWebhookSignature(rawBody, endpoint.secretKey);
  const attemptCount = (job.attemptsMade || 0) + 1;
  const maxAttempts = job.opts?.attempts || DEFAULT_ATTEMPTS;
  const startTime = nowFn();

  try {
    const response = await httpClient.post(endpoint.targetUrl, rawBody, {
      timeout: DELIVERY_TIMEOUT_MS,
      headers: {
        'Content-Type': 'application/json',
        'X-Webhook-Signature': header,
        'X-Webhook-Event-Id': eventId,
        'X-Webhook-Event-Type': eventType || 'event',
      },
    });

    const latencyMs = Math.max(0, nowFn() - startTime);
    const updateFields = {
      targetUrl: endpoint.targetUrl,
      status: 'delivered',
      attemptCount,
      responseCode: response.status,
      latencyMs,
      errorMessage: null,
    };

    await DeliveryLogModel.updateOne({ _id: deliveryLogId, orgId }, { $set: updateFields });

    emitUpdate(orgId, {
      _id: String(deliveryLogId),
      orgId: String(orgId),
      endpointId: String(endpointId),
      eventId,
      eventType: eventType || '*',
      ...updateFields,
      updatedAt: new Date().toISOString(),
    });

    return {
      status: 'delivered',
      responseCode: response.status,
      latencyMs,
      attemptCount,
    };
  } catch (err) {
    const latencyMs = Math.max(0, nowFn() - startTime);
    const responseCode = err.response?.status ?? null;
    const status = attemptCount >= maxAttempts ? 'dlq' : 'retrying';
    const updateFields = {
      targetUrl: endpoint.targetUrl,
      status,
      attemptCount,
      responseCode,
      latencyMs,
      errorMessage: err.message,
    };

    await DeliveryLogModel.updateOne({ _id: deliveryLogId, orgId }, { $set: updateFields });

    emitUpdate(orgId, {
      _id: String(deliveryLogId),
      orgId: String(orgId),
      endpointId: String(endpointId),
      eventId,
      eventType: eventType || '*',
      ...updateFields,
      updatedAt: new Date().toISOString(),
    });

    throw err;
  }
}

async function handleWorkerFailed(job, err, deps = {}) {
  if (!job) {
    return false;
  }

  const maxAttempts = job.opts?.attempts || DEFAULT_ATTEMPTS;
  if (job.attemptsMade < maxAttempts) {
    return false;
  }

  const DeliveryLogModel = deps.DeliveryLog || DeliveryLog;
  const dlq = deps.dlq || getWebhookDlq();
  const emitUpdate = deps.emitDeliveryUpdate || emitDeliveryUpdate;
  const failedReason = err?.message || job.failedReason || 'Max delivery attempts exhausted';

  await dlq.add('webhook-dlq-job', {
    ...job.data,
    originalJobId: job.id,
    attemptsMade: job.attemptsMade,
    failedReason,
    failedAt: new Date().toISOString(),
  });

  if (job.data?.deliveryLogId && job.data?.orgId) {
    const updateFields = {
      status: 'dlq',
      attemptCount: job.attemptsMade,
      errorMessage: failedReason,
    };

    await DeliveryLogModel.updateOne(
      { _id: job.data.deliveryLogId, orgId: job.data.orgId },
      { $set: updateFields }
    );

    emitUpdate(job.data.orgId, {
      _id: String(job.data.deliveryLogId),
      orgId: String(job.data.orgId),
      endpointId: job.data.endpointId ? String(job.data.endpointId) : null,
      targetUrl: job.data.targetUrl || null,
      eventId: job.data.eventId,
      eventType: job.data.eventType || '*',
      ...updateFields,
      updatedAt: new Date().toISOString(),
    });
  }

  return true;
}

function startWebhookWorker(options = {}) {
  if (!webhookWorker) {
    workerConnection = createBullMQConnection();
    webhookWorker = new Worker(WEBHOOK_QUEUE_NAME, (job) => processWebhookJob(job), {
      connection: workerConnection,
      concurrency: options.concurrency || 5,
    });

    webhookWorker.on('failed', (job, err) => {
      handleWorkerFailed(job, err).catch((dlqErr) => {
        console.error('[WebhookWorker] DLQ handling failed:', dlqErr.message);
      });
    });

    webhookWorker.on('error', (err) => {
      console.error('[WebhookWorker] Error:', err.message);
    });
  }
  return webhookWorker;
}

async function closeWebhookQueues() {
  const closers = [];

  if (webhookWorker) {
    closers.push(webhookWorker.close());
    webhookWorker = null;
  }
  if (webhookQueue) {
    closers.push(webhookQueue.close());
    webhookQueue = null;
  }
  if (webhookDlq) {
    closers.push(webhookDlq.close());
    webhookDlq = null;
  }

  await Promise.allSettled(closers);

  const redisClosers = [];
  for (const conn of [workerConnection, queueConnection, dlqConnection]) {
    if (conn && (conn.status === 'ready' || conn.status === 'connecting' || conn.status === 'connect')) {
      redisClosers.push(conn.quit());
    }
  }
  workerConnection = null;
  queueConnection = null;
  dlqConnection = null;

  await Promise.allSettled(redisClosers);
}

module.exports = {
  WEBHOOK_QUEUE_NAME,
  WEBHOOK_DLQ_NAME,
  DEFAULT_ATTEMPTS,
  DEFAULT_BACKOFF,
  DELIVERY_TIMEOUT_MS,
  getWebhookQueue,
  setWebhookQueue,
  getWebhookDlq,
  computeWebhookSignature,
  enqueueSingleDelivery,
  enqueueWebhookDelivery,
  processWebhookJob,
  handleWorkerFailed,
  startWebhookWorker,
  closeWebhookQueues,
};
