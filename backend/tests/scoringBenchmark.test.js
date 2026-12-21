import { describe, test, expect } from '@jest/globals';
import {
    loadBenchmarkDataset,
    runScoringBenchmark,
    compareBenchmarkRuns
} from '../benchmarks/benchmarkRunner.js';

describe('MSTS Contribution Scoring Benchmark Suite', () => {
    test('Loads structured benchmark dataset with representative categories and expected outcomes', () => {
        const dataset = loadBenchmarkDataset();
        expect(dataset.datasetVersion).toBeDefined();
        expect(Array.isArray(dataset.entries)).toBe(true);
        expect(dataset.entries.length).toBeGreaterThanOrEqual(6);

        const categories = new Set(dataset.entries.map(e => e.category));
        expect(categories.has('feature')).toBe(true);
        expect(categories.has('refactor')).toBe(true);
        expect(categories.has('bugfix')).toBe(true);
        expect(categories.has('documentation')).toBe(true);
        expect(categories.has('anti_gaming')).toBe(true);
    });

    test('All benchmark entries fall within expected score ranges and satisfy ordering invariants', () => {
        const report = runScoringBenchmark();

        for (const item of report.results) {
            expect({
                id: item.id,
                passed: item.passed,
                actualScore: item.actualScore,
                expected: item.expected
            }).toEqual(expect.objectContaining({ passed: true }));
        }

        for (const inv of report.invariantChecks) {
            expect(inv.passed).toBe(true);
        }

        expect(report.allPassed).toBe(true);
    });

    test('Produces deterministic results across repeated benchmark executions', () => {
        const firstRun = runScoringBenchmark();
        const secondRun = runScoringBenchmark();

        expect(firstRun.results).toEqual(secondRun.results);
        expect(firstRun.invariantChecks).toEqual(secondRun.invariantChecks);
    });

    test('Supports cross-version algorithm comparison via compareBenchmarkRuns', () => {
        const baseline = runScoringBenchmark();
        const candidate = runScoringBenchmark({
            calculatePRScore: (metrics, weights, context) => {
                // Simulate a candidate algorithm tweak (+10% boost)
                const base = baseline.results.find(
                    r => Math.abs(r.metrics.complexity - metrics.complexity) < 1e-6 &&
                         Math.abs(r.metrics.impact - metrics.impact) < 1e-6
                );
                return { score: (base?.actualScore || 0) * 1.1 };
            }
        });

        const diff = compareBenchmarkRuns(baseline, candidate);
        expect(diff).toHaveLength(baseline.totalEntries);
        const featureDiff = diff.find(d => d.id === 'bench_core_feature_high_impact');
        expect(featureDiff.delta).toBeGreaterThan(0);
    });
});