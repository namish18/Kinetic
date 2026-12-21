# Security Assumptions

This document states what Kinetic asks you to trust, what you can check for yourself, and what remains centralized despite the project's decentralization claims. It is written for a technical reviewer deciding whether the system deserves credibility, and it is deliberately blunt: an assumption that is stated can be argued with, while one that is implied cannot.

Companion documents: `docs/THREAT_MODEL.md` (what attacks these assumptions) and `docs/KNOWN_LIMITATIONS.md` (where the implementation falls short of its claims).

---

## 1. The one-sentence version

You must trust GitHub to say who someone is and what they did, you must trust the backend operator not to misuse the signing key or the identity seed, you must trust Flow to settle what it accepts, and you can verify the arithmetic of a score, the integrity of an evidence file and the existence of an on-chain payout without trusting any of them.

Everything below expands that sentence.

## 2. What you must trust

### 2.1 GitHub as the identity provider

Authentication is a GitHub OAuth round trip, and every scoring input originates from a GitHub webhook or API read. Kinetic does not verify identity independently; it inherits GitHub's.

**Consequence.** Anyone who can control a GitHub account controls the corresponding Kinetic identity. A compromised GitHub account is a compromised Kinetic record, and Kinetic cannot detect it.

**What would remove this.** An independent attestation step, such as a signed challenge from a key the contributor holds outside GitHub. Not implemented.

### 2.2 The backend operator, for secrets

`backend/config/env.js` requires `MONGODB_URI`, `GITHUB_CLIENT_ID`, `GITHUB_CLIENT_SECRET`, `SESSION_SECRET`, `JWT_SECRET`, `DID_SEED_SECRET` and `GITHUB_WEBHOOK_SECRET`, and treats `FLOW_PRIVATE_KEY` as optional-but-privileged. Any party holding this set can mint identities, forge scoring inputs and sign payouts.

**Consequence.** The operator is trusted with more power than any other actor in the system. This is a single trust anchor, not a distributed one, and it is the most important thing to understand about the current deployment model.

**What would remove this.** Splitting the secret set across separate services with distinct privileges, so no single operator holds both the identity seed and the signing key. Not implemented.

### 2.3 The scoring code that is actually deployed

The repository is open, so the formulas are inspectable. What is not inspectable is which commit a given deployment runs, or whether the deployment applies the formulas it publishes.

**Consequence.** "The algorithm is open source" and "the scores you see were produced by that algorithm" are different claims. Only the first is verifiable today.

**What would remove this.** A published build hash and a signed score receipt per PR. Not implemented.

### 2.4 Flow for settlement

Payouts are Cadence transactions. Kinetic records intent, Flow decides finality.

**Consequence.** A network stall leaves proposals unsettled, and Kinetic cannot force settlement. Payout finality is not something the backend controls.

### 2.5 The registered repository list

Only Proof-of-Build-verified PRs from registered repositories are scored. The list is maintained outside the contributor's control.

**Consequence.** A contributor's eligibility partly depends on a maintainer's decision to register, which is a governance dependency rather than a technical one.

## 3. What you can verify independently

Each item here can be checked without trusting the operator. This is the part of the system that earns its decentralization language.

### 3.1 The score arithmetic

The final score is a pure function of published inputs:

```
FinalScore = round(BaseScore x ReputationMultiplier x SpamPenalty, 4)
BaseScore  = sum of five weighted dimensions (default 0.2 each)
```

Impact, complexity, quality, review and priority are each defined by a closed formula in `readme.md` and `contribution_algo.md`. Given changed files, commits, additions, deletions, review comments and labels, you can reproduce the number by hand. A disagreement is therefore usually traceable to a wrong input rather than to an ambiguous formula.

**Limitation of this check.** You can verify the arithmetic, not the inputs. Verifying that a PR really touched forty files requires reading GitHub, which returns you to §2.1.

### 3.2 Evidence integrity

Evidence packages are stored by CID. A CID commits to exact bytes, so a modified package has a different address. If you have a CID and can retrieve the content, you know it is unaltered.

