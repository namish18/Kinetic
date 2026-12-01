import { afterEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import User from '../models/User.js';
import { requireRole } from '../middleware/auth.js';

const originalFindById = User.findById;

afterEach(() => {
    User.findById = originalFindById;
});

function responseRecorder() {
    return {
        statusCode: 200,
        body: null,
        status(code) {
            this.statusCode = code;
            return this;
        },
        json(body) {
            this.body = body;
            return this;
        }
    };
}

describe('SEC-03: database-backed role authorization', () => {
    it('allows an organization account on organization-only endpoints', async () => {
        const account = { _id: 'org-id', role: 'organization' };
        User.findById = async id => {
            assert.equal(id, 'org-id');
            return account;
        };

        const req = { user: { id: 'org-id', role: 'contributor' } };
        const res = responseRecorder();
        let continued = false;

        await requireRole('organization')(req, res, () => {
            continued = true;
        });

        assert.equal(continued, true);
        assert.equal(req.account, account);
        assert.equal(res.statusCode, 200);
    });

    it('rejects a contributor from organization-only endpoints', async () => {
        User.findById = async () => ({ _id: 'user-id', role: 'contributor' });

        const req = { user: { id: 'user-id', role: 'organization' } };
        const res = responseRecorder();
        let continued = false;

        await requireRole('organization')(req, res, () => {
            continued = true;
        });

        assert.equal(continued, false);
        assert.equal(res.statusCode, 403);
        assert.deepEqual(res.body.requiredRoles, ['organization']);
    });

    it('rejects a missing account instead of trusting stale JWT role claims', async () => {
        User.findById = async () => null;

        const req = { user: { id: 'deleted-user', role: 'organization' } };
        const res = responseRecorder();
        let continued = false;

        await requireRole('organization')(req, res, () => {
            continued = true;
        });

        assert.equal(continued, false);
        assert.equal(res.statusCode, 404);
    });

    it('allows a contributor on contributor-only endpoints', async () => {
        const account = { _id: 'contributor-id', role: 'contributor' };
        User.findById = async () => account;

        const req = { user: { id: 'contributor-id' } };
        const res = responseRecorder();
        let continued = false;

        await requireRole('contributor')(req, res, () => {
            continued = true;
        });

        assert.equal(continued, true);
        assert.equal(req.account, account);
    });

    it('forwards database errors to Express error handling', async () => {
        const databaseError = new Error('database unavailable');
        User.findById = async () => {
            throw databaseError;
        };

        const req = { user: { id: 'user-id' } };
        const res = responseRecorder();
        let forwardedError;

        await requireRole('organization')(req, res, error => {
            forwardedError = error;
        });

        assert.equal(forwardedError, databaseError);
    });

    it('rejects invalid role configuration', () => {
        assert.throws(() => requireRole(), TypeError);
        assert.throws(() => requireRole('admin'), TypeError);
    });
});
