import { randomUUID } from 'node:crypto';
import WebhookPRClaim from '../models/WebhookPRClaim.js';

export const PRE_SUBMISSION_LEASE_MS = 5 * 60 * 1000;
export const SUBMISSION_LEASE_MS = 30 * 60 * 1000;
const PR_IDENTITY_INDEX = { organizationId: 1, repositoryFullName: 1, pullRequestNumber: 1 };

let indexInitialization;

export function ensureWebhookPRClaimIndexes() {
  if (!indexInitialization) {
    indexInitialization = WebhookPRClaim.collection.createIndex(PR_IDENTITY_INDEX, {
      unique: true,
      name: 'webhook_pr_claim_identity_unique'
    }).catch(error => {
      indexInitialization = undefined;
      throw error;
    });
  }
  return indexInitialization;
}

export class WebhookPRClaimOwnershipError extends Error {
  constructor() {
    super('Webhook PR claim is no longer owned by this request.');
    this.name = 'WebhookPRClaimOwnershipError';
    this.code = 'WEBHOOK_PR_CLAIM_NOT_OWNED';
  }
}

function identityFilter({ organizationId, repositoryFullName, pullRequestNumber }) {
  return { organizationId, repositoryFullName, pullRequestNumber };
}

function claimResult(claim) {
  return { _id: claim._id, ownerToken: claim.ownerToken, status: claim.status, stage: claim.stage };
}

function duplicateResult(claim) {
  return { kind: 'duplicate', status: claim.status, stage: claim.stage };
}

async function inspectExisting(filter, now, retry = 0) {
  const existing = await WebhookPRClaim.findOne(filter).lean();
  if (!existing) return null;

  if (existing.status === 'processed' || existing.status === 'indeterminate') {
    return duplicateResult(existing);
  }

  const ownerToken = randomUUID();
  const leaseExpiresAt = new Date(now.getTime() + PRE_SUBMISSION_LEASE_MS);

  if (existing.status === 'retryable' || (
    existing.status === 'processing' && existing.stage === 'pre_submission' &&
    existing.leaseExpiresAt && existing.leaseExpiresAt <= now
  )) {
    const allowed = existing.status === 'retryable'
      ? { _id: existing._id, status: 'retryable' }
      : {
          _id: existing._id,
          status: 'processing',
          stage: 'pre_submission',
          leaseExpiresAt: { $lte: now }
        };
    const acquired = await WebhookPRClaim.findOneAndUpdate(allowed, {
      $set: { status: 'processing', stage: 'pre_submission', ownerToken, leaseExpiresAt, lastErrorCode: null },
      $inc: { attempts: 1 }
    }, { new: true });
    if (acquired) return { kind: 'acquired', claim: claimResult(acquired) };
    if (retry < 2) return inspectExisting(filter, new Date(), retry + 1);
    return duplicateResult(existing);
  }

  if (existing.status === 'processing' && existing.stage === 'submitting' &&
      existing.leaseExpiresAt && existing.leaseExpiresAt <= now) {
    const indeterminate = await WebhookPRClaim.findOneAndUpdate({
      _id: existing._id,
      status: 'processing',
      stage: 'submitting',
      leaseExpiresAt: { $lte: now }
    }, {
      $set: { status: 'indeterminate', leaseExpiresAt: null, lastErrorCode: 'SUBMISSION_OUTCOME_UNKNOWN' }
    }, { new: true });
    if (indeterminate) return duplicateResult(indeterminate);
    if (retry < 2) return inspectExisting(filter, new Date(), retry + 1);
  }

  if (existing.status === 'processing' && existing.stage === 'effects_started' &&
      existing.leaseExpiresAt && existing.leaseExpiresAt <= now) {
    const indeterminate = await WebhookPRClaim.findOneAndUpdate({
      _id: existing._id,
      status: 'processing',
      stage: 'effects_started',
      leaseExpiresAt: { $lte: now }
    }, {
      $set: { status: 'indeterminate', leaseExpiresAt: null, lastErrorCode: 'PROCESSING_OUTCOME_UNKNOWN' }
    }, { new: true });
    if (indeterminate) return duplicateResult(indeterminate);
    if (retry < 2) return inspectExisting(filter, new Date(), retry + 1);
  }

  return duplicateResult(existing);
}

