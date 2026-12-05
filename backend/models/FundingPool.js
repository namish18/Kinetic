import mongoose from 'mongoose';

const ledgerEntrySchema = new mongoose.Schema({
    type: {
        type: String,
        enum: ['deposit', 'reserve', 'disburse', 'release', 'status_change'],
        required: true
    },
    amount: { type: Number, default: 0 },
    referenceId: { type: String, default: null }, // txHash, payoutId, or actorId
    note: { type: String, default: '' },
    timestamp: { type: Date, default: Date.now }
}, { _id: false });

const fundingPoolSchema = new mongoose.Schema({
    poolId: { type: String, required: true, unique: true },
    orgId: { type: String, required: true, index: true },
    name: { type: String, required: true, trim: true },
    description: { type: String, default: '' },
    assetType: { type: String, default: 'FLOW' },
    status: {
        type: String,
        enum: ['active', 'paused', 'depleted', 'closed'],
        default: 'active'
    },
    // Treasury Accounting Balances
    totalDeposited: { type: Number, default: 0, min: 0 },
    availableBalance: { type: Number, default: 0, min: 0 },
    reservedBalance: { type: Number, default: 0, min: 0 },
    disbursedBalance: { type: Number, default: 0, min: 0 },
    ledger: [ledgerEntrySchema],
    createdBy: { type: String, required: true }
}, { timestamps: true });

// Accounting invariant guard before save
fundingPoolSchema.pre('save', function (next) {
    const accounted = Number((this.availableBalance + this.reservedBalance + this.disbursedBalance).toFixed(6));
    const deposited = Number(this.totalDeposited.toFixed(6));

    if (Math.abs(accounted - deposited) > 1e-6) {
        return next(new Error(`Treasury invariant violation: totalDeposited (${deposited}) != available + reserved + disbursed (${accounted})`));
    }

    if (this.status !== 'closed' && this.status !== 'paused') {
        this.status = this.availableBalance <= 0 && this.totalDeposited > 0 ? 'depleted' : 'active';
    }
    next();
});

const FundingPool = mongoose.model('FundingPool', fundingPoolSchema);
export default FundingPool;