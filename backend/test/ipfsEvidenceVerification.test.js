/**
 * TEST-06: deterministic, network-free IPFS evidence verification tests.
 *
 * The integration loader substitutes an in-memory DAG-JSON Helia adapter for
 * production Helia; no daemon, IPFS gateway, public pinning API, or MongoDB
 * server is contacted.
 *
 * These tests distinguish a syntactically valid CID from cryptographically
 * verified content. The existing gateway implementation returns JSON without
 * authenticating it; tests expose that boundary without modifying production.
 */
import { register } from 'node:module';
register('../integration/helpers/loader.js', import.meta.url);

import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { CID } from 'multiformats/cid';
import { sha256 } from 'multiformats/hashes/sha2';

// Import services AFTER registering the integration fixture loader.
const {
    buildDIDFromPublicKey,
    uploadToIPFS,
    getFromIPFS,
    stopHelia,
    getHelia
} = await import('../services/didService.js');
const {
    EVIDENCE_SCHEMA,
    buildEvidencePackage,
    storeEvidencePackage,
    getEvidencePackage,
    recordContributionEvidence,
    hashEvidencePackage,
    isValidCid
} = await import('../services/evidenceService.js');
const { pinCID, retrieveFromGateways } = await import('../services/ipfsPersistenceService.js');

const originalFetch = globalThis.fetch;
const originalPinUrl = process.env.IPFS_PINNING_SERVICE_URL;
const originalPinToken = process.env.IPFS_PINNING_SERVICE_TOKEN;

before(() => {
    // No production fallback may call a live gateway or pinning provider.
    delete process.env.IPFS_PINNING_SERVICE_URL;
    delete process.env.IPFS_PINNING_SERVICE_TOKEN;
    globalThis.fetch = async url => {
        throw new Error('External IPFS network access blocked in TEST-06: ' + url);
    };
});

after(async () => {
    await stopHelia();
    globalThis.fetch = originalFetch;
    if (originalPinUrl === undefined) delete process.env.IPFS_PINNING_SERVICE_URL;
    else process.env.IPFS_PINNING_SERVICE_URL = originalPinUrl;
    if (originalPinToken === undefined) delete process.env.IPFS_PINNING_SERVICE_TOKEN;
    else process.env.IPFS_PINNING_SERVICE_TOKEN = originalPinToken;
});

const encoder = new TextEncoder();
const silence = { warn() {}, error() {} };

// The integration fixture's DAG-JSON adapter encodes JSON.stringify(value)
// and wraps its SHA-256 multihash in a CIDv1 with dag-json codec (0x0129).
async function cidForFixture(value) {
    const bytes = encoder.encode(JSON.stringify(value));
    return CID.createV1(0x0129, await sha256.digest(bytes)).toString();
}

async function verifyFixtureCid(expectedCid, retrievedContent) {
    if (!isValidCid(expectedCid) || retrievedContent == null) return false;
    return (await cidForFixture(retrievedContent)) === expectedCid;
}

function evidenceInput() {
    return {
        contribution: {
            username: 'alice',
            repository: 'org/repo',
            prNumber: 17,
            mergedAt: '2026-12-01T09:00:00Z'
        },
        ci: {
            commitSha: 'a'.repeat(40),
            verified: true,
            runs: [{ name: 'test', status: 'completed', conclusion: 'success' }]
        },
        scoreInputs: { complexity: 2, impact: 3, quality: 4 },
        score: 17,
        algorithm: { name: 'Test Algorithm', version: 'test-v1' },
        generatedAt: '2026-12-01T09:05:00Z'
    };
}

function evidencePackage() {
    return buildEvidencePackage(evidenceInput());
}

function inMemoryModel(initial = {}) {
    const record = { ...initial };
    const writes = [];
    return {
        record,
        writes,
        async findOneAndUpdate(filter, update) {
            writes.push({ filter, update });
            Object.assign(record, update.$set);
            return { ...record };
        }
    };
}

