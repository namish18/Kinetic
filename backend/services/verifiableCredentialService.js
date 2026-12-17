import nacl from 'tweetnacl';
import VerifiableCredential from '../models/VerifiableCredential.js';
import ContributionEvidence from '../models/ContributionEvidence.js';
import {
    didKeyToPublicKey,
    normalizeToUint8Array,
    verifyContributorSignature
} from './didService.js';
import {
    canonicalizeEvidence,
    hashEvidence
} from './contributionEvidenceService.js';

const VC_CONTEXT = [
    'https://www.w3.org/2018/credentials/v1',
    'https://kinetic.protocol/credentials/contribution/v1'
];
const VC_TYPES = ['VerifiableCredential', 'ContributionCredential'];
const PROOF_TYPE = 'Ed25519Signature2020';
const PROOF_PURPOSE = 'assertionMethod';
const SHA256_PATTERN = /^[a-f0-9]{64}$/;

/**
 * Normalize a 64-byte Ed25519 secret key from Uint8Array, Buffer, or hex string.
 */
function normalizeSecretKey(secretKey) {
    return normalizeToUint8Array(secretKey, 64, 'secretKey');
}

/**
 * Derive the canonical JSON representation of an unsigned credential payload.
 */
export function canonicalizeCredentialPayload(unsignedCredential) {
    if (!unsignedCredential || typeof unsignedCredential !== 'object') {
        throw new Error('Unsigned credential payload must be an object.');
    }
    const { proof: _ignoredProof, ...withoutProof } = unsignedCredential;
    return canonicalizeEvidence(withoutProof);
}

/**
 * Compute deterministic SHA-256 hash of an unsigned credential payload.
 */
export function hashCredentialPayload(unsignedCredential) {
    const { proof: _ignoredProof, ...withoutProof } = unsignedCredential;
    return hashEvidence(withoutProof);
}

/**
 * Build an unsigned W3C-style Verifiable Contribution Credential linking
 * contributor identity (did:key), contribution claims, and immutable evidence.
 */
export function buildContributionCredentialClaim({
    contributor,
    contribution,
    evidence,
    issuerDid = null,
    issuanceDate = new Date().toISOString(),
    credentialId = null
}) {
    if (!contributor || typeof contributor !== 'object') {
        throw new Error('Contributor identity object is required.');
    }
    if (!contributor.did || typeof contributor.did !== 'string') {
        throw new Error('Contributor DID (did:key) is required.');
    }
    // Validate contributor DID format and Ed25519 multicodec prefix
    didKeyToPublicKey(contributor.did);

    if (!contributor.github || typeof contributor.github !== 'string') {
        throw new Error('Contributor GitHub username is required.');
    }

    if (!contribution || typeof contribution !== 'object') {
        throw new Error('Contribution details object is required.');
    }
    if (!contribution.contributionId || typeof contribution.contributionId !== 'string') {
        throw new Error('Contribution ID is required.');
    }
    if (!contribution.repoId || typeof contribution.repoId !== 'string') {
        throw new Error('Contribution repository ID (owner/repo) is required.');
    }

    if (!evidence || typeof evidence !== 'object') {
        throw new Error('Supporting contribution evidence is required.');
    }
    if (
        typeof evidence.evidenceHash !== 'string' ||
        !SHA256_PATTERN.test(evidence.evidenceHash)
    ) {
        throw new Error('Valid SHA-256 evidenceHash is required.');
    }

    if (evidence.payload !== undefined) {
        const computedEvidenceHash = hashEvidence(evidence.payload);
        if (computedEvidenceHash !== evidence.evidenceHash) {
            throw new Error('Supporting evidence payload does not match evidenceHash.');
        }
    }

    const effectiveIssuer = issuerDid || contributor.did;
    // Validate issuer DID format
    didKeyToPublicKey(effectiveIssuer);

    const parsedDate = new Date(issuanceDate);
    if (Number.isNaN(parsedDate.getTime())) {
        throw new Error('Valid ISO issuanceDate is required.');
    }
    const normalizedIssuanceDate = parsedDate.toISOString();

    const evidenceReference = evidence.reference
        ? String(evidence.reference)
        : (evidence._id ? String(evidence._id) : null);

    const credentialSubject = {
        id: contributor.did,
        github: contributor.github,
        ...(contributor.githubId !== undefined && contributor.githubId !== null
            ? { githubId: String(contributor.githubId) }
            : {}),
        contribution: {
            contributionId: contribution.contributionId,
            repoId: contribution.repoId,
            orgId: contribution.orgId ?? null,
            type: contribution.type || 'pull_request',
            title: contribution.title || '',
            url: contribution.url || '',
            branch: contribution.branch || 'main',
            state: contribution.state || 'merged',
            mergedAt: contribution.mergedAt
                ? new Date(contribution.mergedAt).toISOString()
                : null,
            score: contribution.score ?? null
        },
        evidence: {
            evidenceHash: evidence.evidenceHash,
            evidenceReference,
            schemaVersion: evidence.schemaVersion ?? 1
        }
    };

    const basePayload = {
        '@context': VC_CONTEXT,
        type: VC_TYPES,
        issuer: effectiveIssuer,
        issuanceDate: normalizedIssuanceDate,
        credentialSubject
    };

    const payloadDigest = hashCredentialPayload(basePayload);

    return {
        '@context': VC_CONTEXT,
        id: credentialId || `urn:kinetic:vc:${payloadDigest.slice(0, 32)}`,
        type: VC_TYPES,
        issuer: effectiveIssuer,
        issuanceDate: normalizedIssuanceDate,
        credentialSubject
    };
}

