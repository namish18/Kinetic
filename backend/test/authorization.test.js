import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import User from '../models/User.js';
import { requireRole } from '../middleware/authorization.js';

function responseRecorder() {
    return {
        statusCode: null,
        body: null,
        status(code) { this.statusCode = code; return this; },
        json(body) { this.body = body; return this; },
    };
}

describe('SEC-03 role-based authorization', () => {
    it('allows an organization account to reach an organization-only handler', async (t) => {
        const account = { role: 'organization' };
        t.mock.method(User, 'findById', () => Promise.resolve(account));
        const req = { user: { id: '507f1f77bcf86cd799439011', role: 'contributor' } };
        const res = responseRecorder();
        let nextCalls = 0;

        await requireRole('organization')(req, res, () => { nextCalls += 1; });

        assert.equal(nextCalls, 1);
        assert.equal(req.account, account);
        assert.equal(res.statusCode, null);
    });

    it('rejects a contributor even when the JWT claims organization role', async (t) => {
        t.mock.method(User, 'findById', () => Promise.resolve({ role: 'contributor' }));
        const req = { user: { id: '507f1f77bcf86cd799439011', role: 'organization' } };
        const res = responseRecorder();
        let nextCalls = 0;

        await requireRole('organization')(req, res, () => { nextCalls += 1; });

        assert.equal(res.statusCode, 403);
        assert.deepEqual(res.body.requiredRoles, ['organization']);
        assert.equal(nextCalls, 0);
    });

    it('rejects a deleted account instead of trusting a still-valid token', async (t) => {
        t.mock.method(User, 'findById', () => Promise.resolve(null));
        const req = { user: { id: '507f1f77bcf86cd799439011' } };
        const res = responseRecorder();

        await requireRole('contributor')(req, res, () => assert.fail('next must not run'));

        assert.equal(res.statusCode, 401);
    });

    it('rejects requests without an authenticated identity', async () => {
        const res = responseRecorder();

        await requireRole('contributor')({}, res, () => assert.fail('next must not run'));

        assert.equal(res.statusCode, 401);
    });

    it('does not swallow database failures', async (t) => {
        const failure = new Error('database unavailable');
        t.mock.method(User, 'findById', () => Promise.reject(failure));
        const res = responseRecorder();
        let forwarded;

        await requireRole('organization')(
            { user: { id: '507f1f77bcf86cd799439011' } },
            res,
            error => { forwarded = error; }
        );

        assert.equal(forwarded, failure);
    });
});
