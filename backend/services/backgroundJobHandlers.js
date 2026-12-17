import { computeOrgContributors, computeContributionScore } from './contributionService.js';
import { indexOrganizationRepositories } from './multiRepoIndexer.js';
import { syncRegisteredRepositories } from './repositorySyncService.js';
import { decryptGitHubToken } from './githubTokenService.js';

async function score(username, token) {
    const result = await computeContributionScore(username, token, { startTime: Date.now() });
    if (result.error || result.meta?.stale) throw new Error('Contribution scoring did not complete');
    return result;
}

export const backgroundJobHandlers = {
    async score({ username, encryptedToken }) {
        const token = encryptedToken ? decryptGitHubToken(encryptedToken) : process.env.GITHUB_PAT;
        return score(username, token);
    },
    async compare({ usernames, encryptedToken }) {
        const token = encryptedToken ? decryptGitHubToken(encryptedToken) : process.env.GITHUB_PAT;
        const comparison = [];
        for (const username of usernames) {
            comparison.push(await score(username, token));
        }
        comparison.sort((a, b) => (b.finalScore || 0) - (a.finalScore || 0));
        return { comparison, rankedBy: 'finalScore' };
    },
    async orgIndex({ orgId }) {
        const summary = await indexOrganizationRepositories(orgId);
        if (summary.failedCount) throw new Error('One or more repositories could not be indexed');
        return { summary };
    },
    async orgContributors({ orgId }) {
        const result = await computeOrgContributors(orgId, process.env.GITHUB_PAT, { throwOnError: true });
        if (result.meta?.stale) throw new Error('Organization scoring did not complete');
        return result;
    },
    async repositorySync() {
        const result = await syncRegisteredRepositories();
        if (result.stale) throw new Error('Repository reconciliation did not complete');
        const { repositoryCount, newEvents, alreadyIndexed, partial, skipped } = result;
        return { repositoryCount, newEvents, alreadyIndexed, partial, skipped };
    },
};
