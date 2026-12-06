/**
 * Contribution Scoring Service — based on contribution_algo.md
 feature/historical-score-preservation
 * Includes historical score preservation so past evaluations are never silently overwritten
 * when repository weights or scoring parameters change.
 */

import User from '../models/User.js';
import ContributionScore from '../models/ContributionScore.js';

 *
 feature/duplicate-pr-detection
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

 * This service fetches real data from GitHub and computes a score
 * following the MSTS v2 Final Algorithm specifications.
 */

import User from '../models/User.js';
import { calculateSpamPenalty } from './kineticMechanisms.js';
import AlgorithmVersion from '../models/AlgorithmVersion.js';
import ContributionScore from '../models/ContributionScore.js';
import { ensureContributionEvidence, getEvidenceCIDs, evidenceKey } from './evidenceService.js';
import { createContributionEvidence } from './contributionEvidenceService.js';
import ContributionEvent from '../models/ContributionEvent.js';
import {
    syncIndex,
    toPRShape,
    attributionFromEvent,
    reviewsFromPR
} from './contributionIndex.js';
export { normalizeReviews, evaluateReviewSubstance, REVIEW_DECISIONS } from './reviewAttribution.js';
export { reviewsFromPR };

/**
 * Sync details reported in a score response's meta.
 */
function indexMeta(sync) {
    return {
        stale: sync.stale,
        partial: sync.partial,
        truncated: sync.truncated,
        historyTruncated: sync.historyTruncated,
        rateLimited: sync.rateLimited,
        ...(sync.rateLimitResetAt && { rateLimitResetAt: sync.rateLimitResetAt }),
        ...(sync.errors.length > 0 && { syncError: sync.errors[0] }),
        githubRequests: sync.githubRequests,
        searchRequests: sync.searchRequests,
        detailRequests: sync.detailRequests,
        detailErrors: sync.detailErrors,
        reviewRequests: sync.reviewRequests || 0,
        reviewErrors: sync.reviewErrors || 0,
        newEvents: sync.newEvents,
        alreadyIndexed: sync.alreadyIndexed,
        cursorsAdvanced: sync.cursorsAdvanced
    };
}
import {
    fetchAllSearchResults,
    fetchPRDetails,
    repoFullNameFromUrl
} from './githubSearch.js';
import { isProofVerified, refreshProofOfBuild, summarizeProof } from './proofOfBuild.js';
 main
 main

const MAX_LINES = 10000;
const REPUTATION_INFLUENCE_LAMBDA = 0.5;
export const CURRENT_ALGORITHM_VERSION = 'msts-v2.0';

function parseEnvWeight(val, defaultVal) {
    if (val === undefined || val === '') return defaultVal;
    const parsed = parseFloat(val);
    return Number.isNaN(parsed) ? defaultVal : parsed;
}

/**
 * Default weights for the Historical Reputation Formula:
 * R = α*(accepted_PRs) + β*(avg_review_score) + γ*(historical_impact) + δ*(consistency)
 */
export const DEFAULT_REPUTATION_WEIGHTS = {
    alpha: parseEnvWeight(process.env.REPUTATION_ALPHA, 10),
    beta: parseEnvWeight(process.env.REPUTATION_BETA, 25),
    gamma: parseEnvWeight(process.env.REPUTATION_GAMMA, 30),
    delta: parseEnvWeight(process.env.REPUTATION_DELTA, 20)
};

/**
 * Calculates consistency score [0, 1] based on timestamp spread of merged PRs
 */
export function calculateConsistencyScore(prs = []) {
    if (!prs || prs.length === 0) return 0;
    if (prs.length === 1) return 0.5;

    const timestamps = prs
        .map(pr => pr.merged_at ? new Date(pr.merged_at).getTime() : (pr.updated_at ? new Date(pr.updated_at).getTime() : null))
        .filter(Boolean)
        .sort((a, b) => a - b);

    if (timestamps.length <= 1) return 0.5;

    // Track unique active calendar weeks
    const uniqueWeeks = new Set(
        timestamps.map(ts => {
            const d = new Date(ts);
            const startOfYear = new Date(d.getFullYear(), 0, 1);
            const weekNumber = Math.ceil((((d - startOfYear) / 86400000) + startOfYear.getDay() + 1) / 7);
            return `${d.getFullYear()}-W${weekNumber}`;
        })
    );

    // Full consistency achieved with sustained activity across multiple weeks (normalized [0, 1])
    return Math.min(1.0, Math.max(0.2, uniqueWeeks.size / 5));
}

