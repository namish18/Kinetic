import { describe, test, expect } from '@jest/globals';
import {
    evaluateTestEvidence,
    evaluateReviewFindings,
    evaluateMaintainability,
    evaluateDefectReliability,
    calculateEvidenceQualityScore
} from '../services/qualityEvaluator.js';

describe('Evidence-Based Contribution Quality Evaluation', () => {
    test('Unverified merged PR without tests or reviews does not receive an inflated merge bonus', () => {
        const unverifiedMergedPr = {
            merged: true, // Merged flag alone must NOT inflate quality
            ciStatus: 'none',
            files: ['src/index.js'],
            reviews: [],
            reviewComments: [],
            lintPassed: false
        };

        const result = calculateEvidenceQualityScore(unverifiedMergedPr);
        expect(result.qualityScore).toBeLessThan(3.5);
        expect(result.breakdown.testEvidence).toBe(0);
    });

    test('High-evidence PR with passing tests, coverage delta, clean reviews, and docs achieves high quality score', () => {
        const strongPr = {
            merged: true,
            checks: [{ conclusion: 'success' }, { conclusion: 'success' }],
            files: ['src/service.js', 'tests/service.test.js'],
            coverageDelta: 4.2,
            reviews: [{ state: 'APPROVED' }, { state: 'APPROVED' }],
            reviewComments: [{ resolved: true }, { resolved: true }],
            lintPassed: true,
            patch: '+/** @param {string} id */\n+export function getById(id) { return id; }',
            postMergeBugs: 0
        };

        const result = calculateEvidenceQualityScore(strongPr);
        expect(result.qualityScore).toBeGreaterThanOrEqual(8.5);
        expect(result.breakdown.testEvidence).toBeGreaterThan(0.8);
        expect(result.breakdown.reviewFindings).toBe(1);
    });

    test('Unresolved review change requests and post-merge defects reduce quality score', () => {
        const buggyPr = {
            ciStatus: 'success',
            files: ['src/api.js'],
            reviews: [{ state: 'CHANGES_REQUESTED' }],
            reviewComments: [{ resolved: false }, { resolved: false }],
            lintPassed: true,
            postMergeBugs: 2,
            linkedHotfixes: 1
        };

        const reviewScore = evaluateReviewFindings(buggyPr);
        const defectScore = evaluateDefectReliability(buggyPr);
        const result = calculateEvidenceQualityScore(buggyPr);

        expect(reviewScore).toBeLessThanOrEqual(0.25);
        expect(defectScore).toBeLessThan(0.2);
        expect(result.qualityScore).toBeLessThan(4.5);
    });

    test('Returns normalized MSTS-compatible output and breakdown', () => {
        const result = calculateEvidenceQualityScore({
            ciStatus: 'success',
            files: ['tests/unit.test.js'],
            reviews: [{ state: 'APPROVED' }],
            lintPassed: true
        });

        expect(result).toHaveProperty('qualityScore');
        expect(result).toHaveProperty('normalized');
        expect(result.qualityScore).toBeGreaterThanOrEqual(0);
        expect(result.qualityScore).toBeLessThanOrEqual(10);
    });
});