/**
 * Sign an unsigned contribution credential using either a caller-supplied Ed25519
 * secretKey or a pre-computed detached signature from the key holder.
 */
export function signContributionCredential({
    unsignedCredential,
    secretKey = null,
    signature = null,
    verificationMethod = null,
    created = null
}) {
    if (!unsignedCredential || typeof unsignedCredential !== 'object') {
        throw new Error('Unsigned credential is required for signing.');
    }

    const issuerDid = unsignedCredential.issuer;
    const issuerPublicKey = didKeyToPublicKey(issuerDid);
    const defaultVm = `${issuerDid}#${issuerDid.slice('did:key:'.length)}`;
    const resolvedVm = verificationMethod || defaultVm;

    if (resolvedVm.includes('#')) {
        const vmController = resolvedVm.split('#')[0];
        if (vmController !== issuerDid) {
            throw new Error('Verification method DID does not match credential issuer.');
        }
    }

    const canonicalPayload = canonicalizeCredentialPayload(unsignedCredential);
    const payloadBytes = new TextEncoder().encode(canonicalPayload);
    const payloadHash = hashCredentialPayload(unsignedCredential);

    let sigBytes;
    if (signature) {
        sigBytes = normalizeToUint8Array(signature, 64, 'signature');
        const valid = verifyContributorSignature({
            publicKey: issuerPublicKey,
            signature: sigBytes,
            message: canonicalPayload
        });
        if (!valid) {
            throw new Error('Provided credential signature does not verify against issuer DID.');
        }
    } else if (secretKey) {
        const secretBytes = normalizeSecretKey(secretKey);
        const derivedPub = secretBytes.slice(32);
        if (!Buffer.from(derivedPub).equals(Buffer.from(issuerPublicKey))) {
            throw new Error('Signing secretKey does not match credential issuer DID public key.');
        }
        sigBytes = nacl.sign.detached(payloadBytes, secretBytes);
    } else {
        throw new Error('Either a detached signature or signing secretKey is required.');
    }

    const proof = {
        type: PROOF_TYPE,
        created: created || unsignedCredential.issuanceDate || new Date().toISOString(),
        verificationMethod: resolvedVm,
        proofPurpose: PROOF_PURPOSE,
        payloadHash,
        proofValue: Buffer.from(sigBytes).toString('hex')
    };

    return {
        ...unsignedCredential,
        proof
    };
}

/**
 * Issue (build, sign, and optionally persist) a Verifiable Contribution Credential.
 */
