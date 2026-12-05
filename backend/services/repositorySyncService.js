import User from '../models/User.js';
import { syncIndex } from './contributionIndex.js';

/**
 * Reconcile every repository registered by an organization against GitHub.
 * This deliberately delegates to syncIndex so webhook and scheduled recovery
 * share the same idempotent ContributionEvent upserts and sync cursors.
 */
export async function syncRegisteredRepositories({
    UserModel = User,
    sync = syncIndex,
    token = process.env.GITHUB_PAT,
    now = new Date()
} = {}) {
    const organizations = await UserModel.find({
        role: 'organization',
        'repositories.0': { $exists: true }
    }).select('repositories').lean();

    // The same repository can be registered by more than one organization.
    // Search it once per scheduled run.
    const repositories = new Map();
    for (const organization of organizations) {
        for (const repository of organization.repositories || []) {
            const name = repository?.name?.trim();
            if (!name || !/^[^/]+\/[^/]+$/.test(name)) continue;
            const key = name.toLowerCase();
            if (!repositories.has(key)) repositories.set(key, name);
        }
    }

    const repoNames = [...repositories.values()];
    if (repoNames.length === 0) {
        return { skipped: true, repositoryCount: 0, reason: 'No registered repositories' };
    }

    const registeredKeys = new Set(repositories.keys());
    const headers = {
        Accept: 'application/vnd.github.v3+json',
        ...(token && { Authorization: `token ${token}` })
    };

    const syncResult = await sync({
        scopes: repoNames.map(name => ({
            key: `repo:${name.toLowerCase()}`,
            qualifier: `repo:${name}`
        })),
        detailFilter: {},
        registeredKeys,
        headers,
        fetchReviews: true,
        now
    });

    return {
        skipped: false,
        repositoryCount: repoNames.length,
        ...syncResult
    };
}
