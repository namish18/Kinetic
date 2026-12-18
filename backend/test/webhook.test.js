import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { validateEnv } from '../config/env.js';
import { checkProofOfBuild } from '../services/proofOfBuild.js';
import { createHarness, deferred, startDatabase, stopDatabase, Payout, User, WebhookDelivery, WebhookPRClaim } from './helpers/webhookHarness.js';
import { PayoutSubmissionError, proposePayout } from '../services/flowService.js';
import { acquireWebhookPRClaim } from '../services/webhookPRClaims.js';
import { ANOTHER_DELIVERY, DELIVERY, HEAD, LOGIN, MERGE, REPO, SECRET, WALLET, incompletePayloads, malformedJson,
    mergedPullRequest, sign, unmergedPullRequest } from './fixtures/webhook.js';

before(startDatabase);
after(stopDatabase);

function assertProcessed(response) {
    assert.equal(response.status, 200);
    assert.equal(response.body.success, true);
    assert.ok(response.body.score > 0);
    assert.ok(response.body.payout > 0);
    assert.equal(response.body.contributor, LOGIN);
    assert.equal(response.body.proofOfBuild.status, 'verified');
}

test('fixture secret satisfies the application secret requirements', () => {
    assert.deepEqual(validateEnv({ GITHUB_WEBHOOK_SECRET: SECRET }).errors.filter(error => error.name === 'GITHUB_WEBHOOK_SECRET'), []);
});

test('Flow payout validation exposes a typed retryable pre-submission outcome', async () => {
    await assert.rejects(proposePayout('invalid-wallet', 1, { classifyOutcome: true }), error =>
        error instanceof PayoutSubmissionError && error.outcome === 'pre_submission');
});

test('non-webhook Flow callers retain the original validation error behavior', async () => {
    await assert.rejects(proposePayout('invalid-wallet', 1), error =>
        !(error instanceof PayoutSubmissionError) && error.message.includes('Missing FLOW_ADDRESS'));
});

test('valid merged delivery verifies CI and submits exactly the calculated payout', async t => {
    const h = await createHarness(t, { reputation: 0 });
    const response = await h.send();
    assertProcessed(response);
    assert.equal(response.body.flowStatus, 'success');
    assert.equal(response.body.proofOfBuild.sha, HEAD);
    assert.equal(h.verifyProof.mock.callCount(), 1);
    assert.deepEqual(h.verifyProof.mock.calls[0].arguments[0].commits, [{ sha: HEAD, kind: 'head' }, { sha: MERGE, kind: 'merge' }]);
    assert.equal(h.github.mock.callCount(), 2, 'list and confirm the CI run');
    assert.equal(h.submitPayout.mock.callCount(), 1);
    assert.deepEqual(h.proposals, [{ address: WALLET, amount: response.body.payout, transactionId: response.body.transactionId }]);
    assert.equal((await User.findById(h.contributor._id)).reputation, 100);
    assert.equal(h.getReputation.mock.callCount(), 1);
    assert.equal(h.writes.length, 1, 'one reputation update');
    const delivery = await WebhookDelivery.findOne({ deliveryId: DELIVERY });
    assert.equal(delivery.status, 'processed');
    assert.ok(delivery.processedAt instanceof Date);
});

test('valid merged webhook does not duplicate contribution persistence owned by the repository indexer', async t => {
    const h = await createHarness(t);
    assertProcessed(await h.send());
    assert.equal(await h.contributionCount(), 0, 'webhook route does not own contribution persistence');
    assert.equal(h.submitPayout.mock.callCount(), 1, 'existing route still processes the eligible payout');
});

for (const format of ['pretty JSON', 'Unicode JSON']) {
    test(`signature authenticates original raw bytes: ${format}`, async t => {
        const h = await createHarness(t);
        const payload = mergedPullRequest();
        if (format === 'Unicode JSON') payload.pull_request.title = 'Fix café — योगदान 🚀';
        const raw = `\n  ${JSON.stringify(payload, null, '\t')}\r\n`;
        assert.notEqual(sign(raw), sign(JSON.stringify(payload)));
        assertProcessed(await h.send({ raw }));
        assert.equal(h.proposals.length, 1);
    });
}

