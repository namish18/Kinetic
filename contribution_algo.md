

---

# FINAL ALGORITHM

This document describes the scoring behavior implemented by \`backend/services/contributionService.js\` and its Proof-of-Build and spam-penalty helpers. It is documentation only; the formulas and runtime behavior are defined by the implementation.

## Step 0: Scoring Scope and Inputs

The main contributor-scoring flow considers merged pull requests authored by the contributor in repositories registered with Kinetic. PR details must be indexed before scoring.

Each PR is evaluated using five normalized metrics: impact, complexity, quality, review, and priority. Repository-specific metric weights may be configured. If no repository weights are supplied, each metric has a default weight of 0.2. The reputation influence constant is \`λ = 0.5\`, and the reputation normalization reference maximum is 500.

## Step 1: Proof-of-Build Eligibility Gate

A merged PR is eligible for scoring and reputation only when its Proof-of-Build status is \`verified\`. Kinetic checks the PR head commit first and then the merge commit, when available, in the repository into which the PR was merged.

- Workflow runs must be associated with the exact commit SHA being checked.
- Only runs triggered by the commit itself count: \`push\`, \`pull_request\`, and \`merge_group\`. Scheduled and manually dispatched runs are ignored.
- For each workflow/event pair, Kinetic considers the latest run. A commit is verified when at least one considered run succeeded and no considered latest run is pending or has a failing conclusion (\`failure\`, \`timed_out\`, or \`startup_failure\`).
- A failed or pending head-commit check does not prevent Kinetic from checking the merge commit.
- If neither commit verifies, the PR is not scored and does not contribute to reputation. Its submission timestamp is still included in the timestamp history used for spam penalties.
- If \`GITHUB_PAT\` is unavailable or GitHub cannot be checked, verification is unknown; the PR is not scored until verification can be completed. Unknown checks are not stored as a final verdict and can be retried.
- A repository with no qualifying successful GitHub Actions run cannot produce a verified contribution.

Only verified PRs from registered repositories proceed to metric calculation and reputation aggregation.

## Step 2: PR Metric Calculation

The scoring service derives the following values from GitHub PR data:

| Metric | Implementation |
|---|---|
| Impact | \`min(1, ((changed_files * 2) + commits) / 50)\` |
| Complexity | Structural model: 0.10 LOC + 0.35 AST + 0.20 dependencies + 0.20 architecture + 0.15 structural (each signal normalized to [0, 1]) |
| Quality | Starts at 0.8; add 0.1 when deletions exceed additions and add 0.1 when the PR is merged; cap at 1.0. |
| Review | \`min(1, (review_comments / 10) + 0.5)\` |
| Priority | 1.0 if any PR label contains \`priority\`, \`high\`, \`critical\`, or \`urgent\` (case-insensitive); otherwise 0.4. |

The `structural-v1` model uses Acorn AST analysis for JavaScript functions/classes, branches, loops, nesting, imports/exports, async constructs, and error handling. Dependency signals include manifest/lockfile edits and imported packages or internal modules. Architectural scope considers the repository layers touched (for example, data, core services, security, API, and infrastructure). Structural signals include file additions/removals/renames, schema or contract changes, exported declarations, and changed-file spread. LOC contributes only 10% of the full model.

For historical PRs without stored file-level analysis, the metadata fallback is 0.20 LOC + 0.50 changed-files + 0.30 commits, with each input logarithmically normalized. This keeps LOC a minor signal even when AST/file evidence is unavailable. The scoring implementation records the component breakdown with the contribution evidence.

## Step 3: Anti-Gaming Filters

A PR receives a zero score if either condition is true:

\`\`\`
quality < 0.3 OR review < 0.3
impact < 0.2 AND complexity < 0.2
\`\`\`

The first condition enforces the minimum quality and review thresholds. The second rejects a PR only when both impact and complexity are below 0.2.

## Step 4: Weighted Base Score

For a PR that passes the filters:

\`\`\`
BaseScore =
  w_impact     * impact +
  w_complexity * complexity +
  w_quality    * quality +
  w_review     * review +
  w_priority   * priority
\`\`\`

The repository's configured weights are used when present. Otherwise, the defaults are 0.2 for each of the five metrics.

## Step 5: Contributor Reputation

Reputation is calculated from the contributor's Proof-of-Build-verified PRs in the scoring set. The evidence values are:

- \`acceptedPRs\`: number of eligible PR records.
- \`avgReviewScore\`: average review metric across eligible PRs.
- \`historicalImpact\`: sum of impact metrics across eligible PRs.
- \`consistency\`: 0 when there are no eligible PRs; 0.5 for one eligible PR; otherwise \`min(1.0, max(0.2, unique_active_calendar_weeks / 5))\`. Calendar weeks are derived from merge timestamps, falling back to update timestamps.

Raw reputation is:

\`\`\`
R = α * acceptedPRs
  + β * avgReviewScore
  + γ * historicalImpact
  + δ * consistency
\`\`\`

Default coefficients are α = 10, β = 25, γ = 30, and δ = 20. These coefficients can be overridden by configured reputation weights. The implementation clamps average review score and consistency to [0, 1], clamps accepted PR count and historical impact to non-negative values, and rounds raw reputation to two decimal places.

The normalized reputation and multiplier are:

\`\`\`
R_norm = max(0, log(R + 1) / log(501))
RepMult = min(1.5, 1 + 0.5 * min(1, R_norm))
\`\`\`

The multiplier therefore ranges from 1.0 to 1.5. The same contributor reputation is applied to each eligible PR in the current scoring calculation.

## Step 6: Timestamp-Based Spam Penalty and Final PR Score

The scoring flow collects submission timestamps from the registered-repository PR events, preferring \`created_at\` and falling back to \`merged_at\`. Unverified PR submissions remain in this timestamp history, even though they are excluded from metric scoring and reputation.

For the timestamp array supplied to a PR calculation:

- With zero or one timestamp, the penalty is 1.0.
- For \`k > 1\`, the base penalty is \`1 / (1 + 0.1 * (k - 1))\`.
- If the last two timestamps in the supplied array are less than 10 minutes apart, the base penalty is multiplied by 0.8.
- The penalty is rounded to four decimal places.

The final PR score is:

\`\`\`
FinalPRScore = round(BaseScore * RepMult * SpamPenalty, 4)
\`\`\`

If a PR fails an anti-gaming filter, its score is zero. Otherwise, the formula above is used.

## Step 7: Contribution Points and Contributor Score

Each PR score is converted to contribution points:

\`\`\`
PRPoints = round(FinalPRScore * 20, 1)
\`\`\`

Points are accumulated across eligible PRs. The contributor's final score is rounded to one decimal place and capped at 100:

\`\`\`
ContributorScore = min(100, round(sum(PRPoints), 1))
\`\`\`

The score calculation persists per-PR score details and the algorithm/configuration snapshot. Proof-of-Build-unverified PRs are excluded from the scored PR list and reputation evidence.

## Step 8: Payout Calculation

Payout allocation is separate from the contribution-scoring formulas above. The repository currently documents two payout paths:

### 8.1 PR Webhook Payout

- Calculates payout using the normalized individual PR score.
- Payout = \`min(10, round(PRScore × 0.1, 3))\` FLOW.
- The payout is capped at 10 FLOW per PR.

### 8.2 Organization Payout

- Calculates payout using the contributor's organization score.
- Payout = Contributor Total Score × 5 FLOW.
- If the contributor has no linked wallet, the payout is marked as pending.

These payout calculations are not part of the MSTS PR score formula and do not guarantee that total payouts equal a predefined bounty pool.

---

# EXPLANATION (WHY THIS WORKS)

---

## 1. Fairness via Base Score

The base score combines five repository-configurable metrics:

- Impact
- Complexity
- Quality
- Review
- Priority

Each metric contributes according to its configured repository weight.

---

## 2. Anti-Gaming Protection

| Attack | Defense |
|---|---|
| Very large PRs | Logarithmic complexity scaling |
| Spam or micro PRs | Minimum impact and complexity thresholds, plus timestamp-based submission penalties |
| Low-quality PRs | Quality and review score cutoffs |
---

## 3. Reputation (Long-Term Incentive)

- Reputation combines accepted PR count, average review score, historical impact, and consistency.
- Logarithmic normalization limits the influence of high reputation values.
- The reputation multiplier is capped at 1.5.
- Contributors without historical reputation receive no reputation boost.

---

## 4. Stability of System

Because:

```
Final PR Score = Base Score × Reputation Multiplier × Spam Penalty
```

You get:

* Objective fairness (metrics)
* Long-term incentives (reputation)

---

## 5. Payout Calculation

Payouts are calculated using two separate mechanisms:

- PR webhook payouts are based on individual PR scores, with a maximum of 10 FLOW per PR.
- Organization payouts are based on contributor scores, at 5 FLOW per point.

The implementation does not guarantee that total payouts equal a predefined bounty pool.

---

contributors and organizations will login with their github
the contributor will add their repos, they can define the weights for each repos based on it the bounty payout will be calculated/