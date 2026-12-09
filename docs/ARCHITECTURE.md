# Technical Architecture

Describes how Kinetic is actually put together on `main`, so a reviewer can see the components, follow one contribution from a GitHub webhook to a FLOW payout, and tell what is implemented from what is only planned.

Companion documents: `docs/MSTS_SPECIFICATION.md` (scoring arithmetic), `docs/THREAT_MODEL.md` (attacks), `docs/SECURITY_ASSUMPTIONS.md` (trust), `docs/KNOWN_LIMITATIONS.md` (gaps).

---

## 1. Shape of the system

Kinetic is a three-part monorepo plus two external chains of custody:

```
frontend/          Vite + React SPA            reads the API, holds no secrets
backend/           Node.js + Express API       all scoring, identity, chain calls
  services/        36 modules                  grouped below
  models/          13 Mongoose models          persistence contract
  routes/          8 routers                   HTTP surface
  flow/cadence/    Cadence contract + txs      on-chain payout authority
  config/env.js    fail-fast validation        boot gate for every secret
```

External dependencies: GitHub (identity, events, repository access), MongoDB (`MONGODB_URI`), an embedded IPFS node (Helia), and Flow (settlement).

There is no queue, no cache tier and no separate worker process. Request handling, scoring and chain submission all run inside the single Node process.

## 2. Components

### 2.1 Frontend

`frontend/` is a Vite single-page app (`src/App.jsx`, `src/app`, `src/components`, `src/lib`). It renders leaderboards, contribution detail and funding views by calling the backend API. It holds no credentials and performs no scoring; every number it shows was computed server-side.

Consequence for trust: the SPA is a view. Altering it changes no score and moves no funds.

### 2.2 Backend HTTP surface

| Router | Responsibility |
|---|---|
| `routes/webhook.js` | GitHub deliveries: merged PRs, reviews, repository events |
| `routes/auth.js` | GitHub OAuth round trip, session issuance |
| `routes/contribution.js` | Contribution reads, scoring results, evidence |
| `routes/repo.js` | Repository registration and sync triggers |
| `routes/kinetic.js` | Aggregate reads for the dashboard |
| `routes/fundingPool.js` → `fundingEpoch.js` | Pools, epochs, allocation |
| `routes/payoutLifecycle.js` | Propose, approve, execute, cancel |
| `routes/treasuryAccounting.js` | Treasury balances and ledger views |

### 2.3 Ingestion and repository access

`webhook.js` authenticates the delivery, then hands off to `proofOfBuild` and `githubRepositoryAccessService` to decide whether the PR is eligible. `repositorySyncService` and `repositorySyncScheduler` backfill history, `multiRepoIndexer` maintains cross-repository indexes, and `githubSearch` / `githubTokenService` mediate GitHub API access.

Eligibility is not a formality: only Proof-of-Build-verified PRs from registered repositories reach scoring, so this layer decides whether a contribution counts at all.

### 2.4 Scoring engine

| Module | Role |
|---|---|
| `contributionService` | `extractPRMetrics` → five dimensions; `calculatePRScore` → final score |
| `complexityAnalyzer` | Line-based complexity signal |
| `impactEvaluator` | File and commit based impact signal |
| `qualityEvaluator` | Quality proxy, replaces earlier hardcoded defaults |
| `reviewEvaluator`, `reviewAttribution` | Review signal and reviewer credit |
| `kineticMechanisms` | Spam penalty and shared scoring primitives |
| `historicalContributionAlgorithms` | Independent reproduction used to verify a score |
| `duplicatePrDetector`, `revertDetector` | Anti-gaming: normalised diff comparison, revert detection |

The presence of `historicalContributionAlgorithms` is deliberate: it re-implements the arithmetic so a stored score can be checked against a second implementation rather than against itself.

### 2.5 Identity

`didService` mints `did:key` Ed25519 identifiers and builds DID documents; `verifiableCredentialService` issues credentials over them. Keys are derived using `DID_SEED_SECRET`, a required backend secret, so the format is self-sovereign while the custody is centralised.

### 2.6 Evidence and storage

`evidenceService` assembles a package, `evidenceSchemaRegistry` validates its shape, `evidencePrivacy` sanitises and refuses to publish anything containing an email, token or credential, and `ipfsPersistenceService` writes it through the embedded Helia node. `contributionEvidenceService` links a package back to the contribution it justifies.

Retrieval is by CID. Integrity comes from content addressing; availability depends entirely on the local blockstore.

### 2.7 Funding and settlement

`fundingPoolService` and `fundingEpochService` define pools and epochs, `payoutAllocationService` turns scores into amounts, `payoutLifecycleService` drives state transitions, and `treasuryAccounting` keeps the ledger view. `flowService` submits Cadence transactions; `flowTreasuryService` reads treasury state from the chain.