const invalidSignatures = {
    'incorrect HMAC': () => `sha256=${'0'.repeat(64)}`,
    'different secret': raw => sign(raw, `${SECRET}-different`),
    'missing header': () => null,
    'empty header': () => '',
    'malformed header': () => 'not-a-signature',
    'wrong prefix': raw => sign(raw).replace('sha256=', 'sha512='),
    'short digest': raw => sign(raw).slice(0, -1),
    'long digest': raw => `${sign(raw)}0`,
    'non-hexadecimal digest': () => `sha256=${'g'.repeat(64)}`,
    'digest without prefix': raw => sign(raw).slice(7),
};
for (const [name, signature] of Object.entries(invalidSignatures)) {
    test(`rejects ${name} before any delivery claim or business processing`, async t => {
        const h = await createHarness(t, { reputation: 0 });
        const raw = JSON.stringify(mergedPullRequest());
        const value = signature(raw);
        const response = await h.send({ raw, signature: value });
        assert.equal(response.status, 401);
        assert.equal(response.body.error, value ? 'Invalid webhook signature.' : 'Missing X-Hub-Signature-256 header.');
        await h.assertNoBusinessEffects();
        assert.equal(await WebhookDelivery.countDocuments(), 0);
    });
}

test('rejects a body modified after signing', async t => {
    const h = await createHarness(t);
    const payload = mergedPullRequest();
    const signature = sign(JSON.stringify(payload));
    payload.pull_request.additions += 1;
    assert.equal((await h.send({ payload, signature })).status, 401);
    await h.assertNoBusinessEffects();
    assert.equal(await WebhookDelivery.countDocuments(), 0);
});

test('rejects a signature for reserialized JSON instead of the transmitted whitespace', async t => {
    const h = await createHarness(t);
    const payload = mergedPullRequest();
    assert.equal((await h.send({ raw: JSON.stringify(payload, null, 2), signature: sign(JSON.stringify(payload)) })).status, 401);
    await h.assertNoBusinessEffects();
    assert.equal(await WebhookDelivery.countDocuments(), 0);
});

test('missing signing configuration fails closed', async t => {
    const h = await createHarness(t);
    delete process.env.GITHUB_WEBHOOK_SECRET;
    const response = await h.send();
    assert.equal(response.status, 500);
    assert.equal(response.body.error, 'Server configuration error.');
    await h.assertNoBusinessEffects();
    assert.equal(await WebhookDelivery.countDocuments(), 0);
});

for (const delivery of [null, '', '   ']) {
    test(`rejects a signed request with absent/blank delivery ID ${JSON.stringify(delivery)}`, async t => {
        const h = await createHarness(t);
        const response = await h.send({ delivery });
        assert.equal(response.status, 400);
        assert.equal(response.body.error, 'Missing X-GitHub-Delivery header.');
        await h.assertNoBusinessEffects();
        assert.equal(await WebhookDelivery.countDocuments(), 0);
    });
}

for (const event of ['ping', 'push', 'issues', 'pull_request_review', 'unknown_event', null]) {
    test(`ignores unsupported event ${event} even with an otherwise eligible PR body`, async t => {
        const h = await createHarness(t);
        const response = await h.send({ event });
        assert.equal(response.status, 200);
        assert.equal(response.text, 'Not a pull request event');
        await h.assertNoBusinessEffects();
        assert.equal((await WebhookDelivery.findOne()).status, 'processed', 'audit receipt is permitted for authenticated ignored events');
    });
}

for (const action of ['opened', 'closed']) {
    test(`ignores ${action} unmerged pull requests`, async t => {
        const h = await createHarness(t);
        const response = await h.send({ payload: unmergedPullRequest(action) });
        assert.equal(response.status, 200);
        assert.equal(response.text, 'Event unhandled but acknowledged');
        await h.assertNoBusinessEffects();
    });
}

