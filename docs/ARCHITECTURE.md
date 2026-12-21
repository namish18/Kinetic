# Kinetic Technical Architecture

**Audit basis:** `namish18/Kinetic` `main`, commit `ce4a7fb36764a0d4eb73fb0a5ba4bcec814657cc` (12 December 2026).  
**Purpose:** describe the architecture visible in the repository at that revision. This is a source-code review, not a claim that every external integration is deployed or operational.

Related documents:
- [MSTS specification](MSTS_SPECIFICATION.md)
- [Threat model](THREAT_MODEL.md)
- [Security assumptions](SECURITY_ASSUMPTIONS.md)
- [Known limitations](KNOWN_LIMITATIONS.md)
- [Funding allocation](../backend/docs/FUNDING_ALLOCATION.md)
- [Background jobs](../backend/docs/BACKGROUND_JOBS.md)
- [Production configuration](../backend/docs/PRODUCTION.md)

## 1. System at a glance

Kinetic is a JavaScript monorepo. The browser application is a presentation and identity-management client; the Node.js backend owns API orchestration, contribution indexing and scoring, persistence, identity document publication, and Flow transaction submission.

| Area | Location | Responsibility |
|---|---|---|
| Browser client | `frontend/` | React UI, API calls, client-side identity key operations |
| HTTP application | `backend/server.js`, `backend/routes/` | Express routes, authentication, request validation, middleware |
| Domain services | `backend/services/` | GitHub ingestion, scoring, evidence, identity, funding and Flow integration |
| Persistence | `backend/models/`, MongoDB | Accounts, repository configuration, indexed contributions, scores, evidence metadata, jobs, epochs and payout records |
| Flow contract | `backend/flow/cadence/` | On-chain treasury, payout proposals, approvals and execution |
| External systems | GitHub, MongoDB, Flow, IPFS gateways/pinning provider | Source events and repository data, database, settlement, content retrieval/persistence |

The backend is a single Node.js application process. It also starts an application-level background worker and repository-sync scheduler; these are not separately deployed worker services. The job queue and job state are persisted in MongoDB.

## 2. Components and responsibilities

### 2.1 Frontend

The Vite/React application is under `frontend/src`. Its current entry point is `App.jsx`; identity-related UI is in `components/IdentityKeyManager.jsx`, with identity and Flow helpers under `lib/`.

The browser:
- presents the Kinetic interface and identity-key management controls;
- calls backend endpoints for account and platform operations;
- generates the contributor's Ed25519 key pair in the browser and stores the private key encrypted in browser local storage (AES-256-GCM with a PBKDF2-SHA-256-derived key); encrypted backup export/import is also implemented.

The frontend is not the authority for contribution scores, eligibility, funding-epoch state or treasury state. The backend and Flow contract perform those operations. Some visible dashboard cards and sample values in `App.jsx` are hard-coded demonstration content; they must not be interpreted as live API-backed balances or proof results.

### 2.2 Backend HTTP application

`backend/server.js` configures Express, sessions, Passport, JSON parsing, CORS, production HTTPS enforcement, API routers, health endpoints and graceful shutdown.

| Router | Mounted path | Responsibility |
|---|---|---|
| `auth.js` | `/api/auth` | GitHub OAuth, JWT-backed profile access, DID registration/resolution and key lifecycle endpoints |
| `contribution.js` | `/api/contribution` | Score/compare job submission and verifiable contribution credential issue/verify |
| `repo.js` | `/api/org` | Organization repository registration, access and indexing operations |
| `webhook.js` | `/api/webhook` | GitHub webhook intake and the direct merged-PR scoring/proposal path |
| `kinetic.js` | `/api/kinetic` | Proof-of-Build checks and Kinetic mechanism endpoints |
| `fundingEpoch.js` | `/api/org/funding-epochs` | Organization-owned funding epoch lifecycle and epoch score snapshots |
| `payoutLifecycle.js` | `/api/org/payouts` | Read, approve, cancel and execute on-chain payout proposals |
| `treasuryAccounting.js` | `/api/org/treasury` | Treasury summary and payout accounting views |
| `jobs.js` | `/api/jobs` | Status/result lookup for asynchronous background jobs |

