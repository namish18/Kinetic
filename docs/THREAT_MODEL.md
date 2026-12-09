# Threat Model

Scope: the Kinetic backend, the scoring pipeline, the identity layer, IPFS evidence storage and the Flow treasury, as they exist on `main`. This document is the counterpart to `docs/KNOWN_LIMITATIONS.md`: that file records where the system is incomplete, this one records where it is attacked.

Method: assets first, then who can reach them, then scenarios grouped by the thing being attacked. Each scenario states impact, the mitigation present in the code today, and what remains after that mitigation. Residual risks are restated together in section 7 so they can be tracked without reading the whole file.

---

## 1. Assets

| Asset | Where it lives | Why it matters |
|---|---|---|
| Treasury funds (FLOW) | Flow chain, `KineticPayout.cdc` | Direct monetary loss |
| Payout authority | `FLOW_PRIVATE_KEY` in backend env | Whoever signs spends the treasury |
| Contribution scores | MongoDB, derived from webhook payloads | Determines allocation |
| Reputation history | MongoDB, `historicalContributionAlgorithms.js` | Multiplier up to 1.5x on every future PR |
| Identity (DID) | `didService.js`, `DID_SEED_SECRET` | Binds a person to their record |
| Evidence packages | IPFS via embedded Helia | Justifies a score after the fact |
| OAuth and session secrets | Backend env | Account takeover of any contributor |
| Webhook integrity | `GITHUB_WEBHOOK_SECRET` | Gate for every scoring input |

The ordering is deliberate. Anything that ends in a payout outranks anything that only affects a number, and the signing key outranks everything else in the backend.

## 2. Actors

- **Contributor** — legitimate, untrusted. Submits PRs and evidence; benefits from a higher score.
- **Maintainer of a registered repository** — semi-trusted. Controls merges, review comments and labels, all of which are scoring inputs.
- **Sponsor / treasury operator** — trusted for funding, not trusted to be infallible.
- **Backend operator** — holds every secret in `backend/config/env.js`. Effectively trusted today; section 3 explains why that is the largest concentration of power in the system.
- **External attacker** — no credentials. Reaches the webhook route, the OAuth callback and IPFS CIDs.
- **Insider with partial credentials** — holds one secret but not all. The most likely source of a real incident.
- **Sybil cluster** — one person, many GitHub accounts, acting as several contributors.

## 3. Trust boundaries

There are four, and only one of them is cryptographic.

1. **GitHub → backend (webhook route).** Authenticated by a shared secret (`GITHUB_WEBHOOK_SECRET`). No signature is re-derived from the GitHub API, so the boundary is "whoever holds the secret" rather than "GitHub".
2. **Backend → Flow (transaction signing).** A single key (`FLOW_PRIVATE_KEY`) authorises proposals. The boundary is key custody, not the Cadence contract.
3. **Backend → IPFS (evidence publication).** Content is addressed by CID, so integrity is structural; confidentiality is not.
4. **Contributor → contributor.** No boundary at all. Every contributor's evidence is public by design, which is correct for auditability and wrong for anything accidentally included in the package.

## 4. Attack scenarios — contribution and scoring

### 4.1 Forged webhook deliveries

A party holding `GITHUB_WEBHOOK_SECRET` posts a payload asserting a merged PR that never existed. The score is computed from the payload, so the forged delivery scores exactly like a real one.

**Mitigation present.** Secret-gated route.
**Residual.** No reconciliation against the GitHub API. A forged PR persists until someone notices the repository lacks it. Rotating the secret is the only current response, and there is no documented procedure for it.

### 4.2 Size inflation to lift impact and complexity

Impact is `min(1, ((changed_files * 2) + commits) / 50)` and complexity grows with `additions + deletions`. A contributor renames a symbol across forty files, or reformats a module, and both dimensions rise without any added difficulty.

**Mitigation present.** Complexity is logarithmic, so the second thousand lines are worth much less than the first.
**Residual.** The logarithm only softens the curve. Twenty small PRs in one repository still move the score far more than one hard fix.

### 4.3 Comment inflation to lift the review dimension

Review credit is `min(1, (review_comments / 10) + 0.5)`. Ten short comments reach the maximum, whoever wrote them and however trivial they were.

**Mitigation present.** None in the scoring path.
**Residual.** A contributor and a friendly reviewer can reach the ceiling cheaply. Round-tripping corrections is rewarded rather than penalised.

### 4.4 Self-merge and unreviewed merges

The contribution rules require a human maintainer review, but the scoring engine cannot tell a reviewed merge from a self-merged one; it sees a merged PR with few or no comments, which also happens to score a solid 0.8 quality.

**Mitigation present.** Policy-level only ("every scored PR must be reviewed by a human maintainer"). Any automatic-merge detection is outside the scoring path.
**Residual.** A contributor who administers a registered repository can score their own work. This is the cheapest route to a high score and no code currently blocks it.

### 4.5 Duplicate and copy-pasted work

Two contributors submit the same diff, or one resubmits their own earlier patch.

**Mitigation present.** `duplicatePrDetector.js` extracts normalised added and removed lines from a unified diff, strips headers, whitespace and single-line comments, and compares token sets. Formatting-only variations therefore do not evade it.
**Residual.** Normalisation stops whitespace tricks, not paraphrased code. A renamed-variable copy passes. Detection also cannot see across repositories.

### 4.6 Sybil clusters

One person registers several GitHub accounts, each with a thin but independent history, and collects several small scores plus several reputation floors.