for (const [name, raw] of Object.entries({ 'malformed JSON': malformedJson, 'empty body': '', 'empty object': '{}', null: 'null', array: '[]', scalar: '42' })) {
    test(`signed ${name} is controlled and has no business effects`, async t => {
        const h = await createHarness(t);
        const response = await h.send({ raw });
        // Keep three distinct outcomes visible: parser rejection, acknowledged
        // unhandled body, and a caught handler exception. A 500 is not called a
        // successful validation result; its exact controlled shape is checked.
        if (response.status === 400) {
            if (response.text === 'Bad Request') {
                assert.equal(response.body.score, undefined);
                assert.equal(response.body.payout, undefined);
            } else {
                assert.deepEqual(response.body, { error: 'Invalid GitHub pull_request payload.' });
            }
        } else if (response.status === 200) {
            assert.equal(response.text, 'Event unhandled but acknowledged');
        } else {
            assert.equal(response.status, 500);
            assert.deepEqual(response.body, { error: 'Webhook processing failed' });
        }
        await h.assertNoBusinessEffects();
        if (response.status === 400) {
            assert.equal(await WebhookDelivery.countDocuments(), 0, 'parser and schema rejections happen before receipt claiming');
            assert.equal(await WebhookPRClaim.countDocuments(), 0, 'rejected payloads cannot acquire logical claims');
        }
    });
}

for (const [name, mutate] of Object.entries(incompletePayloads)) {
    test(`invalid payload: ${name} cannot score, mutate records or propose a payout`, async t => {
        const h = await createHarness(t);
        const payload = mergedPullRequest();
        mutate(payload);
        const response = await h.send({ payload });
        // Invalid handled payloads must be rejected before DB queries, fallback
        // reputation calculations, scoring, or payout submission. In particular,
        // accepting an object-valued login as a Mongo filter is a query-injection
        // defect, even if a different fixture happens not to have a wallet.
        assert.equal(h.users.findOne.mock.callCount(), 0, `${name}: validate before user queries`);
        assert.equal(h.getReputation.mock.callCount(), 0, `${name}: validate before reputation calculation`);
        assert.equal(h.verifyProof.mock.callCount(), 0, `${name}: validate before Proof-of-Build`);
        assert.equal(h.submitPayout.mock.callCount(), 0, `${name}: validate before payout submission`);
        assert.equal(h.proposals.length, 0);
        assert.equal(h.writes.length, 0, `${name}: no database writes`);
        assert.deepEqual(await h.snapshot(), h.initial, `${name}: business records must remain unchanged`);
        assert.equal(await WebhookDelivery.countDocuments(), 0, `${name}: rejected payload must not create a delivery receipt`);
        assert.equal(await WebhookPRClaim.countDocuments(), 0, `${name}: rejected payload must not create a logical claim`);
        assert.equal(response.body.score, undefined, `${name}: must not return a score`);
        assert.equal(response.body.payout, undefined, `${name}: must not return a payout`);
        if (response.status === 200) {
            if (response.type === 'application/json') {
                assert.equal(response.body.success, true, `${name}: current route acknowledgement shape`);
            } else {
                assert.ok(['Event unhandled but acknowledged', 'Repository not tracked'].includes(response.text),
                    `${name}: current route acknowledgement`);
            }
        } else if (response.status === 400) {
            assert.deepEqual(response.body, { error: 'Invalid GitHub pull_request payload.' });
        } else {
            assert.equal(response.status, 500);
            assert.deepEqual(response.body, { error: 'Webhook processing failed' });
        }
    });
}

