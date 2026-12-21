# API integration tests — Issue #134

Status: partially implemented; production defects prevent a green integration suite.

The suite imports the existing Express application and uses Supertest, real JWT,
Passport, session middleware, MongoDB session storage, and real Mongoose models.
Each test clears collections; teardown disconnects Mongoose and stops the isolated
MongoDB process. The application bootstrap is unchanged.

## Original baseline and Node 20 discovery

Node v20.20.2, matching CI. Original command:
`node --test "test/**/*.test.js" "services/**/*.test.js" && npm run test:jest`.
Exact error: `Could not find '/Users/govindsharma/wcos/Kinetic/Kinetic/backend/test/**/*.test.js'`.
Node 20 does not expand quoted globs. Explicit recursive discovery now supplies
sorted filenames. Automatic project-wide discovery would mix Node and Jest tests.
The original restricted baseline was 659 tests: 573 passed, 40 failed, 46 cancelled;
162263.305416 ms. Unrestricted results below supersede it.

## Confirmed defects

- Owner branch retrieval returns 404 instead of 200. routes/repo.js selects only
  repositories, while organizationOwnsRepository in middleware/authorization.js
  requires the role field. The regression test uses a real organization record.
- An existing OAuth authorization invariant fails. Details and an unapplied fix
  are retained in a separate private maintainer report pending coordinated review.

Production fixes require maintainer approval under the task's scope restriction.
The failing assertions are retained; none are skipped or weakened.

## HTTP coverage inventory

All rows below have anonymous rejection tests. Organization rows additionally test contributor rejection even with an organization JWT role claim. This inventory does not imply successful owner and validation coverage for every row.

| Method | Endpoint | Permission | Additional coverage |
|---|---|---|---|
| GET | /api/auth/me | JWT | See scenario list below |
| POST | /api/auth/register-did | JWT | See scenario list below |
| GET | /api/auth/keys | JWT | See scenario list below |
| PUT | /api/auth/keys/rotate | JWT | See scenario list below |
| POST | /api/auth/keys/revoke | JWT | See scenario list below |
| GET | /api/auth/did-resolve/self | JWT | See scenario list below |
| PUT | /api/auth/wallet | JWT | See scenario list below |
| GET | /api/contribution/me | JWT | See scenario list below |
| POST | /api/contribution/credentials/issue | JWT | See scenario list below |
| GET | /api/org/contributors | Persisted organization | See scenario list below |
| GET | /api/org/info | Persisted organization | See scenario list below |
| POST | /api/org/repositories | Persisted organization | See scenario list below |
| POST | /api/org/repositories/index | Persisted organization | See scenario list below |
| GET | /api/org/repositories/:repoId/branches | Persisted organization | See scenario list below |
| PUT | /api/org/repositories/:repoId/branches | Persisted organization | See scenario list below |
| PUT | /api/org/repositories/:repoId/config | Persisted organization | See scenario list below |
| GET | /api/org/contributions/indexed | Persisted organization | See scenario list below |
| POST | /api/org/pools | Persisted organization | See scenario list below |
| POST | /api/org/pools/:poolId/deposit | Persisted organization | See scenario list below |
| GET | /api/org/pools | Persisted organization | See scenario list below |
| PATCH | /api/org/pools/:poolId | Persisted organization | See scenario list below |
| POST | /api/org/payout/propose | Persisted organization | See scenario list below |
| POST | /api/org/payout/execute | Persisted organization | See scenario list below |
| POST | /api/org/funding-epochs/ | Persisted organization | See scenario list below |
| GET | /api/org/funding-epochs/ | Persisted organization | See scenario list below |
| GET | /api/org/funding-epochs/:epochId | Persisted organization | See scenario list below |
| GET | /api/org/funding-epochs/:epochId/scores | Persisted organization | See scenario list below |
| PATCH | /api/org/funding-epochs/:epochId | Persisted organization | See scenario list below |
| POST | /api/org/funding-epochs/:epochId/activate | Persisted organization | See scenario list below |
| POST | /api/org/funding-epochs/:epochId/finalize | Persisted organization | See scenario list below |
| GET | /api/org/payouts/:payoutId | Persisted organization | See scenario list below |
| POST | /api/org/payouts/:payoutId/approve | Persisted organization | See scenario list below |
| POST | /api/org/payouts/:payoutId/cancel | Persisted organization | See scenario list below |
| POST | /api/org/payouts/:payoutId/execute | Persisted organization | See scenario list below |
| GET | /api/org/treasury/accounting | Persisted organization | See scenario list below |

