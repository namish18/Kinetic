# Adversarial scoring tests

Run `npm test` from `backend` to include `test/scoring.adversarial.test.js`, or run `node --test test/scoring.adversarial.test.js` for the focused suite. The fixtures use synthetic PR records and fixed timestamps. They require no GitHub credentials or database connections.

| Scenario | Expected outcome | Observed behavior |
| --- | --- | --- |
| One contribution split into four trivial PRs | The split work should earn no more than the equivalent combined PR. | The combined PR scores above zero. Each of the four small PRs fails the micro-PR filter. This fixture covers splits below the filter threshold. |
| Non-functional line inflation | The same functional edit should earn the same score. | The metadata scorer raises complexity and the final score when the reported LOC rises. The metadata contains no indication that the added lines are comments. See [MSTS-04](https://github.com/namish18/Kinetic/issues/88). |
| Duplicate and substantially overlapping PRs | The original retains credit and later overlapping PRs earn zero. | The duplicate detector's adjusted scores match that expectation. An independent edit to the same file retains credit. See [MSTS-09](https://github.com/namish18/Kinetic/issues/92). |
| Low-value review activity | Boilerplate review comments should add no credit. | The substantive review evaluator ignores the repeated comments. The metadata scorer uses only the count and increases both the review metric and final score. See [MSTS-07](https://github.com/namish18/Kinetic/issues/91). |
| Reverted contribution | The reverted work and revert PR earn zero while independent work retains credit. | Reassessment produces those adjusted scores and preserves the original score for audit. See [MSTS-10](https://github.com/namish18/Kinetic/issues/93). |

The LOC and review-count assertions characterize the current gaps so a future scoring change can replace them with assertions for the intended behavior. Duplicate detection and revert reassessment are exercised directly. Neither helper is called by the indexed scoring path in `contributionService.js` in the revision tested, so their results do not establish that persisted scores or payout allocations are adjusted.
