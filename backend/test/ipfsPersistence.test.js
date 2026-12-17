import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
    pinCID,
    retrieveFromGateways
} from '../services/ipfsPersistenceService.js';

describe('pinCID', () => {
    it('skips remote pinning when credentials are not configured', async () => {
        const result = await pinCID('bafy-test', {
            endpoint: '',
            token: ''
        });

        assert.deepEqual(result, {
            configured: false,
            accepted: false,
            status: 'unconfigured'
        });
    });

    it('sends a pin request using the Pinning Service API', async () => {
        let request;

        const result = await pinCID('bafy-test', {
            endpoint: 'https://pin.example/psa',
            token: 'test-secret',
            fetchImpl: async (url, options) => {
                request = { url: String(url), options };
                return { ok: true, status: 202, json: async () => ({ status: 'queued', requestid: 'request-1' }) };
            }
        });

        assert.deepEqual(result, {
            configured: true,
            accepted: true,
            status: 'queued',
            requestId: 'request-1'
        });
        assert.equal(request.url, 'https://pin.example/psa/pins');
        assert.equal(request.options.method, 'POST');
        assert.equal(
            request.options.headers.Authorization,
            'Bearer test-secret'
        );
        assert.deepEqual(JSON.parse(request.options.body), {
            cid: 'bafy-test'
        });
    });

    it('does not expose provider response details on failure', async () => {
        await assert.rejects(
            pinCID('bafy-test', {
                endpoint: 'https://pin.example/psa',
                token: 'test-secret',
                fetchImpl: async () => ({
                    ok: false,
                    status: 401
                })
            }),
            {
                message: 'Remote IPFS pinning failed with HTTP 401'
            }
        );
    });

    it('rejects an empty CID when pinning is configured', async () => {
        await assert.rejects(
            pinCID('', {
                endpoint: 'https://pin.example/psa',
                token: 'test-secret'
            }),
            /valid CID is required/
        );
    });
});

describe('retrieveFromGateways', () => {
    it('returns JSON from the first successful gateway', async () => {
        const expected = { evidence: 'available' };
        const calls = [];

        const result = await retrieveFromGateways('bafy-test', {
            fetchImpl: async (url) => {
                calls.push(String(url));
                return {
                    ok: true,
                    json: async () => expected
                };
            }
        });

        assert.deepEqual(result, expected);
        assert.equal(calls.length, 1);
        assert.ok(calls[0].startsWith('https://ipfs.io/ipfs/'));
    });

    it('tries the next gateway when the first one fails', async () => {
        const calls = [];

        const result = await retrieveFromGateways('bafy-test', {
            fetchImpl: async (url) => {
                calls.push(String(url));

                if (calls.length === 1) {
                    throw new Error('Gateway unavailable');
                }

                return {
                    ok: true,
                    json: async () => ({ evidence: 'replicated' })
                };
            }
        });

        assert.deepEqual(result, { evidence: 'replicated' });
        assert.equal(calls.length, 2);
        assert.ok(calls[1].startsWith('https://dweb.link/ipfs/'));
    });

    it('returns null when all gateways fail', async () => {
        const result = await retrieveFromGateways('bafy-test', {
            fetchImpl: async () => {
                throw new Error('Unavailable');
            }
        });

        assert.equal(result, null);
    });

    it('returns null for an empty CID', async () => {
        assert.equal(await retrieveFromGateways(''), null);
    });
});
