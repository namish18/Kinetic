import express from 'express';
import { logger as moduleLogger } from '../config/logger.js';
import User from '../models/User.js';
import { extractPRMetrics, calculatePRScore, getContributorReputation } from '../services/contributionService.js';
import { proposePayout } from '../services/flowService.js';
import { verifyWebhookSignature } from '../middleware/verifyWebhookSignature.js';
import { claimWebhookDelivery } from '../middleware/claimWebhookDelivery.js';
import { checkProofOfBuild, commitsForEvent } from '../services/proofOfBuild.js';

const router = express.Router();

/**
 * POST /api/webhook/github
 * Listens for GitHub webhook events and verifies HMAC-SHA256 signature.
 * The moment a new PR gets merged to the target branch, the payout will be calculated.
 */
router.post('/github', verifyWebhookSignature, claimWebhookDelivery, async (req, res) => {
  // Fall back to a module logger so a handler invoked without the
  // request-context middleware still logs rather than throwing (SEC-11).
  const log = req.log || moduleLogger;
  try {
    const event = req.headers['x-github-event'];

    // We only care about pull requests
    if (event !== 'pull_request') {
      return res.status(200).send('Not a pull request event');
    }

    const payload = req.body;

    // Only trigger payout logic when PR is closed and actually merged
    if (payload.action === 'closed' && payload.pull_request?.merged === true) {
      const repoFullName = payload.repository.full_name; // e.g. "owner/repo"
      const targetBranch = payload.pull_request.base.ref; // e.g. "main"
      const contributorUsername = payload.pull_request.user.login;

      // Bind the contribution identity once; it repeats on every line below.
      const deliveryLog = log.child({ repo: repoFullName, branch: targetBranch, contributor: contributorUsername });
      deliveryLog.info('merged pull request received', {
        pr: payload.pull_request.number,
        deliveryId: req.get('x-github-delivery'),
      });

      // Find an organization that tracks this repository
      const orgUser = await User.findOne({
        role: 'organization',
        'repositories.name': repoFullName
      });

      if (!orgUser) {
        deliveryLog.warn('repository is not tracked by any organization');
        return res.status(200).send('Repository not tracked');
      }

      // Get the specific repository config
      const repoConfig = orgUser.repositories.find(r => r.name === repoFullName);

      // Verify if target branch is tracked
      if (!repoConfig.targetBranches.includes(targetBranch)) {
        deliveryLog.warn('merged to a branch that is not a payout target');
        return res.status(200).send('Merged to untracked branch');
      }

      // A contribution is scored and paid only if CI passed on its own commit.
      const proofOfBuild = await checkProofOfBuild({
        repo: repoFullName,
        commits: commitsForEvent({
          headSha: payload.pull_request.head?.sha,
          mergeCommitSha: payload.pull_request.merge_commit_sha
        }),
        token: process.env.GITHUB_PAT
      });

      if (proofOfBuild.status !== 'verified') {
        deliveryLog.warn('contribution not scored: proof of build missing', {
          proofOfBuildStatus: proofOfBuild.status,
          reason: proofOfBuild.reason,
        });
        return res.status(200).json({
          success: true,
          message: 'Not scored: no Proof-of-Build for this contribution',
          score: 0,
          payout: 0,
          contributor: contributorUsername,
          flowStatus: 'skipped',
          transactionId: null,
          proofOfBuild
        });
      }

      deliveryLog.info('target branch matched, scoring contribution');

      // Calculate payout based on true PR dimensions
      const prMetrics = extractPRMetrics(payload.pull_request);

      // Retrieve contributor reputation from DB or compute from historical evidence (MSTS-03)
      const contributorUser = await User.findOne({ github: contributorUsername });
      let contributorReputation = 0;

      if (contributorUser && typeof contributorUser.reputation === 'number' && contributorUser.reputation > 0) {
        contributorReputation = contributorUser.reputation;
      } else {
        const repResult = await getContributorReputation(
          contributorUsername,
          process.env.GITHUB_PAT,
          repoConfig.reputationWeights
        );
        contributorReputation = repResult.reputation;

        if (contributorUser) {
          contributorUser.reputation = contributorReputation;
          contributorUser.reputationEvidence = repResult.evidence;
          await contributorUser.save().catch(e => deliveryLog.warn('contributor reputation save failed', { error: e }));
        }
      }

      // Execute the explicit algorithm from contribution_algo.md with historical reputation
      const result = calculatePRScore(prMetrics, repoConfig.weights, {
        reputation: contributorReputation
      });

      // result.score is in [0, ~1.5] range; map to 0-100 display score
      const finalScore = result.score ? Math.round(result.score * 100) : 0;

      // Payout: 1 point = 0.1 FLOW (max ~15 FLOW per PR, capped at 10 FLOW)
      const FLOW_PER_POINT = 0.1;
      const MAX_FLOW_PER_PR = 10.0;
      const estPayoutFlow = Math.min(MAX_FLOW_PER_PR, Math.round(result.score * FLOW_PER_POINT * 1000) / 1000);

      deliveryLog.info('contribution scored', {
        score: finalScore,
        reputation: contributorReputation,
        estimatedPayoutFlow: estPayoutFlow,
      });

      let flowTxStatus = "skipped";
      let flowTxId = null;

      if (estPayoutFlow > 0 && contributorUser?.wallet) {
        deliveryLog.info('proposing payout', { walletLinked: Boolean(contributorUser.wallet) });
        const txResult = await proposePayout(contributorUser.wallet, estPayoutFlow);

        if (txResult.success) {
          flowTxStatus = "success";
          flowTxId = txResult.transactionId;
          deliveryLog.info('payout proposed', { txId: flowTxId });
        } else {
          flowTxStatus = "failed";
          deliveryLog.error('payout proposal failed', { error: txResult.error });
        }
      } else {
        deliveryLog.warn('payout skipped', {
          reason: 'no tokens or wallet not linked',
        });
      }

      return res.status(200).json({
        success: true,
        message: 'Payout calculated and processed',
        score: finalScore,
        payout: estPayoutFlow,
        contributor: contributorUsername,
        flowStatus: flowTxStatus,
        transactionId: flowTxId,
        proofOfBuild
      });
    }

    res.status(200).send('Event unhandled but acknowledged');
  } catch (error) {
    log.error('webhook handler failed', { error });
    res.status(500).json({ error: 'Webhook processing failed' });
  }
});

export default router;
