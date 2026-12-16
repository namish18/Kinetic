import assert from 'node:assert/strict';
import { createHmac, randomUUID } from 'node:crypto';
import { Writable } from 'node:stream';
import { test } from 'node:test';
import express from 'express';
import request from 'supertest';
import { apiErrorHandler, createLogger, logger, requestLogger, withLogContext } from '../services/logger.js';
import { createWebhookRouter } from '../routes/webhook.js';
import WebhookDelivery from '../models/WebhookDelivery.js';
import { startRepositorySyncScheduler } from '../services/repositorySyncScheduler.js';

function capture() {
    let output = '';
    const destination = new Writable({
        write(chunk, _encoding, done) {
            output += chunk.toString();
            done();
        }
    });
    return {
        log: createLogger({ destination, level: 'info' }),
        text: () => output,
        records: () => output.trim().split('\n').filter(Boolean).map(line => JSON.parse(line)),
    };
}

function captureApplicationLogs(t) {
    const logs = capture();
    for (const level of ['debug', 'info', 'warn', 'error']) {
        t.mock.method(logger, level, logs.log[level]);
    }
    return logs;
}

test('emits JSON severity and discards credentials, objects and invalid identifiers', t => {
    const logs = capture();
    const jobId = randomUUID();
    const credential = 'private-credential-sentinel';
    const flowKey = 'a'.repeat(64);
    const previous = process.env.FLOW_PRIVATE_KEY;
    process.env.FLOW_PRIVATE_KEY = '0x' + flowKey;
    t.after(() => {
        if (previous === undefined) delete process.env.FLOW_PRIVATE_KEY;
        else process.env.FLOW_PRIVATE_KEY = previous;
    });
    const fields = {
        token: credential,
        headers: { cookie: credential, authorization: 'Bearer ' + credential },
        error: new Error(credential),
        transactionId: flowKey,
        durationMs: Infinity,
        score: 0,
    };
    fields.body = fields;
    withLogContext({ jobId, requestId: credential }, () => {
        logs.log.debug('test.filtered');
        logs.log.warn('test.redacted', fields);
    });
    const [entry] = logs.records();
    assert.equal(logs.records().length, 1);
    assert.equal(entry.level, 'warn');
    assert.equal(entry.event, 'test.redacted');
    assert.equal(entry.jobId, jobId);
    assert.equal(entry.score, 0);
    assert.equal(entry.transactionId, undefined);
    assert.equal(entry.requestId, undefined);
    assert.ok(Number.isFinite(Date.parse(entry.time)));
    assert.doesNotMatch(logs.text(), /private-credential-sentinel|authorization|headers|cookie/);
    assert.ok(!logs.text().includes(flowKey));
});

test('HTTP logs use server-issued IDs and omit request URLs and headers', async t => {
    const logs = captureApplicationLogs(t);
    const app = express().use('/api', requestLogger);
    app.get('/api/status/:status', (req, res) => res.sendStatus(Number(req.params.status)));
    const results = await Promise.all([200, 401, 500].map(status =>
        request(app).get('/api/status/' + status + '?token=PRIVATE_URL_SENTINEL')
            .set('Authorization', 'Bearer PRIVATE_HEADER_SENTINEL')
            .set('X-Request-Id', 'ATTACKER_CHOSEN_ID')
            .expect(status)
    ));
    const ids = results.map(result => result.headers['x-request-id']);
    assert.equal(new Set(ids).size, 3);
    for (const [index, severity] of ['info', 'warn', 'error'].entries()) {
        const event = logs.records().find(entry => entry.requestId === ids[index]);
        assert.equal(event.level, severity);
        assert.equal(event.event, 'http.request.completed');
    }
    assert.doesNotMatch(logs.text(), /PRIVATE_|ATTACKER_CHOSEN_ID/);
});

