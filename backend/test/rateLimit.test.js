import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

import {
    createRateLimiter,
    createApiRateLimiters,
    rateLimitConfig,
    isWebhookRequest,
    RATE_LIMIT_DEFAULTS,
} from '../middleware/rateLimit.js';
import { validateEnv } from '../config/env.js';

// Minimal Express-shaped req/res doubles: the limiter has no dependencies,
// so these tests run without a server, database or network.
function run(limiter, req = {}) {
    const res = {
        statusCode: null,
        body: null,
        headers: {},
        set(name, value) { this.headers[name.toLowerCase()] = String(value); return this; },
        status(code) { this.statusCode = code; return this; },
        json(body) { this.body = body; return this; },
    };
    let nextCalls = 0;
    limiter({ headers: {}, ...req }, res, () => { nextCalls += 1; });
    return { res, nextCalls };
}

const fromIp = (ip) => ({ ip });

describe('createRateLimiter', () => {
    it('lets requests under the limit through and reports the remaining budget', () => {
        const limiter = createRateLimiter({ windowMs: 60_000, max: 3, now: () => 1_000 });

        const first = run(limiter, fromIp('203.0.113.1'));
        assert.equal(first.nextCalls, 1);
        assert.equal(first.res.statusCode, null);
        assert.equal(first.res.headers['ratelimit-limit'], '3');
        assert.equal(first.res.headers['ratelimit-remaining'], '2');
        assert.equal(first.res.headers['ratelimit-reset'], '60');

        const third = run(limiter, fromIp('203.0.113.1'));
        run(limiter, fromIp('203.0.113.1'));
        assert.equal(third.nextCalls, 1);
    });

    it('answers 429 with Retry-After once the limit is exceeded', () => {
        let now = 1_000;
        const limiter = createRateLimiter({ windowMs: 60_000, max: 2, now: () => now });
        run(limiter, fromIp('203.0.113.2'));
        run(limiter, fromIp('203.0.113.2'));

        now = 31_500; // 29.5s left in the window: Retry-After must round up.
        const blocked = run(limiter, fromIp('203.0.113.2'));
        assert.equal(blocked.nextCalls, 0);
        assert.equal(blocked.res.statusCode, 429);
        assert.equal(blocked.res.headers['retry-after'], '30');
        assert.equal(blocked.res.headers['ratelimit-remaining'], '0');
        assert.equal(blocked.res.body.retryAfterSeconds, 30);
        assert.match(blocked.res.body.error, /too many requests/i);
    });

    it('does not extend the window when a blocked client keeps retrying', () => {
        let now = 0;
        const limiter = createRateLimiter({ windowMs: 10_000, max: 1, now: () => now });
        run(limiter, fromIp('203.0.113.3'));
        now = 9_000;
        assert.equal(run(limiter, fromIp('203.0.113.3')).res.statusCode, 429);
        now = 10_000;
        assert.equal(run(limiter, fromIp('203.0.113.3')).nextCalls, 1);
    });

    it('resets the budget when a new window starts', () => {
        let now = 0;
        const limiter = createRateLimiter({ windowMs: 10_000, max: 1, now: () => now });
        assert.equal(run(limiter, fromIp('203.0.113.4')).nextCalls, 1);
        assert.equal(run(limiter, fromIp('203.0.113.4')).res.statusCode, 429);
        now = 10_001;
        const after = run(limiter, fromIp('203.0.113.4'));
        assert.equal(after.nextCalls, 1);
        assert.equal(after.res.headers['ratelimit-remaining'], '0');
    });

    it('counts each IP separately', () => {
        const limiter = createRateLimiter({ windowMs: 60_000, max: 1, now: () => 0 });
        assert.equal(run(limiter, fromIp('203.0.113.5')).nextCalls, 1);
        assert.equal(run(limiter, fromIp('203.0.113.6')).nextCalls, 1);
        assert.equal(run(limiter, fromIp('203.0.113.5')).res.statusCode, 429);
    });

    it('keys authenticated requests by user, not by shared IP', () => {
        const limiter = createRateLimiter({ windowMs: 60_000, max: 1, now: () => 0 });
        const alice = { ip: '203.0.113.7', user: { id: '507f1f77bcf86cd799439011' } };
        const bob = { ip: '203.0.113.7', user: { id: '507f1f77bcf86cd799439012' } };
        assert.equal(run(limiter, alice).nextCalls, 1);
        // Same NAT address, different account: Bob still has his own budget.
        assert.equal(run(limiter, bob).nextCalls, 1);
        // Alice from a different address is still Alice.
        assert.equal(run(limiter, { ...alice, ip: '198.51.100.9' }).res.statusCode, 429);
    });

    it('falls back to the socket address, then to one shared unknown bucket', () => {
        const limiter = createRateLimiter({ windowMs: 60_000, max: 1, now: () => 0 });
        assert.equal(run(limiter, { socket: { remoteAddress: '203.0.113.8' } }).nextCalls, 1);
        assert.equal(run(limiter, { socket: { remoteAddress: '203.0.113.8' } }).res.statusCode, 429);
        assert.equal(run(limiter, {}).nextCalls, 1);
        assert.equal(run(limiter, {}).res.statusCode, 429);
    });

    it('does not count skipped requests', () => {
        const limiter = createRateLimiter({
            windowMs: 60_000,
            max: 1,
            now: () => 0,
            skip: (req) => req.path === '/health',
        });
        for (let i = 0; i < 5; i += 1) {
            assert.equal(run(limiter, { ip: '203.0.113.9', path: '/health' }).nextCalls, 1);
        }
        assert.equal(run(limiter, { ip: '203.0.113.9', path: '/api' }).nextCalls, 1);
        assert.equal(run(limiter, { ip: '203.0.113.9', path: '/api' }).res.statusCode, 429);
    });

    it('keeps separate limiter instances independent', () => {
        const auth = createRateLimiter({ windowMs: 60_000, max: 1, now: () => 0 });
        const api = createRateLimiter({ windowMs: 60_000, max: 1, now: () => 0 });
        assert.equal(run(auth, fromIp('203.0.113.10')).nextCalls, 1);
        assert.equal(run(api, fromIp('203.0.113.10')).nextCalls, 1);
    });

    it('bounds memory by evicting the oldest bucket instead of growing forever', () => {
        const limiter = createRateLimiter({ windowMs: 60_000, max: 1, maxKeys: 2, now: () => 0 });
        run(limiter, fromIp('203.0.113.11'));
        run(limiter, fromIp('203.0.113.12'));
        run(limiter, fromIp('203.0.113.13')); // evicts .11
        // .12 is still tracked and limited; .11 starts over rather than crashing.
        assert.equal(run(limiter, fromIp('203.0.113.12')).res.statusCode, 429);
        assert.equal(run(limiter, fromIp('203.0.113.11')).nextCalls, 1);
    });

    it('rejects nonsensical options instead of silently disabling limiting', () => {
        for (const options of [
            { windowMs: 0, max: 1 },
            { windowMs: -1, max: 1 },
            { windowMs: 1_000, max: 0 },
            { windowMs: 1_000, max: 1.5 },
            { windowMs: Number.NaN, max: 1 },
            { windowMs: 1_000, max: 1, maxKeys: 0 },
        ]) {
            assert.throws(() => createRateLimiter(options), RangeError, JSON.stringify(options));
        }
    });
});

