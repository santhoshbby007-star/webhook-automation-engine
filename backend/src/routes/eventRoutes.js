const crypto = require('crypto');
const express = require('express');
const authMiddleware = require('../middleware/authMiddleware');
const rateLimiter = require('../middleware/rateLimiter');
const { enqueueWebhookDelivery } = require('../queues/webhookQueue');

const router = express.Router();

router.post('/trigger', authMiddleware, rateLimiter, async (req, res, next) => {
  try {
    const providedEventId = typeof req.body?.eventId === 'string' ? req.body.eventId.trim() : '';
    const eventId = providedEventId || `evt_${crypto.randomUUID()}`;
    const eventType =
      typeof req.body?.eventType === 'string' && req.body.eventType.trim()
        ? req.body.eventType.trim()
        : '*';
    const payload = req.body?.payload ?? {};

    await enqueueWebhookDelivery({
      orgId: req.orgId,
      eventId,
      eventType,
      payload,
    });

    return res.status(202).json({
      status: 'accepted',
      eventId,
      orgId: req.orgId,
    });
  } catch (err) {
    return next(err);
  }
});

module.exports = router;
