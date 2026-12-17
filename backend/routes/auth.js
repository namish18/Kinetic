import { logger as structuredLogger } from '../services/logger.js';
import express from 'express';
import passport from 'passport';
import jwt from 'jsonwebtoken';
import { authenticateToken, issueToken } from '../middleware/auth.js';
import User from '../models/User.js';
import {
    getFromIPFS,
    uploadToIPFS,
    buildDIDFromPublicKey,
    verifyContributorSignature,
    buildIdentityDocument,
    authenticateDID,
    didKeyToPublicKey
} from '../services/didService.js';
import {
    validateGithubUsernameParam,
    validateFlowWallet,
    validateRegisterDID
} from '../middleware/validate.js';

const router = express.Router();

// ─────────────────────────────────────────────────────────────
//  GitHub OAuth
// ─────────────────────────────────────────────────────────────

/**
 * GET /api/auth/github
 * Kick off the GitHub OAuth dance
 * Accepts ?role=contributor (default) or ?role=organization
 */
const githubOAuthScopes = (process.env.GITHUB_OAUTH_SCOPES || 'user:email,public_repo')
    .split(',')
    .map(scope => scope.trim())
    .filter(Boolean);

router.get('/github', (req, res, next) => {
    req.session.role = req.query.role || 'contributor';
    next();
}, passport.authenticate('github', { scope: githubOAuthScopes }));

/**
 * GET /api/auth/github/callback
 * GitHub redirects back here after the user authorises.
 * Passport's strategy already ran the full DID + IPFS pipeline for new users.
 */
router.get(
    '/github/callback',
    passport.authenticate('github', { failureRedirect: '/?error=auth_failed' }),
    async (req, res) => {
        // Role is already correctly set on req.user by the Passport strategy
        const finalRole = req.user.role || 'contributor';

        const token = issueToken({ id: req.user._id, github: req.user.github, did: req.user.did, role: finalRole });

        const frontendURL = process.env.FRONTEND_URL || 'http://localhost:3000';
        const redirectPath = finalRole === 'organization' ? '/org-dashboard' : '/dashboard';

        structuredLogger.info('auth.oauth.redirect');
        res.redirect(`${frontendURL}${redirectPath}?token=${token}`);
    }
);


// ─────────────────────────────────────────────────────────────
//  Profile
// ─────────────────────────────────────────────────────────────

/**
 * GET /api/auth/me
 * Return the current user's profile (JWT required)
 */
router.get('/me', authenticateToken, async (req, res) => {
    try {
        const user = await User.findById(req.user.id).select('-__v');
        if (!user) return res.status(404).json({ error: 'User not found' });

        res.json({
            success: true,
            user: {
                id: user._id,
                github: user.github,
                displayName: user.displayName,
                email: user.email,
                avatarUrl: user.avatarUrl,
                did: user.did,
                ipfsCID: user.ipfsCID,
                wallet: user.wallet,
                role: user.role,
                reputation: user.reputation || 0,
                reputationEvidence: user.reputationEvidence || null,
                repositories: user.repositories,
                didDocument: user.didDocument,
                createdAt: user.createdAt,
            },
        });
    } catch (error) {
        structuredLogger.error('auth.user.read_failed');
        res.status(500).json({ error: 'Server error' });
    }
});

// ─────────────────────────────────────────────────────────────
//  DID Registration & Resolution (Contributor-Controlled DID-01)
// ─────────────────────────────────────────────────────────────

/**
 * POST /api/auth/register-did
 * Register a contributor-controlled DID (JWT required).
 * Contributor provides their self-generated public key and cryptographic proof of possession.
 * The server never derives, generates, or controls the contributor's private key.
 */
router.post('/register-did', authenticateToken, validateRegisterDID, async (req, res) => {
    try {
        const { publicKey, signature, message } = req.body;
        const user = await User.findById(req.user.id);
        if (!user) return res.status(404).json({ error: 'User not found' });

        // Verify cryptographic proof of possession (contributor possesses the private key)
        const isValid = verifyContributorSignature({ publicKey, signature, message });
        if (!isValid) {
            return res.status(400).json({
                success: false,
                error: 'Cryptographic proof of possession failed. Signature is invalid for the provided public key and challenge.'
            });
        }

        // Build W3C did:key and DID document directly from contributor public key (no server private key)
        const { didString, didDocument } = buildDIDFromPublicKey(publicKey);

        // Build enriched identity document with GitHub metadata
        const identityDoc = buildIdentityDocument(user, didString, didDocument, user.wallet);

        // Upload identity document to IPFS via Helia
        const ipfsCID = await uploadToIPFS(identityDoc);

        // Prevent a new-key registration from bypassing the signed rotation flow.
        if (user.did && user.did !== didString) {
            return res.status(409).json({
                success: false,
                error: 'An active DID already exists. Use the signed key rotation endpoint.'
            });
        }
        const history = user.identityKeyHistory || [];
        if (history.some((entry) => entry.did === didString && entry.status === 'revoked')) {
            return res.status(409).json({ success: false, error: 'A revoked DID cannot be registered again.' });
        }

        // Update MongoDB record with public-key lifecycle metadata only.
        if (!history.some((entry) => entry.did === didString)) {
            history.push({ did: didString, status: 'active', createdAt: new Date() });
        }
        user.identityKeyHistory = history;
        user.did = didString;
        user.ipfsCID = ipfsCID;
        user.didDocument = identityDoc;
        await user.save();

        const token = jwt.sign(
            { id: user._id, github: user.github, did: user.did, role: user.role },
            process.env.JWT_SECRET,
            { expiresIn: '7d' }
        );

        res.status(200).json({
            success: true,
            message: 'Contributor identity registered successfully under contributor control',
            did: didString,
            ipfsCID,
            didDocument: identityDoc,
            token,
            record: {
                github: user.github,
                did: user.did,
                ipfsCID: user.ipfsCID,
                wallet: user.wallet,
            }
        });
    } catch (error) {
        if (error.code === 11000) {
            return res.status(409).json({
                success: false,
                error: 'This DID is already registered to another account.'
            });
        }
        structuredLogger.error('auth.did.register_failed');
        res.status(500).json({ error: 'Server error during DID registration' });
    }
});


