import mongoose from 'mongoose';

const contributionSchema = new mongoose.Schema({
    orgId: { type: String, required: true, index: true },
    repoId: { type: String, required: true, index: true }, // "owner/repo"
    contributionId: { type: String, required: true }, // e.g., "pr_42" or "commit_abc123"
    type: {
        type: String,
        enum: ['pull_request', 'commit', 'review'],
        default: 'pull_request'
    },
    contributorUsername: { type: String, required: true, index: true },
    title: { type: String, default: '' },
    url: { type: String, default: '' },
    branch: { type: String, default: 'main' },
    state: { type: String, default: 'merged' },
    mergedAt: { type: Date, default: null },
    metadata: { type: Object, default: {} }
}, { timestamps: true });

// Prevent duplicate contribution records per organization + repository + contributionId
contributionSchema.index({ orgId: 1, repoId: 1, contributionId: 1 }, { unique: true });

const Contribution = mongoose.model('Contribution', contributionSchema);
export default Contribution;