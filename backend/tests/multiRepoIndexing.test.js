import { describe, test, expect } from '@jest/globals';
import { indexOrganizationRepositories } from '../services/multiRepoIndexer.js';

describe('Centralized Multi-Repository Contribution Indexing', () => {
    function createInMemoryStore() {
        const records = new Map();

        return {
            records,
            async indexerFn({ orgId, repo, pat, fetcher }) {
                const repoId = repo.name;
                const pulls = await fetcher(repoId, pat, repo.targetBranches || ['main']);
                let newCount = 0;
                let updatedCount = 0;

                for (const pr of pulls) {
                    const key = `${orgId}::${repoId}::pr_${pr.number}`;
                    const existed = records.has(key);
                    records.set(key, {
                        orgId,
                        repoId,
                        contributionId: `pr_${pr.number}`,
                        contributorUsername: pr.user.login,
                        title: pr.title
                    });
                    if (existed) updatedCount++;
                    else newCount++;
                }

                return {
                    repoId,
                    status: 'success',
                    fetchedCount: pulls.length,
                    newCount,
                    updatedCount
                };
            }
        };
    }

    test('Indexes contributions across multiple registered repos and associates repoId and contributor', async () => {
        const store = createInMemoryStore();
        const mockOrg = {
            _id: 'org_101',
            repositories: [
                { name: 'org/frontend', targetBranches: ['main'] },
                { name: 'org/backend', targetBranches: ['main'] }
            ]
        };

        const mockFetcher = async (repoName) => {
            if (repoName === 'org/frontend') {
                return [{ number: 1, title: 'UI fix', user: { login: 'alice' }, merged_at: '2026-12-01T10:00:00Z' }];
            }
            if (repoName === 'org/backend') {
                return [
                    { number: 10, title: 'API route', user: { login: 'bob' }, merged_at: '2026-12-02T10:00:00Z' },
                    { number: 11, title: 'DB index', user: { login: 'alice' }, merged_at: '2026-12-03T10:00:00Z' }
                ];
            }
            return [];
        };

        const summary = await indexOrganizationRepositories('org_101', 'fake_pat', {
            orgUser: mockOrg,
            fetcher: mockFetcher,
            indexerFn: store.indexerFn
        });

        expect(summary.totalRepositories).toBe(2);
        expect(summary.succeededCount).toBe(2);
        expect(summary.failedCount).toBe(0);
        expect(summary.totalNewContributions).toBe(3);
        expect(store.records.size).toBe(3);
        expect(store.records.get('org_101::org/frontend::pr_1').contributorUsername).toBe('alice');
        expect(store.records.get('org_101::org/backend::pr_10').contributorUsername).toBe('bob');
    });

    test('Repeated indexing is idempotent and creates zero duplicate contribution records', async () => {
        const store = createInMemoryStore();
        const mockOrg = {
            _id: 'org_101',
            repositories: [{ name: 'org/core', targetBranches: ['main'] }]
        };

        const mockFetcher = async () => [
            { number: 5, title: 'Core feature', user: { login: 'soham' }, merged_at: '2026-12-01T10:00:00Z' }
        ];

        const firstRun = await indexOrganizationRepositories('org_101', 'fake_pat', {
            orgUser: mockOrg,
            fetcher: mockFetcher,
            indexerFn: store.indexerFn
        });
        expect(firstRun.totalNewContributions).toBe(1);
        expect(firstRun.totalUpdatedContributions).toBe(0);

        const secondRun = await indexOrganizationRepositories('org_101', 'fake_pat', {
            orgUser: mockOrg,
            fetcher: mockFetcher,
            indexerFn: store.indexerFn
        });
        expect(secondRun.totalNewContributions).toBe(0);
        expect(secondRun.totalUpdatedContributions).toBe(1);
        expect(store.records.size).toBe(1);
    });

    test('Isolates repository indexing failures so healthy repositories still complete indexing', async () => {
        const store = createInMemoryStore();
        const mockOrg = {
            _id: 'org_101',
            repositories: [
                { name: 'org/broken-repo', targetBranches: ['main'] },
                { name: 'org/healthy-repo', targetBranches: ['main'] }
            ]
        };

        const mockFetcher = async (repoName) => {
            if (repoName === 'org/broken-repo') {
                throw new Error('GitHub API (404): Not Found');
            }
            return [{ number: 7, title: 'Valid PR', user: { login: 'dev1' }, merged_at: '2026-12-04T10:00:00Z' }];
        };

        const summary = await indexOrganizationRepositories('org_101', 'fake_pat', {
            orgUser: mockOrg,
            fetcher: mockFetcher,
            indexerFn: store.indexerFn
        });

        expect(summary.totalRepositories).toBe(2);
        expect(summary.succeededCount).toBe(1);
        expect(summary.failedCount).toBe(1);
        expect(summary.totalNewContributions).toBe(1);

        const failedRepo = summary.repositories.find(r => r.repoId === 'org/broken-repo');
        expect(failedRepo.status).toBe('failed');
        expect(failedRepo.error).toContain('404');

        const healthyRepo = summary.repositories.find(r => r.repoId === 'org/healthy-repo');
        expect(healthyRepo.status).toBe('success');
        expect(store.records.size).toBe(1);
    });
});