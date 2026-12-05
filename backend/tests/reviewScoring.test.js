import { describe, test, expect } from '@jest/globals';
import {
    classifyReviewComment,
    calculateSubstantiveReviewScore
} from '../services/reviewEvaluator.js';

describe('Substantive Review Evaluation vs Comment Count', () => {
    test('Distinguishes substantive defect/improvement feedback from superficial comments', () => {
        const superficial = classifyReviewComment({ body: 'LGTM! 👍' });
        expect(superficial.isSubstantive).toBe(false);
        expect(superficial.weight).toBe(0);

        const defectComment = classifyReviewComment({
            path: 'backend/services/flowService.js',
            line: 48,
            body: 'Potential unhandled exception and race condition if `wallet` is undefined here. Suggest adding a null guard.'
        });
        expect(defectComment.isSubstantive).toBe(true);
        expect(defectComment.category).toBe('defect_detection');
        expect(defectComment.weight).toBeGreaterThan(0.7);
    });

    test('High number of superficial comments does NOT outscore a concise substantive review', () => {
        // 12 noisy/superficial comments
        const noisyReview = calculateSubstantiveReviewScore({
            reviews: [{ state: 'APPROVED', body: 'Looks good' }],
            reviewComments: Array.from({ length: 12 }, () => ({ body: 'LGTM!' }))
        });

        // Only 2 high-value substantive review comments + actionable CHANGES_REQUESTED
        const substantiveReview = calculateSubstantiveReviewScore({
            reviews: [{
                state: 'CHANGES_REQUESTED',
                body: 'Found a security edge case and a database query optimization opportunity.'
            }],
            reviewComments: [
                {
                    path: 'backend/routes/repo.js',
                    line: 112,
                    body: 'Bug: unvalidated input can cause an unhandled null reference exception. Consider validating `poolId` first.',
                    resolved: true
                },
                {
                    path: 'backend/services/contributionService.js',
                    line: 75,
                    body: 'Suggest refactoring this nested loop using a Map lookup to improve maintainability and performance.',
                    resolved: true
                }
            ]
        });

        expect(substantiveReview.reviewScore).toBeGreaterThan(noisyReview.reviewScore);
        expect(noisyReview.breakdown.superficialCount).toBe(12);
        expect(noisyReview.breakdown.substantiveCount).toBe(0);
        expect(substantiveReview.breakdown.defectFindings).toBe(1);
        expect(substantiveReview.breakdown.improvementFindings).toBe(1);
    });

    test('Returns normalized MSTS-compatible output within [0, 10]', () => {
        const result = calculateSubstantiveReviewScore({
            reviews: [{ state: 'APPROVED', body: 'Verified edge cases and test assertions.' }],
            reviewComments: [
                {
                    path: 'src/index.js',
                    line: 10,
                    body: 'Consider extracting this validation helper to simplify readability.'
                }
            ]
        });

        expect(result.reviewScore).toBeGreaterThan(0);
        expect(result.reviewScore).toBeLessThanOrEqual(10);
        expect(result).toHaveProperty('breakdown');
    });
});