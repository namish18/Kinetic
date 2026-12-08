import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import nacl from 'tweetnacl';

import { buildDIDFromPublicKey } from '../services/didService.js';
import { hashEvidence } from '../services/contributionEvidenceService.js';
import {
    buildContributionCredentialClaim,
    canonicalizeCredentialPayload,
    hashCredentialPayload,
    signContributionCredential,
    issueContributionCredential,
    verifyContributionCredential
} from '../services/verifiableCredentialService.js';

function createFixture({
    github = 'alice-dev',
    githubId = '42',
    contributionId = 'pr_101',
    repoId = 'namish18/Kinetic',
    issuanceDate = '2026-12-07T12:00:00.000Z'
} = {}) {
    const keyPair = nacl.sign.keyPair();
    const { didString } = buildDIDFromPublicKey(keyPair.publicKey);
    const evidencePayload = {
        schemaVersion: 1,
        repository: repoId,
        contributionId,
        pullRequestNumber: 101,
        merged: true,
        commitCount: 3
    };
    const evidenceHash = hashEvidence(evidencePayload);

    return {
        keyPair,
        contributor: {
            did: didString,
            github,
            githubId
        },
        contribution: {
            contributionId,
            repoId,
            orgId: 'namish18',
            type: 'pull_request',
            title: 'DID-03: Verifiable Credentials',
            url: 'https://github.com/namish18/Kinetic/pull/101',
            branch: 'main',
            state: 'merged',
            mergedAt: '2026-12-07T11:55:00.000Z',
            score: 88.5
        },
        evidence: {
            reference: '65f1a2b3c4d5e6f7a8b9c0d1',
            evidenceHash,
            schemaVersion: 1,
            payload: evidencePayload
        },
        issuanceDate
    };
}

