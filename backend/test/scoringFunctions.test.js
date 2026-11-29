import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

import {
    ALGORITHM_VERSION,
    calculateConsistencyScore,
    calculateHistoricalReputation,
    calculatePRScore,
    evaluateSinglePRScore,
    extractPRMetrics,
    getAlgorithmConfiguration
} from '../services/contributionService.js';
import {
    calculateQuadraticFunding,
    calculateSpamPenalty
} from '../services/kineticMechanisms.js';
import { CONTRIBUTION_ALGORITHM_REGISTRY } from '../services/historicalContributionAlgorithms.js';
import { DEFAULT_SCORING_WEIGHTS } from '../config/scoringWeights.js';

const BASE_METRICS = {
    impact: 0.6,
    complexity: 0.5,
    quality: 0.8,
    review: 0.7,
    priority: 0.4
};

const VALID_PR = {
    additions: 120,
    deletions: 40,
    changed_files: 6,
    commits: 3,
    review_comments: 2,
    merged: true,
    labels: [],
    created_at: '2026-11-01T10:00:00Z'
};

function assertClose(actual, expected, tolerance = 1e-12) {
    assert.ok(
        Math.abs(actual - expected) < tolerance,
        `Expected ${actual} to be within ${tolerance} of ${expected}`
    );
}

describe('extractPRMetrics(): individual metrics and boundary conditions', () => {
    it('computes log-scaled complexity capped at 10,000 changed lines', () => {
        assert.equal(extractPRMetrics({ additions: 0, deletions: 0 }).complexity, 0);

        const midLines = extractPRMetrics({ additions: 70, deletions: 30 });
        assertClose(midLines.complexity, Math.log(101) / Math.log(10001));

        const justUnderCap = extractPRMetrics({ additions: 9999, deletions: 0 });
        assert.ok(justUnderCap.complexity < 1.0);
        assertClose(justUnderCap.complexity, Math.log(10000) / Math.log(10001));

        assert.equal(extractPRMetrics({ additions: 6000, deletions: 4000 }).complexity, 1.0);
        assert.equal(extractPRMetrics({ additions: 40000, deletions: 10000 }).complexity, 1.0);
    });

    it('computes impact from changed_files and commits, capped at 1.0', () => {
        assert.equal(extractPRMetrics({}).impact, 0);
        assert.equal(extractPRMetrics({ changed_files: 5, commits: 4 }).impact, 0.28);
        assert.equal(extractPRMetrics({ changed_files: 25, commits: 0 }).impact, 1.0);
        assert.equal(extractPRMetrics({ changed_files: 20, commits: 10 }).impact, 1.0);
        assert.equal(extractPRMetrics({ changed_files: 40, commits: 25 }).impact, 1.0);
    });

    it('computes quality from strict refactor (deletions > additions) and merge bonuses', () => {
        assert.equal(extractPRMetrics({ additions: 50, deletions: 50, merged: false }).quality, 0.8);
        assert.equal(extractPRMetrics({ additions: 50, deletions: 10, merged: 'true' }).quality, 0.8);
        assert.equal(extractPRMetrics({ additions: 20, deletions: 21, merged: false }).quality, 0.9);
        assert.equal(extractPRMetrics({ additions: 50, deletions: 10, merged: true }).quality, 0.9);
        assert.equal(extractPRMetrics({ additions: 10, deletions: 50, merged: true }).quality, 1.0);
    });

    it('computes review from review_comments with baseline 0.5 and cap 1.0', () => {
        assert.equal(extractPRMetrics({}).review, 0.5);
        assert.equal(extractPRMetrics({ review_comments: 0 }).review, 0.5);
        assert.equal(extractPRMetrics({ review_comments: 3 }).review, 0.8);
        assert.equal(extractPRMetrics({ review_comments: 5 }).review, 1.0);
        assert.equal(extractPRMetrics({ review_comments: 25 }).review, 1.0);
    });

    it('computes priority from priority/high/critical/urgent labels case-insensitively', () => {
        assert.equal(extractPRMetrics({}).priority, 0.4);
        assert.equal(extractPRMetrics({ labels: [] }).priority, 0.4);
        assert.equal(extractPRMetrics({ labels: [{ name: 'bug' }, { name: 'docs' }] }).priority, 0.4);

        for (const label of ['priority', 'Priority-1', 'HIGH', 'high-impact', 'Critical', 'URGENT-fix']) {
            assert.equal(
                extractPRMetrics({ labels: [{ name: label }] }).priority,
                1.0,
                `Expected label '${label}' to yield priority 1.0`
            );
        }
    });
});

