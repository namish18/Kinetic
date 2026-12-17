import test from 'node:test';
import assert from 'node:assert/strict';
import mongoose from 'mongoose';
import { MongoMemoryServer } from 'mongodb-memory-server';
import { MongoSessionStore } from '../config/sessionStore.js';

test('MongoSessionStore persists, touches, expires and destroys sessions', async () => {
    const mongo = await MongoMemoryServer.create();
    const store = new MongoSessionStore({ ttlMs: 60_000 });

    try {
        await mongoose.connect(mongo.getUri());
        const original = {
            cookie: { expires: new Date(Date.now() + 60_000) },
            passport: { user: 'contributor-1' },
        };
        const call = (method, ...args) => new Promise((resolve, reject) => {
            store[method](...args, (error, value) => error ? reject(error) : resolve(value));
        });

        await call('set', 'session-1', original);
        assert.deepEqual(await call('get', 'session-1'), original);
        assert.equal(await call('length'), 1);

        const touched = {
            cookie: { expires: new Date(Date.now() + 120_000) },
            passport: { user: 'contributor-1' },
        };
        await call('touch', 'session-1', touched);
        assert.deepEqual(await call('get', 'session-1'), original);

        await call('set', 'expired-session', {
            cookie: { expires: new Date(Date.now() - 1_000) },
        });
        assert.equal(await call('get', 'expired-session'), null);
        assert.equal(await call('length'), 1);

        await call('destroy', 'session-1');
        assert.equal(await call('get', 'session-1'), null);
        await call('clear');
        assert.equal(await call('length'), 0);
    } finally {
        await mongoose.disconnect();
        await mongo.stop();
    }
});
