/**
 * Contribution Scoring Service — based on contribution_algo.md
 * Includes historical score preservation so past evaluations are never silently overwritten
 * when repository weights or scoring parameters change.
 */

import User from '../models/User.js';
import ContributionScore from '../models/ContributionScore.js';

const MAX_LINES = 10000;
const REPUTATION_INFLUENCE_LAMBDA = 0.5;
export const CURRENT_ALGORITHM_VERSION = 'msts-v2.0';

/**
 * Derives normalized inputs for the algorithm from a GitHub PR object
 */
export function extractPRMetrics(pr) {
    const linesChanged = (pr.additions || 0) + (pr.deletions || 0);
    const complexity = Math.min(1.0, Math.log(linesChanged + 1) / Math.log(MAX_LINES + 1));

    const impactRaw = ((pr.changed_files || 0) * 2 + (pr.commits || 0)) / 50;
    const impact = Math.min(1.0, impactRaw);

    let quality = 0.8;
    if (pr.deletions > pr.additions) quality += 0.1;
    if (pr.merged === true) quality += 0.1;
    quality = Math.min(1.0, quality);

    const reviewRaw = (pr.review_comments || 0) / 10;
    const review = Math.min(1.0, reviewRaw + 0.5);

    const hasPriorityLabel = pr.labels && pr.labels.some(l =>
        ['priority', 'high', 'critical', 'urgent'].some(k => l.name.toLowerCase().includes(k))
    );
    const priority = hasPriorityLabel ? 1.0 : 0.4;

    return { impact, complexity, quality, review, priority };
}

/**
 * Steps 1-6: Computes the Final Score for a PR based on contribution_algo.md
 */
export function calculatePRScore(metrics, weights, context = {}) {
    if (metrics.quality < 0.3 || metrics.review < 0.3) {
        return { score: 0, reason: "Failed minimum quality threshold" };
    }
    if (metrics.impact < 0.2 && metrics.complexity < 0.2) {
        return { score: 0, reason: "Failed spam / micro PR filter" };
    }

    const w = weights || { impact: 0.2, complexity: 0.2, quality: 0.2, review: 0.2, priority: 0.2 };

    const baseScore =
        (w.impact * metrics.impact) +
        (w.complexity * metrics.complexity) +
        (w.quality * metrics.quality) +
        (w.review * metrics.review) +
        (w.priority * metrics.priority);

    const rawReputation = context.reputation || 0;
    const R_max = 500;
    const R_norm = Math.max(0, Math.log(rawReputation + 1) / Math.log(R_max + 1));

    let repMult = 1 + (REPUTATION_INFLUENCE_LAMBDA * Math.min(1.0, R_norm));
    repMult = Math.min(1.5, repMult);

    const finalScore = baseScore * repMult;

    return {
        score: finalScore,
        details: { metrics, weights: w, baseScore, repMult }
    };
}

/**
 * Evaluates a single PR while preserving any previously stored historical score.
 * Existing historical records are returned unchanged unless explicitly re-evaluated via opt-in flag.
 */
export async function getOrCreatePreservedPRScore({
    prData,
    username,
    repoFullName,
    weights,
    context = {},
    algorithmVersion = CURRENT_ALGORITHM_VERSION,
    forceRecalculate = false,
    store = ContributionScore
}) {
    const contributionKey = `${repoFullName}#${prData.number}`;

    if (!forceRecalculate && store) {
        const existing = await store.findOne({ contributionKey });
        if (existing) {
            return {
                record: existing,
                preserved: true
            };
        }
    }

    const effectiveWeights = weights || { impact: 0.2, complexity: 0.2, quality: 0.2, review: 0.2, priority: 0.2 };
    const metrics = extractPRMetrics(prData);
    const result = calculatePRScore(metrics, effectiveWeights, context);
    const prPoints = Math.round(result.score * 20 * 10) / 10;

    const payload = {
        contributionKey,
        username,
        repo: repoFullName,
        prNumber: prData.number,
        title: prData.title,
        link: prData.html_url,
        status: 'merged',
        mergedAt: prData.merged_at?.split('T')[0] || 'N/A',
        finalScore: prPoints,
        rawScore: result.score,
        algorithmVersion,
        weightsSnapshot: { ...effectiveWeights },
        metricsSnapshot: { ...metrics },
        contextSnapshot: { reputation: context.reputation || 0 },
        evaluatedAt: new Date()
    };

    if (store) {
        const saved = await store.findOneAndUpdate(
            { contributionKey },
            forceRecalculate ? { $set: payload } : { $setOnInsert: payload },
            { upsert: true, new: true }
        );
        return { record: saved, preserved: false };
    }

    return { record: payload, preserved: false };
}

/**
 * Main function: Fetches real PRs and computes the overall Contribution Score
 * Preserves historical PR scores across weight or algorithm updates.
 */
