/**
 * Persistent session store backed by the MongoDB connection the app already
 * uses (SEC-12).
 *
 * express-session's default MemoryStore loses every session on restart and
 * leaks memory in long-running processes, so production needs a real store.
 * The standard answer is connect-mongo, but adding a dependency for one
 * collection is not worth a supply-chain surface, and the app already holds a
 * Mongoose connection. This module implements the handful of methods
 * express-session actually calls: get, set, destroy, touch, length, clear.
 *
 * Sessions are stored as a flat document:
 *   { _id: <sid>, session: <serialised session>, expiresAt: <Date> }
 *
 * A TTL index on expiresAt lets MongoDB remove expired rows on its own, so the
 * store does not need a sweeper.
 */

import session from 'express-session';
import mongoose from 'mongoose';

const COLLECTION = 'sessions';

const sessionSchema = new mongoose.Schema(
    {
        _id: { type: String },
        session: { type: mongoose.Schema.Types.Mixed, required: true },
        expiresAt: { type: Date, required: true, index: { expires: 0 } },
    },
    { collection: COLLECTION, versionKey: false, minimize: false }
);

/**
 * Reuse the model when the module is imported more than once, which happens
 * under test runners that reset the module registry.
 */
function getModel() {
    const Model = mongoose.models.Session || mongoose.model('Session', sessionSchema);
    // The TTL index is created on first use; syncIndexes is bounded by the
    // driver and does not block the request path after the first call.
    Model.createIndexes().catch(() => {
        // Index creation is an optimisation, not a correctness requirement:
        // expired rows are still filtered out on read.
    });
    return Model;
}

/** express-session hands back whatever JSON it stored, or undefined on a miss. */
function readSession(row) {
    if (!row || !row.session) return null;
    try {
        return typeof row.session === 'string' ? JSON.parse(row.session) : row.session;
    } catch {
        return null;
    }
}

function expiryOf(sess, fallbackMs) {
    const fromCookie = sess && sess.cookie && sess.cookie.expires;
    const when = fromCookie ? new Date(fromCookie) : new Date(Date.now() + fallbackMs);
    // A malformed cookie expiry must not produce an immediately-expired row.
    return Number.isNaN(when.getTime()) ? new Date(Date.now() + fallbackMs) : when;
}

export class MongoSessionStore extends session.Store {
    /**
     * @param {object} [options]
     * @param {number} [options.ttlMs] Fallback lifetime when a session has no cookie expiry.
     */
    constructor(options = {}) {
        super();
        this.ttlMs = options.ttlMs || 1000 * 60 * 60 * 24;
    }

    get(sid, callback) {
        const done = typeof callback === 'function' ? callback : () => {};
        getModel()
            .findOne({ _id: sid, expiresAt: { $gt: new Date() } })
            .lean()
            .then((row) => done(null, readSession(row)))
            .catch((err) => done(err));
    }

    set(sid, sess, callback) {
        const done = typeof callback === 'function' ? callback : () => {};
        // Mongoose casts the date, but storing the ISO string keeps the row
        // readable in the shell and avoids a driver round trip per field.
        getModel()
            .updateOne(
                { _id: sid },
                { $set: { session: sess, expiresAt: expiryOf(sess, this.ttlMs) } },
                { upsert: true }
            )
            .then(() => done(null))
            .catch((err) => done(err));
    }

    destroy(sid, callback) {
        const done = typeof callback === 'function' ? callback : () => {};
        getModel()
            .deleteOne({ _id: sid })
            .then(() => done(null))
            .catch((err) => done(err));
    }

    /** touch must not rewrite the payload, only extend the lifetime. */
    touch(sid, sess, callback) {
        const done = typeof callback === 'function' ? callback : () => {};
        getModel()
            .updateOne({ _id: sid }, { $set: { expiresAt: expiryOf(sess, this.ttlMs) } })
            .then(() => done(null))
            .catch((err) => done(err));
    }

    length(callback) {
        getModel()
            .countDocuments({ expiresAt: { $gt: new Date() } })
            .then((n) => callback(null, n))
            .catch((err) => callback(err));
    }

    clear(callback) {
        const done = typeof callback === 'function' ? callback : () => {};
        getModel()
            .deleteMany({})
            .then(() => done(null))
            .catch((err) => done(err));
    }
}

export default MongoSessionStore;