export async function issueContributionCredential({
    contributor,
    contribution,
    evidence,
    issuerDid = null,
    secretKey = null,
    signature = null,
    verificationMethod = null,
    issuanceDate = new Date().toISOString(),
    credentialId = null,
    persist = false,
    CredentialModel = VerifiableCredential,
    EvidenceModel = ContributionEvidence
}) {
    let resolvedEvidence = evidence;

    // If an evidenceReference is passed without payload, optionally cross-check persisted evidence.
    if (
        persist &&
        EvidenceModel &&
        evidence?.reference &&
        evidence?.payload === undefined
    ) {
        const persistedEvidence = await EvidenceModel.findById(evidence.reference);
        if (!persistedEvidence) {
            throw new Error('Referenced contribution evidence record was not found.');
        }
        if (persistedEvidence.evidenceHash !== evidence.evidenceHash) {
            throw new Error('Referenced evidence record hash does not match provided evidenceHash.');
        }
        resolvedEvidence = {
            ...evidence,
            schemaVersion: persistedEvidence.schemaVersion,
            payload: persistedEvidence.payload
        };
    }

    const unsignedCredential = buildContributionCredentialClaim({
        contributor,
        contribution,
        evidence: resolvedEvidence,
        issuerDid,
        issuanceDate,
        credentialId
    });

    const signedCredential = signContributionCredential({
        unsignedCredential,
        secretKey,
        signature,
        verificationMethod
    });

    const credentialHash = hashCredentialPayload(unsignedCredential);

    if (!persist) {
        return {
            credential: signedCredential,
            credentialId: signedCredential.id,
            credentialHash,
            created: true
        };
    }

    const existing = await CredentialModel.findOne({ credentialHash });
    if (existing) {
        return {
            reference: existing._id,
            credential: existing.credential,
            credentialId: existing.credentialId,
            credentialHash: existing.credentialHash,
            created: false
        };
    }

    const record = await CredentialModel.create({
        credentialId: signedCredential.id,
        schemaVersion: 1,
        type: signedCredential.type,
        issuer: signedCredential.issuer,
        issuanceDate: signedCredential.issuanceDate,
        contributorDid: signedCredential.credentialSubject.id,
        contributorGithub: signedCredential.credentialSubject.github,
        contributorGithubId: signedCredential.credentialSubject.githubId || null,
        contributionId: signedCredential.credentialSubject.contribution.contributionId,
        repoId: signedCredential.credentialSubject.contribution.repoId,
        orgId: signedCredential.credentialSubject.contribution.orgId,
        evidenceReference: signedCredential.credentialSubject.evidence.evidenceReference,
        evidenceHash: signedCredential.credentialSubject.evidence.evidenceHash,
        credentialSubject: signedCredential.credentialSubject,
        proof: signedCredential.proof,
        credentialHash,
        credential: signedCredential
    });

    return {
        reference: record._id,
        credential: record.credential,
        credentialId: record.credentialId,
        credentialHash: record.credentialHash,
        created: true
    };
}

/**
 * Independently verify a Verifiable Contribution Credential:
 * - validates credential structure and W3C fields
 * - verifies contributor DID linkage and optional expectedContributorDid
 * - resolves issuer Ed25519 public key from did:key and checks proof.verificationMethod
 * - checks canonical payload hash and Ed25519 signature
 * - checks supporting contribution evidence hash & optional DB/payload integrity
 */