test('signed webhook logs correlate receipt, scoring, and the payout proposal', async t => {
    const logs = captureApplicationLogs(t);
    const previous = process.env.GITHUB_WEBHOOK_SECRET;
    const secret = 'WEBHOOK_SECRET_SENTINEL';
    process.env.GITHUB_WEBHOOK_SECRET = secret;
    t.after(() => {
        if (previous === undefined) delete process.env.GITHUB_WEBHOOK_SECRET;
        else process.env.GITHUB_WEBHOOK_SECRET = previous;
    });
    t.mock.method(WebhookDelivery, 'create', async () => ({}));
    t.mock.method(WebhookDelivery, 'updateOne', async () => ({}));
    const repo = 'private-org/private-repo';
    const organization = { _id: 'logger-org', repositories: [{ name: repo, targetBranches: ['main'] }] };
    const wallet = '0x0123456789abcdef';
    const transactionId = 'b'.repeat(64);
    const logicalClaims = {
        acquire: async () => ({ kind: 'acquired', claim: { _id: 'logger-claim', ownerToken: 'logger-owner', status: 'processing', stage: 'pre_submission' } }),
        assertOwner: async () => {},
        markEffectsStarted: async claim => ({ ...claim, stage: 'effects_started' }),
        markSubmitting: async claim => ({ ...claim, stage: 'submitting' }),
        markProcessed: async claim => ({ ...claim, status: 'processed', stage: 'complete' }),
        startHeartbeat: () => () => {},
    };
    const app = express().use('/api', requestLogger);
    app.use(express.json({ verify: (req, _res, buffer) => { req.rawBody = buffer; } }));
    app.use('/api/webhook', createWebhookRouter({
        users: { findOne: async filter => filter.role ? organization : { wallet, reputation: 100 } },
        verifyProof: async () => ({ status: 'verified' }),
        submitPayout: async () => ({ success: true, transactionId }),
        logicalClaims,
    }));
    const payload = JSON.stringify({
        action: 'closed',
        repository: { full_name: repo },
        pull_request: {
            number: 7, merged: true, base: { ref: 'main' }, user: { login: 'PRIVATE_USER_SENTINEL' },
            additions: 300, deletions: 40, changed_files: 9, commits: 5, review_comments: 4, labels: [],
        },
    });
    const deliveryId = randomUUID();
    const response = await request(app).post('/api/webhook/github')
        .set('Content-Type', 'application/json')
        .set('X-GitHub-Event', 'pull_request')
        .set('X-GitHub-Delivery', deliveryId)
        .set('X-Hub-Signature-256', 'sha256=' + createHmac('sha256', secret).update(payload).digest('hex'))
        .send(payload).expect(200);
    const events = logs.records();
    const intake = events.find(entry => entry.event === 'webhook.pull_request.merged');
    const score = events.find(entry => entry.event === 'webhook.scoring.completed');
    const payout = events.find(entry => entry.event === 'webhook.payout.proposed');
    assert.equal(payout.transactionId, transactionId);
    assert.ok(score.score > 0);
    for (const event of [intake, score, payout]) {
        assert.equal(event.requestId, response.headers['x-request-id']);
        assert.equal(event.deliveryId, deliveryId);
        assert.equal(event.prNumber, 7);
    }
    assert.ok(events.indexOf(intake) < events.indexOf(score));
    assert.ok(events.indexOf(score) < events.indexOf(payout));
    for (const sensitive of [repo, wallet, secret, 'PRIVATE_USER_SENTINEL']) {
        assert.ok(!logs.text().includes(sensitive));
    }
});

test('scheduled indexing correlates start and finish under a job ID', async () => {
    const logs = capture();
    let resolveCompletion;
    const completion = new Promise(resolve => { resolveCompletion = resolve; });
    const stop = startRepositorySyncScheduler({
        sync: async () => ({ repositoryCount: 2 }),
        setIntervalFn: () => 1,
        clearIntervalFn: () => {},
        logger: {
            info(event, fields) {
                logs.log.info(event, fields);
                if (event === 'repository_sync.completed') resolveCompletion();
            },
        },
    });
    try {
        await completion;
        const [start, finish] = logs.records();
        assert.equal(start.event, 'repository_sync.started');
        assert.equal(finish.event, 'repository_sync.completed');
        assert.ok(start.jobId);
        assert.equal(start.jobId, finish.jobId);
        assert.equal(finish.repositoryCount, 2);
    } finally {
        stop();
    }
});


test('malformed API bodies produce a sanitized error and completion log', async t => {
    const logs = captureApplicationLogs(t);
    const app = express().use('/api', requestLogger).use(express.json());
    app.post('/api/payload', (_req, res) => res.sendStatus(204));
    app.use(apiErrorHandler);
    const response = await request(app).post('/api/payload')
        .set('Content-Type', 'application/json')
        .send('{broken: "BODY_SECRET_SENTINEL"}')
        .expect(400);
    assert.equal(response.text, 'Bad Request');
    assert.equal(logs.records()[0].statusCode, 400);
    assert.equal(logs.records()[0].requestId, response.headers['x-request-id']);
    assert.doesNotMatch(logs.text(), /BODY_SECRET_SENTINEL/);
});
