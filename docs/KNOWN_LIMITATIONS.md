# Known Limitations

**Audit basis:** `namish18/Kinetic` `main`, reviewed on 2026-12-11.  
**Purpose:** describe observable behaviour and remaining gaps, not the intended design. The executable code takes precedence when another document disagrees with it.

This document is deliberately explicit about the difference between a real implementation, a heuristic, and an incomplete operational capability. A heuristic can be real code and still be a weak proxy for the thing it claims to measure.

Related references:
- [MSTS technical specification](MSTS_SPECIFICATION.md)
- [Scoring algorithm overview](../contribution_algo.md)
- [Threat model](THREAT_MODEL.md)
- [Security assumptions](SECURITY_ASSUMPTIONS.md)
- [Funding allocation formula](../backend/docs/FUNDING_ALLOCATION.md)

## Status vocabulary

- **Implemented:** corresponding code exists; this does not imply independent production validation.
- **Heuristic / experimental:** code runs, but the method is a proxy or has not been demonstrated as a reliable measure.
- **Incomplete:** a capability has a known operational or coverage gap.
- **Not verified:** repository inspection alone cannot establish deployment state or an external service's live behaviour.
- **Simulated:** a stand-in or fabricated result is used instead of the real integration. Do not use this label unless the code actually does that.

## 1. Scoring and reputation

### 1.1 Contribution dimensions are metadata proxies
**Status: Heuristic / experimental**

**Current behaviour.** The active `extractPRMetrics()` implementation in [contributionService.js](../backend/services/contributionService.js) calculates:
- Impact from changed-file count and commit count: `min(1, (2 × changed_files + commits) / 50)`.
- Complexity from additions and deletions using logarithmic scaling, capped at 10,000 changed lines.
- Quality from a fixed 0.8 baseline, with bonuses for more deletions than additions and a merged state.
- Review from review-comment count, starting at 0.5 and reaching 1.0 at five comments.
- Priority from substring matches for `priority`, `high`, `critical`, or `urgent` in PR labels.

**Why it exists.** These fields are readily available from GitHub PR metadata and allow a deterministic score without a full semantic review of every patch.

**Limitation.** File count, line churn, merge state, comment volume and labels are not direct measurements of engineering impact, code correctness, review quality or task priority. For example, a large mechanical change can score higher than a small but difficult fix. Substring matching can also treat labels such as `low priority` or `noncritical` as high-priority signals. The substantive review evaluator exists in [reviewEvaluator.js](../backend/services/reviewEvaluator.js), but the active metric extractor still derives its review dimension from comment count; its presence alone is not evidence that the scoring path uses it.

