/**
 * Production configuration rules (SEC-12).
 *
 * validateEnv() is pure, so every production requirement can be asserted
 * without a database, a network or a running server.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { validateEnv } from '../config/env.js';

const base = {
    MONGODB_URI: 'mongodb://127.0.0.1:27017/kinetic',
    GITHUB_CLIENT_ID: 'Iv1.abc123',
    GITHUB_CLIENT_SECRET: 'abc123def456',
    SESSION_SECRET: 'a1b2c3d4e5f6a7b8c9d0e1f2a3b4c5d6',
    JWT_SECRET: 'b2c3d4e5f6a7b8c9d0e1f2a3b4c5d6e7',
    DID_SEED_SECRET: 'c3d4e5f6a7b8c9d0e1f2a3b4c5d6e7f8',
    GITHUB_WEBHOOK_SECRET: 'd4e5f6a7b8c9d0e1f2a3b4c5d6e7f8a9',
};

const production = {
    ...base,
    NODE_ENV: 'production',
    SESSION_STORE: 'mongo',
    CORS_ORIGINS: 'https://app.kinetic.example',
};

function errorNames(env) {
    return validateEnv(env).errors.map((e) => e.name);
}

test('production requires CORS_ORIGINS so the localhost fallback cannot ship', () => {
    const env = { ...production };
    delete env.CORS_ORIGINS;
    assert.ok(errorNames(env).includes('CORS_ORIGINS'));
});

test('production requires SESSION_STORE=mongo so logins survive a restart', () => {
    const env = { ...production };
    delete env.SESSION_STORE;
    assert.ok(errorNames(env).includes('SESSION_STORE'));
});

test('a fully configured production environment passes', () => {
    assert.deepEqual(validateEnv(production).errors, []);
});

test('CORS entries must be absolute http or https URLs', () => {
    assert.ok(errorNames({ ...production, CORS_ORIGINS: 'https://ok.example,localhost:3000' }).includes('CORS_ORIGINS'));
    assert.ok(errorNames({ ...production, CORS_ORIGINS: 'app.kinetic.example' }).includes('CORS_ORIGINS'));
});

test('a blank CORS list is rejected', () => {
    assert.ok(errorNames({ ...production, CORS_ORIGINS: '   ' }).includes('CORS_ORIGINS'));
});

test('CORS entries must be origins, not credential-bearing or path URLs', () => {
    for (const value of [
        'https://user:secret@app.example',
        'https://app.example/admin',
        'https://app.example?debug=true',
        'https://app.example#fragment',
    ]) {
        assert.ok(errorNames({ ...production, CORS_ORIGINS: value }).includes('CORS_ORIGINS'), value);
    }
});

test('a comma-separated origin list is accepted', () => {
    const env = { ...production, CORS_ORIGINS: 'https://a.example, https://b.example' };
    assert.deepEqual(validateEnv(env).errors, []);
});

test('SESSION_STORE only accepts the supported value', () => {
    assert.ok(errorNames({ ...base, SESSION_STORE: 'redis' }).includes('SESSION_STORE'));
    assert.deepEqual(validateEnv({ ...base, SESSION_STORE: 'mongo' }).errors, []);
});

test('numeric knobs reject out-of-range values', () => {
    assert.ok(errorNames({ ...base, SESSION_MAX_AGE_MS: '10' }).includes('SESSION_MAX_AGE_MS'));
    assert.ok(errorNames({ ...base, SHUTDOWN_TIMEOUT_MS: '5' }).includes('SHUTDOWN_TIMEOUT_MS'));
    assert.ok(errorNames({ ...base, TRUST_PROXY_HOPS: '99' }).includes('TRUST_PROXY_HOPS'));
});

test('numeric knobs reject non-numeric values', () => {
    assert.ok(errorNames({ ...base, SESSION_MAX_AGE_MS: '1day' }).includes('SESSION_MAX_AGE_MS'));
    assert.ok(errorNames({ ...base, TRUST_PROXY_HOPS: '-1' }).includes('TRUST_PROXY_HOPS'));
});

test('TRUST_PROXY_HOPS may be 0 when the app terminates TLS itself', () => {
    assert.deepEqual(validateEnv({ ...base, TRUST_PROXY_HOPS: '0' }).errors, []);
});

test('development warns that cookies are not secure', () => {
    const { warnings } = validateEnv(base);
    assert.ok(warnings.some((w) => w.includes('not production')));
});

test('production does not emit the development cookie warning', () => {
    const { warnings } = validateEnv(production);
    assert.ok(!warnings.some((w) => w.includes('not production')));
});

test('production warns when TRUST_PROXY_HOPS is left unset', () => {
    const { warnings } = validateEnv(production);
    assert.ok(warnings.some((w) => w.includes('TRUST_PROXY_HOPS')));
});

test('a session lifetime beyond a week is called out', () => {
    const { warnings } = validateEnv({ ...base, SESSION_MAX_AGE_MS: String(1000 * 60 * 60 * 24 * 10) });
    assert.ok(warnings.some((w) => w.includes('longer than seven days')));
});

test('error reasons never echo the offending value', () => {
    const secret = 'mongodb://user:hunter2@host/db with space';
    const { errors } = validateEnv({ ...base, MONGODB_URI: secret });
    for (const { reason } of errors) {
        assert.ok(!reason.includes('hunter2'));
    }
});
