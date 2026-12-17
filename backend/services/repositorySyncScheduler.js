import { randomUUID } from 'node:crypto';
import { logger as structuredLogger, withLogContext } from './logger.js';
import { syncRegisteredRepositories } from './repositorySyncService.js';

export const DEFAULT_REPOSITORY_SYNC_INTERVAL_MS = 6 * 60 * 60 * 1000;

export function repositorySyncInterval(value = process.env.REPOSITORY_SYNC_INTERVAL_MS) {
    const parsed = Number(value);
    return Number.isSafeInteger(parsed) && parsed > 0
        ? parsed
        : DEFAULT_REPOSITORY_SYNC_INTERVAL_MS;
}

/**
 * Starts one immediate reconciliation followed by recurring syncs.
 * The in-process guard prevents overlapping runs within this server process.
 * ContributionEvent's unique repo/PR index protects writes from duplicate runs.
 */
export function startRepositorySyncScheduler({
    sync = syncRegisteredRepositories,
    intervalMs = repositorySyncInterval(),
    setIntervalFn = setInterval,
    clearIntervalFn = clearInterval,
    logger = structuredLogger
} = {}) {
    let runningPromise = null;

    const run = () => {
        if (runningPromise) return runningPromise;
        runningPromise = withLogContext({ jobId: randomUUID() }, async () => {
            try {
                logger.info?.('repository_sync.started');
                const result = await sync();
                logger.info?.('repository_sync.completed', {
                    repositoryCount: result.repositoryCount ?? 0,
                    newEvents: result.newEvents ?? 0,
                    alreadyIndexed: result.alreadyIndexed ?? 0,
                    stale: result.stale ?? false,
                    partial: result.partial ?? false
                });
            } catch {
                logger.error?.('repository_sync.failed');
            }
        }).finally(() => {
            runningPromise = null;
        });
        return runningPromise;
    };

    const timer = setIntervalFn(run, intervalMs);
    timer.unref?.();
    void run();

    // Stop future runs and wait for the active reconciliation to finish.
    return async () => {
        clearIntervalFn(timer);
        if (runningPromise) await runningPromise;
    };
}