describe('calculatePRScore(): anti-gaming thresholds and filter precedence', () => {
    it('discards PRs strictly below the 0.3 quality threshold and accepts at 0.3', () => {
        assert.deepEqual(
            calculatePRScore({ ...BASE_METRICS, quality: 0.2999 }),
            { score: 0, reason: 'Failed minimum quality threshold' }
        );

        const atBoundary = calculatePRScore({ ...BASE_METRICS, quality: 0.3 });
        assert.equal(atBoundary.score, 0.5);
        assert.equal(atBoundary.spamPenalty, 1.0);
    });

    it('discards PRs strictly below the 0.3 review threshold and accepts at 0.3', () => {
        assert.deepEqual(
            calculatePRScore({ ...BASE_METRICS, review: 0.2999 }),
            { score: 0, reason: 'Failed minimum quality threshold' }
        );

        const atBoundary = calculatePRScore({ ...BASE_METRICS, review: 0.3 });
        assert.equal(atBoundary.score, 0.52);
        assert.equal(atBoundary.spamPenalty, 1.0);
    });

    it('discards micro PRs only when both impact < 0.2 and complexity < 0.2', () => {
        assert.deepEqual(
            calculatePRScore({ ...BASE_METRICS, impact: 0.1999, complexity: 0.1999 }),
            { score: 0, reason: 'Failed spam / micro PR filter' }
        );

        const impactAtBoundary = calculatePRScore({ ...BASE_METRICS, impact: 0.2, complexity: 0.0 });
        assert.equal(impactAtBoundary.score, 0.42);

        const complexityAtBoundary = calculatePRScore({ ...BASE_METRICS, impact: 0.0, complexity: 0.2 });
        assert.equal(complexityAtBoundary.score, 0.42);

        const bothAtBoundary = calculatePRScore({ ...BASE_METRICS, impact: 0.2, complexity: 0.2 });
        assert.equal(bothAtBoundary.score, 0.46);
    });

    it('evaluates minimum quality/review threshold before the micro-PR filter', () => {
        assert.deepEqual(
            calculatePRScore({
                impact: 0.05,
                complexity: 0.05,
                quality: 0.1,
                review: 0.1,
                priority: 0.4
            }),
            { score: 0, reason: 'Failed minimum quality threshold' }
        );
    });
});

describe('calculatePRScore(): weights, reputation multiplier, and 1.5x cap', () => {
    it('computes baseScore using default or custom weights without extra normalization', () => {
        const defaultResult = calculatePRScore(BASE_METRICS);
        const explicitDefault = calculatePRScore(BASE_METRICS, DEFAULT_SCORING_WEIGHTS);
        assert.equal(defaultResult.score, explicitDefault.score);
        assert.equal(defaultResult.score, 0.6);
        assertClose(defaultResult.details.baseScore, 0.6);

        const customWeights = { impact: 0.5, complexity: 0.2, quality: 0.1, review: 0.1, priority: 0.1 };
        const customResult = calculatePRScore(BASE_METRICS, customWeights);
        assertClose(customResult.details.baseScore, 0.59);
        assert.equal(customResult.score, 0.59);
    });

    it('applies logarithmic reputation scaling and caps multiplier strictly at 1.5x', () => {
        const zeroRep = calculatePRScore(BASE_METRICS, DEFAULT_SCORING_WEIGHTS, { reputation: 0 });
        assert.equal(zeroRep.details.repMult, 1.0);
        assert.equal(zeroRep.score, 0.6);

        const negRep = calculatePRScore(BASE_METRICS, DEFAULT_SCORING_WEIGHTS, { reputation: -0.5 });
        assert.equal(negRep.details.repMult, 1.0);
        assert.equal(negRep.score, 0.6);

        const rep50 = calculatePRScore(BASE_METRICS, DEFAULT_SCORING_WEIGHTS, { reputation: 50 });
        const rep250 = calculatePRScore(BASE_METRICS, DEFAULT_SCORING_WEIGHTS, { reputation: 250 });
        assert.ok(rep50.details.repMult > 1.0);
        assert.ok(rep250.details.repMult > rep50.details.repMult);
        assert.ok(rep250.details.repMult < 1.5);

        const expectedAt250 = 1 + 0.5 * (Math.log(251) / Math.log(501));
        assertClose(rep250.details.repMult, expectedAt250);
        assert.equal(rep250.score, Number((rep250.details.baseScore * expectedAt250).toFixed(4)));

        for (const highRep of [500, 501, 5000, 100000]) {
            const capped = calculatePRScore(BASE_METRICS, DEFAULT_SCORING_WEIGHTS, { reputation: highRep });
            assert.equal(capped.details.repMult, 1.5, `Expected 1.5x cap at reputation=${highRep}`);
            assert.equal(capped.score, 0.9);
        }
    });
});