for (const gate of ['untracked repository', 'untracked branch', 'failed CI', 'pending CI', 'no CI', 'wrong commit', 'no token', 'no commit']) {
    test(`eligibility gate: ${gate} prevents scoring and payout`, async t => {
        const h = await createHarness(t);
        const payload = mergedPullRequest();
        if (gate === 'untracked repository') payload.repository.full_name = 'untracked/repository';
        if (gate === 'untracked branch') payload.pull_request.base.ref = 'untracked';
        if (gate === 'failed CI') h.runs[0].conclusion = 'failure';
        if (gate === 'pending CI') Object.assign(h.runs[0], { status: 'in_progress', conclusion: null });
        if (gate === 'no CI') h.runs.length = 0;
        if (gate === 'wrong commit') h.runs[0].head_sha = 'f'.repeat(40);
        if (gate === 'no token') delete process.env.GITHUB_PAT;
        if (gate === 'no commit') { delete payload.pull_request.head; delete payload.pull_request.merge_commit_sha; }
        const response = await h.send({ payload });
        assert.equal(response.status, 200);
        assert.ok(!response.body.score);
        assert.ok(!response.body.payout);
        await h.assertNoBusinessEffects({ processing: true });
    });
}

test('verified merge-commit CI is eligible when head-commit CI is absent', async t => {
    const h = await createHarness(t);
    Object.assign(h.runs[0], { head_sha: MERGE, event: 'push' });
    const response = await h.send();
    assertProcessed(response);
    assert.equal(response.body.proofOfBuild.kind, 'merge');
    assert.equal(h.proposals.length, 1);
});

test('valid contribution without a linked wallet is scored without a Flow proposal', async t => {
    const h = await createHarness(t, { wallet: null });
    const response = await h.send();
    assertProcessed(response);
    assert.equal(response.body.flowStatus, 'skipped');
    assert.equal(response.body.transactionId, null);
    await h.assertNoBusinessEffects({ processing: true });
});

test('repeated deliveries and a lost-response retry preserve business state and the original receipt', async t => {
    const h = await createHarness(t, { reputation: 0 });
    // The sender times out after the server succeeded: discard its response and redeliver.
    assertProcessed(await h.send());
    const business = await h.snapshot();
    const receipt = await WebhookDelivery.findOne().lean();
    const writes = h.writes.length;
    const processingCalls = h.users.findOne.mock.callCount();
    for (let attempt = 0; attempt < 4; attempt += 1) {
        const response = await h.send();
        assert.equal(response.status, 200);
        assert.equal(response.body.duplicate, true);
    }
    assert.deepEqual(await h.snapshot(), business);
    assert.deepEqual(await WebhookDelivery.findOne().lean(), receipt);
    assert.equal(await WebhookDelivery.countDocuments(), 1);
    assert.equal(h.writes.length, writes);
    assert.equal(h.users.findOne.mock.callCount(), processingCalls);
    assert.equal(h.verifyProof.mock.callCount(), 1);
    assert.equal(h.getReputation.mock.callCount(), 1);
    assert.equal(h.submitPayout.mock.callCount(), 1);
    assert.equal(h.proposals.length, 1);
});

test('concurrent identical deliveries run only one handler while it is in flight', async t => {
    const h = await createHarness(t);
    const entered = deferred();
    const release = deferred();
    h.verifyProof.mock.mockImplementation(async (...args) => {
        entered.resolve();
        await release.promise;
        return checkProofOfBuild(...args);
    });
    const first = h.send();
    try {
        await entered.promise;
        const duplicates = await Promise.all(Array.from({ length: 4 }, () => h.send()));
        for (const response of duplicates) assert.equal(response.body.duplicate, true);
        assert.equal((await WebhookDelivery.findOne()).status, 'processing');
    } finally {
        release.resolve();
        await first;
    }
    assertProcessed(await first);
    assert.equal(h.verifyProof.mock.callCount(), 1);
    assert.equal(h.submitPayout.mock.callCount(), 1);
    assert.equal(h.proposals.length, 1);
    assert.equal(await WebhookDelivery.countDocuments(), 1);
    assert.deepEqual(await h.snapshot(), h.initial);
    assert.equal(h.writes.length, 0);
});

