import { test } from 'node:test';
import assert from 'node:assert/strict';
import { githubRequest, githubNextLink, isGitHubRateLimit, retryWaitMs, GitHubApiError } from '../services/githubRequest.js';

const url = 'https://api.github.com/repos/o/r';
const response = (status, headers = {}, body = {}) => new Response(JSON.stringify(body), { status, headers });

test('successful request and ordinary permission failure', async () => {
    let calls = 0;
    const fetchImpl = async () => { calls++; return response(403, {}, { message: 'Resource not accessible' }); };
    const result = await githubRequest(url, {}, { fetchImpl, sleep: () => assert.fail('should not retry') });
    assert.equal(result.status, 403);
    assert.equal(calls, 1);
    assert.equal(isGitHubRateLimit(result), false);
});

test('primary and secondary limits respect server waits and budget', async () => {
    const primary = response(403, { 'x-ratelimit-remaining': '0', 'x-ratelimit-reset': '1700000060' });
    assert.equal(retryWaitMs(primary, 1700000000000), 60000);
    const secondary = response(403, { 'retry-after': '5' });
    assert.equal(retryWaitMs(secondary), 5000);
    assert.equal(isGitHubRateLimit(secondary), true);
    let calls = 0;
    const result = await githubRequest(url, {}, { fetchImpl: async () => { calls++; return secondary; }, budgetMs: 1000, sleep: () => assert.fail('wait exceeds budget') });
    assert.equal(result.status, 403);
    assert.equal(calls, 1);
});

test('transient failures retry with injectable clock and sleep', async () => {
    const waits = [];
    let calls = 0;
    const result = await githubRequest(url, {}, {
        fetchImpl: async () => { calls++; return calls === 1 ? response(503) : response(200); },
        sleep: async ms => { waits.push(ms); }, random: () => 0
    });
    assert.equal(result.status, 200);
    assert.equal(calls, 2);
    assert.deepEqual(waits, [1000]);
});

test('unsafe requests and caller cancellation are never retried', async () => {
    let calls = 0;
    const fetchImpl = async () => { calls++; return response(503); };
    assert.equal((await githubRequest(url, { method: 'POST' }, { fetchImpl })).status, 503);
    assert.equal(calls, 1);
    const controller = new AbortController();
    controller.abort();
    await assert.rejects(githubRequest(url, { signal: controller.signal }, { fetchImpl }));
    assert.equal(calls, 1);
});

test('pagination refuses untrusted and repeated destinations', () => {
    const seen = new Set();
    const next = response(200, { link: '<https://api.github.com/repos/o/r?page=2>; rel="next"' });
    assert.equal(githubNextLink(next, url, seen), `${url}?page=2`);
    assert.throws(() => githubNextLink(next, url, seen), GitHubApiError);
    assert.throws(() => githubNextLink(response(200, { link: '<https://evil.example/steal>; rel="next"' }), url, new Set()), GitHubApiError);
});

test('permanent HTTP failures do not retry', async () => {
    for (const status of [401, 403, 404, 422]) {
        let calls = 0;
        const result = await githubRequest(url, {}, {
            fetchImpl: async () => { calls++; return response(status); },
            sleep: () => assert.fail('permanent failure retried')
        });
        assert.equal(result.status, status);
        assert.equal(calls, 1);
    }
});

test('transient HTTP failures recover and stop at the attempt limit', async () => {
    for (const status of [500, 502, 503, 504]) {
        let calls = 0;
        const result = await githubRequest(url, {}, {
            fetchImpl: async () => { calls++; return calls === 2 ? response(200) : response(status); },
            sleep: async () => {}, random: () => 0
        });
        assert.equal(result.status, 200);
        assert.equal(calls, 2);
    }
    let calls = 0;
    const result = await githubRequest(url, {}, {
        fetchImpl: async () => { calls++; return response(503); },
        sleep: async () => {}, random: () => 0
    });
    assert.equal(result.status, 503);
    assert.equal(calls, 4);
});

test('rate limit with retry-after recovers after its wait', async () => {
    const waits = [];
    let calls = 0;
    const result = await githubRequest(url, {}, {
        fetchImpl: async () => ++calls === 1 ? response(429, { 'retry-after': '2' }) : response(200),
        sleep: async ms => { waits.push(ms); }, random: () => 0
    });
    assert.equal(result.status, 200);
    assert.deepEqual(waits, [2000]);
});

test('invalid responses and unsafe URLs fail closed', async () => {
    await assert.rejects(githubRequest(url, {}, { fetchImpl: async () => null }), { code: 'GITHUB_INVALID_RESPONSE' });
    await assert.rejects(githubRequest('https://evil.example/', {}, { fetchImpl: () => assert.fail('network called') }), { code: 'GITHUB_INVALID_URL' });
});
