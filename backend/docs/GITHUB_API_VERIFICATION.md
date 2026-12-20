# Issue 138 follow-up verification

Verified starting state: clean branch `fix/github-api-error-handling` at
`fd37cc9`, tracking `origin/fix/github-api-error-handling`. Existing implementation
was already committed. Follow-up changes are uncommitted. Upstream comparison is
`2990580c577babd48e8acb534d1ea6082c0a0a9b`; every tracked backend baseline file
was checked against its Git blob before testing. Both runs used the installed
Node 20 dependencies and local integration-test sockets.

## Final verification

The complete `npm test` command was rerun after the final production fix.

| Suite | Upstream pass / fail / cancelled | Final pass / fail / cancelled | Final duration |
|---|---|---|---|
| Node | 705 / 41 / 2 | 720 / 41 / 2 | 254.90 seconds |
| Jest | 34 / 2 / 0 | 34 / 2 / 0 | 0.97 seconds |
| API integration | 108 / 2 / 0 | 108 / 2 / 0 | 2.88 seconds |

No tests were skipped in these full runs. Focused request/search/access tests:
32 passed, 0 failed. Syntax checks for all changed JavaScript files and
`git diff --check` passed. There is no backend lint/build script.

All 59 TAP failure entries (including parent suite summaries) have identical
failure diagnostics on baseline and final. Jest has the same two failing
impact-scoring assertions on both. Introduced failures: zero. Unclassified
failures: zero. The suite remains red because of upstream failures.

## Audit and acceptance evidence

- Direct REST calls in githubSearch, contributionService, multiRepoIndexer,
  evidenceService, proofOfBuild, kineticMechanisms, githubRepositoryAccessService,
  and the repository branch route use the shared transport. OAuth remains owned
  by passport-github2. No GraphQL or Octokit call sites were found.
- Primary/secondary limits, safe-method retry bounds, permanent status failures,
  retry-after recovery, transient native-fetch causes, deadlines, response-body
  timeouts, and malformed pagination have mocked request tests.
- Repository access distinguishes 401, permission 403, rate limits, and missing
  or inaccessible 404. Existing access tests pass. Branch errors do not forward
  upstream credential failures as local authentication failures.
- Pagination restricts origin and endpoint, rejects repeats and malformed links,
  and bounds pages. Failed review pages return no accumulated data.
- Failed later search pages do not write events or advance cursors, verified by
  the indexing regression test. Scoring guards also inspect persistent history
  truncation. Incomplete check-run lists cannot verify CI; capped changed-file
  lists are rejected when completeness cannot be established.
- Retry logs contain allowlisted numeric metadata; request headers and tokens
  are not logged. Redirects are rejected, and raw source requests omit tokens.

## Limits

Search histories previously capped at 1,000 results remain blocked from scoring
until a complete backfill is available. This change does not redesign indexing
to perform that backfill. Check-run evidence stays unknown if pagination is
required; it does not infer success from a prefix. Redirecting GitHub resources
fail closed and may require updating the stored repository name.

## Pre-existing failure entries

Each entry below was reproduced with identical diagnostics on upstream. Parent
suite summaries appear alongside their failed tests, so this list is not the
count of failed individual tests.

- API Response Contract & Compatibility Regression
- Contribution Indexing Integration & Workflow
- Contribution Scoring & Metrics Regression
- DID seed
- MSTS structural complexity analysis
- a valid token still cannot do what its account is not allowed to do
- backend contribution scoring unit tests
- calculatePRScore: weighted scoring and reputation normalization
- computeContributionScore evidence integration
- computeContributionScore: maintains contract shape and filters unregistered repos
- computeOrgContributors uses real CIDs only
- computeOrgContributors: aggregates contributors across organization repositories
- contribution: the shared middleware runs first on exactly the expected routes
- creates and links an evidence package while scoring
- does not call GitHub again once CI is final and nothing changed
- does not report a link when no contribution record matched
- does not store a second package when a refresh finds the same evidence
- exposes the component breakdown in the normal score explanation
- extractPRMetrics: correctly computes normalized algorithm inputs from raw PR
- extracts the same PR metrics
- feeds indexed complexity evidence into extractPRMetrics
- gives the same final score with reputation and no velocity penalty
- gives the same final score with the velocity penalty applied
- keeps deriving the same DID from the same seed, so existing identities are unchanged
- keeps scoring and links nothing when the CID cannot be saved to MongoDB
- keeps scoring when IPFS returns an invalid CID
- keeps scoring when IPFS storage fails
- keeps scoring when the score cannot be saved to MongoDB
- keeps the algorithm version and configuration
- merges partial updates without mutating the current configuration
- needsDetails backfills contribution classification on older indexed events
- needsDetails: details fetched before attribution existed are fetched once more
- needsDetails: details fetched before createdAt was stored are fetched once more
- needsDetails: missing details, recent refresh window at most once a day, registered repos only
- never puts the GitHub token or an email into the published package
- normalizes zero, negative, maximum and over-maximum reputation deterministically
- only middleware/auth.js uses jsonwebtoken
- payoutLifecycle: the shared middleware runs first on exactly the expected routes
- preserves the original score and configuration when recalculated inputs change
- protected routes
- public evidence only
- publishes nothing for a private repository, and scoring is unaffected
- publishes nothing when repository visibility cannot be confirmed
- publishes on a later run once visibility can be confirmed
- refreshes evidence when CI finishes without the score changing
- refuses to derive a DID when the seed is missing
- registered repository owner can retrieve branches (regression: role projection)
- repo: the shared middleware runs first on exactly the expected routes
- retains the legacy fallback for historical PRs without structural evidence
- returning OAuth user cannot elevate their persisted role through query input
- returns null, not a made up CID, when no evidence is stored
- returns the stored evidence CID for a contribution that has one
- scheduler starts an immediate run and installs a recurring timer
- scoring behaviour is unchanged
- scoring weight validation and merging
- source rules
- stopping the scheduler waits for an in-flight repository sync
- syncIndex: failed review endpoint never overwrites previously stored review data
- syncIndex: independent review target selection fetches reviews for historical PRs with fresh details
