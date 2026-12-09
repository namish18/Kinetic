
import './config/loadEnv.js'; // Must stay first: validates configuration before other modules load.

import express from 'express';
import cors from 'cors';
import path from 'path';
import mongoose from 'mongoose';
import { fileURLToPath } from 'url';
import passport from 'passport';
import session from 'express-session';
import connectDB from './config/connectdb.js';
import { MongoSessionStore } from './config/sessionStore.js';

import './config/passport.js';

import authRoutes from './routes/auth.js';
import contributionRoutes from './routes/contribution.js';
import kineticRoutes from './routes/kinetic.js';
import orgRoutes from './routes/repo.js';
import fundingEpochRoutes from './routes/fundingEpoch.js';
import payoutLifecycleRoutes from './routes/payoutLifecycle.js';
import treasuryAccountingRoutes from './routes/treasuryAccounting.js';
import webhookRoutes from './routes/webhook.js';

import { stopHelia } from './services/didService.js';
import { ensureAlgorithmVersion } from './services/contributionService.js';
import { startRepositorySyncScheduler } from './services/repositorySyncScheduler.js';

// Environment variables are loaded and validated by config/loadEnv.js.

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

let stopRepositorySync = () => {};

connectDB().then(() => {
    if (process.env.NODE_ENV !== 'test') {
        stopRepositorySync = startRepositorySyncScheduler();
    }
});

// Seed the active scoring algorithm version.
ensureAlgorithmVersion()
    .then(v => console.log(`Algorithm version active: ${v.version}`))
    .catch(e => console.error('Algorithm version seed failed:', e.message));

const app = express();

const isProduction = process.env.NODE_ENV === 'production';

// Behind a load balancer the client protocol arrives in X-Forwarded-Proto, so
// express only treats the connection as secure once the proxy count is known.
app.set('trust proxy', Number(process.env.TRUST_PROXY_HOPS ?? 1));

// Explicit allow-list. In production, config/env.js has already refused to boot
// without CORS_ORIGINS, so the localhost fallback can only be reached in
// development (SEC-12).
const allowedOrigins = (process.env.CORS_ORIGINS || '')
    .split(',')
    .map((origin) => origin.trim())
    .filter(Boolean);
const corsOrigins = allowedOrigins.length
    ? allowedOrigins
    : [process.env.FRONTEND_URL || 'http://localhost:3000'];

const sessionMaxAgeMs = Number(process.env.SESSION_MAX_AGE_MS) || 1000 * 60 * 60 * 24;
const usePersistentSessions = isProduction || process.env.SESSION_STORE === 'mongo';

const sessionOptions = {
    name: 'kinetic.sid',
    secret: process.env.SESSION_SECRET,
    resave: false,
    saveUninitialized: false,
    // Trust the proxy for cookie security decisions, matching trust proxy above.
    proxy: true,
    cookie: {
        httpOnly: true,
        sameSite: 'lax',
        secure: isProduction,
        maxAge: sessionMaxAgeMs,
    },
};

if (usePersistentSessions) {
    // A restart must not log everyone out, and two instances must share state.
    sessionOptions.store = new MongoSessionStore({ ttlMs: sessionMaxAgeMs });
} else {
    console.warn(
        'Sessions are held in process memory. Set SESSION_STORE=mongo to persist them; memory storage is development only.'
    );
}

app.use(session(sessionOptions));

app.use(
    express.json({
        verify: (req, res, buf) => {
            req.rawBody = buf;
        },
    })
);

app.use(express.urlencoded({ extended: true }));

app.use(
    cors({
        origin: corsOrigins,
        credentials: true,
    })
);

// Health checks stay reachable over plain HTTP so a load balancer can probe a
// container before a certificate is in place. Everything else must arrive over
// TLS in production (SEC-12).
const HEALTH_PATHS = new Set(['/health', '/health/ready']);

if (isProduction) {
    app.use((req, res, next) => {
        if (req.secure || HEALTH_PATHS.has(req.path)) return next();
        // Refuse rather than redirect: a redirect would re-send the request,
        // including its body, over a channel the client did not choose.
        res.status(403).json({ error: 'HTTPS is required in production.' });
    });
}

app.get('/health', (req, res) => {
    res.json({
        status: 'ok',
        uptimeSeconds: Math.round(process.uptime()),
        environment: process.env.NODE_ENV || 'development',
    });
});

