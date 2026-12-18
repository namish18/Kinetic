
import './config/loadEnv.js'; // Must stay first: validates configuration before other modules load.

import express from 'express';
import mongoose from 'mongoose';
import { apiErrorHandler, logger, requestLogger } from './services/logger.js';
import cors from 'cors';
import path from 'path';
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
import jobRoutes from './routes/jobs.js';
import webhookRoutes from './routes/webhook.js';
import { createApiRateLimiters } from './middleware/rateLimit.js';

import { stopHelia } from './services/didService.js';
import { ensureAlgorithmVersion } from './services/contributionService.js';
import { startRepositorySyncScheduler } from './services/repositorySyncScheduler.js';

// Environment variables are loaded and validated by config/loadEnv.js.

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

import BackgroundJob from './models/BackgroundJob.js';
import { enqueueJob, startBackgroundWorker } from './services/backgroundJobs.js';
import { backgroundJobHandlers } from './services/backgroundJobHandlers.js';

let stopBackgroundWorker = async () => {};
let stopRepositorySync = () => {};

const startup = connectDB().then(async () => {
    if (process.env.NODE_ENV !== 'test') {
        await BackgroundJob.init();
        stopBackgroundWorker = startBackgroundWorker(backgroundJobHandlers);
        stopRepositorySync = startRepositorySyncScheduler({
            sync: () => enqueueJob('repositorySync', null, {}),
        });
    }
}).catch(error => {
    logger.error('server.startup.failed', { message: error.message });
    process.exit(1);
});

// Seed the active scoring algorithm version and include it in shutdown draining.
const algorithmReady = ensureAlgorithmVersion()
    .then(() => logger.info('scoring.algorithm.ready'))
    .catch(() => logger.error('scoring.algorithm.seed_failed'));

const app = express();

app.use('/api', requestLogger);

const isProduction = process.env.NODE_ENV === 'production';
const proxyHops = Number(process.env.TRUST_PROXY_HOPS ?? 1);
app.set('trust proxy', proxyHops);

const allowedOrigins = (isProduction ? process.env.CORS_ORIGINS : (process.env.CORS_ORIGINS || process.env.FRONTEND_URL || 'http://localhost:3000'))
    .split(',')
    .map((origin) => origin.trim())
    .filter(Boolean);

const sessionMaxAgeMs = Number(process.env.SESSION_MAX_AGE_MS || 86400000);
const usePersistentSessions = isProduction || process.env.SESSION_STORE === 'mongo';
const sessionOptions = {
    name: 'kinetic.sid',
    secret: process.env.SESSION_SECRET,
    resave: false,
    saveUninitialized: false,
    cookie: {
        httpOnly: true,
        sameSite: 'lax',
        secure: isProduction,
        maxAge: sessionMaxAgeMs,
    },
};
if (usePersistentSessions) {
    sessionOptions.store = new MongoSessionStore({ ttlMs: sessionMaxAgeMs });
} else {
    logger.warn('session.memory_store.development_only');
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
        origin: allowedOrigins,
        credentials: true,
    })
);

// Production requests must arrive over TLS. Health probes are intentionally
// exempt so load balancers can check a container before TLS termination is ready.
const HEALTH_PATHS = new Set(['/health', '/health/ready']);
if (isProduction) {
    app.use((req, res, next) => {
        if (req.secure || HEALTH_PATHS.has(req.path)) return next();
        return res.status(403).json({ error: 'HTTPS is required in production.' });
    });
}

app.use(passport.initialize());
app.use(passport.session());

// Rate limiting (SEC-08). Buckets, tightest first in effect: auth and the
// public scoring/compare endpoints (which trigger GitHub queries) are
// stricter than the general API; webhooks have their own generous bucket
// and are exempt from the general one so legitimate GitHub deliveries are
// not dropped. Health probes sit outside /api and stay unlimited.
const rateLimiters = createApiRateLimiters();
app.use('/api', rateLimiters.api);
app.use('/api/auth', rateLimiters.auth);
app.use(
    [
        '/api/contribution/score',
        '/api/contribution/compare',
        '/api/contribution/me',
        '/api/contribution/credentials/verify',
        '/api/kinetic',
        '/api/org/repositories/index',
    ],
    rateLimiters.scoring
);
app.use('/api/webhook', rateLimiters.webhook);

app.use('/api/org/funding-epochs', fundingEpochRoutes);
app.use('/api/auth', authRoutes);
app.use('/api/contribution', contributionRoutes);
app.use('/api/kinetic', kineticRoutes);
app.use('/api/org', orgRoutes);
app.use('/api/org/payouts', payoutLifecycleRoutes);
app.use('/api/org/treasury', treasuryAccountingRoutes);
app.use('/api/webhook', webhookRoutes);
app.use('/api/jobs', jobRoutes);

app.get('/health', (_req, res) => {
    res.status(200).json({
        status: 'ok',
        uptimeSeconds: Math.round(process.uptime()),
        environment: process.env.NODE_ENV || 'development',
    });
});

app.get('/health/ready', (_req, res) => {
    const mongoConnected = mongoose.connection.readyState === 1;
    res.status(mongoConnected ? 200 : 503).json({
        status: mongoConnected ? 'ready' : 'not-ready',
        checks: {
            mongo: mongoConnected ? 'up' : 'down',
            sessionStore: usePersistentSessions ? 'mongo' : 'memory',
        },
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

app.use(apiErrorHandler);

const PORT = process.env.PORT || 5000;

// Only start the HTTP listener when server.js is executed directly.
const SHUTDOWN_TIMEOUT_MS = Number(process.env.SHUTDOWN_TIMEOUT_MS || 10000);
let server;
if (process.env.NODE_ENV !== 'test') {
    server = app.listen(PORT, () => {
        logger.info('server.listening', { port: Number(PORT) });
    });
}

let shuttingDown = false;
async function shutdown(signal) {
    if (shuttingDown) return;
    shuttingDown = true;
    logger.info('server.shutdown.started', { signal });
    const deadline = setTimeout(() => {
        logger.error('server.shutdown.timeout', { timeoutMs: SHUTDOWN_TIMEOUT_MS });
        process.exit(1);
    }, SHUTDOWN_TIMEOUT_MS);
    deadline.unref();

    try {
        // Finish initialization before stopping resources it may have started.
        await startup;
        await algorithmReady;

        // Stop scheduled reconciliation, then stop accepting HTTP work and
        // drain in-flight requests before draining the background worker.
        await stopRepositorySync();
        if (server) {
            await new Promise((resolve, reject) => {
                server.close((error) => error ? reject(error) : resolve());
                server.closeIdleConnections?.();
            });
        }
        await stopBackgroundWorker();

        await stopHelia();
        await mongoose.connection.close(false);
        clearTimeout(deadline);
        logger.info('server.shutdown.completed');
        process.exit(0);
    } catch (error) {
        logger.error('server.shutdown.failed', { message: error.message });
        process.exit(1);
    }
}

process.on('SIGTERM', () => void shutdown('SIGTERM'));
process.on('SIGINT', () => void shutdown('SIGINT'));

export default app;
