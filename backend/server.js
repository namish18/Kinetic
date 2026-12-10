
import './config/loadEnv.js'; // Must stay first: validates configuration before other modules load.

import express from 'express';
import cors from 'cors';
import path from 'path';
import { fileURLToPath } from 'url';
import passport from 'passport';
import session from 'express-session';
import connectDB from './config/connectdb.js';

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

connectDB().then(async () => {
    if (process.env.NODE_ENV !== 'test') {
        await BackgroundJob.init();
        stopBackgroundWorker = startBackgroundWorker(backgroundJobHandlers);
        stopRepositorySync = startRepositorySyncScheduler({
            sync: () => enqueueJob('repositorySync', null, {}),
        });
    }
}).catch(error => {
    console.error('Background job startup failed:', error.message);
    process.exit(1);
});

// Seed the active scoring algorithm version.
ensureAlgorithmVersion()
    .then(v => console.log(`Algorithm version active: ${v.version}`))
    .catch(e => console.error('Algorithm version seed failed:', e.message));

const app = express();

app.use(
    session({
        secret: process.env.SESSION_SECRET,
        resave: false,
        saveUninitialized: false,
    })
);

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
        origin: process.env.FRONTEND_URL || 'http://localhost:3000',
        credentials: true,
    })
);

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
app.use('/api/jobs', jobRoutes);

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

// Only start the HTTP listener when server.js is executed directly.
if (process.env.NODE_ENV !== 'test') {
    app.listen(PORT, () => {
        console.log(
            `Server running in ${process.env.NODE_ENV || 'development'} mode on port ${PORT}`
        );
    });
}

// Graceful shutdown
async function shutdown(signal) {
    console.log(`\n${signal} received — shutting down gracefully...`);
    stopRepositorySync();
    await stopBackgroundWorker();
    await stopHelia();
    process.exit(0);
}

process.on('SIGTERM', () => shutdown('SIGTERM'));
process.on('SIGINT', () => shutdown('SIGINT'));

export default app;