test('failed delivery before side effects can be reclaimed once by concurrent retries', async t => {
    const h = await createHarness(t);
    h.users.findOne.mock.mockImplementationOnce(async () => { throw new Error('database unavailable'); });
    assert.equal((await h.send()).status, 500);
    assert.equal((await WebhookDelivery.findOne()).status, 'failed');
    assert.equal(h.proposals.length, 0);
    assert.deepEqual(await h.snapshot(), h.initial);
    const responses = await Promise.all(Array.from({ length: 4 }, () => h.send()));
    assert.equal(responses.filter(response => response.body.duplicate).length, 3);
    assertProcessed(responses.find(response => !response.body.duplicate));
    assert.equal(h.submitPayout.mock.callCount(), 1);
    assert.equal(h.proposals.length, 1);
    assert.equal(h.writes.length, 0);
    assert.equal(await WebhookDelivery.countDocuments(), 1);
    assert.equal((await WebhookDelivery.findOne()).status, 'processed');
});

test('a failed delivery claim prevents all business processing', async t => {
    const h = await createHarness(t);
    t.mock.method(WebhookDelivery, 'create', async () => { throw new Error('storage unavailable'); });
    const response = await h.send();
    assert.equal(response.status, 500);
    assert.equal(response.body.error, 'Unable to claim webhook delivery.');
    await h.assertNoBusinessEffects();
    assert.equal(await WebhookDelivery.countDocuments(), 0);
});

test('same signed PR with a different delivery ID cannot propose twice [regression: replay]', async t => {
    const h = await createHarness(t);
    assertProcessed(await h.send());
    const business = await h.snapshot();
    await h.send({ delivery: ANOTHER_DELIVERY });
    assert.deepEqual(await h.snapshot(), business);
    assert.equal(h.writes.length, 0);
    assert.equal(h.proposals.length, 1, 'delivery header is unsigned; logical PR must be deduplicated');
    assert.equal(h.submitPayout.mock.callCount(), 1);
    assert.equal(await WebhookPRClaim.countDocuments(), 1);
    assert.equal((await WebhookPRClaim.findOne()).status, 'processed');
});

test('concurrent different IDs for the same PR cannot propose twice [regression: logical race]', async t => {
    const h = await createHarness(t);
    await Promise.all([h.send(), h.send({ delivery: ANOTHER_DELIVERY })]);
    assert.deepEqual(await h.snapshot(), h.initial);
    assert.equal(h.proposals.length, 1, 'contribution claim must be atomic across delivery IDs');
    assert.equal(h.submitPayout.mock.callCount(), 1);
    assert.equal(await WebhookPRClaim.countDocuments(), 1);
    assert.equal((await WebhookPRClaim.findOne()).status, 'processed');
});

test('MongoDB compound unique index atomically elects one logical PR claim owner', async t => {
    const h = await createHarness(t);
    const identity = {
        organizationId: String(h.organization._id),
        repositoryFullName: REPO,
        pullRequestNumber: 42
    };
    const acquisitions = await Promise.all([
        acquireWebhookPRClaim(identity),
        acquireWebhookPRClaim(identity)
    ]);
    assert.equal(acquisitions.filter(result => result.kind === 'acquired').length, 1);
    assert.equal(acquisitions.filter(result => result.kind === 'duplicate').length, 1);
    assert.equal(await WebhookPRClaim.countDocuments(identity), 1);
    const indexes = await WebhookPRClaim.collection.indexes();
    assert.ok(indexes.some(index => index.unique &&
        index.key.organizationId === 1 && index.key.repositoryFullName === 1 && index.key.pullRequestNumber === 1));
});

