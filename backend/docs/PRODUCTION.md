# Production Configuration

Everything needed to run the Kinetic backend outside a laptop: the variables it requires, the behaviour that changes in production, the health endpoints, and how shutdown works.

Rules are enforced at boot by `backend/config/env.js`; a deployment with an invalid value exits before it can serve a request, and the error names the variable without echoing its value.

---

## 1. Minimum viable production environment

```
NODE_ENV=production
MONGODB_URI=mongodb+srv://user:pass@cluster/kinetic
GITHUB_CLIENT_ID=...
GITHUB_CLIENT_SECRET=...
GITHUB_WEBHOOK_SECRET=...
SESSION_SECRET=...
JWT_SECRET=...
DID_SEED_SECRET=...
CORS_ORIGINS=https://app.your-domain.example
SESSION_STORE=mongo
```

Ten variables. The seven marked required in section 2 are needed in every environment; `NODE_ENV`, `CORS_ORIGINS` and `SESSION_STORE` are additionally required *because* `NODE_ENV=production`.

Generate each secret separately, never reuse one across two variables:

```
node -e "console.log(require('crypto').randomBytes(32).toString('hex'))"
```

## 2. Required variables

| Variable | Format | Why it is required |
|---|---|---|
| `MONGODB_URI` | `mongodb://` or `mongodb+srv://` | Every score, identity and payout record lives here |
| `GITHUB_CLIENT_ID` | GitHub app client id | OAuth login |
| `GITHUB_CLIENT_SECRET` | GitHub app secret | OAuth login |
| `GITHUB_WEBHOOK_SECRET` | ≥ 32 bytes, random | Authenticates every scoring input |
| `SESSION_SECRET` | ≥ 32 bytes, random | Signs the session cookie |
| `JWT_SECRET` | ≥ 32 bytes, random | Signs API tokens |
| `DID_SEED_SECRET` | ≥ 32 bytes, random | Derives contributor identity keys |

Secret rules: at least 32 bytes, at least 8 distinct characters, not a known placeholder, and no two secrets may hold the same value. Each rule exists because the secrets are HMAC keys that can be attacked offline.

## 3. Variables required only in production

| Variable | Format | Effect when missing |
|---|---|---|
| `NODE_ENV` | `production` | Cookies stay non-secure, CORS falls back to `FRONTEND_URL`, sessions stay in memory |
| `CORS_ORIGINS` | comma-separated absolute `http(s)` origins | Boot fails. Without it the development localhost fallback would reach a deployment and lock every real browser out |
| `SESSION_STORE` | `mongo` | Boot fails. Without it a restart logs everyone out and two instances cannot share state |

`CORS_ORIGINS` example:

```
CORS_ORIGINS=https://app.kinetic.example,https://staging.kinetic.example
```

Every entry must include the scheme and contain only an origin (no credentials, path, query or fragment). A bare host such as `app.kinetic.example` is rejected.

## 4. Optional variables

| Variable | Range | Default | Notes |
|---|---|---|---|
| `PORT` | 1–65535 | 5000 | |
| `LOG_LEVEL` | `debug`, `info`, `warn`, `error`, `silent` | `info` | Structured backend log verbosity |
| `REPOSITORY_SYNC_INTERVAL_MS` | positive integer | 21600000 (6 hours) | Background repository reconciliation interval |
| `GITHUB_PAT` | token | — | Without it Proof-of-Build cannot be verified and no contribution is scored. Boot warns |
| `GITHUB_CALLBACK_URL` | https URL | — | Must match the callback registered on the GitHub app |
| `FRONTEND_URL` | http(s) URL | `http://localhost:3000` | Development CORS fallback only |
| `SESSION_MAX_AGE_MS` | 60000–2592000000 | 86400000 (1 day) | Above 7 days boot warns |
| `TRUST_PROXY_HOPS` | 0–16 | 1 | Reverse proxies in front of the app. `0` when the app terminates TLS itself |
| `SHUTDOWN_TIMEOUT_MS` | 1000–120000 | 10000 | Hard deadline for graceful shutdown |
| `RATE_LIMIT_WINDOW_MS` | 1000–3600000 | 60000 | Rate-limit window (section 5.5) |
| `RATE_LIMIT_API_MAX` | 1–100000 | 300 | General `/api` requests per window |
| `RATE_LIMIT_AUTH_MAX` | 1–100000 | 30 | `/api/auth` requests per window |
| `RATE_LIMIT_SCORING_MAX` | 1–100000 | 30 | Public scoring/compare and other GitHub-triggering requests per window |
| `RATE_LIMIT_WEBHOOK_MAX` | 1–100000 | 600 | Webhook deliveries per window |
| `FLOW_ADDRESS` | `0x` + 16 hex | — | |
| `FLOW_CONTRACT_ADDRESS` | `0x` + 16 hex | `FLOW_ADDRESS` | |
| `FLOW_PRIVATE_KEY` | 64 hex (optional `0x`) | — | Without it on-chain payouts fail. Boot warns |

`FLOW_ADDRESS` becomes required as soon as `FLOW_PRIVATE_KEY` or `FLOW_CONTRACT_ADDRESS` is set: a key with nowhere to sign from is a misconfiguration, not a feature toggle.

## 5. What changes in production

### 5.1 CORS

Development falls back to `FRONTEND_URL`, then to `http://localhost:3000`. Production uses `CORS_ORIGINS` and nothing else, and refuses to boot without it.

### 5.2 Cookies