describe('rateLimitConfig', () => {
    it('defaults to stricter auth/scoring buckets and a generous webhook bucket', () => {
        const config = rateLimitConfig({});
        assert.deepEqual(config, { ...RATE_LIMIT_DEFAULTS });
        assert.ok(config.authMax < config.apiMax);
        assert.ok(config.scoringMax < config.apiMax);
        // GitHub sends webhooks from shared ranges in bursts; the webhook
        // bucket must be the loosest so legitimate deliveries are not dropped.
        assert.ok(config.webhookMax > config.apiMax);
    });

    it('reads limits from the environment', () => {
        const config = rateLimitConfig({
            RATE_LIMIT_WINDOW_MS: '30000',
            RATE_LIMIT_API_MAX: '100',
            RATE_LIMIT_AUTH_MAX: '10',
            RATE_LIMIT_SCORING_MAX: '5',
            RATE_LIMIT_WEBHOOK_MAX: '900',
        });
        assert.deepEqual(config, {
            windowMs: 30_000,
            apiMax: 100,
            authMax: 10,
            scoringMax: 5,
            webhookMax: 900,
        });
    });

    it('falls back to defaults for missing or invalid values', () => {
        // Boot-time validation (config/env.js) rejects these first; the
        // fallback only guards direct use so limiting is never switched off
        // by a typo.
        const config = rateLimitConfig({
            RATE_LIMIT_WINDOW_MS: 'soon',
            RATE_LIMIT_API_MAX: '0',
            RATE_LIMIT_AUTH_MAX: '-3',
            RATE_LIMIT_SCORING_MAX: '',
        });
        assert.equal(config.windowMs, RATE_LIMIT_DEFAULTS.windowMs);
        assert.equal(config.apiMax, RATE_LIMIT_DEFAULTS.apiMax);
        assert.equal(config.authMax, RATE_LIMIT_DEFAULTS.authMax);
        assert.equal(config.scoringMax, RATE_LIMIT_DEFAULTS.scoringMax);
    });
});

