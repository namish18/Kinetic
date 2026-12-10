import mongoose from 'mongoose';

const schema = new mongoose.Schema({
    _id: String,
    key: { type: String, required: true },
    type: { type: String, required: true },
    owner: { type: String, default: null },
    payload: mongoose.Schema.Types.Mixed,
    active: { type: Boolean, default: true },
    status: { type: String, default: 'queued' },
    attempts: { type: Number, default: 0 },
    availableAt: Date,
    leaseUntil: Date,
    claim: String,
    result: mongoose.Schema.Types.Mixed,
    error: String,
    expiresAt: Date,
}, { timestamps: true });

schema.index({ key: 1 }, { unique: true, partialFilterExpression: { active: true } });
schema.index({ status: 1, availableAt: 1 });
schema.index({ status: 1, leaseUntil: 1 });
schema.index({ expiresAt: 1 }, { expireAfterSeconds: 0 });

export default mongoose.model('BackgroundJob', schema);
