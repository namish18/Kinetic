import express from 'express';
import { logger } from '../services/logger.js';
import User from '../models/User.js';
import { extractPRMetrics, calculatePRScore, getContributorReputation } from '../services/contributionService.js';
import { proposePayout } from '../services/flowService.js';
import { verifyWebhookSignature } from '../middleware/verifyWebhookSignature.js';
import { claimWebhookDelivery } from '../middleware/claimWebhookDelivery.js';
import { checkProofOfBuild, commitsForEvent } from '../services/proofOfBuild.js';

export function createWebhookRouter({
  users = User,
  verifyProof = checkProofOfBuild,
  getReputation = getContributorReputation,
  submitPayout = proposePayout,
} = {}) {
  const router = express.Router();

  /**
   * POST /api/webhook/github
   * Listens for GitHub webhook events and verifies HMAC-SHA256 signature.
   * The moment a new PR gets merged to the target branch, the payout will be calculated.
   */
  router.post('/github', verifyWebhookSignature, claimWebhookDelivery, async (req, res) => {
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

        const prNumber = payload.pull_request.number;
        logger.info('webhook.pull_request.merged', { prNumber });

        // Find an organization that tracks this repository
        const orgUser = await users.findOne({
          role: 'organization',
          'repositories.name': repoFullName
        });

        if (!orgUser) {
          logger.info('webhook.repository.untracked', { prNumber });
          return res.status(200).send('Repository not tracked');
        }

        // Get the specific repository config
        const repoConfig = orgUser.repositories.find(r => r.name === repoFullName);

        // Verify if target branch is tracked
        if (!repoConfig.targetBranches.includes(targetBranch)) {
          logger.info('webhook.branch.untracked', { prNumber });
          return res.status(200).send('Merged to untracked branch');
        }

        // A contribution is scored and paid only if CI passed on its own commit.
        const proofOfBuild = await verifyProof({
          repo: repoFullName,
          commits: commitsForEvent({
            headSha: payload.pull_request.head?.sha,
            mergeCommitSha: payload.pull_request.merge_commit_sha
          }),
          token: process.env.GITHUB_PAT
        });

        if (proofOfBuild.status !== 'verified') {
          logger.warn('webhook.scoring.proof_unverified', { prNumber });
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

        logger.info('webhook.scoring.started', { prNumber });

        // Calculate payout based on true PR dimensions
        const prMetrics = extractPRMetrics(payload.pull_request);

        // Retrieve contributor reputation from DB or compute from historical evidence (MSTS-03)
        const contributorUser = await users.findOne({ github: contributorUsername });
        let contributorReputation = 0;

        if (contributorUser && typeof contributorUser.reputation === 'number' && contributorUser.reputation > 0) {
          contributorReputation = contributorUser.reputation;
        } else {
          const repResult = await getReputation(
            contributorUsername,
            process.env.GITHUB_PAT,
            repoConfig.reputationWeights
          );
          contributorReputation = repResult.reputation;

          if (contributorUser) {
            contributorUser.reputation = contributorReputation;
            contributorUser.reputationEvidence = repResult.evidence;
            await contributorUser.save().catch(() => logger.warn('webhook.scoring.reputation_write_failed', { prNumber }));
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

        logger.info('webhook.scoring.completed', { prNumber, score: finalScore, payoutAmount: estPayoutFlow });

        let flowTxStatus = "skipped";
        let flowTxId = null;

        if (estPayoutFlow > 0 && contributorUser?.wallet) {
          logger.info('webhook.payout.proposing', { prNumber });
          const txResult = await submitPayout(contributorUser.wallet, estPayoutFlow);

          if (txResult.success) {
            flowTxStatus = "success";
            flowTxId = txResult.transactionId;
            logger.info('webhook.payout.proposed', { prNumber, transactionId: flowTxId });
          } else {
            flowTxStatus = "failed";
            logger.error('webhook.payout.failed', { prNumber });
          }
        } else {
          logger.info('webhook.payout.skipped', { prNumber });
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
    } catch {
      logger.error('webhook.processing.failed');
      res.status(500).json({ error: 'Webhook processing failed' });
    }
  });
  return router;
}

export default createWebhookRouter();
