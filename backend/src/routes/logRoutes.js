const express = require('express');
const mongoose = require('mongoose');
const authMiddleware = require('../middleware/authMiddleware');
const { DeliveryLog, WebhookEndpoint } = require('../models');
const { enqueueSingleDelivery } = require('../queues/webhookQueue');

const router = express.Router();

router.use(authMiddleware);

const REPLAYABLE_STATUSES = new Set(['dlq', 'failed', 'retrying']);

router.get('/', async (req, res, next) => {
  try {
    const filter = { orgId: req.orgId };

    if (typeof req.query.status === 'string' && req.query.status.trim()) {
      filter.status = req.query.status.trim();
    }

    if (typeof req.query.eventId === 'string' && req.query.eventId.trim()) {
      filter.eventId = req.query.eventId.trim();
    }

    if (typeof req.query.endpointId === 'string' && req.query.endpointId.trim()) {
      if (!mongoose.Types.ObjectId.isValid(req.query.endpointId.trim())) {
        return res.status(400).json({ error: 'Invalid endpointId query parameter' });
      }
      filter.endpointId = req.query.endpointId.trim();
    }

    const page = Math.max(1, Number.parseInt(req.query.page, 10) || 1);
    const limit = Math.min(200, Math.max(1, Number.parseInt(req.query.limit, 10) || 50));
    const skip = (page - 1) * limit;

    const logs = await DeliveryLog.find(filter).sort({ createdAt: -1 }).skip(skip).limit(limit);

    return res.status(200).json({
      logs,
      pagination: { page, limit },
    });
  } catch (err) {
    return next(err);
  }
});

router.post('/:logId/replay', async (req, res, next) => {
  try {
    const { logId } = req.params;
    if (!mongoose.Types.ObjectId.isValid(logId)) {
      return res.status(400).json({ error: 'Invalid logId' });
    }

    const log = await DeliveryLog.findOne({ _id: logId, orgId: req.orgId });
    if (!log) {
      return res.status(404).json({ error: 'DeliveryLog not found' });
    }

    if (!REPLAYABLE_STATUSES.has(log.status)) {
      return res.status(400).json({
        error: `Only logs in status ${Array.from(REPLAYABLE_STATUSES).join(', ')} can be replayed`,
      });
    }

    const endpoint = await WebhookEndpoint.findOne({ _id: log.endpointId, orgId: req.orgId });
    if (!endpoint) {
      return res.status(404).json({ error: 'Target WebhookEndpoint no longer exists' });
    }

    const enqueued = await enqueueSingleDelivery({
      orgId: req.orgId,
      endpointId: log.endpointId,
      targetUrl: endpoint.targetUrl,
      eventId: log.eventId,
      eventType: log.eventType || '*',
      payload: log.payload ?? {},
    });

    return res.status(202).json({
      status: 'replayed',
      originalLogId: log._id,
      deliveryLogId: enqueued.deliveryLogId,
      jobId: enqueued.jobId,
      endpointId: log.endpointId,
      eventId: log.eventId,
    });
  } catch (err) {
    return next(err);
  }
});

module.exports = router;
