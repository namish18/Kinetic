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
    logger = console
} = {}) {
    let running = false;

    const run = async () => {
        if (running) return;
        running = true;
        try {
            const result = await sync();
            logger.info?.('[repository-sync] Completed', {
                repositoryCount: result.repositoryCount ?? 0,
                newEvents: result.newEvents ?? 0,
                alreadyIndexed: result.alreadyIndexed ?? 0,
                stale: result.stale ?? false,
                partial: result.partial ?? false
            });
        } catch (error) {
            logger.error?.('[repository-sync] Failed:', error.message);
        } finally {
            running = false;
        }
    };

    const timer = setIntervalFn(run, intervalMs);
    timer.unref?.();
    void run();

    return () => clearIntervalFn(timer);
}