/**
 * Computes contributor reputation from historical contribution evidence:
 * R = α*(accepted_PRs) + β*(avg_review_score) + γ*(historical_impact) + δ*(consistency)
 *
 * @param {Object} evidence - { acceptedPRs, avgReviewScore, historicalImpact, consistency }
 * @param {Object} [customWeights] - Optional custom coefficients { alpha, beta, gamma, delta }
 * @returns {Object} { reputation, evidence, weights }
 */
export function calculateHistoricalReputation(evidence = {}, customWeights = {}) {
    const acceptedPRs = Math.max(0, Number(evidence.acceptedPRs) || 0);
    const avgReviewScore = Math.max(0, Math.min(1.0, Number(evidence.avgReviewScore) || 0));
    const historicalImpact = Math.max(0, Number(evidence.historicalImpact) || 0);
    const consistency = Math.max(0, Math.min(1.0, Number(evidence.consistency) || 0));

    const weights = {
        alpha: customWeights.alpha ?? DEFAULT_REPUTATION_WEIGHTS.alpha,
        beta: customWeights.beta ?? DEFAULT_REPUTATION_WEIGHTS.beta,
        gamma: customWeights.gamma ?? DEFAULT_REPUTATION_WEIGHTS.gamma,
        delta: customWeights.delta ?? DEFAULT_REPUTATION_WEIGHTS.delta
    };

    const rawReputation =
        (weights.alpha * acceptedPRs) +
        (weights.beta * avgReviewScore) +
        (weights.gamma * historicalImpact) +
        (weights.delta * consistency);

    const reputation = Math.max(0, Math.round(rawReputation * 100) / 100);

    return {
        reputation,
        evidence: {
            acceptedPRs,
            avgReviewScore,
            historicalImpact,
            consistency,
            lastCalculated: evidence.lastCalculated || new Date()
        },
        weights
    };
}

/**
 * Fetches historical PRs for a contributor and computes their reputation score
 */
export async function getContributorReputation(username, token, customWeights = {}) {
    const githubToken = token || process.env.GITHUB_PAT;
    const headers = {
        'Accept': 'application/vnd.github.v3+json',
        ...(githubToken && { 'Authorization': `token ${githubToken}` })
    };

    try {
        const searchQuery = `author:${username} is:pr is:merged updated:>2024-01-01`;
        const searchRes = await fetch(`https://api.github.com/search/issues?q=${encodeURIComponent(searchQuery)}&per_page=15`, { headers });
        const searchData = await searchRes.json();

        if (!searchData.items || searchData.items.length === 0) {
            return {
                reputation: 0,
                evidence: { acceptedPRs: 0, avgReviewScore: 0, historicalImpact: 0, consistency: 0, lastCalculated: new Date() },
                weights: { ...DEFAULT_REPUTATION_WEIGHTS, ...customWeights }
            };
        }

        const prs = [];
        for (const item of searchData.items.slice(0, 10)) {
            const prUrl = item.pull_request?.url;
            if (!prUrl) continue;
            try {
                const prRes = await fetch(prUrl, { headers });
                const prData = await prRes.json();
                prs.push({
                    prData,
                    metrics: extractPRMetrics(prData)
                });
            } catch {
                // Ignore individual PR fetch failures
            }
        }

        const acceptedPRs = searchData.total_count || prs.length;
        const totalReview = prs.reduce((sum, p) => sum + p.metrics.review, 0);
        const avgReviewScore = prs.length > 0 ? totalReview / prs.length : 0.5;
        const historicalImpact = prs.reduce((sum, p) => sum + p.metrics.impact, 0);
        const consistency = calculateConsistencyScore(prs.map(p => p.prData));

        return calculateHistoricalReputation({
            acceptedPRs,
            avgReviewScore,
            historicalImpact,
            consistency
        }, customWeights);
    }
    catch (err) {
        console.error(`Failed to fetch contributor reputation for ${username}:`, err.message);
        return {
            reputation: 0,
            evidence: { acceptedPRs: 0, avgReviewScore: 0, historicalImpact: 0, consistency: 0, lastCalculated: new Date() },
            weights: { ...DEFAULT_REPUTATION_WEIGHTS, ...customWeights }
        };
    }
}

