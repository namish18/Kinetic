import { logger as structuredLogger } from '../services/logger.js';
/**
 * Contribution Scoring API Routes
 *
 * Provides endpoints to compute and retrieve contribution scores
 * for GitHub users.
 */

import express from 'express';
import { authenticateToken } from '../middleware/auth.js';

import {
    computeContributionScore
} from '../services/contributionService.js';
import {
    issueContributionCredential,
    verifyContributionCredential
} from '../services/verifiableCredentialService.js';
import ContributionEvidence from '../models/ContributionEvidence.js';
import VerifiableCredential from '../models/VerifiableCredential.js';
import User from '../models/User.js';

import {
    validateGithubUsernameParam,
    validateCompareUsers
} from '../middleware/validate.js';

const router = express.Router();

// GET /api/contribution/score/:username
// Public endpoint: compute the contribution score for any GitHub user.
router.get(
    '/score/:username',
    validateGithubUsernameParam('username'),
    async (req, res) => {
        try {
            const { username } = req.params;
            const githubToken =
                req.query.token || process.env.GITHUB_PAT || null;

            structuredLogger.info('scoring.public.started');

            const result = await computeContributionScore(
                username,
                githubToken,
                { startTime: Date.now() }
            );

            structuredLogger.info('scoring.public.completed');

            return res.status(200).json({
                success: true,
                ...result
            });
        } catch (error) {
            structuredLogger.error('scoring.public.failed');

            return res.status(500).json({
                success: false,
                error: 'Score computation failed',
                message: error.message
            });
        }
    }
);

// GET /api/contribution/me
// JWT authentication required.
router.get('/me', authenticateToken, async (req, res) => {
    try {
        const username = req.user.github;

        if (!username) {
            return res.status(400).json({
                success: false,
                error: 'GitHub username not found in authentication token'
            });
        }

        const githubToken = process.env.GITHUB_PAT || null;

        structuredLogger.info('scoring.self.started');

        const result = await computeContributionScore(
            username,
            githubToken,
            { startTime: Date.now() }
        );

        return res.status(200).json({
            success: true,
            ...result
        });
    } catch (error) {
        structuredLogger.error('scoring.self.failed');

        return res.status(500).json({
            success: false,
            error: 'Score computation failed',
            message: error.message
        });
    }
});

// GET /api/contribution/compare?users=user1,user2
// Compare up to five users.
router.get('/compare', validateCompareUsers, async (req, res) => {
    try {
        const usernames = req.validatedUsers;
        const githubToken =
            req.query.token || process.env.GITHUB_PAT || null;

        structuredLogger.info('scoring.compare.started');

        const results = await Promise.allSettled(
            usernames.map(username =>
                computeContributionScore(username, githubToken)
            )
        );

        const comparison = usernames.map((username, index) => {
            const result = results[index];

            if (result.status === 'fulfilled') {
                return result.value;
            }

            return {
                username,
                finalScore: 0,
                error: result.reason?.message || 'Score computation failed'
            };
        });

        comparison.sort(
            (a, b) => (b.finalScore || 0) - (a.finalScore || 0)
        );

        return res.status(200).json({
            success: true,
            comparison,
            rankedBy: 'finalScore'
        });
    } catch (error) {
        structuredLogger.error('scoring.compare.failed');

        return res.status(500).json({
            success: false,
            error: 'Comparison failed',
            message: error.message
        });
    }
});

// POST /api/contribution/credentials/issue
// Issue and optionally persist a Verifiable Contribution Credential (JWT required).
router.post('/credentials/issue', authenticateToken, async (req, res) => {
    try {
        const user = await User.findById(req.user.id);
        if (!user || !user.did) {
            return res.status(400).json({
                success: false,
                error: 'Contributor must have a registered DID before issuing a credential.'
            });
        }

        const {
            contribution,
            evidence,
            issuerDid,
            signature,
            verificationMethod,
            issuanceDate,
            credentialId,
            persist = true
        } = req.body || {};

        const issued = await issueContributionCredential({
            contributor: {
                did: user.did,
                github: user.github,
                githubId: user.githubId
            },
            contribution,
            evidence,
            issuerDid: issuerDid || user.did,
            signature,
            verificationMethod,
            issuanceDate,
            credentialId,
            persist: Boolean(persist),
            CredentialModel: VerifiableCredential,
            EvidenceModel: ContributionEvidence
        });

        return res.status(issued.created ? 201 : 200).json({
            success: true,
            ...issued
        });
    } catch (error) {
        return res.status(400).json({
            success: false,
            error: 'Credential issuance failed',
            message: error.message
        });
    }
});

// POST /api/contribution/credentials/verify
// Public endpoint: independently verify a Verifiable Contribution Credential.
router.post('/credentials/verify', async (req, res) => {
    try {
        const {
            credential,
            expectedContributorDid = null,
            expectedEvidence = null
        } = req.body || {};

        const result = await verifyContributionCredential({
            credential,
            expectedContributorDid,
            expectedEvidence,
            EvidenceModel: ContributionEvidence
        });

        return res.status(result.verified ? 200 : 400).json({
            success: result.verified,
            ...result
        });
    } catch (error) {
        return res.status(500).json({
            success: false,
            error: 'Credential verification failed',
            message: error.message
        });
    }
});

export default router;