export async function verifyContributionCredential({
    credential,
    expectedContributorDid = null,
    expectedEvidence = null,
    EvidenceModel = null
}) {
    const fail = (status, message) => ({
        verified: false,
        status,
        message
    });

    if (!credential || typeof credential !== 'object' || Array.isArray(credential)) {
        return fail('invalid_credential', 'Credential must be a JSON object.');
    }

    const { proof, ...unsigned } = credential;

    if (
        !Array.isArray(unsigned['@context']) ||
        !unsigned['@context'].includes('https://www.w3.org/2018/credentials/v1')
    ) {
        return fail('invalid_credential', 'Credential @context is missing W3C credentials context.');
    }

    if (
        !Array.isArray(unsigned.type) ||
        !unsigned.type.includes('VerifiableCredential') ||
        !unsigned.type.includes('ContributionCredential')
    ) {
        return fail('invalid_credential', 'Credential type must include VerifiableCredential and ContributionCredential.');
    }

    if (!unsigned.id || typeof unsigned.id !== 'string') {
        return fail('invalid_credential', 'Credential id is missing.');
    }

    if (!unsigned.issuanceDate || Number.isNaN(new Date(unsigned.issuanceDate).getTime())) {
        return fail('invalid_credential', 'Credential issuanceDate is invalid.');
    }

    const subject = unsigned.credentialSubject;
    if (!subject || typeof subject !== 'object') {
        return fail('invalid_credential', 'Credential credentialSubject is missing.');
    }

    // Verify contributor identity DID
    if (!subject.id || typeof subject.id !== 'string') {
        return fail('invalid_contributor_did', 'Contributor DID is missing from credentialSubject.');
    }
    try {
        didKeyToPublicKey(subject.id);
    } catch {
        return fail('invalid_contributor_did', 'Contributor DID format is invalid.');
    }

    if (expectedContributorDid && subject.id !== expectedContributorDid) {
        return fail(
            'contributor_mismatch',
            'Credential contributor DID does not match expected contributor identity.'
        );
    }

    if (!subject.github || typeof subject.github !== 'string') {
        return fail('invalid_credential', 'Contributor GitHub handle is missing from credentialSubject.');
    }

    if (
        !subject.contribution ||
        typeof subject.contribution !== 'object' ||
        !subject.contribution.contributionId ||
        !subject.contribution.repoId
    ) {
        return fail('invalid_credential', 'Contribution claim metadata is incomplete.');
    }

    // Verify evidence metadata inside credentialSubject
    const subjectEvidence = subject.evidence;
    if (
        !subjectEvidence ||
        typeof subjectEvidence !== 'object' ||
        typeof subjectEvidence.evidenceHash !== 'string' ||
        !SHA256_PATTERN.test(subjectEvidence.evidenceHash)
    ) {
        return fail('invalid_evidence', 'Credential evidence hash is missing or malformed.');
    }

    // Validate proof block
    if (!proof || typeof proof !== 'object') {
        return fail('missing_proof', 'Credential proof is missing.');
    }
    if (proof.type !== PROOF_TYPE) {
        return fail('invalid_proof', `Unsupported proof type: ${proof.type || 'unknown'}.`);
    }
    if (proof.proofPurpose !== PROOF_PURPOSE) {
        return fail('invalid_proof', 'Invalid credential proofPurpose.');
    }
    if (!proof.proofValue || typeof proof.proofValue !== 'string') {
        return fail('invalid_proof', 'Credential proofValue signature is missing.');
    }

    // Resolve issuer public key
    let issuerPublicKey;
    try {
        issuerPublicKey = didKeyToPublicKey(unsigned.issuer);
    } catch {
        return fail('invalid_issuer', 'Credential issuer DID is invalid.');
    }

    if (
        !proof.verificationMethod ||
        typeof proof.verificationMethod !== 'string' ||
        (proof.verificationMethod !== unsigned.issuer &&
            !proof.verificationMethod.startsWith(`${unsigned.issuer}#`))
    ) {
        return fail('invalid_proof', 'Proof verificationMethod does not belong to credential issuer.');
    }

    const canonicalPayload = canonicalizeCredentialPayload(unsigned);
    const recomputedPayloadHash = hashCredentialPayload(unsigned);

    if (proof.payloadHash && proof.payloadHash !== recomputedPayloadHash) {
        return fail(
            'tampered_credential',
            'Credential payload hash does not match the canonicalized claims.'
        );
    }

    const signatureValid = verifyContributorSignature({
        publicKey: issuerPublicKey,
        signature: proof.proofValue,
        message: canonicalPayload
    });

    if (!signatureValid) {
        return fail(
            'invalid_signature',
            'Credential cryptographic signature verification failed.'
        );
    }

    // Verify supporting evidence against caller-supplied expectation if provided
    if (expectedEvidence) {
        if (
            expectedEvidence.evidenceHash &&
            expectedEvidence.evidenceHash !== subjectEvidence.evidenceHash
        ) {
            return fail(
                'evidence_mismatch',
                'Credential evidenceHash does not match expected evidence.'
            );
        }
        if (expectedEvidence.payload !== undefined) {
            const expectedPayloadHash = hashEvidence(expectedEvidence.payload);
            if (expectedPayloadHash !== subjectEvidence.evidenceHash) {
                return fail(
                    'tampered_evidence',
                    'Expected evidence payload does not match credential evidenceHash.'
                );
            }
        }
    }

    // Verify against persisted ContributionEvidence model if provided
    if (EvidenceModel && subjectEvidence.evidenceReference) {
        let persistedEvidence;
        try {
            persistedEvidence = await EvidenceModel.findById(subjectEvidence.evidenceReference);
        } catch {
            return fail('invalid_evidence', 'Failed to load referenced contribution evidence.');
        }

        if (!persistedEvidence) {
            return fail('evidence_not_found', 'Referenced contribution evidence record was not found.');
        }

        if (persistedEvidence.evidenceHash !== subjectEvidence.evidenceHash) {
            return fail(
                'evidence_mismatch',
                'Persisted evidence hash does not match credential evidenceHash.'
            );
        }

        if (hashEvidence(persistedEvidence.payload) !== persistedEvidence.evidenceHash) {
            return fail(
                'tampered_evidence',
                'Persisted evidence payload failed integrity verification.'
            );
        }
    }

    return {
        verified: true,
        status: 'verified',
        credentialId: unsigned.id,
        issuer: unsigned.issuer,
        contributorDid: subject.id,
        contributorGithub: subject.github,
        contributionId: subject.contribution.contributionId,
        repoId: subject.contribution.repoId,
        evidenceHash: subjectEvidence.evidenceHash,
        payloadHash: recomputedPayloadHash
    };
}
