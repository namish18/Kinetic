import { describe, test, expect } from '@jest/globals';
import {
    evaluateDownstreamAdoption,
    evaluateDependencyUsage,
    evaluateEcosystemEffects,
    calculateEcosystemImpactScore
} from '../services/impactEvaluator.js';

describe('Ecosystem-Driven Impact Measurement vs Activity Counts', () => {
    test('Single-commit change to widely depended-upon core module outscores high-commit isolated leaf PR', () => {
        // High-adoption core SDK/contract change with only 1 commit and 1 file
        const highImpactCorePr = {
            commitsCount: 1,
            changedFiles: 1,
            files: ['packages/sdk/src/flowClient.js'],
            dependentReposCount: 12,
            downstreamReferences: 8,
            internalConsumers: 6,
            externalConsumers: 15,
            affectedProjectsCount: 7,
            touchesPublicApi: true,
            patch: '+export function verifyProofOfBuild(payload) { return true; }'
        };

        // Isolated leaf PR with 25 commits and 30 changed files, but 0 downstream consumers
        const noisyLeafPr = {
            commitsCount: 25,
            changedFiles: 30,
            files: Array.from({ length: 30 }, (_, i) => `internal/temp/notes_${i}.txt`),
            dependentReposCount: 0,
            downstreamReferences: 0,
            internalConsumers: 0,
            externalConsumers: 0,
            affectedProjectsCount: 0,
            touchesPublicApi: false
        };

        const coreResult = calculateEcosystemImpactScore(highImpactCorePr);
        const leafResult = calculateEcosystemImpactScore(noisyLeafPr);

        expect(coreResult.impactScore).toBeGreaterThan(8.0);
        expect(leafResult.impactScore).toBeLessThan(1.0);
        expect(coreResult.impactScore).toBeGreaterThan(leafResult.impactScore);
    });

    test('Increased downstream adoption and dependency usage measurably raise impact score', () => {
        const baseline = calculateEcosystemImpactScore({
            files: ['sdk/index.js'],
            dependentReposCount: 1,
            internalConsumers: 1,
            affectedProjectsCount: 1
        });

        const expandedAdoption = calculateEcosystemImpactScore({
            files: ['sdk/index.js'],
            dependentReposCount: 10,
            downstreamReferences: 6,
            internalConsumers: 8,
            externalConsumers: 10,
            affectedProjectsCount: 5
        });

        expect(evaluateDownstreamAdoption(expandedAdoption)).toBeGreaterThan(
            evaluateDownstreamAdoption(baseline)
        );
        expect(expandedAdoption.impactScore).toBeGreaterThan(baseline.impactScore);
    });

    test('Returns normalized MSTS-compatible output within [0, 10]', () => {
        const result = calculateEcosystemImpactScore({
            files: ['contracts/KineticPool.cdc'],
            dependentReposCount: 4,
            internalConsumers: 3,
            affectedProjectsCount: 2
        });

        expect(result).toHaveProperty('impactScore');
        expect(result).toHaveProperty('normalized');
        expect(result).toHaveProperty('breakdown');
        expect(result.impactScore).toBeGreaterThanOrEqual(0);
        expect(result.impactScore).toBeLessThanOrEqual(10);
        expect(evaluateDependencyUsage({ internalConsumers: 3 })).toBeGreaterThan(0);
        expect(evaluateEcosystemEffects({ files: ['contracts/KineticPool.cdc'] })).toBeGreaterThan(0);
    });
});