// ─────────────────────────────────────────────────────────────
//  Algorithm Versioning
// ─────────────────────────────────────────────────────────────

export const ALGORITHM_VERSION = 'msts-v2.1.0';
export const ALGORITHM_NAME = 'MSTS Contribution Scoring';

/**
 * Returns the exact configuration used by the scoring algorithm.
 */
export function getAlgorithmConfiguration() {
    return {
        maxLines: MAX_LINES,
        complexityModel: {
            version: 'structural-v1',
            weights: { loc: 0.10, ast: 0.35, dependencies: 0.20, architecture: 0.20, structural: 0.15 },
            legacyFallback: 'loc-20-files-50-commits-30'
        },
        reputationInfluenceLambda: REPUTATION_INFLUENCE_LAMBDA,
        reputationMax: 500,
        reputationMultiplierCap: 1.5,
        filters: {
            minQuality: 0.3,
            minReview: 0.3,
            spamImpact: 0.2,
            spamComplexity: 0.2,
        },
        defaultWeights: { impact: 0.2, complexity: 0.2, quality: 0.2, review: 0.2, priority: 0.2 },
        pointsScale: 20,
        scoreCap: 100,
    };
}

/**
 * Ensures the current algorithm version exists in DB and is the only active one.
 */
export async function ensureAlgorithmVersion() {
    const config = getAlgorithmConfiguration();
    await AlgorithmVersion.updateMany(
        { version: { $ne: ALGORITHM_VERSION } },
        { isActive: false }
    );
    return AlgorithmVersion.findOneAndUpdate(
        { version: ALGORITHM_VERSION },
        { $setOnInsert: { name: ALGORITHM_NAME, configuration: config }, isActive: true },
        { upsert: true, new: true }
    );
}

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
 feature/historical-score-preservation

    // 1. Complexity: prefer indexed structural analysis; retain the legacy
    // LOC fallback for historical records and callers without file evidence.
 main
    const linesChanged = (pr.additions || 0) + (pr.deletions || 0);
    const locSignal = Math.min(1.0, Math.log(linesChanged + 1) / Math.log(MAX_LINES + 1));
    const fileSignal = Math.min(1.0, Math.log((pr.changed_files || 0) + 1) / Math.log(51));
    const commitSignal = Math.min(1.0, Math.log((pr.commits || 0) + 1) / Math.log(21));
    // Metadata fallback for older indexed PRs: LOC contributes only 20%.
    const legacyComplexity = (0.20 * locSignal) + (0.50 * fileSignal) + (0.30 * commitSignal);
    const complexity = Number.isFinite(pr.complexityAnalysis?.complexity)
        ? Math.max(0, Math.min(1, pr.complexityAnalysis.complexity))
        : legacyComplexity;

 feature/duplicate-pr-detection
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

    const impactRaw = ((pr.changed_files || 0) * 2 + (pr.commits || 0)) / 50;
    const impact = Math.min(1.0, impactRaw);

 feature/historical-score-preservation
    let quality = 0.8;
    if (pr.deletions > pr.additions) quality += 0.1;
    if (pr.merged === true) quality += 0.1;

    // 3. Quality (proxy: based on deletions/refactor ratio)
    let quality = 0.8;
    if (pr.deletions > pr.additions) quality += 0.1; // refactor bonus
    if (pr.merged === true) quality += 0.1; // merge bonus
 main
    quality = Math.min(1.0, quality);

    const reviewRaw = (pr.review_comments || 0) / 10;
    const review = Math.min(1.0, reviewRaw + 0.5);
 main

 feature/historical-score-preservation

    // 5. Priority (proxy based on repo popularity or labels)
 main
    const hasPriorityLabel = pr.labels && pr.labels.some(l =>
        ['priority', 'high', 'critical', 'urgent'].some(k => l.name.toLowerCase().includes(k))
    );
    const priority = hasPriorityLabel ? 1.0 : 0.4;

    return { impact, complexity, complexityEvidence: pr.complexityAnalysis || null, quality, review, priority };
}

