import { createHash, randomUUID } from 'node:crypto';
import BackgroundJob from '../models/BackgroundJob.js';

export const MAX_ATTEMPTS = 3;
const LEASE_MS = 60_000;
const RETENTION_MS = 24 * 60 * 60 * 1000;

export async function enqueueJob(type, owner, payload, identity = payload) {
    await BackgroundJob.init();
    const key = createHash('sha256').update(JSON.stringify([type, owner, identity])).digest('hex');
    const filter = { key, active: true };
    const job = { _id: randomUUID(), key, type, owner, payload, availableAt: new Date() };
    for (let retry = 0; ; retry++) {
        try {
            return await BackgroundJob.findOneAndUpdate(filter, { $setOnInsert: job }, {
                upsert: true, new: true, setDefaultsOnInsert: true,
            }).lean();
        } catch (error) {
            if (error.code !== 11000 || retry >= 2) throw error;
        }
    }
}

export function jobStatus(job) {
    const { _id: id, type, status, attempts, result, error } = job;
    return { id, type, status, attempts, result, error };
}

export function acceptJob(res, job) {
    const statusUrl = '/api/jobs/' + job._id;
    return res.status(202).set('Location', statusUrl).set('Retry-After', '2').set('Cache-Control', 'no-store')
        .json({ success: true, job: jobStatus(job), statusUrl });
}

export async function runNextJob(handlers, { now = () => new Date(), logger = console } = {}) {
    const started = now();
    await BackgroundJob.updateMany({
        status: 'running', leaseUntil: { $lte: started }, attempts: { $gte: MAX_ATTEMPTS },
    }, {
        $set: { active: false, status: 'failed', error: 'Worker lease expired', expiresAt: new Date(+started + RETENTION_MS) },
        $unset: { claim: 1, leaseUntil: 1, payload: 1 },
    });
    const claim = randomUUID();
    const job = await BackgroundJob.findOneAndUpdate({
        active: true,
        attempts: { $lt: MAX_ATTEMPTS },
        $or: [
            { status: 'queued', availableAt: { $lte: started } },
            { status: 'running', leaseUntil: { $lte: started } },
        ],
    }, {
        $set: { status: 'running', claim, leaseUntil: new Date(+started + LEASE_MS) },
        $inc: { attempts: 1 },
    }, { new: true, sort: { availableAt: 1, _id: 1 } }).lean();
    if (!job) return false;

    const held = { _id: job._id, claim, status: 'running' };
    const liveClaim = () => ({ ...held, leaseUntil: { $gt: now() } });
    const heartbeat = setInterval(() => {
        const time = now();
        BackgroundJob.updateOne({ ...held, leaseUntil: { $gt: time } },
            { $set: { leaseUntil: new Date(+time + LEASE_MS) } })
            .catch(() => logger.error('[background-jobs] lease renewal failed'));
    }, LEASE_MS / 3);
    heartbeat.unref?.();
    const finish = () => ({ active: false, expiresAt: new Date(+now() + RETENTION_MS) });
    try {
        let result;
        let failure;
        try {
            if (!Object.hasOwn(handlers, job.type)) throw new Error('Unknown job type');
            result = await handlers[job.type](job.payload);
        } catch (error) {
            failure = error;
        }

        if (!failure) {
            await BackgroundJob.updateOne(liveClaim(), {
                $set: { ...finish(), status: 'succeeded', result },
                $unset: { claim: 1, leaseUntil: 1, payload: 1, error: 1 },
            });
        } else {
            const terminal = failure.retryable === false || job.attempts >= MAX_ATTEMPTS;
            const status = terminal ? 'failed' : 'queued';
            logger.error('[background-jobs] handler failed', { type: job.type, id: job._id, status });
            await BackgroundJob.updateOne(liveClaim(), {
                $set: {
                    status,
                    error: terminal ? 'Background operation failed' : 'Background operation will retry',
                    ...(terminal ? finish() : { availableAt: new Date(+now() + 1000 * 2 ** job.attempts) }),
                },
                $unset: { claim: 1, leaseUntil: 1, ...(terminal && { payload: 1 }) },
            });
        }
        return true;
    } finally {
        clearInterval(heartbeat);
    }
}

export function startBackgroundWorker(handlers, { logger = console, pollMs = 1000 } = {}) {
    let stopped = false;
    let timer;
    let running;
    const tick = () => {
        if (stopped) return;
        running = runNextJob(handlers, { logger })
            .catch(() => logger.error('[background-jobs] queue poll failed'))
            .finally(() => {
                if (!stopped) {
                    timer = setTimeout(tick, pollMs);
                    timer.unref?.();
                }
            });
    };
    tick();
    return async () => {
        stopped = true;
        clearTimeout(timer);
        await running;
    };
}
