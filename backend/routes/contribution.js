import { logger as structuredLogger } from '../services/logger.js';
/**
 * Contribution Scoring API Routes
 *
 * Provides endpoints to compute and retrieve contribution scores
 * for GitHub users.
 */

import express from 'express';
import { authenticateToken } from '../middleware/auth.js';

import { createHash } from 'node:crypto';
import { acceptJob, enqueueJob } from '../services/backgroundJobs.js';
import { encryptGitHubToken } from '../services/githubTokenService.js';
import ContributionEvidence from '../models/ContributionEvidence.js';
import VerifiableCredential from '../models/VerifiableCredential.js';
import User from '../models/User.js';

import {
    validateGithubUsernameParam,
    validateCompareUsers
} from '../middleware/validate.js';

const router = express.Router();

async function queueScore(req, res, next, type, payload, owner = null) {
    try {
        const token = owner ? null : req.query.token;
        if (token != null && (typeof token !== 'string' || token.length > 1024 || !token.trim())) {
            return res.status(400).json({ error: 'Invalid GitHub token' });
        }
        if (token && (process.env.GITHUB_TOKEN_ENCRYPTION_KEY || '').trim().length < 32) {
            return res.status(503).json({ error: 'Queued GitHub token use requires token encryption' });
        }

        const tokenFingerprint = token
            ? createHash('sha256').update(token).digest('hex')
            : null;

        const encryptedToken = token ? encryptGitHubToken(token) : undefined;

        structuredLogger.info('scoring.job.enqueue.started');

        const job = await enqueueJob(
            type,
            owner,
            { ...payload, encryptedToken },
            [payload, tokenFingerprint]
        );

        structuredLogger.info('scoring.job.enqueue.completed');

        return acceptJob(res, job);
    } catch (error) {
        structuredLogger.error('scoring.job.enqueue.failed');
        return next(error);
    }
}

// GET /api/contribution/score/:username
router.get(
    '/score/:username',
    validateGithubUsernameParam('username'),
    (req, res, next) =>
        queueScore(req, res, next, 'score', {
            username: req.params.username.toLowerCase()
        })
);

// GET /api/contribution/me
router.get('/me', authenticateToken, (req, res, next) =>
    queueScore(
        req,
        res,
        next,
        'score',
        { username: req.user.github.toLowerCase() },
        req.user.id
    )
);

// GET /api/contribution/compare?users=user1,user2
router.get('/compare', validateCompareUsers, (req, res, next) =>
    queueScore(req, res, next, 'compare', {
        usernames: req.validatedUsers.map(username => username.toLowerCase())
    })
);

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

        const { issueContributionCredential } = await import('../services/verifiableCredentialService.js');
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

        const { verifyContributionCredential } = await import('../services/verifiableCredentialService.js');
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
