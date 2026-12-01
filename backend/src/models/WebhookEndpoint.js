const crypto = require('crypto');
const mongoose = require('mongoose');

const webhookEndpointSchema = new mongoose.Schema(
  {
    orgId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'Organization',
      required: true,
      index: true,
    },
    targetUrl: {
      type: String,
      required: true,
      trim: true,
      validate: {
        validator: (v) => /^https?:\/\/.+/.test(v),
        message: 'targetUrl must be a valid HTTP/HTTPS URL',
      },
    },
    secretKey: {
      type: String,
      required: true,
      default: () => crypto.randomBytes(32).toString('hex'),
    },
    subscribedEvents: {
      type: [String],
      default: [],
      required: true,
    },
    isActive: {
      type: Boolean,
      default: true,
      required: true,
    },
  },
  {
    timestamps: true,
  }
);

webhookEndpointSchema.index({ orgId: 1, createdAt: -1 });

module.exports = mongoose.model('WebhookEndpoint', webhookEndpointSchema);
