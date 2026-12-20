import { githubRequest } from './githubRequest.js';
import { logger } from './logger.js';
/**
 * Contribution Scoring Service — based on contribution_algo.md
 *
 * This service fetches real data from GitHub and computes a score
 * following the MSTS v2 Final Algorithm specifications.
 */

import User from '../models/User.js';
import { calculateSubstantiveReviewScore } from './reviewEvaluator.js';

import { calculateSpamPenalty } from './kineticMechanisms.js';
import AlgorithmVersion from '../models/AlgorithmVersion.js';
import ContributionScore from '../models/ContributionScore.js';
import ContributionEvidence from '../models/ContributionEvidence.js';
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

const MAX_LINES = 10000;
const REPUTATION_INFLUENCE_LAMBDA = 0.5;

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
        const searchRes = await githubRequest(`https://api.github.com/search/issues?q=${encodeURIComponent(searchQuery)}&per_page=15`, { headers });
        if (!searchRes.ok) throw new Error(`GitHub search failed (HTTP ${searchRes.status})`);
        const searchData = await searchRes.json();
        if (!Array.isArray(searchData?.items) || !Number.isInteger(searchData.total_count) || searchData.incomplete_results) {
            throw new Error('GitHub search returned incomplete data');
        }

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
            if (!prUrl) throw new Error('GitHub search item is missing a pull request URL');
            {
                const prRes = await githubRequest(prUrl, { headers });
                if (!prRes.ok) throw new Error(`GitHub pull request failed (HTTP ${prRes.status})`);
                const prData = await prRes.json();
                prs.push({
                    prData,
                    metrics: extractPRMetrics(prData)
                });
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
        logger.error('scoring.reputation.fetch_failed');
        throw err;
    }
}

// ─────────────────────────────────────────────────────────────
//  Algorithm Versioning
// ─────────────────────────────────────────────────────────────

export const ALGORITHM_VERSION = 'msts-v2.0.0';
export const ALGORITHM_NAME = 'MSTS Contribution Scoring';

/**
 * Returns the exact configuration used by the scoring algorithm.
 */