test('different PR numbers in one repository are processed independently', async t => {
    const h = await createHarness(t);
    const first = mergedPullRequest();
    const second = mergedPullRequest();
    second.pull_request.number = 43;
    second.number = 43;
    assertProcessed(await h.send({ payload: first }));
    assertProcessed(await h.send({ payload: second, delivery: 'different-pr-delivery' }));
    assert.equal(h.submitPayout.mock.callCount(), 2);
    assert.equal(await WebhookPRClaim.countDocuments(), 2);
    assert.deepEqual((await WebhookPRClaim.find().sort({ pullRequestNumber: 1 }).select('pullRequestNumber status').lean())
        .map(claim => [claim.pullRequestNumber, claim.status]), [[42, 'processed'], [43, 'processed']]);
});

test('the same PR number in different registered repositories is processed independently', async t => {
    const h = await createHarness(t);
    const secondRepo = 'another-fixture/another-repository';
    await User.create({
        githubId: '1352', github: 'another-fixture-org', role: 'organization',
        repositories: [{ name: secondRepo, targetBranches: ['main'] }]
    });
    const first = mergedPullRequest();
    const second = mergedPullRequest();
    second.repository.full_name = secondRepo;
    second.pull_request.base.repo.full_name = secondRepo;
    assertProcessed(await h.send({ payload: first }));
    assertProcessed(await h.send({ payload: second, delivery: 'different-repository-delivery' }));
    assert.equal(h.submitPayout.mock.callCount(), 2);
    assert.equal(await WebhookPRClaim.countDocuments(), 2);
});

test('logical claim identity separates repositories and organizations', async t => {
    const h = await createHarness(t);
    const identities = [
        { organizationId: String(h.organization._id), repositoryFullName: REPO, pullRequestNumber: 42 },
        { organizationId: String(h.organization._id), repositoryFullName: 'kinetic-fixtures/other-repo', pullRequestNumber: 42 },
        { organizationId: 'another-registered-organization', repositoryFullName: REPO, pullRequestNumber: 42 }
    ];
    const acquisitions = await Promise.all(identities.map(identity => acquireWebhookPRClaim(identity)));
    assert.ok(acquisitions.every(result => result.kind === 'acquired'));
    assert.equal(await WebhookPRClaim.countDocuments(), 3);
});

test('logical claim database failure stops before Proof-of-Build and payout, then allows retry', async t => {
    const h = await createHarness(t);
    const collection = WebhookPRClaim.collection;
    const insertOne = collection.insertOne;
    let fail = true;
    t.mock.method(collection, 'insertOne', function (...args) {
        if (fail) {
            fail = false;
            throw new Error('simulated MongoDB claim write failure');
        }
        return insertOne.apply(this, args);
    });
    const first = await h.send();
    assert.equal(first.status, 500);
    assert.equal(h.verifyProof.mock.callCount(), 0);
    assert.equal(h.submitPayout.mock.callCount(), 0);
    assert.equal(await WebhookPRClaim.countDocuments(), 0);
    assertProcessed(await h.send());
    assert.equal(h.submitPayout.mock.callCount(), 1);
    assert.equal(await WebhookPRClaim.countDocuments(), 1);
});

test('known pre-effect Proof-of-Build failure makes the logical claim retryable', async t => {
    const h = await createHarness(t);
    h.verifyProof.mock.mockImplementationOnce(async () => { throw new Error('simulated GitHub read failure'); });
    assert.equal((await h.send()).status, 500);
    assert.equal((await WebhookPRClaim.findOne()).status, 'retryable');
    assert.equal(h.submitPayout.mock.callCount(), 0);
    assertProcessed(await h.send({ delivery: 'proof-retry-delivery' }));
    const claim = await WebhookPRClaim.findOne();
    assert.equal(claim.status, 'processed');
    assert.equal(claim.attempts, 2);
    assert.equal(h.submitPayout.mock.callCount(), 1);
});