describe('createApiRateLimiters', () => {
    it('builds one limiter per bucket and exempts webhooks from the general bucket', () => {
        const limiters = createApiRateLimiters({
            RATE_LIMIT_WINDOW_MS: '60000',
            RATE_LIMIT_API_MAX: '1',
            RATE_LIMIT_AUTH_MAX: '1',
            RATE_LIMIT_SCORING_MAX: '1',
            RATE_LIMIT_WEBHOOK_MAX: '2',
        });
        for (const name of ['api', 'auth', 'scoring', 'webhook']) {
            assert.equal(typeof limiters[name], 'function', name);
        }

        // General bucket: second API request from the same IP is limited...
        assert.equal(run(limiters.api, { ip: '203.0.113.20', originalUrl: '/api/auth/me' }).nextCalls, 1);
        assert.equal(run(limiters.api, { ip: '203.0.113.20', originalUrl: '/api/auth/me' }).res.statusCode, 429);
        // ...but webhook deliveries are not counted against it, only against
        // their own generous bucket.
        assert.equal(run(limiters.api, { ip: '203.0.113.20', originalUrl: '/api/webhook/github' }).nextCalls, 1);
        assert.equal(run(limiters.webhook, fromIp('203.0.113.20')).nextCalls, 1);
        assert.equal(run(limiters.webhook, fromIp('203.0.113.20')).nextCalls, 1);
        assert.equal(run(limiters.webhook, fromIp('203.0.113.20')).res.statusCode, 429);
    });
});

describe('isWebhookRequest', () => {
    it('matches only the webhook mount, ignoring the query string', () => {
        assert.equal(isWebhookRequest({ originalUrl: '/api/webhook/github' }), true);
        assert.equal(isWebhookRequest({ originalUrl: '/api/webhook/github?x=1' }), true);
        assert.equal(isWebhookRequest({ originalUrl: '/api/webhook' }), true);
        assert.equal(isWebhookRequest({ originalUrl: '/api/webhookish' }), false);
        assert.equal(isWebhookRequest({ originalUrl: '/api/auth/github' }), false);
        assert.equal(isWebhookRequest({ url: '/api/webhook/github' }), true);
        assert.equal(isWebhookRequest({}), false);
    });
});

describe('environment validation', () => {
    const errorsFor = (env, name) => validateEnv(env).errors.filter((e) => e.name === name);

    it('accepts valid rate-limit settings', () => {
        const env = {
            RATE_LIMIT_WINDOW_MS: '60000',
            RATE_LIMIT_API_MAX: '300',
            RATE_LIMIT_AUTH_MAX: '30',
            RATE_LIMIT_SCORING_MAX: '30',
            RATE_LIMIT_WEBHOOK_MAX: '600',
        };
        for (const name of Object.keys(env)) assert.deepEqual(errorsFor(env, name), [], name);
    });

    it('rejects rate-limit settings that would disable or break limiting', () => {
        assert.equal(errorsFor({ RATE_LIMIT_API_MAX: '0' }, 'RATE_LIMIT_API_MAX').length, 1);
        assert.equal(errorsFor({ RATE_LIMIT_AUTH_MAX: 'many' }, 'RATE_LIMIT_AUTH_MAX').length, 1);
        assert.equal(errorsFor({ RATE_LIMIT_WINDOW_MS: '10' }, 'RATE_LIMIT_WINDOW_MS').length, 1);
    });
});
