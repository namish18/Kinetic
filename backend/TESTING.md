# Backend testing

The backend uses Node's built-in test runner for the `backend/test/` and
`backend/services/` suites, and Jest for the existing scoring-dimension
specifications in `backend/tests/`.

## Run the complete backend test suite

From the repository root:

```sh
cd backend
npm install
npm test
```

Or run the suites individually:

```sh
# Node test-runner suites
node --test "test/**/*.test.js" "services/**/*.test.js"

# Jest scoring-dimension suites
npm run test:jest
```

The tests use fixed fixtures and in-memory stubs/mocks. Unit tests for scoring,
reputation, weight validation and contribution processing do not call live
GitHub, IPFS or blockchain services. A non-zero test exit code fails
`npm test` and the backend CI job.

## Adding tests

- Use `node:test` and `node:assert/strict` for new backend unit tests.
- Keep scoring inputs and timestamps fixed so results are repeatable.
- Stub persistence through injected stores or model methods.
- Mock `globalThis.fetch` in tests that exercise GitHub-backed services, and
  restore it in `afterEach`/ `finally` blocks.
- Do not change scoring formulas or API contracts merely to make tests pass.

## TEST-06: IPFS evidence verification (offline)

From the repository root, install backend dependencies once, then run:

```sh
cd backend
npm ci
node --test test/ipfsEvidenceVerification.test.js
# Run with the full backend test matrix:
npm test
```

The TEST-06 suite uses Node's built-in test runner. It registers
`integration/helpers/loader.js` before loading the DID and evidence services;
the loader replaces `helia` and `@helia/json` with the in-memory
`integration/helpers/ipfs-fixture.js`. No public gateway, pinning provider,
real IPFS daemon, or MongoDB server is required. Unexpected external
gateway requests are rejected by the test's `fetch` stub; pinning service
environment variables are cleared and restored.

### What is verified

- Deterministic DAG-JSON fixture writes and CID-based reads for evidence
  packages and DID documents (CIDv1, dag-json codec `0x0129`, SHA-256).
- A content-derived CID matches the original fixture bytes, and rehashing
  changed content produces a different CID.
- Invalid, fallback, and unavailable CIDs; missing blocks; offline gateways;
  malformed gateway JSON; storage/pinning errors.
- Correct linking of evidence CIDs and digests to contribution records;
  failed storage and failed persistence never claim a successful new link.
- Fallback from one gateway to another without contacting live gateways.

**Important limitation:** A parseable CID alone is not proof of content
integrity. The tests independently rederive the expected CID for *fixture*
payloads. The current `retrieveFromGateways()` returns the gateway's JSON
without verifying it against the requested CID; the corruption case
deliberately demonstrates this limitation by detecting an independently
calculated CID mismatch. These tests do **not** assert that production
gateway retrieval rejects tampered JSON. Adding that validation requires a
separately scoped production change.

The fixture uses `JSON.stringify()` to mirror the existing in-memory test
adapter; it is not a substitute for validating arbitrary DAG-JSON network
blocks from real IPFS peers. Production storage code and evidence formats
remain unchanged.