test('failure to transition into payout submission cannot invoke Flow and remains retryable', async t => {
    const h = await createHarness(t);
    const findOneAndUpdate = WebhookPRClaim.findOneAndUpdate;
    let failTransition = true;
    t.mock.method(WebhookPRClaim, 'findOneAndUpdate', function (filter, update, options) {
        if (failTransition && update?.$set?.stage === 'submitting') {
            failTransition = false;
            throw new Error('simulated claim transition write failure');
        }
        return findOneAndUpdate.call(this, filter, update, options);
    });
    assert.equal((await h.send()).status, 500);
    assert.equal(h.submitPayout.mock.callCount(), 0);
    assert.equal((await WebhookPRClaim.findOne()).status, 'retryable');
    assertProcessed(await h.send({ delivery: 'transition-retry-delivery' }));
    assert.equal(h.submitPayout.mock.callCount(), 1);
    assert.equal((await WebhookPRClaim.findOne()).status, 'processed');
});

test('crashed pre-submission claim is atomically recovered after its lease expires', async t => {
    const h = await createHarness(t);
    await WebhookPRClaim.create({
        organizationId: String(h.organization._id), repositoryFullName: REPO, pullRequestNumber: 42,
        status: 'processing', stage: 'pre_submission', ownerToken: 'abandoned-pre-submission',
        leaseExpiresAt: new Date(0), attempts: 1
    });
    assertProcessed(await h.send({ delivery: 'stale-preflight-delivery' }));
    const claim = await WebhookPRClaim.findOne();
    assert.equal(claim.status, 'processed');
    assert.equal(claim.attempts, 2);
    assert.equal(h.submitPayout.mock.callCount(), 1);
});

test('expired claim after reputation side effects start cannot be reclaimed by a second worker', async t => {
    const h = await createHarness(t, { reputation: 0 });
    const enteredSave = deferred();
    const resumeSave = deferred();
    const originalSave = User.prototype.save;
    let contributorSaveCalls = 0;
    t.mock.method(User.prototype, 'save', async function (...args) {
        if (this.github === LOGIN) {
            contributorSaveCalls += 1;
            enteredSave.resolve();
            await resumeSave.promise;
        }
        return originalSave.apply(this, args);
    });

    const firstWorker = h.send({ delivery: 'stale-owner-first-delivery' });
    await enteredSave.promise;
    const claim = await WebhookPRClaim.findOne();
    assert.equal(claim.stage, 'effects_started');
    await WebhookPRClaim.updateOne({ _id: claim._id }, { $set: { leaseExpiresAt: new Date(0) } });

    const replacement = await h.send({ delivery: 'stale-owner-replacement-delivery' });
    assert.equal(replacement.status, 200);
    assert.equal(replacement.body.duplicate, true);
    assert.equal(replacement.body.flowStatus, 'indeterminate');
    assert.equal(h.submitPayout.mock.callCount(), 0);

    resumeSave.resolve();
    const original = await firstWorker;
    assert.equal(original.status, 500);
    assert.equal(contributorSaveCalls, 1);
    assert.equal(h.submitPayout.mock.callCount(), 0);
    assert.equal((await WebhookPRClaim.findOne()).status, 'indeterminate');
});

test('expired submitting claim becomes indeterminate and is never resubmitted', async t => {
    const h = await createHarness(t);
    await WebhookPRClaim.create({
        organizationId: String(h.organization._id), repositoryFullName: REPO, pullRequestNumber: 42,
        status: 'processing', stage: 'submitting', ownerToken: 'abandoned-submission',
        leaseExpiresAt: new Date(0), attempts: 1
    });
    const response = await h.send({ delivery: 'stale-submission-delivery' });
    assert.equal(response.status, 200);
    assert.equal(response.body.duplicate, true);
    assert.equal(response.body.flowStatus, 'indeterminate');
    assert.equal(h.verifyProof.mock.callCount(), 0);
    assert.equal(h.submitPayout.mock.callCount(), 0);
    assert.equal((await WebhookPRClaim.findOne()).status, 'indeterminate');
});

