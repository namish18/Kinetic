/**
 * Extract normalized added/removed code lines from a unified git diff patch,
 * stripping diff headers, whitespace, and single-line comments so formatting
 * tweaks cannot bypass duplicate detection.
 */
export function extractNormalizedPatchTokens(patch = '') {
    if (!patch || typeof patch !== 'string') return new Set();
    const tokens = new Set();

    for (const rawLine of patch.split('\n')) {
        if (rawLine.startsWith('+++') || rawLine.startsWith('---') || rawLine.startsWith('@@')) {
            continue;
        }
        if (!rawLine.startsWith('+') && !rawLine.startsWith('-')) {
            continue;
        }

        const sign = rawLine[0];
        const normalized = rawLine
            .slice(1)
            .replace(/\/\/.*$/, '')      // strip // comments
            .replace(/\s+/g, ' ')        // collapse whitespace
            .trim();

        if (normalized.length > 2) {
            tokens.add(`${sign}${normalized}`);
        }
    }

    return tokens;
}

/**
 * Compute Jaccard similarity between two Sets: |A ∩ B| / |A ∪ B|
 */
function computeJaccardSimilarity(setA, setB) {
    if (setA.size === 0 && setB.size === 0) return 0;
    let intersection = 0;
    for (const item of setA) {
        if (setB.has(item)) intersection++;
    }
    const union = setA.size + setB.size - intersection;
    return union === 0 ? 0 : Number((intersection / union).toFixed(4));
}

/**
 * Tokenize PR title/description into normalized alphanumeric keywords
 */
function tokenizeText(text = '') {
    return new Set(
        text
            .toLowerCase()
            .replace(/[^a-z0-9\s]/g, ' ')
            .split(/\s+/)
            .filter(w => w.length > 2 && !['fix', 'add', 'update', 'the', 'and', 'for'].includes(w))
    );
}

/**
 * Compute multi-signal overlap score (0.0 to 1.0) between an incoming PR
 * and a previously scored PR.
 */
export function computePrOverlapScore(candidatePr, existingPr) {
    // 1. Shared commit SHA check (exact commit cherry-pick / re-opened branch)
    const candCommits = new Set((candidatePr.commits || []).map(c => c.sha || c).filter(Boolean));
    const existCommits = new Set((existingPr.commits || []).map(c => c.sha || c).filter(Boolean));
    let sharedCommitRatio = 0;
    if (candCommits.size > 0 && existCommits.size > 0) {
        sharedCommitRatio = computeJaccardSimilarity(candCommits, existCommits);
    }

    // 2. Modified file path Intersection-over-Union (IoU)
    const candFiles = new Set(
        (candidatePr.files || []).map(f => (typeof f === 'string' ? f : f.filename || '')).filter(Boolean)
    );
    const existFiles = new Set(
        (existingPr.files || []).map(f => (typeof f === 'string' ? f : f.filename || '')).filter(Boolean)
    );
    const fileOverlapRatio = computeJaccardSimilarity(candFiles, existFiles);

    // 3. Normalized diff hunk Jaccard similarity
    const candPatchTokens = extractNormalizedPatchTokens(candidatePr.patch);
    const existPatchTokens = extractNormalizedPatchTokens(existingPr.patch);
    const diffSimilarity = computeJaccardSimilarity(candPatchTokens, existPatchTokens);

    // 4. Title/metadata token similarity
    const titleSimilarity = computeJaccardSimilarity(
        tokenizeText(candidatePr.title),
        tokenizeText(existingPr.title)
    );

    // If commits are identical or normalized diff hunks are nearly identical, treat as direct overlap
    if (sharedCommitRatio >= 0.8 || diffSimilarity >= 0.85) {
        return {
            overlapScore: Number(Math.max(sharedCommitRatio, diffSimilarity).toFixed(4)),
            breakdown: { sharedCommitRatio, fileOverlapRatio, diffSimilarity, titleSimilarity }
        };
    }

    // Weighted composite when patch data is available vs file/title fallback
    const hasPatches = candPatchTokens.size > 0 && existPatchTokens.size > 0;
    const composite = hasPatches
        ? diffSimilarity * 0.60 + fileOverlapRatio * 0.25 + titleSimilarity * 0.15
        : sharedCommitRatio * 0.45 + fileOverlapRatio * 0.35 + titleSimilarity * 0.20;

    return {
        overlapScore: Number(composite.toFixed(4)),
        breakdown: { sharedCommitRatio, fileOverlapRatio, diffSimilarity, titleSimilarity }
    };
}

/**
 * Evaluate a list of scored pull requests in chronological/PR-number order,
 * flagging substantially overlapping PRs as duplicates (`adjustedScore = 0`)
 * while preserving legitimate independent contributions.
 */
export function filterDuplicateContributions(scoredPrs = [], options = {}) {
    const overlapThreshold = options.overlapThreshold ?? 0.75;

    // Sort by PR number / merged timestamp so the earliest valid contribution retains credit
    const ordered = [...scoredPrs]
        .sort((a, b) => (a.prNumber || 0) - (b.prNumber || 0))
        .map(pr => ({
            ...pr,
            originalScore: pr.originalScore ?? pr.score ?? 0,
            adjustedScore: pr.score ?? 0,
            isDuplicate: false,
            duplicateOf: null,
            overlapScore: 0,
            overlapReason: null
        }));

    const acceptedPrs = [];

    for (const candidate of ordered) {
        let highestMatch = null;

        for (const accepted of acceptedPrs) {
            if (accepted.prNumber === candidate.prNumber) continue;

            const { overlapScore, breakdown } = computePrOverlapScore(candidate, accepted);
            if (overlapScore >= overlapThreshold) {
                if (!highestMatch || overlapScore > highestMatch.overlapScore) {
                    highestMatch = {
                        originalPrNumber: accepted.prNumber,
                        overlapScore,
                        breakdown
                    };
                }
            }
        }

        if (highestMatch) {
            candidate.isDuplicate = true;
            candidate.duplicateOf = highestMatch.originalPrNumber;
            candidate.overlapScore = highestMatch.overlapScore;
            candidate.adjustedScore = 0; // Block duplicate reward claim
            candidate.overlapReason = `Substantially overlaps with PR #${highestMatch.originalPrNumber} (${Math.round(highestMatch.overlapScore * 100)}% similarity)`;
        } else {
            acceptedPrs.push(candidate);
        }
    }

    return ordered;
}