GET /api/jobs/:id is conditionally protected: public jobs are public; owned jobs require JWT and matching owner. Tests cover owner results, another contributor receiving 404, and anonymous 401. POST /api/webhook/github uses signature authentication; the existing webhook suite fails to load on Node 20.

Scenarios added: actual Passport token exchange, profile and email HTTP mocks; first and returning user, duplicate prevention, token exchange/profile errors, denied and missing-code callbacks; session persistence/logout and independent agents; expired JWT and wrong signing key; repository permission/error matrix and duplicate/invalid requests; contribution job results; indexed contribution filtering/order and organization scope; epoch ownership and mutation rejection; pool ownership; payout identifier validation. OAuth state validation is not enabled by the existing strategy. JWT remains valid after session logout by current stateless design.

## Isolation and maintenance

Nock blocks HTTP/HTTPS except loopback, while a fetch guard rejects unmatched requests. Repository tests inject bounded fetch responses; Passport uses real HTTPS interception. MongoDB uses a generated local URI and test database; configuration ignores backend/.env. MongoDB binary download may be needed before application isolation begins. This does not yet enforce a raw-socket firewall for all possible IPFS transports.

Add independent scenarios to integration/api.test.js using real models; never stub authentication or model methods. Register all OAuth interceptors and assert database state after rejected mutations. Nock pending interceptors are asserted after each test. Run npm run test:integration independently when existing suites fail. No lint script is configured.

## Latest results (supersedes earlier intermediate results)

- Original suites with unrestricted local sockets: Node 659 tests, 607 passed,
  50 failed, 2 cancelled, zero skipped; 163185.687625 ms.
- Final integration: 93 tests, 91 passed, 2 failed, zero skipped/cancelled.
  Three runs: 2677.97475, 2308.739875, 2337.848375 ms.
- Corrected webhook test infrastructure: 6 passed, zero failed/skipped;
  1988.89525 ms. Awaiting WebhookDelivery.init() fixed the unique-index race.
- Jest after excluding the Node webhook file: 36 tests, 34 passed, 2 failed;
  0.955 s; exits normally. The prior leaked MongoDB process was terminated.

The standard command now runs every suite and preserves nonzero exit status.
The Node runner includes the existing webhook file; Jest excludes only that file.
All six webhook assertions are preserved. The unnecessary mock.module calls were
removed because import does not start Helia. No production behavior changed.

## Files

- backend/integration/api.test.js: real HTTP/database scenarios and GitHub mocks.
- backend/scripts/run-node-tests.js: Node 20 explicit discovery.
- backend/scripts/run-tests.js: aggregate execution without short-circuiting.
- backend/package.json: commands and Nock development dependency.
- backend/package-lock.json: reproducible dependency resolution (previously ignored).
- .gitignore: allow the requested backend lockfile to be reviewed and committed.
- backend/tests/webhook.test.js: Node 20 compatibility and index readiness.
- backend/docs/API_INTEGRATION_TESTING.md: test contract, results, limitations.

## Acceptance status

| Criterion | Status |
|---|---|
| Isolated database and real HTTP/middleware | Implemented |
| Authentication and session flows | Partial: primary flows covered; expiry matrix incomplete |
| Repository registration | Implemented; owner branch retrieval exposes a defect |
| Contribution retrieval | Implemented for queued and indexed endpoints |
| Every protected endpoint authorization | Partial: role rejection complete for static JWT routes; successful paths incomplete |
| Validation and errors | Partial: repository, credentials, OAuth and payout cases covered |
| GitHub mocking | Implemented for exercised requests |
| Complete external transport isolation | Partial: HTTPS and fetch blocked; raw transports not guarded |
| Standard test command | Implemented |
| Existing functionality preserved | No production changes; existing failures remain |
| Complete verification and documentation | Partial |

