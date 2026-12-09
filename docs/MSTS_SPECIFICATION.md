# MSTS Technical Specification

**Algorithm:** `MSTS Contribution Scoring`
**Version string:** `msts-v2.0.0` (`ALGORITHM_VERSION` in `backend/services/contributionService.js`)
**Status:** implemented and live. This document specifies what the code does, not what it was intended to do.

Reference implementation: `extractPRMetrics()` and `calculatePRScore()` in `backend/services/contributionService.js`. Penalty helper: `calculateSpamPenalty()` in `backend/services/kineticMechanisms.js`. Where this document and the code disagree, the code wins and this document is wrong.

Companion documents: `contribution_algo.md` (narrative description), `docs/KNOWN_LIMITATIONS.md` (weaknesses), `docs/THREAT_MODEL.md` (attacks).

---

## 1. Purpose and pipeline position

MSTS produces one number per merged pull request. That number becomes leaderboard points, and the accumulated number determines a contributor's funding share. The pipeline is:

```
GitHub PR object -> extractPRMetrics() -> five normalised dimensions (0..1)
                 -> anti-gaming gates    -> zero, or continue
                 -> calculatePRScore()   -> base x reputation x spam
                 -> points = round(score x 20, 1)
                 -> contributor total capped at 100
```

Every dimension is normalised to the closed interval `[0, 1]` before weighting, so the weights are directly comparable.

## 2. Inputs and their sources

| Symbol | Input | Source field | Range |
|---|---|---|---|
| `A` | additions | `pr.additions` | integer ≥ 0 |
| `D` | deletions | `pr.deletions` | integer ≥ 0 |
| `F` | changed files | `pr.changed_files` | integer ≥ 0 |
| `C` | commits | `pr.commits` | integer ≥ 0 |
| `V` | review comments | `pr.review_comments` | integer ≥ 0 |
| `M` | merged flag | `pr.merged` | boolean |
| `L` | labels | `pr.labels[].name` | strings |
| `R` | contributor reputation | `context.reputation` | number ≥ 0 |
| `T` | submission timestamps | `context.timestamps` | array of ISO times |

All five geometric inputs come from the GitHub PR object as delivered by webhook. Nothing is recomputed from a clone, so every value in this table is taken on trust from the payload. This is the single most important property of the specification: **MSTS is a function of reported metadata, not of the diff it describes.**

Repository-level weights may override the defaults; when absent, each of the five dimensions carries `0.2`.

## 3. Dimension normalisation

### 3.1 Complexity (`complexity`)

```
linesChanged = A + D
complexity   = min(1, ln(linesChanged + 1) / ln(MAX_LINES + 1))
```

with `MAX_LINES = 10000`, so `ln(10001) ≈ 9.2104`.

| lines changed | complexity |
|---|---|
| 0 | 0.0000 |
| 5 | 0.1945 |
| 85 | 0.4836 |
| 500 | 0.6767 |
| 5 000 | 0.9241 |
| 10 000 | 1.0000 |

The logarithm means the first hundred lines carry more weight than the next thousand. It does not mean size is irrelevant: a 5 000-line change still scores almost twice a 5-line change.

### 3.2 Impact (`impact`)

```
impact = min(1, (F * 2 + C) / 50)
```

Each changed file counts twice and each commit once, saturating at 50 combined units. A PR touching 25 files scores 1.0 regardless of what changed inside them.

### 3.3 Quality (`quality`)

```
quality = 0.8
quality += 0.1   if D > A          (net-deletion bonus)
quality += 0.1   if M is true      (merge bonus)
quality  = min(1, quality)
```

Possible values: `0.8`, `0.9`, `1.0`. There is no path below `0.8`, because the base is a constant rather than a measurement.

### 3.4 Review (`review`)

```
review = min(1, V / 10 + 0.5)
```

Floor is `0.5` even with zero review comments; ten comments reach `1.0`. Comment count is the only signal, so substance is not represented.

### 3.5 Priority (`priority`)

```
priority = 1.0   if any label name contains "priority", "high", "critical" or "urgent"
priority = 0.4   otherwise
```

Two discrete values. Matching is substring, case-insensitive, so a label named `highway-refactor` also matches `high`.

## 4. Anti-gaming gates

These run before any weighting and can zero a PR outright. They are **not** described in `contribution_algo.md`.

```
if quality < 0.3 or review < 0.3:                       return score 0  "Failed minimum quality threshold"
if impact < 0.2 and complexity < 0.2:                   return score 0  "Failed spam / micro PR filter"
```

**Reading gate 1.** Since `quality ≥ 0.8` and `review ≥ 0.5` by construction, this gate is unreachable through the published formulas. It can only fire if a caller submits hand-built metrics. It is a defensive check against bad input, not a filter on real PRs.

**Reading gate 2.** `impact < 0.2` means `F * 2 + C < 10`. `complexity < 0.2` means `ln(A + D + 1) < 0.2 * ln(10001)`, i.e. `A + D ≤ 5`. Both must hold. So a PR is zeroed only when it changes **at most 5 lines** *and* carries **fewer than 10 file-and-commit units**. A one-line documentation fix that touches a single file scores exactly 0, not 2.

This is the clearest example of the specification departing from the project's stated intent: the scoring model was built to reward documentation and small fixes, and the micro-PR filter silently removes the smallest of them.

## 5. Base score

```
baseScore = Σ (w_i × dimension_i)     for the five dimensions
```

With default weights this is `0.2 × (impact + complexity + quality + review + priority)`. The theoretical maximum is `1.0`, reached only by a PR that touches 25+ files, changes 10 000+ lines, deletes more than it adds, is merged, carries 10+ review comments and a priority label.

## 6. Reputation multiplier

