import { githubRequest, githubNextLink, GitHubApiError } from './githubRequest.js';
import User from '../models/User.js';
import Contribution from '../models/Contribution.js';

/**
 * Fetch merged/closed PRs for a single repository from GitHub API
 */
export async function fetchRepoPullRequests(repoName, pat = process.env.GITHUB_PAT, targetBranches = ['main']) {
    const headers = {
        'Accept': 'application/vnd.github+json',
        'User-Agent': 'Kinetic-MultiRepo-Indexer'
    };
    if (pat) {
        headers['Authorization'] = `Bearer ${pat}`;
    }

    const pulls = [];
    const seen = new Set();
    let url = `https://api.github.com/repos/${repoName}/pulls?state=closed&per_page=50`;
    while (url) {
        const res = await githubRequest(url, { headers });
        if (!res.ok) throw new GitHubApiError('GITHUB_REQUEST_FAILED', 'Could not list repository pull requests', { githubStatus: res.status });
        const page = await res.json();
        if (!Array.isArray(page)) throw new GitHubApiError('GITHUB_INVALID_RESPONSE', 'Invalid GitHub pull request list');
        pulls.push(...page);
        url = githubNextLink(res, url, seen);
    }

    // Filter to merged PRs targeting configured branches (or all merged if targetBranches is empty)
    return pulls.filter(pr => {
        if (!pr.merged_at) return false;
        if (!targetBranches || targetBranches.length === 0) return true;
        return targetBranches.includes(pr.base?.ref);
    });
}

/**
 * Index a single repository with atomic upserts for idempotency
 */
export async function indexSingleRepository({ orgId, repo, pat, fetcher = fetchRepoPullRequests }) {
    const repoId = repo.name;
    const targetBranches = repo.targetBranches || ['main'];
    const pulls = await fetcher(repoId, pat, targetBranches);

    let newCount = 0;
    let updatedCount = 0;

    for (const pr of pulls) {
        const contributionId = `pr_${pr.number}`;
        const contributorUsername = pr.user?.login || 'unknown';

        const filter = { orgId, repoId, contributionId };
        const update = {
            $set: {
                orgId,
                repoId,
                contributionId,
                type: 'pull_request',
                contributorUsername,
                title: pr.title || '',
                url: pr.html_url || '',
                branch: pr.base?.ref || 'main',
                state: 'merged',
                mergedAt: pr.merged_at ? new Date(pr.merged_at) : null,
                metadata: {
                    prNumber: pr.number,
                    headSha: pr.head?.sha || null
                }
            }
        };

        const result = await Contribution.findOneAndUpdate(filter, update, {
            upsert: true,
            new: true,
            rawResult: true
        });

        if (result?.lastErrorObject?.updatedExisting) {
            updatedCount++;
        } else {
            newCount++;
        }
    }

    return {
        repoId,
        status: 'success',
        fetchedCount: pulls.length,
        newCount,
        updatedCount
    };
}

/**
 * Orchestrate multi-repository indexing across all registered repositories under an organization.
 * Fault-isolated: failures in one repository do not prevent others from completing.
 */
export async function indexOrganizationRepositories(orgId, pat = process.env.GITHUB_PAT, options = {}) {
    const orgUser = options.orgUser || await User.findById(orgId);
    if (!orgUser) {
        throw new Error('Organization not found.');
    }

    const repositories = orgUser.repositories || [];
    if (repositories.length === 0) {
        return {
            orgId,
            totalRepositories: 0,
            succeededCount: 0,
            failedCount: 0,
            totalNewContributions: 0,
            totalUpdatedContributions: 0,
            repositories: []
        };
    }

    const fetcher = options.fetcher || fetchRepoPullRequests;
    const indexerFn = options.indexerFn || indexSingleRepository;

    const settled = await Promise.allSettled(
        repositories.map(repo => indexerFn({ orgId: String(orgId), repo, pat, fetcher }))
    );

    const repoResults = settled.map((outcome, idx) => {
        const repoId = repositories[idx].name;
        if (outcome.status === 'fulfilled') {
            return outcome.value;
        }
        return {
            repoId,
            status: 'failed',
            fetchedCount: 0,
            newCount: 0,
            updatedCount: 0,
            error: outcome.reason?.message || 'Unknown repository indexing error'
        };
    });

    const succeededCount = repoResults.filter(r => r.status === 'success').length;
    const failedCount = repoResults.filter(r => r.status === 'failed').length;
    const totalNewContributions = repoResults.reduce((sum, r) => sum + (r.newCount || 0), 0);
    const totalUpdatedContributions = repoResults.reduce((sum, r) => sum + (r.updatedCount || 0), 0);

    return {
        orgId: String(orgId),
        totalRepositories: repositories.length,
        succeededCount,
        failedCount,
        totalNewContributions,
        totalUpdatedContributions,
        repositories: repoResults
    };
}

/**
 * Query indexed contributions grouped or filtered by repository and contributor
 */
export async function getOrgIndexedContributions(orgId, { repoId, contributorUsername } = {}) {
    const query = { orgId: String(orgId) };
    if (repoId) query.repoId = repoId;
    if (contributorUsername) query.contributorUsername = contributorUsername;

    return Contribution.find(query).sort({ mergedAt: -1, createdAt: -1 });
}
