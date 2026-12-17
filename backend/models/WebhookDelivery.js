import mongoose from 'mongoose';

const webhookDeliverySchema = new mongoose.Schema({
  deliveryId: { type: String, required: true, immutable: true },
  status: {
    type: String,
    enum: ['processing', 'processed', 'failed'],
    required: true,
    default: 'processing'
  },
  receivedAt: { type: Date, default: Date.now },
  processedAt: { type: Date, default: null }
});

webhookDeliverySchema.index({ deliveryId: 1 }, { unique: true });

export default mongoose.model('WebhookDelivery', webhookDeliverySchema);
