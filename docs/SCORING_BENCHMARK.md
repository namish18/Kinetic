# MSTS Contribution Scoring Benchmark Dataset

## Overview
The scoring benchmark dataset (`backend/benchmarks/scoringBenchmarkDataset.json`) provides deterministic, representative pull request scenarios and expected scoring outcomes to validate Kinetic's contribution scoring engine (`extractPRMetrics` and `calculatePRScore`) without altering production scoring formulas.

## Dataset Structure
Each entry in `entries[]` follows this schema:
- `id`: Unique identifier for the benchmark scenario.
- `category`: Contribution archetype (`feature`, `refactor`, `bugfix`, `documentation`, `reputation_comparison`, `edge_case`, `anti_gaming`).
- `description`: Human-readable rationale for the test case.
- `prInput`: Normalized GitHub PR fields (`additions`, `deletions`, `changed_files`, `commits`, `review_comments`, `merged`, `labels`).
- `weights`: Dimension weight distribution (`impact`, `complexity`, `quality`, `review`, `priority`).
- `context`: Additional scoring context such as `reputation`.
- `expected`: Expected acceptance status (`accepted`), score range (`minScore`, `maxScore`), and optional filter rejection reason (`expectedReason`).

`orderingInvariants[]` defines pairwise monotonic expectations (`higherId > lowerId`) to catch ranking regressions across algorithm updates.

## Usage
1. **Run Automated Benchmark Validation:**
   ```bash
   cd backend
   npm test