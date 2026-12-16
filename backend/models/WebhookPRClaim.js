import mongoose from 'mongoose';

const webhookPRClaimSchema = new mongoose.Schema({
  organizationId: { type: String, required: true, immutable: true },
  repositoryFullName: { type: String, required: true, immutable: true },
  pullRequestNumber: { type: Number, required: true, immutable: true, min: 1 },
  status: {
    type: String,
    enum: ['processing', 'retryable', 'processed', 'indeterminate'],
    required: true,
    default: 'processing'
  },
  stage: {
    type: String,
    enum: ['pre_submission', 'effects_started', 'submitting', 'complete'],
    required: true,
    default: 'pre_submission'
  },
  ownerToken: { type: String, default: null },
  leaseExpiresAt: { type: Date, default: null },
  attempts: { type: Number, required: true, default: 1, min: 1 },
  lastErrorCode: { type: String, default: null }
}, { timestamps: true });

webhookPRClaimSchema.index(
  { organizationId: 1, repositoryFullName: 1, pullRequestNumber: 1 },
  { unique: true, name: 'webhook_pr_claim_identity_unique' }
);

export default mongoose.model('WebhookPRClaim', webhookPRClaimSchema);