The contract (`backend/flow/cadence/contracts/KineticPayout.cdc`) holds payout records and enforces `requiredApprovals` — which initialises to **1**, so multi-signature is available but not enforced.

### 2.8 Persistence

Thirteen Mongoose models: `User`, `Contribution`, `ContributionEvent`, `ContributionScore`, `ContributionEvidence`, `ContributionSyncState`, `AlgorithmVersion`, `VerifiableCredential`, `WebhookDelivery`, `FundingPool`, `FundingEpoch`, `FundingEpochScore`, `Payout`.

`AlgorithmVersion` is the load-bearing one for auditability: it stores the active version string and its configuration, so a score can be attributed to the algorithm that produced it. `WebhookDelivery` gives idempotency for redelivered events.

## 3. Data flow: contribution to payout

```
1  Contributor opens a PR on a registered repository
2  GitHub POSTs the delivery      -> routes/webhook.js (GITHUB_WEBHOOK_SECRET)
3  Delivery recorded               -> WebhookDelivery (idempotency)
4  Eligibility decided             -> proofOfBuild + githubRepositoryAccessService
5  Metrics extracted               -> contributionService.extractPRMetrics
6  Gates applied                   -> zero, or continue
7  Score computed                  -> calculatePRScore (base x reputation x spam)
8  Score persisted with version    -> ContributionScore + AlgorithmVersion
9  Evidence packaged               -> evidenceService -> evidencePrivacy -> IPFS
10 Identity attested (if minted)    -> didService + verifiableCredentialService
11 Epoch closes                    -> fundingEpochService
12 Allocation computed             -> payoutAllocationService
13 Payout proposed                 -> flowService -> KineticPayout.propose
14 Approval recorded               -> flowService.approve (needs requiredApprovals)
15 Execution submitted             -> flowService.executePayout
16 Ledger reconciled               -> treasuryAccounting (reads chain)
```

Steps 1–9 are synchronous or near-synchronous inside the webhook request. Steps 11–16 are driven by lifecycle routes. There is no scheduler reconciling step 15 against the chain, which is why a stalled network leaves proposals that look settled.

## 4. Trust boundaries

Four boundaries, only one of them cryptographic:

| Boundary | Mechanism | What it actually proves |
|---|---|---|
| GitHub → backend | Shared `GITHUB_WEBHOOK_SECRET` | The sender knew the secret, not that GitHub sent it |
| Backend → Flow | Single `FLOW_PRIVATE_KEY` | Key custody, not multi-party approval |
| Backend → IPFS | CID | Bytes unaltered, not that they belong to a given PR |
| Contributor → contributor | None (public evidence) | Nothing; evidence is public by design |

Detail and consequences in `docs/THREAT_MODEL.md` §3 and `docs/SECURITY_ASSUMPTIONS.md` §3.

## 5. What is implemented versus planned

### Implemented and running

- Five-dimension scoring with the anti-gaming gates and spam penalty
- Proof-of-Build eligibility and registered-repository scoping
- Duplicate and revert detection
- DID minting and verifiable credentials
- Evidence packaging, sanitisation and IPFS persistence
- Funding pools, epochs, allocation and the payout lifecycle
- Cadence contract with configurable approval threshold
- Independent score reproduction (`historicalContributionAlgorithms`)

### Planned, tracked as open issues

These are the difference between "works" and "production-ready", and they are listed here so the architecture is not read as more finished than it is:

| Area | Gap | Issue |
|---|---|---|
| Operations | Production deployment config: explicit CORS, HTTPS enforcement, secure cookies, persistent sessions, health checks, graceful shutdown | SEC-12 (#141) |
| Observability | Structured logging | SEC-11 (#140) |
| Throughput | Background job processing instead of inline work | SEC-10 (#139) |
| Resilience | GitHub API error handling | SEC-09 (#138) |
| Abuse | Rate limiting on scoring paths | SEC-08 (#137) |
| Correctness | Backend unit, API, webhook and adversarial scoring tests | TEST-01..04 (#133–#136) |
| Documentation | Architecture, MSTS spec, threat model, security assumptions, known limitations | DOC-01..07 |

### Not planned, worth knowing

- No read replica or backup policy for MongoDB is described in the repository
- No second pin target for IPFS evidence
- No reconciliation between proposed payout intent and chain settlement
- No account-linking or DID rotation path

## 6. Invariants worth relying on

1. **Scores are pure functions of reported metadata.** Given the input vector, the arithmetic is reproducible by hand; see `docs/MSTS_SPECIFICATION.md` §9.
2. **Every score carries its algorithm version.** `AlgorithmVersion` records the configuration, so a historical score is interpretable.
3. **The frontend cannot move money or change a score.** It is a read view.
4. **Evidence is immutable once addressed.** A CID commits to exact bytes.
5. **The contract, not the backend, enforces the approval count.** Raising `requiredApprovals` is a configuration change, and it is the single highest-leverage one available today.
