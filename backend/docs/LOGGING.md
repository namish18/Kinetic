# Backend logging

Application events are emitted by Pino as one JSON object per line on stdout. Each record includes an ISO timestamp, a severity label and a stable event name. Startup configuration validation retains its actionable diagnostics on stderr and omits configuration values.

## Correlation

| Field | Source |
| --- | --- |
| requestId | Server-generated UUID for every API request. Returned in the X-Request-Id response header even when a handler rejects the request. |
| deliveryId | GitHub delivery UUID, attached after signature verification. Nonstandard delivery IDs are hashed and can be correlated without logging the raw value. |
| jobId | Server-generated UUID for each scheduled repository indexing run. |
| transactionId | Flow transaction ID returned by the SDK, logged when the transaction is submitted and on successful webhook proposal. |

AsyncLocalStorage carries existing identifiers through asynchronous work. A webhook normally emits webhook.pull_request.merged, webhook.scoring.started, webhook.scoring.completed, flow.transaction.submitted, and webhook.payout.proposed under the same request and delivery IDs. The Flow submission event records the transaction ID before sealing, so a failed sealing attempt can still be correlated. Request completion is recorded separately.

To inspect a verified delivery from a JSON log file:

```bash
jq -c --arg id '00000000-0000-4000-8000-000000000001' 'select(.deliveryId == $id)' backend.jsonl
```

## Severity

- **debug** is optional diagnostic detail.
- **info** records successful or expected progress and outcomes.
- **warn** records client errors, recovered failures, or skipped work requiring attention.
- **error** records server or operation failures.

LOG_LEVEL accepts debug, info, warn, error, or silent. The default is info. HTTP 4xx responses are warnings and 5xx responses are errors.

## Data handling

Use static event names and pass only approved scalar values. The serializer excludes request URLs and query strings, raw payloads, headers, tokens, private repository names, usernames, wallet addresses, and raw error objects or stacks. Unknown fields are discarded, including nested objects. Send a stable event name for a provider failure and use the correlation ID to investigate. Unhandled API errors return a generic status message so the framework does not log parser data.

Run the logging, scheduler, and startup tests from backend:

```bash
node --test test/logger.test.js test/repositorySyncScheduler.test.js test/startup.test.js
```
