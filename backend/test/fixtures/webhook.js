import { createHash, createHmac } from 'node:crypto';

// Public, deterministic test data. Never use these values in a deployment.
export const SECRET = createHash('sha256').update('Kinetic TEST-03 webhook fixture').digest('hex');
export const REPO = 'kinetic-fixtures/webhook-tests';
export const LOGIN = 'fixture-contributor';
export const WALLET = '0x0123456789abcdef';
export const HEAD = createHash('sha1').update('TEST-03 PR head').digest('hex');
export const MERGE = createHash('sha1').update('TEST-03 merge commit').digest('hex');
export const DELIVERY = '00000000-0000-4000-8000-000000000135';
export const ANOTHER_DELIVERY = '00000000-0000-4000-8000-000000000136';

export function mergedPullRequest() {
    return {
        action: 'closed', number: 42,
        repository: { id: 135, name: 'webhook-tests', full_name: REPO, owner: { login: 'kinetic-fixtures' } },
        sender: { id: 1351, login: LOGIN },
        pull_request: {
            id: 13542, number: 42, state: 'closed', merged: true,
            title: 'Verify webhook delivery integrity',
            body: 'Exercise the merged pull request flow.',
            html_url: `https://github.com/${REPO}/pull/42`,
            user: { id: 1351, login: LOGIN },
            base: { ref: 'main', repo: { full_name: REPO } },
            head: { ref: 'test/webhook', sha: HEAD, repo: { full_name: REPO } },
            merge_commit_sha: MERGE,
            created_at: '2026-12-01T09:00:00Z', merged_at: '2026-12-02T10:00:00Z',
            additions: 120, deletions: 30, changed_files: 5, commits: 3,
            comments: 2, review_comments: 4, labels: [{ name: 'security' }],
        },
    };
}

export function unmergedPullRequest(action = 'closed') {
    const payload = mergedPullRequest();
    payload.action = action;
    Object.assign(payload.pull_request, {
        state: action === 'opened' ? 'open' : 'closed',
        merged: false, merged_at: null, merge_commit_sha: null,
    });
    return payload;
}

export function workflowRun(overrides = {}) {
    return {
        id: 13501, workflow_id: 135, run_number: 1, run_attempt: 1,
        head_sha: HEAD, event: 'pull_request', status: 'completed', conclusion: 'success',
        ...overrides,
    };
}

export function sign(raw, secret = SECRET) {
    return `sha256=${createHmac('sha256', secret).update(raw).digest('hex')}`;
}

export const malformedJson = '{"action":"closed","pull_request":';

// Each factory returns fresh data so mutations cannot leak between tests.
export const incompletePayloads = {
    'missing action': payload => { delete payload.action; },
    'missing pull_request': payload => { delete payload.pull_request; },
    'missing repository': payload => { delete payload.repository; },
    'missing repository full_name': payload => { delete payload.repository.full_name; },
    'missing PR number': payload => { delete payload.pull_request.number; },
    'missing contributor': payload => { delete payload.pull_request.user; },
    'missing contributor login': payload => { delete payload.pull_request.user.login; },
    'missing base branch': payload => { delete payload.pull_request.base; },
    'string PR number': payload => { payload.pull_request.number = '42'; },
    'object contributor login': payload => { payload.pull_request.user.login = { $ne: null }; },
    'numeric contributor login': payload => { payload.pull_request.user.login = 1351; },
    'object repository name': payload => { payload.repository.full_name = { $ne: null }; },
    'string merged flag': payload => { payload.pull_request.merged = 'true'; },
    'array pull_request': payload => { payload.pull_request = []; },
    'string additions': payload => { payload.pull_request.additions = '120'; },
    'object labels': payload => { payload.pull_request.labels = {}; },
    'null label': payload => { payload.pull_request.labels = [null]; },
};
