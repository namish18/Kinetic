import crypto from 'crypto';
import FundingPool from '../models/FundingPool.js';

export async function createFundingPool({ orgId, name, description = '', assetType = 'FLOW', createdBy }) {
    if (!orgId || !name) {
        throw new Error('Organization ID and pool name are required.');
    }

    const poolId = `pool_${crypto.randomBytes(6).toString('hex')}`;
    const pool = await FundingPool.create({
        poolId,
        orgId,
        name,
        description,
        assetType,
        createdBy,
        ledger: [{
            type: 'status_change',
            amount: 0,
            referenceId: createdBy,
            note: 'Pool initialized'
        }]
    });

    return pool;
}

export async function depositToPool({ poolId, orgId, amount, txHash = null, actorId }) {
    const numericAmount = Number(amount);
    if (!Number.isFinite(numericAmount) || numericAmount <= 0) {
        throw new Error('Deposit amount must be a positive number.');
    }

    const pool = await FundingPool.findOne({ poolId, orgId });
    if (!pool) {
        throw new Error('Funding pool not found for this organization.');
    }
    if (pool.status === 'closed') {
        throw new Error('Cannot deposit funds into a closed pool.');
    }

    pool.totalDeposited = Number((pool.totalDeposited + numericAmount).toFixed(6));
    pool.availableBalance = Number((pool.availableBalance + numericAmount).toFixed(6));
    pool.ledger.push({
        type: 'deposit',
        amount: numericAmount,
        referenceId: txHash || actorId,
        note: `Deposited ${numericAmount} ${pool.assetType}`
    });

    await pool.save();
    return pool;
}

export async function updatePoolStatus({ poolId, orgId, status, actorId }) {
    const allowed = ['active', 'paused', 'closed'];
    if (!allowed.includes(status)) {
        throw new Error(`Invalid pool status. Allowed: ${allowed.join(', ')}`);
    }

    const pool = await FundingPool.findOne({ poolId, orgId });
    if (!pool) {
        throw new Error('Funding pool not found.');
    }
    if (status === 'closed' && pool.reservedBalance > 0) {
        throw new Error('Cannot close pool while payouts are still reserved.');
    }

    pool.status = status;
    pool.ledger.push({
        type: 'status_change',
        amount: 0,
        referenceId: actorId,
        note: `Pool status changed to ${status}`
    });

    await pool.save();
    return pool;
}

export async function getOrgPools(orgId) {
    const pools = await FundingPool.find({ orgId }).sort({ createdAt: -1 });
    const summary = pools.reduce((acc, p) => {
        acc.totalDeposited += p.totalDeposited;
        acc.availableBalance += p.availableBalance;
        acc.reservedBalance += p.reservedBalance;
        acc.disbursedBalance += p.disbursedBalance;
        return acc;
    }, { totalDeposited: 0, availableBalance: 0, reservedBalance: 0, disbursedBalance: 0 });

    return { summary, pools };
}

/**
 * Reserve funds from an active pool prior to payout execution
 */
export async function reservePoolFunds({ poolId, orgId, amount, referenceId }) {
    const numericAmount = Number(amount);
    const pool = await FundingPool.findOne({ poolId, orgId });

    if (!pool) throw new Error('Funding pool not found.');
    if (pool.status !== 'active') throw new Error(`Funding pool is ${pool.status} and cannot fund payouts.`);
    if (pool.availableBalance < numericAmount) {
        throw new Error(`Insufficient pool balance: available ${pool.availableBalance}, required ${numericAmount}.`);
    }

    pool.availableBalance = Number((pool.availableBalance - numericAmount).toFixed(6));
    pool.reservedBalance = Number((pool.reservedBalance + numericAmount).toFixed(6));
    pool.ledger.push({
        type: 'reserve',
        amount: numericAmount,
        referenceId,
        note: `Reserved ${numericAmount} ${pool.assetType} for payout`
    });

    await pool.save();
    return pool;
}

/**
 * Finalize disbursement after blockchain payout succeeds, or release back on failure
 */
export async function settlePoolReservation({ poolId, orgId, amount, referenceId, success }) {
    const numericAmount = Number(amount);
    const pool = await FundingPool.findOne({ poolId, orgId });
    if (!pool) throw new Error('Funding pool not found.');

    pool.reservedBalance = Math.max(0, Number((pool.reservedBalance - numericAmount).toFixed(6)));

    if (success) {
        pool.disbursedBalance = Number((pool.disbursedBalance + numericAmount).toFixed(6));
        pool.ledger.push({
            type: 'disburse',
            amount: numericAmount,
            referenceId,
            note: `Disbursed ${numericAmount} ${pool.assetType}`
        });
    } else {
        pool.availableBalance = Number((pool.availableBalance + numericAmount).toFixed(6));
        pool.ledger.push({
            type: 'release',
            amount: numericAmount,
            referenceId,
            note: `Released ${numericAmount} ${pool.assetType} after failed payout`
        });
    }

    await pool.save();
    return pool;
}