export async function acquireWebhookPRClaim(identity, { now = new Date() } = {}) {
  await ensureWebhookPRClaimIndexes();
  const ownerToken = randomUUID();
  try {
    const claim = await WebhookPRClaim.create({
      ...identity,
      status: 'processing',
      stage: 'pre_submission',
      ownerToken,
      leaseExpiresAt: new Date(now.getTime() + PRE_SUBMISSION_LEASE_MS),
      attempts: 1
    });
    return { kind: 'acquired', claim: claimResult(claim) };
  } catch (error) {
    if (error?.code !== 11000) throw error;
    const existing = await inspectExisting(identityFilter(identity), now);
    if (existing) return existing;
    throw error;
  }
}

async function updateOwnedClaim(claim, filter, update) {
  const updated = await WebhookPRClaim.findOneAndUpdate({
    _id: claim._id,
    ownerToken: claim.ownerToken,
    status: 'processing',
    ...filter
  }, update, { new: true });
  if (!updated) throw new WebhookPRClaimOwnershipError();
  return claimResult(updated);
}

export async function assertWebhookPRClaimOwner(claim, now = new Date()) {
  const owned = await WebhookPRClaim.exists({
    _id: claim._id,
    ownerToken: claim.ownerToken,
    status: 'processing',
    leaseExpiresAt: { $gt: now }
  });
  if (!owned) throw new WebhookPRClaimOwnershipError();
}

export async function markWebhookPRClaimSubmitting(claim, now = new Date()) {
  return updateOwnedClaim(claim, {
    stage: { $in: ['pre_submission', 'effects_started'] },
    leaseExpiresAt: { $gt: now }
  }, {
    $set: {
      stage: 'submitting',
      leaseExpiresAt: new Date(now.getTime() + SUBMISSION_LEASE_MS),
      lastErrorCode: null
    }
  });
}

export async function markWebhookPRClaimEffectsStarted(claim, now = new Date()) {
  return updateOwnedClaim(claim, {
    stage: 'pre_submission',
    leaseExpiresAt: { $gt: now }
  }, {
    $set: {
      stage: 'effects_started',
      leaseExpiresAt: new Date(now.getTime() + PRE_SUBMISSION_LEASE_MS)
    }
  });
}

export async function markWebhookPRClaimRetryable(claim, errorCode) {
  return updateOwnedClaim(claim, {}, {
    $set: {
      status: 'retryable',
      stage: 'pre_submission',
      ownerToken: null,
      leaseExpiresAt: null,
      lastErrorCode: errorCode
    }
  });
}

export async function markWebhookPRClaimIndeterminate(claim, errorCode = 'SUBMISSION_OUTCOME_UNKNOWN') {
  return updateOwnedClaim(claim, { stage: { $in: ['effects_started', 'submitting'] } }, {
    $set: { status: 'indeterminate', leaseExpiresAt: null, lastErrorCode: errorCode }
  });
}

export async function markWebhookPRClaimProcessed(claim) {
  const updated = await WebhookPRClaim.findOneAndUpdate({
    _id: claim._id,
    ownerToken: claim.ownerToken,
    status: { $in: ['processing', 'indeterminate'] }
  }, {
    $set: { status: 'processed', stage: 'complete', leaseExpiresAt: null, lastErrorCode: null }
  }, { new: true });
  if (!updated) throw new WebhookPRClaimOwnershipError();
  return claimResult(updated);
}

export function startWebhookPRClaimHeartbeat(getClaim) {
  let stopped = false;
  let running = false;
  const timer = setInterval(async () => {
    if (stopped || running) return;
    const claim = getClaim();
    if (!claim || claim.status !== 'processing') return;
    running = true;
    const now = new Date();
    const leaseMs = claim.stage === 'submitting' ? SUBMISSION_LEASE_MS : PRE_SUBMISSION_LEASE_MS;
    try {
      await WebhookPRClaim.updateOne({
        _id: claim._id,
        ownerToken: claim.ownerToken,
        status: 'processing',
        leaseExpiresAt: { $gt: now }
      }, { $set: { leaseExpiresAt: new Date(now.getTime() + leaseMs) } });
    } catch {
      // The claim is revalidated atomically before a payout transition. A failed
      // heartbeat therefore cannot authorize a stale owner to submit a payout.
    } finally {
      running = false;
    }
  }, PRE_SUBMISSION_LEASE_MS / 3);
  timer.unref?.();
  return () => {
    stopped = true;
    clearInterval(timer);
  };
}
