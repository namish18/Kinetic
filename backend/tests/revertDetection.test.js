import { describe, test, expect } from '@jest/globals';
import {
    detectRevertOrInvalidation,
    computeInverseDiffSimilarity,
    reassessContributionScores
} from '../services/revertDetector.js';

describe('Revert & Invalidation Detection and Fair MSTS Score Reassessment', () => {
    test('Detects standard GitHub revert PR via branch name and commit SHA', () => {
        const originalPr = {
            prNumber: 42,
            title: 'Add payment webhook handler',
            mergeCommitSha: 'a1b2c3d4e5f67890',
            score: 25
        };

        const revertPr = {
            prNumber: 43,
            title: 'Revert "Add payment webhook handler"',
            body: 'This reverts commit a1b2c3d4e5f67890.',
            head: { ref: 'revert-42-webhook-handler' },
            score: 20
        };

        const result = detectRevertOrInvalidation(revertPr, [originalPr]);
        expect(result.isRevertOrInvalidation).toBe(true);
        expect(result.matches).toHaveLength(1);
        expect(result.matches[0].targetPrNumber).toBe(42);
        expect(result.matches[0].status).toBe('reverted');
    });

    test('Detects manual rollback via inverse diff hunk matching', () => {
        const originalPatch = [
            '@@ -10,3 +10,5 @@',
            '+const taxRate = 0.18;',
            '+function calculateTax(v) { return v * taxRate; }'
        ].join('\n');

        const manualRollbackPatch = [
            '@@ -10,5 +10,3 @@',
            '-const taxRate = 0.18;',
            '-function calculateTax(v) { return v * taxRate; }'
        ].join('\n');

        const similarity = computeInverseDiffSimilarity(originalPatch, manualRollbackPatch);
        expect(similarity).toBe(1);

        const reassessed = reassessContributionScores([
            { prNumber: 10, title: 'Add tax calculation', patch: originalPatch, score: 30 },
            { prNumber: 11, title: 'Hotfix: undo tax logic', patch: manualRollbackPatch, score: 25 }
        ]);

        const pr10 = reassessed.find(p => p.prNumber === 10);
        expect(pr10.status).toBe('reverted');
        expect(pr10.adjustedScore).toBe(0);
        expect(pr10.revertedBy).toBe(11);
    });

    test('Detects subsequently invalidated contributions via invalidates/supersedes reference', () => {
        const reassessed = reassessContributionScores([
            { prNumber: 15, title: 'Initial auth token parser', score: 20 },
            { prNumber: 18, title: 'Replace broken parser', body: 'Fixes #17. invalidates #15', score: 22 }
        ]);

        const pr15 = reassessed.find(p => p.prNumber === 15);
        expect(pr15.status).toBe('invalidated');
        expect(pr15.adjustedScore).toBe(0);
    });

    test('Preserves legitimate independent contributions without unfair collateral penalty', () => {
        const contributions = [
            { prNumber: 1, title: 'Valid feature A', score: 18 },
            { prNumber: 2, title: 'Broken feature B', mergeCommitSha: 'deadbeef1234', score: 24 },
            { prNumber: 3, title: 'Revert "Broken feature B"', body: 'This reverts commit deadbeef1234.', score: 20 },
            { prNumber: 4, title: 'Valid feature C', score: 15 }
        ];

        const reassessed = reassessContributionScores(contributions);
        const totalAdjustedScore = reassessed.reduce((sum, item) => sum + item.adjustedScore, 0);

        expect(reassessed.find(p => p.prNumber === 1).status).toBe('valid');
        expect(reassessed.find(p => p.prNumber === 1).adjustedScore).toBe(18);
        expect(reassessed.find(p => p.prNumber === 2).status).toBe('reverted');
        expect(reassessed.find(p => p.prNumber === 2).adjustedScore).toBe(0);
        expect(reassessed.find(p => p.prNumber === 4).status).toBe('valid');
        expect(reassessed.find(p => p.prNumber === 4).adjustedScore).toBe(15);
        expect(totalAdjustedScore).toBe(33); // 18 + 15 only
    });
});