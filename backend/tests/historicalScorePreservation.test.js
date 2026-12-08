import { describe, test, expect } from '@jest/globals';
import { getOrCreatePreservedPRScore } from '../services/contributionService.js';

function createMockStore() {
    const records = new Map();
    return {
        records,
        async findOne({ contributionKey }) {
            return records.get(contributionKey) || null;
        },
        async findOneAndUpdate({ contributionKey }, update) {
            if (update.$setOnInsert && !records.has(contributionKey)) {
                records.set(contributionKey, { ...update.$setOnInsert });
            } else if (update.$set) {
                records.set(contributionKey, { ...update.$set });
            }
            return records.get(contributionKey);
        }
    };
}

describe('MSTS-15 Historical Score Preservation', () => {
    const samplePR = {
        number: 42,
        title: 'feat: implement core scoring pipeline',
        html_url: 'https://github.com/org/repo/pull/42',
        merged_at: '2026-03-15T10:00:00Z',
        additions: 450,
        deletions: 80,
        changed_files: 9,
        commits: 5,
        review_comments: 4,
        merged: true,
        labels: [{ name: 'priority: high' }]
    };

    test('Preserves original historical score and weight snapshot when repo weights later change', async () => {
        const mockStore = createMockStore();
        const initialWeights = { impact: 0.4, complexity: 0.3, quality: 0.1, review: 0.1, priority: 0.1 };

        const firstEval = await getOrCreatePreservedPRScore({
            prData: samplePR,
            username: 'CoderSoham345',
            repoFullName: 'org/repo',
            weights: initialWeights,
            context: { reputation: 50 },
            algorithmVersion: 'msts-v1.0',
            store: mockStore
        });

        expect(firstEval.preserved).toBe(false);
        expect(firstEval.record.weightsSnapshot).toEqual(initialWeights);
        expect(firstEval.record.algorithmVersion).toBe('msts-v1.0');

        // Org drastically changes weights later
        const updatedWeights = { impact: 0.05, complexity: 0.05, quality: 0.05, review: 0.05, priority: 0.8 };

        const secondEval = await getOrCreatePreservedPRScore({
            prData: samplePR,
            username: 'CoderSoham345',
            repoFullName: 'org/repo',
            weights: updatedWeights,
            context: { reputation: 200 },
            algorithmVersion: 'msts-v2.0',
            store: mockStore
        });

        expect(secondEval.preserved).toBe(true);
        expect(secondEval.record.finalScore).toBe(firstEval.record.finalScore);
        expect(secondEval.record.weightsSnapshot).toEqual(initialWeights);
        expect(secondEval.record.algorithmVersion).toBe('msts-v1.0');
    });

    test('Allows explicit opt-in recalculation only when forceRecalculate is true', async () => {
        const mockStore = createMockStore();
        const initialWeights = { impact: 0.4, complexity: 0.3, quality: 0.1, review: 0.1, priority: 0.1 };
        const updatedWeights = { impact: 0.05, complexity: 0.05, quality: 0.05, review: 0.05, priority: 0.8 };

        const firstEval = await getOrCreatePreservedPRScore({
            prData: samplePR,
            username: 'CoderSoham345',
            repoFullName: 'org/repo',
            weights: initialWeights,
            context: { reputation: 50 },
            algorithmVersion: 'msts-v1.0',
            store: mockStore
        });

        const forcedEval = await getOrCreatePreservedPRScore({
            prData: samplePR,
            username: 'CoderSoham345',
            repoFullName: 'org/repo',
            weights: updatedWeights,
            context: { reputation: 50 },
            algorithmVersion: 'msts-v2.0',
            forceRecalculate: true,
            store: mockStore
        });

        expect(forcedEval.preserved).toBe(false);
        expect(forcedEval.record.weightsSnapshot).toEqual(updatedWeights);
        expect(forcedEval.record.algorithmVersion).toBe('msts-v2.0');
        expect(forcedEval.record.finalScore).not.toBe(firstEval.record.finalScore);
    });
});
