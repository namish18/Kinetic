import express from 'express';
 feat/107-funding-allocation-formula



import { authenticateToken } from '../middleware/auth.js';
import { requireRole, organizationOwnsRepository } from '../middleware/authorization.js';
import User from '../models/User.js';
import { proposePayout } from '../services/flowService.js';
import { getTreasuryBalance } from '../services/flowTreasuryService.js';
import {
    calculatePayoutAllocations,
    formatFlowUnits,
    sumConfiguredBountyPools,
    toFlowUnits,
} from '../services/payoutAllocationService.js';
import { decryptGitHubToken } from '../services/githubTokenService.js';
feat/107-funding-allocation-formula
import {
    normalizeGitHubRepository,
    verifyRepositoryAdminAccess,
} from '../services/githubRepositoryAccessService.js';
import { computeOrgContributors, DEFAULT_REPUTATION_WEIGHTS } from '../services/contributionService.js';

import { verifyRepositoryAdminAccess } from '../services/githubRepositoryAccessService.js';
import { computeOrgContributors, DEFAULT_REPUTATION_WEIGHTS } from '../services/contributionService.js';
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
import {
    DEFAULT_SCORING_WEIGHTS,
    mergeScoringWeights,
    validateScoringWeights
} from '../config/scoringWeights.js';
 feat/107-funding-allocation-formula
import {
    validateAddRepository,
    validateRepoIdParam,
    validateUpdateBranches,
    validateRepoConfig,
    sendValidationError
} from '../middleware/validate.js';

 feat/107-funding-allocation-formula
import {
    createFundingPool,
    depositToPool,
    updatePoolStatus,
    getOrgPools
} from '../services/fundingPoolService.js';
import {
    indexOrganizationRepositories,
    getOrgIndexedContributions
} from '../services/multiRepoIndexer.js';