describe('calculateSpamPenalty() & calculatePRScore(): timestamp history fallback and velocity penalties', () => {
    it('returns penalty 1.0 when timestamp history is omitted, null, empty, or single-entry', () => {
        assert.equal(calculateSpamPenalty(), 1.0);
        assert.equal(calculateSpamPenalty([]), 1.0);
        assert.equal(calculateSpamPenalty(['2026-11-01T10:00:00Z']), 1.0);

        const cases = [
            { context: undefined, expectedScore: 0.6 },
            { context: {}, expectedScore: 0.6 },
            { context: { reputation: 150 }, expectedScore: 0.8421 },
            { context: { timestamps: undefined }, expectedScore: 0.6 },
            { context: { timestamps: null }, expectedScore: 0.6 },
            { context: { timestamps: [] }, expectedScore: 0.6 },
            { context: { timestamps: ['2026-11-01T10:00:00Z'] }, expectedScore: 0.6 }
        ];

        for (const { context, expectedScore } of cases) {
            const result = calculatePRScore(BASE_METRICS, DEFAULT_SCORING_WEIGHTS, context);
            assert.equal(result.spamPenalty, 1.0);
            assert.equal(result.details.spamPenalty, 1.0);
            assert.equal(result.isSpamFlagged, false);
            assert.equal(result.score, expectedScore);
        }
    });

    it('applies diminishing-returns count penalty rounded to 4 decimals when last two PRs are >= 10 mins apart', () => {
        assert.equal(
            calculateSpamPenalty(['2026-11-01T10:00:00Z', '2026-11-01T10:10:00Z']),
            0.9091
        );

        assert.equal(
            calculateSpamPenalty([
                new Date('2026-11-01T10:00:00Z'),
                new Date('2026-11-01T11:00:00Z'),
                new Date('2026-11-01T12:00:00Z')
            ]),
            0.8333
        );

        assert.equal(
            calculateSpamPenalty([
                '2026-11-01T10:00:00Z',
                '2026-11-01T11:00:00Z',
                '2026-11-01T12:00:00Z',
                '2026-11-01T13:00:00Z'
            ]),
            0.7692
        );

        // Velocity check inspects only the last two timestamps; an earlier burst does not penalize a later spaced PR.
        assert.equal(
            calculateSpamPenalty([
                '2026-11-01T10:00:00Z',
                '2026-11-01T10:02:00Z',
                '2026-11-01T10:30:00Z'
            ]),
            0.8333
        );
    });

    it('applies additional 20% velocity penalty when last two PRs are < 10 mins apart and flags spam < 0.8', () => {
        assert.equal(
            calculateSpamPenalty(['2026-11-01T10:00:00Z', '2026-11-01T10:09:59Z']),
            0.7273
        );

        assert.equal(
            calculateSpamPenalty([
                '2026-11-01T10:00:00Z',
                '2026-11-01T10:30:00Z',
                '2026-11-01T11:00:00Z',
                '2026-11-01T11:05:00Z'
            ]),
            0.6154
        );

        const rapidResult = calculatePRScore(BASE_METRICS, DEFAULT_SCORING_WEIGHTS, {
            timestamps: ['2026-11-01T10:00:00Z', '2026-11-01T10:05:00Z']
        });
        assert.equal(rapidResult.spamPenalty, 0.7273);
        assert.equal(rapidResult.isSpamFlagged, true);
        assert.equal(rapidResult.score, 0.4364);

        const spacedBelowThreshold = calculatePRScore(BASE_METRICS, DEFAULT_SCORING_WEIGHTS, {
            timestamps: [
                '2026-11-01T10:00:00Z',
                '2026-11-01T11:00:00Z',
                '2026-11-01T12:00:00Z',
                '2026-11-01T13:00:00Z'
            ]
        });
        assert.equal(spacedBelowThreshold.spamPenalty, 0.7692);
        assert.equal(spacedBelowThreshold.isSpamFlagged, true);
        assert.equal(spacedBelowThreshold.score, 0.4615);

        const spacedAboveThreshold = calculatePRScore(BASE_METRICS, DEFAULT_SCORING_WEIGHTS, {
            timestamps: [
                '2026-11-01T10:00:00Z',
                '2026-11-01T10:30:00Z',
                '2026-11-01T11:00:00Z'
            ]
        });
        assert.equal(spacedAboveThreshold.spamPenalty, 0.8333);
        assert.equal(spacedAboveThreshold.isSpamFlagged, false);
        assert.equal(spacedAboveThreshold.score, 0.5);
    });
});