**Planned work.** [MSTS-07: Improve Review Measurement (#91)](https://github.com/namish18/Kinetic/issues/91) and [TEST-04: Scoring Adversarial Tests (#136)](https://github.com/namish18/Kinetic/issues/136) record related work/findings. Revisit the remaining proxy dimensions with tested, explainable signals before treating the score as a semantic assessment.

### 1.2 The contributor score has a hard ceiling
**Status: Implemented behaviour; product limitation**

**Current behaviour.** Each PR score is scaled into contribution points, and the accumulated contributor score is capped at 100. The reputation multiplier is separately capped at 1.5.

**Why it exists.** Bounded values simplify display and allocation inputs.

**Limitation.** Once a contributor reaches the cap, additional accepted work cannot increase the displayed total. The cap compresses differences among high-scoring contributors and is not a measure of lifetime contribution.

**Planned work.** No open backlog item specifically replacing the cap was identified during this audit. Keep the cap visible in score explanations and revisit it as a product/ranking decision.

### 1.3 Reputation depends on the available contribution history
**Status: Incomplete coverage**

**Current behaviour.** Reputation is calculated from eligible historical PR evidence. The indexed scoring path only includes merged PRs in repositories registered with Kinetic and requires Proof-of-Build verification before a PR contributes to score and reputation. A zero reputation produces the baseline multiplier of 1.0.

**Why it exists.** Kinetic needs a verifiable, consistent input population rather than accepting arbitrary external claims.

**Limitation.** Work in unregistered repositories, inaccessible repositories, or PRs without verifiable CI evidence does not contribute to the indexed score. New contributors therefore begin without Kinetic-eligible history, even if they have substantial work elsewhere. GitHub API availability, pagination and indexing completeness also affect the history available to calculate reputation.

**Planned work.** Improve reliability and visibility of GitHub collection through [SEC-09: GitHub API Error Handling (#138)](https://github.com/namish18/Kinetic/issues/138). The registered-repository requirement remains a product/governance dependency; no open issue to import external reputation was identified.

### 1.4 Spam/velocity penalty depends on indexed timestamps
**Status: Heuristic / experimental**

**Current behaviour.** The scoring service applies a count-based penalty when multiple PR timestamps are supplied and an additional penalty when the last two supplied timestamps are less than ten minutes apart. The indexed path builds this history from registered-repository PR events.

**Why it exists.** Submission bursts can be a low-cost signal for repeated or fragmented work.

**Limitation.** Submission frequency is not proof of spam. Legitimate rapid fixes can be penalized, and missing or incomplete timestamps weaken the signal. The penalty should be treated as a heuristic, not an abuse verdict.

**Planned work.** Keep the penalty explainable in score evidence and extend adversarial tests before using it as a standalone enforcement decision. Related findings are recorded in [#136](https://github.com/namish18/Kinetic/issues/136).

### 1.5 Score specifications and executable paths need to stay aligned
**Status: Documentation / implementation consistency gap**

**Current behaviour.** The repository contains several scoring descriptions and helper modules. The active extractor in `contributionService.js` uses the formulas described in this document; some other specification text describes richer structural or review analysis.

**Why it exists.** The scoring model has evolved through multiple iterations.

**Limitation.** Readers may assume every described signal is active in the production scoring path simply because a specification or helper exists. This can overstate what is currently measured.

**Planned work.** Treat the active scorer as the source of truth, update the specification when implementation changes, and keep automated tests tied to the executable formulas. [TEST-01: Backend Unit Tests (#133)](https://github.com/namish18/Kinetic/issues/133) is open for broader scoring and processing coverage.

## 2. Security

### 2.1 Webhook authenticity depends on secret custody
**Status: Implemented control; residual trust**

**Current behaviour.** The GitHub webhook middleware verifies the `X-Hub-Signature-256` HMAC against the raw request body using `GITHUB_WEBHOOK_SECRET`. A delivery-claim middleware records delivery IDs and suppresses duplicate deliveries; failed deliveries can be reclaimed for retry. The webhook handler also checks repository/branch registration and Proof-of-Build status before scoring.

**Why it exists.** GitHub webhooks are the event source for merged contribution processing.

**Limitation.** The backend still trusts the holder of the webhook secret to send authentic event payloads. The PR metric inputs are derived from the signed payload; signature verification does not independently prove that every scoring field has been reconciled against a fresh GitHub API response. Compromise of the secret can therefore undermine the event trust boundary.

**Planned work.** Rotate and restrict the webhook secret, retain delivery/audit evidence, and reconcile important contribution facts with GitHub API data. [TEST-03: Webhook Tests (#135)](https://github.com/namish18/Kinetic/issues/135) tracks automated coverage for signature and delivery handling.

### 2.2 Public API protection and production hardening are incomplete
**Status: Incomplete**

**Current behaviour.** The backend validates required environment secrets at startup and rejects missing, weak or placeholder values. The webhook path has signature verification and delivery deduplication.

**Limitation.** The API does not yet have a complete in-application rate-limiting policy for public, expensive and authentication endpoints. Production deployment controls such as explicit CORS allow-lists, HTTPS enforcement, persistent sessions and graceful shutdown are tracked separately; their presence on a contributor branch does not mean they are deployed on the default branch.

**Planned work.** [SEC-08: Implement Rate Limiting (#137)](https://github.com/namish18/Kinetic/issues/137), [SEC-12: Production Deployment Configuration (#141)](https://github.com/namish18/Kinetic/issues/141), and [SEC-09: GitHub API Error Handling (#138)](https://github.com/namish18/Kinetic/issues/138).

### 2.3 Payout signing is a concentrated backend privilege
**Status: Implemented integration; security limitation**

**Current behaviour.** `flowService.js` uses the configured `FLOW_PRIVATE_KEY` for Flow transaction authorization. The same configured account/key identity is used for payer, proposer and authorizer roles in the transaction helper. The Cadence treasury contract separately enforces its configured approval rules.

**Why it exists.** A backend-held signer enables automated transaction submission.

**Limitation.** A compromised backend or signing key can submit transactions within the authority granted to that key. Contract-level multi-signature approval is an important separate control, but it does not remove the risk of concentrated key custody or prove that off-chain score inputs are correct.

**Planned work.** Separate transaction submission from key custody, minimize signer permissions, document key rotation/recovery, and independently verify contract approval settings. No open issue specifically replacing the backend signing-key model was identified during this audit.

### 2.4 Optional Flow configuration can leave payout actions unavailable
**Status: Incomplete operational visibility**

**Current behaviour.** Flow address, contract address and private key are environment-configured. The private key is optional for backend startup; transaction submission requires it and throws when it is absent.

**Limitation.** A backend can start without payout-signing capability. Startup health alone should not be interpreted as proof that payouts are configured or that the configured contract is reachable.

**Planned work.** Expose payout capability and contract connectivity as explicit operational status, and validate the configured contract before accepting funding operations. No open issue specifically covering a boot-time contract probe was identified during this audit.

## 3. Identity

### 3.1 DID keys are contributor-controlled, but account identity still depends on GitHub
**Status: Implemented DID; incomplete identity independence**

**Current behaviour.** [didService.js](../backend/services/didService.js) builds `did:key` identifiers from Ed25519 public keys. It supports verification of a contributor signature and documents that private keys are generated and retained by contributors, not stored by the backend. The User model stores the DID and public-key lifecycle metadata.

**Why it exists.** GitHub OAuth supplies the account and contribution identity used by the platform; contributor-held keys add cryptographic proof of key possession.

**Limitation.** Kinetic's account and contribution history remain associated with a GitHub account. A DID does not independently establish that two GitHub accounts belong to the same person, and loss or compromise of the GitHub account remains an account-recovery problem. The DID service also accepts a raw public key input; callers must enforce the signed proof-of-possession flow where it is required.

**Planned work.** Keep key rotation and proof-of-possession flows auditable, and define recovery/account-linking policy for GitHub account loss. [DID-02: Secure Key Management (#102)](https://github.com/namish18/Kinetic/issues/102) is the related completed work item; no open account-recovery issue was identified.

## 4. IPFS evidence and identity storage

### 4.1 Local Helia persistence is not the same as guaranteed availability
**Status: Implemented local storage; incomplete availability guarantee**

**Current behaviour.** [didService.js](../backend/services/didService.js) starts an embedded Helia node with filesystem-backed block and data stores. The IPFS persistence service can request a remote pin through the IPFS Pinning Service API when `IPFS_PINNING_SERVICE_URL` and `IPFS_PINNING_SERVICE_TOKEN` are configured. Retrieval tries public gateways.

**Why it exists.** Local storage provides a self-managed write path; optional remote pinning can provide an additional copy.

**Limitation.** Remote pinning is optional. If it is not configured, or a provider rejects/fails the request, the code does not establish a second durable copy. Gateway retrieval is best-effort and public gateway availability is outside Kinetic's control. A CID proves content identity, not that the content will remain retrievable.

**Planned work.** Configure and monitor an independent pinning provider, persist pin status, and periodically verify retrieval from an independent location. [DID-06: IPFS Persistence and Availability (#104)](https://github.com/namish18/Kinetic/issues/104) is the related completed work item; continued availability still depends on deployment configuration and provider health.

### 4.2 Identity upload can return a non-CID fallback
**Status: Incomplete fallback behaviour**

**Current behaviour.** If the Helia identity-document upload fails, `didService.js` returns a `sha256-...` fingerprint as a fallback. The evidence service's CID validator explicitly rejects this fallback format as an IPFS CID.

**Limitation.** A SHA-256 fingerprint is not an IPFS address and cannot be retrieved through the IPFS gateways. Consumers must not present this fallback as a successfully published IPFS document.

**Planned work.** Surface storage failure distinctly, retry or queue publication, and expose a durable publication status rather than treating a fingerprint as a retrievable CID. No open issue specifically covering this fallback contract was identified during this audit.

## 5. Treasury and funding

### 5.1 Allocation inherits scoring weaknesses
**Status: Implemented allocation; dependent on heuristic inputs**

**Current behaviour.** [payoutAllocationService.js](../backend/services/payoutAllocationService.js) allocates the available pool proportionally to positive contributor scores, uses integer FLOW units and deterministic largest-remainder rounding, and caps the pool by configured funding and treasury balance.

**Why it exists.** A deterministic formula makes the arithmetic reproducible.

**Limitation.** Deterministic arithmetic does not make the input scores fair or accurate. Any scoring proxy, missing contribution history, eligibility restriction or scoring error can affect the amount allocated. The allocation formula cannot correct an inaccurate score.

**Planned work.** Preserve score/evidence snapshots for each funding decision and make per-contributor allocation breakdowns reviewable. [ECON-01: Funding Allocation Formula (#107)](https://github.com/namish18/Kinetic/issues/107) is the related completed specification work; scoring follow-ups are listed in section 1.

### 5.2 Flow execution depends on external network and contract configuration
**Status: Implemented integration; deployment not verified**

**Current behaviour.** [flowService.js](../backend/services/flowService.js) submits Cadence transactions through FCL against Flow Testnet and waits for transaction sealing before returning success. The contract provides treasury and approval lifecycle logic.

**Limitation.** The backend cannot guarantee Flow network availability or finality. The service validates required address/key configuration when a transaction is attempted, but the reviewed startup path does not establish that the configured address hosts the expected contract. Repository code alone cannot prove that a particular deployment has the right contract version, treasury setup, balances or signer approvals.

**Planned work.** Add a startup/readiness contract probe, expose pending/failed/sealed payout states, and reconcile backend payout records with on-chain state. No open issue specifically covering the startup probe was identified during this audit.

## 6. What is implemented versus simulated

The audited backend paths contain real implementations for:
- PR metric extraction and scoring calculations (heuristic inputs, not semantic code-quality measurement).
- GitHub webhook HMAC verification and delivery-ID deduplication.
- Contributor-controlled Ed25519 `did:key` construction and signature verification.
- Embedded Helia/IPFS storage and optional remote pinning.
- Flow FCL transaction submission and Cadence treasury integration.

These are not automatically production-ready: their limitations are described above. No simulated scoring result or mock Flow transaction was identified in the specific backend paths reviewed for this document. This is not a claim that every UI state, demo fixture, or external deployment has been exhaustively verified. The live deployment, configured pinning provider, Flow contract address, and treasury state are **not verified by source inspection alone**.

## 7. Challenging a score or payout

To make a report actionable, include:
1. The contributor GitHub username, repository and merged PR URL.
2. The score and algorithm version shown by Kinetic.
3. The score dimensions and evidence inputs that appear incorrect (changed files, commits, additions, deletions, review comments, labels, timestamps and Proof-of-Build result).
4. The related contribution/evidence record or CID, if available.
5. For a payout, the FLOW transaction ID, payout ID, recipient and amount.

Open a repository issue with this evidence. A reproducible input-level report is easier to investigate than a disagreement with the final number alone.

## 8. Keeping this document current

Update the relevant entry whenever a limitation is fixed, materially changed, or superseded by a new implementation. Do not simply delete a resolved item: record the resolution and link the fixing PR or issue so the history remains auditable. Re-check the source files and backlog links before describing a feature as production-ready.

**Last reviewed:** 2026-12-11