function isFreshKeyTimestamp(timestamp) {
    return Number.isSafeInteger(timestamp) && Math.abs(Date.now() - timestamp) <= 5 * 60 * 1000;
}

function keyManagementMessage(action, currentDid, nextDid, timestamp) {
    return 'kinetic:key-management:' + action + ':' + currentDid + ':' + (nextDid || '-') + ':' + timestamp;
}

// Public key lifecycle metadata only; private keys never reach this endpoint.
router.get('/keys', authenticateToken, async (req, res) => {
    try {
        const user = await User.findById(req.user.id).select('did identityKeyHistory');
        if (!user) return res.status(404).json({ error: 'User not found' });
        res.json({ success: true, activeDid: user.did || null, keys: user.identityKeyHistory || [] });
    } catch (error) {
        structuredLogger.error('auth.key_history.read_failed');
        res.status(500).json({ error: 'Server error' });
    }
});

// Both the active key and replacement key must authorize a short-lived challenge.
router.put('/keys/rotate', authenticateToken, async (req, res) => {
    try {
        const { publicKey, timestamp, signature, newKeySignature } = req.body || {};
        if (typeof publicKey !== 'string' || !/^(?:0x)?[0-9a-f]{64}$/i.test(publicKey) ||
            !isFreshKeyTimestamp(timestamp) || typeof signature !== 'string' ||
            typeof newKeySignature !== 'string') {
            return res.status(400).json({ error: 'A valid Ed25519 public key, fresh timestamp, and both key signatures are required.' });
        }
        const user = await User.findById(req.user.id);
        if (!user) return res.status(404).json({ error: 'User not found' });
        if (!user.did) return res.status(409).json({ error: 'No active DID key is registered.' });

        const next = buildDIDFromPublicKey(publicKey);
        if (next.didString === user.did) return res.status(409).json({ error: 'The replacement key must be different.' });
        const message = keyManagementMessage('rotate', user.did, next.didString, timestamp);
        if (!verifyContributorSignature({ publicKey: didKeyToPublicKey(user.did), signature, message }) ||
            !verifyContributorSignature({ publicKey, signature: newKeySignature, message })) {
            return res.status(401).json({ error: 'Key rotation proof failed. Both current and replacement keys must authorize this operation.' });
        }

        const previousDid = user.did;
        const history = user.identityKeyHistory || [];
        const current = history.find((entry) => entry.did === previousDid && entry.status === 'active');
        if (current) {
            current.status = 'rotated';
            current.endedAt = new Date();
            current.replacedBy = next.didString;
        } else {
            history.push({ did: previousDid, status: 'rotated', endedAt: new Date(), replacedBy: next.didString });
        }
        history.push({ did: next.didString, status: 'active', createdAt: new Date() });
        const identityDoc = buildIdentityDocument(user, next.didString, next.didDocument, user.wallet);
        const ipfsCID = await uploadToIPFS(identityDoc);
        user.did = next.didString;
        user.didDocument = identityDoc;
        user.ipfsCID = ipfsCID;
        user.identityKeyHistory = history;
        await user.save();
        res.json({ success: true, did: user.did, ipfsCID, message: 'Contributor key rotated. Previous public key marked as rotated.' });
    } catch (error) {
        if (error.code === 11000) return res.status(409).json({ error: 'This DID is already registered to another account.' });
        structuredLogger.error('auth.key.rotate_failed');
        res.status(500).json({ error: 'Server error during key rotation' });
    }
});

