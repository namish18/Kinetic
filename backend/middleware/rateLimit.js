/**
 * Request rate limiting (SEC-08).
 *
 * Three classes of endpoint need limiting for different reasons: authentication
 * can be brute-forced, scoring is expensive because it calls GitHub, and
 * webhooks arrive from GitHub at whatever rate GitHub chooses. Those are
 * configured separately rather than sharing one global budget.
 *
 * The counter is in-process. That is correct for a single instance and honest
 * about its limits: behind two instances each holds half the budget. A shared
 * store is a deployment concern; the interface here takes an injectable clock so
 * the behaviour can be tested without waiting.
 */

const DEFAULTS = {
    windowMs: 60_000,
    max: 120,
    authMax: 10,
    webhookMax: 600,
};

const LIMIT_WINDOW = { name: 'RATE_LIMIT_WINDOW_MS', min: 1_000, max: 3_600_000 };
const LIMIT_MAX = { name: 'RATE_LIMIT_MAX', min: 1, max: 1_000_000 };

function readInt(spec, fallback) {
    const raw = process.env[spec.name];
    if (raw === undefined || raw === '') return fallback;
    const value = Number(raw);
    if (!Number.isInteger(value) || value < spec.min || value > spec.max) return fallback;
    return value;
}

export function rateLimitConfig() {
    return {
        windowMs: readInt(LIMIT_WINDOW, DEFAULTS.windowMs),
        max: readInt(LIMIT_MAX, DEFAULTS.max),
        authMax: readInt({ name: 'RATE_LIMIT_AUTH_MAX', min: 1, max: 100_000 }, DEFAULTS.authMax),
        webhookMax: readInt({ name: 'RATE_LIMIT_WEBHOOK_MAX', min: 1, max: 1_000_000 }, DEFAULTS.webhookMax),
    };
}

/**
 * Fixed-window counter.
 *
 * A sliding window would be smoother, but a fixed window keeps the state per key
 * to two numbers and the error bounded by one window. For abuse protection that
 * trade is worth it; the comment says so out loud so nobody "fixes" it later
 * without measuring.
 */
export function createCounter({ windowMs, max, now = () => Date.now() }) {
    const buckets = new Map(); // key -> { count, resetAt }

    function prune(at) {
        // Bound the map: an attacker cycling source addresses would otherwise grow it
        // without limit. Cheap because it only walks the live keys.
        for (const [key, bucket] of buckets) {
            if (bucket.resetAt <= at) buckets.delete(key);
        }
    }

    return {
        /** Returns the decision for one key without mutating anything else. */
        hit(key) {
            const at = now();
            const existing = buckets.get(key);
            if (!existing || existing.resetAt <= at) {
                // Sweep once the map reaches a thousand live keys. A higher threshold
                // holds more memory between sweeps; this one keeps the peak small
                // without walking the map on every request.
                if (buckets.size >= 1_000) prune(at);
                buckets.set(key, { count: 1, resetAt: at + windowMs });
                return { allowed: true, remaining: max - 1, retryAfterSeconds: 0, resetAt: at + windowMs };
            }
            existing.count += 1;
            if (existing.count > max) {
                return {
                    allowed: false,
                    remaining: 0,
                    retryAfterSeconds: Math.max(1, Math.ceil((existing.resetAt - at) / 1000)),
                    resetAt: existing.resetAt,
                };
            }
            return {
                allowed: true,
                remaining: max - existing.count,
                retryAfterSeconds: 0,
                resetAt: existing.resetAt,
            };
        },
        get size() {
            return buckets.size;
        },
        clear() {
            buckets.clear();
        },
    };
}

/**
 * Express middleware over a counter.
 *
 * `keyGenerator` decides what a "client" is: an IP for anonymous traffic, the
 * user id once authenticated, so one noisy account cannot exhaust a shared
 * office address.
 */
export function createRateLimiter({ windowMs, max, keyGenerator, now, name = 'requests' }) {
    // One clock for the counter and the headers, so an injected clock cannot
    // report a reset time from a different timeline.
    const clock = now || (() => Date.now());
    const counter = createCounter({ windowMs, max, now: clock });

    const middleware = (req, res, next) => {
        const key = keyGenerator(req);
        const decision = counter.hit(key);
        res.setHeader('RateLimit-Limit', String(max));
        res.setHeader('RateLimit-Remaining', String(decision.remaining));
        res.setHeader('RateLimit-Reset', String(Math.max(0, Math.ceil((decision.resetAt - clock()) / 1000))));
        if (decision.allowed) return next();

        res.setHeader('Retry-After', String(decision.retryAfterSeconds));
        return res.status(429).json({
            error: 'Too many requests.',
            limit: name,
            retryAfterSeconds: decision.retryAfterSeconds,
        });
    };

    middleware.counter = counter;
    return middleware;
}

/** Default key: the authenticated user when there is one, otherwise the address. */
export function clientKey(req) {
    if (req.user && req.user.id) return `user:${req.user.id}`;
    return `ip:${req.ip}`;
}

/**
 * Build the three limiters the routes need, in one place so the numbers are
 * reviewed together.
 */
export function buildLimiters(options = {}) {
    const config = { ...rateLimitConfig(), ...options };
    return {
        general: createRateLimiter({
            windowMs: config.windowMs,
            max: config.max,
            keyGenerator: clientKey,
            now: options.now,
            name: 'general',
        }),
        auth: createRateLimiter({
            windowMs: config.windowMs,
            max: config.authMax,
            keyGenerator: clientKey,
            now: options.now,
            name: 'auth',
        }),
        webhook: createRateLimiter({
            windowMs: config.windowMs,
            max: config.webhookMax,
            keyGenerator: (req) => `webhook:${req.ip}`,
            now: options.now,
            name: 'webhook',
        }),
    };
}

export { DEFAULTS as RATE_LIMIT_DEFAULTS };