describe('evaluateSinglePRScore(): single-PR evaluation with contributor history', () => {
    it('scores a standalone PR with penalty 1.0 and applies velocity penalty from createdAt or submittedAt history', () => {
        const firstPR = evaluateSinglePRScore(VALID_PR);
        assert.equal(firstPR.spamPenalty, 1.0);
        assert.equal(firstPR.isSpamFlagged, false);
        assert.equal(firstPR.score, 0.5703);

        const fromSubmittedAt = evaluateSinglePRScore(
            { ...VALID_PR, created_at: '2026-11-01T10:05:00Z' },
            [{ submittedAt: '2026-11-01T10:00:00Z' }]
        );
        assert.equal(fromSubmittedAt.spamPenalty, 0.7273);
        assert.equal(fromSubmittedAt.isSpamFlagged, true);
        assert.equal(fromSubmittedAt.score, 0.4148);

        const fromCreatedAt = evaluateSinglePRScore(
            { ...VALID_PR, createdAt: '2026-11-01T10:30:00Z' },
            [{ createdAt: '2026-11-01T10:00:00Z' }]
        );
        assert.equal(fromCreatedAt.spamPenalty, 0.9091);
        assert.equal(fromCreatedAt.isSpamFlagged, false);
        assert.equal(fromCreatedAt.score, 0.5185);
    });

    it('rejects micro PRs via extractPRMetrics + calculatePRScore filter', () => {
        const microPR = evaluateSinglePRScore({
            additions: 1,
            deletions: 0,
            changed_files: 1,
            commits: 1,
            merged: true,
            created_at: '2026-11-01T10:00:00Z'
        });
        assert.deepEqual(microPR, { score: 0, reason: 'Failed spam / micro PR filter' });
    });
});

describe('calculateConsistencyScore() & calculateHistoricalReputation(): consistency and clamping', () => {
    it('handles null input, updated_at fallback, and PRs missing timestamps', () => {
        assert.equal(calculateConsistencyScore(null), 0);
        assert.equal(calculateConsistencyScore([]), 0);
        assert.equal(calculateConsistencyScore([{ updated_at: '2026-11-04T12:00:00Z' }]), 0.5);
        assert.equal(calculateConsistencyScore([{}, { merged_at: '2026-11-04T12:00:00Z' }]), 0.5);

        // Mid-week noon timestamps avoid local-timezone week rollover.
        const threeWeeks = calculateConsistencyScore([
            { updated_at: '2026-01-07T12:00:00Z' },
            { updated_at: '2026-01-21T12:00:00Z' },
            { merged_at: '2026-02-04T12:00:00Z' }
        ]);
        assert.equal(threeWeeks, 0.6);
    });

    it('clamps out-of-range/invalid evidence inputs and rounds reputation to 2 decimals', () => {
        const clamped = calculateHistoricalReputation(
            {
                acceptedPRs: -4,
                avgReviewScore: 2.5,
                historicalImpact: -10,
                consistency: -0.5
            },
            { alpha: 10, beta: 25, gamma: 30, delta: 20 }
        );
        assert.equal(clamped.evidence.acceptedPRs, 0);
        assert.equal(clamped.evidence.avgReviewScore, 1.0);
        assert.equal(clamped.evidence.historicalImpact, 0);
        assert.equal(clamped.evidence.consistency, 0);
        assert.equal(clamped.reputation, 25);

        const invalid = calculateHistoricalReputation(
            {
                acceptedPRs: 'not-a-number',
                avgReviewScore: NaN,
                historicalImpact: undefined,
                consistency: 5
            },
            { alpha: 10, beta: 25, gamma: 30, delta: 20 }
        );
        assert.equal(invalid.evidence.acceptedPRs, 0);
        assert.equal(invalid.evidence.avgReviewScore, 0);
        assert.equal(invalid.evidence.historicalImpact, 0);
        assert.equal(invalid.evidence.consistency, 1.0);
        assert.equal(invalid.reputation, 20);

        const rounded = calculateHistoricalReputation(
            { acceptedPRs: 1, avgReviewScore: 0.333, historicalImpact: 0.333, consistency: 0.5 },
            { alpha: 1, beta: 1, gamma: 1, delta: 1 }
        );
        assert.equal(rounded.reputation, 2.17);
    });
});

