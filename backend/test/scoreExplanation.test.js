import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
    extractPRMetrics,
    calculatePRScore,
    explainPRScore
} from '../services/contributionService.js';

const PR = { additions: 420, deletions: 130, changed_files: 9, commits: 5, review_comments: 6, merged: true, labels: [{ name: 'priority-high' }] };

describe('explainPRScore', () => {
    it('lists each factor with its weight and contribution', () => {
        const metrics = extractPRMetrics(PR);
        const result = calculatePRScore(metrics, null, { reputation: 120 });
        const e = explainPRScore(result, metrics);
        assert.equal(e.zeroed, false);
        assert.deepEqual(e.factors.map(f => f.name), ['impact', 'complexity', 'quality', 'review', 'priority']);
        const sum = e.factors.reduce((a, f) => a + f.contribution, 0);
        assert.ok(Math.abs(sum - e.baseScore) < 1e-3);
    });

    it('matches the score returned by calculatePRScore', () => {
        const metrics = extractPRMetrics(PR);
        const result = calculatePRScore(metrics, null, { reputation: 120 });
        const e = explainPRScore(result, metrics);
        assert.equal(e.score, result.score);
        assert.equal(e.reputationMultiplier, Number(result.details.repMult.toFixed(4)));
        assert.equal(e.spamPenalty, result.spamPenalty);
    });

    it('does not change the score calculation', () => {
        const metrics = extractPRMetrics(PR);
        const before = calculatePRScore(metrics, null, { reputation: 120 });
        explainPRScore(before, metrics);
        const after = calculatePRScore(metrics, null, { reputation: 120 });
        assert.deepEqual(after, before);
    });

    it('explains why a filtered PR scored zero', () => {
        const metrics = { impact: 0.1, complexity: 0.1, quality: 0.9, review: 0.9, priority: 0.4 };
        const result = calculatePRScore(metrics, null, {});
        const e = explainPRScore(result, metrics);
        assert.equal(e.zeroed, true);
        assert.equal(e.score, 0);
        assert.match(e.reason, /micro PR/);
    });
});
