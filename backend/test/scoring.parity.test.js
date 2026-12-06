import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { CONTRIBUTION_ALGORITHM_REGISTRY } from '../services/historicalContributionAlgorithms.js';
import {
    extractPRMetrics,
    calculatePRScore,
    calculateHistoricalReputation,
    getAlgorithmConfiguration,
    ALGORITHM_VERSION
} from '../services/contributionService.js';

// Fixed expected values for the current MSTS scoring model. These guard the
// metadata fallback, weighted score, reputation multiplier and velocity penalty.

const PR = { additions: 420, deletions: 130, changed_files: 9, commits: 5, review_comments: 6, merged: true, labels: [{ name: 'priority-high' }] };
const FOUR_PRS = ['2026-11-01T00:00:00Z', '2026-11-02T00:00:00Z', '2026-11-03T00:00:00Z', '2026-11-04T00:00:00Z'];

describe('scoring behaviour is unchanged', () => {
    it('extracts the same PR metrics', () => {
        const m = extractPRMetrics(PR);
        assert.equal(m.impact, 0.46);
        assert.equal(m.complexity, 0.6064255429650314);
        assert.equal(m.quality, 0.9);
        assert.equal(m.review, 1);
        assert.equal(m.priority, 1);
    });

    it('gives the same final score with reputation and no velocity penalty', () => {
        const r = calculatePRScore(extractPRMetrics(PR), null, { reputation: 120 });
        assert.equal(r.details.baseScore, 0.7932851085930063);
        assert.equal(r.details.repMult, 1.3857241771164996);
        assert.equal(r.score, 1.0993);
    });

    it('gives the same final score with the velocity penalty applied', () => {
        const r = calculatePRScore(extractPRMetrics(PR), null, { reputation: 120, timestamps: FOUR_PRS });
        assert.equal(r.spamPenalty, 0.7692);
        assert.equal(r.score, 0.8456);
    });

    it('keeps the anti-gaming filters', () => {
        assert.deepEqual(
            calculatePRScore({ impact: 0.1, complexity: 0.1, quality: 0.9, review: 0.9, priority: 0.4 }, null, {}),
            { score: 0, reason: 'Failed spam / micro PR filter' }
        );
        assert.deepEqual(
            calculatePRScore({ impact: 0.5, complexity: 0.5, quality: 0.2, review: 0.9, priority: 0.4 }, null, {}),
            { score: 0, reason: 'Failed minimum quality threshold' }
        );
    });

    it('gives the same historical reputation', () => {
        const r = calculateHistoricalReputation({ acceptedPRs: 5, avgReviewScore: 0.8, historicalImpact: 2.5, consistency: 0.6 });
        assert.equal(r.reputation, 157);
    });

    it('keeps the algorithm version and configuration', () => {
        assert.equal(ALGORITHM_VERSION, 'msts-v2.1.0');
        const c = getAlgorithmConfiguration();
        assert.equal(c.maxLines, 10000);
        assert.equal(c.reputationMultiplierCap, 1.5);
        assert.equal(c.pointsScale, 20);
        assert.equal(c.scoreCap, 100);
        assert.deepEqual(c.complexityModel, {
            version: 'structural-v1',
            weights: { loc: 0.10, ast: 0.35, dependencies: 0.20, architecture: 0.20, structural: 0.15 },
            legacyFallback: 'loc-20-files-50-commits-30'
        });
        assert.equal(typeof CONTRIBUTION_ALGORITHM_REGISTRY['msts-v2.1.0'], 'function');
    });
});
