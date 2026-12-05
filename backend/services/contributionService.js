/**
 * Contribution Scoring Service — based on contribution_algo.md
 *
 * Fetches real data from GitHub and computes MSTS scores using:
 * - Evidence-based quality evaluation
 * - Substantive review evaluation
 * - Ecosystem & downstream adoption impact evaluation
 * - Revert/invalidation reassessment and duplicate PR filtering
 */

import User from '../models/User.js';
import { calculateSubstantiveReviewScore } from './reviewEvaluator.js';
import { calculateEcosystemImpactScore } from './impactEvaluator.js';
import { calculateEvidenceQualityScore } from './qualityEvaluator.js';
import { reassessContributionScores } from './revertDetector.js';
import { filterDuplicateContributions } from './duplicatePrDetector.js';

const MAX_LINES = 10000;
const REPUTATION_INFLUENCE_LAMBDA = 0.5;

/**
 * Fetches supplementary PR reviews, inline review comments, and files/patches
 * from GitHub REST API so quality, review, impact, revert, and duplicate evaluators
 * have concrete engineering signals.
 */
async function fetchEnrichedPRSignals(prData, headers) {
    const baseUrl = prData.url; // e.g., https://api.github.com/repos/owner/repo/pulls/12
    if (!baseUrl) return prData;

    try {
        const [reviewsRes, commentsRes, filesRes] = await Promise.all([
            fetch(`${baseUrl}/reviews`, { headers }),
            fetch(`${baseUrl}/comments`, { headers }),
            fetch(`${baseUrl}/files`, { headers })
        ]);

        const reviews = reviewsRes.ok ? await reviewsRes.json() : [];
        const reviewComments = commentsRes.ok ? await commentsRes.json() : [];
        const files = filesRes.ok ? await filesRes.json() : [];

        const combinedPatch = Array.isArray(files)
            ? files.map(f => f.patch || '').filter(Boolean).join('\n')
            : '';

        return {
            ...prData,
            reviews: Array.isArray(reviews) ? reviews : [],
            reviewComments: Array.isArray(reviewComments) ? reviewComments : [],
            files: Array.isArray(files) ? files : [],
            patch: prData.patch || combinedPatch
        };
    } catch {
        return prData;
    }
}

/**
 * Derives normalized inputs (0.0 to 1.0) for the MSTS algorithm from an enriched GitHub PR object
 */
export function extractPRMetrics(pr) {
    // 1. Complexity (log-scaled lines)
    const linesChanged = (pr.additions || 0) + (pr.deletions || 0);
    const complexity = Math.min(1.0, Math.log(linesChanged + 1) / Math.log(MAX_LINES + 1));

    // 2. Impact (downstream adoption, dependency usage & broader ecosystem reach)
    const impactEval = calculateEcosystemImpactScore({
        dependentReposCount: pr.dependentReposCount || 0,
        downstreamReferences: pr.downstreamReferences || 0,
        forkCount: pr.base?.repo?.forks_count ?? pr.forkCount ?? 0,
        internalConsumers: pr.internalConsumers || 0,
        externalConsumers: pr.externalConsumers || 0,
        exportedSymbolsChanged: pr.exportedSymbolsChanged || 0,
        affectedProjectsCount: pr.affectedProjectsCount || 0,
        touchesPublicApi: pr.touchesPublicApi,
        files: pr.files || [],
        patch: pr.patch || '',
        changedFiles: pr.changed_files ?? pr.changedFiles ?? 0,
        commitsCount: pr.commits ?? pr.commitsCount ?? 0
    });
    const impact = impactEval.normalized;

    // 3. Quality (evidence-based: tests, review findings, maintainability, defect rate)
    const qualityEval = calculateEvidenceQualityScore({
        checks: pr.checks || [],
        ciStatus: pr.ciStatus || (pr.merge_commit_sha ? 'success' : 'none'),
        files: pr.files || [],
        coverageDelta: pr.coverageDelta,
        reviews: pr.reviews || [],
        reviewComments: pr.reviewComments || [],
        lintPassed: pr.lintPassed ?? true,
        patch: pr.patch || '',
        postMergeBugs: pr.postMergeBugs || 0,
        linkedHotfixes: pr.linkedHotfixes || 0,
        wasReverted: pr.wasReverted || false
    });
    const quality = qualityEval.normalized;

    // 4. Review (substantive feedback quality & review decisions vs raw comment count)
    const reviewEval = calculateSubstantiveReviewScore({
        reviews: pr.reviews || [],
        reviewComments: pr.reviewComments || []
    });
    // Fallback floor if PR had review_comments count on summary object without detailed array
    const review = (pr.reviews?.length || pr.reviewComments?.length)
        ? reviewEval.normalized
        : Math.min(1.0, ((pr.review_comments || 0) > 0 ? 0.45 : 0.35));

    // 5. Priority (proxy based on repo popularity or labels)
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
    // Step 1: Anti-Gaming Filters
    if (metrics.quality < 0.3 || metrics.review < 0.3) {
        return { score: 0, reason: "Failed minimum quality threshold" };
    }
    if (metrics.impact < 0.2 && metrics.complexity < 0.2) {
        return { score: 0, reason: "Failed spam / micro PR filter" };
    }

    // Default weights if not provided
    const w = weights || { impact: 0.2, complexity: 0.2, quality: 0.2, review: 0.2, priority: 0.2 };

    // Step 2: Base Score (Weighted average of 5 dimensions)
    const baseScore =
        (w.impact * metrics.impact) +
        (w.complexity * metrics.complexity) +
        (w.quality * metrics.quality) +
        (w.review * metrics.review) +
        (w.priority * metrics.priority);

    // Step 4: Reputation System
    const rawReputation = context.reputation || 0;
    const R_max = 500;
    const R_norm = Math.max(0, Math.log(rawReputation + 1) / Math.log(R_max + 1));

    let repMult = 1 + (REPUTATION_INFLUENCE_LAMBDA * Math.min(1.0, R_norm));
    repMult = Math.min(1.5, repMult);

    // Step 6: Final Score
    const finalScore = baseScore * repMult;

    return {
        score: finalScore,
        details: { metrics, weights: w, baseScore, repMult }
    };
}

