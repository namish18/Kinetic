# Continuous integration

CI runs on every push to `main` and every pull request targeting `main`
(see `.github/workflows/ci.yml`). A failing test fails the workflow run —
there is no `continue-on-error` anywhere, so red checks mean something
actually broke.

## Jobs

| Job | What it runs |
|---|---|
| `Backend (Test)` | `npm test` in `backend/` (Node test runner suites plus the Jest scoring suites), plus `npm run lint --if-present` |
| `Frontend (Lint & Build)` | `npm run lint` and `npm run build` in `frontend/`, plus `npm test --if-present` (the frontend has no test script yet, so that step is a no-op for now) |
| `Flow Contracts (Test)` | `flow test cadence/tests/KineticPayout_test.cdc` in `backend/flow/`, using a pinned Flow CLI version downloaded from the official `onflow/flow-cli` releases |

Dependencies install with `npm ci` when a `package-lock.json` is present
and fall back to `npm install` otherwise. No lockfiles are committed yet,
so CI currently takes the `npm install` path — committing lockfiles for
`backend/` and `frontend/` would make installs reproducible and let the
existing npm cache in CI actually hit.

## Running the same checks locally

```sh
# Backend tests
cd backend && npm install && npm test

# Frontend lint + build
cd frontend && npm install && npm run lint && npm run build

# Flow contract tests (needs the Flow CLI, see below)
cd backend/flow && flow test cadence/tests/KineticPayout_test.cdc
```

To install the same Flow CLI version CI uses:

```sh
curl -fsSL -o /tmp/flow-cli.tar.gz "https://github.com/onflow/flow-cli/releases/download/v2.19.0/flow-cli-v2.19.0-linux-amd64.tar.gz"
tar -xzf /tmp/flow-cli.tar.gz -C /tmp flow-cli
sudo install -m 0755 /tmp/flow-cli /usr/local/bin/flow
```

(Adjust the archive name for your OS/arch; the release also ships
darwin-arm64, darwin-amd64, linux-arm64 and windows builds. Note the
binary inside the tarball is named `flow-cli`.)

## Known issue: Flow contract tests do not load yet

Running `flow test` against the current `KineticPayout.cdc` fails before
any test executes:

```
error: impure operation performed in view context
   --> 0000000000000001.KineticPayout:154:19
```

`getTreasurySummary()` is marked `view` but reads `self.vault.balance`,
which current Cadence rejects in a view context. This is a pre-existing
contract bug, not a CI problem — the new `Flow Contracts (Test)` job
surfaces it in CI until the contract is fixed (tracked separately from
this CI change). Expect that job to be red until then; the backend and
frontend jobs are unaffected.