| Attribute | Development | Production |
|---|---|---|
| `httpOnly` | true | true |
| `sameSite` | lax | lax |
| `secure` | false | **true** |
| `maxAge` | 1 day | `SESSION_MAX_AGE_MS` |
| name | `kinetic.sid` | `kinetic.sid` |

A `secure` cookie is only sent over TLS, so production browsers must reach the app over HTTPS or logging in silently fails.

### 5.3 Session storage

Development keeps sessions in process memory and warns on boot. Production uses the `sessions` collection in MongoDB through `config/sessionStore.js` — no extra dependency, because the app already holds a Mongoose connection. A TTL index on `expiresAt` lets MongoDB expire rows on its own; reads also filter expired rows, so a missing index never returns a stale session.

Sessions survive a restart, and two instances share them. Set `SESSION_STORE=mongo` in development too if you want to exercise that path.

### 5.4 HTTPS enforcement

Production sets `trust proxy` from `TRUST_PROXY_HOPS` and then refuses any non-secure request with `403` and a JSON body:

```json
{ "error": "HTTPS is required in production." }
```

It refuses rather than redirects, because a redirect would re-send the request body over a channel the client did not choose.

`/health` and `/health/ready` are exempt so a load balancer can probe a container before a certificate is in place. Nothing that reads data or touches money is exempt.

`TRUST_PROXY_HOPS` must match the real topology. Set it too high and a client can spoof `X-Forwarded-Proto: https` to bypass enforcement; set it to `0` when the app terminates TLS itself.

### 5.5 Rate limiting

Every `/api` request is counted per client IP (per user where a limiter runs after authentication) in a fixed window, `RATE_LIMIT_WINDOW_MS` long. Auth and the public scoring/compare endpoints — the ones that trigger GitHub queries — have stricter buckets than the general API. Webhooks have their own generous bucket and are exempt from the general one, so legitimate GitHub deliveries, which arrive in bursts from shared ranges, are not dropped; signature verification still gates every delivery. `/health` and `/health/ready` are outside `/api` and unlimited.

Over-limit requests get `429`, a `Retry-After` header, and `RateLimit-Limit` / `RateLimit-Remaining` / `RateLimit-Reset` headers on every counted response. Retrying early does not extend the window.

Counters live in process memory, so with more than one instance the effective limit is the configured limit times the instance count. Move the store behind a shared backend before scaling out horizontally. Client identity comes from `req.ip`, which follows `TRUST_PROXY_HOPS` — another reason that value must match the real topology.

## 6. Health endpoints

### `GET /health`

Liveness. Answers whenever the process is running.

```json
{ "status": "ok", "uptimeSeconds": 1841, "environment": "production" }
```

### `GET /health/ready`

Readiness. `200` when MongoDB is connected, `503` otherwise.

```json
{
  "status": "ready",
  "checks": { "mongo": "up", "sessionStore": "mongo" }
}
```

Use `/health` for restart decisions and `/health/ready` for load-balancer registration. A container whose readiness fails should be taken out of rotation, not killed: the process may recover its connection.

## 7. Shutdown behaviour

On `SIGTERM` or `SIGINT`:

1. A hard deadline starts (`SHUTDOWN_TIMEOUT_MS`), so a wedged connection cannot outlive the orchestrator's grace period unnoticed.
2. The repository sync scheduler stops and waits for its active reconciliation to finish.
3. The HTTP listener stops accepting new requests and drains in-flight requests.
4. The background worker stops accepting jobs and waits for its active job to finish.
5. The Helia node stops.
6. The MongoDB connection closes.
7. The process exits `0`.

If any step throws, or the deadline passes, the process exits `1`. A second signal is ignored, so a repeated `Ctrl-C` cannot start a second teardown.

Give the orchestrator a grace period longer than `SHUTDOWN_TIMEOUT_MS`; otherwise the deadline never gets a chance to be honoured.

## 8. Deployment checklist

- [ ] `NODE_ENV=production`
- [ ] `CORS_ORIGINS` lists only real origins, with schemes
- [ ] `SESSION_STORE=mongo`
- [ ] All four generated secrets differ from each other
- [ ] `GITHUB_CALLBACK_URL` matches the GitHub app registration
- [ ] `GITHUB_PAT` set, or accept that nothing will be scored
- [ ] `FLOW_ADDRESS` + `FLOW_PRIVATE_KEY` set, or accept that payouts stay inert
- [ ] `TRUST_PROXY_HOPS` matches the real proxy count
- [ ] TLS terminated in front of the app, since cookies are `secure`
- [ ] `/health/ready` wired to load-balancer readiness, `/health` to liveness
- [ ] Orchestrator grace period longer than `SHUTDOWN_TIMEOUT_MS`
- [ ] MongoDB reachable from the runtime and backed up independently

## 9. Common boot failures

| Message | Cause |
|---|---|
| `CORS_ORIGINS is required when NODE_ENV is production` | Production without an allow-list |
| `SESSION_STORE must be set to 'mongo' when NODE_ENV is production` | Production still on memory sessions |
| `SESSION_SECRET must be at least 32 bytes long` | Too short, or a documented placeholder |
| `must be different from SESSION_SECRET` | Two secrets share a value |
| `CORS_ORIGINS contains an entry that must be an absolute http:// or https:// URL` | Entry without a scheme, or `localhost` |
| `FLOW_ADDRESS is required when FLOW_PRIVATE_KEY or FLOW_CONTRACT_ADDRESS is set` | Key configured without an address |

The failure output lists every problem at once, not just the first, so one boot cycle is enough to fix the whole file.
