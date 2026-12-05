import { describe, test, expect } from '@jest/globals';
import {
    computePrOverlapScore,
    filterDuplicateContributions
} from '../services/duplicatePrDetector.js';

describe('Duplicate & Substantially Overlapping PR Detection', () => {
    test('Detects reopened or cherry-picked duplicate PR with identical diff hunks and blocks duplicate reward', () => {
        const originalPatch = [
            '@@ -15,3 +15,6 @@',
            '+export function validatePoolDeposit(amount) {',
            '+    if (amount <= 0) throw new Error("Invalid deposit");',
            '+    return true;',
            '+}'
        ].join('\n');

        // Re-submitted PR with minor whitespace/comment differences
        const duplicatePatch = [
            '@@ -15,3 +15,7 @@',
            '+// Validate deposit amount',
            '+export function validatePoolDeposit(amount) {',
            '+  if (amount <= 0) throw new Error("Invalid deposit");',
            '+  return true;',
            '+}'
        ].join('\n');

        const prs = [
            {
                prNumber: 101,
                title: 'Add pool deposit validation',
                files: ['backend/services/fundingPoolService.js'],
                patch: originalPatch,
                score: 25
            },
            {
                prNumber: 104,
                title: 'Implement deposit validation in funding pool',
                files: ['backend/services/fundingPoolService.js'],
                patch: duplicatePatch,
                score: 25
            }
        ];

        const evaluated = filterDuplicateContributions(prs);
        const first = evaluated.find(p => p.prNumber === 101);
        const second = evaluated.find(p => p.prNumber === 104);

        expect(first.isDuplicate).toBe(false);
        expect(first.adjustedScore).toBe(25);

        expect(second.isDuplicate).toBe(true);
        expect(second.duplicateOf).toBe(101);
        expect(second.adjustedScore).toBe(0);
    });

    test('Detects overlapping PRs sharing identical commit SHAs', () => {
        const overlap = computePrOverlapScore(
            { prNumber: 202, commits: ['abc1234', 'def5678'], files: ['src/app.js'] },
            { prNumber: 201, commits: ['abc1234', 'def5678'], files: ['src/app.js'] }
        );

        expect(overlap.overlapScore).toBe(1);
    });

    test('Preserves legitimate independent PRs modifying different functions in the same file', () => {
        const prA = {
            prNumber: 301,
            title: 'Add user login rate limiter',
            files: ['backend/routes/auth.js'],
            patch: [
                '@@ -10,2 +10,5 @@',
                '+function loginRateLimiter(req, res, next) {',
                '+    return next();',
                '+}'
            ].join('\n'),
            score: 20
        };

        const prB = {
            prNumber: 302,
            title: 'Add GitHub OAuth callback error handling',
            files: ['backend/routes/auth.js'],
            patch: [
                '@@ -85,2 +85,6 @@',
                '+function handleOAuthCallbackError(err, res) {',
                '+    return res.status(401).json({ error: err.message });',
                '+}'
            ].join('\n'),
            score: 22
        };

        const evaluated = filterDuplicateContributions([prA, prB]);
        expect(evaluated[0].isDuplicate).toBe(false);
        expect(evaluated[0].adjustedScore).toBe(20);
        expect(evaluated[1].isDuplicate).toBe(false);
        expect(evaluated[1].adjustedScore).toBe(22);
    });
});