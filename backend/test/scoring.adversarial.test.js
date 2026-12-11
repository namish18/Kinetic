import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { calculatePRScore, extractPRMetrics } from '../services/contributionService.js';
import { filterDuplicateContributions } from '../services/duplicatePrDetector.js';
import { reassessContributionScores } from '../services/revertDetector.js';
import { calculateSubstantiveReviewScore } from '../services/reviewEvaluator.js';

const mergedPr = {
    additions: 12,
    deletions: 0,
    changed_files: 4,
    commits: 4,
    review_comments: 0,
    merged: true
};

function score(pr, timestamps = []) {
    return calculatePRScore(extractPRMetrics(pr), undefined, { timestamps });
}

describe('adversarial contribution scoring', () => {
    it('rejects trivial split PRs while crediting the same work in one PR', () => {
        const timestamps = [
            '2026-01-01T12:00:00Z',
            '2026-01-01T12:01:00Z',
            '2026-01-01T12:02:00Z',
            '2026-01-01T12:03:00Z'
        ];
        const splitPrs = timestamps.map((mergedAt, index) => ({
            ...mergedPr,
            number: index + 1,
            additions: 3,
            changed_files: 1,
            commits: 1,
            mergedAt
        }));
        assert.ok(score(mergedPr).score > 0);
        const history = splitPrs.map(pr => pr.mergedAt);
        for (const pr of splitPrs) {
            assert.deepEqual(score(pr, history), {
                score: 0,
                reason: 'Failed spam / micro PR filter'
            });
        }
    });

    it('characterizes the metadata scorer’s sensitivity to non-functional line growth', () => {
        // Both records represent the same functional edit. The second includes
        // added comment lines, which the metadata input cannot distinguish.
        const baseline = { ...mergedPr, number: 10 };
        const padded = { ...baseline, additions: baseline.additions + 400 };
        const baselineMetrics = extractPRMetrics(baseline);
        const paddedMetrics = extractPRMetrics(padded);
        assert.equal(paddedMetrics.impact, baselineMetrics.impact);
        assert.ok(paddedMetrics.complexity > baselineMetrics.complexity);
        assert.ok(score(padded).score > score(baseline).score);
    });

    it('gives the original credit and zeros duplicate and substantially overlapping PRs', () => {
        const lines = ['+const total = subtotal + tax;', '+return Math.round(total);'];
        const original = {
            prNumber: 20,
            title: 'Round invoice totals',
            files: ['billing.js'],
            patch: lines.join('\n'),
            score: 8
        };
        const duplicate = { ...original, prNumber: 21 };
        const overlapping = {
            ...original,
            prNumber: 22,
            patch: [...lines, '+log(total);'].join('\n')
        };
        const unrelated = {
            prNumber: 23,
            title: 'Format invoice date',
            files: ['billing.js'],
            patch: '+return date.toISOString();',
            score: 5
        };
        const results = filterDuplicateContributions([unrelated, overlapping, duplicate, original]);
        assert.deepEqual(results.map(pr => [pr.prNumber, pr.duplicateOf, pr.adjustedScore]), [
            [20, null, 8],
            [21, 20, 0],
            [22, 20, 0],
            [23, null, 5]
        ]);
    });

    it('rejects low-value comments in substantive review evaluation', () => {
        const noise = Array.from({ length: 20 }, () => ({ body: 'LGTM' }));
        const spam = calculateSubstantiveReviewScore({ reviewComments: noise });
        const meaningful = calculateSubstantiveReviewScore({
            reviewComments: [{ body: 'This returns null for empty invoices. Add a test.', path: 'billing.js' }]
        });
        assert.equal(spam.breakdown.substantiveCount, 0);
        assert.equal(spam.reviewScore, 0);
        assert.ok(meaningful.reviewScore > spam.reviewScore);
    });

    it('characterizes the metadata scorer’s sensitivity to review comment counts', () => {
        const noisyReview = { ...mergedPr, review_comments: 20 };
        assert.equal(extractPRMetrics(mergedPr).review, 0.5);
        assert.equal(extractPRMetrics(noisyReview).review, 1);
        assert.ok(score(noisyReview).score > score(mergedPr).score);
    });

    it('zeros reverted work and the revert itself while preserving independent work', () => {
        const records = [
            { prNumber: 30, title: 'Round invoice totals', score: 8 },
            { prNumber: 31, title: 'Format invoice date', score: 5 },
            {
                prNumber: 32,
                title: 'Revert "Round invoice totals"',
                score: 4,
                mergedAt: '2026-01-02T12:00:00Z'
            }
        ];
        const [original, unrelated, revert] = reassessContributionScores(records);
        assert.equal(original.status, 'reverted');
        assert.equal(original.revertedBy, 32);
        assert.equal(original.originalScore, 8);
        assert.equal(original.adjustedScore, 0);
        assert.equal(unrelated.adjustedScore, 5);
        assert.equal(revert.isRevertPr, true);
        assert.equal(revert.adjustedScore, 0);
    });
});
