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