/**
 * Computes the Final Score for a PR based on contribution_algo.md
 * Integrates MSTS Anti-Gaming, Log-scaled Base Impact, Reputation, and Velocity Penalties.
 */
export function calculatePRScore(metrics, weights, context = {}) {
    if (metrics.quality < 0.3 || metrics.review < 0.3) {
        return { score: 0, reason: "Failed minimum quality threshold" };
    }
    if (metrics.impact < 0.2 && metrics.complexity < 0.2) {
        return { score: 0, reason: "Failed spam / micro PR filter" };
    }

    const w = weights || { impact: 0.2, complexity: 0.2, quality: 0.2, review: 0.2, priority: 0.2 };

 feature/historical-score-preservation

    // Step 2: Base Score (Weighted average of 5 dimensions)
 main
    const baseScore =
        (w.impact * metrics.impact) +
        (w.complexity * metrics.complexity) +
        (w.quality * metrics.quality) +
        (w.review * metrics.review) +
        (w.priority * metrics.priority);

 feature/historical-score-preservation

    // Step 3: Reputation Multiplier
 main
    const rawReputation = context.reputation || 0;
    const R_max = 500;
    const R_norm = Math.max(0, Math.log(rawReputation + 1) / Math.log(R_max + 1));

    let repMult = 1 + (REPUTATION_INFLUENCE_LAMBDA * Math.min(1.0, R_norm));
    repMult = Math.min(1.5, repMult);
 feature/historical-score-preservation

    const finalScore = baseScore * repMult;

 feature/duplicate-pr-detection


    // Step 4: Velocity Spam Penalty
    const prTimestamps = context.timestamps || [];
    const spamPenalty = calculateSpamPenalty(prTimestamps);
 main

    // Step 5: Final Score Formula: (Base * Rep) * Penalty
    const finalScore = Number((baseScore * repMult * spamPenalty).toFixed(4));
 main

    return {
        score: finalScore,
        spamPenalty,
        isSpamFlagged: spamPenalty < 0.8,
        details: { metrics, weights: w, baseScore, repMult, spamPenalty }
    };
}

/**
 feature/historical-score-preservation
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

 feature/duplicate-pr-detection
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
 main
}

/**
 * Main function: Fetches real PRs and computes the overall Contribution Score
 feature/historical-score-preservation
 * Preserves historical PR scores across weight or algorithm updates.


 * Explains how a PR score was calculated. Read-only: it describes the result
 * returned by calculatePRScore and never changes the calculation.
 */
export function explainPRScore(result, metrics = {}) {
    const FACTORS = ['impact', 'complexity', 'quality', 'review', 'priority'];
    if (!result || result.score === 0 || !result.details) {
        return {
            score: 0,
            zeroed: true,
            reason: result?.reason || 'Score was not calculated',
            factors: FACTORS.map(name => ({ name, value: metrics[name] ?? null })),
            complexityBreakdown: metrics.complexityEvidence?.signals || null
        };
    }

    const { metrics: used, weights, baseScore, repMult, spamPenalty } = result.details;
    const factors = FACTORS.map(name => ({
        name,
        value: used[name],
        weight: weights[name],
        contribution: Number((weights[name] * used[name]).toFixed(4))
    }));

    return {
        score: result.score,
        zeroed: false,
        factors,
        baseScore: Number(baseScore.toFixed(4)),
        reputationMultiplier: Number(repMult.toFixed(4)),
        spamPenalty,
        isSpamFlagged: Boolean(result.isSpamFlagged),
        formula: 'score = baseScore * reputationMultiplier * spamPenalty',
        complexityBreakdown: used.complexityEvidence?.signals || null
    };
}

/**
 * Synchronous helper for evaluating single PR payload and timestamp history
 */