describe('TEST-06: local IPFS fixture and evidence CIDs', () => {
    it('stores and retrieves an actual evidence package with a content-derived CID', async () => {
        const pkg = evidencePackage();
        assert.equal(pkg.schema, EVIDENCE_SCHEMA);
        const { j } = await getHelia();
        const storedCid = (await j.add(pkg)).toString();

        assert.equal(storedCid, await cidForFixture(pkg));
        assert.equal(isValidCid(storedCid), true);
        const retrieved = await getEvidencePackage(storedCid);

        assert.deepEqual(retrieved, pkg);
        assert.equal(await verifyFixtureCid(storedCid, retrieved), true);
        assert.equal(hashEvidencePackage(retrieved), hashEvidencePackage(pkg));
    });

    it('round-trips a deterministic did:key document through the existing DID IPFS API', async () => {
        const key = Uint8Array.from({ length: 32 }, (_, i) => i);
        const { didString, didDocument } = buildDIDFromPublicKey(key);

        assert.equal(didDocument.id, didString);
        const cid = await uploadToIPFS(didDocument);
        assert.equal(isValidCid(cid), true);
        assert.equal(cid, await cidForFixture(didDocument));

        const resolved = await getFromIPFS(cid);
        assert.deepEqual(resolved, didDocument);
        assert.equal(await verifyFixtureCid(cid, resolved), true);
    });

    it('a real CID identifies exact bytes: changed evidence has a different CID', async () => {
        const original = evidencePackage();
        const tampered = structuredClone(original);
        tampered.score += 1;

        const originalCid = await cidForFixture(original);
        assert.notEqual(await cidForFixture(tampered), originalCid);
        assert.equal(await verifyFixtureCid(originalCid, original), true);
        assert.equal(await verifyFixtureCid(originalCid, tampered), false);
        assert.equal(await verifyFixtureCid(originalCid, null), false);
    });

    it('rejects malformed and fallback IDs before evidence retrieval', async () => {
        for (const cid of [null, '', 'not-a-cid', 'sha256-' + 'a'.repeat(64), 17, {}]) {
            assert.equal(isValidCid(cid), false);
            assert.equal(await getEvidencePackage(cid), null);
        }
    });

    it('missing evidence and unreachable gateways yield null, never a success object', async () => {
        const missingCid = await cidForFixture({ fixture: 'never-stored-166' });
        assert.equal(isValidCid(missingCid), true);
        assert.equal(await getEvidencePackage(missingCid), null);
        assert.equal(await getFromIPFS(missingCid), null);
    });

    it('accepts valid fixture CIDs but rejects fake IDs returned by storage', async () => {
        const pkg = evidencePackage();
        const expected = await cidForFixture(pkg);
        assert.equal(
            await storeEvidencePackage(pkg, { store: async () => expected }),
            expected
        );
        for (const invalid of ['', 'sha256-' + '0'.repeat(64), 'bafy-not-valid', null]) {
            await assert.rejects(
                storeEvidencePackage(pkg, { store: async () => invalid }),
                /valid CID/
            );
        }
        await assert.rejects(
            storeEvidencePackage(pkg, { store: async () => { throw Error('disk full'); } }),
            /disk full/
        );
    });
});

