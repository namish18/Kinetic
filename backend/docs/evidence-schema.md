# Contribution Evidence Schema

## Version 1

Every version 1 evidence payload contains:

| Field | Type | Description |
|---|---|---|
| `schemaVersion` | Number | Must be `1`. |
| `algorithmVersion` | String | Required, non-empty scoring algorithm version. |
| `scoringInputs` | Object | Inputs used to calculate the contribution score. |
| `configurationSnapshot` | Object | Configuration used during score calculation. |
| `score` | Number | Finite contribution score. |

## Validation and verification

- New evidence uses `CURRENT_EVIDENCE_SCHEMA_VERSION`.
- Stored payloads are validated using the validator for their own schema version.
- The evidence record and score record schema versions must match.
- Unsupported versions and malformed payloads fail verification.
- Evidence hashes continue to use canonical JSON and SHA-256.

## Backward compatibility and versioning

- Version 1 field meanings and validation rules must remain unchanged.
- Add a new version-specific validator when the evidence format changes.
- Keep older validators registered to verify previously stored evidence.
- Never interpret a missing or unsupported version as version 1.
- A mismatch between the evidence and score record versions fails verification.
