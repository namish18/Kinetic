import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { after, before, beforeEach, describe, it } from 'node:test';
import express from 'express';
import mongoose from 'mongoose';
import { MongoMemoryServer } from 'mongodb-memory-server';
import BackgroundJob from '../models/BackgroundJob.js';
import jobRoutes from '../routes/jobs.js';
import contributionRoutes from '../routes/contribution.js';
import { issueToken } from '../middleware/auth.js';
import { enqueueJob, runNextJob, MAX_ATTEMPTS } from '../services/backgroundJobs.js';

const logger = { error() {} };

describe('MongoDB background jobs', () => {
    let mongo;
    let clock;
    const workerOptions = { now: () => clock, logger };

    before(async () => {
        const uri = process.env.TEST_MONGO_URI;
        if (!uri) mongo = await MongoMemoryServer.create({ instance: { args: ['--nounixsocket'] } });
        const dbName = 'kinetic_jobs_test_' + randomBytes(8).toString('hex');
        await mongoose.connect(uri || mongo.getUri(), { dbName });
        await BackgroundJob.init();
    });

    after(async () => {
        if (mongoose.connection.readyState === 1) await mongoose.connection.dropDatabase();
        await mongoose.disconnect();
        await mongo?.stop();
    });

    beforeEach(async () => {
        await BackgroundJob.deleteMany({});
        clock = new Date(Date.now() + 1000);
    });

    it('deduplicates concurrent enqueues and allows only one worker claim', async () => {
        const jobs = await Promise.all(Array.from({ length: 5 }, () => enqueueJob('score', null, { username: 'octocat' })));
        assert.equal(new Set(jobs.map(job => job._id)).size, 1);
        const [{ _id }] = jobs;
        let executions = 0;
        const handlers = { score: async () => ({ score: ++executions }) };
        await Promise.all(Array.from({ length: 5 }, () => runNextJob(handlers, workerOptions)));
        const job = await BackgroundJob.findById(_id).lean();
        assert.equal(job.status, 'succeeded');
        assert.deepEqual(job.result, { score: 1 });
        assert.equal(executions, 1);
        assert.notEqual((await enqueueJob('score', null, { username: 'octocat' }))._id, _id);
    });

    it('backs off after failure and succeeds on retry', async () => {
        const { _id } = await enqueueJob('score', null, { username: 'octocat' });
        let attempts = 0;
        const handlers = { score: async () => {
            if (++attempts === 1) throw new Error('temporary outage');
            return { score: 42 };
        } };
        assert.equal(await runNextJob(handlers, workerOptions), true);
        assert.equal(await runNextJob(handlers, workerOptions), false);
        let job = await BackgroundJob.findById(_id).lean();
        assert.equal(job.status, 'queued');
        assert.equal(job.attempts, 1);
        clock = job.availableAt;
        assert.equal(await runNextJob(handlers, workerOptions), true);
        job = await BackgroundJob.findById(_id).lean();
        assert.equal(job.status, 'succeeded');
        assert.equal(job.error, undefined);
        assert.equal(job.attempts, 2);
    });

    it('records terminal failure and recovers an expired claim', async () => {
        const { _id } = await enqueueJob('score', null, {});
        await BackgroundJob.updateOne({ _id }, {
            status: 'running', claim: 'lost-worker', leaseUntil: new Date(+clock + 1), attempts: 1,
        });
        const handlers = { score: async () => { throw new Error('provider unavailable'); } };
        assert.equal(await runNextJob(handlers, workerOptions), false);
        clock = new Date(+clock + 1);
        for (let attempt = 2; attempt <= MAX_ATTEMPTS; attempt++) {
            assert.equal(await runNextJob(handlers, workerOptions), true);
            const job = await BackgroundJob.findById(_id).lean();
            assert.equal(job.attempts, attempt);
            if (job.status === 'queued') clock = job.availableAt;
        }
        const job = await BackgroundJob.findById(_id).lean();
        assert.equal(job.status, 'failed');
        assert.equal(job.active, false);
        assert.equal(job.payload, undefined);
        assert.equal(await runNextJob(handlers, workerOptions), false);
    });

    it('returns an accepted job before scoring and serves its result after a worker runs', async () => {
        const app = express().use('/api/contribution', contributionRoutes).use('/api/jobs', jobRoutes);
        const server = app.listen(0, '127.0.0.1');
        try {
            await new Promise(resolve => server.once('listening', resolve));
            const base = 'http://127.0.0.1:' + server.address().port;
            const accepted = await fetch(base + '/api/contribution/score/octocat');
            assert.equal(accepted.status, 202);
            const location = accepted.headers.get('Location');
            const { job } = await accepted.json();
            assert.equal(location, '/api/jobs/' + job.id);
            assert.equal(job.status, 'queued');

            const queued = await fetch(base + location).then(response => response.json());
            assert.equal(queued.job.status, 'queued');
            await runNextJob({ score: async ({ username }) => ({ username, finalScore: 42 }) }, workerOptions);
            const complete = await fetch(base + location).then(response => response.json());
            assert.equal(complete.job.status, 'succeeded');
            assert.deepEqual(complete.job.result, { username: 'octocat', finalScore: 42 });
        } finally {
            await new Promise(resolve => server.close(resolve));
        }
    });

    it('limits private job status to its owner and omits queue internals', async () => {
        process.env.JWT_SECRET ||= randomBytes(32).toString('hex');
        const owner = new mongoose.Types.ObjectId().toString();
        const { _id } = await enqueueJob('orgIndex', owner, { orgId: owner });
        const app = express().use('/api/jobs', jobRoutes);
        const server = app.listen(0, '127.0.0.1');
        try {
            await new Promise(resolve => server.once('listening', resolve));
            const url = 'http://127.0.0.1:' + server.address().port + '/api/jobs/' + _id;
            const fetchAs = id => fetch(url, {
                headers: { Authorization: 'Bearer ' + issueToken({ id, github: 'tester' }) },
            });
            assert.equal((await fetch(url)).status, 401);
            assert.equal((await fetchAs(new mongoose.Types.ObjectId().toString())).status, 404);
            const response = await fetchAs(owner);
            assert.equal(response.status, 200);
            assert.deepEqual(await response.json(), {
                success: true, job: { id: _id, type: 'orgIndex', status: 'queued', attempts: 0 },
            });
        } finally {
            await new Promise(resolve => server.close(resolve));
        }
    });
});
