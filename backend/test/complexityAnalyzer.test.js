import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { analyzeContributionComplexity } from '../services/complexityAnalyzer.js';
import { detailsFromPR, eventFromSearchItem, toPRShape } from '../services/contributionIndex.js';
import { calculatePRScore, explainPRScore, extractPRMetrics } from '../services/contributionService.js';

const architecturalFiles = [
    {
        filename: 'backend/models/Transfer.js',
        status: 'modified',
        source: `export class Transfer {
    async execute(input) {
        if (!input.account) throw new Error('missing account');
        return input;
    }
}`
    },
    {
        filename: 'backend/services/transferService.js',
        status: 'modified',
        source: `import { Transfer } from '../models/Transfer.js';
export async function transfer(input) {
    for (const item of input.items) {
        if (item.amount > 0 && item.enabled) await new Transfer().execute(item);
    }
}`
    },
    {
        filename: 'backend/middleware/authorize.js',
        status: 'modified',
        source: `export function authorize(user, resource) {
    if (!user) return false;
    try { return resource.owner === user.id; }
    catch (error) { throw error; }
}`
    },
    {
        filename: 'backend/config/permissions.js',
        status: 'added',
        source: `export const permissions = { read: true, write: false };`
    },
    {
        filename: 'backend/package.json',
        status: 'modified',
        patch: `@@ -1,3 +1,4 @@
+    "new-auth-library": "^1.0.0",`
    }
];

describe('MSTS structural complexity analysis', () => {
    it('uses AST, dependency, architecture and structural signals with LOC as a minor factor', () => {
        const result = analyzeContributionComplexity(architecturalFiles, {
            additions: 14,
            deletions: 5
        });

        assert.ok(result.complexity > 0);
        assert.ok(result.signals.ast > 0);
        assert.ok(result.signals.dependencies > 0);
        assert.ok(result.signals.architecture > 0);
        assert.ok(result.signals.structural > 0);
        assert.ok(result.ast.parsedFiles >= 3);
        assert.ok(result.architecturalLayers.includes('data'));
        assert.ok(result.architecturalLayers.includes('core'));
        assert.ok(result.dependencyCount >= 1);
        assert.ok(result.moduleCoupling >= 1);
    });

    it('ranks low-LOC architectural work above a large documentation-only change', () => {
        const architectural = analyzeContributionComplexity(architecturalFiles, {
            additions: 14,
            deletions: 5
        });
        const documentation = analyzeContributionComplexity([{
            filename: 'README.md',
            status: 'modified',
            patch: `@@ -1,2 +1,802 @@
${Array.from({ length: 800 }, (_, i) => `+Documentation line ${i}`).join('\n')}`
        }], { additions: 800, deletions: 0 });

        assert.ok(architectural.complexity > documentation.complexity,
            `expected architectural ${architectural.complexity} > documentation ${documentation.complexity}`);
        assert.ok(documentation.signals.loc > architectural.signals.loc);
        assert.equal(documentation.signals.architecture, 0);
    });

    it('feeds indexed complexity evidence into extractPRMetrics', () => {
        const pr = {
            number: 7,
            title: 'Structural refactor',
            additions: 14,
            deletions: 5,
            changed_files: 4,
            commits: 1,
            review_comments: 0,
            merged: true,
            labels: [],
            base: { repo: { full_name: 'org/repo' } }
        };
        const details = detailsFromPR(pr, new Date('2026-12-05T00:00:00Z'), null, architecturalFiles);
        const event = {
            ...eventFromSearchItem({
                number: 7,
                repository_url: 'https://api.github.com/repos/org/repo',
                user: { login: 'alice' },
                pull_request: { url: 'https://api.github.com/repos/org/repo/pulls/7' }
            }),
            ...details
        };
        const metrics = extractPRMetrics(toPRShape(event));

        assert.equal(metrics.complexity, details.stats.complexityAnalysis.complexity);
        assert.ok(metrics.complexity > 0);
    });

    it('exposes the component breakdown in the normal score explanation', () => {
        const analysis = analyzeContributionComplexity(architecturalFiles, { additions: 14, deletions: 5 });
        const metrics = extractPRMetrics({
            additions: 14,
            deletions: 5,
            changed_files: 5,
            commits: 1,
            review_comments: 0,
            merged: true,
            labels: [],
            complexityAnalysis: analysis
        });
        const result = calculatePRScore(metrics);
        const explanation = explainPRScore(result, metrics);

        assert.deepEqual(explanation.complexityBreakdown, analysis.signals);
    });

    it('retains the legacy fallback for historical PRs without structural evidence', () => {
        const metrics = extractPRMetrics({ additions: 420, deletions: 130 });
        assert.equal(metrics.complexity, 0.20 * Math.log(551) / Math.log(10001));
    });
});