export async function computeContributionScore(username, token, options = {}) {
    const githubToken = token || process.env.GITHUB_PAT;
    const headers = {
        'Accept': 'application/vnd.github.v3+json',
        ...(githubToken && { 'Authorization': `token ${githubToken}` })
    };

    try {
        const user = await User.findOne({ github: username });
        const userRepos = user?.repositories || [];

        const allOrgUsers = await User.find({ 'repositories.0': { $exists: true } });
        const registeredRepoMap = {};
        for (const orgUser of allOrgUsers) {
            for (const repo of orgUser.repositories) {
                registeredRepoMap[repo.name] = repo;
            }
        }

        const searchQuery = `author:${username} is:pr is:merged updated:>2024-01-01`;
        const searchRes = await fetch(`https://api.github.com/search/issues?q=${encodeURIComponent(searchQuery)}&per_page=15`, { headers });
        const searchData = await searchRes.json();

        if (!searchData.items || searchData.items.length === 0) {
            return { username, finalScore: 0, prs: [], meta: { prCount: 0 } };
        }

        let totalPoints = 0;
        const prDetails = [];

        for (const item of searchData.items) {
            const prUrl = item.pull_request?.url;
            if (!prUrl) continue;

            const prRes = await fetch(prUrl, { headers });
            const prData = await prRes.json();

            const repoFullName = prData.base?.repo?.full_name;
            if (!repoFullName || !registeredRepoMap[repoFullName]) continue;

            const repoConfig = registeredRepoMap[repoFullName] || userRepos.find(r => r.name === repoFullName);
            const weights = repoConfig?.weights || null;

            const { record, preserved } = await getOrCreatePreservedPRScore({
                prData,
                username,
                repoFullName,
                weights,
                context: { reputation: userRepos.length * 10 },
                forceRecalculate: Boolean(options.forceRecalculate)
            });

            totalPoints += record.finalScore;

            prDetails.push({
                id: record.prNumber,
                title: record.title,
                repo: record.repo,
                score: record.finalScore,
                status: record.status,
                date: record.mergedAt,
                link: record.link,
                preserved,
                algorithmVersion: record.algorithmVersion,
                weightsSnapshot: record.weightsSnapshot
            });
        }

        const finalScore = Math.min(100, Math.round(totalPoints * 10) / 10);

        return {
            username,
            finalScore,
            prs: prDetails,
            meta: {
                computeTimeMs: Date.now() - (options.startTime || Date.now()),
                prCount: prDetails.length
            }
        };
    } catch (error) {
        console.error("Error computing score:", error);
        return { username, finalScore: 0, prs: [], error: error.message };
    }
}

/**
 * Computes contributors for an organization based on its tracked repositories
 * Uses preserved historical scores for previously evaluated PRs.
 */
export async function computeOrgContributors(orgId, token, options = {}) {
    const githubToken = token || process.env.GITHUB_PAT;
    const headers = {
        'Accept': 'application/vnd.github.v3+json',
        ...(githubToken && { 'Authorization': `token ${githubToken}` })
    };

    try {
        const org = await User.findById(orgId);
        if (!org || org.role !== 'organization') return { contributors: [], recentEvents: [] };

        const repoNames = org.repositories.map(r => r.name);
        if (repoNames.length === 0) return { contributors: [], recentEvents: [] };

        const repoQuery = repoNames.map(name => `repo:${name}`).join(' ');
        const searchQuery = `${repoQuery} is:pr is:merged updated:>2024-01-01`;
        const searchRes = await fetch(`https://api.github.com/search/issues?q=${encodeURIComponent(searchQuery)}&per_page=30`, { headers });
        const searchData = await searchRes.json();

        if (!searchData.items) return { contributors: [], recentEvents: [] };

        const contributorsMap = {};
        const recentEvents = [];

        for (const item of searchData.items) {
            const username = item.user.login;
            const prUrl = item.pull_request.url;

            const prRes = await fetch(prUrl, { headers });
            const prData = await prRes.json();

            const repoFullName = prData.base.repo.full_name;
            const repoConfig = org.repositories.find(r => r.name === repoFullName);

            const { record, preserved } = await getOrCreatePreservedPRScore({
                prData,
                username,
                repoFullName,
                weights: repoConfig?.weights,
                context: { reputation: 100 },
                forceRecalculate: Boolean(options.forceRecalculate)
            });

            if (!contributorsMap[username]) {
                contributorsMap[username] = {
                    username,
                    totalScore: 0,
                    prCount: 0,
                    avatar: item.user.avatar_url
                };
            }

            contributorsMap[username].totalScore += record.finalScore;
            contributorsMap[username].prCount += 1;

            recentEvents.push({
                username,
                type: 'PR_MERGE',
                repo: repoFullName,
                score: record.finalScore,
                preserved,
                algorithmVersion: record.algorithmVersion,
                timestamp: prData.merged_at,
                cid: `bafybei${Math.random().toString(16).substring(2, 10)}`
            });
        }

        const stats = Object.values(contributorsMap).map(c => ({
            ...c,
            totalScore: Math.min(100, Math.round(c.totalScore * 10) / 10)
        }));

        return {
            contributors: stats.sort((a, b) => b.totalScore - a.totalScore),
            recentEvents: recentEvents.slice(0, 10)
        };

    } catch (error) {
        console.error("Org contributors error:", error);
        return { contributors: [], recentEvents: [] };
    }
}
