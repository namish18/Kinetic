/**
 * Registry of supported contribution evidence schemas.
 *
 * Add a new immutable version-specific validator when introducing
 * a new evidence format. Never change the meaning of an existing version.
 */
export const CURRENT_EVIDENCE_SCHEMA_VERSION = 1;

const isPlainObject = value => {
    if (value === null || typeof value !== 'object' || Array.isArray(value)) {
        return false;
    }

    const prototype = Object.getPrototypeOf(value);
    return prototype === Object.prototype || prototype === null;
};

const evidenceSchemaValidators = new Map([
    [1, payload => {
        if (!isPlainObject(payload)) {
            return 'Evidence payload must be a plain object.';
        }

        if (payload.schemaVersion !== 1) {
            return 'Evidence payload schemaVersion must be 1.';
        }

        if (
            typeof payload.algorithmVersion !== 'string' ||
            !payload.algorithmVersion.trim()
        ) {
            return 'algorithmVersion is required.';
        }

        if (!isPlainObject(payload.scoringInputs)) {
            return 'scoringInputs must be a plain object.';
        }

        if (!isPlainObject(payload.configurationSnapshot)) {
            return 'configurationSnapshot must be a plain object.';
        }

        if (
            typeof payload.score !== 'number' ||
            !Number.isFinite(payload.score)
        ) {
            return 'A finite score is required.';
        }

        return null;
    }]
]);

export const SUPPORTED_EVIDENCE_SCHEMA_VERSIONS = Object.freeze(
    [...evidenceSchemaValidators.keys()]
);

export function isSupportedEvidenceSchemaVersion(version) {
    return Number.isInteger(version) &&
        evidenceSchemaValidators.has(version);
}

export function validateEvidencePayload(payload, version) {
    const validator = evidenceSchemaValidators.get(version);

    if (!validator) {
        return {
            valid: false,
            error: `Unsupported evidence schema version: ${version}.`
        };
    }

    const error = validator(payload);

    return {
        valid: error === null,
        error
    };
}
