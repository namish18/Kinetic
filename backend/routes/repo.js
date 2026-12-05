import express from 'express';
import jwt from 'jsonwebtoken';
import User from '../models/User.js';
import Payout from '../models/Payout.js';
import { proposePayout } from '../services/flowService.js';
import { reassessContributionScores } from './revertDetector.js';
import { computeOrgContributors } from '../services/contributionService.js';
import { calculateEvidenceQualityScore } from './qualityEvaluator.js';
import {
    createFundingPool,
    depositToPool,
    updatePoolStatus,
    getOrgPools,
    reservePoolFunds,
    settlePoolReservation
} from '../services/fundingPoolService.js';
import {
    indexOrganizationRepositories,
    getOrgIndexedContributions
} from '../services/multiRepoIndexer.js';
const router = express.Router();

function authenticateToken(req, res, next) {
    const auth = req.headers['authorization'];
    const token = auth && auth.split(' ')[1];
    if (!token) return res.status(401).json({ error: 'Access token required' });

    try {
        req.user = jwt.verify(token, process.env.JWT_SECRET);
        next();
    } catch {
        res.status(403).json({ error: 'Invalid or expired token' });
    }
}
// Apply revert & invalidation detection before computing final contributor score
const reassessedPRs = reassessContributionScores(contributorPRs);

const totalScore = reassessedPRs.reduce(
    (sum, pr) => sum + (pr.adjustedScore ?? pr.score ?? 0),
    0
);
// Replace default quality score and hardcoded merge bonus with evidence-based evaluation
const qualityEvaluation = calculateEvidenceQualityScore({
    checks: pr.checks,
    ciStatus: pr.ciStatus,
    files: pr.files,
    coverageDelta: pr.coverageDelta,
    reviews: pr.reviews,
    reviewComments: pr.reviewComments,
    lintPassed: pr.lintPassed,
    patch: pr.patch,
    postMergeBugs: pr.postMergeBugs,
    linkedHotfixes: pr.linkedHotfixes,
    wasReverted: pr.wasReverted
});

const qualityScore = qualityEvaluation.qualityScore;
/**
 * GET /api/org/all
 * Public endpoint to get all repositories across the platform.
 */
router.get('/all', async (req, res) => {
    try {
        const users = await User.find({ "repositories.0": { "$exists": true } });
        const allRepos = [];
        users.forEach(u => {
            u.repositories.forEach(r => {
                allRepos.push({
                    name: r.name,
                    owner: u.github,
                    ownerAvatar: u.avatarUrl || `https://github.com/${u.github}.png`,
                    weights: r.weights,
                    totalPool: 1000 + (r.name.length * 50), // Semi-stable pool
                    activePRs: 5 + (r.name.length % 5)
                });
            });
        });
        res.json({ success: true, repositories: allRepos });
    } catch (error) {
        res.status(500).json({ error: 'Server error', message: error.message });
    }
});

/**
 * GET /api/org/contributors
 * Get real contributors for the repositories of the current organization.
 */
router.get('/contributors', authenticateToken, async (req, res) => {
    try {
        const { contributors, recentEvents } = await computeOrgContributors(req.user.id, process.env.GITHUB_PAT);
        res.json({ success: true, contributors, recentEvents });
    } catch (error) {
        res.status(500).json({ error: 'Server error', message: error.message });
    }
});

/**
 * GET /api/org/info
 * Get current user's repositories
 */
router.get('/info', authenticateToken, async (req, res) => {
    try {
        const user = await User.findById(req.user.id);
        res.json({ success: true, repositories: user.repositories || [] });
    } catch (error) {
        res.status(500).json({ error: 'Server error', message: error.message });
    }
});

/**
 * Normalize a repo identifier to "owner/repo" format.
 * Accepts full GitHub URLs, github.com/owner/repo, or plain owner/repo.
 */