app.get('/health/ready', (req, res) => {
    // readyState 1 means the driver holds a live connection; anything else means
    // this instance cannot serve writes and should be taken out of rotation.
    const mongoConnected = mongoose.connection.readyState === 1;
    res.status(mongoConnected ? 200 : 503).json({
        status: mongoConnected ? 'ready' : 'not-ready',
        checks: {
            mongo: mongoConnected ? 'up' : 'down',
            sessionStore: usePersistentSessions ? 'mongo' : 'memory',
        },
    });
});

app.use(passport.initialize());
app.use(passport.session());

app.use('/api/org/funding-epochs', fundingEpochRoutes);
app.use('/api/auth', authRoutes);
app.use('/api/contribution', contributionRoutes);
app.use('/api/kinetic', kineticRoutes);
app.use('/api/org', orgRoutes);
app.use('/api/org/payouts', payoutLifecycleRoutes);
app.use('/api/org/treasury', treasuryAccountingRoutes);
app.use('/api/webhook', webhookRoutes);

app.get('/health', (req, res) => {
    res.status(200).json({
        status: 'ok',
        message: 'Kinetic Backend is healthy',
    });
});

// Static frontend
app.use(express.static(path.join(__dirname, '..', 'frontend')));

// API information
app.get('/api', (_req, res) => {
    res.json({
        message: 'Kinetic DID Identity API',
        stack: {
            didGeneration: 'key-did-provider-ed25519 (Ceramic / Protocol Labs)',
            didResolution: 'key-did-resolver (Ceramic / Protocol Labs)',
            ipfsStorage: 'Helia in-process node (Protocol Labs) — no account needed',
        },
        endpoints: {
            'GET /api/auth/github': 'Begin GitHub OAuth flow',
            'GET /api/auth/github/callback': 'OAuth callback',
            'POST /api/auth/register-did': 'Register contributor-controlled DID with proof of possession',
            'GET /api/auth/me': 'Current user profile (JWT required)',
            'GET /api/auth/did/:username': 'Resolve DID by GitHub username (public)',
            'GET /api/auth/did-resolve/self': 'Re-resolve your DID live (JWT required)',
            'PUT /api/auth/wallet': 'Link Flow wallet address (JWT required)',
            'GET /api/auth/logout': 'Logout',
        },
    });
});

const PORT = process.env.PORT || 5000;
const SHUTDOWN_TIMEOUT_MS = Number(process.env.SHUTDOWN_TIMEOUT_MS) || 10000;

let server;

// Only start the HTTP listener when server.js is executed directly.
if (process.env.NODE_ENV !== 'test') {
    server = app.listen(PORT, () => {
        console.log(
            `Server running in ${process.env.NODE_ENV || 'development'} mode on port ${PORT}`
        );
        if (isProduction) {
            console.log(`CORS origin allow-list: ${corsOrigins.join(', ')}`);
        }
    });
}

let shuttingDown = false;

// Graceful shutdown: stop accepting work, let in-flight requests finish, then
// release the subsystems that hold resources (SEC-12).
async function shutdown(signal) {
    if (shuttingDown) return; // A second signal must not start a second teardown.
    shuttingDown = true;
    console.log(`\n${signal} received — shutting down gracefully...`);

    // Hard deadline, so one wedged connection cannot keep the container alive
    // until the orchestrator kills it.
    const forceExit = setTimeout(() => {
        console.error(`Graceful shutdown exceeded ${SHUTDOWN_TIMEOUT_MS} ms, exiting.`);
        process.exit(1);
    }, SHUTDOWN_TIMEOUT_MS);
    forceExit.unref();

    try {
        stopRepositorySync();

        if (server) {
            // Drop idle keep-alive sockets first; otherwise they hold close() open.
            if (typeof server.closeIdleConnections === 'function') {
                server.closeIdleConnections();
            }
            await new Promise((resolve, reject) => {
                server.close((err) => (err ? reject(err) : resolve()));
            });
        }

        await stopHelia();
        await mongoose.connection.close(false);
        clearTimeout(forceExit);
        console.log('Shutdown complete.');
        process.exit(0);
    } catch (err) {
        console.error('Shutdown failed:', err.message);
        process.exit(1);
    }
}

process.on('SIGTERM', () => shutdown('SIGTERM'));
process.on('SIGINT', () => shutdown('SIGINT'));

export default app;