**Mitigation present.** Reputation is built only from Proof-of-Build-verified PRs, so an account with no verified history contributes little.
**Residual.** The floor is still non-zero and the cap is per-account. Nothing links accounts by device, payment destination or review graph, so a cluster is only visible socially, not structurally.

## 5. Attack scenarios — identity

### 5.1 Seed compromise

`DID_SEED_SECRET` is required and used when minting identity material. Anyone with the seed and the derivation inputs can reproduce keys.

**Mitigation present.** The secret is validated at boot and a known placeholder value is rejected (`backend/config/env.js`).
**Residual.** Once leaked, every derived identity is forgeable, and contributors cannot rotate away from it without abandoning the score attached to the DID. There is no rotation path documented.

### 5.2 Account loss

Identity is bound to one GitHub account. Losing that account means losing the DID-bound record, and there is no recovery or linking flow.

**Mitigation present.** None.
**Residual.** Accepted as a limitation rather than defended against.

## 6. Attack scenarios — evidence and funds

### 6.1 Evidence leakage on publication

Evidence packages go to IPFS, where publication is permanent and public. An email address, a token or a credential inside a package cannot be withdrawn afterwards.

**Mitigation present.** `evidencePrivacy.js` applies two layers: field sanitizers that rebuild every published value from safe parts instead of copying free text, and a final scan of the finished package for emails, tokens and credentials that refuses to publish when it finds any. Findings name only the kind of data and where it was found, never the value, so a secret cannot leak through a log line.
**Residual.** Sanitizers only catch what they know about. A novel identifier shape passes both layers, and once published the CID is permanent even if the pin is later dropped.

### 6.2 Evidence tampering

A contributor rewrites history after the fact by claiming a different diff.

**Mitigation present.** Content addressing: a CID commits to the exact bytes, so a modified package has a different CID.
**Residual.** Integrity is not authenticity. Nothing binds a CID to the PR it is supposed to justify at publish time, so a contributor can publish a favourable package and point at it later.

### 6.3 Signing-key compromise

The backend signs every payout proposal with `FLOW_PRIVATE_KEY`.

**Mitigation present.** The Cadence contract enforces `requiredApprovals` before execution (`KineticPayout.cdc`). `getRequiredApprovals()` validates that the on-chain threshold is a positive safe integer, and `flowService.js` refuses an invalid threshold.
**Residual.** The contract's `requiredApprovals` initialises to **1** (`KineticPayout.cdc`), so a deployment that never raises it lets a single approval settle a payout. Combined with a compromised signing key, that is unilateral spending. Multi-signature safety is a configuration decision the code does not force.

### 6.4 Contract address mismatch

`FLOW_CONTRACT_ADDRESS` defaults to `FLOW_ADDRESS`. A wrong or empty value yields a backend that starts cleanly and fails only when a transaction is submitted.

**Mitigation present.** Fail-fast validation of the Flow variables as a group.
**Residual.** Nothing reads a known field from the contract at boot, so misconfiguration is discovered at payout time, after users have been promised funds.

### 6.5 Intent recorded before settlement

`proposePayout`, `approvePayout` and `executePayout` each submit a transaction and await sealing, but the backend records intent before the chain confirms. A congested or paused network leaves proposals that look like payments.

**Mitigation present.** Each step is a separate transaction, so a failure is at least visible as a stuck state.
**Residual.** No scheduled reconciliation between intent and settlement. Unsettled payouts are indistinguishable from settled ones without reading the chain by hand.

## 7. Residual risk register

Ordered by expected loss, not by likelihood.

| # | Residual risk | Severity | Related backlog |
|---|---|---|---|
| 1 | Single-approval default in the payout contract | Critical | DOC-05 §6.3, ENH: raise default threshold |
| 2 | One signing key authorises all proposals | Critical | DOC-05 §6.3, split proposal and execution keys |
| 3 | No reconciliation of webhook claims against the GitHub API | High | DOC-05 §4.1 |
| 4 | Self-merge in a self-administered repository scores normally | High | DOC-05 §4.4 |
| 5 | Seed compromise is unrecoverable and unrotatable | High | DOC-05 §5.1 |
| 6 | Size inflation drives impact and complexity | Medium | DOC-05 §4.2, §1.2 of KNOWN_LIMITATIONS |
| 7 | Comment inflation drives the review dimension | Medium | DOC-05 §4.3 |
| 8 | Paraphrased duplicates evade the detector | Medium | DOC-05 §4.5 |
| 9 | CID not bound to the PR it justifies at publish time | Medium | DOC-05 §6.2 |
| 10 | Novel identifiers pass evidence sanitizers | Medium | DOC-05 §6.1 |
| 11 | Contract misconfiguration found only at payout time | Medium | DOC-05 §6.4 |
| 12 | Sybil clusters only visible socially | Low | DOC-05 §4.6 |
| 13 | Account loss forfeits the record | Low | DOC-05 §5.2 |

Items 1 and 2 are the only ones where a single party can move money without a second party noticing, which is why they sit at the top even though they require a compromised or careless deployment rather than a clever attack.

## 8. What this model does not cover

- Frontend-only issues: XSS in the Next.js app, session fixation in the browser, and supply-chain risk in npm dependencies. These are real but belong to the frontend review.
- GitHub's own security posture. The model assumes GitHub authenticates users correctly.
- Flow protocol-level failures: consensus stalls, cadence version upgrades, and account key rotation at the chain level.
- Legal and tax handling of payouts, which no amount of code review addresses.

## 9. Maintaining this document

Add a scenario when a new external input enters scoring or funding. Retire one only when the residual column becomes empty, not when the mitigation lands — most entries here already have a mitigation, which is why the residual column is the interesting one.
