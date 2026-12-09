# Known Limitations

This document records where Kinetic is weaker than its own claims, so that reviewers, sponsors and contributors can judge the system on what it actually does today. It covers scoring, security, identity, IPFS storage and funding. Each entry states the limitation, why it exists, and what work would remove it.

Read this alongside `contribution_algo.md` (the scoring model), `docs/SCORING_BENCHMARK.md` (measured scores) and `backend/docs/FUNDING_ALLOCATION.md` (allocation rules).

Scope: written against the current `main` branch. Anything marked **Current** is visible in the code today; **Gap** marks behaviour that is accepted as incomplete.

---

## 1. Scoring

### 1.1 The contributor score saturates at 100 points

**Current.** The accumulated contributor score is rounded to one decimal and capped at 100 (`readme.md`, "The Math Behind the Meritocracy"). Each PR score is multiplied by 20 before it is added, so a contributor who reaches the cap stops gaining anything from further merged work.

**Why.** The cap keeps the leaderboard bounded and makes the multiplier meaningful rather than letting early participants run away with an unbounded total.

**Gap.** A cap turns the ranking into a race to 100 rather than a measure of sustained output, and it removes any incentive to keep contributing once the cap is reached. Two contributors at 100 are not distinguishable even if one needed five PRs and the other fifty.

**Planned.** Publish the cap as an explicit product decision with a stated rationale, and either raise it or replace it with a decaying window so recent work outweighs old work. Until then, treat the score as a threshold indicator, not a continuous ranking.

### 1.2 Impact and complexity are estimated from file and line counts

**Current.** Impact is `min(1, ((changed_files * 2) + commits) / 50)` and complexity is `min(1, log(additions + deletions + 1) / log(10001))`.

**Why.** Diff shape is available to every GitHub webhook without cloning the repository, so the score can be produced synchronously and cheaply.

**Gap.** Both signals measure size, not difficulty. A mechanical rename across forty files scores high on impact, while a three-line fix to a race condition scores low. Complexity is compressed by the logarithm but still grows with raw line count, so reformatting inflates it.

**Planned.** Add at least one signal that is independent of diff size, such as touched module criticality or test-coverage delta, and record which signal dominated each score so the estimate can be challenged.

### 1.3 Quality starts from a fixed baseline

**Current.** Quality begins at 0.8 for every PR, gains 0.1 when deletions exceed additions, and gains another 0.1 when the PR is merged, capped at 1.0.

**Why.** It rewards net simplification and confirmed merges without needing a reviewer to grade every submission.

**Gap.** Any merged PR that does not delete more than it adds lands between 0.8 and 0.9, so the dimension barely separates a careful patch from a rushed one. The 0.8 floor also means an untouched, low-effort PR still carries most of the weight of a well-reviewed one.

**Planned.** Replace the constant floor with a term derived from review outcomes, and treat "merged without review comments" as evidence of low scrutiny rather than high quality.

### 1.4 Priority has two coarse levels

**Current.** A PR scores 1.0 when a label contains `priority`, `high`, `critical` or `urgent`, and 0.4 otherwise.

**Why.** Labels are cheap to read and already maintained by most repositories.

**Gap.** Labels are self-reported by whoever opens the PR or triages it, so the dimension is only as honest as the labelling. There is no middle band: `medium` and `low` both fall to 0.4, and a mislabelled PR moves the score by 0.12 of the base total.

**Planned.** Map labels to an explicit ordered scale, and cross-check the claim against linked issues rather than trusting the label alone.

### 1.5 The review dimension counts volume, not substance

**Current.** Review is `min(1, (review_comments / 10) + 0.5)`, so any PR with comments starts at 0.5 and ten comments reach 1.0.

**Why.** Comment count is the only review signal reliably present in webhook payloads.

**Gap.** Ten "nit: spacing" comments score the same as a substantive design review, and a PR that needs many rounds of correction is rewarded rather than penalised.

**Planned.** Weight comments by whether they preceded a code change, and cap the credit for repeated comments from the same reviewer on the same hunk.

### 1.6 Reputation is unavailable to new contributors

**Current.** The reputation multiplier is built only from Proof-of-Build-verified, eligible PRs, normalised as `max(0, log(R + 1) / log(501))` and capped at 1.5. With no history the multiplier sits at its floor.

**Why.** It is meant to reward a track record rather than a single good week.

**Gap.** Anyone joining with an established GitHub profile but no Kinetic history is scored as if they had no record at all, and the logarithmic curve means the first several PRs barely move the multiplier. This is the cold-start problem the project claims to solve.