```
R_norm  = max(0, ln(R + 1) / ln(R_max + 1))     with R_max = 500
repMult = min(1.5, 1 + 0.5 × min(1, R_norm))
```

| R | R_norm | repMult |
|---|---|---|
| 0 | 0.0000 | 1.0000 |
| 10 | 0.3856 | 1.1928 |
| 50 | 0.6295 | 1.3147 |
| 120 | 0.7714 | 1.3857 |
| 500 | 1.0000 | 1.5000 |

The multiplier is affine in the normalised value, not equal to it. A first-time contributor is multiplied by 1.0 — never penalised, never boosted. Reaching the 1.5 ceiling requires `R = 500`.

`R` itself is computed from historical contribution evidence by `computeContributorReputation()`, combining accepted PR count, average review score, historical impact and consistency with coefficients defaulting to 10, 25, 30 and 20. Consistency is `min(1, max(0.2, uniqueWeeks / 5))`, so it never falls below 0.2 and saturates at five active weeks. When a contributor has exactly one PR, consistency returns the neutral `0.5`.

## 7. Velocity spam penalty

```
k = len(T)
if k <= 1:            penalty = 1.0
else:                 penalty = 1 / (1 + 0.1 × (k - 1))
                      if (T[k-1] - T[k-2]) < 10 minutes:  penalty *= 0.8
penalty = round(penalty, 4)
```

| k | penalty (gaps ≥ 10 min) | penalty (last gap < 10 min) |
|---|---|---|
| 0 or 1 | 1.0000 | 1.0000 |
| 2 | 0.9091 | 0.7273 |
| 3 | 0.8333 | 0.6667 |
| 5 | 0.7143 | 0.5714 |
| 10 | 0.5263 | 0.4211 |

`k` is the number of timestamps **supplied by the caller**, not the contributor's true history. Supplying no timestamps yields the neutral `1.0`.

## 8. Final score and points

```
finalScore = round(baseScore × repMult × spamPenalty, 4)
points     = round(finalScore × 20, 1)
total      = round(Σ points, 1), capped at 100
```

A PR is classified as spam-flagged when `spamPenalty < 0.8`, which is reported alongside the score.

## 9. Worked example

A pull request with these reported values:

```
A = 60, D = 25, F = 4, C = 3, V = 6, M = true, L = []   (no priority label)
R = 120, T = 3 timestamps, last two 45 minutes apart
```

**Step 1 — dimensions**

```
linesChanged = 60 + 25 = 85
complexity   = min(1, ln(86)/ln(10001)) = 4.4543/9.2104  = 0.4836
impact       = min(1, (4×2 + 3)/50)     = 11/50          = 0.2200
quality      = 0.8 + 0 (D=25 is not > A=60) + 0.1 (merged) = 0.9000
review       = min(1, 6/10 + 0.5)                          = 1.0000
priority     = 0.4                            (no matching label)
```

**Step 2 — gates.** `quality 0.9 ≥ 0.3` and `review 1.0 ≥ 0.3`, so gate 1 passes. `impact 0.22` is not below `0.2`, so gate 2 passes without needing complexity.

**Step 3 — base score**

```
base = 0.2 × (0.2200 + 0.4836 + 0.9000 + 1.0000 + 0.4000)
     = 0.2 × 3.0036
     = 0.60072
```

**Step 4 — reputation**

```
R_norm  = ln(121)/ln(501) = 4.7958/6.2166 = 0.7714
repMult = 1 + 0.5 × 0.7714                = 1.3857
```

**Step 5 — spam penalty**

```
k = 3, last gap 45 min ≥ 10 min
penalty = 1 / (1 + 0.1 × 2) = 1/1.2 = 0.8333
```

**Step 6 — final**

```
finalScore = 0.60072 × 1.3857 × 0.8333 = 0.6937
points     = 0.6937 × 20               = 13.9
```

Every figure above is reproducible by hand from the published inputs. If your recomputation disagrees, the inputs are almost certainly different — check `review_comments` and the label list first, since both are easy to miscount.

**Counter-example.** The same PR with `A = 3, D = 1, F = 1, C = 1` fails gate 2 (`A + D = 4 ≤ 5` and `F×2 + C = 3 < 10`) and scores **0**, not a small positive number.

## 10. Known limitations of each measurement

| Dimension | What it actually measures | Where it misleads |
|---|---|---|
| Complexity | log of line churn | Reformats and generated files inflate it; a hard 3-line fix scores near zero |
| Impact | file count and commit count | Mechanical edits across many files score high; squashed history scores low |
| Quality | presence of net deletion and of merge | Floor of 0.8 means almost every merged PR clears 0.9 |
| Review | number of review comments | Volume only; ten nits equal one design review |
| Priority | substring match on labels | Self-reported; `medium` and `low` collapse into the same 0.4 |
| Reputation | verified PR history | Cold start at 1.0 for newcomers; needs 500 to reach the ceiling |
| Spam penalty | count and spacing of supplied timestamps | Inert when timestamps are absent; punishes legitimate fast follow-ups |

## 11. Challenging an assessment

The score is a pure function of the inputs in section 2. A wrong score therefore has exactly two possible causes: a wrong input, or a wrong formula. Distinguish them before reporting:

1. Recompute with the published inputs. If you reproduce the number, the input is what you disagree with — check `changed_files`, `commits`, `review_comments` and the label list against the PR page.
2. If you cannot reproduce it, record your inputs and the value you expected and open an issue with both.
3. For reputation questions, note that `R` depends on prior verified PRs, so an unexpected multiplier usually means the history differs from what you assumed.

Reports that include the input vector are actionable within one pass. Reports that state only the expected total are not, because the formula is closed and cannot be the source of a disagreement on its own.