export function getAlgorithmConfiguration() {
    return {
        maxLines: MAX_LINES,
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
 * Derives normalized inputs for the algorithm from a GitHub PR object
 */
export function extractPRMetrics(pr = {}) {
    // Treat malformed numeric metadata as absent. GitHub normally supplies
    // non-negative numbers, but imported/test payloads may not.
    const input = pr && typeof pr === 'object' ? pr : {};
    const nonNegative = value =>
        typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : 0;

    // 1. Complexity (log-scaled lines)
    const additions = nonNegative(input.additions);
    const deletions = nonNegative(input.deletions);
    const linesChanged = additions + deletions;
    const complexity = Math.min(1.0, Math.log(linesChanged + 1) / Math.log(MAX_LINES + 1));

    // 2. Impact (proxied by changed files and commits)
    const changedFiles = nonNegative(input.changed_files);
    const commits = nonNegative(input.commits);
    const impactRaw = (changedFiles * 2 + commits) / 50;
    const impact = Math.min(1.0, impactRaw);

    // 3. Quality (proxy: based on deletions/refactor ratio)
    let quality = 0.8;
    if (deletions > additions) quality += 0.1; // refactor bonus
    if (input.merged === true) quality += 0.1; // merge bonus
    quality = Math.min(1.0, quality);

    // 4. Review (proxy based on review comments)
    const reviewRaw = nonNegative(input.review_comments) / 10;
    const review = Math.min(1.0, reviewRaw + 0.5);

    // 5. Priority (proxy based on repo popularity or labels)
    const labels = Array.isArray(input.labels) ? input.labels : [];
    const hasPriorityLabel = labels.some(label =>
        typeof label?.name === 'string' &&
        ['priority', 'high', 'critical', 'urgent'].some(keyword =>
            label.name.toLowerCase().includes(keyword)
        )
    );
    const priority = hasPriorityLabel ? 1.0 : 0.4;

    return { impact, complexity, quality, review, priority };
}

/**
 * Computes the Final Score for a PR based on contribution_algo.md
 * Integrates MSTS Anti-Gaming, Log-scaled Base Impact, Reputation, and Velocity Penalties.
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

    // Step 3: Reputation Multiplier
    const rawReputation = context.reputation || 0;
    const R_max = 500;
    const R_norm = Math.max(0, Math.log(rawReputation + 1) / Math.log(R_max + 1));

    let repMult = 1 + (REPUTATION_INFLUENCE_LAMBDA * Math.min(1.0, R_norm));
    repMult = Math.min(1.5, repMult);

    // Step 4: Velocity Spam Penalty
    const prTimestamps = context.timestamps || [];
    const spamPenalty = calculateSpamPenalty(prTimestamps);

    // Step 5: Final Score Formula: (Base * Rep) * Penalty
    const finalScore = Number((baseScore * repMult * spamPenalty).toFixed(4));

    return {
        score: finalScore,
        spamPenalty,
        isSpamFlagged: spamPenalty < 0.8,
        details: { metrics, weights: w, baseScore, repMult, spamPenalty }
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
    algorithmVersion = ALGORITHM_VERSION,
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
            factors: FACTORS.map(name => ({ name, value: metrics[name] ?? null }))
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
        formula: 'score = baseScore * reputationMultiplier * spamPenalty'
    };
}

/**
 * Synchronous helper for evaluating single PR payload and timestamp history
 */
export function evaluateSinglePRScore(prData = {}, contributorHistory = []) {
    const history = Array.isArray(contributorHistory) ? contributorHistory : [];
    const prTimestamps = history
        .filter(pr => pr && typeof pr === 'object')
        .map(pr => pr.createdAt || pr.submittedAt)
        .filter(value => value != null && Number.isFinite(new Date(value).getTime()));

    const submittedAt = prData?.createdAt || prData?.created_at;
    prTimestamps.push(
        submittedAt != null && Number.isFinite(new Date(submittedAt).getTime())
            ? submittedAt
            : new Date()
    );

    const metrics = extractPRMetrics(prData);
    return calculatePRScore(metrics, null, { timestamps: prTimestamps });
}

/**
 * Main function: Fetches real PRs from GitHub and computes overall Contribution Score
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

        // Build a map of all repositories registered on the platform.
        const allOrgUsers = await User.find({
            'repositories.0': { $exists: true }
        });

        const registeredRepoMap = {};

        for (const orgUser of allOrgUsers) {
            for (const repo of orgUser.repositories) {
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

        if (sync.partial || sync.incomplete || sync.truncated || sync.historyTruncated?.length) {
            throw new Error('GitHub contribution data is incomplete; scoring was not updated');
        }

        const scoringFilter = {
            authorKey,
            type: 'pr_merge',
            repoKey: { $in: [...registeredKeys] },
            detailsFetchedAt: { $ne: null }
        };
        const proofRefresh = await refreshProofOfBuild({ filter: scoringFilter, token: githubToken });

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

        // Prepare PR records for MSTS scoring.
        for (const event of events) {
            const prData = toPRShape(event);
            const repoFullName = event.repo;
            const repoKey = event.repoKey;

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

            const metrics = extractPRMetrics(prData);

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

            const scoreKey = { username, repository: record.repoFullName, prNumber: record.prData.number };
            const previousScore = await ContributionScore.findOne(scoreKey)
                .select('score algorithmVersion configurationSnapshot calculatedAt evidenceReference evidenceHash evidenceSchemaVersion evidenceCID evidenceDigest evidencePending evidenceCheckedAt')
                .lean()
                .catch(() => null);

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

            // Only create immutable score evidence for a score that does not yet exist.
            // Existing score evidence must never be replaced by a newly calculated snapshot.
            let evidence = null;
            if (!previousScore) {
                try {
                    evidence = await createContributionEvidence({
                        algorithmVersion: ALGORITHM_VERSION,
                        scoringInputs,
                        configurationSnapshot,
                        score: prPoints
                    });
                } catch {
                    logger.warn('scoring.evidence.create_failed', { prNumber: record.prData.number });
                }
            }

            let scoreRecord = null;
            try {
                scoreRecord = await ContributionScore.findOneAndUpdate(
                    scoreKey,
                    {
                        $setOnInsert: {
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
                    { upsert: true, new: true, setDefaultsOnInsert: true }
                );
            } catch {
                logger.warn('scoring.score.write_failed', { prNumber: record.prData.number });
            }

            const scorePersisted = Boolean(scoreRecord);
            const persistedScore = scoreRecord?.score ?? previousScore?.score ?? prPoints;
            const persistedAlgorithmVersion = scoreRecord?.algorithmVersion ?? previousScore?.algorithmVersion ?? ALGORITHM_VERSION;

            // Use the immutable evidence payload as the source of truth for CI packages.
            // Never publish freshly recalculated inputs against an older persisted score.
            const evidenceReference = scoreRecord?.evidenceReference ?? previousScore?.evidenceReference;
            let persistedEvidencePayload = null;

            // Always load the evidence linked to the score that MongoDB retained.
            // This also handles concurrent first-time scoring safely.
            if (scorePersisted && evidenceReference) {
                persistedEvidencePayload = await ContributionEvidence.findById(evidenceReference)
                    .lean()
                    .then(item => item?.payload || null)
                    .catch(() => null);
            } else if (
                scorePersisted &&
                evidence &&
                scoreRecord?.evidenceReference === evidence.reference
            ) {
                persistedEvidencePayload = evidence.payload;
            }

            if (scorePersisted && persistedEvidencePayload) {
                const originalInputs = persistedEvidencePayload.scoringInputs || {};
                const originalConfig = persistedEvidencePayload.configurationSnapshot || {};
                await ensureContributionEvidence({
                    contribution: {
                        ...scoreKey,
                        prUrl: record.prData.html_url,
                        mergedAt: record.prData.merged_at
                    },
                    scoreInputs: {
                        ...(originalInputs.metrics || {}),
                        reputation: originalInputs.reputation,
                        weights: originalConfig.weights
                    },
                    score: persistedScore,
                    algorithm: {
                        name: ALGORITHM_NAME,
                        version: persistedAlgorithmVersion
                    },
                    previous: previousScore,
                    token: githubToken
                }, options.evidence);
            }

            totalPoints += persistedScore;

            prDetails.push({
                id: record.prData.number,
                title: record.prData.title,
                repo: record.repoFullName,
                score: persistedScore,
                algorithmVersion: persistedAlgorithmVersion,
                status: 'merged',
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

            await user.save().catch(() => logger.warn('scoring.reputation.write_failed'));
        }

        const finalScore = Math.min(
            100,
            Math.round(totalPoints * 10) / 10
        );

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
        logger.error('scoring.contribution.failed');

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
 */
export async function computeOrgContributors(orgId, token, { throwOnError = false } = {}) {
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

        const repoNames = org.repositories.map(repo => repo.name);

        if (repoNames.length === 0) {
            return { contributors: [], recentEvents: [] };
        }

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

        if (sync.partial || sync.incomplete || sync.truncated || sync.historyTruncated?.length) {
            throw new Error('GitHub contribution data is incomplete; scoring was not updated');
        }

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

        const contributorsMap = {};
        const recentEvents = [];
        const contributorPRMap = {};

        // Group indexed PRs by contributor.
        for (const event of events) {
            if (!isProofVerified(event)) continue;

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
        logger.error('scoring.organization.failed');
      
        if (throwOnError) throw error;
      
        return { contributors: [], recentEvents: [] };
    }
}