**Planned.** Seed reputation from verifiable off-platform history (merged PRs in registered repositories before the account existed in Kinetic) behind a flag, so the boost is auditable rather than assumed.

### 1.7 The spam penalty needs timestamps that the caller supplies

**Current.** With zero or one timestamp the penalty is 1.0. With more, it is `1 / (1 + 0.1 * (k - 1))`, multiplied by a further 0.8 when the last two timestamps are less than ten minutes apart.

**Why.** Inter-arrival time is the simplest available signal for burst behaviour.

**Gap.** The penalty is inert unless timestamps are present, so a caller that omits them removes the protection entirely. The ten-minute rule also punishes legitimate fast follow-ups, such as fixing a CI failure minutes after opening a PR.

**Planned.** Require timestamps for scoring rather than treating absence as innocence, and exempt revisions on the same PR from the burst penalty.

### 1.8 Scoring only covers registered repositories

**Current.** Only Proof-of-Build-verified PRs from registered repositories enter scoring or reputation calculations.

**Why.** Verification requires repository access, which the project only holds for repositories it has been granted.

**Gap.** A contributor's strongest work may sit in an unregistered project and count for nothing. Coverage depends on maintainers registering, which is outside the contributor's control.

**Planned.** Publish the registered repository list and the registration path so contributors can route work deliberately.

---

## 2. Security

### 2.1 Scoring inputs are only as trustworthy as the webhook sender

**Current.** Contribution data arrives through the GitHub webhook route and is authenticated with `GITHUB_WEBHOOK_SECRET`.

**Why.** Webhooks are the only real-time source of merged-PR events.

**Gap.** Any component holding that secret can assert an arbitrary merged PR. The score is computed from the payload, so a forged delivery scores exactly like a real one. There is also no reconciliation pass against the GitHub API to catch payloads that were accepted but never happened.

**Planned.** Periodically re-derive merged-PR state from the GitHub API and flag deliveries that disagree with it. Rotate the webhook secret as a documented procedure.

### 2.2 The service refuses to start without production secrets

**Current.** `backend/config/env.js` requires `MONGODB_URI`, `GITHUB_CLIENT_ID`, `GITHUB_CLIENT_SECRET`, `SESSION_SECRET`, `JWT_SECRET`, `DID_SEED_SECRET` and `GITHUB_WEBHOOK_SECRET`, rejects known placeholder values, and exits when any is missing.

**Why.** Failing fast is safer than booting with a placeholder signing secret.

**Gap.** This makes the whole backend unusable, including read-only views, when any single credential is absent. It also means a local evaluation of the scoring engine requires a full credential set before the first page loads.

**Planned.** Split the checks into "booting at all" and "enabling privileged routes", so the scoring engine can be inspected without production credentials.

### 2.3 Chain payouts depend on a single signing key

**Current.** `backend/services/flowService.js` reads `FLOW_ADDRESS` and `FLOW_PRIVATE_KEY` and signs transactions with an authorization function built from that key. `FLOW_ADDRESS` becomes mandatory as soon as `FLOW_PRIVATE_KEY` or `FLOW_CONTRACT_ADDRESS` is set.

**Why.** A hot key is the shortest path to an automated payout.

**Gap.** Every payout transaction is authorised by one key held by the backend. Multi-signature approval is enforced by the Cadence contract, not by key custody, so a compromised backend can propose arbitrary payouts and the security of the treasury reduces to the security of that one secret.

**Planned.** Move proposal signing to a separate service with a distinct key and a lower privilege level than execution, and document the contract-side approval threshold as part of the threat model.

### 2.4 Payouts are optional, so the safety path can be skipped

**Current.** If no `FLOW_*` variable is set, the backend starts and the chain functions are simply unavailable.

**Why.** Most local development never touches Flow.

**Gap.** There is no explicit "payouts disabled" state surfaced to users, so a deployment can look healthy while the funding half of the product is inert.

**Planned.** Expose payout capability in a status endpoint and label it in the UI.

### 2.5 No documented rate limiting on scoring endpoints

**Current.** Scoring and evidence routes accept submissions and recompute scores.

**Why.** The endpoints are meant to be called by internal services after a webhook.

**Gap.** As shipped, the protection against repeated scoring calls is whatever the surrounding deployment adds; there is no per-identity budget in the scoring path itself, and recomputation is the expensive step.

**Planned.** Tracked as a separate backlog item; until it lands, rely on network-level limits and treat the API as internal.

