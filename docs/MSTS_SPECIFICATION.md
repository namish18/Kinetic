# MSTS technical specification

This document describes `msts-v2.0.0` as implemented at commit `1266b7f`. The executable reference is [contributionService.js](../backend/services/contributionService.js), with the velocity calculation in [kineticMechanisms.js](../backend/services/kineticMechanisms.js). The [algorithm overview](../contribution_algo.md) describes the broader design.

## Inputs and eligibility

The indexed contributor calculation reads GitHub PR details mapped by `toPRShape` in [contributionIndex.js](../backend/services/contributionIndex.js). It selects indexed merge events for the contributor in registered repositories with fetched details. Proof of Build must be verified for an event to earn points or contribute to reputation. An event without verified proof can still contribute a timestamp to the velocity calculation. The scoring window and registered repositories affect the input population.

| Dimension | GitHub PR input | Formula | Measurement limitation |
| --- | --- | --- | --- |
| Complexity | Additions and deletions | `min(1, ln(additions + deletions + 1) / ln(10001))` | Measures churn. Formatting or generated code can raise it. |
| Impact | Changed files and commits | `min(1, (2 × changed_files + commits) / 50)` | Measures breadth and commit count. Splitting work across files or commits can raise it. |
| Quality | Additions, deletions and merge state | Start at `0.8`, add `0.1` if deletions exceed additions and `0.1` if `merged === true`. Cap at `1`. | Deletion volume and merge state are proxies for quality. |
| Review | Review-comment count | `min(1, 0.5 + review_comments / 10)` | Five comments reach the ceiling regardless of substance or reviewer independence. |
| Priority | Label names | `1` if a lowercased label contains `priority`, `high`, `critical` or `urgent`. Otherwise `0.4`. | Substring matching also accepts labels such as `low priority` and `noncritical`. |

Missing count fields in the complexity, impact and review formulas default to zero. Missing labels yield the default priority. The quality bonus uses the original addition and deletion fields in its comparison.

## Gates, weights and score

Apply the gates in order. Quality or review below `0.3` returns zero. Impact and complexity both below `0.2` also return zero. Equality passes the relevant threshold. The first gate is unreachable for ordinary nonnegative GitHub counts because extracted quality starts at `0.8` and review starts at `0.5`. The second gate can reject small fixes, including documentation. For integer counts it applies when total churn is at most five lines and `2 × changed_files + commits < 10`.

For eligible metrics, compute the base as the sum of each metric times its weight. Default weights are `0.2` each. When repository weights are supplied, the scorer uses them directly without renormalizing them.

For indexed contributor reputation, count the proof-verified PRs, average their review metrics, and sum their impact metrics. These inputs are collected before the scoring gates. Consistency is zero for an empty population and `0.5` for one PR or at most one valid timestamp in a nonempty population. Otherwise, use `clamp(distinct calendar weeks / 5, 0.2, 1)`, using local time and merge timestamps with an update timestamp fallback when available. The calendar-week bucket is `ceil((elapsed days from local January 1 + weekday of January 1 + 1) / 7)` and includes the local year.

Compute reputation `R` as `10 × acceptedPRs + 25 × averageReview + 30 × summedImpact + 20 × consistency` with the default coefficients. The implementation rounds to two decimal places and floors at zero. Review and consistency inputs are clamped to [0, 1], while count and historical impact are floored at zero. The coefficients can be configured with `REPUTATION_ALPHA`, `REPUTATION_BETA`, `REPUTATION_GAMMA` and `REPUTATION_DELTA`. The indexed contributor path selects coefficient overrides from request options, the first eligible PR's repository, then the stored user configuration, in that order. Unspecified coefficients use their defaults.

`reputationMultiplier = min(1.5, 1 + 0.5 × clamp(ln(R + 1) / ln(501), 0, 1))`. An input reputation of zero gives a multiplier of one. The cap starts at 500.

For `k` supplied timestamps, velocity is 1 for zero or one timestamp. Otherwise start with `1 / (1 + 0.1 × (k - 1))`, multiply by `0.8` if the last timestamp minus the preceding timestamp is under 10 minutes, and round to four decimals with JavaScript `toFixed`. The function uses the supplied order and a signed difference. The indexed contributor path fetches events in descending merge order and passes the timestamp prefix through the PR being scored, using creation time where present and merge time otherwise. Consequently a negative interval triggers the extra penalty, even when the events occurred far apart. A rounded penalty below `0.8` sets the spam flag.

Raw score is `base × reputationMultiplier × velocityPenalty`, rounded to four decimals with `toFixed`. Displayed PR points are `Math.round(raw × 20 × 10) / 10`. The indexed contributor sum uses persisted PR points, rounds to one decimal place and caps the result at 100. The organization rollup passes reputation without timestamps, sums `raw × 20` before rounding, and applies the same contributor cap. The single-PR preview passes timestamps without reputation. Record the scoring path when reproducing a result.

## Worked examples

These fixtures use GitHub-shaped counts and the production metric extractor and scorer. The examples isolate per-PR scoring with the default weights, zero reputation, and one timestamp.

| Input | Merged priority PR | Merged one-line documentation PR |
| --- | --- | --- |
| Additions / deletions | 99 / 0 | 1 / 0 |
| Changed files / commits | 10 / 5 | 1 / 1 |
| Review comments | 3 | 0 |
| Labels | `high priority` | `documentation` |
| Impact / complexity | `25/50 = 0.5` / `ln(100)/ln(10001) ≈ 0.499995` | `3/50 = 0.06` / `ln(2)/ln(10001) ≈ 0.075257` |
| Quality / review / priority | 0.9 / 0.8 / 1 | 0.9 / 0.5 / 0.4 |

- **Priority PR.** Both gates pass. The base is approximately `(0.5 + 0.499995 + 0.9 + 0.8 + 1) × 0.2 = 0.739999`. With both multipliers at one, the raw score rounds to `0.7400`, yielding **14.8 points**.
- **Documentation PR.** Impact and complexity are both below `0.2`, so the micro-PR gate returns **0 points** before weighting or multipliers.

## Known limitations

The current five-dimensional calculation uses PR metadata proxies. Patch analysis, substantive review assessment, ecosystem impact, duplicate detection and revert handling should not be inferred from the overview or the presence of helper functions. See [adversarial scoring findings](SCORING_ADVERSARIAL_TESTS.md) for the tested behavior of overlapping PRs, inflated churn, low-value reviews and reverted work. Differences between the overview and the formulas above are candidates for follow-up model changes.

## Versioning and disputes

`ALGORITHM_VERSION` identifies the scoring implementation. `ensureAlgorithmVersion` records its configuration and marks that version active. For an audit, use the version and stored calculation evidence for the assessment under review. Capture the exact code revision, effective weights, normalized metrics, reputation, ordered timestamps and proof status where available. Some persisted records can predate the active configuration, and recomputing against current GitHub statistics or a refreshed index can yield a different result.

To dispute a score, send the repository maintainer the PR URL, assessment date, observed points, and the specific input or formula step you believe was misapplied. Include the expected calculation and an evidence reference or digest if available. Share private repository details through a private channel. The maintainer can compare the indexed PR and proof status with the preserved evidence, replay the recorded configuration, and record whether the case is a data correction or a scoring-policy discrepancy. This is a suggested review procedure. The formulas do not define an appeal workflow or automatically revise a payout.
