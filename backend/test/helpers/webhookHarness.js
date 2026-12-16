import assert from 'node:assert/strict';
import express from 'express';
import mongoose from 'mongoose';
import request from 'supertest';
import { MongoMemoryServer } from 'mongodb-memory-server';
import { createWebhookRouter } from '../../routes/webhook.js';
import { checkProofOfBuild } from '../../services/proofOfBuild.js';
import { apiErrorHandler, logger, requestLogger } from '../../services/logger.js';
import User from '../../models/User.js';
import WebhookDelivery from '../../models/WebhookDelivery.js';
import WebhookPRClaim from '../../models/WebhookPRClaim.js';
import Contribution from '../../models/Contribution.js';
import ContributionEvent from '../../models/ContributionEvent.js';
import ContributionScore from '../../models/ContributionScore.js';
import ContributionEvidence from '../../models/ContributionEvidence.js';
import Payout from '../../models/Payout.js';
import { DELIVERY, LOGIN, REPO, SECRET, WALLET, mergedPullRequest, sign, workflowRun } from '../fixtures/webhook.js';

const businessModels = [User, Contribution, ContributionEvent, ContributionScore, ContributionEvidence, Payout];
const models = [...businessModels, WebhookDelivery, WebhookPRClaim];
let mongo;

export async function startDatabase() {
    // Provision the binary during dependency setup, never via a network call in a test.
    // Deliberately ignore MONGODB_URI / TEST_MONGO_URI: only this private instance is used.
    const previous = process.env.MONGOMS_RUNTIME_DOWNLOAD;
    process.env.MONGOMS_RUNTIME_DOWNLOAD = 'false';
    try {
        mongo = await MongoMemoryServer.create({ instance: { ip: '127.0.0.1', args: ['--nounixsocket'] } });
        await mongoose.connect(mongo.getUri(), { dbName: 'kinetic_webhook_test', monitorCommands: true });
        await Promise.all(models.map(model => model.init()));
    } finally {
        if (previous === undefined) delete process.env.MONGOMS_RUNTIME_DOWNLOAD;
        else process.env.MONGOMS_RUNTIME_DOWNLOAD = previous;
    }
}

export async function stopDatabase() {
    await mongoose.disconnect();
    await mongo?.stop();
}

export function deferred() {
    let resolve;
    const promise = new Promise(done => { resolve = done; });
    return { promise, resolve };
}