Authentication and role checks are applied at route level where required. Organization-only funding and payout operations use the authentication and authorization middleware. The webhook route uses signature verification and delivery-claim middleware rather than a browser login.

### 2.3 GitHub ingestion and repository access

Relevant modules include:
- `verifyWebhookSignature.js` and `claimWebhookDelivery.js`: verify the HMAC-SHA256 signature over the raw body and claim a delivery ID to suppress duplicate processing;
- `proofOfBuild.js`: check GitHub Actions workflow evidence against the relevant contribution commit(s);
- `githubRepositoryAccessService.js`, `githubTokenService.js` and `githubSearch.js`: repository access checks, token handling and GitHub API/search calls;
- `contributionIndex.js`, `multiRepoIndexer.js` and `repositorySyncService.js`: maintain the MongoDB index of merged pull requests and associated metadata;
- `repositorySyncScheduler.js`: periodically enqueue repository synchronization work.

A repository must be registered by an organization, and configured target branches / repository access rules affect whether a contribution is eligible. A webhook signature proves possession of the configured shared secret; it does not by itself prove that all PR metadata is correct or that the contribution is valuable.

### 2.4 Scoring and contribution evidence

The scoring path is implemented across several services:
- `contributionService.js`: extracts PR metadata, calculates the active contribution score, computes reputation and preserves score records;
- `complexityAnalyzer.js`, `impactEvaluator.js`, `qualityEvaluator.js`, `reviewEvaluator.js` and `reviewAttribution.js`: scoring signals and review attribution;
- `kineticMechanisms.js`: shared anti-gaming and velocity-penalty calculations;
- `duplicatePrDetector.js` and `revertDetector.js`: duplicate/revert signals;
- `historicalContributionAlgorithms.js`: independent score reproduction used by parity/audit checks;
- `evidenceService.js`, `evidenceSchemaRegistry.js`, `evidencePrivacy.js` and `contributionEvidenceService.js`: construct, validate, sanitise and associate evidence packages.

Scoring inputs are based on GitHub metadata and the indexed evidence available to the backend. A deterministic formula does not make proxy inputs a direct measurement of engineering quality. See the MSTS specification and known limitations for the active formula and caveats.

### 2.5 Background work

The backend includes a MongoDB-backed job queue:
- `backgroundJobs.js` creates idempotent jobs, claims work with a lease, retries eligible failures and records terminal results;
- `backgroundJobHandlers.js` dispatches score, compare, organization indexing, organization contributor and repository-sync jobs;
- `BackgroundJob.js` stores job state and expiry metadata;
- `routes/jobs.js` exposes job status/result lookup;
- `server.js` starts the worker and repository-sync scheduler outside test mode.

The worker runs in the same Node process as Express. MongoDB stores queue state; this is not a separate broker such as Redis or a separately scaled worker deployment.

### 2.6 Identity and verifiable credentials

`didService.js` constructs W3C-style `did:key` identifiers from Ed25519 public keys, builds DID documents, verifies detached signatures and publishes identity documents using Helia. The current contributor-controlled registration route accepts a public key and proof-of-possession signature; the backend should not receive or store the contributor's private key. The frontend key vault encrypts the private key locally and supports encrypted backup, rotation and revocation.

`verifiableCredentialService.js` issues and verifies contribution credentials. User identity references and credential records are persisted in MongoDB; the identity document is also published to IPFS when the Helia write succeeds.

The DID identifies a public key. GitHub OAuth and the Kinetic User record still provide the platform account association; a DID does not independently prove a real-world identity or merge separate GitHub accounts.

### 2.7 IPFS and evidence persistence

`didService.js` starts an embedded Helia node with filesystem-backed blockstore and datastore directories under `backend/ipfs-store/`. JSON documents are encoded using `@helia/json`.

`ipfsPersistenceService.js` optionally requests a remote pin through the configured IPFS Pinning Service API and attempts retrieval through public gateways. Remote pinning requires provider configuration and is not guaranteed merely because the code supports it. If identity upload fails, the DID service can return a `sha256-` fingerprint fallback; that value is not an IPFS CID and is not retrievable through IPFS gateways.

Evidence metadata and references are stored in MongoDB; content-addressed documents/objects are stored by Helia/IPFS. A CID identifies content but does not guarantee continued availability or prove the truth of the content.

