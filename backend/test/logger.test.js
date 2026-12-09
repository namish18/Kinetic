/**
 * Structured logging (SEC-11).
 *
 * The logger is exercised through its public surface: `createLogger` returns a
 * bound logger, so tests capture what reaches stdout rather than reaching into
 * internals. Redaction is the part that matters, so most cases here are about
 * credentials that must not survive a round trip.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { createLogger, redact } from '../config/logger.js';

/** Capture one line emitted by a logger call. */
function capture(fn) {
    const chunks = [];
    const originalOut = process.stdout.write;
    const originalErr = process.stderr.write;
    process.stdout.write = (chunk) => {
        chunks.push(String(chunk));
        return true;
    };
    process.stderr.write = (chunk) => {
        chunks.push(String(chunk));
        return true;
    };
    try {
        fn();
    } finally {
        process.stdout.write = originalOut;
        process.stderr.write = originalErr;
    }
    return chunks.join('');
}

function captureJson(fn) {
    const raw = capture(fn).trim();
    assert.ok(raw.length > 0, 'expected a log line');
    return JSON.parse(raw.split('\n').pop());
}

test('a log line is valid JSON with timestamp, level and message', () => {
    const line = captureJson(() => createLogger().info('hello world'));
    assert.equal(line.level, 'info');
    assert.equal(line.msg, 'hello world');
    assert.match(line.ts, /^\d{4}-\d{2}-\d{2}T/);
});

test('child bindings repeat on every line', () => {
    const line = captureJson(() => createLogger({ requestId: 'req-1' }).child({ deliveryId: 'del-2' }).info('x'));
    assert.equal(line.requestId, 'req-1');
    assert.equal(line.deliveryId, 'del-2');
});

test('field values are merged into the line', () => {
    const line = captureJson(() => createLogger().info('scored', { score: 0.69, pr: 42 }));
    assert.equal(line.score, 0.69);
    assert.equal(line.pr, 42);
});

test('errors are written to stderr', () => {
    const chunks = [];
    const originalErr = process.stderr.write;
    const originalOut = process.stdout.write;
    process.stderr.write = (c) => {
        chunks.push(String(c));
        return true;
    };
    process.stdout.write = () => true;
    try {
        createLogger().error('boom');
    } finally {
        process.stderr.write = originalErr;
        process.stdout.write = originalOut;
    }
    assert.match(chunks.join(''), /"level":"error"/);
});

test('sensitive field names are replaced, not passed through', () => {
    const line = captureJson(() =>
        createLogger().info('check', {
            token: 'abc',
            secret: 'def',
            password: 'hunter2',
            authorization: 'Bearer xyz',
            cookie: 'sid=1',
            privateKey: 'k',
            api_key: 'z',
            sessionId: 's',
            safe: 'kept',
        })
    );
    for (const key of ['token', 'secret', 'password', 'authorization', 'cookie', 'privateKey', 'api_key', 'sessionId']) {
        assert.equal(line[key], '[REDACTED]', `${key} must be redacted`);
    }
    assert.equal(line.safe, 'kept');
});

test('credential shapes are redacted inside ordinary strings', () => {
    const line = captureJson(() =>
        createLogger().info('a ghp_abcdefghijklmnopqrstuvwxyz and github_pat_123456789012345678901234 plus Bearer abcdefgh12345')
    );
    assert.ok(!line.msg.includes('ghp_abcdefghijklmnopqrstuvwxyz'));
    assert.ok(!line.msg.includes('github_pat_123456789012345678901234'));
    assert.ok(!line.msg.includes('Bearer abcdefgh12345'));
    assert.ok(line.msg.includes('[REDACTED]'));
});

test('a 64-hex Flow private key is redacted from a message', () => {
    const key = '0x' + 'a'.repeat(64);
    const line = captureJson(() => createLogger().info(`key ${key}`));
    assert.ok(!line.msg.includes(key));
});

test('nested objects are redacted recursively', () => {
    const line = captureJson(() =>
        createLogger().info('nested', { outer: { inner: { token: 'leak' } } })
    );
    assert.equal(line.outer.inner.token, '[REDACTED]');
});

test('arrays are redacted element by element', () => {
    const line = captureJson(() => createLogger().info('list', { items: [{ secret: 'a' }, { ok: 1 }] }));
    assert.equal(line.items[0].secret, '[REDACTED]');
    assert.equal(line.items[1].ok, 1);
});

test('a circular reference does not hang the logger', () => {
    const a = { name: 'a' };
    a.self = a;
    const line = captureJson(() => createLogger().info('circle', { a }));
    assert.equal(line.a.self, '[circular]');
});

test('long strings are truncated rather than flooding the log', () => {
    const line = captureJson(() => createLogger().info('big', { body: 'x'.repeat(5000) }));
    assert.ok(line.body.length < 1200);
    assert.ok(line.body.endsWith('[truncated]'));
});

test('LOG_LEVEL suppresses lower levels', () => {
    const previous = process.env.LOG_LEVEL;
    process.env.LOG_LEVEL = 'warn';
    try {
        const out = capture(() => {
            const log = createLogger();
            log.debug('hidden');
            log.info('hidden too');
            log.warn('shown');
        });
        assert.ok(!out.includes('hidden'));
        assert.ok(out.includes('shown'));
    } finally {
        if (previous === undefined) delete process.env.LOG_LEVEL;
        else process.env.LOG_LEVEL = previous;
    }
});

test('an unknown LOG_LEVEL falls back to info', () => {
    const previous = process.env.LOG_LEVEL;
    process.env.LOG_LEVEL = 'verbose';
    try {
        const out = capture(() => {
            const log = createLogger();
            log.debug('hidden');
            log.info('shown');
        });
        assert.ok(!out.includes('hidden'));
        assert.ok(out.includes('shown'));
    } finally {
        if (previous === undefined) delete process.env.LOG_LEVEL;
        else process.env.LOG_LEVEL = previous;
    }
});

test('redact is exported and leaves primitives alone', () => {
    assert.equal(redact(1), 1);
    assert.equal(redact(true), true);
    assert.equal(redact(null), null);
    assert.equal(redact('plain'), 'plain');
});
