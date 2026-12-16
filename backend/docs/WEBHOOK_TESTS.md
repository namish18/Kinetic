# TEST-03 webhook test report

Issue: [#135](https://github.com/namish18/Kinetic/issues/135). Reviewed source: `e82b790`, branch `test/github-webhook-security`.

**Status: approved webhook security fixes implemented.** The original integrity baseline was 70 tests: 58 passed, 12 failed. Payload validation resolved ten malformed-payload failures; the logical PR claim resolved both replay failures. The current suite contains 83 tests, including stale-owner and Flow-caller compatibility regressions. No security assertions are skipped, disabled or inverted.

## Repository analysis

- `server.js` captures `req.rawBody` in `express.json({ verify })`, then mounts the router at `/api/webhook`. `POST /api/webhook/github` is the entry point. Parser errors use `requestLogger` and `apiErrorHandler`.
- `middleware/verifyWebhookSignature.js` computes HMAC-SHA256 and compares the complete `sha256=<hex>` value with `crypto.timingSafeEqual`, after checking equal lengths. Missing/invalid signatures return 401. A missing server secret returns 500. The JSON stack preserves original bytes; the middleware also has a reserialization fallback when `rawBody` is absent.
- `middleware/claimWebhookDelivery.js` inserts a `processing` receipt. `models/WebhookDelivery.js` has a unique `deliveryId` index. Duplicate-key errors trigger an atomic conditional `failed → processing` update. Other existing receipts return a 200 duplicate acknowledgement. A response `finish` listener sets `processed` for responses below 500 and `failed` for 5xx responses.
- `middleware/validateGitHubPullRequest.js` runs after signature verification but before the transport receipt claim and route handler. It checks the pull-request envelope, repository full name, merge flag, and the handled merge's PR number, contributor login, base branch, nonnegative integer metrics, and label objects. Malformed pull-request payloads receive a controlled 400 JSON error without creating a receipt. Unsupported events still pass through to the existing acknowledgement; valid unmerged events remain acknowledged and are receipted.
- `models/WebhookPRClaim.js` stores logical claims separately from delivery receipts. Its unique compound index is `(organizationId, repositoryFullName, pullRequestNumber)`. `services/webhookPRClaims.js` creates and verifies that index before acquisition, uses atomic insert/CAS transitions, and fences owners with random tokens and leases.
- The route claims a tracked PR after organization/repository/branch checks and before Proof-of-Build or scoring. Expired `pre_submission` claims can be reclaimed atomically. Before saving computed reputation, the owner transitions to `effects_started`; that state is never reclaimed and expires to `indeterminate`. A `submitting` claim that outlives its lease also becomes `indeterminate`.
- `flowService.proposePayout` preserves its successful return shape. The webhook passes `{ classifyOutcome: true }`; only in that mode are local credential/address/amount failures typed `pre_submission`, while errors after `fcl.mutate` invocation are typed `indeterminate`. Other existing callers retain their prior thrown-error behavior. Ambiguous outcomes are never automatically resubmitted.
- Only `pull_request` is handled, and only `action === 'closed'` with boolean `merged === true` enters scoring. Other events and unmerged PRs receive 200 acknowledgements.
- The handler queries a registered organization/repository and target branch, then verifies GitHub Actions on the head or merge commit through `services/proofOfBuild.js`. A nonverified result is acknowledged without scoring/payout. The actual proof implementation lists and independently confirms the run.
- It extracts PR metrics, reads or computes historical reputation, optionally saves the user reputation, and calls the real scorer. A positive payout with a linked wallet invokes `flowService.proposePayout`. That service submits and waits for a Flow transaction to seal.
- This webhook route does **not** write `Contribution`, `ContributionEvent`, `ContributionScore`, or `Payout` records. `multiRepoIndexer.js` separately persists `Contribution` records, keyed uniquely by organization/repository/contribution ID. `Payout` has a unique contribution/epoch index, but the webhook does not use it. A payout proposal is not a settled transfer.
- `npm test` runs Node's built-in test runner over `test/*.test.js`; CI uses Node 20 and that command. Other files under `tests/` use mixed Node/Jest conventions. `npm run test:webhook` invokes Jest and does not provide the standard Node test path. The old `tests/webhook.test.js` is outside standard discovery and uses `mock.module` without the necessary runtime support.
- README, CONTRIBUTING, security assumptions, threat model, known limitations, backend structure, models, relevant existing tests, and CI were reviewed. No applicable `AGENTS.md` was found. The maintainer's assignment already authorizes deterministic webhook tests; no additional assignment request was sent.

## Files and testing strategy

The original four test artifacts remain, with the test file expanded for logical claims and typed retry behavior.

| New file | Purpose |
| --- | --- |
| `test/webhook.test.js` | HTTP integration tests discovered by the existing standard command |
| `test/fixtures/webhook.js` | Fresh merged/opened/unmerged payload factories, malformed inputs, CI runs, deterministic test-only secret, byte-based HMAC helper |
| `test/helpers/webhookHarness.js` | Isolated real MongoDB, real indexes and delivery middleware, HTTP app assembly, external service boundaries, state/write assertions and cleanup |
| `docs/WEBHOOK_TESTS.md` | Coverage, findings, validation, setup and review guidance |

Production files created or changed: `models/WebhookPRClaim.js`, `services/webhookPRClaims.js`, `middleware/validateGitHubPullRequest.js`, `routes/webhook.js`, and `services/flowService.js`. Test support also changed in `test/helpers/webhookHarness.js` and `test/logger.test.js`; assertions and regression cases are in `test/webhook.test.js`.

The harness uses the repository's existing Express, Supertest, Mongoose, mongodb-memory-server and `node:test` dependencies. It mounts the actual router with the webhook-relevant parser/logger/error stack from `server.js`. Importing the whole server would also start database initialization, OAuth, Helia and process signal handlers; those unrelated components are excluded. This means future server middleware changes must also be reflected in the harness.

Signature verification, delivery claiming, logical PR claiming, MongoDB uniqueness/conditional updates, Proof-of-Build and scoring execute real production code. Only GitHub HTTP responses, historical reputation lookup and the Flow submission boundary are substituted. The concurrency tests use the real MongoDB unique index and do not mock claim acquisition. A small number of failure-path tests inject one database write failure; the real state transitions and retry path then run against MongoDB.

Business-state snapshots include users, contributions, events, scores, evidence and payout documents. MongoDB command monitoring also detects insert/update/delete/find-and-modify operations, including no-op writes. The Flow boundary records calls and simulated proposals. Delivery audit receipts are separate from business records: authenticated unsupported or eligible events may acquire a receipt; rejected signatures and malformed pull-request payloads stop before receipt creation.

The database is created privately for this file, ignoring both `MONGODB_URI` and `TEST_MONGO_URI`. Collections and mocks reset for every test. Cleanup bypasses the immutable evidence model only when deleting test fixtures. Indexes remain real. `finish` writes are awaited through a pass-through observer. MongoDB, HTTP resources and environment overrides are cleaned up. Unexpected external fetches fail the test; no GitHub/Flow credentials or real transactions are used.

## Coverage and observed behavior

“DB” below means business collections unless explicitly labeled receipt. Proposal counts refer to the isolated Flow substitute, not live transactions.

| Scenario | Expected | Actual | Result | DB effects | Payout effects |
| --- | --- | --- | --- | --- | --- |
| Deterministic secret | Meets configured secret requirements | Accepted by secret validator | Pass | None | None |
| Valid merged PR | Verified CI, positive score, correct recipient/amount | Real proof/scoring path executed | Pass | One reputation update when initially zero; processed receipt | One proposal |
| Contribution persistence ownership | Do not add a second persistence path | Webhook does not write Contribution; repository indexer owns its upserts | Pass | No Contribution write | Existing payout call proceeds |
| Formatted/Unicode JSON | Verify exact transmitted bytes | Both accepted | Pass | Receipt only | One each |
| Wrong HMAC/secret; missing/empty/malformed/prefix/length/nonhex signatures | Reject before processing | 401, no business calls | Pass | No records or writes, including receipts | Zero calls/proposals |
| Tampered body; signature for reserialized JSON | Reject | 401 | Pass | No records or writes | Zero |
| Missing server secret | Fail closed | Controlled 500 | Pass | None | Zero |
| Missing/empty/blank delivery ID | Reject after authenticating | Controlled 400 | Pass | None | Zero |
| Unsupported/missing event | Ignore | 200 acknowledgement | Pass | Receipt only | Zero |
| Opened/closed-unmerged PR | Ignore | 200 acknowledgement | Pass | Receipt only | Zero |
| Malformed JSON, null, scalar | Controlled parser rejection | 400 | Pass | No business effects; parser rejects before receipt where applicable | Zero |
| Empty body/object, array | Reject malformed pull-request envelope | Controlled 400 JSON error | Pass | No receipt or business state | Zero |
| Missing action/PR/repository/base/contributor; other malformed shapes | Reject before business processing | Controlled 400 JSON error | Pass | No business reads/writes, reputation, or score | Zero |
| Missing PR number | Reject before DB, proof, score and payout | Controlled 400 | Pass | No business effects | Zero |
| String PR number | Reject wrong field type before downstream work | Controlled 400 | Pass | No business effects | Zero |
| Missing contributor login | Reject before user query and reputation fallback | Controlled 400 | Pass | No business effects | Zero |
| Numeric contributor login | Reject wrong field type before downstream work | Controlled 400 | Pass | No business effects | Zero |
| Object contributor login | Reject invalid field before query | Controlled 400; operator object never reaches Mongo filter | Pass | No reputation mutation or business writes | Zero |
| String additions | Reject invalid numeric type before scoring/payout | Controlled 400 | Pass | No business effects | Zero |
| Untracked repository/branch | No scoring or payout | Gate holds | Pass | Receipt only | Zero |
| Failed/pending/missing/wrong-commit CI; missing token/commits | No scoring or payout | Gate holds | Pass | Receipt only | Zero |
| Successful merge-commit CI | Accept eligible merge | Verified | Pass | Receipt only | One |
| No linked wallet | Score without submitting | `flowStatus: skipped` | Pass | Receipt only | Zero |
| Same ID repeatedly; simulated lost successful response | No repeated business effects | Duplicates acknowledged | Pass | One receipt; reputation updated once; snapshots unchanged on retry | One total |
| Concurrent same ID | One processing owner | One handler and four duplicates | Pass | One receipt; business snapshot unchanged | One total |
| Failed pre-effect attempt with concurrent retries | One successful reclaim | Three duplicates and one retry owner | Pass | One receipt transitions failed → processed | One total |
| Failed database claim | Stop before handler | Controlled 500 | Pass | None | Zero |
| Same PR, different ID (sequential) | At most one payout invocation | Second request is acknowledged from the completed claim | Pass | Two delivery receipts; one logical claim | One mock call |
| Same PR, different ID (concurrent) | Atomic logical claim allows one handler | Unique-index insert elects one handler | Pass | Two delivery receipts; one logical claim | One mock call |
| Different PR number/repository/organization | Independent contributions do not block one another | Compound identity admits each distinct key | Pass | Separate logical claims | One proposal per eligible PR |
| Simulated Flow acceptance then timeout | Unknown outcome cannot be resubmitted | Claim becomes indeterminate; same and new delivery IDs are acknowledged | Pass; outcome remains simulated | One reputation update; processed receipt; indeterminate claim | One simulated submission; chain state unverified |
| Flow failure typed before submission | Safe retry without duplicate payout | Claim moves `submitting → retryable → processed` | Pass | One logical claim; reputation update is not repeated | Two boundary calls; one proposal |
| Stale pre-submission claim | Recover only when no payout submission began | Lease expiry permits atomic takeover with a new owner token | Pass | One claim, attempts incremented | One proposal |
| Stale owner after reputation side effects start | Never let an expired owner and replacement both write or submit | `effects_started` expiry becomes indeterminate; original owner cannot transition to Flow submission | Pass | One reputation save at most; claim retained as indeterminate | Zero duplicate submissions |
| Stale submitting claim | Never retry a possibly submitted payout | Lease expiry moves claim to `indeterminate` | Pass | Claim retained as indeterminate | Zero new submission calls |
| Database claim/transition failure | Fail closed before payout and keep retry state safe | Claim write error blocks proof/payout; transition error permits safe retry | Pass | Real DB constraints remain active; injected single write failures only | Zero calls until retry wins claim |

Malformed tests separate parser rejection, controlled validation errors, acknowledgements and server errors. Rejected malformed payloads stop before delivery receipts, logical claims, business queries, writes, scoring and payout calls. Flow timeout tests use simulated boundary outcomes and make no claim about on-chain state.

## Security findings and implementation status

### Assertion integrity audit

The original staged tests required malformed inputs to cause no business processing. The subsequent working-tree edits changed six assertions so the tests passed while production behavior remained unchanged:

| Scenario | Original staged assertion | Prior working-tree assertion | Latest assertion |
| --- | --- | --- | --- |
| Missing PR number | Expected two user lookups and one payout invocation | Same behavior accepted | Controlled 400 before business queries and downstream effects; passes |
| String PR number | Expected two user lookups and one payout invocation | Same behavior accepted | Controlled 400 before business queries and downstream effects; passes |
| Object contributor login | Expected one reputation write as observed behavior | Same unsafe mutation accepted by the test | Controlled 400 before Mongo query; no reputation mutation; passes |
| String additions | Expected two user lookups and one payout invocation | Same behavior accepted | Controlled 400 before scoring/payout; passes |
| Missing contributor login | Expected lookup plus fallback reputation calculation, with no write/payout for this walletless fixture | Same behavior characterized as harmless | Controlled 400 before database/reputation work; passes |
| Numeric contributor login | Expected lookup plus fallback reputation calculation, with no write/payout for this walletless fixture | Same behavior characterized as harmless | Controlled 400 before database/reputation work; passes |

The staged and prior working-tree versions both encoded current insecure behavior as expected results, which is why those tests passed. Restored assertions require invalid merged-PR fixtures to stop before user/organization queries, reputation calculation, proof checks, business writes, scoring, or payout-boundary calls. After maintainer approval, a webhook-local validator was added and all malformed-payload cases now pass these assertions. Parser rejections, controlled 400 validation errors, and successful acknowledgements remain separate response outcomes.

1. **Resolved in this branch: replay across delivery IDs.** `WebhookPRClaim` uses a real unique compound index on registered organization ID, repository full name and positive PR number. Atomic insert/CAS transitions prevent sequential and concurrent duplicate PR requests from reaching proof, scoring or payout after another owner completes or holds the claim. Same-delivery receipts remain unchanged.
2. **Resolved in this branch: payload validation and Mongo query injection.** Before the fix, `pull_request.user.login` reached `User.findOne` unvalidated; `{ "$ne": null }` changed the real Mongo query and the fixture demonstrated an unintended reputation write. Missing/string PR numbers and string metrics could reach payout submission; missing/numeric logins could reach reputation lookup/calculation. The validator now rejects these before receipts, claims, queries or mutations. All related assertions pass.
3. **Ambiguous Flow outcome is blocked from automatic retry; chain outcome remains unverified.** A test double records a simulated acceptance then throws. The logical claim becomes `indeterminate`; retries using either delivery ID are acknowledged without a second payout-boundary call. This confirms route behavior only. It does not establish that Flow accepted a transaction or what chain state exists; no reconciliation is implemented.
4. **Contribution persistence is not a webhook defect under the current architecture.** The webhook scores and proposes; `services/multiRepoIndexer.js` owns contribution upserts. Issue #135 does not explicitly require direct webhook persistence. The corrected test documents that boundary and does not require a second write path.

No HMAC bypass was observed through the JSON parser stack. Remaining limits include the signature middleware's reserialization fallback if `rawBody` is absent, delivery receipts stuck in `processing` after a crash, external Flow settlement, and no transaction ID persistence or chain reconciliation. Expired five-minute `pre_submission` claims can be reclaimed. Once a claim enters `effects_started` or `submitting`, expiry makes it `indeterminate` and not reclaimable. Completed and indeterminate claims have no TTL. If unique-index creation fails, claim acquisition fails closed before proof or payout work and can retry index creation on a later request.

## Production implementation status

**Payload validation:** `middleware/validateGitHubPullRequest.js` runs after signature verification and before delivery claiming. It validates JSON record shapes and required primitive fields; for a closed, merged PR it additionally requires a positive safe integer PR number, nonempty contributor login and base branch, safe nonnegative integer scoring metrics, and an array of label records with nonempty names. It returns `{ error: 'Invalid GitHub pull_request payload.' }` with HTTP 400 and creates no receipt or claim. Signature verification remains first. Non-pull-request events bypass this validator and preserve the existing unsupported-event acknowledgement. A valid unmerged pull request remains acknowledged. Proof-of-build commit SHAs remain optional; absence fails the eligibility gate without scoring.

**Logical replay protection:** `WebhookDelivery` remains dedicated to actual GitHub delivery IDs. A new `WebhookPRClaim` collection has a unique compound index `(organizationId, repositoryFullName, pullRequestNumber)`. The route creates one claim after verifying a tracked repository and branch; the database index elects one owner across processes. Repeated/completed/active logical claims are acknowledged without repeating proof, reputation, scoring or payout. `Contribution` and `Payout` are not repurposed.

Claim states are `processing`, `processed`, `retryable`, and `indeterminate`; stages are `pre_submission`, `effects_started`, `submitting`, and `complete`. Each active owner has a random token and lease. All transitions use conditional Mongo updates on owner token and current state. An expired five-minute `pre_submission` claim can be reclaimed because no business mutation or payout attempt has started. Immediately before saving computed reputation, the route atomically advances to `effects_started`. That stage is never reclaimed: expiry moves it to `indeterminate`, preventing a replacement worker from performing the same work while the original may resume. Before calling Flow, the route atomically marks `submitting` and extends the lease to 30 minutes. The webhook passes `{ classifyOutcome: true }` to `flowService.proposePayout`: only failures known to occur before `fcl.mutate` are typed `pre_submission`; errors after invocation may have begun are `indeterminate`. Other callers preserve their prior error behavior and the successful return shape is unchanged. A typed safe failure allows a conditional `retryable` transition. Success becomes `processed`; an unknown outcome becomes `indeterminate`, is acknowledged to stop delivery retries, and blocks different delivery IDs too. If writing the indeterminate status fails, the persisted active stage still blocks retries and a later request promotes it after lease expiry. No payout formula, transaction, contract, or chain reconciliation was changed.

Index creation is explicitly awaited on the first claim acquisition in each process. A failure returns an error before proof or payout processing; the cached initialization promise resets so a later request can retry. Completed and indeterminate claims are retained indefinitely; operations must monitor collection growth. No contribution or payout records were repurposed, and no payout-intent or transaction-reconciliation persistence was added. Scoring/payout formulas and contracts remain unchanged.

## Running locally and in CI

From `backend`, install the existing dependencies normally with `npm install`. The mongodb-memory-server postinstall provisions its MongoDB binary. For an offline run, provision dependencies and that binary in advance. Tests explicitly disable runtime binary downloads; a missing binary is an environment error, not a skipped test. An installed binary may also be selected with `MONGOMS_SYSTEM_BINARY`. Do not point a test at an external database.

If installation used `--ignore-scripts`, provision the MongoDB binary once during setup:

```sh
node --input-type=module -e 'import { MongoMemoryServer } from "mongodb-memory-server"; const mongo = await MongoMemoryServer.create({ instance: { args: ["--nounixsocket"] } }); await mongo.stop();'
```

Then run:

```sh
node --test test/webhook.test.js
npm test
npm run lint --if-present
```

To match CI's runtime, install and use Node 20 before installing dependencies. For example, with `nvm` available:

```sh
nvm install 20
nvm use 20
node --version  # should report v20.x
cd backend
npm install
node --test test/webhook.test.js
npm test
```

CI uses Node 20, installs backend dependencies, then runs `npm test`. On a fresh machine, run `npm install` without `--ignore-scripts` so MongoDB and native dependencies can install/build. These commands were not run under Node 20 here; only Node 26.13.0 was available.

The new tests require no runner flags or package changes and are automatically included by CI's existing `npm test`. CI's Node 20 environment is unavailable in this session; local validation used Node 26.13.0/npm 11.20.0/MongoDB 7.0.24. CI compatibility is therefore not directly verified. Do not use `npm run test:webhook` to run this new Node suite.

## Validation record

The pre-production integrity baseline was **70 tests: 58 passed, 12 failed**. Payload validation resolved ten malformed-payload failures; durable logical PR claims resolved the two replay failures. The current suite has **83 tests**. Three consecutive runs each passed **83/83**, with zero failures, skips, or cancellations. The stale-owner regression confirms a replacement request cannot write or submit after reputation side effects have started.

The original bounded backend baseline reported **586 tests: 512 passed, 45 failed, 29 cancelled**. The immediate pre-claim bounded run reported **664 tests: 586 passed, 49 failed, 29 cancelled**. The latest bounded run reported **647 tests: 593 passed, 46 failed, 8 cancelled, 0 skipped**. Discovery and cancellation totals differ, so these are not one-to-one aggregate comparisons. No test in the new webhook suite failed; the former two logical replay failures are absent. Common exact failure names include `API Response Contract & Compatibility Regression`, `Contribution Indexing Integration & Workflow`, `Contribution Scoring & Metrics Regression`, `MSTS structural complexity analysis`, `computeContributionScore evidence integration`, `computeOrgContributors uses real CIDs only`, `scheduler starts an immediate run and installs a recurring timer`, `scoring behaviour is unchanged`, `signed webhook logs correlate receipt, scoring, and the payout proposal`, and `webhook payouts are gated by Proof-of-Build`. The bounded run preceded the final scoping of typed Flow errors behind `{ classifyOutcome: true }`; the final 83-test webhook suite passed after that compatibility refinement, including a test confirming that callers without the option retain the prior error behavior.

Failures recurring by name include API response compatibility, contribution indexing/scoring, complexity analysis, evidence integration, needsDetails, scheduler, scoring behaviour unchanged, signed webhook logging, contributor identity, native credentials, and the old webhook payouts gated by Proof-of-Build tests. That old webhook group fails before its intended assertions because fixtures omit X-GitHub-Delivery. The latest full run also timed out only persists scores for verified contributions, causing its parent scoring is gated by Proof-of-Build suite to fail; that test passed in isolation in 20 seconds and in the immediate pre-claim run. This is a full-suite contention/timeout result, not a scoring code change. File-level auth/environment/credential failures include unavailable native module setup. No unrelated production code changed.

Syntax checks pass for all changed JavaScript. npm run lint --if-present exits successfully, but no backend lint script is configured. git diff --check and git diff --cached --check pass. Node 20 is unavailable locally (node is v26.13.0; neither node20 nor nvm is installed), so CI-runtime compatibility is unverified. Dependencies were installed with scripts disabled; the full suite consequently cannot load node_datachannel.node.

Final validation commands (from backend; each webhook command was run three times):

```sh
MONGOMS_SYSTEM_BINARY="$PWD/node_modules/.cache/mongodb-memory-server/mongod-arm64-darwin-7.0.24" node --test test/webhook.test.js
MONGOMS_SYSTEM_BINARY="$PWD/node_modules/.cache/mongodb-memory-server/mongod-arm64-darwin-7.0.24" node --test --test-timeout=240000 --test-force-exit test/*.test.js
MONGOMS_SYSTEM_BINARY="$PWD/node_modules/.cache/mongodb-memory-server/mongod-arm64-darwin-7.0.24" node --test --test-timeout=240000 --test-name-pattern='only persists scores for verified contributions' test/proofOfBuild.test.js
for f in middleware/validateGitHubPullRequest.js routes/webhook.js services/flowService.js services/webhookPRClaims.js models/WebhookPRClaim.js test/webhook.test.js test/helpers/webhookHarness.js test/logger.test.js test/fixtures/webhook.js; do node --check "$f" || exit; done
npm run lint --if-present
node --version
git diff --check
git diff --cached --check
```

To validate on macOS under the project's Node 20 CI runtime, run these commands from the repository root. They do not alter the project's required runtime or CI configuration:

```sh
nvm install 20
nvm use 20
node --version
cd backend
npm install
node --test test/webhook.test.js
npm test
```

## Acceptance mapping

| Issue #135 task / acceptance criterion | Automated evidence | Status |
| --- | --- | --- |
| Review actual handler/events | Analysis above; actual router mounted in harness | Complete |
| Signed fixtures using test secret | `fixtures/webhook.js`; secret validator test | Complete |
| Valid signed deliveries processed | `valid merged delivery…`, merge-commit, raw JSON and no-wallet tests | Pass; contribution persistence remains with the repository indexer |
| Raw-body signature verification | `signature authenticates original raw bytes…`, reserialization rejection | Pass |
| Invalid/missing/tampered signatures rejected before processing | Signature matrix, tampering, missing-secret tests | Pass; real HMAC exercised |
| **Issue #135:** duplicate deliveries and retries | Repeated/lost-response, concurrent, failed-reclaim and pre-submission retry tests | Same delivery-ID deduplication and retries pass; Flow ambiguity is simulated |
| **Additional approved hardening:** same logical PR under different delivery IDs | Sequential and concurrent PR-level replay regressions; real MongoDB compound unique index and atomic claim service | Pass; sequential and concurrent requests cannot both own the logical claim |
| **Issue #135:** malformed payloads return controlled errors; unsupported events are handled | Raw-body matrix, `incompletePayloads`, unsupported/unmerged and eligibility tests | Malformed handled pull requests return controlled 400; all 10 payload security regressions pass with zero database effects; unsupported and unmerged acknowledgements remain intact |
| **Issue #135:** rejected deliveries cause no state changes | Snapshot, Mongo command and proposal assertions in harness | Signature and malformed-payload rejections create no receipt, business writes, or payout invocations |
| **Issue #135:** duplicate deliveries create no additional records | Real delivery receipt index, logical PR claim index, snapshots and simulated proposal counts | Same-ID and distinct-ID logical repeats pass; distinct PRs/repositories/organizations remain independent |
| Run in standard command | File matches existing `test/*.test.js`; no script edit | Integrated |
| Keep scoring/payout/unrelated behavior unchanged | Staged and unstaged diff review | Scoring and payout formulas, smart contracts and unrelated functionality unchanged; production edits are limited to webhook validation/claim handling, claim persistence, and typed Flow submission outcomes |

The approved webhook payload-validation and logical PR replay fixes are implemented and the 83-test webhook suite passes. This report does not claim Issue #135 fully resolved before Node 20 CI and maintainer review. The full backend suite still has failures and cancellations, including a full-run timing failure that passed in isolation. External Flow outcomes remain unverified after an ambiguous submission; such claims are fenced as indeterminate and are not automatically retried. This work does not implement blockchain reconciliation.

## Private maintainer security note

The confirmed payload-validation defect is fixed: malformed handled pull-request payloads no longer enter MongoDB filters, Proof-of-Build, reputation calculation, business writes, scoring, or payout submission. The ten related assertions pass. The durable claim's database uniqueness and conditional ownership transitions block sequential and concurrent duplicate logical PR work. Simulated external service tests cover accepted-then-timeout outcomes and verify that no automatic resubmission occurs. No live Flow transaction was submitted or independently queried, so chain acceptance/settlement is not verified.

Operational limitations: claims are retained indefinitely to prevent old replay; the collection grows with processed PRs. The unique index is initialized and awaited on first use, and failure blocks webhook business processing. Expired five-minute `pre_submission` claims can be reclaimed; expired `effects_started` claims and 30-minute `submitting` claims become `indeterminate` and are never automatically retried. This conservatively sacrifices automatic recovery after a crash once reputation persistence may have begun. There is no Flow transaction ID persistence or reconciliation process; operators must resolve indeterminate outcomes outside this feature. A transient failure writing a final status remains fenced and is eventually marked indeterminate, not resubmitted. Keep this report internal until disclosure is approved.

## Pull request preparation

Suggested commit structure:

1. `fix(webhook): validate payloads and claim logical pull requests`
2. `test(webhook): cover concurrent replay and claim recovery`

Suggested title: `fix: make GitHub webhook processing idempotent (#135)`

Suggested description:

> Add webhook-boundary payload validation and durable logical PR claims keyed by registered organization, repository and PR number. Preserve GitHub delivery receipts and raw-body HMAC verification. Claims use atomic unique-index acquisition, owner fencing and conservative lease recovery; expired work after reputation persistence or Flow submission becomes indeterminate and is never automatically retried. Existing non-webhook Flow callers retain their error behavior.
>
> Related to #135. Adds deterministic HTTP integration tests for raw-body HMAC verification, payload validation, delivery receipts and durable logical PR-level idempotency. The route uses a dedicated MongoDB claim with a unique organization/repository/PR key and fenced state transitions. Retryable pre-effect failures can be reclaimed; potentially submitted Flow payouts become indeterminate and are not automatically resubmitted. GitHub and Flow are simulated at external boundaries; no live blockchain transaction or settlement is verified.
>
> Validation: webhook suite 83/83 passing in three consecutive runs. Bounded backend suite: 647 tests, 593 passed, 46 failed, 8 cancelled; an existing scoring persistence test timed out in the full run but passed in isolation. Node 20 CI verification remains outstanding. See `backend/docs/WEBHOOK_TESTS.md` for exact commands, baseline comparison and operational limits.

The webhook changes are ready for maintainer review and a draft PR, with the full-suite failures and Node 20 verification limitation clearly disclosed. After Node 20 CI and the backend's unrelated failures are reviewed, maintainers can decide whether to mark Issue #135 complete. No PR has been created.