function normalizeRepoName(input) {
    let cleaned = input.trim();
    cleaned = cleaned.replace(/^https?:\/\//i, '');   // remove https:// or http://
    cleaned = cleaned.replace(/^github\.com\//i, ''); // remove github.com/
    cleaned = cleaned.replace(/\.git$/i, '');          // remove trailing .git
    cleaned = cleaned.replace(/\/+$/, '');             // remove trailing slashes
    const parts = cleaned.split('/').filter(Boolean);
    if (parts.length < 2) return cleaned; // can't normalize, return as-is
    return `${parts[0]}/${parts[1]}`;
}

/**
 * POST /api/org/repositories
 */
router.post('/repositories', authenticateToken, async (req, res) => {
    try {
        const { repository } = req.body;
        if (!repository) return res.status(400).json({ error: 'Repository name required' });

        const repoName = normalizeRepoName(repository); // always store as owner/repo

        const user = await User.findById(req.user.id);
        const exists = user.repositories.find(r => r.name === repoName);
        if (!exists) {
            user.repositories.push({
                name: repoName,
                targetBranches: ['main'],
                weights: { impact: 0.2, complexity: 0.2, quality: 0.2, review: 0.2, priority: 0.2 }
            });
            await user.save();
        }
        res.json({ success: true, repositories: user.repositories });
    } catch (error) {
        res.status(500).json({ error: 'Server error', message: error.message });
    }
});

/**
 * GET /api/org/repositories/:repoId/branches
 * Fetch all branches for a repository from GitHub API
 */
router.get('/repositories/:repoId/branches', authenticateToken, async (req, res) => {
    try {
        const repoName = normalizeRepoName(decodeURIComponent(req.params.repoId));
        const pat = process.env.GITHUB_PAT;

        const headers = { 'Accept': 'application/vnd.github+json', 'User-Agent': 'Kinetic-App' };
        if (pat) headers['Authorization'] = `Bearer ${pat}`;

        let allBranches = [];
        let page = 1;
        while (true) {
            const ghRes = await fetch(
                `https://api.github.com/repos/${repoName}/branches?per_page=100&page=${page}`,
                { headers }
            );
            if (!ghRes.ok) {
                const err = await ghRes.json().catch(() => ({}));
                return res.status(ghRes.status).json({ error: err.message || 'GitHub API error' });
            }
            const data = await ghRes.json();
            if (!Array.isArray(data) || data.length === 0) break;
            allBranches = allBranches.concat(data.map(b => b.name));
            if (data.length < 100) break;
            page++;
        }

        res.json({ success: true, branches: allBranches });
    } catch (error) {
        res.status(500).json({ error: 'Server error', message: error.message });
    }
});

/**
 * PUT /api/org/repositories/:repoId/branches
 */
router.put('/repositories/:repoId/branches', authenticateToken, async (req, res) => {
    try {
        const repoName = normalizeRepoName(decodeURIComponent(req.params.repoId));
        const { targetBranches } = req.body;

        const user = await User.findById(req.user.id);
        const repo = user.repositories.find(r => r.name === repoName);
        if (!repo) return res.status(404).json({ error: 'Repository not found' });

        repo.targetBranches = targetBranches;
        await user.save();
        res.json({ success: true, repositories: user.repositories });
    } catch (error) {
        res.status(500).json({ error: 'Server error', message: error.message });
    }
});

/**
 * PUT /api/org/repositories/:repoId/config
 * Update multiple repo settings at once
 */
router.put('/repositories/:repoId/config', authenticateToken, async (req, res) => {
    try {
        const repoName = decodeURIComponent(req.params.repoId);
        const { targetBranches, weights, bountyPool } = req.body;

        const user = await User.findById(req.user.id);
        const repo = user.repositories.find(r => r.name === repoName);
        if (!repo) return res.status(404).json({ error: 'Repository not found' });

        if (targetBranches) repo.targetBranches = targetBranches;
        if (weights) {
            repo.weights = {
                impact: weights.impact ?? repo.weights.impact,
                complexity: weights.complexity ?? repo.weights.complexity,
                quality: weights.quality ?? repo.weights.quality,
                review: weights.review ?? repo.weights.review,
                priority: weights.priority ?? repo.weights.priority
            };
        }
        if (typeof bountyPool === 'number') repo.bountyPool = bountyPool;

        await user.save();
        res.json({ success: true, repositories: user.repositories });
    } catch (error) {
        res.status(500).json({ error: 'Server error', message: error.message });
    }
});

// ============================================================================
// ORGANIZATION FUNDING POOL MANAGEMENT ROUTES
// ============================================================================

/**
 * POST /api/org/pools
 * Create a new organization funding pool
 */
router.post('/pools', authenticateToken, async (req, res) => {
    try {
        if (req.user.role && req.user.role !== 'organization') {
            return res.status(403).json({ error: 'Only organization administrators can create funding pools.' });
        }

        const { name, description, assetType } = req.body;
        const pool = await createFundingPool({
            orgId: req.user.id,
            name,
            description,
            assetType,
            createdBy: req.user.id
        });

        res.status(201).json({ success: true, pool });
    } catch (error) {
        res.status(400).json({ error: error.message });
    }
});

/**
 * POST /api/org/pools/:poolId/deposit
 * Deposit funds into an organization funding pool
 */
router.post('/pools/:poolId/deposit', authenticateToken, async (req, res) => {
    try {
        if (req.user.role && req.user.role !== 'organization') {
            return res.status(403).json({ error: 'Only organization administrators can deposit funds.' });
        }

        const { amount, txHash } = req.body;
        const pool = await depositToPool({
            poolId: req.params.poolId,
            orgId: req.user.id,
            amount,
            txHash,
            actorId: req.user.id
        });

        res.json({ success: true, pool });
    } catch (error) {
        res.status(400).json({ error: error.message });
    }
});

/**
 * GET /api/org/pools
 * List all funding pools and aggregated treasury balances for the organization
 */
router.get('/pools', authenticateToken, async (req, res) => {
    try {
        const data = await getOrgPools(req.user.id);
        res.json({ success: true, ...data });
    } catch (error) {
        res.status(500).json({ error: 'Server error', message: error.message });
    }
});

/**
 * PATCH /api/org/pools/:poolId
 * Update funding pool lifecycle status (active | paused | closed)
 */
router.patch('/pools/:poolId', authenticateToken, async (req, res) => {
    try {
        if (req.user.role && req.user.role !== 'organization') {
            return res.status(403).json({ error: 'Unauthorized: Only organization administrators can manage pools.' });
        }

        const { status } = req.body;
        const pool = await updatePoolStatus({
            poolId: req.params.poolId,
            orgId: req.user.id,
            status,
            actorId: req.user.id
        });

        res.json({ success: true, pool });
    } catch (error) {
        res.status(400).json({ error: error.message });
    }
});
/**
 * POST /api/org/repositories/index
 * Trigger centralized multi-repository contribution indexing across all registered repos
 */
router.post('/repositories/index', authenticateToken, async (req, res) => {
    try {
        const summary = await indexOrganizationRepositories(req.user.id, process.env.GITHUB_PAT);
        res.json({ success: true, summary });
    } catch (error) {
        res.status(500).json({ error: 'Multi-repo indexing failed', message: error.message });
    }
});

/**
 * GET /api/org/contributions/indexed
 * Fetch indexed contributions across all registered repositories (supports ?repoId= & ?contributor=)
 */
router.get('/contributions/indexed', authenticateToken, async (req, res) => {
    try {
        const { repoId, contributor } = req.query;
        const contributions = await getOrgIndexedContributions(req.user.id, {
            repoId,
            contributorUsername: contributor
        });
        res.json({ success: true, count: contributions.length, contributions });
    } catch (error) {
        res.status(500).json({ error: 'Server error', message: error.message });
    }
});
// ============================================================================
// PAYOUT EXECUTION ROUTE (IDEMPOTENT + FUNDING POOL BACKED)
// ============================================================================

/**
 * POST /api/org/payout/execute
 * Propose payouts on Flow blockchain with idempotency guard and funding pool accounting
 */
router.post('/payout/execute', authenticateToken, async (req, res) => {
    try {
        const { epochId = 'epoch-default', poolId } = req.body;
        const { contributors } = await computeOrgContributors(req.user.id, process.env.GITHUB_PAT);

        if (!contributors || contributors.length === 0) {
            return res.status(400).json({ error: 'No contributors found to payout.' });
        }

        const results = [];

        for (const c of contributors) {
            const amount = c.totalScore * 5; // 5 FLOW per pt
            if (amount <= 0) continue;

            const contributionId = `${c.username}_${c.prId || c.totalScore}`;

            // 1. Idempotency check
            const existingPayout = await Payout.findOne({
                contributionId,
                epochId,
                status: { $in: ['success', 'pending_wallet'] }
            });

            if (existingPayout) {
                console.log(`Repo Payout: Idempotency triggered for ${c.username} (${contributionId}) in epoch ${epochId}`);
                results.push({
                    username: c.username,
                    amount: existingPayout.amount,
                    status: 'already_processed',
                    message: 'Payout already processed for this contribution and epoch.',
                    txResult: existingPayout.txResult
                });
                continue;
            }

            const userDoc = await User.findOne({ github: c.username });

            // 2. Check linked wallet
            if (!userDoc?.wallet) {
                console.log(`Repo Payout: Contributor ${c.username} has no linked wallet. Setting status to pending.`);
                await Payout.create({
                    contributionId,
                    epochId,
                    username: c.username,
                    wallet: 'unlinked',
                    amount,
                    status: 'pending_wallet'
                });
                results.push({
                    username: c.username,
                    amount,
                    status: 'pending_wallet',
                    message: 'Contributor wallet is not linked. Payout marked as pending.'
                });
                continue;
            }

            // 3. Reserve funds from funding pool if poolId is provided
            if (poolId) {
                try {
                    await reservePoolFunds({
                        poolId,
                        orgId: req.user.id,
                        amount,
                        referenceId: contributionId
                    });
                } catch (poolError) {
                    results.push({
                        username: c.username,
                        amount,
                        status: 'pool_insufficient',
                        message: poolError.message
                    });
                    continue;
                }
            }

            // 4. Propose transaction on Flow blockchain
            const txResult = await proposePayout(userDoc.wallet, amount);
            const isSuccess = Boolean(txResult && txResult.success);

            // 5. Settle or release pool reservation
            if (poolId) {
                await settlePoolReservation({
                    poolId,
                    orgId: req.user.id,
                    amount,
                    referenceId: contributionId,
                    success: isSuccess
                });
            }

            if (isSuccess) {
                await Payout.create({
                    contributionId,
                    epochId,
                    username: c.username,
                    wallet: userDoc.wallet,
                    amount,
                    status: 'success',
                    txResult
                });

                results.push({
                    username: c.username,
                    amount,
                    status: 'success',
                    txResult
                });
            } else {
                results.push({
                    username: c.username,
                    amount,
                    status: 'failed',
                    message: txResult?.error || 'Blockchain transaction failed. Can be retried.',
                    txResult
                });
            }
        }

        res.json({ success: true, results });
    } catch (error) {
        res.status(500).json({ error: 'Server error', message: error.message });
    }
});

export default router;