export async function createHarness(t, { reputation = 100, wallet = WALLET } = {}) {
    // Test-only cleanup bypasses the evidence model's intentional immutability hooks.
    await Promise.all(models.map(model => model.collection.deleteMany({})));
    const organization = await User.create({
        githubId: '1350', github: 'kinetic-fixtures', role: 'organization',
        repositories: [{ name: REPO, targetBranches: ['main'] }],
    });
    const contributor = await User.create({ githubId: '1351', github: LOGIN, reputation, wallet });
    const previous = { GITHUB_WEBHOOK_SECRET: process.env.GITHUB_WEBHOOK_SECRET, GITHUB_PAT: process.env.GITHUB_PAT };
    process.env.GITHUB_WEBHOOK_SECRET = SECRET;
    process.env.GITHUB_PAT = 'kinetic-webhook-fixture-token';
    t.after(() => {
        for (const [key, value] of Object.entries(previous)) {
            if (value === undefined) delete process.env[key];
            else process.env[key] = value;
        }
    });
    for (const level of ['info', 'warn', 'error']) t.mock.method(logger, level, () => {});

    const writes = [];
    const collections = new Set(businessModels.map(model => model.collection.name));
    const onCommand = ({ commandName, command }) => {
        if (['insert', 'update', 'delete', 'findAndModify'].includes(commandName) && collections.has(command[commandName])) {
            writes.push({ commandName, command });
        }
    };
    const client = mongoose.connection.getClient();
    client.on('commandStarted', onCommand);
    t.after(() => client.off('commandStarted', onCommand));

    // Observe the actual asynchronous finish writes; await them without sleeps or polling.
    const pending = [];
    const updateOne = WebhookDelivery.updateOne;
    t.mock.method(WebhookDelivery, 'updateOne', function (...args) {
        const operation = updateOne.apply(this, args).exec();
        pending.push(operation);
        return operation;
    });
    t.after(async () => { await Promise.allSettled(pending); });

    const runs = [workflowRun()];
    const unexpectedRequests = [];
    const github = t.mock.method(globalThis, 'fetch', async input => {
        const url = new URL(input);
        const actionsRuns = url.pathname.match(/^\/repos\/([^/]+\/[^/]+)\/actions\/runs(?:\/(\d+))?$/);
        let body;
        if (url.origin === 'https://api.github.com' && actionsRuns && !actionsRuns[2]) {
            const matching = runs.filter(run => run.head_sha === url.searchParams.get('head_sha'));
            body = { total_count: matching.length, workflow_runs: matching };
        } else if (url.origin === 'https://api.github.com' && actionsRuns?.[2]) {
            body = runs.find(run => String(run.id) === actionsRuns[2]);
        }
        if (!body) {
            unexpectedRequests.push(String(input));
            throw new Error(`Unexpected external request: ${url.origin}${url.pathname}`);
        }
        return new Response(JSON.stringify(body), { headers: { 'Content-Type': 'application/json' } });
    });
    t.after(() => assert.deepEqual(unexpectedRequests, [], 'all external requests must use fixture endpoints'));

    const proposals = [];
    const verifyProof = t.mock.fn(checkProofOfBuild);
    const getReputation = t.mock.fn(async () => ({ reputation: 100, evidence: { acceptedPRs: 2 } }));
    const submitPayout = t.mock.fn(async (address, amount) => {
        const transactionId = String(proposals.length + 1).padStart(64, '0');
        proposals.push({ address, amount, transactionId });
        return { success: true, transactionId };
    });
    const users = { findOne: t.mock.fn(filter => User.findOne(filter)) };

    // Mirror server.js's webhook-relevant stack without importing its DB startup,
    // OAuth, Helia, background workers or process signal handlers.
    const app = express();
    app.use('/api', requestLogger);
    app.use(express.json({ verify: (req, _res, buffer) => { req.rawBody = buffer; } }));
    app.use(express.urlencoded({ extended: true }));
    app.use('/api/webhook', createWebhookRouter({ users, verifyProof, getReputation, submitPayout }));
    app.use(apiErrorHandler);

    async function send({ payload = mergedPullRequest(), raw = JSON.stringify(payload),
        signature = sign(Buffer.from(raw)), delivery = DELIVERY, event = 'pull_request',
        contentType = 'application/json' } = {}) {
        let req = request(app).post('/api/webhook/github').set('Content-Type', contentType);
        if (signature !== null) req = req.set('X-Hub-Signature-256', signature);
        if (delivery !== null) req = req.set('X-GitHub-Delivery', delivery);
        if (event !== null) req = req.set('X-GitHub-Event', event);
        const response = await req.send(raw);
        await Promise.all(pending);
        return response;
    }

    async function snapshot() {
        const records = await Promise.all(businessModels.map(model => model.find().sort({ _id: 1 }).lean()));
        return JSON.parse(JSON.stringify(records));
    }
    const initial = await snapshot();

    async function assertNoBusinessEffects({ processing = false } = {}) {
        assert.deepEqual(await snapshot(), initial, 'business records must remain unchanged');
        assert.equal(writes.length, 0, 'no database business writes, including no-op updates');
        assert.equal(submitPayout.mock.callCount(), 0, 'no Flow proposal/transaction invocation');
        assert.equal(proposals.length, 0);
        assert.equal(getReputation.mock.callCount(), 0, 'no reputation recalculation');
        if (!processing) {
            assert.equal(users.findOne.mock.callCount(), 0, 'handler must not query users');
            assert.equal(verifyProof.mock.callCount(), 0);
            assert.equal(github.mock.callCount(), 0);
        }
    }

    return { send, snapshot, assertNoBusinessEffects, initial, writes, proposals, runs, github,
        users, verifyProof, getReputation, submitPayout, organization, contributor, pending,
        contributionCount: () => Contribution.countDocuments({ orgId: String(organization._id), repoId: REPO }),
        claimCount: () => WebhookPRClaim.countDocuments(),
        claims: () => WebhookPRClaim.find().sort({ _id: 1 }).lean() };
}

export { Contribution, Payout, User, WebhookDelivery, WebhookPRClaim };