### 2.8 Funding, treasury and Flow

Funding configuration and allocation are handled by:
- `fundingPoolService.js` and `fundingEpochService.js`: organization funding pools and epoch configuration, activation, score calculation and finalization;
- `payoutAllocationService.js`: deterministic proportional allocation using integer FLOW units and largest-remainder rounding;
- `payoutLifecycleService.js`: payout state derivation and transition eligibility;
- `treasuryAccounting.js` and `flowTreasuryService.js`: read and validate treasury accounting data.

`flowService.js` uses Flow Client Library (FCL) and Cadence transactions against Flow Testnet. It submits proposals, reads payout state, and submits approval, cancellation and execution transactions. The configured backend Flow signer is used for transaction authorization. The Cadence contract is the on-chain authority for treasury balances, reservations, signer permissions, approval thresholds and transfers.

Important distinction: the repository contains more than one contribution/funding path. The GitHub webhook handler has a direct merged-PR score-and-propose-payout path. The indexed scoring APIs and funding-epoch workflow are separate paths: score/compare requests enqueue jobs, while epoch finalization stores eligibility and score snapshots. The organization route `POST /api/org/payout/propose` separately requires a recent successful organization-scoring job, caps the allocation by configured bounty pools and the on-chain available treasury balance, checks recipient wallets, and submits proposals. Approvals, cancellation and execution then use the payout lifecycle routes. Do not assume that epoch finalization itself automatically creates or executes Flow payouts.

## 3. Main data flows

### 3.1 GitHub webhook path

This is the direct merged-PR handler in `routes/webhook.js`.

```mermaid
sequenceDiagram
    autonumber
    participant GH as GitHub
    participant API as Express webhook route
    participant DB as MongoDB
    participant Proof as Proof-of-Build / GitHub API
    participant Score as Scoring services
    participant Flow as Flow Testnet
    GH->>API: pull_request delivery
    API->>API: Verify HMAC signature
    API->>DB: Claim delivery ID
    API->>DB: Find organization and registered repository
    API->>Proof: Verify CI evidence for PR commit(s)
    Proof-->>API: Verification result
    alt CI not verified
        API-->>GH: Acknowledge without scoring/payout
    else Eligible merged PR
        API->>Score: Extract PR metrics and calculate score
        Score->>DB: Read contributor / reputation
        Score-->>API: Score and estimated amount
        opt Positive amount and contributor wallet exists
            API->>Flow: Submit payout proposal
            Flow-->>API: Sealed transaction and payout ID
        end
        API-->>GH: Return processing result
    end
```

The webhook handler acknowledges non-PR events, untracked repositories/branches and unverified Proof-of-Build without creating a payout. On the eligible branch, it computes a score from the webhook PR payload and can submit a proposal if the contributor has a wallet and the amount is positive. This direct path is not the same as the later indexed scoring and funding-epoch workflow.

### 3.2 Indexed contribution, scoring and funding-epoch path

```mermaid
flowchart TD
    GH[GitHub API and repository history] --> Sync[Repository sync / multi-repo indexer]
    Sync --> Events[(MongoDB ContributionEvent index)]
    User[Authenticated client] --> Routes[Contribution score / compare API]
    Routes --> Queue[(MongoDB BackgroundJob queue)]
    Queue --> Worker[In-process background worker]
    Worker --> Score[Contribution scoring and Proof-of-Build refresh]
    Events --> Score
    Score --> Records[(MongoDB score and evidence records)]
    Org[Organization client] --> Epoch[Funding epoch routes]
    Epoch --> Config[(MongoDB epoch configuration)]
    Events --> Finalize[Epoch finalization and eligibility calculation]
    Config --> Finalize
    Finalize --> EpochScores[(MongoDB FundingEpochScore snapshots)]
```

Repository sync indexes merged PR events and details in MongoDB. Authenticated or public score/compare endpoints enqueue asynchronous jobs; the job worker invokes the relevant scoring/indexing services and exposes results through the job-status API. Organization users configure an epoch, activate it (locking a configuration snapshot), and finalize it after its end date. Finalization scores eligible indexed contributions and stores per-contribution and aggregate snapshots.

### 3.3 Identity and IPFS path

