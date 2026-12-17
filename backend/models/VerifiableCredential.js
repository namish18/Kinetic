import mongoose from 'mongoose';

const SHA256_REGEX = /^[a-f0-9]{64}$/;

const verifiableCredentialSchema = new mongoose.Schema(
    {
        credentialId: {
            type: String,
            required: true,
            unique: true,
            immutable: true
        },
        schemaVersion: {
            type: Number,
            default: 1,
            required: true,
            immutable: true
        },
        type: {
            type: [String],
            required: true,
            immutable: true
        },
        issuer: {
            type: String,
            required: true,
            immutable: true,
            index: true
        },
        issuanceDate: {
            type: String,
            required: true,
            immutable: true
        },
        contributorDid: {
            type: String,
            required: true,
            immutable: true,
            index: true
        },
        contributorGithub: {
            type: String,
            required: true,
            immutable: true,
            index: true
        },
        contributorGithubId: {
            type: String,
            default: null,
            immutable: true
        },
        contributionId: {
            type: String,
            required: true,
            immutable: true,
            index: true
        },
        repoId: {
            type: String,
            required: true,
            immutable: true,
            index: true
        },
        orgId: {
            type: String,
            default: null,
            immutable: true
        },
        evidenceReference: {
            type: mongoose.Schema.Types.Mixed,
            default: null,
            immutable: true
        },
        evidenceHash: {
            type: String,
            required: true,
            immutable: true,
            match: SHA256_REGEX
        },
        credentialSubject: {
            type: mongoose.Schema.Types.Mixed,
            required: true,
            immutable: true
        },
        proof: {
            type: mongoose.Schema.Types.Mixed,
            required: true,
            immutable: true
        },
        credentialHash: {
            type: String,
            required: true,
            unique: true,
            immutable: true,
            match: SHA256_REGEX
        },
        credential: {
            type: mongoose.Schema.Types.Mixed,
            required: true,
            immutable: true
        },
        createdAt: {
            type: Date,
            default: Date.now,
            immutable: true
        }
    },
    {
        versionKey: false,
        timestamps: false
    }
);

verifiableCredentialSchema.index(
    { contributorDid: 1, repoId: 1, contributionId: 1 }
);

// Application-level protection against modifying or deleting issued credentials.
for (const operation of [
    'updateOne',
    'updateMany',
    'findOneAndUpdate',
    'replaceOne',
    'deleteOne',
    'deleteMany',
    'findOneAndDelete'
]) {
    verifiableCredentialSchema.pre(operation, function () {
        throw new Error(
            'Verifiable credentials are immutable and cannot be modified or deleted.'
        );
    });
}

export default mongoose.model(
    'VerifiableCredential',
    verifiableCredentialSchema
);