describe('verifyMstsV2Score(): historical msts-v2.0.0 parity', () => {
    const verifier = CONTRIBUTION_ALGORITHM_REGISTRY[ALGORITHM_VERSION];
    const algorithm = getAlgorithmConfiguration();
    const weights = { impact: 0.3, complexity: 0.25, quality: 0.2, review: 0.15, priority: 0.1 };

    it('matches calculatePRScore persisted points across uncapped, capped, and penalized cases', () => {
        const scenarios = [
            { reputation: 120, timestamps: [] },
            { reputation: 700, timestamps: ['2026-11-01T10:00:00Z', '2026-11-02T10:00:00Z'] },
            { reputation: 0, timestamps: ['2026-11-01T10:00:00Z', '2026-11-01T10:05:00Z'] }
        ];

        for (const scenario of scenarios) {
            const live = calculatePRScore(BASE_METRICS, weights, scenario);
            const expectedPoints = Math.round(live.score * algorithm.pointsScale * 10) / 10;
            const verifiedPoints = verifier(
                { metrics: BASE_METRICS, ...scenario },
                { algorithm, weights }
            );
            assert.equal(verifiedPoints, expectedPoints);
        }
    });

    it('enforces anti-gaming filters and rejects malformed scoring inputs', () => {
        assert.equal(
            verifier({ metrics: { ...BASE_METRICS, quality: 0.1 }, reputation: 100, timestamps: [] }, { algorithm, weights }),
            0
        );
        assert.equal(
            verifier({ metrics: { ...BASE_METRICS, impact: 0.1, complexity: 0.1 }, reputation: 100, timestamps: [] }, { algorithm, weights }),
            0
        );

        assert.throws(
            () => verifier({ metrics: { ...BASE_METRICS, impact: NaN }, reputation: 0, timestamps: [] }, { algorithm, weights }),
            /Invalid metric/
        );
        assert.throws(
            () => verifier({ metrics: BASE_METRICS, reputation: -1, timestamps: [] }, { algorithm, weights }),
            /Invalid contributor reputation/
        );
        assert.throws(
            () => verifier({ metrics: BASE_METRICS, reputation: 0, timestamps: null }, { algorithm, weights }),
            /Invalid timestamp evidence/
        );
    });
});

describe('calculateQuadraticFunding(): quadratic match and pool distribution', () => {
    it('prioritizes broad voter support over concentrated whales and handles zero-weight pools', () => {
        const zeroPool = calculateQuadraticFunding(1000, [
            { name: 'ZeroA', voters: [] },
            { name: 'ZeroB', voters: [{ mstsScore: 0 }] }
        ]);
        assert.equal(zeroPool[0].quadraticMatchWeight, 0);
        assert.equal(zeroPool[1].quadraticMatchWeight, 0);

        const distributed = calculateQuadraticFunding(1000, [
            { name: 'Community', voters: [{ mstsScore: 25 }, { mstsScore: 25 }, { mstsScore: 25 }, { mstsScore: 25 }] },
            { name: 'Whale', voters: [{ mstsScore: 100 }] }
        ]);
        assert.deepEqual(distributed, [
            {
                projectName: 'Community',
                totalVoters: 4,
                quadraticWeight: 400,
                poolPercentage: '80%',
                allocatedFunds: 800
            },
            {
                projectName: 'Whale',
                totalVoters: 1,
                quadraticWeight: 100,
                poolPercentage: '20%',
                allocatedFunds: 200
            }
        ]);
    });
});