---

## 3. Identity

### 3.1 DID issuance depends on a server-side seed

**Current.** Contributor DIDs are `did:key` values built from Ed25519 keys, and `DID_SEED_SECRET` is a required backend secret used when minting identity material.

**Why.** A deterministic seed makes identity reproducible across restarts.

**Gap.** Reproducibility is also a liability: whoever holds the seed can derive the same keys, so the claim that identity is fully self-sovereign holds only while the backend is uncompromised. Users cannot rotate their own identity without losing the score attached to it.

**Planned.** Move key material to client-held keys with the server storing only the public DID, and publish a rotation procedure that carries reputation across a new DID.

### 3.2 Identity is bound to one GitHub account

**Current.** An identity is minted on GitHub authentication and tied to that account.

**Why.** GitHub is the source of contribution events, so it is the natural anchor.

**Gap.** Contributors with work split across accounts cannot merge their record, and losing access to the GitHub account means losing the DID-bound score. There is no recovery path documented.

**Planned.** Support an explicit, audited account-linking flow with a cooling-off period.

---

## 4. IPFS storage

### 4.1 Content is served from an embedded node, not a public gateway

**Current.** `backend/services/didService.js` starts an in-process Helia node with a local blockstore and datastore.

**Why.** An embedded node needs no third-party pinning service and keeps evidence off external infrastructure.

**Gap.** Content is reachable only while that node runs and retains the blocks. If the volume is lost, or the deployment is replaced without migration, the CID still resolves nowhere. Nothing in the current setup pins evidence to a second location.

**Planned.** Pin evidence to at least one independent pinning target and record the pin status next to each CID.

### 4.2 Evidence retrieval has no availability guarantee

**Current.** Evidence is addressed by CID and read back through the same local node.

**Why.** Content addressing gives integrity for free.

**Gap.** Integrity is not availability. A reviewer opening evidence months later has no way to tell whether a missing CID was never stored or was garbage-collected.

**Planned.** Store a per-evidence health record with the last successful retrieval time.

---

## 5. Funding

### 5.1 The treasury contract must already be deployed

**Current.** `FLOW_CONTRACT_ADDRESS` defaults to `FLOW_ADDRESS`, and Cadence code lives under `backend/flow/cadence`.

**Why.** The contract is deployed once and referenced thereafter.

**Gap.** Nothing verifies at boot that the configured address actually hosts the expected contract, so a typo produces a running system whose payouts fail at transaction time rather than at startup.

**Planned.** Add a startup probe that reads a known field from the contract and fails loudly when it is absent.

### 5.2 Funding allocation rests on the same score it is meant to correct for

**Current.** Allocation rules are documented in `backend/docs/FUNDING_ALLOCATION.md` and consume the MSTS score.

**Why.** One number is simpler to audit than several competing ones.

**Gap.** Every weakness in section 1 propagates into money. A contributor who games impact and complexity draws a larger share, and the cap at 100 flattens the top of the distribution so late arrivals cannot catch up within an epoch.

**Planned.** Keep the allocation formula reviewable, and publish each epoch's per-contributor breakdown so an incorrect assessment can be challenged with evidence rather than argument.

### 5.3 Payout finality depends on external chain conditions

**Current.** `proposePayout`, `approvePayout`, `executePayout` and `cancelPayout` each submit a Cadence transaction and wait for sealing.

**Why.** On-chain settlement is the product's promise.

**Gap.** A congested or paused network leaves payouts proposed but unsealed, and the backend records the intent before the chain confirms it. There is no reconciliation job that closes the gap between intent and settlement.

**Planned.** Reconcile intent against chain state on a schedule and expose unsettled payouts as a first-class status.

---

## 6. What is not simulated

For clarity, because "limitation" is easy to confuse with "mock": the scoring engine, the DID minting, the Helia node and the Flow transactions are real implementations, not stand-ins. The limitations above are about coverage, trust concentration and edge behaviour in code that runs, not about placeholder logic.

---

## 7. How to challenge an assessment

If a score or a payout looks wrong:

1. Collect the PR link, the repository, and the score you expected.
2. Note which dimension looks wrong and the inputs that feed it (changed files, commits, additions, deletions, review comments, labels).
3. Open an issue on this repository with those inputs, or raise it on the Code Social Discord during the contribution period.

Because the score is a pure function of the inputs listed above, a wrong score is usually traceable to a wrong input rather than to the formula. Reports that include the inputs are actionable; reports that only state a disagreement are not.