```mermaid
sequenceDiagram
    autonumber
    participant Browser as Contributor browser
    participant API as Auth API
    participant Mongo as MongoDB
    participant Helia as Local Helia node
    participant Pin as Optional pinning provider
    participant GW as Public IPFS gateways
    Browser->>Browser: Generate/retain private key; derive public key
    Browser->>API: GitHub OAuth / authenticated DID registration
    Browser->>API: Public key + proof-of-possession signature
    API->>API: Verify signature and construct did:key document
    API->>Helia: Store identity JSON
    Helia-->>API: CID (or SHA-256 fallback on write failure)
    opt Pinning service configured
        API->>Pin: Request CID pin
    end
    API->>Mongo: Store DID, CID, document cache and key history
    Browser->>API: Resolve DID by username
    API->>Mongo: Read identity index
    opt CID is an IPFS CID
        API->>Helia: Try local content retrieval
        API->>GW: Try public gateway if local retrieval fails
    end
    API-->>Browser: Mongo index and resolved/cached DID document
```

The private key is intended to remain with the contributor. MongoDB stores public identity metadata and a cached document; Helia stores content-addressed JSON. The optional remote pinning and gateway calls cross separate external trust/availability boundaries.

### 3.4 Flow payout lifecycle

```mermaid
sequenceDiagram
    autonumber
    participant Org as Authorized organization signer
    participant API as Payout lifecycle API
    participant FCL as Flow Client Library
    participant Contract as KineticPayout Cadence contract
    Org->>API: Propose payout / initiate lifecycle action
    API->>FCL: Submit Cadence transaction with configured signer
    FCL->>Contract: Propose, approve, cancel or execute
    Contract->>Contract: Enforce signer, balance and approval rules
    Contract-->>FCL: Transaction status / events
    FCL-->>API: Wait for sealed transaction
    API->>FCL: Query payout / treasury state
    FCL->>Contract: Read public treasury capability
    Contract-->>API: Payout and accounting state
    API-->>Org: Return state and transaction ID
```

The contract maintains payout records, reserved amounts and execution/cancellation state. The checked-in contract initializes `requiredApprovals` to 1 and its initial authorized signer list to the contract deployer; the administrator can add signers and change the threshold. Execution requires the current approval threshold and sufficient balance; transfers are made to recipient Flow token receiver capabilities. The contract's deployed address, signer configuration and live treasury state cannot be proven from source code alone.

## 4. Data stores and ownership

| Data | Primary store | Notes |
|---|---|---|
| User account, GitHub association, role, wallet, DID reference and public key history | MongoDB `User` | OAuth identity is GitHub-based; private DID key material is not a backend field |
| Organization repository configuration | MongoDB `User.repositories` | Includes tracked repository names, branches, scoring weights and bounty-pool configuration |
| Indexed PR metadata, CI evidence and review attribution | MongoDB `ContributionEvent` | Unique repository/PR index; includes head and merge SHAs |
| Score snapshots and algorithm/configuration references | MongoDB `ContributionScore`, `AlgorithmVersion` | Historical records retain calculation context |
| Evidence package metadata and immutable evidence payload | MongoDB `ContributionEvidence` and related score references | Privacy checks run before publication |
| Identity document content | Helia filesystem blockstore; optional remote IPFS pin | MongoDB stores CID and cached document; failed upload may produce a non-IPFS SHA-256 fingerprint |
| Background job payload/status/result | MongoDB `BackgroundJob` | Lease, retry and expiry fields support in-process worker processing |
| Funding pool, epoch configuration, finalization and per-PR epoch scores | MongoDB `FundingPool`, `FundingEpoch`, `FundingEpochScore` | Epoch activation snapshots configuration and eligibility |
| Webhook delivery idempotency | MongoDB `WebhookDelivery` | Delivery ID has a unique index |
| Payout/treasury authoritative state | Flow contract; MongoDB records are supporting application data | Contract state is authoritative for on-chain balances and payout transitions |

The repository also defines models for legacy/general contribution records, sync state, credentials and payout metadata. The model files are the authoritative field definitions; this table groups them by purpose rather than implying every model is written by every path.

## 5. Trust boundaries and security controls