/**
 * Applies revert/invalidation reassessment and duplicate PR filtering across a list of scored PRs
 * grouped by repository so each repository's history is checked accurately.
 */
function applyIntegrityFilters(scoredPrRecords = []) {
    const byRepo = new Map();
    for (const record of scoredPrRecords) {
        const list = byRepo.get(record.repo) || [];
        list.push(record);
        byRepo.set(record.repo, list);
    }

    const cleanedRecords = [];
    for (const repoRecords of byRepo.values()) {
        const afterReverts = reassessContributionScores(repoRecords);
        const afterDuplicates = filterDuplicateContributions(afterReverts);
        cleanedRecords.push(...afterDuplicates);
    }

    return cleanedRecords;
}

/**
 * Main function: Fetches real PRs and computes the overall Contribution Score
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

        const rawScoredPrs = [];

        for (const item of searchData.items) {
            const prUrl = item.pull_request?.url;
            if (!prUrl) continue;

            const prRes = await fetch(prUrl, { headers });
            const basePrData = await prRes.json();

            const repoFullName = basePrData.base?.repo?.full_name;
            if (!repoFullName || !registeredRepoMap[repoFullName]) continue;

            const prData = await fetchEnrichedPRSignals(basePrData, headers);

            const repoConfig = registeredRepoMap[repoFullName] || userRepos.find(r => r.name === repoFullName);
            const weights = repoConfig?.weights || null;

            const metrics = extractPRMetrics(prData);
            const result = calculatePRScore(metrics, weights, { reputation: userRepos.length * 10 });

            const prPoints = Math.round(result.score * 20 * 10) / 10;

            rawScoredPrs.push({
                id: prData.number,
                prNumber: prData.number,
                title: prData.title,
                body: prData.body || '',
                head: prData.head,
                mergeCommitSha: prData.merge_commit_sha || '',
                files: prData.files || [],
                patch: prData.patch || '',
                repo: repoFullName,
                score: prPoints,
                status: 'merged',
                date: prData.merged_at?.split('T')[0] || 'N/A',
                mergedAt: prData.merged_at,
                link: prData.html_url
            });
        }

        // Apply revert/invalidation reassessment and duplicate PR detection
        const evaluatedPrs = applyIntegrityFilters(rawScoredPrs);

        let totalPoints = 0;
        const prDetails = evaluatedPrs.map(pr => {
            const effectiveScore = pr.adjustedScore ?? pr.score;
            totalPoints += effectiveScore;

            return {
                id: pr.id,
                title: pr.title,
                repo: pr.repo,
                score: effectiveScore,
                originalScore: pr.originalScore ?? pr.score,
                status: pr.isDuplicate ? 'duplicate' : pr.status,
                reassessmentNote: pr.reassessmentNote || pr.overlapReason || null,
                date: pr.date,
                link: pr.link
            };
        });

        // Hard cap at 100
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
 */
export async function computeOrgContributors(orgId, token) {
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

        const rawOrgPrs = [];

        for (const item of searchData.items) {
            const username = item.user.login;
            const prUrl = item.pull_request.url;

            const prRes = await fetch(prUrl, { headers });
            const basePrData = await prRes.json();
            const prData = await fetchEnrichedPRSignals(basePrData, headers);

            const repoFullName = prData.base.repo.full_name;
            const repoConfig = org.repositories.find(r => r.name === repoFullName);

            const metrics = extractPRMetrics(prData);
            const result = calculatePRScore(metrics, repoConfig?.weights, { reputation: 100 });
            const prScore = result.score * 20;

            rawOrgPrs.push({
                username,
                avatar: item.user.avatar_url,
                prNumber: prData.number,
                title: prData.title,
                body: prData.body || '',
                head: prData.head,
                mergeCommitSha: prData.merge_commit_sha || '',
                files: prData.files || [],
                patch: prData.patch || '',
                repo: repoFullName,
                score: prScore,
                mergedAt: prData.merged_at
            });
        }

        // Apply revert/invalidation reassessment and duplicate PR filtering across org repositories
        const evaluatedOrgPrs = applyIntegrityFilters(rawOrgPrs);

        const contributorsMap = {};
        const recentEvents = [];

        for (const pr of evaluatedOrgPrs) {
            const effectiveScore = pr.adjustedScore ?? pr.score;

            if (!contributorsMap[pr.username]) {
                contributorsMap[pr.username] = {
                    username: pr.username,
                    totalScore: 0,
                    prCount: 0,
                    avatar: pr.avatar
                };
            }

            contributorsMap[pr.username].totalScore += effectiveScore;
            if (effectiveScore > 0) {
                contributorsMap[pr.username].prCount += 1;
            }

            recentEvents.push({
                username: pr.username,
                type: pr.isDuplicate ? 'PR_DUPLICATE' : (pr.status === 'reverted' || pr.status === 'invalidated' ? 'PR_REVERTED' : 'PR_MERGE'),
                repo: pr.repo,
                score: Math.round(effectiveScore * 10) / 10,
                timestamp: pr.mergedAt,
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