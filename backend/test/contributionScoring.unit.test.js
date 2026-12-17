import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

import {
    calculateConsistencyScore,
    calculateHistoricalReputation,
    calculatePRScore,
    evaluateSinglePRScore,
    extractPRMetrics,
    getOrCreatePreservedPRScore
} from '../services/contributionService.js';
import {
    DEFAULT_SCORING_WEIGHTS,
    mergeScoringWeights,
    validateScoringWeights
} from '../config/scoringWeights.js';

const VALID_PR = {
    number: 42,
    title: 'Improve contribution processing',
    html_url: 'https://github.com/example/project/pull/42',
    additions: 200,
    deletions: 20,
    changed_files: 4,
    commits: 3,
    review_comments: 5,
    merged: true,
    labels: []
};

const VALID_METRICS = {
    impact: 0.5,
    complexity: 0.6,
    quality: 0.9,
    review: 0.8,
    priority: 0.4
};

describe('backend contribution scoring unit tests', () => {
    describe('extractPRMetrics: scoring dimensions', () => {
        it('normalizes complexity from additions and deletions', () => {
            const result = extractPRMetrics({ additions: 99, deletions: 1 });
            const expected = Math.log(101) / Math.log(10001);
            assert.ok(Math.abs(result.complexity - expected) < 1e-12);
        });

        it('calculates impact from changed files and commits and caps it at one', () => {
            assert.equal(extractPRMetrics({ changed_files: 10, commits: 5 }).impact, 0.5);
            assert.equal(extractPRMetrics({ changed_files: 100, commits: 50 }).impact, 1);
        });

        it('applies the documented refactor and merge quality increments', () => {
            assert.equal(extractPRMetrics({ additions: 5, deletions: 6 }).quality, 0.9);
            assert.equal(extractPRMetrics({ additions: 5, deletions: 6, merged: true }).quality, 1);
            assert.equal(extractPRMetrics({ additions: 6, deletions: 5, merged: false }).quality, 0.8);
        });

        it('calculates review score from review comments and caps it at one', () => {
            assert.equal(extractPRMetrics({ review_comments: 5 }).review, 1);
            assert.equal(extractPRMetrics({ review_comments: 100 }).review, 1);
            assert.equal(extractPRMetrics({ review_comments: 0 }).review, 0.5);
        });

        it('recognizes priority labels without depending on label casing', () => {
            assert.equal(extractPRMetrics({ labels: [{ name: 'URGENT' }] }).priority, 1);
            assert.equal(extractPRMetrics({ labels: [{ name: 'good first issue' }] }).priority, 0.4);
        });

        it('uses safe defaults for missing, malformed and negative metadata', () => {
            const result = extractPRMetrics({
                additions: -10,
                deletions: Number.NaN,
                changed_files: Number.POSITIVE_INFINITY,
                commits: '5',
                review_comments: -2,
                labels: [null, {}, { name: 12 }]
            });

            assert.deepEqual(result, {
                impact: 0,
                complexity: 0,
                quality: 0.8,
                review: 0.5,
                priority: 0.4
            });
            assert.ok(Object.values(result).every(value => Number.isFinite(value) && value >= 0 && value <= 1));
            assert.deepEqual(extractPRMetrics(null), {
                impact: 0,
                complexity: 0,
                quality: 0.8,
                review: 0.5,
                priority: 0.4
            });
        });
    });

    describe('calculatePRScore: weighted scoring and reputation normalization', () => {
        it('uses each configured scoring dimension in the weighted base score', () => {
            const weights = { impact: 0.3, complexity: 0.1, quality: 0.2, review: 0.25, priority: 0.15 };
            const result = calculatePRScore(VALID_METRICS, weights, { reputation: 0 });
            const expected =
                weights.impact * VALID_METRICS.impact +
                weights.complexity * VALID_METRICS.complexity +
                weights.quality * VALID_METRICS.quality +
                weights.review * VALID_METRICS.review +
                weights.priority * VALID_METRICS.priority;

            assert.equal(result.details.baseScore, expected);
            assert.equal(result.score, Number(expected.toFixed(4)));
        });

        it('normalizes zero, negative, maximum and over-maximum reputation deterministically', () => {
            const atZero = calculatePRScore(VALID_METRICS, DEFAULT_SCORING_WEIGHTS, { reputation: 0 });
            const belowZero = calculatePRScore(VALID_METRICS, DEFAULT_SCORING_WEIGHTS, { reputation: -10 });
            const atMaximum = calculatePRScore(VALID_METRICS, DEFAULT_SCORING_WEIGHTS, { reputation: 500 });
            const aboveMaximum = calculatePRScore(VALID_METRICS, DEFAULT_SCORING_WEIGHTS, { reputation: 5000 });

            assert.equal(atZero.details.repMult, 1);
            assert.equal(belowZero.details.repMult, 1);
            assert.equal(atMaximum.details.repMult, 1.5);
            assert.equal(aboveMaximum.details.repMult, 1.5);
            assert.ok(aboveMaximum.score <= atZero.score * 1.5);
        });

        it('returns a zero score when quality, review or micro-contribution thresholds fail', () => {
            assert.equal(calculatePRScore({ ...VALID_METRICS, quality: 0.29 }).score, 0);
            assert.equal(calculatePRScore({ ...VALID_METRICS, review: 0.29 }).score, 0);
            assert.equal(calculatePRScore({ ...VALID_METRICS, impact: 0.1, complexity: 0.1 }).score, 0);
        });
    });

    describe('reputation calculation and normalization', () => {
        it('clamps evidence values and produces a deterministic weighted reputation', () => {
            const result = calculateHistoricalReputation(
                { acceptedPRs: -3, avgReviewScore: 2, historicalImpact: -4, consistency: 1.5 },
                { alpha: 1, beta: 1, gamma: 1, delta: 1 }
            );

            assert.equal(result.reputation, 2);
            assert.deepEqual(
                {
                    acceptedPRs: result.evidence.acceptedPRs,
                    avgReviewScore: result.evidence.avgReviewScore,
                    historicalImpact: result.evidence.historicalImpact,
                    consistency: result.evidence.consistency
                },
                { acceptedPRs: 0, avgReviewScore: 1, historicalImpact: 0, consistency: 1 }
            );
        });

        it('returns zero reputation for empty evidence and supports explicit zero weights', () => {
            const empty = calculateHistoricalReputation({});
            const zeroWeighted = calculateHistoricalReputation(
                { acceptedPRs: 10, avgReviewScore: 1, historicalImpact: 5, consistency: 1 },
                { alpha: 0, beta: 0, gamma: 0, delta: 0 }
            );

            assert.equal(empty.reputation, 0);
            assert.equal(zeroWeighted.reputation, 0);
        });

        it('calculates consistency from distinct active weeks and handles empty or invalid history', () => {
            assert.equal(calculateConsistencyScore([]), 0);
            assert.equal(calculateConsistencyScore([{ merged_at: 'not-a-date' }]), 0.5);
            assert.equal(calculateConsistencyScore([
                { merged_at: '2026-01-05T10:00:00Z' },
                { merged_at: '2026-01-06T10:00:00Z' },
                { merged_at: '2026-02-10T10:00:00Z' }
            ]), 0.4);
        });
    });

    describe('scoring weight validation and merging', () => {
        it('accepts valid boundary weights and rejects malformed configurations', () => {
            assert.equal(validateScoringWeights({
                impact: 1, complexity: 0, quality: 0, review: 0, priority: 0
            }).valid, true);

            for (const invalid of [
                null,
                [],
                { impact: 1 },
                { impact: 0.2, complexity: 0.2, quality: 0.2, review: 0.2, priority: 0.2, extra: 0 },
                { impact: -0.1, complexity: 0.3, quality: 0.3, review: 0.3, priority: 0.2 },
                { impact: Number.NaN, complexity: 0, quality: 0, review: 0, priority: 0 }
            ]) {
                assert.equal(validateScoringWeights(invalid).valid, false);
            }
        });

        it('merges partial updates without mutating the current configuration', () => {
            const current = { ...DEFAULT_SCORING_WEIGHTS };
            const merged = mergeScoringWeights(current, { impact: 0.4, complexity: 0 });

            assert.deepEqual(current, DEFAULT_SCORING_WEIGHTS);
            assert.deepEqual(merged, {
                impact: 0.4, complexity: 0, quality: 0.2, review: 0.2, priority: 0.2
            });
            assert.equal(validateScoringWeights(merged).valid, false);
        });
    });

    describe('contribution processing', () => {
        it('evaluates a single PR with malformed history entries without throwing', () => {
            const result = evaluateSinglePRScore(
                { ...VALID_PR, created_at: '2026-11-01T10:00:00Z' },
                [null, {}, { createdAt: 'invalid-date' }, { submittedAt: '2026-11-01T10:05:00Z' }]
            );

            assert.ok(Number.isFinite(result.score));
            assert.ok(result.score >= 0);
        });

        it('preserves an existing historical score without attempting an update', async () => {
            const existing = { contributionKey: 'org/repo#42', finalScore: 12.5 };
            let updateCalled = false;
            const store = {
                findOne: async () => existing,
                findOneAndUpdate: async () => {
                    updateCalled = true;
                    throw new Error('should not update a preserved score');
                }
            };

            const result = await getOrCreatePreservedPRScore({
                prData: VALID_PR,
                username: 'alice',
                repoFullName: 'org/repo',
                store
            });

            assert.equal(result.record, existing);
            assert.equal(result.preserved, true);
            assert.equal(updateCalled, false);
        });

        it('processes a new contribution without requiring a database or external service', async () => {
            const result = await getOrCreatePreservedPRScore({
                prData: VALID_PR,
                username: 'alice',
                repoFullName: 'org/repo',
                store: null
            });

            assert.equal(result.preserved, false);
            assert.equal(result.record.contributionKey, 'org/repo#42');
            assert.equal(result.record.username, 'alice');
            assert.equal(result.record.repo, 'org/repo');
            assert.equal(result.record.prNumber, 42);
            assert.ok(Number.isFinite(result.record.rawScore));
            assert.ok(Number.isFinite(result.record.finalScore));
            assert.equal(result.record.status, 'merged');
        });
    });
});
