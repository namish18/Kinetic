import { test } from 'node:test';
import assert from 'node:assert/strict';
import { syncRegisteredRepositories } from '../services/repositorySyncService.js';
import {
    DEFAULT_REPOSITORY_SYNC_INTERVAL_MS,
    repositorySyncInterval,
    startRepositorySyncScheduler
} from '../services/repositorySyncScheduler.js';

function userModel(organizations) {
    return {
        find(filter) {
            assert.deepEqual(filter, {
                role: 'organization',
                'repositories.0': { $exists: true }
            });
            return {
                select(fields) {
                    assert.equal(fields, 'repositories');
                    return { lean: async () => organizations };
                }
            };
        }
    };
}

test('scheduled repository sync deduplicates registered repositories and reuses syncIndex', async () => {
    let received;
    const result = await syncRegisteredRepositories({
        UserModel: userModel([
            { repositories: [{ name: 'Protocol-Labs/Node' }, { name: 'owner/other' }] },
            { repositories: [{ name: 'protocol-labs/node' }, { name: 'invalid-name' }] }
        ]),
        token: 'test-token',
        now: new Date('2026-12-04T00:00:00Z'),
        sync: async args => {
            received = args;
            return { newEvents: 2, alreadyIndexed: 3, stale: false };
        }
    });

    assert.equal(result.repositoryCount, 2);
    assert.equal(result.newEvents, 2);
    assert.deepEqual(received.scopes, [
        { key: 'repo:protocol-labs/node', qualifier: 'repo:Protocol-Labs/Node' },
        { key: 'repo:owner/other', qualifier: 'repo:owner/other' }
    ]);
    assert.deepEqual([...received.registeredKeys], ['protocol-labs/node', 'owner/other']);
    assert.equal(received.headers.Authorization, 'token test-token');
    assert.equal(received.fetchReviews, true);
    assert.deepEqual(received.detailFilter, {});
});

test('scheduled repository sync skips cleanly when no repositories are registered', async () => {
    let called = false;
    const result = await syncRegisteredRepositories({
        UserModel: userModel([{ repositories: [] }]),
        sync: async () => { called = true; }
    });

    assert.deepEqual(result, {
        skipped: true,
        repositoryCount: 0,
        reason: 'No registered repositories'
    });
    assert.equal(called, false);
});

test('repository sync interval accepts positive integers and falls back for invalid values', () => {
    assert.equal(repositorySyncInterval('3600000'), 3600000);
    assert.equal(repositorySyncInterval('0'), DEFAULT_REPOSITORY_SYNC_INTERVAL_MS);
    assert.equal(repositorySyncInterval('invalid'), DEFAULT_REPOSITORY_SYNC_INTERVAL_MS);
});

test('scheduler starts an immediate run and installs a recurring timer', async () => {
    let callback;
    let delay;
    let cleared;
    let runs = 0;
    let release;
    const pending = new Promise(resolve => { release = resolve; });
    const stop = startRepositorySyncScheduler({
        sync: async () => { runs++; await pending; return { repositoryCount: 1 }; },
        intervalMs: 1234,
        setIntervalFn: (fn, ms) => { callback = fn; delay = ms; return 'timer'; },
        clearIntervalFn: timer => { cleared = timer; },
        logger: { info() {}, error() {} }
    });

    assert.equal(delay, 1234);
    assert.equal(runs, 1);
    const overlappingRun = callback();
    await overlappingRun;
    assert.equal(runs, 1);
    release();
    await Promise.resolve();
    await Promise.resolve();
    stop();
    assert.equal(cleared, 'timer');
});


test('stopping the scheduler waits for an in-flight repository sync', async () => {
    let release;
    let cleared;
    let finished = false;
    const pending = new Promise(resolve => { release = resolve; });
    const stop = startRepositorySyncScheduler({
        sync: async () => {
            await pending;
            finished = true;
            return { repositoryCount: 1 };
        },
        setIntervalFn: () => 'active-timer',
        clearIntervalFn: timer => { cleared = timer; },
        logger: { info() {}, error() {} }
    });

    const stopping = stop();
    await Promise.resolve();
    assert.equal(cleared, 'active-timer');
    assert.equal(finished, false);
    release();
    await stopping;
    assert.equal(finished, true);
});