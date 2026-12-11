# Background indexing and scoring

The backend starts a MongoDB-backed worker after connecting. All instances use the same jobs collection. Workers claim one job at a time and renew a 60-second lease while processing. If a worker exits, another can reclaim the job after its lease expires. Failures retry with backoff up to three attempts and completed jobs expire after 24 hours. Equivalent active jobs share a single job ID. Workers use the existing contribution and score storage keys when retrying writes.

## API

| Request | Job |
| --- | --- |
| GET /api/contribution/score/:username | Score a contributor |
| GET /api/contribution/me | Score the authenticated contributor |
| GET /api/contribution/compare?users=alice,bob | Score and rank contributors |
| GET /api/org/contributors | Index and score the authenticated organization's contributions |
| POST /api/org/repositories/index | Index the authenticated organization's repositories |

These requests return HTTP 202 with a job ID and a status URL in the response body and the Location header. Poll that URL with the same bearer token for authenticated jobs. Public score requests return a random job ID. Treat that URL as private when supplying a personal GitHub token. Optional GitHub tokens are encrypted using the existing GITHUB_TOKEN_ENCRYPTION_KEY configuration, and the worker removes the encrypted payload when the job reaches a terminal state.

The polling response reports the job status and number of attempts. A succeeded job includes the result, and a failed job includes a generic error. A queued job may be waiting for retry. Scheduled repository reconciliation uses the same queue.

The organization payout proposal route accepts a completed scoring job ID in the scoringJobId request field. Without a job ID it queues scoring and returns 202 without proposing a payout. After scoring succeeds, submit the proposal with the job ID within five minutes. Proposal submission remains an explicit request because replaying an external Flow transaction requires separate reconciliation. The signed GitHub webhook's existing payout path retains its existing delivery handling.

Run the focused suite with `node --test test/backgroundJobs.test.js` from backend. Set TEST_MONGO_URI for an existing local MongoDB instance, or let mongodb-memory-server start a test instance. The suite uses an isolated database.
