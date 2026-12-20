import { register } from 'node:module';
register('./helpers/loader.js', import.meta.url);
import { isolateTransports } from './helpers/network.js';
import nock from 'nock';
import { before, after, beforeEach, afterEach, test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import mongoose from 'mongoose';
import { MongoMemoryServer } from 'mongodb-memory-server';
import request from 'supertest';

let mongo, app, User, issueToken, restoreTransports;
const originalFetch = globalThis.fetch;
before(async () => {
    process.env.DOTENV_CONFIG_PATH = '/dev/null';
    for (const key of Object.keys(process.env)) {
        if (/^(GITHUB_|FLOW_|MONGODB_|SESSION_|JWT_|DID_|IPFS_)/.test(key)) delete process.env[key];
    }
    Object.assign(process.env, {
        NODE_ENV: 'test', SESSION_STORE: 'mongo',
        FLOW_ADDRESS: '0x1234567890abcdef', FLOW_PRIVATE_KEY: '1234567890abcdef'.repeat(4),
        GITHUB_CLIENT_ID: 'integration-client', GITHUB_CLIENT_SECRET: 'integration-client-secret',
    });
    for (const key of ['SESSION_SECRET', 'JWT_SECRET', 'DID_SEED_SECRET', 'GITHUB_WEBHOOK_SECRET']) {
        process.env[key] = '0123456789abcdef0123456789abcdef' + Buffer.from(key).toString('hex');
    }
    mongo = await MongoMemoryServer.create({ instance: { dbName: 'kinetic_api_integration' } });
    process.env.MONGODB_URI = mongo.getUri();
    restoreTransports = isolateTransports(mongo.getUri());
    process.env.GITHUB_TOKEN_ENCRYPTION_KEY = 'abcdef0123456789abcdef0123456789ab';
    nock.disableNetConnect();
    nock.enableNetConnect(host => /^(127\.0\.0\.1|localhost)(:|$)/.test(host));
    globalThis.fetch = async url => { throw new Error(`Unexpected external request: ${url}`); };
    ({ default: app } = await import('../server.js'));
    await mongoose.connection.asPromise();
    ({ default: User } = await import('../models/User.js'));
    ({ issueToken } = await import('../middleware/auth.js'));
    await User.init();
});
after(async () => {
    nock.cleanAll();
    nock.enableNetConnect();
    globalThis.fetch = originalFetch;
    const { stopHelia } = await import('../services/didService.js');
    await stopHelia();
    await mongoose.disconnect();
    await mongo?.stop();
    restoreTransports?.();
});
beforeEach(async () => {
    const flow = await import('./helpers/flow-fixture.js');
    flow.reset();
    for (const collection of Object.values(mongoose.connection.collections)) await collection.deleteMany({});
});

// Read route declarations so additions cannot silently escape the anonymous-access matrix.
const mounts = { auth: '/api/auth', contribution: '/api/contribution', repo: '/api/org',
    fundingEpoch: '/api/org/funding-epochs', payoutLifecycle: '/api/org/payouts', treasuryAccounting: '/api/org/treasury' };
const endpoints = [];
for (const [file, prefix] of Object.entries(mounts)) {
    const source = readFileSync(new URL(`../routes/${file}.js`, import.meta.url), 'utf8');
    const allProtected = source.includes("router.use(authenticateToken");
    for (const match of source.matchAll(/router\.(get|post|put|patch|delete)\(\s*['"]([^'"]+)['"]([^\n]*)/g)) {
        if (allProtected || match[3].includes('authenticateToken')) {
            endpoints.push({ method: match[1], path: prefix + match[2].replace(/:[\w]+/g, '507f1f77bcf86cd799439011'), org: file !== 'auth' && file !== 'contribution' });
        }
    }
}
for (const endpoint of endpoints) {
    test(`${endpoint.method.toUpperCase()} ${endpoint.path} rejects anonymous requests`, async () => {
        const response = await request(app)[endpoint.method](endpoint.path).send({});
        assert.equal(response.status, 401);
        assert.equal(response.body.error, 'Access token required');
    });
    if (endpoint.org) test(`${endpoint.method.toUpperCase()} ${endpoint.path} uses persisted role`, async () => {
        const user = await User.create({ githubId: '100', github: 'alice', role: 'contributor' });
        const token = issueToken({ id: user.id, github: user.github, role: 'organization' });
        const response = await request(app)[endpoint.method](endpoint.path).set('Authorization', `Bearer ${token}`).send({});
        assert.equal(response.status, 403);
    });
}
test('profile reads persisted identity without exposing encrypted credentials', async () => {
    const user = await User.create({ githubId: '100', github: 'alice', githubAccessTokenEncrypted: 'synthetic-encrypted-value' });
    const token = issueToken({ id: user.id, github: user.github });
    const response = await request(app).get('/api/auth/me').auth(token, { type: 'bearer' });
    assert.equal(response.status, 200);
    assert.equal(response.body.user.github, 'alice');
    assert.equal(response.body.user.githubAccessTokenEncrypted, undefined);
});
for (const token of ['malformed', 'a.b.c']) test(`profile rejects invalid token ${token}`, async () => {
    const response = await request(app).get('/api/auth/me').auth(token, { type: 'bearer' });
    assert.equal(response.status, 401);
});
test('OAuth initiation creates a persistent HttpOnly SameSite session', async () => {
    const response = await request(app).get('/api/auth/github');
    assert.equal(response.status, 302);
    assert.match(response.headers.location, /^https:\/\/github.com\/login\/oauth\/authorize/);
    assert.match(response.headers['set-cookie'][0], /HttpOnly/);
    assert.match(response.headers['set-cookie'][0], /SameSite=Lax/);
});

afterEach(() => { assert.ok(nock.isDone(), nock.pendingMocks().join(', ')); nock.cleanAll(); });

function oauth(id = '101', login = 'alice') {
    nock('https://github.com').post('/login/oauth/access_token').reply(200, { access_token: 'synthetic-token', token_type: 'bearer' });
    nock('https://api.github.com').get('/user/emails').query(true).reply(200, [{ email: 'alice@invalid.local', primary: true, verified: true }]);
    nock('https://api.github.com').get('/user').query(true).reply(200, { id, login, name: login, avatar_url: 'https://invalid.local/avatar' });
}
async function account(role = 'organization', github = 'org-one') {
    const { encryptGitHubToken } = await import('../services/githubTokenService.js');
    const user = await User.create({ githubId: github, github, role, githubAccessTokenEncrypted: encryptGitHubToken('synthetic-token') });
    return { user, token: issueToken({ id: user.id, github, role }) };
}
test('OAuth callback creates user, persists session, and reuses returning identity', async () => {
    const agent = request.agent(app);
    await agent.get('/api/auth/github').expect(302);
    oauth();
    const response = await agent.get('/api/auth/github/callback?code=valid').expect(302);
    const token = new URL(response.headers.location).searchParams.get('token');
    await agent.get('/api/auth/me').auth(token, { type: 'bearer' }).expect(200);
    assert.equal(await User.countDocuments({ githubId: '101' }), 1);
    const stored = await mongoose.connection.collection('sessions').findOne({ 'session.passport.user': { $exists: true } });
    assert.ok(stored);
    oauth();
    await agent.get('/api/auth/github/callback?code=again').expect(302);
    assert.equal(await User.countDocuments({ githubId: '101' }), 1);
    await agent.get('/api/auth/logout').expect(200);
    assert.equal(await mongoose.connection.collection('sessions').countDocuments({ 'session.passport.user': { $exists: true } }), 0);
    // Logout removes Passport state; API authentication is stateless JWT.
    await agent.get('/api/auth/me').auth(token, { type: 'bearer' }).expect(200);
});
test('OAuth denial redirects to failure page without creating accounts', async () => {
    const response = await request(app).get('/api/auth/github/callback?error=access_denied').expect(302);
    assert.equal(response.headers.location, '/?error=auth_failed');
    assert.equal(await User.countDocuments(), 0);
});
test('OAuth invalid authorization code fails token exchange', async () => {
    nock('https://github.com').post('/login/oauth/access_token').reply(400, { error: 'bad_verification_code' });
    await request(app).get('/api/auth/github/callback?code=invalid').expect(500);
    assert.equal(await User.countDocuments(), 0);
});
for (const [status, body, expected] of [
    [200, { full_name: 'org/repo', permissions: { admin: true } }, 200],
    [200, { full_name: 'org/repo', permissions: { admin: false } }, 403],
    [200, {}, 502], [401, {}, 401], [404, {}, 404], [429, {}, 429], [500, {}, 502],
]) test(`repository registration checks GitHub ${status}/${expected} and persistence`, async () => {
    const { user, token } = await account();
    let calls = 0;
    globalThis.fetch = async (url, options) => {
        assert.equal(url, 'https://api.github.com/repos/org/repo');
        assert.equal(options.headers.Authorization, 'Bearer synthetic-token');
        calls++;
        return new Response(JSON.stringify(body), { status });
    };
    try {
        await request(app).post('/api/org/repositories').auth(token, { type: 'bearer' }).send({ repository: 'org/repo' }).expect(expected);
        assert.equal(calls, 1);
        assert.equal((await User.findById(user.id)).repositories.length, expected === 200 ? 1 : 0);
        if (expected === 200) {
            await request(app).post('/api/org/repositories').auth(token, { type: 'bearer' }).send({ repository: 'org/repo' }).expect(200);
            assert.equal((await User.findById(user.id)).repositories.length, 1);
        }
    } finally { globalThis.fetch = async url => { throw new Error(`Unexpected external request: ${url}`); }; }
});
for (const payload of [{}, { repository: '../bad' }, { repository: { $ne: null } }]) test(`repository validation rejects ${JSON.stringify(payload)}`, async () => {
    const { user, token } = await account();
    await request(app).post('/api/org/repositories').auth(token, { type: 'bearer' }).send(payload).expect(400);
    assert.equal((await User.findById(user.id)).repositories.length, 0);
});
test('contribution jobs preserve owner identity and hide results from another contributor', async () => {
    const alice = await account('contributor', 'alice');
    const bob = await account('contributor', 'bob');
    const response = await request(app).get('/api/contribution/me').auth(alice.token, { type: 'bearer' }).expect(202);
    const { default: Job } = await import('../models/BackgroundJob.js');
    const job = await Job.findById(response.body.job.id);
    assert.equal(job.owner, alice.user.id);
    assert.equal(job.payload.username, 'alice');
    await Job.updateOne({ _id: job.id }, { status: 'completed', result: { contributions: [] } });
    const result = await request(app).get(response.body.statusUrl).auth(alice.token, { type: 'bearer' }).expect(200);
    assert.deepEqual(result.body.job.result, { contributions: [] });
    await request(app).get(response.body.statusUrl).auth(bob.token, { type: 'bearer' }).expect(404);
    await request(app).get(response.body.statusUrl).expect(401);
});

test('indexed contributions are scoped, filtered, sorted, and empty for another organization', async () => {
    const first = await account('organization', 'first');
    const second = await account('organization', 'second');
    const { default: Contribution } = await import('../models/Contribution.js');
    await Contribution.create([
        { orgId: first.user.id, repoId: 'first/repo', contributionId: 'pr_1', contributorUsername: 'alice', mergedAt: new Date('2026-01-01') },
        { orgId: first.user.id, repoId: 'first/another', contributionId: 'pr_2', contributorUsername: 'bob', mergedAt: new Date('2026-02-01') },
    ]);
    const get = (token, query = {}) => request(app).get('/api/org/contributions/indexed').query(query).auth(token, { type: 'bearer' });
    const all = await get(first.token).expect(200);
    assert.deepEqual(all.body.contributions.map(c => c.contributionId), ['pr_2', 'pr_1']);
    assert.equal(all.body.count, 2);
    const filtered = await get(first.token, { contributor: 'alice', repoId: 'first/repo' }).expect(200);
    assert.equal(filtered.body.count, 1);
    const other = await get(second.token, { repoId: 'first/repo' }).expect(200);
    assert.deepEqual(other.body.contributions, []);
});
test('funding epochs are inaccessible and immutable to another organization', async () => {
    const first = await account('organization', 'first');
    const second = await account('organization', 'second');
    const created = await request(app).post('/api/org/funding-epochs').auth(first.token, { type: 'bearer' })
        .send({ name: 'Fixture epoch', startDate: '2030-01-01', endDate: '2030-02-01' }).expect(201);
    const path = `/api/org/funding-epochs/${created.body.epoch._id}`;
    await request(app).get(path).auth(first.token, { type: 'bearer' }).expect(200);
    for (const suffix of ['', '/scores']) await request(app).get(path + suffix).auth(second.token, { type: 'bearer' }).expect(404);
    await request(app).patch(path).auth(second.token, { type: 'bearer' }).send({ name: 'stolen' }).expect(404);
    for (const suffix of ['/activate', '/finalize']) await request(app).post(path + suffix).auth(second.token, { type: 'bearer' }).expect(404);
    const unchanged = await request(app).get(path).auth(first.token, { type: 'bearer' }).expect(200);
    assert.equal(unchanged.body.epoch.name, 'Fixture epoch');
});
test('expired JWT and incorrect signing key are rejected', async () => {
    const { default: jwt } = await import('jsonwebtoken');
    const { user } = await account('contributor', 'alice');
    for (const [secret, expiresIn] of [[process.env.JWT_SECRET, -1], ['incorrect-signing-key', 3600]]) {
        const token = jwt.sign({ id: user.id, github: user.github }, secret, { expiresIn, issuer: 'kinetic-backend', audience: 'kinetic-api' });
        await request(app).get('/api/auth/me').auth(token, { type: 'bearer' }).expect(401);
    }
});
test('session cookies alone do not authenticate JWT-protected API endpoints', async () => {
    const first = request.agent(app);
    const second = request.agent(app);
    await first.get('/api/auth/github').expect(302);
    oauth();
    await first.get('/api/auth/github/callback?code=valid').expect(302);
    await first.get('/api/auth/me').expect(401);
    await second.get('/api/auth/me').expect(401);
    await second.get('/api/auth/me').set('Cookie', 'kinetic.sid=invalid').expect(401);
});
test('missing OAuth code restarts authorization without creating a user', async () => {
    const response = await request(app).get('/api/auth/github/callback').expect(302);
    assert.match(response.headers.location, /^https:\/\/github.com\/login\/oauth\/authorize/);
    assert.equal(await User.countDocuments(), 0);
});
test('GitHub profile failure produces no user', async () => {
    nock('https://github.com').post('/login/oauth/access_token').reply(200, { access_token: 'synthetic-token' });
    nock('https://api.github.com').get('/user').query(true).reply(401, { message: 'Bad credentials' });
    await request(app).get('/api/auth/github/callback?code=valid').expect(500);
    assert.equal(await User.countDocuments(), 0);
});

test('registered repository owner can retrieve branches (regression: role projection)', async () => {
    const { user, token } = await account();
    user.repositories.push({ name: 'org/repo' });
    await user.save();
    globalThis.fetch = async url => {
        assert.equal(url, 'https://api.github.com/repos/org/repo/branches?per_page=100&page=1');
        return new Response(JSON.stringify([{ name: 'main' }]));
    };
    try {
        const response = await request(app).get('/api/org/repositories/org%2Frepo/branches').auth(token, { type: 'bearer' });
        assert.equal(response.status, 200);
        assert.deepEqual(response.body.branches, ['main']);
    } finally { globalThis.fetch = async url => { throw new Error(`Unexpected external request: ${url}`); }; }
});
test('returning OAuth user cannot elevate their persisted role through query input', async () => {
    await User.create({ githubId: '101', github: 'alice', role: 'contributor' });
    const agent = request.agent(app);
    await agent.get('/api/auth/github?role=organization').expect(302);
    oauth();
    await agent.get('/api/auth/github/callback?code=valid').expect(302);
    assert.equal((await User.findOne({ githubId: '101' })).role, 'contributor');
});

test('pool ownership prevents cross-organization deposits and status changes', async () => {
    const first = await account('organization', 'first');
    const second = await account('organization', 'second');
    const created = await request(app).post('/api/org/pools').auth(first.token, { type: 'bearer' }).send({ name: 'Fixture pool' }).expect(201);
    const path = `/api/org/pools/${created.body.pool.poolId}`;
    await request(app).post(path + '/deposit').auth(second.token, { type: 'bearer' }).send({ amount: 10 }).expect(400);
    await request(app).patch(path).auth(second.token, { type: 'bearer' }).send({ status: 'closed' }).expect(400);
    const { default: Pool } = await import('../models/FundingPool.js');
    const unchanged = await Pool.findOne({ poolId: created.body.pool.poolId });
    assert.equal(unchanged.totalDeposited, 0);
    assert.equal(unchanged.status, 'active');
});
for (const [method, suffix] of [['get', ''], ['post', '/approve'], ['post', '/cancel'], ['post', '/execute']]) {
    test(`payout ${suffix || 'read'} validates identifiers before external services`, async () => {
        const { token } = await account();
        await request(app)[method]('/api/org/payouts/invalid' + suffix).auth(token, { type: 'bearer' }).expect(400);
    });
}
test('unexpected fetch and HTTPS traffic is blocked', async () => {
    await assert.rejects(globalThis.fetch('https://api.github.com/unexpected'), /Unexpected external request/);
    const https = await import('node:https');
    await assert.rejects(new Promise((resolve, reject) => {
        https.get('https://api.github.com/unexpected', resolve).on('error', reject);
    }), /Disallowed net connect/);
});

test('raw TCP, TLS, UDP and native fetch cannot leave the test process', async () => {
    const net = await import('node:net');
    const tls = await import('node:tls');
    const dgram = await import('node:dgram');
    assert.throws(() => net.connect({ host: '203.0.113.1', port: 443 }), /isolation blocked/);
    assert.throws(() => net.connect({ host: '127.0.0.1', port: 27017 }), /isolation blocked/);
    assert.throws(() => tls.default.connect({ host: '203.0.113.1', port: 443 }), /isolation blocked/);
    const socket = dgram.createSocket('udp4');
    try { assert.throws(() => socket.send(Buffer.from('fixture'), 443, '203.0.113.1'), /isolation blocked/); }
    finally { socket.close(); }
    await assert.rejects(originalFetch('https://203.0.113.1'), /fetch failed|isolation blocked/);
});

for (const state of ['active', 'expired', 'deleted']) test(`OAuth session ${state} uses persisted expiry across requests`, async () => {
    const agent = request.agent(app);
    await agent.get('/api/auth/github?role=organization').expect(302);
    const sessions = mongoose.connection.collection('sessions');
    const stored = await sessions.findOne({});
    assert.equal(stored.session.role, 'organization');
    if (state === 'expired') await sessions.updateOne({ _id: stored._id }, { $set: { expiresAt: new Date(0) } });
    if (state === 'deleted') await sessions.deleteOne({ _id: stored._id });
    oauth();
    await agent.get('/api/auth/github/callback?code=valid').expect(302);
    const user = await User.findOne({ githubId: '101' });
    assert.equal(user.role, state === 'active' ? 'organization' : 'contributor');
    await agent.get('/api/auth/me').expect(401);
    await agent.get('/api/auth/me').expect(401);
});

test('wallet writes and key metadata are scoped to the authenticated contributor', async () => {
    const first = await account('contributor', 'alice');
    const second = await account('contributor', 'bob');
    const wallet = '0x1234567890abcdef';
    const response = await request(app).put('/api/auth/wallet').auth(first.token, { type: 'bearer' }).send({ wallet }).expect(200);
    assert.equal(response.body.record.wallet, wallet);
    assert.equal((await User.findById(first.user.id)).wallet, wallet);
    assert.equal((await User.findById(second.user.id)).wallet, null);
    const keys = await request(app).get('/api/auth/keys').auth(first.token, { type: 'bearer' }).expect(200);
    assert.deepEqual(keys.body.keys, []);
    assert.equal(keys.body.activeDid, null);
});
for (const path of ['/api/org/contributors', '/api/org/repositories/index']) test(`${path} queues work for the organization`, async () => {
    const { user, token } = await account();
    const response = await request(app)[path.endsWith('/index') ? 'post' : 'get'](path).auth(token, { type: 'bearer' }).expect(202);
    const { default: Job } = await import('../models/BackgroundJob.js');
    const job = await Job.findById(response.body.job.id);
    assert.equal(job.owner, user.id);
    assert.equal(job.payload.orgId, user.id);
});

test('DID resolution and signed revocation preserve real cryptographic authorization', async () => {
    const { default: nacl } = await import('tweetnacl');
    const { buildDIDFromPublicKey } = await import('../services/didService.js');
    const keys = nacl.sign.keyPair.fromSeed(new Uint8Array(32).fill(7));
    const publicKey = Buffer.from(keys.publicKey).toString('hex');
    const { didString, didDocument } = buildDIDFromPublicKey(publicKey);
    const { user, token } = await account('contributor', 'alice');
    user.did = didString;
    user.didDocument = didDocument;
    await user.save();
    const resolved = await request(app).get('/api/auth/did-resolve/self').auth(token, { type: 'bearer' }).expect(200);
    assert.equal(resolved.body.did, didString);
    const publicResult = await request(app).get('/api/auth/did/alice').expect(200);
    assert.equal(publicResult.body.mongoRecord.did, didString);
    const timestamp = Date.now();
    const message = `kinetic:key-management:revoke:${didString}:-:${timestamp}`;
    const signature = Buffer.from(nacl.sign.detached(Buffer.from(message), keys.secretKey)).toString('hex');
    await request(app).post('/api/auth/keys/revoke').auth(token, { type: 'bearer' }).send({ timestamp, signature }).expect(200);
    const revoked = await User.findById(user.id);
    assert.equal(revoked.did, undefined);
    assert.equal(revoked.identityKeyHistory[0].status, 'revoked');
});
test('organization can configure its registered repository and retrieve it', async () => {
    const { user, token } = await account();
    user.repositories.push({ name: 'org/repo' });
    await user.save();
    globalThis.fetch = async url => {
        assert.equal(url, 'https://api.github.com/repos/org/repo');
        return new Response(JSON.stringify({ full_name: 'org/repo', permissions: { admin: true } }));
    };
    try {
        await request(app).put('/api/org/repositories/org%2Frepo/branches').auth(token, { type: 'bearer' }).send({ targetBranches: ['release'] }).expect(200);
        await request(app).put('/api/org/repositories/org%2Frepo/config').auth(token, { type: 'bearer' }).send({ bountyPool: 42 }).expect(200);
        const result = await request(app).get('/api/org/info').auth(token, { type: 'bearer' }).expect(200);
        assert.deepEqual(result.body.repositories[0].targetBranches, ['release']);
        assert.equal(result.body.repositories[0].bountyPool, 42);
        const stored = await User.findById(user.id);
        assert.equal(stored.repositories[0].bountyPool, 42);
    } finally { globalThis.fetch = async url => { throw new Error(`Unexpected external request: ${url}`); }; }
});
test('organization can deposit, list and pause its own funding pool', async () => {
    const { user, token } = await account();
    const created = await request(app).post('/api/org/pools').auth(token, { type: 'bearer' }).send({ name: 'Active pool' }).expect(201);
    const path = `/api/org/pools/${created.body.pool.poolId}`;
    await request(app).post(path + '/deposit').auth(token, { type: 'bearer' }).send({ amount: 25 }).expect(200);
    await request(app).patch(path).auth(token, { type: 'bearer' }).send({ status: 'paused' }).expect(200);
    await request(app).get('/api/org/pools').auth(token, { type: 'bearer' }).expect(200);
    const { default: Pool } = await import('../models/FundingPool.js');
    const stored = await Pool.findOne({ orgId: user.id });
    assert.equal(stored.availableBalance, 25);
    assert.equal(stored.status, 'paused');
    assert.equal(stored.ledger.length, 3);
});

test('payout lifecycle reads, approves and executes through the external Flow boundary', async () => {
    const { token } = await account();
    const get = await request(app).get('/api/org/payouts/1').auth(token, { type: 'bearer' }).expect(200);
    assert.equal(get.body.payoutId, '1');
    const approved = await request(app).post('/api/org/payouts/1/approve').auth(token, { type: 'bearer' }).expect(200);
    assert.equal(approved.body.approvalCount, 1);
    const executed = await request(app).post('/api/org/payouts/1/execute').auth(token, { type: 'bearer' }).expect(200);
    assert.equal(executed.body.executed, true);
});
test('payout cancellation refreshes the sealed external state', async () => {
    const { token } = await account();
    const result = await request(app).post('/api/org/payouts/1/cancel').auth(token, { type: 'bearer' }).expect(200);
    assert.equal(result.body.cancelled, true);
});
test('treasury response reconciles mocked chain values and pagination', async () => {
    const { token } = await account();
    const result = await request(app).get('/api/org/treasury/accounting?limit=1').auth(token, { type: 'bearer' }).expect(200);
    assert.equal(result.body.summary.availableBalance, '9.00000000');
    assert.equal(result.body.payouts.length, 1);
    assert.equal(result.body.pagination.nextCursor, null);
});

test('DID registration and signed rotation persist public identity through IPFS boundary', async () => {
    const { default: nacl } = await import('tweetnacl');
    const { buildDIDFromPublicKey } = await import('../services/didService.js');
    const first = nacl.sign.keyPair.fromSeed(new Uint8Array(32).fill(8));
    const next = nacl.sign.keyPair.fromSeed(new Uint8Array(32).fill(9));
    const hex = bytes => Buffer.from(bytes).toString('hex');
    const sign = (message, keys) => hex(nacl.sign.detached(Buffer.from(message), keys.secretKey));
    const { user, token } = await account('contributor', 'alice');
    const message = 'Register contributor-controlled identity';
    const registered = await request(app).post('/api/auth/register-did').auth(token, { type: 'bearer' })
        .send({ publicKey: hex(first.publicKey), signature: sign(message, first), message }).expect(200);
    const stored = await User.findById(user.id);
    assert.equal(stored.did, buildDIDFromPublicKey(first.publicKey).didString);
    assert.match(stored.ipfsCID, /^b/);
    const nextDid = buildDIDFromPublicKey(next.publicKey).didString;
    const timestamp = Date.now();
    const challenge = `kinetic:key-management:rotate:${stored.did}:${nextDid}:${timestamp}`;
    await request(app).put('/api/auth/keys/rotate').auth(token, { type: 'bearer' })
        .send({ publicKey: hex(next.publicKey), timestamp, signature: sign(challenge, first), newKeySignature: sign(challenge, next) }).expect(200);
    const rotated = await User.findById(user.id);
    assert.equal(rotated.did, nextDid);
    assert.deepEqual(rotated.identityKeyHistory.map(key => key.status), ['rotated', 'active']);
});

test('funding epoch owner can update, list, activate, inspect scores and finalize', async () => {
    const { token } = await account();
    const created = await request(app).post('/api/org/funding-epochs').auth(token, { type: 'bearer' }).send({ name: 'Cycle', startDate: '2020-01-01', endDate: '2020-02-01' }).expect(201);
    const path = '/api/org/funding-epochs/' + created.body.epoch._id;
    await request(app).patch(path).auth(token, { type: 'bearer' }).send({ name: 'Updated cycle' }).expect(200);
    const listed = await request(app).get('/api/org/funding-epochs').auth(token, { type: 'bearer' }).expect(200);
    assert.equal(listed.body.epochs[0].name, 'Updated cycle');
    await request(app).post(path + '/activate').auth(token, { type: 'bearer' }).expect(200);
    const scores = await request(app).get(path + '/scores').auth(token, { type: 'bearer' }).expect(200);
    assert.deepEqual(scores.body.scores, []);
    await request(app).post(path + '/finalize').auth(token, { type: 'bearer' }).expect(200);
    const { default: Epoch } = await import('../models/FundingEpoch.js');
    assert.equal((await Epoch.findById(created.body.epoch._id)).status, 'FINALIZED');
});
test('credential issue persists signed claim and public verification validates it', async () => {
    const { default: nacl } = await import('tweetnacl');
    const { buildDIDFromPublicKey } = await import('../services/didService.js');
    const { hashEvidence } = await import('../services/contributionEvidenceService.js');
    const { buildContributionCredentialClaim, signContributionCredential } = await import('../services/verifiableCredentialService.js');
    const keys = nacl.sign.keyPair.fromSeed(new Uint8Array(32).fill(10));
    const { user, token } = await account('contributor', 'alice');
    user.did = buildDIDFromPublicKey(keys.publicKey).didString;
    await user.save();
    const contribution = { contributionId: 'pr_1', repoId: 'org/repo', type: 'pull_request' };
    const payload = { schemaVersion: 1, repository: 'org/repo', merged: true };
    const evidence = { payload, evidenceHash: hashEvidence(payload), schemaVersion: 1 };
    const issuanceDate = '2026-01-01T00:00:00.000Z';
    const unsignedCredential = buildContributionCredentialClaim({ contributor: { did: user.did, github: user.github, githubId: user.githubId }, contribution, evidence, issuanceDate });
    const signed = signContributionCredential({ unsignedCredential, secretKey: keys.secretKey });
    const response = await request(app).post('/api/contribution/credentials/issue').auth(token, { type: 'bearer' })
        .send({ contribution, evidence, issuanceDate, signature: signed.proof.proofValue }).expect(201);
    const { default: Credential } = await import('../models/VerifiableCredential.js');
    assert.equal(await Credential.countDocuments(), 1);
    const verified = await request(app).post('/api/contribution/credentials/verify').send({ credential: response.body.credential }).expect(200);
    assert.equal(verified.body.verified, true);
});
test('payout proposal starts an owned scoring job and legacy execution returns migration guidance', async () => {
    const { user, token } = await account();
    user.repositories.push({ name: 'org/repo' });
    await user.save();
    const proposed = await request(app).post('/api/org/payout/propose').auth(token, { type: 'bearer' }).send({}).expect(202);
    const { default: Job } = await import('../models/BackgroundJob.js');
    assert.equal((await Job.findById(proposed.body.job.id)).owner, user.id);
    const legacy = await request(app).post('/api/org/payout/execute').auth(token, { type: 'bearer' }).expect(400);
    assert.match(legacy.body.error, /no longer/);
});