**Limitation of this check.** Integrity is not authenticity. Nothing binds a CID to the PR it is supposed to justify at publish time, so you can prove a file is unchanged, not that it is the right file.

### 3.3 On-chain payouts

Every payout is a Flow transaction. Balances, proposals, approvals and executions are readable from the chain, independently of what the backend reports.

**Limitation of this check.** The chain shows what was paid, not whether it should have been. Correctness of the amount depends on the score, which returns you to §3.1.

### 3.4 Duplicate detection behaviour

`duplicatePrDetector.js` normalises diff tokens before comparing, stripping headers, whitespace and single-line comments. The normalisation rules are readable, so you can predict whether a given pair of patches would be flagged.

### 3.5 Evidence sanitisation behaviour

`evidencePrivacy.js` documents its two layers: field sanitizers that rebuild values from safe parts, and a final scan that refuses to publish a package containing an email, token or credential. Findings name the kind of data, never the value. Both behaviours are testable against the shipped code.

## 4. What remains centralized

Stated plainly, because the project's framing invites the opposite assumption.

### 4.1 Identity issuance

Contributor DIDs are `did:key` values, which is a genuine self-sovereign format — but the keys are derived using `DID_SEED_SECRET`, a required backend secret. The DID is decentralised in format and centralized in custody.

**Failure point.** Seed compromise forges any identity, and there is no rotation path that preserves a contributor's score.

**Honest summary.** Kinetic issues sovereign-format identifiers from a central seed. That is not self-sovereign identity; it is a centralized registry with a standard encoding.

### 4.2 Payout authority

One key, `FLOW_PRIVATE_KEY`, signs every proposal. The Cadence contract gates execution behind `requiredApprovals`, but that value initialises to **1** in `KineticPayout.cdc`, and nothing in the deployment flow forces it higher.

**Failure point.** A deployment that never raises the threshold has single-approval payouts signed by a single key. Under those settings the treasury has one effective control, not two.

**Honest summary.** Multi-signature is available and configurable, not enforced.

### 4.3 Data storage

Scores, reputation history and session state live in MongoDB reached through `MONGODB_URI`. There is no replication or backup policy described in the repository.

**Failure point.** Loss of that database loses every score and every reputation record. DIDs survive on chain; the human-readable history behind them does not.

### 4.4 Evidence availability

Evidence is served by an embedded Helia node with a local blockstore. Nothing pins it to a second location.

**Failure point.** If the node's volume is lost, the CIDs still resolve nowhere. Integrity survives; availability does not.

### 4.5 Deployment authority

The operator decides which commit runs, which repositories are registered, and which environment values are set. Those three decisions shape every score.

**Failure point.** None of them is logged in a way a contributor can audit.

## 5. How these assumptions interact with the threat model

Each assumption above is the premise of a scenario in `docs/THREAT_MODEL.md`:

| Assumption | Scenario it enables |
|---|---|
| §2.1 GitHub is identity | 4.6 Sybil clusters, 5.2 account loss |
| §2.2 Operator holds all secrets | 6.3 signing-key compromise, 5.1 seed compromise |
| §2.3 Deployed code is unverifiable | 4.2 size inflation, 4.3 comment inflation |
| §2.4 Flow decides finality | 6.5 intent recorded before settlement |
| §2.5 Registration is external | 1.8 coverage limits in KNOWN_LIMITATIONS |
| §3.1 inputs come from GitHub | 4.1 forged webhook deliveries |

The pattern is consistent: verification is available for arithmetic and for chain state, while trust is required for inputs and for custody. Any future work that moves an item from section 2 to section 3 is a genuine decentralization step; work that only reformats an item in section 4 is not.

## 6. For a reviewer deciding whether to trust a score

Ask three questions in this order:

1. **Can I reproduce the arithmetic?** Yes — the formulas are closed and published (§3.1).
2. **Can I verify the inputs?** Only by reading GitHub yourself (§3.1, §2.1).
3. **Who could have changed the number without leaving a trace?** The operator, via the deployed code or the secret set (§2.2, §2.3).

If the answer to 3 matters for your decision, the current system is not yet sufficient, and no amount of open-source formula publishing changes that. Section 2.2 is the gap to close first.