const router = express.Router();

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
                    reputationWeights: r.reputationWeights || DEFAULT_REPUTATION_WEIGHTS,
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
router.get('/contributors', authenticateToken, requireRole('organization'), async (req, res) => {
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
router.get('/info', authenticateToken, requireRole('organization'), async (req, res) => {
    try {
        const user = await User.findById(req.user.id);
        res.json({ success: true, repositories: user.repositories || [] });
    } catch (error) {
        res.status(500).json({ error: 'Server error', message: error.message });
    }
});

/**
 * Load the authenticated organization together with its private, encrypted
 * GitHub OAuth token. Contributors must not register or configure repositories.
 */
async function loadOrganizationForRepositoryWrite(req, res) {
    const organization = await User.findById(req.user.id).select("+githubAccessTokenEncrypted");
    if (!organization) {
        res.status(404).json({ error: "Organization account not found" });
        return null;
    }
    if (organization.role !== "organization") {
        res.status(403).json({ error: "Only organization accounts can register or configure repositories" });
        return null;
    }
    return organization;
}

/**
 * Verify the current organization user's own GitHub admin permission.
 * A shared server-side GITHUB_PAT is deliberately not used for this check.
 */
async function requireRepositoryAdminAccess(organization, repository, res) {
    if (!process.env.GITHUB_TOKEN_ENCRYPTION_KEY) {
        res.status(503).json({
            error: "Repository ownership verification is not configured on this server",
            code: "github_token_encryption_not_configured",
        });
        return false;
    }

    if (!organization.githubAccessTokenEncrypted) {
        res.status(428).json({
            error: "Reconnect GitHub to grant repository access before registering or configuring repositories",
            code: "github_reauthorization_required",
        });
        return false;
    }

    let accessToken;
    try {
        accessToken = decryptGitHubToken(organization.githubAccessTokenEncrypted);
    } catch (error) {
        console.error("Unable to decrypt organization GitHub token:", error.message);
        res.status(503).json({
            error: "Stored GitHub authorization is unavailable. Reconnect GitHub after the server encryption key is configured.",
            code: "github_authorization_unavailable",
        });
        return false;
    }

    const verification = await verifyRepositoryAdminAccess(repository, accessToken);
    if (!verification.authorized) {
        if (verification.retryAfter) res.set("Retry-After", verification.retryAfter);
        res.status(verification.status).json({
            error: verification.message,
            code: verification.code,
            repository: verification.repository,
        });
        return false;
    }

    return true;
}

/**
 * POST /api/org/repositories
 */
router.post('/repositories', authenticateToken, requireRole('organization'), validateAddRepository, async (req, res) => {
    try {
        const repoName = req.normalizedRepo; // validated & normalized "owner/repo"

        const user = await loadOrganizationForRepositoryWrite(req, res);
        if (!user) return;

        if (!(await requireRepositoryAdminAccess(user, repoName, res))) return;

        const exists = user.repositories.find(r => r.name.toLowerCase() === repoName.toLowerCase());
        if (!exists) {
            user.repositories.push({
                name: repoName,
                targetBranches: ['main'],
                weights: { ...DEFAULT_SCORING_WEIGHTS },
                reputationWeights: DEFAULT_REPUTATION_WEIGHTS
            });
            await user.save();
        }
        res.json({ success: true, repositories: user.repositories });
    } catch (error) {
        res.status(500).json({ error: 'Server error', message: error.message });
    }
});

/**
 * POST /api/org/repositories/index
 * Trigger centralized multi-repository contribution indexing across all registered repos.
 * NOTE: declared before any "/repositories/:repoId/..." route so "index" is never read as a repoId.
 */
router.post('/repositories/index', authenticateToken, requireRole('organization'), async (req, res) => {
    try {
        const summary = await indexOrganizationRepositories(req.user.id, process.env.GITHUB_PAT);
        res.json({ success: true, summary });
    } catch (error) {
        res.status(500).json({ error: 'Multi-repo indexing failed', message: error.message });
    }
});

/**
 * GET /api/org/repositories/:repoId/branches
 * Fetch all branches for a repository from GitHub API
 */
router.get('/repositories/:repoId/branches', authenticateToken, requireRole('organization'), validateRepoIdParam('repoId'), async (req, res) => {
    try {
        const repoName = req.normalizedRepoId;
        const organization = await User.findById(req.user.id).select('repositories');
        if (!organization) return res.status(404).json({ error: 'Organization account not found' });
        if (!organizationOwnsRepository(organization, repoName)) {
            return res.status(404).json({ error: 'Repository not found' });
        }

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
router.put('/repositories/:repoId/branches', authenticateToken, requireRole('organization'), validateRepoIdParam('repoId'), validateUpdateBranches, async (req, res) => {
    try {
        const repoName = req.normalizedRepoId;
        const { targetBranches } = req.body;
        if (!Array.isArray(targetBranches) || targetBranches.some(branch => typeof branch !== "string" || !branch.trim())) {
            return res.status(400).json({ error: "targetBranches must be an array of non-empty branch names" });
        }

        const user = await loadOrganizationForRepositoryWrite(req, res);
        if (!user) return;
        const repo = user.repositories.find(r => r.name.toLowerCase() === repoName.toLowerCase());
        if (!repo) return res.status(404).json({ error: 'Repository not found' });

        if (!(await requireRepositoryAdminAccess(user, repoName, res))) return;

        repo.targetBranches = [...new Set(targetBranches.map(branch => branch.trim()))];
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
router.put('/repositories/:repoId/config', authenticateToken, requireRole('organization'), validateRepoIdParam('repoId'), validateRepoConfig, async (req, res) => {
    try {
        const repoName = req.normalizedRepoId;
        const { targetBranches, weights, bountyPool, reputationWeights } = req.body;

        const user = await loadOrganizationForRepositoryWrite(req, res);
        if (!user) return;
        const repo = user.repositories.find(r => r.name.toLowerCase() === repoName.toLowerCase());
        if (!repo) return res.status(404).json({ error: 'Repository not found' });

        if (!(await requireRepositoryAdminAccess(user, repoName, res))) return;

        if (targetBranches !== undefined) {
            if (!Array.isArray(targetBranches) || targetBranches.some(branch => typeof branch !== "string" || !branch.trim())) {
                return res.status(400).json({ error: "targetBranches must be an array of non-empty branch names" });
            }
            repo.targetBranches = [...new Set(targetBranches.map(branch => branch.trim()))];
        }

        // Validate the final merged weights before mutating the repository.
        let nextWeights = null;
        if (weights) {
            nextWeights = mergeScoringWeights(repo.weights, weights);
            const { valid, errors } = validateScoringWeights(nextWeights);
            if (!valid) return sendValidationError(res, errors);
        }

        if (nextWeights) repo.weights = nextWeights;
        if (reputationWeights) {
            repo.reputationWeights = {
                alpha: reputationWeights.alpha ?? repo.reputationWeights?.alpha ?? DEFAULT_REPUTATION_WEIGHTS.alpha,
                beta: reputationWeights.beta ?? repo.reputationWeights?.beta ?? DEFAULT_REPUTATION_WEIGHTS.beta,
                gamma: reputationWeights.gamma ?? repo.reputationWeights?.gamma ?? DEFAULT_REPUTATION_WEIGHTS.gamma,
                delta: reputationWeights.delta ?? repo.reputationWeights?.delta ?? DEFAULT_REPUTATION_WEIGHTS.delta
            };
        }
        if (typeof bountyPool === 'number') repo.bountyPool = bountyPool;

        await user.save();
        res.json({ success: true, repositories: user.repositories });
    } catch (error) {
        res.status(500).json({ error: 'Server error', message: error.message });
    }
});

feat/107-funding-allocation-formula

/**
 * GET /api/org/contributions/indexed
 * Fetch indexed contributions across all registered repositories (supports ?repoId= & ?contributor=)
 */
router.get('/contributions/indexed', authenticateToken, requireRole('organization'), async (req, res) => {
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
// ORGANIZATION FUNDING POOL MANAGEMENT ROUTES
// ============================================================================


/**
 * POST /api/org/payout/propose
 * Calculate proportional allocations against configured repository pools
 * and the live Flow treasury balance, then submit per-wallet proposals.
 */
feat/107-funding-allocation-formula
// Organization funding pool management


router.post('/pools', authenticateToken, requireRole('organization'), async (req, res) => {
    try {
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

 feat/107-funding-allocation-formula

/**
 * POST /api/org/pools/:poolId/deposit
 * Deposit funds into an organization funding pool
 */
 
router.post('/pools/:poolId/deposit', authenticateToken, requireRole('organization'), async (req, res) => {
    try {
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

feat/107-funding-allocation-formula

/**
 * GET /api/org/pools
 * List all funding pools and aggregated treasury balances for the organization
 */

router.get('/pools', authenticateToken, requireRole('organization'), async (req, res) => {
    try {
        const data = await getOrgPools(req.user.id);
        res.json({ success: true, ...data });
    } catch (error) {
        res.status(500).json({ error: 'Server error', message: error.message });
    }
});

 feat/107-funding-allocation-formula
/**
 * PATCH /api/org/pools/:poolId
 * Update funding pool lifecycle status (active | paused | closed)
 */
 
router.patch('/pools/:poolId', authenticateToken, requireRole('organization'), async (req, res) => {
    try {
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
 feat/107-funding-allocation-formula

// Multi-repository contribution indexing
router.post('/repositories/index', authenticateToken, requireRole('organization'), async (req, res) => {
    try {
        const summary = await indexOrganizationRepositories(req.user.id, process.env.GITHUB_PAT);
        res.json({ success: true, summary });
    } catch (error) {
        res.status(500).json({ error: 'Multi-repo indexing failed', message: error.message });
    }
});

router.get('/contributions/indexed', authenticateToken, requireRole('organization'), async (req, res) => {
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

router.post('/payout/propose', authenticateToken, requireRole('organization'), async (req, res) => {
    try {


// ============================================================================
// PAYOUT PROPOSAL ROUTE (ALLOCATION BASED, OPTIONALLY BACKED BY A FUNDING POOL)
// ============================================================================

/**
 * POST /api/org/payout/propose
 * Calculate proportional allocations against configured repository pools
 * and the live Flow treasury balance, then submit per-wallet proposals.
 *
 * Optional body: { poolId, epochId }
 * When poolId is given, each wallet's amount is reserved from that funding pool
 * before the Flow proposal is submitted, then settled (committed on success,
 * released on failure). Without poolId the behavior is unchanged.
 */
router.post('/payout/propose', authenticateToken, requireRole('organization'), async (req, res) => {
    try {
        const { poolId, epochId = 'epoch-default' } = req.body || {};
        const organization = await User.findById(req.user.id);
        if (!organization) return res.status(404).json({ error: "Organization account not found" });
        if (organization.role !== "organization") {
            return res.status(403).json({ error: "Only organization accounts can propose payouts" });
        }
        if (!Array.isArray(organization.repositories) || organization.repositories.length === 0) {
            return res.status(400).json({ error: "No tracked repositories have configured funding pools" });
        }

        const configuredPool = sumConfiguredBountyPools(organization.repositories);
        const configuredPoolUnits = toFlowUnits(configuredPool);
        if (configuredPoolUnits <= 0n) {
            return res.status(400).json({ error: "Configured funding pools total zero FLOW" });
        }

        const treasuryBalance = await getTreasuryBalance();
        const treasuryUnits = toFlowUnits(treasuryBalance);
        const availableUnits = configuredPoolUnits < treasuryUnits ? configuredPoolUnits : treasuryUnits;
        if (availableUnits <= 0n) {
            return res.status(409).json({
                error: "The Flow treasury has no available balance",
                configuredPool,
                treasuryBalance,
            });
        }

        const { contributors } = await computeOrgContributors(req.user.id, process.env.GITHUB_PAT);
        if (!Array.isArray(contributors) || contributors.length === 0) {
            return res.status(400).json({ error: "No eligible contributors were found" });
        }

        const allocation = calculatePayoutAllocations(contributors, formatFlowUnits(availableUnits));
        const usernames = allocation.recipientAllocations.map(item => item.username);
        const users = await User.find({ github: { $in: usernames } }).select("github wallet");
        const userByName = new Map(users.map(user => [user.github, user]));
        const missingWallets = usernames.filter(username => !userByName.get(username)?.wallet);
        if (missingWallets.length > 0) {
            return res.status(409).json({
                error: "Every allocated contributor must link a Flow wallet before proposals can be created",
                missingWallets,
                pendingAllocation: allocation.recipientAllocations,
            });
        }

        const byWallet = new Map();
        for (const item of allocation.recipientAllocations) {
            const wallet = String(userByName.get(item.username).wallet).trim().toLowerCase();
            if (!/^0x[0-9a-f]{16}$/.test(wallet)) {
                return res.status(409).json({
                    error: "A contributor has an invalid Flow wallet address",
                    username: item.username,
                });
            }
            const existing = byWallet.get(wallet) || { wallet, usernames: [], amountUnits: 0n };
            existing.usernames.push(item.username);
            existing.amountUnits += toFlowUnits(item.amount);
            byWallet.set(wallet, existing);
        }

        const results = [];
        for (const entry of byWallet.values()) {
            const amount = formatFlowUnits(entry.amountUnits);
            const referenceId = `${epochId}:${entry.wallet}`;

            // Reserve funds from the organization funding pool (only when a pool is selected).
            if (poolId) {
                try {
                    await reservePoolFunds({
                        poolId,
                        orgId: req.user.id,
                        amount: Number(amount),
                        referenceId
                    });
                } catch (poolError) {
                    results.push({
                        payoutId: null,
                        wallet: entry.wallet,
                        usernames: entry.usernames,
                        amount,
                        txResult: { success: false, error: poolError.message },
                        poolStatus: 'pool_insufficient',
                    });
                    continue;
                }
            }

            const txResult = await proposePayout(entry.wallet, Number(amount));

            // Commit the reservation on success, release it on failure.
            let poolStatus;
            if (poolId) {
                try {
                    await settlePoolReservation({
                        poolId,
                        orgId: req.user.id,
                        amount: Number(amount),
                        referenceId,
                        success: Boolean(txResult?.success)
                    });
                    poolStatus = txResult?.success ? 'settled' : 'released';
                } catch (settleError) {
                    console.error(`Funding pool settlement failed for ${referenceId}:`, settleError.message);
                    poolStatus = 'settlement_failed';
                }
            }

            const payoutEvent = (txResult?.details?.events || []).find(event =>
                String(event.type || "").endsWith(".PayoutProposed")
            );
            const payoutId = payoutEvent?.data?.id == null ? null : String(payoutEvent.data.id);
            results.push({
                payoutId,
                wallet: entry.wallet,
                usernames: entry.usernames,
                amount,
                txResult,
                ...(poolStatus ? { poolStatus } : {}),
            });
        }

        const successful = results.filter(item => item.txResult?.success).length;
        const failed = results.length - successful;

        res.json({
            success: failed === 0,
            configuredPool,
            treasuryBalance,
            availablePool: formatFlowUnits(availableUnits),
            totalAllocated: allocation.totalAllocated,
            totalProposals: results.length,
            successfulProposals: successful,
            failedProposals: failed,
            results,
        });
    } catch (error) {
        res.status(500).json({ error: 'Server error', message: error.message });
    }
});

 feat/107-funding-allocation-formula
// The old endpoint name implied that it executed transfers. Keep it explicit
// that proposals must now be created first and executed through the lifecycle API.

/**
 * POST /api/org/payout/execute
 * The old endpoint name implied that it executed transfers. Keep it explicit
 * that proposals must now be created first and executed through the lifecycle API.
 */

router.post('/payout/execute', authenticateToken, requireRole('organization'), (req, res) => {
    return res.status(400).json({
        error: "This endpoint no longer creates or executes payouts. Use POST /api/org/payout/propose to create proposals.",
    });
});

 feat/107-funding-allocation-formula
export default router;

export default router;