export function evaluateSinglePRScore(prData, contributorHistory = []) {
    const prTimestamps = contributorHistory.map(pr => pr.createdAt || pr.submittedAt);
    prTimestamps.push(prData.createdAt || prData.created_at || new Date());

    const metrics = extractPRMetrics(prData);
    return calculatePRScore(metrics, null, { timestamps: prTimestamps });
}

/**
 * Main function: Fetches real PRs from GitHub and computes overall Contribution Score
 main
 main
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

 feature/historical-score-preservation

 feature/duplicate-pr-detection
 main
        const allOrgUsers = await User.find({ 'repositories.0': { $exists: true } });

        // Build a map of all repositories registered on the platform.
        const allOrgUsers = await User.find({
            'repositories.0': { $exists: true }
        });

 main
        const registeredRepoMap = {};

        for (const orgUser of allOrgUsers) {
            for (const repo of orgUser.repositories) {
 feature/historical-score-preservation

 feature/duplicate-pr-detection
 main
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

                registeredRepoMap[repo.name.toLowerCase()] = repo;
            }
        }

        const registeredKeys = new Set(Object.keys(registeredRepoMap));
        const authorKey = username.toLowerCase();

        // Sync merged PRs into the persistent contribution index.
        const sync = await syncIndex({
            scopes: [{
                key: `author:${authorKey}`,
                qualifier: `author:${username}`
            }],
            detailFilter: { authorKey },
            registeredKeys,
            headers,
            fetchReviews: true
        });

        const scoringFilter = {
            authorKey,
            type: 'pr_merge',
            repoKey: { $in: [...registeredKeys] },
            detailsFetchedAt: { $ne: null }
        };
        const proofRefresh = await refreshProofOfBuild({ filter: scoringFilter, token: githubToken });

 feature/historical-score-preservation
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


        const events = await ContributionEvent.find(scoringFilter).sort({ mergedAt: -1 }).lean();
        const proofMeta = { ...summarizeProof(events), ...proofRefresh };

        if (events.length === 0) {
            return {
                username,
                finalScore: 0,
                reputation: 0,
                prs: [],
                ...(sync.stale && {
                    error: sync.errors[0] || 'GitHub API rate limit exceeded'
                }),
                meta: {
                    prCount: 0,
                    source: 'index',
                    ...indexMeta(sync)
                }
            };
        }

        const validPRRecords = [];
        const prTimestamps = [];
        const unverifiedPrs = [];
 main

        // Prepare PR records for MSTS scoring.
        for (const event of events) {
            const prData = toPRShape(event);
            const repoFullName = event.repo;
            const repoKey = event.repoKey;

 feature/duplicate-pr-detection
            const prRes = await fetch(prUrl, { headers });
            const basePrData = await prRes.json();

            const repoFullName = basePrData.base?.repo?.full_name;
            if (!repoFullName || !registeredRepoMap[repoFullName]) continue;

            const prData = await fetchEnrichedPRSignals(basePrData, headers);

            const repoConfig = registeredRepoMap[repoFullName] || userRepos.find(r => r.name === repoFullName);
            const weights = repoConfig?.weights || null;

            const repoConfig = registeredRepoMap[repoKey];

            if (!repoConfig) continue;

            if (prData.created_at) {
                prTimestamps.push(prData.created_at);
            } else if (prData.merged_at) {
                prTimestamps.push(prData.merged_at);
            }

            // No Proof-of-Build, no score or reputation. It still counts above as a submission for the spam penalty.
            if (!isProofVerified(event)) {
                unverifiedPrs.push({
                    id: prData.number,
                    repo: repoFullName,
                    link: prData.html_url,
                    proofOfBuild: event.proofOfBuild?.status ?? 'unchecked'
                });
                continue;
            }

            const weights = repoConfig.weights || null;
            const repWeights =
                options.reputationWeights || repoConfig.reputationWeights;
 main

            const metrics = extractPRMetrics(prData);

 feature/duplicate-pr-detection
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

            validPRRecords.push({
                prData,
                attribution: attributionFromEvent(event),
                proofOfBuild: event.proofOfBuild,
                repoFullName,
                repoConfig,
                weights,
                repWeights,
                metrics,
                timestampCount: prTimestamps.length
            });
        }

        if (validPRRecords.length === 0) {
            return {
                username,
                finalScore: 0,
                algorithmVersion: ALGORITHM_VERSION,
                reputation: 0,
                prs: [],
                unverifiedPrs,
                meta: {
                    computeTimeMs: Date.now() - (options.startTime || Date.now()),
                    prCount: 0,
                    source: 'index',
                    ...indexMeta(sync),
                    proofOfBuild: proofMeta
                }
            };
        }

        // Calculate historical contributor reputation.
        const acceptedPRs = validPRRecords.length;

        const totalReview = validPRRecords.reduce(
            (sum, record) => sum + record.metrics.review,
            0
        );

        const avgReviewScore = totalReview / acceptedPRs;

        const historicalImpact = validPRRecords.reduce(
            (sum, record) => sum + record.metrics.impact,
            0
        );

        const consistency = calculateConsistencyScore(
            validPRRecords.map(record => record.prData)
        );

        const activeRepWeights =
            options.reputationWeights ||
            validPRRecords[0]?.repWeights ||
            user?.reputationWeights;

        const {
            reputation: contributorReputation,
            evidence: repEvidence
        } = calculateHistoricalReputation({
            acceptedPRs,
            avgReviewScore,
            historicalImpact,
            consistency
        }, activeRepWeights);

        let totalPoints = 0;
        const prDetails = [];

        // Score and persist each PR using the existing MSTS algorithm.
        for (const record of validPRRecords) {
            const result = calculatePRScore(
                record.metrics,
                record.weights,
                {
                    reputation: contributorReputation,
                    timestamps: prTimestamps.slice(0, record.timestampCount)
                }
            );

            const prPoints = Math.round(result.score * 20 * 10) / 10;

            totalPoints += prPoints;

            const scoreKey = { username, repository: record.repoFullName, prNumber: record.prData.number };
            const previousScore = await ContributionScore.findOne(scoreKey).select('score algorithmVersion evidenceCID evidenceDigest evidencePending evidenceCheckedAt').lean().catch(() => null);

            // ── Persist score with algorithm version + config snapshot ──
            const scoringInputs = {
                metrics: record.metrics,
                reputation: contributorReputation,
                timestamps: prTimestamps.slice(0, record.timestampCount)
            };
            const configurationSnapshot = {
                algorithm: getAlgorithmConfiguration(),
                weights: result.details?.weights || record.weights || getAlgorithmConfiguration().defaultWeights,
                repoConfig: record.repoConfig
                    ? {
                        name: record.repoConfig.name,
                        weights: record.repoConfig.weights,
                        bountyPool: record.repoConfig.bountyPool
                    }
                    : null,
            };

            let evidence = null;
            try {
                evidence = await createContributionEvidence({
                    algorithmVersion: ALGORITHM_VERSION,
                    scoringInputs,
                    configurationSnapshot,
                    score: prPoints
                });
            } catch (err) {
                console.error(
                    `Failed to generate contribution evidence for PR #${record.prData.number}:`,
                    err.message
                );
            }

            let scorePersisted = false;
            try {
                await ContributionScore.findOneAndUpdate(
                    scoreKey,
                    {
                        $set: {
                            score: prPoints,
                            algorithmVersion: ALGORITHM_VERSION,
                            configurationSnapshot,
                            ...(evidence && {
                                evidenceReference: evidence.reference,
                                evidenceHash: evidence.evidenceHash,
                                evidenceSchemaVersion: evidence.schemaVersion
                            }),
                            calculatedAt: new Date()
                        }
                    },
                    { upsert: true, new: true }
                );
                scorePersisted = true;
            } catch (dbErr) {
                console.error(
                    'Failed to persist contribution score:',
                    dbErr.message
                );
            }

            // Store the evidence package on IPFS and link its CID to this contribution.
            // Skipped when the score itself could not be saved, since there is nothing to link to.
            if (scorePersisted) {
                await ensureContributionEvidence({
                    contribution: {
                        ...scoreKey,
                        prUrl: record.prData.html_url,
                        mergedAt: record.prData.merged_at
                    },
                    scoreInputs: { ...record.metrics, reputation: contributorReputation, weights: result.details?.weights },
                    score: prPoints,
                    algorithm: { name: ALGORITHM_NAME, version: ALGORITHM_VERSION },
                    previous: previousScore,
                    token: githubToken
                }, options.evidence);
            }

            prDetails.push({
                id: record.prData.number,
                title: record.prData.title,
                repo: record.repoFullName,
 main
                score: prPoints,
                algorithmVersion: ALGORITHM_VERSION,
                status: 'merged',
 feature/duplicate-pr-detection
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
 main
        const finalScore = Math.min(100, Math.round(totalPoints * 10) / 10);

                date: record.prData.merged_at?.split('T')[0] || 'N/A',
                link: record.prData.html_url,
                proofOfBuild: record.proofOfBuild,
                ...record.attribution,
                reviews: record.prData.reviews || [],
                reviewers: record.prData.reviewers || [],
                substantiveReviewers: record.prData.substantiveReviewers || [],
                reviewSummary: record.prData.reviewSummary || null,
                scoreExplanation: explainPRScore(result, record.metrics)
            });
        }

        // Save historical reputation.
        if (user) {
            user.reputation = contributorReputation;
            user.reputationEvidence = repEvidence;

            await user.save().catch(err =>
                console.warn(
                    'Could not persist user reputation:',
                    err.message
                )
            );
        }

        const finalScore = Math.min(
            100,
            Math.round(totalPoints * 10) / 10
        );
 main

        return {
            username,
            finalScore,
            algorithmVersion: ALGORITHM_VERSION,
            reputation: contributorReputation,
            reputationEvidence: repEvidence,
            prs: prDetails,
            unverifiedPrs,
            meta: {
                computeTimeMs:
                    Date.now() - (options.startTime || Date.now()),
                prCount: prDetails.length,
                source: 'index',
                ...indexMeta(sync),
                proofOfBuild: proofMeta
            }
        };

    } catch (error) {
        console.error('Error computing score:', error);

        return {
            username,
            finalScore: 0,
            prs: [],
            error: error.message
        };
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

        if (!org || org.role !== 'organization') {
            return { contributors: [], recentEvents: [] };
        }

 feature/historical-score-preservation

 feature/duplicate-pr-detection
 main
        const repoQuery = repoNames.map(name => `repo:${name}`).join(' ');
        const searchQuery = `${repoQuery} is:pr is:merged updated:>2024-01-01`;
        const searchRes = await fetch(`https://api.github.com/search/issues?q=${encodeURIComponent(searchQuery)}&per_page=30`, { headers });
        const searchData = await searchRes.json();

        const repoNames = org.repositories.map(repo => repo.name);

        if (repoNames.length === 0) {
            return { contributors: [], recentEvents: [] };
        }
 main

        const repoKeys = new Set(
            repoNames.map(name => name.toLowerCase())
        );

        const sync = await syncIndex({
            scopes: repoNames.map(name => ({
                key: `repo:${name.toLowerCase()}`,
                qualifier: `repo:${name}`
            })),
            detailFilter: {},
            registeredKeys: repoKeys,
            headers,
            fetchReviews: true
        });

        const scoringFilter = {
            type: 'pr_merge',
            repoKey: { $in: [...repoKeys] },
            detailsFetchedAt: { $ne: null }
        };
        const proofRefresh = await refreshProofOfBuild({ filter: scoringFilter, token: githubToken });

        const events = await ContributionEvent.find(scoringFilter).sort({ mergedAt: -1 }).lean();

        const meta = {
            source: 'index',
            eventCount: events.length,
            ...indexMeta(sync),
            proofOfBuild: { ...summarizeProof(events), ...proofRefresh }
        };
        if (events.length === 0) return { contributors: [], recentEvents: [], meta };

 feature/duplicate-pr-detection
        const rawOrgPrs = [];

        const contributorsMap = {};
        const recentEvents = [];
        const contributorPRMap = {};
 main

        // Group indexed PRs by contributor.
        for (const event of events) {
            if (!isProofVerified(event)) continue;

 feature/duplicate-pr-detection
            const prRes = await fetch(prUrl, { headers });
            const basePrData = await prRes.json();
            const prData = await fetchEnrichedPRSignals(basePrData, headers);

            const repoFullName = prData.base.repo.full_name;
            const repoConfig = org.repositories.find(r => r.name === repoFullName);

 feature/historical-score-preservation
            const { record, preserved } = await getOrCreatePreservedPRScore({
                prData,
                username,
                repoFullName,
                weights: repoConfig?.weights,
                context: { reputation: 100 },
                forceRecalculate: Boolean(options.forceRecalculate)
            });

            const metrics = extractPRMetrics(prData);
            const result = calculatePRScore(metrics, repoConfig?.weights, { reputation: 100 });
            const prScore = result.score * 20;
 main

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

 feature/historical-score-preservation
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
 main
                cid: `bafybei${Math.random().toString(16).substring(2, 10)}`
            });

            const username = event.author;
            if (!username) continue;
            const prData = toPRShape(event);
            const repoConfig = org.repositories.find(
                repo => repo.name.toLowerCase() === event.repoKey
            );
            if (!repoConfig) continue;

            const repoFullName = event.repo;
            const metrics = extractPRMetrics(prData);

            if (!contributorPRMap[username]) {
                contributorPRMap[username] = {
                  prs: [],
                    avatar: event.authorAvatar
                };
            }

            contributorPRMap[username].prs.push({
                prData,
                attribution: attributionFromEvent(event),
                repoFullName,
                repoConfig,
                metrics
            });
        }

        // Calculate scores for each contributor.
        for (const [username, contributorData] of Object.entries(contributorPRMap)) {
            const existingUser = await User.findOne({ github: username });

            let contributorReputation = existingUser?.reputation;

            if (!contributorReputation) {
                const prs = contributorData.prs;

                const acceptedPRs = prs.length;

                const avgReviewScore = prs.reduce(
                    (sum, pr) => sum + pr.metrics.review,
                    0
                ) / acceptedPRs;

                const historicalImpact = prs.reduce(
                    (sum, pr) => sum + pr.metrics.impact,
                    0
                );

                const consistency = calculateConsistencyScore(
                    prs.map(pr => pr.prData)
                );

                const reputationResult = calculateHistoricalReputation({
                    acceptedPRs,
                    avgReviewScore,
                    historicalImpact,
                    consistency
                });

                contributorReputation = reputationResult.reputation;
            }

            contributorsMap[username] = {
                username,
                totalScore: 0,
                prCount: 0,
                avatar: contributorData.avatar,
                reputation: contributorReputation
            };

            for (const pr of contributorData.prs) {
                const result = calculatePRScore(
                    pr.metrics,
                    pr.repoConfig.weights,
                    { reputation: contributorReputation }
                );

                const prScore = result.score * 20;

                contributorsMap[username].totalScore += prScore;
                contributorsMap[username].prCount += 1;

                recentEvents.push({
                    username,
                    type: 'PR_MERGE',
                    repo: pr.repoFullName,
                    score: Math.round(prScore * 10) / 10,
                    timestamp: pr.prData.merged_at,
                    prNumber: pr.prData.number,
                    ...pr.attribution
                });
            }
 main
        }

        const contributors = Object.values(contributorsMap).map(contributor => ({
            ...contributor,
            totalScore: Math.min(
                100,
                Math.round(contributor.totalScore * 10) / 10
            )
        }));

        // Attach the real IPFS evidence CID where one is stored; otherwise null.
        // A CID is never generated here.
        const latestEvents = recentEvents.slice(0, 10);
        const evidenceCIDs = await getEvidenceCIDs(latestEvents.map(e => ({ username: e.username, repository: e.repo, prNumber: e.prNumber })));

        return {
            contributors: contributors.sort(
                (a, b) => b.totalScore - a.totalScore
            ),
            recentEvents: latestEvents.map(({ prNumber, ...event }) => ({
                ...event,
                cid: evidenceCIDs.get(evidenceKey({ username: event.username, repository: event.repo, prNumber })) ?? null
            })),
            meta
        };

    } catch (error) {
        console.error('Org contributors error:', error);
        return { contributors: [], recentEvents: [] };
    }
}