| Boundary | Controls present in code | What the control does not establish |
|---|---|---|
| Browser → backend | HTTPS enforcement in production configuration, CORS allow-list, session/JWT authentication, role middleware and request validation | A browser client is not trusted; frontend state cannot authorize an operation by itself |
| GitHub → webhook endpoint | HMAC-SHA256 verification over raw body; unique delivery-ID claim and retry state | A shared-secret holder can forge payloads; HMAC does not validate every field against fresh GitHub API data |
| Backend → GitHub API | GitHub OAuth/PAT credentials, repository access checks, token encryption helpers | GitHub API access and rate limits remain external dependencies; PAT custody is privileged |
| Backend → MongoDB | Validated MongoDB URI, Mongoose models and indexes, persistent session store in production configuration | Database availability, backups, operator access and deployment configuration are outside repository-only verification |
| Backend → IPFS / pinning provider | Content addressing, filesystem-backed Helia, optional authenticated pinning API, gateway retrieval | CID integrity is not availability or factual authenticity; remote pinning is optional and gateway responses are external |
| Contributor → DID registration | Ed25519 proof-of-possession verification; public-key lifecycle metadata | A signature proves control of a key, not a person's legal identity or GitHub account ownership |
| Backend signer → Flow | FCL transaction signing with configured Flow key; contract checks signer permissions, balance and approval threshold | Backend signer compromise remains a concentrated privilege; repository source cannot verify deployed contract state or live key custody |
| Backend → browser response | Route-level auth/role checks and response shaping | Public endpoints and exposed profile/evidence fields still require careful data minimization |

Secrets are supplied through backend environment configuration (see `backend/.env.example` and `backend/config/env.js`). They must not be committed or placed in frontend bundles. The production configuration includes HTTPS enforcement, explicit CORS handling, secure cookies, persistent Mongo-backed sessions, health/readiness endpoints and graceful shutdown; whether a particular deployment has those settings correctly configured is not established by this document.

## 6. Implemented, partial and not verified

### Implemented in the audited source

- Express API and React/Vite browser client.
- GitHub OAuth, webhook HMAC verification and delivery deduplication.
- Repository registration, GitHub indexing/synchronization and Proof-of-Build checks.
- Contribution scoring, reputation and anti-gaming helpers, with score/evidence persistence.
- MongoDB-backed background job queue and in-process worker/scheduler.
- Contributor-controlled Ed25519 `did:key` construction and proof-of-possession verification.
- Verifiable contribution credential issue/verification services.
- Helia filesystem-backed IPFS writes and retrieval, with optional remote pinning.
- Funding pools, funding epochs, configuration snapshots, epoch score finalization and deterministic allocation logic.
- Flow FCL integration and Cadence payout/treasury contract operations.
- Production-oriented server configuration controls and health/readiness endpoints.

### Partial or constrained

- Scoring dimensions are derived from available GitHub metadata and heuristics; they are not a semantic judgement of code correctness or social impact.
- Background processing is durable in MongoDB but the worker runs in the same backend process; it is not independently scalable.
- Remote IPFS pinning is optional; local storage and public gateway retrieval do not guarantee long-term availability.
- Identity publication can fall back to a SHA-256 fingerprint when Helia writes fail; the fallback is not an IPFS CID.
- Flow payout actions depend on optional environment credentials, Testnet availability, contract deployment and treasury setup.
- The webhook's direct payout proposal path and the indexed/funding-epoch workflow are distinct flows and should not be described as one fully automated pipeline.

### Not established by repository inspection

- That the production frontend/backend are deployed at a particular revision.
- That production secrets, GitHub webhook settings, MongoDB backup policy or remote IPFS pinning are configured correctly.
- That the Flow Testnet contract at the configured address matches the checked-in Cadence source, is funded, or has the intended signer threshold.
- That all external GitHub, MongoDB, IPFS and Flow services are currently healthy.

For specific known gaps and issue tracking, use [KNOWN_LIMITATIONS.md](KNOWN_LIMITATIONS.md) and [THREAT_MODEL.md](THREAT_MODEL.md). Do not mark a capability production-ready solely because an implementation exists in the repository.

## 7. Keeping this document accurate

This document is tied to the commit listed at the top. When the implementation changes, update the relevant component, flow, storage or trust-boundary section in the same change that materially alters the architecture. Re-check the source files and companion limitations document before moving an item from partial to implemented. A source-code description is not a deployment attestation.
