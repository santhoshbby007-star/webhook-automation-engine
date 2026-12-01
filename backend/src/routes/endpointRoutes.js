const crypto = require('crypto');
const express = require('express');
const mongoose = require('mongoose');
const authMiddleware = require('../middleware/authMiddleware');
const { WebhookEndpoint } = require('../models');

const router = express.Router();

router.use(authMiddleware);

function normalizeSubscribedEvents(raw) {
  if (raw === undefined) {
    return [];
  }
  if (!Array.isArray(raw)) {
    return null;
  }
  const cleaned = raw
    .filter((item) => typeof item === 'string')
    .map((item) => item.trim())
    .filter(Boolean);
  if (cleaned.length !== raw.length) {
    return null;
  }
  return [...new Set(cleaned)];
}

router.post('/', async (req, res, next) => {
  try {
    const targetUrl = typeof req.body?.targetUrl === 'string' ? req.body.targetUrl.trim() : '';
    if (!targetUrl || !/^https?:\/\/.+/.test(targetUrl)) {
      return res.status(400).json({ error: 'targetUrl must be a valid HTTP/HTTPS URL' });
    }

    const subscribedEvents = normalizeSubscribedEvents(req.body?.subscribedEvents);
    if (subscribedEvents === null) {
      return res.status(400).json({ error: 'subscribedEvents must be an array of non-empty strings' });
    }

    const providedSecret = typeof req.body?.secretKey === 'string' ? req.body.secretKey.trim() : '';
    const secretKey = providedSecret || crypto.randomBytes(32).toString('hex');
    const isActive = typeof req.body?.isActive === 'boolean' ? req.body.isActive : true;

    const endpoint = await WebhookEndpoint.create({
      orgId: req.orgId,
      targetUrl,
      secretKey,
      subscribedEvents,
      isActive,
    });

    return res.status(201).json({ endpoint });
  } catch (err) {
    return next(err);
  }
});

router.get('/', async (req, res, next) => {
  try {
    const endpoints = await WebhookEndpoint.find({ orgId: req.orgId }).sort({ createdAt: -1 });
    return res.status(200).json({ endpoints });
  } catch (err) {
    return next(err);
  }
});

async function handleUpdateOrToggle(req, res, next) {
  try {
    const { id } = req.params;
    if (!mongoose.Types.ObjectId.isValid(id)) {
      return res.status(400).json({ error: 'Invalid endpoint id' });
    }

    const endpoint = await WebhookEndpoint.findOne({ _id: id, orgId: req.orgId });
    if (!endpoint) {
      return res.status(404).json({ error: 'WebhookEndpoint not found' });
    }

    if (req.body?.targetUrl !== undefined) {
      const targetUrl = typeof req.body.targetUrl === 'string' ? req.body.targetUrl.trim() : '';
      if (!targetUrl || !/^https?:\/\/.+/.test(targetUrl)) {
        return res.status(400).json({ error: 'targetUrl must be a valid HTTP/HTTPS URL' });
      }
      endpoint.targetUrl = targetUrl;
    }

    if (req.body?.subscribedEvents !== undefined) {
      const subscribedEvents = normalizeSubscribedEvents(req.body.subscribedEvents);
      if (subscribedEvents === null) {
        return res.status(400).json({ error: 'subscribedEvents must be an array of non-empty strings' });
      }
      endpoint.subscribedEvents = subscribedEvents;
    }

    if (typeof req.body?.isActive === 'boolean') {
      endpoint.isActive = req.body.isActive;
    } else if (req.path.endsWith('/toggle') || req.body?.isActive === undefined) {
      endpoint.isActive = !endpoint.isActive;
    }

    await endpoint.save();
    return res.status(200).json({ endpoint });
  } catch (err) {
    return next(err);
  }
}

router.patch('/:id/toggle', handleUpdateOrToggle);
router.patch('/:id', handleUpdateOrToggle);

router.delete('/:id', async (req, res, next) => {
  try {
    const { id } = req.params;
    if (!mongoose.Types.ObjectId.isValid(id)) {
      return res.status(400).json({ error: 'Invalid endpoint id' });
    }

    const endpoint = await WebhookEndpoint.findOneAndDelete({ _id: id, orgId: req.orgId });
    if (!endpoint) {
      return res.status(404).json({ error: 'WebhookEndpoint not found' });
    }

    return res.status(200).json({ deleted: true, id: endpoint._id });
  } catch (err) {
    return next(err);
  }
});

module.exports = router;