test('simulated ambiguous Flow acceptance followed by timeout is not automatically resubmitted', async t => {
    const h = await createHarness(t, { reputation: 0 });
    h.submitPayout.mock.mockImplementationOnce(async (address, amount) => {
        h.proposals.push({ address, amount, transactionId: 'a'.repeat(64) });
        throw new Error('Flow accepted the proposal but the response timed out');
    });
    const first = await h.send();
    assert.equal(first.status, 200);
    assert.equal(first.body.flowStatus, 'indeterminate');
    assert.equal((await WebhookDelivery.findOne()).status, 'processed');
    assert.equal(h.proposals.length, 1);
    const business = await h.snapshot();
    assert.equal((await h.send()).body.duplicate, true);
    assert.equal((await h.send({ delivery: ANOTHER_DELIVERY })).body.duplicate, true);
    assert.deepEqual(await h.snapshot(), business);
    assert.equal(h.getReputation.mock.callCount(), 1);
    assert.equal(h.writes.length, 1);
    // The test double records an accepted proposal and then throws. This is a
    // simulated unknown outcome; it does not prove an on-chain transaction occurred.
    assert.equal(h.submitPayout.mock.callCount(), 1);
    assert.equal(h.proposals.length, 1);
    assert.equal((await WebhookPRClaim.findOne()).status, 'indeterminate');
});

test('failed indeterminate-state write remains fenced and is recovered without resubmission', async t => {
    const h = await createHarness(t);
    h.submitPayout.mock.mockImplementationOnce(async (address, amount) => {
        h.proposals.push({ address, amount, transactionId: 'c'.repeat(64) });
        throw new Error('simulated unknown Flow outcome');
    });
    const findOneAndUpdate = WebhookPRClaim.findOneAndUpdate;
    let failIndeterminateWrite = true;
    t.mock.method(WebhookPRClaim, 'findOneAndUpdate', function (filter, update, options) {
        if (failIndeterminateWrite && update?.$set?.status === 'indeterminate') {
            failIndeterminateWrite = false;
            throw new Error('simulated claim status write failure');
        }
        return findOneAndUpdate.call(this, filter, update, options);
    });

    const first = await h.send();
    assert.equal(first.status, 200);
    let claim = await WebhookPRClaim.findOne();
    assert.equal(claim.status, 'processing');
    assert.equal(claim.stage, 'submitting');
    assert.equal((await h.send({ delivery: 'while-submitting-delivery' })).body.duplicate, true);
    assert.equal(h.submitPayout.mock.callCount(), 1);

    await WebhookPRClaim.collection.updateOne({ _id: claim._id }, { $set: { leaseExpiresAt: new Date(0) } });
    const recovered = await h.send({ delivery: 'stale-submitting-delivery' });
    assert.equal(recovered.body.duplicate, true);
    claim = await WebhookPRClaim.findOne();
    assert.equal(claim.status, 'indeterminate');
    assert.equal(h.submitPayout.mock.callCount(), 1);
    assert.equal(h.proposals.length, 1);
});

test('payout failure before submission is retryable without duplicate effects', async t => {
    const h = await createHarness(t, { reputation: 0 });
    h.submitPayout.mock.mockImplementationOnce(async () => {
        throw new PayoutSubmissionError('Payout was rejected before Flow submission.', 'pre_submission');
    });
    assert.equal((await h.send()).status, 500);
    assert.equal(h.proposals.length, 0);
    const business = await h.snapshot();
    assertProcessed(await h.send());
    assert.deepEqual(await h.snapshot(), business);
    assert.equal(h.writes.length, 1);
    assert.equal(h.getReputation.mock.callCount(), 1);
    assert.equal(h.submitPayout.mock.callCount(), 2);
    assert.equal(h.proposals.length, 1);
    assert.equal(await Payout.countDocuments(), 0, 'this route currently calls Flow directly');
    assert.equal(await WebhookPRClaim.countDocuments(), 1);
    const claim = await WebhookPRClaim.findOne();
    assert.equal(claim.status, 'processed');
    assert.equal(claim.attempts, 2);
});
