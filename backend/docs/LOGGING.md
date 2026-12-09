# Logging Conventions

How the backend writes logs, what the fields mean, and how to follow a single contribution from a GitHub delivery to a payout proposal.

Implementation: `backend/config/logger.js` (logger and redaction), `backend/middleware/requestContext.js` (identifiers and access log). Tests: `backend/test/logger.test.js`.

---

## 1. Format

One JSON object per line, written to stdout, except `error` which goes to stderr so a container runtime can separate the two streams.

```json
{"ts":"2026-12-09T08:14:02.311Z","level":"info","service":"kinetic-backend","requestId":"9f2c...","deliveryId":"72d1e4b0-...","repo":"owner/project","contributor":"octocat","msg":"contribution scored","score":0.6937,"reputation":120,"estimatedPayoutFlow":13.9}
```

A line is never pretty-printed and never spans multiple lines. Two requests interleaving cannot corrupt each other, and a log shipper can index `score` without a regex.

## 2. Fields

| Field | Always present | Meaning |
|---|---|---|
| `ts` | yes | ISO 8601 UTC timestamp |
| `level` | yes | `debug`, `info`, `warn` or `error` |
| `msg` | yes | Short, stable, lowercase, no interpolated values |
| `service` | yes | Always `kinetic-backend` |
| `requestId` | on HTTP requests | Ties every line of one request together |
| `deliveryId` | on webhooks | GitHub's `X-GitHub-Delivery` |
| `githubEvent` | on webhooks | GitHub's `X-GitHub-Event` |
| `repo`, `branch`, `contributor` | after PR identity is known | Contribution under discussion |
| `txId` | once a payout is proposed | Flow transaction id |
| `jobId` | background work | Scheduler run |
| `error` | on failures | `{ name, message, stack }`, redacted |
| `durationMs`, `status`, `method`, `path` | access log | Request outcome |

## 3. The four identifiers

The issue asks for traceability across the pipeline, which needs four ids because the stages do not share a lifetime:

| Id | Created | Appears on |
|---|---|---|
| `requestId` | `requestContext`, from `X-Request-Id` or a UUID | Every line of the request, and the response header |
| `deliveryId` | GitHub, read by `requestContext` | Every line of that webhook |
| `jobId` | Repository sync scheduler | Every line of that run |
| `txId` | Flow transaction submission | The payout line and everything after it |

`requestId` is echoed in the `X-Request-Id` response header, so a user can quote it in a report and an operator can jump straight to the request.

An inbound `X-Request-Id` is only trusted when it matches `[A-Za-z0-9._-]{8,128}`. Anything else is replaced, because a header is attacker-controlled input and must not be able to inject newlines or forge structure.

## 4. Levels

| Level | Use for | Example |
|---|---|---|
| `debug` | Detail useful only while diagnosing a specific report. Off in production unless `LOG_LEVEL=debug` | Raw metric vector before weighting |
| `info` | Normal state transitions worth keeping | `merged pull request received`, `contribution scored`, `payout proposed`, `server listening` |
| `warn` | Handled but unexpected; something was skipped or degraded | `contribution not scored: proof of build missing`, `payout skipped`, request rejected with 4xx |
| `error` | Needs a human; a request failed or an invariant broke | `webhook handler failed`, `shutdown failed`, request failed with 5xx |

Rules of thumb:

- A `warn` means the system chose to continue. An `error` means it could not.
- Never log `info` inside a loop over rows; that is what produces the 40 000-line release note nobody reads.
- `error` takes an `Error` object under the `error` key, not `err.message` alone, because the stack is what makes the line actionable.

## 5. Redaction

Two layers, both applied before anything is written:

1. **Field names.** Any key matching `token`, `secret`, `password`, `passwd`, `authorization`, `cookie`, `private_key`, `api_key`, `credential` or `session_id` is replaced with `[REDACTED]` without its value being inspected.
2. **Value shapes.** Inside ordinary strings, these are replaced: GitHub tokens (`ghp_`, `gho_`, `ghs_`, `ghu_`, `ghr_`, `github_pat_`), `Bearer <credential>`, and 64-hex Flow private keys.

Depth stops at six levels, arrays keep the first fifty entries, strings are cut at 1 000 characters, and cycles become `[circular]`. None of these limits can be raised by a call site.

This exists because the alternative — trusting every call site to omit credentials — fails the first time someone logs a whole request object. The logger assumes call sites will be careless and protects them anyway.

## 6. Following one contribution end to end

```
grep '"deliveryId":"72d1e4b0-..."' app.log
```

returns, in order:

```
merged pull request received          repo, branch, contributor, pr
target branch matched, scoring
contribution scored                   score, reputation, estimatedPayoutFlow
proposing payout
payout proposed                       txId
```

Then the `txId` continues into the chain views:

```
grep '"txId":"..."' app.log
```

The chain of custody is: GitHub delivery id → request id → PR identity → transaction id. Any two consecutive stages can be joined by a field, so a gap is visible rather than assumed.

To go the other way — from a user's bug report — take the `X-Request-Id` from the response and grep for it. Every line of that request carries it.

## 7. Conventions

- **`msg` is a stable identifier, not a sentence.** Keep it lowercase, no variable values, no trailing punctuation. Put values in fields so they stay queryable. `"contribution scored"` plus `{score: 0.69}`, never `"Scored 0.69 for octocat"`.
- **Bind early, inherit everywhere.** Call `req.log.child({ repo, contributor })` once the PR identity is known, then use that logger. Do not repeat the same fields at every call site.
- **Never pass `req`, `res`, `req.body` or a whole Mongoose document.** The redaction would strip most of it and the rest is noise. Name the field you want.
- **Never build a message with a credential in it.** Even though shape-based redaction would catch a GitHub token, it cannot catch every format.
- **Not for audit records.** These logs are for operation. The audit trail is `WebhookDelivery`, `ContributionScore` and `Payout` in MongoDB, which survive log rotation.

## 8. Configuration

| Variable | Values | Default | Effect |
|---|---|---|---|
| `LOG_LEVEL` | `debug`, `info`, `warn`, `error` | `info` | Minimum level written. Invalid values are rejected at boot |

Set `LOG_LEVEL=debug` only for a bounded investigation; the debug lines include per-metric detail and are not designed for steady state.

## 9. What this does not cover

- No log shipping, rotation or retention policy is configured here; the process writes to stdout and expects the runtime to collect it.
- No sampling. Every line at or above the configured level is written.
- No correlation with Prometheus metrics or traces. `requestId` is the only cross-system handle.