describe('DID-03: Verifiable Contribution Credentials', () => {
    it('issues a signed verifiable credential linked to contributor identity and evidence', async () => {
        const fixture = createFixture();

        const issued = await issueContributionCredential({
            contributor: fixture.contributor,
            contribution: fixture.contribution,
            evidence: fixture.evidence,
            secretKey: fixture.keyPair.secretKey,
            issuanceDate: fixture.issuanceDate
        });

        assert.equal(issued.created, true);
        assert.ok(issued.credentialId.startsWith('urn:kinetic:vc:'));
        assert.match(issued.credentialHash, /^[a-f0-9]{64}$/);
        assert.deepEqual(issued.credential.type, [
            'VerifiableCredential',
            'ContributionCredential'
        ]);
        assert.equal(issued.credential.issuer, fixture.contributor.did);
        assert.equal(
            issued.credential.credentialSubject.id,
            fixture.contributor.did
        );
        assert.equal(
            issued.credential.credentialSubject.github,
            fixture.contributor.github
        );
        assert.equal(
            issued.credential.credentialSubject.contribution.contributionId,
            fixture.contribution.contributionId
        );
        assert.equal(
            issued.credential.credentialSubject.evidence.evidenceHash,
            fixture.evidence.evidenceHash
        );
        assert.equal(
            issued.credential.proof.type,
            'Ed25519Signature2020'
        );

        const verification = await verifyContributionCredential({
            credential: issued.credential,
            expectedContributorDid: fixture.contributor.did,
            expectedEvidence: {
                evidenceHash: fixture.evidence.evidenceHash,
                payload: fixture.evidence.payload
            }
        });

        assert.equal(verification.verified, true);
        assert.equal(verification.status, 'verified');
        assert.equal(verification.contributorDid, fixture.contributor.did);
        assert.equal(verification.evidenceHash, fixture.evidence.evidenceHash);
    });

    it('supports independent signature attachment without exposing secret keys to the issuer', async () => {
        const fixture = createFixture();

        const unsigned = buildContributionCredentialClaim({
            contributor: fixture.contributor,
            contribution: fixture.contribution,
            evidence: fixture.evidence,
            issuanceDate: fixture.issuanceDate
        });

        // Contributor signs canonical payload offline/client-side
        const canonical = canonicalizeCredentialPayload(unsigned);
        const signature = nacl.sign.detached(
            new TextEncoder().encode(canonical),
            fixture.keyPair.secretKey
        );

        const issued = await issueContributionCredential({
            contributor: fixture.contributor,
            contribution: fixture.contribution,
            evidence: fixture.evidence,
            signature,
            issuanceDate: fixture.issuanceDate
        });

        const verification = await verifyContributionCredential({
            credential: issued.credential
        });
        assert.equal(verification.verified, true);
        assert.equal(verification.payloadHash, hashCredentialPayload(unsigned));
    });

    it('fails verification when contribution claims are tampered with', async () => {
        const fixture = createFixture();
        const issued = await issueContributionCredential({
            contributor: fixture.contributor,
            contribution: fixture.contribution,
            evidence: fixture.evidence,
            secretKey: fixture.keyPair.secretKey,
            issuanceDate: fixture.issuanceDate
        });

        const tampered = structuredClone(issued.credential);
        tampered.credentialSubject.contribution.score = 999;

        const verification = await verifyContributionCredential({
            credential: tampered
        });
        assert.equal(verification.verified, false);
        assert.equal(verification.status, 'tampered_credential');
    });

    it('fails signature verification even if proof.payloadHash is also rewritten by an attacker', async () => {
        const fixture = createFixture();
        const issued = await issueContributionCredential({
            contributor: fixture.contributor,
            contribution: fixture.contribution,
            evidence: fixture.evidence,
            secretKey: fixture.keyPair.secretKey,
            issuanceDate: fixture.issuanceDate
        });

        const forged = structuredClone(issued.credential);
        forged.credentialSubject.contribution.title = 'Forged Contribution';
        const { proof: _proof, ...unsignedForged } = forged;
        forged.proof.payloadHash = hashCredentialPayload(unsignedForged);

        const verification = await verifyContributionCredential({
            credential: forged
        });
        assert.equal(verification.verified, false);
        assert.equal(verification.status, 'invalid_signature');
    });

    it('fails verification when signed with wrong key or mismatched contributor identity', async () => {
        const fixture = createFixture();
        const otherKeyPair = nacl.sign.keyPair();
        const { didString: otherDid } = buildDIDFromPublicKey(otherKeyPair.publicKey);

        assert.throws(() => {
            const unsigned = buildContributionCredentialClaim({
                contributor: fixture.contributor,
                contribution: fixture.contribution,
                evidence: fixture.evidence,
                issuanceDate: fixture.issuanceDate
            });
            signContributionCredential({
                unsignedCredential: unsigned,
                secretKey: otherKeyPair.secretKey
            });
        }, /does not match credential issuer DID/);

        const issued = await issueContributionCredential({
            contributor: fixture.contributor,
            contribution: fixture.contribution,
            evidence: fixture.evidence,
            secretKey: fixture.keyPair.secretKey,
            issuanceDate: fixture.issuanceDate
        });

        const mismatchResult = await verifyContributionCredential({
            credential: issued.credential,
            expectedContributorDid: otherDid
        });
        assert.equal(mismatchResult.verified, false);
        assert.equal(mismatchResult.status, 'contributor_mismatch');
    });

    it('fails verification when supporting evidence does not match or DB evidence is tampered', async () => {
        const fixture = createFixture();
        const issued = await issueContributionCredential({
            contributor: fixture.contributor,
            contribution: fixture.contribution,
            evidence: fixture.evidence,
            secretKey: fixture.keyPair.secretKey,
            issuanceDate: fixture.issuanceDate
        });

        // Mismatched expected evidence payload
        const tamperedExpected = await verifyContributionCredential({
            credential: issued.credential,
            expectedEvidence: {
                evidenceHash: fixture.evidence.evidenceHash,
                payload: { ...fixture.evidence.payload, commitCount: 999 }
            }
        });
        assert.equal(tamperedExpected.verified, false);
        assert.equal(tamperedExpected.status, 'tampered_evidence');

        // Mock EvidenceModel returning tampered payload
        const mockTamperedEvidenceModel = {
            async findById() {
                return {
                    _id: fixture.evidence.reference,
                    evidenceHash: fixture.evidence.evidenceHash,
                    payload: { ...fixture.evidence.payload, merged: false }
                };
            }
        };

        const dbTamperResult = await verifyContributionCredential({
            credential: issued.credential,
            EvidenceModel: mockTamperedEvidenceModel
        });
        assert.equal(dbTamperResult.verified, false);
        assert.equal(dbTamperResult.status, 'tampered_evidence');

        // Mock EvidenceModel returning valid matching evidence
        const mockValidEvidenceModel = {
            async findById() {
                return {
                    _id: fixture.evidence.reference,
                    evidenceHash: fixture.evidence.evidenceHash,
                    payload: fixture.evidence.payload
                };
            }
        };
        const dbValidResult = await verifyContributionCredential({
            credential: issued.credential,
            EvidenceModel: mockValidEvidenceModel
        });
        assert.equal(dbValidResult.verified, true);
        assert.equal(dbValidResult.status, 'verified');
    });

    it('rejects malformed, missing-proof, and invalid-issuer credentials', async () => {
        const fixture = createFixture();
        const issued = await issueContributionCredential({
            contributor: fixture.contributor,
            contribution: fixture.contribution,
            evidence: fixture.evidence,
            secretKey: fixture.keyPair.secretKey,
            issuanceDate: fixture.issuanceDate
        });

        const noProof = structuredClone(issued.credential);
        delete noProof.proof;
        const noProofResult = await verifyContributionCredential({ credential: noProof });
        assert.equal(noProofResult.verified, false);
        assert.equal(noProofResult.status, 'missing_proof');

        const badIssuer = structuredClone(issued.credential);
        badIssuer.issuer = 'did:example:not-a-did-key';
        const badIssuerResult = await verifyContributionCredential({ credential: badIssuer });
        assert.equal(badIssuerResult.verified, false);
        assert.equal(badIssuerResult.status, 'invalid_issuer');

        const nonObjectResult = await verifyContributionCredential({ credential: null });
        assert.equal(nonObjectResult.verified, false);
        assert.equal(nonObjectResult.status, 'invalid_credential');
    });

    it('persists verifiable credentials idempotently through CredentialModel', async () => {
        const fixture = createFixture();
        const store = [];
        const mockCredentialModel = {
            async findOne({ credentialHash }) {
                return store.find((item) => item.credentialHash === credentialHash) || null;
            },
            async create(doc) {
                const saved = { _id: `vc_${store.length + 1}`, ...doc };
                store.push(saved);
                return saved;
            }
        };
        const mockEvidenceModel = {
            async findById() {
                return {
                    _id: fixture.evidence.reference,
                    evidenceHash: fixture.evidence.evidenceHash,
                    schemaVersion: 1,
                    payload: fixture.evidence.payload
                };
            }
        };

        const first = await issueContributionCredential({
            contributor: fixture.contributor,
            contribution: fixture.contribution,
            evidence: {
                reference: fixture.evidence.reference,
                evidenceHash: fixture.evidence.evidenceHash
            },
            secretKey: fixture.keyPair.secretKey,
            issuanceDate: fixture.issuanceDate,
            persist: true,
            CredentialModel: mockCredentialModel,
            EvidenceModel: mockEvidenceModel
        });
        assert.equal(first.created, true);
        assert.equal(store.length, 1);

        const second = await issueContributionCredential({
            contributor: fixture.contributor,
            contribution: fixture.contribution,
            evidence: {
                reference: fixture.evidence.reference,
                evidenceHash: fixture.evidence.evidenceHash
            },
            secretKey: fixture.keyPair.secretKey,
            issuanceDate: fixture.issuanceDate,
            persist: true,
            CredentialModel: mockCredentialModel,
            EvidenceModel: mockEvidenceModel
        });
        assert.equal(second.created, false);
        assert.equal(second.credentialHash, first.credentialHash);
        assert.equal(store.length, 1);
    });
});
