import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import { extractPRMetrics, calculatePRScore } from '../services/contributionService.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

export function loadBenchmarkDataset(customPath) {
    const datasetPath = customPath || path.join(__dirname, 'scoringBenchmarkDataset.json');
    const raw = fs.readFileSync(datasetPath, 'utf-8');
    return JSON.parse(raw);
}

/**
 * Evaluate all benchmark entries against provided scoring functions
 */
export function runScoringBenchmark(options = {}) {
    const dataset = options.dataset || loadBenchmarkDataset(options.datasetPath);
    const metricsFn = options.extractPRMetrics || extractPRMetrics;
    const scoreFn = options.calculatePRScore || calculatePRScore;

    const results = dataset.entries.map(entry => {
        const metrics = metricsFn(entry.prInput);
        const evaluation = scoreFn(metrics, entry.weights, entry.context);
        const actualScore = Number((evaluation.score ?? 0).toFixed(4));
        const accepted = actualScore > 0;

        const withinRange =
            actualScore >= entry.expected.minScore &&
            actualScore <= entry.expected.maxScore;

        const filterMatches = accepted === entry.expected.accepted;
        const reasonMatches = entry.expected.expectedReason
            ? evaluation.reason === entry.expected.expectedReason
            : true;

        return {
            id: entry.id,
            category: entry.category,
            actualScore,
            accepted,
            reason: evaluation.reason || null,
            metrics,
            expected: entry.expected,
            passed: withinRange && filterMatches && reasonMatches
        };
    });

    const byId = new Map(results.map(r => [r.id, r]));

    const invariantChecks = (dataset.orderingInvariants || []).map(inv => {
        const higher = byId.get(inv.higherId);
        const lower = byId.get(inv.lowerId);
        const passed = Boolean(higher && lower && higher.actualScore > lower.actualScore);

        return {
            ...inv,
            higherScore: higher?.actualScore ?? null,
            lowerScore: lower?.actualScore ?? null,
            passed
        };
    });

    const allEntriesPassed = results.every(r => r.passed);
    const allInvariantsPassed = invariantChecks.every(i => i.passed);

    return {
        datasetVersion: dataset.datasetVersion,
        totalEntries: results.length,
        passedEntries: results.filter(r => r.passed).length,
        allPassed: allEntriesPassed && allInvariantsPassed,
        results,
        invariantChecks
    };
}

/**
 * Compare two benchmark runs (e.g., baseline algorithm vs candidate algorithm update)
 */
export function compareBenchmarkRuns(baselineReport, candidateReport) {
    const baseMap = new Map(baselineReport.results.map(r => [r.id, r]));

    return candidateReport.results.map(cand => {
        const base = baseMap.get(cand.id);
        const baselineScore = base ? base.actualScore : 0;
        const delta = Number((cand.actualScore - baselineScore).toFixed(4));

        return {
            id: cand.id,
            category: cand.category,
            baselineScore,
            candidateScore: cand.actualScore,
            delta,
            statusChanged: base ? base.accepted !== cand.accepted : true
        };
    });
}