## Reproduction

```sh
cd backend
npm ci
npm run test:integration
npm run test:webhook
npm run test:jest
npm test
npm run lint --if-present
```

MongoDB binaries may require a one-time download. Local sockets must be permitted.
A nonzero integration exit is expected until the two documented production defects
are approved and fixed. Do not merge this as a completed Issue #134 solution.

## Suggested review metadata

Commit: `test(api): add database-backed API integration coverage and Node 20 runners`

PR title: `TEST-02: Add API integration coverage and reproduce authorization defects`

PR description: Adds Supertest/MongoDB integration scenarios for authentication,
GitHub OAuth, session lifecycle, repository permissions, contribution results,
and organization ownership. Corrects Node 20 discovery and the existing webhook
suite's runner/index setup. GitHub calls are intercepted. Two real regressions
remain failing: owner branch retrieval and OAuth authorization invariant. Existing scoring
failures are documented separately. Relates to #134; this is a draft contribution
and does not close the issue. No commits, pushes, or PR creation were performed.

## Existing unrestricted Node failure inventory

These failures occurred in a run that did not execute the new integration suite.
They establish independence, but each still requires source-level triage before
being labelled an application defect. Expected/actual values below come directly
from test output; scoring production code has not been modified.

- not ok 9 - contribution: the shared middleware runs first on exactly the expected routes — location: '/Users/govindsharma/wcos/Kinetic/Kinetic/backend/test/auth.test.js:269:9'; failureType: 'testCodeFailure'; error: |-; expected:; actual:
- not ok 11 - repo: the shared middleware runs first on exactly the expected routes — location: '/Users/govindsharma/wcos/Kinetic/Kinetic/backend/test/auth.test.js:269:9'; failureType: 'testCodeFailure'; error: |-; expected:; actual:
- not ok 20 - payoutLifecycle: the shared middleware runs first on exactly the expected routes — location: '/Users/govindsharma/wcos/Kinetic/Kinetic/backend/test/auth.test.js:269:9'; failureType: 'testCodeFailure'; error: |-; expected:; actual:
- not ok 25 - a valid token still cannot do what its account is not allowed to do — location: '/Users/govindsharma/wcos/Kinetic/Kinetic/backend/test/auth.test.js:313:5'; failureType: 'testCodeFailure'; error: |-; expected:; actual: 'Insufficient permissions for this resource'
- not ok 34 - protected routes — location: '/Users/govindsharma/wcos/Kinetic/Kinetic/backend/test/auth.test.js:216:1'; failureType: 'subtestsFailed'; error: '4 subtests failed'
- not ok 1 - only middleware/auth.js uses jsonwebtoken — location: '/Users/govindsharma/wcos/Kinetic/Kinetic/backend/test/auth.test.js:356:5'; failureType: 'testCodeFailure'; error: |-; expected:; actual:
- not ok 35 - source rules — location: '/Users/govindsharma/wcos/Kinetic/Kinetic/backend/test/auth.test.js:347:1'; failureType: 'subtestsFailed'; error: '1 subtest failed'
- not ok 3 - feeds indexed complexity evidence into extractPRMetrics — location: '/Users/govindsharma/wcos/Kinetic/Kinetic/backend/test/complexityAnalyzer.test.js:87:5'; failureType: 'testCodeFailure'; error: |-; expected: 0.5274; actual: 0.32525396769246884
- not ok 4 - exposes the component breakdown in the normal score explanation — location: '/Users/govindsharma/wcos/Kinetic/Kinetic/backend/test/complexityAnalyzer.test.js:116:5'; failureType: 'testCodeFailure'; error: |-; expected:
- not ok 5 - retains the legacy fallback for historical PRs without structural evidence — location: '/Users/govindsharma/wcos/Kinetic/Kinetic/backend/test/complexityAnalyzer.test.js:134:5'; failureType: 'testCodeFailure'; error: |-; expected: 0.13705609194937657; actual: 0.6852804597468828
- not ok 48 - MSTS structural complexity analysis — location: '/Users/govindsharma/wcos/Kinetic/Kinetic/backend/test/complexityAnalyzer.test.js:50:1'; failureType: 'subtestsFailed'; error: '3 subtests failed'
- not ok 66 - needsDetails: missing details, recent refresh window at most once a day, registered repos only — location: '/Users/govindsharma/wcos/Kinetic/Kinetic/backend/test/contributionIndex.test.js:111:1'; failureType: 'testCodeFailure'; error: |-; expected: false; actual: true
- not ok 70 - needsDetails: details fetched before attribution existed are fetched once more — location: '/Users/govindsharma/wcos/Kinetic/Kinetic/backend/test/contributionIndex.test.js:183:1'; failureType: 'testCodeFailure'; error: |-; expected: false; actual: true
- not ok 71 - needsDetails: details fetched before createdAt was stored are fetched once more — location: '/Users/govindsharma/wcos/Kinetic/Kinetic/backend/test/contributionIndex.test.js:202:1'; failureType: 'testCodeFailure'; error: |-; expected: false; actual: true
- not ok 82 - needsDetails backfills contribution classification on older indexed events — location: '/Users/govindsharma/wcos/Kinetic/Kinetic/backend/test/contributionIndex.test.js:469:1'; failureType: 'testCodeFailure'; error: |-; expected: false; actual: true
- not ok 2 - normalizes zero, negative, maximum and over-maximum reputation deterministically — location: '/Users/govindsharma/wcos/Kinetic/Kinetic/backend/test/contributionScoring.unit.test.js:112:9'; failureType: 'testCodeFailure'; error: |-; expected: 1; actual: NaN
- not ok 2 - calculatePRScore: weighted scoring and reputation normalization — location: '/Users/govindsharma/wcos/Kinetic/Kinetic/backend/test/contributionScoring.unit.test.js:97:5'; failureType: 'subtestsFailed'; error: '1 subtest failed'
- not ok 2 - merges partial updates without mutating the current configuration — location: '/Users/govindsharma/wcos/Kinetic/Kinetic/backend/test/contributionScoring.unit.test.js:191:9'; failureType: 'testCodeFailure'; error: |-; expected: false; actual: true
- not ok 4 - scoring weight validation and merging — location: '/Users/govindsharma/wcos/Kinetic/Kinetic/backend/test/contributionScoring.unit.test.js:173:5'; failureType: 'subtestsFailed'; error: '1 subtest failed'
- not ok 83 - backend contribution scoring unit tests — location: '/Users/govindsharma/wcos/Kinetic/Kinetic/backend/test/contributionScoring.unit.test.js:39:1'; failureType: 'subtestsFailed'; error: '2 subtests failed'
- not ok 1 - extractPRMetrics: correctly computes normalized algorithm inputs from raw PR — location: '/Users/govindsharma/wcos/Kinetic/Kinetic/backend/test/contributionServiceRegression.test.js:29:5'; failureType: 'testCodeFailure'; error: |-; expected: true; actual: false
- not ok 84 - Contribution Scoring & Metrics Regression — location: '/Users/govindsharma/wcos/Kinetic/Kinetic/backend/test/contributionServiceRegression.test.js:28:1'; failureType: 'subtestsFailed'; error: '1 subtest failed'
- not ok 1 - computeContributionScore: maintains contract shape and filters unregistered repos — location: '/Users/govindsharma/wcos/Kinetic/Kinetic/backend/test/contributionServiceRegression.test.js:107:5'; failureType: 'testCodeFailure'; error: |-; expected: true; actual: false
- not ok 2 - computeOrgContributors: aggregates contributors across organization repositories — location: '/Users/govindsharma/wcos/Kinetic/Kinetic/backend/test/contributionServiceRegression.test.js:226:5'; failureType: 'testCodeFailure'; error: |-; expected: true
- not ok 85 - API Response Contract & Compatibility Regression — location: '/Users/govindsharma/wcos/Kinetic/Kinetic/backend/test/contributionServiceRegression.test.js:106:1'; failureType: 'subtestsFailed'; error: '2 subtests failed'
- not ok 1 - refuses to derive a DID when the seed is missing — location: '/Users/govindsharma/wcos/Kinetic/Kinetic/backend/test/env.test.js:318:5'; failureType: 'testCodeFailure'; error: |-; expected:; actual:; error: 'Server-derived private key generation from GitHub ID has been removed (DID-01). Contributor keys must be generated under contributor control.'
- not ok 2 - keeps deriving the same DID from the same seed, so existing identities are unchanged — location: '/Users/govindsharma/wcos/Kinetic/Kinetic/backend/test/env.test.js:328:5'; failureType: 'testCodeFailure'; error: 'Server-derived private key generation from GitHub ID has been removed (DID-01). Contributor keys must be generated under contributor control.'
- not ok 103 - DID seed — location: '/Users/govindsharma/wcos/Kinetic/Kinetic/backend/test/env.test.js:310:1'; failureType: 'subtestsFailed'; error: '2 subtests failed'
- not ok 1 - creates and links an evidence package while scoring — location: '/Users/govindsharma/wcos/Kinetic/Kinetic/backend/test/evidence.integration.test.js:171:5'; failureType: 'testCodeFailure'; error: |-; expected: 18.3; actual: 0
- not ok 2 - preserves the original score and configuration when recalculated inputs change — location: '/Users/govindsharma/wcos/Kinetic/Kinetic/backend/test/evidence.integration.test.js:191:5'; failureType: 'testCodeFailure'; error: "Cannot read properties of null (reading 'score')"
- not ok 3 - refreshes evidence when CI finishes without the score changing — location: '/Users/govindsharma/wcos/Kinetic/Kinetic/backend/test/evidence.integration.test.js:224:5'; failureType: 'testCodeFailure'; error: "Cannot read properties of null (reading 'evidenceCID')"
- not ok 4 - does not call GitHub again once CI is final and nothing changed — location: '/Users/govindsharma/wcos/Kinetic/Kinetic/backend/test/evidence.integration.test.js:243:5'; failureType: 'testCodeFailure'; error: "Cannot read properties of null (reading 'evidenceCID')"
- not ok 5 - does not store a second package when a refresh finds the same evidence — location: '/Users/govindsharma/wcos/Kinetic/Kinetic/backend/test/evidence.integration.test.js:259:5'; failureType: 'testCodeFailure'; error: |-; expected: 2; actual: 0
- not ok 6 - keeps scoring when the score cannot be saved to MongoDB — location: '/Users/govindsharma/wcos/Kinetic/Kinetic/backend/test/evidence.integration.test.js:271:5'; failureType: 'testCodeFailure'; error: |-; expected: 18.3; actual: 0
- not ok 7 - keeps scoring and links nothing when the CID cannot be saved to MongoDB — location: '/Users/govindsharma/wcos/Kinetic/Kinetic/backend/test/evidence.integration.test.js:283:5'; failureType: 'testCodeFailure'; error: |-; expected: 18.3; actual: 0
- not ok 8 - does not report a link when no contribution record matched — location: '/Users/govindsharma/wcos/Kinetic/Kinetic/backend/test/evidence.integration.test.js:294:5'; failureType: 'testCodeFailure'; error: |-; expected: 18.3; actual: 0
- not ok 9 - keeps scoring when IPFS storage fails — location: '/Users/govindsharma/wcos/Kinetic/Kinetic/backend/test/evidence.integration.test.js:306:5'; failureType: 'testCodeFailure'; error: |-; expected: 18.3; actual: 0
- not ok 10 - keeps scoring when IPFS returns an invalid CID — location: '/Users/govindsharma/wcos/Kinetic/Kinetic/backend/test/evidence.integration.test.js:316:5'; failureType: 'testCodeFailure'; error: |-; expected: 18.3; actual: 0
- not ok 1 - publishes nothing for a private repository, and scoring is unaffected — location: '/Users/govindsharma/wcos/Kinetic/Kinetic/backend/test/evidence.integration.test.js:340:9'; failureType: 'testCodeFailure'; error: |-; expected: 18.3; actual: 0
- not ok 2 - publishes nothing when repository visibility cannot be confirmed — location: '/Users/govindsharma/wcos/Kinetic/Kinetic/backend/test/evidence.integration.test.js:353:9'; failureType: 'testCodeFailure'; error: |-; expected: 18.3; actual: 0
- not ok 3 - publishes on a later run once visibility can be confirmed — location: '/Users/govindsharma/wcos/Kinetic/Kinetic/backend/test/evidence.integration.test.js:365:9'; failureType: 'testCodeFailure'; error: "Cannot read properties of null (reading 'evidenceCID')"
- not ok 4 - never puts the GitHub token or an email into the published package — location: '/Users/govindsharma/wcos/Kinetic/Kinetic/backend/test/evidence.integration.test.js:376:9'; failureType: 'testCodeFailure'; error: "Cannot read properties of undefined (reading 'includes')"
- not ok 12 - public evidence only — location: '/Users/govindsharma/wcos/Kinetic/Kinetic/backend/test/evidence.integration.test.js:339:5'; failureType: 'subtestsFailed'; error: '4 subtests failed'
- not ok 104 - computeContributionScore evidence integration — location: '/Users/govindsharma/wcos/Kinetic/Kinetic/backend/test/evidence.integration.test.js:56:1'; failureType: 'subtestsFailed'; error: '11 subtests failed'
- not ok 1 - returns the stored evidence CID for a contribution that has one — location: '/Users/govindsharma/wcos/Kinetic/Kinetic/backend/test/orgCid.test.js:86:5'; failureType: 'testCodeFailure'; error: |-; expected: 3; actual: 0
- not ok 2 - returns null, not a made up CID, when no evidence is stored — location: '/Users/govindsharma/wcos/Kinetic/Kinetic/backend/test/orgCid.test.js:97:5'; failureType: 'testCodeFailure'; error: |-; expected: true; actual: false
- not ok 136 - computeOrgContributors uses real CIDs only — location: '/Users/govindsharma/wcos/Kinetic/Kinetic/backend/test/orgCid.test.js:33:1'; failureType: 'subtestsFailed'; error: '2 subtests failed'
- not ok 1 - scores a merged PR whose commit passed CI — location: '/Users/govindsharma/wcos/Kinetic/Kinetic/backend/test/proofOfBuild.test.js:744:5'; failureType: 'testCodeFailure'; error: |-; expected: 200; actual: 400
- not ok 2 - accepts CI that ran on the merge commit instead of the head commit — location: '/Users/govindsharma/wcos/Kinetic/Kinetic/backend/test/proofOfBuild.test.js:754:5'; failureType: 'testCodeFailure'; error: |-; expected: true; actual: false
- not ok 3 - neither scores nor pays when no CI run exists — location: '/Users/govindsharma/wcos/Kinetic/Kinetic/backend/test/proofOfBuild.test.js:769:9'; failureType: 'testCodeFailure'; error: |-; expected: 200; actual: 400
- not ok 4 - neither scores nor pays when CI failed — location: '/Users/govindsharma/wcos/Kinetic/Kinetic/backend/test/proofOfBuild.test.js:769:9'; failureType: 'testCodeFailure'; error: |-; expected: 200; actual: 400
- not ok 5 - neither scores nor pays when CI is still running — location: '/Users/govindsharma/wcos/Kinetic/Kinetic/backend/test/proofOfBuild.test.js:769:9'; failureType: 'testCodeFailure'; error: |-; expected: 200; actual: 400
- not ok 6 - neither scores nor pays when the only passing run is on another commit — location: '/Users/govindsharma/wcos/Kinetic/Kinetic/backend/test/proofOfBuild.test.js:769:9'; failureType: 'testCodeFailure'; error: |-; expected: 200; actual: 400
- not ok 7 - neither scores nor pays when the check itself fails — location: '/Users/govindsharma/wcos/Kinetic/Kinetic/backend/test/proofOfBuild.test.js:781:5'; failureType: 'testCodeFailure'; error: |-; expected: 200; actual: 400
- not ok 8 - neither scores nor pays without a GitHub token — location: '/Users/govindsharma/wcos/Kinetic/Kinetic/backend/test/proofOfBuild.test.js:789:5'; failureType: 'testCodeFailure'; error: |-; expected: 0
- not ok 9 - does not ask GitHub about a repository nobody tracks — location: '/Users/govindsharma/wcos/Kinetic/Kinetic/backend/test/proofOfBuild.test.js:797:5'; failureType: 'testCodeFailure'; error: |-; expected: 200; actual: 400
- not ok 161 - webhook payouts are gated by Proof-of-Build — location: '/Users/govindsharma/wcos/Kinetic/Kinetic/backend/test/proofOfBuild.test.js:679:1'; failureType: 'subtestsFailed'; error: '9 subtests failed'
- not ok 165 - scheduler starts an immediate run and installs a recurring timer — location: '/Users/govindsharma/wcos/Kinetic/Kinetic/backend/test/repositorySyncScheduler.test.js:75:1'; failureType: 'cancelledByParent'; error: 'Promise resolution is still pending but the event loop has already resolved'
- not ok 166 - stopping the scheduler waits for an in-flight repository sync — location: '/Users/govindsharma/wcos/Kinetic/Kinetic/backend/test/repositorySyncScheduler.test.js:103:1'; failureType: 'cancelledByParent'; error: 'Promise resolution is still pending but the event loop has already resolved'
- not ok 5 - syncIndex: independent review target selection fetches reviews for historical PRs with fresh details — location: '/Users/govindsharma/wcos/Kinetic/Kinetic/backend/test/reviewAttribution.test.js:608:5'; failureType: 'testCodeFailure'; error: |-; expected: 0; actual: 1
- not ok 6 - syncIndex: failed review endpoint never overwrites previously stored review data — location: '/Users/govindsharma/wcos/Kinetic/Kinetic/backend/test/reviewAttribution.test.js:684:5'; failureType: 'testCodeFailure'; error: |-; expected: 1; actual: 2
- not ok 171 - Contribution Indexing Integration & Workflow — location: '/Users/govindsharma/wcos/Kinetic/Kinetic/backend/test/reviewAttribution.test.js:426:1'; failureType: 'subtestsFailed'; error: '2 subtests failed'
- not ok 1 - extracts the same PR metrics — location: '/Users/govindsharma/wcos/Kinetic/Kinetic/backend/test/scoring.parity.test.js:19:5'; failureType: 'testCodeFailure'; error: |-; expected: 0.6064255429650314; actual: 0.6852804597468828
- not ok 2 - gives the same final score with reputation and no velocity penalty — location: '/Users/govindsharma/wcos/Kinetic/Kinetic/backend/test/scoring.parity.test.js:28:5'; failureType: 'testCodeFailure'; error: |-; expected: 0.7932851085930063; actual: 0.8090560919493766
- not ok 3 - gives the same final score with the velocity penalty applied — location: '/Users/govindsharma/wcos/Kinetic/Kinetic/backend/test/scoring.parity.test.js:35:5'; failureType: 'testCodeFailure'; error: |-; expected: 0.8456; actual: 0.8624
- not ok 6 - keeps the algorithm version and configuration — location: '/Users/govindsharma/wcos/Kinetic/Kinetic/backend/test/scoring.parity.test.js:57:5'; failureType: 'testCodeFailure'; error: |-; expected: 'msts-v2.1.0'; actual: 'msts-v2.0.0'
- not ok 175 - scoring behaviour is unchanged — location: '/Users/govindsharma/wcos/Kinetic/Kinetic/backend/test/scoring.parity.test.js:18:1'; failureType: 'subtestsFailed'; error: '4 subtests failed'

