# Funding Allocation Formula

## Purpose
Kinetic distributes available funding among eligible contributors in proportion to their contribution scores. This formula does not change the contribution-scoring algorithm.

## 1. Available Funding

The available pool is capped by both configured repository funding and the current treasury balance.

AvailablePool = min(ConfiguredBountyPools, TreasuryBalance)

## 2. Contributor Weights

Each contributor's positive finite totalScore is scaled by 1,000,000 and rounded to an integer weight. Scores that produce a zero weight after rounding are excluded.

Weight(i) = round(totalScore(i) * 1,000,000)
TotalWeight = sum(Weight(i))

Duplicate usernames are combined. Contributors with missing usernames or invalid, zero, or negative scores are excluded.

## 3. Proportional Allocation

Allocation(i) = AvailablePool * Weight(i) / TotalWeight

Calculations use integer FLOW units at eight decimal places.

## 4. Rounding

The implementation uses the largest-remainder method:
1. Calculate each initial allocation using integer division.
2. Rank fractional remainders from largest to smallest.
3. Distribute remaining FLOW units in that order.
4. Break ties alphabetically by username.

This produces deterministic results regardless of contributor input order.

## 5. Example

For a 100 FLOW pool:

| Contributor | Score | Share | Allocation |
|---|---:|---:|---:|
| Alice | 60 | 60% | 60 FLOW |
| Bob | 30 | 30% | 30 FLOW |
| Carol | 10 | 10% | 10 FLOW |
| Total | 100 | 100% | 100 FLOW |

## 6. Safety Guarantees

- The available pool must be greater than zero.
- Invalid FLOW amounts are rejected.
- Only positive finite contributor scores that produce a positive scaled weight are eligible.
- Total allocations cannot exceed the available pool.
- Integer arithmetic and deterministic tie-breaking prevent rounding discrepancies.

## 7. Implementation

The formula is implemented in backend/services/payoutAllocationService.js.

- calculatePayoutAllocations() performs proportional allocation.
- sumConfiguredBountyPools() sums configured repository funding.
- toFlowUnits() and formatFlowUnits() handle eight-decimal FLOW precision.
- backend/routes/repo.js integrates allocation into the organization payout proposal workflow.

Payout proposals continue through the existing Flow multisignature approval and execution lifecycle.

## 8. Tests

Tests are maintained in backend/services/payoutAllocationService.test.js.

They cover proportional distribution, rounding, duplicate usernames, invalid scores, pool limits, precision, and deterministic results.


