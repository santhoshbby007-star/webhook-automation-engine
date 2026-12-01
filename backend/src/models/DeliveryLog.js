const mongoose = require('mongoose');

const deliveryLogSchema = new mongoose.Schema(
  {
    orgId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'Organization',
      required: true,
      index: true,
    },
    endpointId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'WebhookEndpoint',
      required: true,
      index: true,
    },
    targetUrl: {
      type: String,
      trim: true,
      default: null,
    },
    eventId: {
      type: String,
      required: true,
      trim: true,
      index: true,
    },
    eventType: {
      type: String,
      trim: true,
      default: null,
    },
    payload: {
      type: mongoose.Schema.Types.Mixed,
      default: null,
    },
    status: {
      type: String,
      enum: ['pending', 'delivered', 'retrying', 'dlq', 'failed'],
      default: 'pending',
      required: true,
    },
    attemptCount: {
      type: Number,
      default: 0,
      min: 0,
      required: true,
    },
    responseCode: {
      type: Number,
      default: null,
    },
    latencyMs: {
      type: Number,
      default: null,
      min: 0,
    },
    errorMessage: {
      type: String,
      default: null,
    },
  },
  {
    timestamps: true,
  }
);

deliveryLogSchema.index({ orgId: 1, createdAt: -1 });

module.exports = mongoose.model('DeliveryLog', deliveryLogSchema);