## Final standard-command observation

`npm test` executed all three suites and exited 1:

| Runner | Tests | Passed | Failed | Cancelled | Skipped | Duration |
|---|---:|---:|---:|---:|---:|---:|
| Node existing + webhook | 665 | 611 | 52 | 2 | 0 | 163415.945208 ms |
| Jest | 36 | 34 | 2 | 0 | 0 | 0.808 s |
| New integration | 93 | 91 | 2 | 0 | 0 | 2779.393292 ms |
| Total | 794 | 736 | 56 | 2 | 0 | Per-runner times above |

This aggregate began before the webhook index-readiness correction. Its two
webhook failures were subsequently resolved in the dedicated 6/6 passing run;
the aggregate has not been rerun after that last fixture correction. Do not
interpret these counts as a fully green final baseline. Existing tests total
701 (665 Node plus 36 Jest); new integration tests total 93.

Final process inspection found no remaining temporary MongoDB or test runners.
`git diff --check` and Node syntax checks passed. `npm run lint --if-present`
completed; no lint script exists. No coverage instrumentation was run. No
production files, frontend files, scoring logic, commits or remote branches were
changed. Approval for the two targeted production fixes has been requested and
remains pending; all other outstanding coverage is marked partial above.

## Final resumed verification

The HTTP listener guard now hooks `http.Server.prototype.listen`, which is the
prototype Express/Supertest uses. It registers only the actual dynamically bound
127.0.0.1 port; net sockets may connect only to registered HTTP listeners or the
exact MongoDB memory-server port. Unix sockets, unrelated loopback services,
external addresses, TLS to unregistered ports, and UDP are rejected. The check
explicitly rejects 127.0.0.1:27017. `fetch` rejects by default. Passport OAuth
requests use Nock; unmatched interceptors fail and pending interceptors are
checked after each case. Flow and Helia SDK imports resolve to strict fixtures
inside the integration worker. These fixtures fail on unrecognized operations.
All process patches are restored in test teardown. MongoDB memory-server binary
bootstrap occurs before the guard is installed and uses the separate binary
setup path.

