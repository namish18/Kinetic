/**
 * Normalize patch lines by stripping diff headers and leading +/- markers
 * so inverse hunks (+line vs -line) can be compared cleanly.
 */
function extractPatchHunkSignatures(patch = '') {
    if (!patch || typeof patch !== 'string') return { added: new Set(), removed: new Set() };
    const added = new Set();
    const removed = new Set();

    for (const rawLine of patch.split('\n')) {
        if (rawLine.startsWith('+++') || rawLine.startsWith('---') || rawLine.startsWith('@@')) continue;
        if (rawLine.startsWith('+')) {
            const cleaned = rawLine.slice(1).trim();
            if (cleaned) added.add(cleaned);
        } else if (rawLine.startsWith('-')) {
            const cleaned = rawLine.slice(1).trim();
            if (cleaned) removed.add(cleaned);
        }
    }
    return { added, removed };
}

/**
 * Compute inverse similarity ratio between an original PR's patch and a candidate revert PR's patch.
 * If original added lines appear as removed lines in candidate (and vice versa), ratio approaches 1.0.
 */
export function computeInverseDiffSimilarity(originalPatch = '', candidatePatch = '') {
    const orig = extractPatchHunkSignatures(originalPatch);
    const cand = extractPatchHunkSignatures(candidatePatch);

    const origTotal = orig.added.size + orig.removed.size;
    if (origTotal === 0) return 0;

    let invertedMatches = 0;
    for (const line of orig.added) {
        if (cand.removed.has(line)) invertedMatches++;
    }
    for (const line of orig.removed) {
        if (cand.added.has(line)) invertedMatches++;
    }

    return Number((invertedMatches / origTotal).toFixed(4));
}

/**
 * Detect whether a merged PR reverts or invalidates any prior scored contribution.
 * Returns matched target contribution IDs along with detection reason and confidence.
 */
export function detectRevertOrInvalidation(candidatePr, priorContributions = [], options = {}) {
    const inverseThreshold = options.inverseThreshold ?? 0.8;
    const matches = [];

    const title = candidatePr.title || '';
    const body = candidatePr.body || '';
    const branch = candidatePr.head?.ref || candidatePr.branch || '';
    const commits = candidatePr.commits || [];
    const combinedText = `${title}\n${body}\n${commits.map(c => c.message || '').join('\n')}`;

    // 1. Explicit GitHub revert branch pattern: revert-<prNumber>-...
    const branchMatch = branch.match(/^revert-(\d+)(?:-|$)/i);
    const explicitBranchPrNum = branchMatch ? Number(branchMatch[1]) : null;

    // 2. Explicit revert commit/PR message: Revert "Title" or This reverts commit <sha>
    const revertTitleMatch = title.match(/^Revert\s+"(.+)"$/i);
    const revertedTitleTarget = revertTitleMatch ? revertTitleMatch[1].trim() : null;

    const shaMatches = [...combinedText.matchAll(/This reverts commit\s+([0-9a-f]{7,40})/gi)]
        .map(m => m[1].toLowerCase());

    // 3. Explicit invalidation marker: invalidates #<prNumber> or supersedes #<prNumber>
    const invalidationMatches = [...combinedText.matchAll(/(?:invalidates|supersedes)\s+#(\d+)/gi)]
        .map(m => Number(m[1]));

    for (const prior of priorContributions) {
        if (prior.prNumber === candidatePr.number) continue;
        if (prior.status === 'reverted' || prior.status === 'invalidated') continue;

        // Check branch PR match
        if (explicitBranchPrNum && prior.prNumber === explicitBranchPrNum) {
            matches.push({
                targetPrNumber: prior.prNumber,
                status: 'reverted',
                reason: `Reverted via branch ${branch}`,
                confidence: 1.0
            });
            continue;
        }

        // Check commit SHA match
        const priorSha = (prior.mergeCommitSha || prior.headSha || '').toLowerCase();
        if (priorSha && shaMatches.some(sha => priorSha.startsWith(sha) || sha.startsWith(priorSha))) {
            matches.push({
                targetPrNumber: prior.prNumber,
                status: 'reverted',
                reason: `Reverted commit ${priorSha.slice(0, 7)}`,
                confidence: 1.0
            });
            continue;
        }

        // Check Revert "<original title>" match
        if (revertedTitleTarget && prior.title && prior.title.trim() === revertedTitleTarget) {
            matches.push({
                targetPrNumber: prior.prNumber,
                status: 'reverted',
                reason: `Reverted PR title "${revertedTitleTarget}"`,
                confidence: 0.95
            });
            continue;
        }

        // Check explicit invalidation / superseding reference
        if (invalidationMatches.includes(prior.prNumber)) {
            matches.push({
                targetPrNumber: prior.prNumber,
                status: 'invalidated',
                reason: `Invalidated by PR #${candidatePr.number}`,
                confidence: 1.0
            });
            continue;
        }

        // 4. Inverse Diff Hunk Fingerprint Matching (catches manual reverts with custom messages)
        if (prior.patch && candidatePr.patch) {
            const similarity = computeInverseDiffSimilarity(prior.patch, candidatePr.patch);
            if (similarity >= inverseThreshold) {
                matches.push({
                    targetPrNumber: prior.prNumber,
                    status: 'reverted',
                    reason: `Manual rollback detected (${Math.round(similarity * 100)}% inverse diff match)`,
                    confidence: similarity
                });
            }
        }
    }

    return {
        isRevertOrInvalidation: matches.length > 0,
        matches
    };
}

/**
 * Reassess contribution scores across a list of scored PR records:
 * - Nullifies/adjusts only reverted or invalidated contributions (adjustedScore = 0).
 * - Caps revert-only PRs so they cannot farm inflated feature scores.
 * - Preserves 100% of legitimate independent contributions without collateral penalty.
 */
export function reassessContributionScores(scoredContributions = []) {
    // Deep-clone records to avoid mutating caller arrays unexpectedly
    const records = scoredContributions.map(item => ({
        ...item,
        originalScore: item.originalScore ?? item.score ?? 0,
        adjustedScore: item.score ?? 0,
        status: item.status || 'valid',
        reassessmentNote: item.reassessmentNote || null
    }));

    const byPrNumber = new Map(records.map(r => [r.prNumber, r]));

    for (const candidate of records) {
        const detection = detectRevertOrInvalidation(candidate, records);
        if (!detection.isRevertOrInvalidation) continue;

        for (const match of detection.matches) {
            const target = byPrNumber.get(match.targetPrNumber);
            if (target) {
                target.status = match.status; // 'reverted' or 'invalidated'
                target.adjustedScore = 0;
                target.revertedBy = candidate.prNumber;
                target.reassessedAt = candidate.mergedAt || new Date().toISOString();
                target.reassessmentNote = match.reason;
            }
        }

        // Mark candidate as a revert/maintenance PR so it doesn't farm full feature rewards
        candidate.isRevertPr = true;
        candidate.adjustedScore = 0;
        candidate.reassessmentNote = `Revert/invalidation PR for #${detection.matches.map(m => m.targetPrNumber).join(', #')}`;
    }

    return records;
}