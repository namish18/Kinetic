/**
 * Rate limiting (SEC-08).
 *
 * The clock is injected so a window can be expired without sleeping, and the
 * middleware is exercised with fake request and response objects so no server is
 * started.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import {
    createCounter,
    createRateLimiter,
    buildLimiters,
    clientKey,
    rateLimitConfig,
} from '../middleware/rateLimit.js';

function fakeRes() {
    const res = { headers: {}, statusCode: 200, body: undefined };
    res.setHeader = (name, value) => {
        res.headers[name] = value;
    };
    res.status = (code) => {
        res.statusCode = code;
        return res;
    };
    res.json = (body) => {
        res.body = body;
        return res;
    };
    return res;
}

function fakeReq({ ip = '203.0.113.7', user = null } = {}) {
    return { ip, user };
}

/** Run one request through the middleware; returns { next, res }. */
function call(middleware, req) {
    const res = fakeRes();
    let nextCalled = false;
    middleware(req, res, () => {
        nextCalled = true;
    });
    return { nextCalled, res };
}

test('counter allows requests up to the limit and blocks the next one', () => {
    let now = 1_000;
    const counter = createCounter({ windowMs: 10_000, max: 3, now: () => now });

    assert.equal(counter.hit('a').allowed, true);
    assert.equal(counter.hit('a').allowed, true);
    const third = counter.hit('a');
    assert.equal(third.allowed, true);
    assert.equal(third.remaining, 0);

    const blocked = counter.hit('a');
    assert.equal(blocked.allowed, false);
    assert.ok(blocked.retryAfterSeconds >= 1);
});

test('the window resets after it expires', () => {
    let now = 0;
    const counter = createCounter({ windowMs: 1_000, max: 1, now: () => now });

    assert.equal(counter.hit('a').allowed, true);
    assert.equal(counter.hit('a').allowed, false);

    now = 1_001;
    assert.equal(counter.hit('a').allowed, true);
});

test('keys do not share a budget', () => {
    const counter = createCounter({ windowMs: 1_000, max: 1, now: () => 0 });
    assert.equal(counter.hit('a').allowed, true);
    assert.equal(counter.hit('a').allowed, false);
    assert.equal(counter.hit('b').allowed, true);
});

test('expired buckets are pruned so the map cannot grow without limit', () => {
    let now = 0;
    const counter = createCounter({ windowMs: 100, max: 1, now: () => now });
    // Every key is stale by the time the next one arrives, so pruning should keep
    // the map near one entry instead of letting it grow with the traffic.
    for (let i = 0; i < 20_000; i++) {
        now = i * 1_000;
        counter.hit(`key-${i}`);
    }
    assert.ok(counter.size < 1_100, `expected pruning to bound the map, size was ${counter.size}`);
});

test('middleware passes allowed requests on and sets the headers', () => {
    const limiter = createRateLimiter({
        windowMs: 60_000,
        max: 2,
        keyGenerator: clientKey,
        now: () => 0,
    });

    const first = call(limiter, fakeReq());
    assert.equal(first.nextCalled, true);
    assert.equal(first.res.headers['RateLimit-Limit'], '2');
    assert.equal(first.res.headers['RateLimit-Remaining'], '1');
});

test('middleware answers 429 with Retry-After once the budget is gone', () => {
    const limiter = createRateLimiter({
        windowMs: 60_000,
        max: 1,
        keyGenerator: clientKey,
        now: () => 0,
    });

    assert.equal(call(limiter, fakeReq()).nextCalled, true);

    const blocked = call(limiter, fakeReq());
    assert.equal(blocked.nextCalled, false);
    assert.equal(blocked.res.statusCode, 429);
    assert.equal(blocked.res.headers['RateLimit-Remaining'], '0');
    assert.ok(Number(blocked.res.headers['Retry-After']) >= 1);
    assert.equal(blocked.res.body.error, 'Too many requests.');
    assert.equal(blocked.res.body.limit, 'requests');
});

test('an authenticated request is keyed by user, not by address', () => {
    const limiter = createRateLimiter({
        windowMs: 60_000,
        max: 1,
        keyGenerator: clientKey,
        now: () => 0,
    });

    // Two accounts behind one address each get their own budget.
    assert.equal(call(limiter, fakeReq({ user: { id: 'u1' } })).nextCalled, true);
    assert.equal(call(limiter, fakeReq({ user: { id: 'u2' } })).nextCalled, true);
    assert.equal(call(limiter, fakeReq({ user: { id: 'u1' } })).nextCalled, false);
});

test('authentication is limited more tightly than general traffic', () => {
    const limiters = buildLimiters({ windowMs: 60_000, max: 100, authMax: 2, webhookMax: 1000, now: () => 0 });

    assert.equal(call(limiters.auth, fakeReq()).nextCalled, true);
    assert.equal(call(limiters.auth, fakeReq()).nextCalled, true);
    assert.equal(call(limiters.auth, fakeReq()).nextCalled, false);

    // The general limiter has its own and much larger budget.
    assert.equal(call(limiters.general, fakeReq()).nextCalled, true);
});

test('webhook traffic has a separate, larger budget', () => {
    const limiters = buildLimiters({ windowMs: 60_000, max: 1, authMax: 1, webhookMax: 3, now: () => 0 });

    for (let i = 0; i < 3; i++) {
        assert.equal(call(limiters.webhook, fakeReq()).nextCalled, true, `delivery ${i + 1}`);
    }
    assert.equal(call(limiters.webhook, fakeReq()).nextCalled, false);
    // A blocked webhook must not have consumed the general budget.
    assert.equal(call(limiters.general, fakeReq()).nextCalled, true);
});

test('configuration comes from the environment and ignores nonsense', () => {
    const previous = { ...process.env };
    try {
        process.env.RATE_LIMIT_WINDOW_MS = '30000';
        process.env.RATE_LIMIT_MAX = '55';
        process.env.RATE_LIMIT_AUTH_MAX = '7';
        process.env.RATE_LIMIT_WEBHOOK_MAX = '900';
        const config = rateLimitConfig();
        assert.equal(config.windowMs, 30_000);
        assert.equal(config.max, 55);
        assert.equal(config.authMax, 7);
        assert.equal(config.webhookMax, 900);

        process.env.RATE_LIMIT_MAX = 'not-a-number';
        assert.equal(rateLimitConfig().max, 120, 'falls back to the default');
    } finally {
        for (const key of Object.keys(process.env)) {
            if (key.startsWith('RATE_LIMIT_') && !(key in previous)) delete process.env[key];
        }
        for (const [key, value] of Object.entries(previous)) {
            if (key.startsWith('RATE_LIMIT_')) process.env[key] = value;
        }
    }
});

test('the reset header reports seconds until the window turns over', () => {
    let now = 0;
    const limiter = createRateLimiter({
        windowMs: 30_000,
        max: 5,
        keyGenerator: clientKey,
        now: () => now,
    });
    now = 10_000;
    const { res } = call(limiter, fakeReq());
    // A fresh bucket always resets one full window from the request that opened it.
    assert.equal(res.headers['RateLimit-Reset'], '30');
});
