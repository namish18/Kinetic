/**
 * Inbound rate limiting (SEC-08).
 *
 * Public scoring/compare endpoints trigger expensive GitHub queries and the
 * auth endpoints are a credential-stuffing target, so both get a stricter
 * bucket than the general API. Webhooks get the loosest bucket: GitHub
 * delivers from shared address ranges in bursts, and a dropped delivery is
 * lost scoring input. Signature verification still gates every delivery.
 *
 * Fixed-window counters in process memory, no new dependency. That matches
 * how sessions already work outside production, with the same caveat: with
 * more than one instance each instance counts separately, so the effective
 * limit is the configured limit times the instance count. Move the store
 * behind a shared backend before scaling out horizontally.
 *
 * Identity: `req.user.id` when an earlier middleware authenticated the
 * request, otherwise the client IP. Express derives `req.ip` from
 * `trust proxy` (TRUST_PROXY_HOPS in server.js), so a spoofed
 * X-Forwarded-For only counts when the deployment says a proxy set it.
 * Note the buckets mounted in server.js run before route-level
 * authentication, so they key by IP; the user key covers any limiter
 * mounted after authenticateToken.
 */

export const RATE_LIMIT_DEFAULTS = Object.freeze({
    windowMs: 60_000,
    apiMax: 300,
    authMax: 30,
    scoringMax: 30,
    webhookMax: 600,
});

const ENV_KEYS = {
    windowMs: 'RATE_LIMIT_WINDOW_MS',
    apiMax: 'RATE_LIMIT_API_MAX',
    authMax: 'RATE_LIMIT_AUTH_MAX',
    scoringMax: 'RATE_LIMIT_SCORING_MAX',
    webhookMax: 'RATE_LIMIT_WEBHOOK_MAX',
};

/**
 * Limits from the environment. Invalid values fall back to the defaults so
 * a typo can never switch limiting off; config/env.js rejects them at boot
 * before this fallback is ever reached in a real deployment.
 */
export function rateLimitConfig(env = process.env) {
    const config = {};
    for (const [key, envName] of Object.entries(ENV_KEYS)) {
        const parsed = Number(env[envName]);
        config[key] = Number.isInteger(parsed) && parsed > 0 ? parsed : RATE_LIMIT_DEFAULTS[key];
    }
    return config;
}

function defaultKey(req) {
    if (req.user?.id) return `user:${req.user.id}`;
    const ip = req.ip || req.socket?.remoteAddress || req.connection?.remoteAddress;
    return `ip:${ip || 'unknown'}`;
}

/** True for requests under the webhook mount, query string aside. */
export function isWebhookRequest(req) {
    const path = String(req.originalUrl || req.url || '').split('?')[0];
    return path === '/api/webhook' || path.startsWith('/api/webhook/');
}

/**
 * One fixed-window limiter.
 *
 * @param {object} options
 * @param {number} options.windowMs window length in milliseconds
 * @param {number} options.max requests allowed per key per window
 * @param {number} [options.maxKeys] cap on tracked keys (memory bound);
 *   the oldest bucket is evicted when the cap is reached
 * @param {(req: object) => string} [options.keyGenerator]
 * @param {(req: object) => boolean} [options.skip] requests not counted
 * @param {() => number} [options.now] clock, injectable for tests
 */
export function createRateLimiter({
    windowMs,
    max,
    maxKeys = 10_000,
    keyGenerator = defaultKey,
    skip = null,
    now = Date.now,
} = {}) {
    for (const [name, value] of Object.entries({ windowMs, max, maxKeys })) {
        if (!Number.isInteger(value) || value <= 0) {
            throw new RangeError(`rate limit ${name} must be a positive integer, got ${value}`);
        }
    }

    const buckets = new Map(); // key -> { count, resetAt }, insertion-ordered

    return function rateLimiter(req, res, next) {
        if (skip?.(req)) return next();

        const at = now();
        const key = keyGenerator(req);
        let bucket = buckets.get(key);
        if (!bucket || bucket.resetAt <= at) {
            if (!bucket && buckets.size >= maxKeys) {
                // Bound memory under address churn: drop expired buckets
                // first, then the oldest live one.
                for (const [oldKey, old] of buckets) {
                    if (old.resetAt <= at) buckets.delete(oldKey);
                }
                if (buckets.size >= maxKeys) buckets.delete(buckets.keys().next().value);
            }
            bucket = { count: 0, resetAt: at + windowMs };
            buckets.delete(key); // Refresh insertion order for eviction.
            buckets.set(key, bucket);
        }
        bucket.count += 1;

        const retryAfterSeconds = Math.max(1, Math.ceil((bucket.resetAt - at) / 1000));
        res.set('RateLimit-Limit', String(max));
        res.set('RateLimit-Remaining', String(Math.max(0, max - bucket.count)));
        res.set('RateLimit-Reset', String(retryAfterSeconds));

        if (bucket.count > max) {
            // The window end does not move, so retrying early cannot push
            // the reset further away.
            res.set('Retry-After', String(retryAfterSeconds));
            return res.status(429).json({
                error: 'Too many requests, please retry later.',
                retryAfterSeconds,
            });
        }
        return next();
    };
}

/** The four buckets server.js mounts, built from one configuration. */
export function createApiRateLimiters(env = process.env) {
    const { windowMs, apiMax, authMax, scoringMax, webhookMax } = rateLimitConfig(env);
    return {
        // Webhooks are exempt here and counted only in their own bucket,
        // otherwise the general limit would silently cap GitHub deliveries.
        api: createRateLimiter({ windowMs, max: apiMax, skip: isWebhookRequest }),
        auth: createRateLimiter({ windowMs, max: authMax }),
        scoring: createRateLimiter({ windowMs, max: scoringMax }),
        webhook: createRateLimiter({ windowMs, max: webhookMax }),
    };
}