describe('TEST-06: mocked remote IPFS failure boundaries', () => {
    it('falls back from an unavailable first gateway to the second one', async () => {
        const pkg = evidencePackage();
        const cid = await cidForFixture(pkg);
        const urls = [];
        const content = await retrieveFromGateways(cid, {
            fetchImpl: async url => {
                urls.push(String(url));
                if (urls.length === 1) throw Error('gateway offline');
                return { ok: true, json: async () => structuredClone(pkg) };
            }
        });
        assert.equal(urls.length, 2);
        assert.match(urls[0], /ipfs\.io\/ipfs\//);
        assert.match(urls[1], /dweb\.link\/ipfs\//);
        assert.equal(await verifyFixtureCid(cid, content), true);
    });

    it('handles missing HTTP content, rejected requests, and invalid gateway JSON', async () => {
        const cid = await cidForFixture({ fixture: 'unavailable' });
        for (const fetchImpl of [
            async () => ({ ok: false, status: 404 }),
            async () => { throw Error('connection reset'); },
            async () => ({ ok: true, json: async () => { throw Error('invalid JSON'); } })
        ]) {
            assert.equal(await retrieveFromGateways(cid, { fetchImpl }), null);
        }
        assert.equal(await retrieveFromGateways('', {
            fetchImpl: async () => { throw Error('should never fetch'); }
        }), null);
    });

    it('detects corrupted or CID-mismatched gateway content independently', async () => {
        const expected = evidencePackage();
        const expectedCid = await cidForFixture(expected);
        const corruption = { ...expected, score: expected.score + 100 };
        const gatewayContent = await retrieveFromGateways(expectedCid, {
            fetchImpl: async () => ({ ok: true, json: async () => corruption })
        });

        // Gateway JSON is untrusted: the production gateway reader presently
        // returns it as-is. CID validity does NOT authenticate this response.
        assert.deepEqual(gatewayContent, corruption);
        assert.equal(isValidCid(expectedCid), true);
        assert.equal(await verifyFixtureCid(expectedCid, gatewayContent), false);
    });

    it('pinning failures never masquerade as a confirmed pin', async () => {
        const cid = await cidForFixture(evidencePackage());
        assert.deepEqual(
            await pinCID(cid, { endpoint: '', token: '' }),
            { configured: false, accepted: false, status: 'unconfigured' }
        );
        for (const status of [404, 503]) {
            await assert.rejects(
                pinCID(cid, {
                    endpoint: 'https://pin.test/api/',
                    token: 'fixture-token',
                    fetchImpl: async () => ({ ok: false, status })
                }),
                new RegExp('HTTP ' + status)
            );
        }
        const failedPin = await pinCID(cid, {
            endpoint: 'https://pin.test/api/',
            token: 'fixture-token',
            fetchImpl: async () => ({
                ok: true,
                json: async () => ({ status: 'failed', requestid: 'fixture-req' })
            })
        });
        assert.equal(failedPin.status, 'failed');
        assert.notEqual(failedPin.status, 'pinned');
    });
});

describe('TEST-06: stored contribution references', () => {
    it('links only the saved CID and retrieves exactly the linked evidence', async () => {
        const input = evidenceInput();
        const pkg = evidencePackage();
        const { j } = await getHelia();
        const model = inMemoryModel();

        const cid = await recordContributionEvidence(input, {
            store: async content => (await j.add(content)).toString(),
            model,
            logger: silence,
            now: new Date('2026-12-02T00:00:00Z')
        });

        assert.equal(cid, await cidForFixture(pkg));
        assert.equal(model.record.evidenceCID, cid);
        assert.equal(model.record.evidenceDigest, hashEvidencePackage(pkg));
        assert.equal(model.writes.length, 1);

        const retrieved = await getEvidencePackage(model.record.evidenceCID);
        assert.deepEqual(retrieved, pkg);
        assert.equal(await verifyFixtureCid(model.record.evidenceCID, retrieved), true);
    });

    it('storage and invalid-CID failures leave previously linked evidence unchanged', async () => {
        const oldCid = await cidForFixture({ old: 'verified' });
        for (const store of [
            async () => { throw Error('IPFS write failed'); },
            async () => 'not-a-cid',
            async () => null
        ]) {
            const model = inMemoryModel({ evidenceCID: oldCid, evidenceDigest: 'previous-digest' });
            const result = await recordContributionEvidence(evidenceInput(), {
                store, model, logger: silence
            });

            assert.equal(result, null);
            assert.equal(model.writes.length, 0);
            assert.equal(model.record.evidenceCID, oldCid);
            assert.equal(model.record.evidenceDigest, 'previous-digest');
        }
    });

    it('failed database updates do not report evidence linkage success', async () => {
        const cid = await cidForFixture(evidencePackage());
        const model = {
            calls: 0,
            async findOneAndUpdate() {
                this.calls += 1;
                throw Error('database unavailable');
            }
        };
        const result = await recordContributionEvidence(evidenceInput(), {
            store: async () => cid, model, logger: silence
        });

        assert.equal(result, null);
        assert.equal(model.calls, 1);
    });

    it('a missing contribution or incorrect persisted CID returns null', async () => {
        const cid = await cidForFixture(evidencePackage());
        for (const saved of [null, { evidenceCID: null }, { evidenceCID: await cidForFixture({ other: 1 }) }]) {
            let calls = 0;
            const result = await recordContributionEvidence(evidenceInput(), {
                store: async () => cid,
                model: { findOneAndUpdate: async () => { calls++; return saved; } },
                logger: silence
            });
            assert.equal(result, null);
            assert.equal(calls, 1);
        }
    });

    it('a previous valid reference with unchanged digest does not re-upload evidence', async () => {
        const pkg = evidencePackage();
        const cid = await cidForFixture(pkg);
        const previous = { evidenceCID: cid, evidenceDigest: hashEvidencePackage(pkg) };
        const model = inMemoryModel({ evidenceCID: cid });
        let attempted = 0;

        const returned = await recordContributionEvidence(evidenceInput(), {
            previous,
            model,
            logger: silence,
            store: async () => { attempted++; throw Error('unexpected repeat store'); }
        });
        assert.equal(returned, cid);
        assert.equal(attempted, 0);
        assert.equal(model.record.evidenceCID, cid);
    });
});