Three latest sequential integration runs: 110 tests each, 108 passed and the two
upstream regression tests failed; zero cancelled/skipped. Durations: 3446.3225,
2375.754292, and 2405.728125 ms. The otherwise identical isolated upstream
worktree with only the proposed patch applied passed 110/110 in 3001.408167 ms.
The clean upstream production source without that patch failed the same two tests
(98 pass, 2 fail out of 100 at that checkpoint).

Added success-path coverage for wallet/key routes, organization job enqueue,
repository configuration and persistence, pool deposit/status/persistence,
DID signing and revocation, DID registration and key rotation, credential issue
and verification, complete epoch lifecycle, payout lifecycle mutations, treasury
summary, and payout proposal job creation. The final endpoint inventory and
coverage limits below reflect test behavior, not inferred source annotations.

The complete final `npm test` run is still executing because existing Node tests
contain long 10–40 second database buffering delays. Its exact final counts are
recorded once the process finishes; no early success is asserted. Re-run
`git diff --check` after that verification. The separate private security report
and candidate patch remain outside the working tree under `/tmp/kinetic-134-private`.

Final complete standard command result after the guard fix: existing Node runner
665 tests, 613 passed, 50 failed, 2 cancelled, zero skipped (2778201.428792 ms);
Jest 36 tests, 34 passed, 2 failed (0.773 s); integration 110 tests, 108 passed,
2 failed, zero cancelled/skipped (2752.88425 ms). The 50 Node failures include
2 additional passes compared with the clean upstream Node run, likely because
adding the Node webhook suite initializes its isolated test server before runner
execution. All 50 failures and both cancellations are in existing tests; no new
suite failure category beyond the two reproduced upstream regressions was
observed. Existing Node failures include scoring, proof-of-build, repository
scheduler/review, and evidence tests. Jest's two impact expectations are present
on clean upstream. Aggregate command ran every suite and returned nonzero.

Final repeat runs after strict guard correction: 108/110 in 3446.3225,
2375.754292, and 2405.728125 ms. Dedicated webhook: 6/6 in 1987.7095 ms.
`git diff --check`, syntax checks, and available lint command passed; there is no
configured lint script. The proposed isolated patch passes 110/110. No production
fix is applied to this branch.
