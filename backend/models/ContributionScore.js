import mongoose from 'mongoose';

const ContributionScoreSchema = new mongoose.Schema({
    contributionKey: { type: String, required: true, unique: true, index: true }, // e.g. "owner/repo#123"
    username: { type: String, required: true, index: true },
    repo: { type: String, required: true, index: true },
    prNumber: { type: Number, required: true },
    title: { type: String },
    link: { type: String },
    status: { type: String, default: 'merged' },
    mergedAt: { type: String },

    // Preserved immutable score snapshot
    finalScore: { type: Number, required: true },
    rawScore: { type: Number, required: true },
    algorithmVersion: { type: String, required: true, default: 'msts-v2.0' },
    weightsSnapshot: {
        impact: Number,
        complexity: Number,
        quality: Number,
        review: Number,
        priority: Number
    },
    metricsSnapshot: {
        impact: Number,
        complexity: Number,
        quality: Number,
        review: Number,
        priority: Number
    },
    contextSnapshot: {
        reputation: Number
    },
    evaluatedAt: { type: Date, default: Date.now }
});

export default mongoose.models.ContributionScore || mongoose.model('ContributionScore', ContributionScoreSchema);
