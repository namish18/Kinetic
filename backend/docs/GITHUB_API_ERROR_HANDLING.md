# GitHub API failures

`services/githubRequest.js` is the common transport for backend REST requests to
`api.github.com`. It accepts the native `fetch` options and returns a native
`Response`, leaving endpoint-specific parsing and public response shapes with
their callers. It rejects destinations outside the GitHub API origin. Raw source
reads explicitly permit `raw.githubusercontent.com` and omit authorization.

Safe GET and HEAD requests use a 10 second per-attempt timeout, at most three
retries, and a 20 second overall retry budget. HTTP 500, 502, 503 and 504,
timeouts, and transient network failures can retry. Other methods, 401, 404,
422, and ordinary permission 403 responses do not retry. Transient retries use
exponential delay from one second with up to 250 ms of jitter. Callers can
inject a fetch, clock, random source, and sleep function for deterministic tests.
Repository permission checks use zero retries so authorization fails closed
quickly and the user can retry the action explicitly.

For 403 and 429 rate limits, the helper honors `Retry-After` and the Unix
seconds `X-RateLimit-Reset` value. If both apply, it waits for the later time.
Without a valid wait header it uses GitHub's recommended one minute pause.
When the wait exceeds the budget, the response is returned to the caller to
report a retryable limit rather than starting a retry storm. Permission 403
responses remain distinct from limits. Private resource 404 means missing **or**
inaccessible; callers should not assert which.

Search, review, changed-file, pull-request, and branch pagination validate
response structure and follow pages with a safety bound. Link destinations are
restricted to the API origin and repeated links fail. A search page failure or
incomplete search result cannot advance the cursor or persist that page's
partial search data. Score functions stop before score writes when sync metadata
reports partial, incomplete, or truncated GitHub data. Existing completed
score records are therefore retained.

The `GitHubApiError` type carries a stable code and safe message, plus status,
retry, and GitHub request metadata where available. Do not include tokens or
raw request options in logs or public responses. Endpoints retain their existing
response formats; branch retrieval returns a generic 502 for upstream failures.

Run `node --test test/githubRequest.test.js test/githubSearch.test.js` from
`backend/`. `npm test` runs the complete backend suite. Tests use mocked fetch
responses and require no GitHub token.

The existing search 1,000-result cap and Proof-of-Build 100-run bound remain.
Both are reported as incomplete or unknown so they cannot justify a new score.

## Follow-up hardening

The total request deadline now bounds each attempt, including response-body
consumption. Redirects are rejected before credentials can be forwarded.
Native fetch errors are retried only for recognized transient error codes,
including codes in the underlying cause. Invalid retry headers use the
conservative rate-limit fallback.

Malformed pagination headers fail explicitly. Failed review pages return no
accumulated records. Check-run evidence with remaining pages stays unknown,
and the changed-file endpoint's 3,000-file ceiling is treated as incomplete
when completeness cannot be established. Persisted history-truncation markers
also block scoring on subsequent incremental syncs; these repositories need a
complete historical backfill before scoring can resume.