// Revoke the active DID after proof of possession. This cannot erase copies on user devices.
router.post('/keys/revoke', authenticateToken, async (req, res) => {
    try {
        const { timestamp, signature } = req.body || {};
        if (!isFreshKeyTimestamp(timestamp) || typeof signature !== 'string') {
            return res.status(400).json({ error: 'A fresh timestamp and key signature are required.' });
        }
        const user = await User.findById(req.user.id);
        if (!user) return res.status(404).json({ error: 'User not found' });
        if (!user.did) return res.status(409).json({ error: 'No active DID key is registered.' });
        const currentDid = user.did;
        const message = keyManagementMessage('revoke', currentDid, null, timestamp);
        if (!verifyContributorSignature({ publicKey: didKeyToPublicKey(currentDid), signature, message })) {
            return res.status(401).json({ error: 'Key revocation proof failed.' });
        }
        const history = user.identityKeyHistory || [];
        const current = history.find((entry) => entry.did === currentDid && entry.status === 'active');
        if (current) {
            current.status = 'revoked';
            current.endedAt = new Date();
        } else {
            history.push({ did: currentDid, status: 'revoked', endedAt: new Date() });
        }
        user.did = undefined;
        user.ipfsCID = null;
        user.didDocument = null;
        user.identityKeyHistory = history;
        await user.save();
        res.json({ success: true, revokedDid: currentDid, message: 'Active DID key revoked.' });
    } catch (error) {
        structuredLogger.error('auth.key.revoke_failed');
        res.status(500).json({ error: 'Server error during key revocation' });
    }
});

/**
 * GET /api/auth/did/:username
 * Public endpoint — resolve a did:key by GitHub username.
 * Returns both the MongoDB index record and the live IPFS document.
 */
router.get('/did/:username', validateGithubUsernameParam('username'), async (req, res) => {
    try {
        const user = await User.findOne({ github: req.params.username });
        if (!user || !user.did) {
            return res.status(404).json({ error: `No DID found for @${req.params.username}` });
        }

        // Try to fetch the live document from IPFS (w3s.link / dweb.link gateways)
        let liveDocument = null;
        if (user.ipfsCID && !user.ipfsCID.startsWith('sha256-')) {
            liveDocument = await getFromIPFS(user.ipfsCID);
        }

        res.json({
            success: true,
            // MongoDB index record
            mongoRecord: {
                github: user.github,
                did: user.did,
                ipfsCID: user.ipfsCID,
                wallet: user.wallet,
            },
            // Live IPFS document (or cached copy from MongoDB)
            didDocument: liveDocument || user.didDocument,
            // Public IPFS gateway link (Protocol Labs / Storacha)
            gatewayUrl: user.ipfsCID && !user.ipfsCID.startsWith('sha256-')
                ? `https://w3s.link/ipfs/${user.ipfsCID}`
                : null,
        });
    } catch (error) {
        structuredLogger.error('auth.did.resolve_failed');
        res.status(500).json({ error: 'Server error' });
    }
});

/**
 * GET /api/auth/did-resolve/self
 * Re-derive and return your own DID document live from the contributor-controlled public key.
 * Does not derive or touch any server private keys (DID-01).
 */
router.get('/did-resolve/self', authenticateToken, async (req, res) => {
    try {
        const user = await User.findById(req.user.id);
        if (!user) return res.status(404).json({ error: 'User not found' });

        if (!user.did) {
            return res.status(404).json({
                error: 'No contributor DID registered yet. Please register your client-generated key via POST /api/auth/register-did.'
            });
        }

        // Re-resolve DID document live from contributor's public key without private key derivation
        const publicKey = didKeyToPublicKey(user.did);
        const { didString, didDocument } = authenticateDID(publicKey);

        let liveDocument = null;
        if (user.ipfsCID && !user.ipfsCID.startsWith('sha256-')) {
            liveDocument = await getFromIPFS(user.ipfsCID);
        }

        res.json({
            success: true,
            did: didString,
            didDocument: liveDocument || didDocument || user.didDocument,
            mongoRecord: {
                github: user.github,
                did: user.did,
                ipfsCID: user.ipfsCID,
            },
        });
    } catch (error) {
        structuredLogger.error('auth.did.reresolve_failed');
        res.status(500).json({ error: 'Server error' });
    }
});

// ─────────────────────────────────────────────────────────────
//  Wallet
// ─────────────────────────────────────────────────────────────

/**
 * PUT /api/auth/wallet
 * Link a Flow wallet address to the user's DID (JWT required)
 */
router.put('/wallet', authenticateToken, validateFlowWallet, async (req, res) => {
    try {
        const { wallet } = req.body;
        const user = await User.findByIdAndUpdate(req.user.id, { wallet }, { new: true });

        res.json({
            success: true,
            message: 'Wallet linked to DID',
            record: { github: user.github, did: user.did, wallet: user.wallet },
        });
    } catch (error) {
        structuredLogger.error('auth.wallet.link_failed');
        res.status(500).json({ error: 'Server error' });
    }
});

// ─────────────────────────────────────────────────────────────
//  Logout
// ─────────────────────────────────────────────────────────────

router.get('/logout', (req, res) => {
    req.logout(() => res.json({ success: true, message: 'Logged out' }));
});

export default router;
