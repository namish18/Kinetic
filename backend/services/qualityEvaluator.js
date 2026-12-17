/**
 * Evaluate Test Evidence (0.0 to 1.0):
 * - CI / check-run pass status
 * - Presence of test files (*.test.*, *.spec.*, __tests__/)
 * - Test coverage delta (if reported)
 */
export function evaluateTestEvidence(prData = {}) {
    let score = 0;

    // 1. CI / Check-run results (up to 0.50)
    const checks = prData.checks || [];
    if (checks.length > 0) {
        const passed = checks.filter(c => c.conclusion === 'success').length;
        score += (passed / checks.length) * 0.5;
    } else if (prData.ciStatus === 'success') {
        score += 0.5;
    }

    // 2. Modified or added test files (up to 0.35)
    const files = prData.files || [];
    const testFiles = files.filter(f => {
        const name = typeof f === 'string' ? f : f.filename || '';
        return /(?:^|\/)(?:__tests__|tests?)\/|(?:\.test|\.spec)\.[jt]sx?$|\.cdc$/i.test(name) && /test/i.test(name);
    });
    if (testFiles.length > 0) {
        score += Math.min(0.35, 0.2 + testFiles.length * 0.05);
    }

    // 3. Coverage delta bonus (up to 0.15)
    if (typeof prData.coverageDelta === 'number') {
        if (prData.coverageDelta > 0) score += 0.15;
        else if (prData.coverageDelta === 0) score += 0.08;
    }

    return Number(Math.min(1, Math.max(0, score)).toFixed(4));
}

/**
 * Evaluate Review Findings (0.0 to 1.0):
 * - Approved reviews vs unresolved CHANGES_REQUESTED
 * - Inline review thread resolution ratio
 */
export function evaluateReviewFindings(prData = {}) {
    const reviews = prData.reviews || [];
    const reviewComments = prData.reviewComments || [];

    // Unreviewed PR receives low baseline (no automatic merge bonus)
    if (reviews.length === 0 && reviewComments.length === 0) {
        return 0.2;
    }

    let score = 0.4;

    const approvals = reviews.filter(r => r.state === 'APPROVED').length;
    const changesRequested = reviews.filter(r => r.state === 'CHANGES_REQUESTED').length;

    score += Math.min(0.4, approvals * 0.2);
    score -= Math.min(0.35, changesRequested * 0.2);

    if (reviewComments.length > 0) {
        const resolved = reviewComments.filter(c => c.resolved === true).length;
        const resolutionRatio = resolved / reviewComments.length;
        score += resolutionRatio * 0.2;
    } else if (approvals > 0) {
        score += 0.2;
    }

    return Number(Math.min(1, Math.max(0, score)).toFixed(4));
}

/**
 * Evaluate Code Maintainability (0.0 to 1.0):
 * - Focused modularity (avoids monolithic single-file dumps)
 * - Static analysis / lint pass status
 * - Documentation / JSDoc / type-safety hygiene
 */
export function evaluateMaintainability(prData = {}) {
    let score = 0.3;

    // 1. Lint / static analysis check
    if (prData.lintPassed === true) {
        score += 0.3;
    } else if (prData.lintPassed === false) {
        score -= 0.2;
    }

    // 2. Patch modularity & documentation cues
    const patch = prData.patch || '';
    if (patch) {
        const hasDocsOrTypes = /\/\*\*|@param|@returns|interface\s+|type\s+|:\s*(?:string|number|boolean)/m.test(patch);
        if (hasDocsOrTypes) score += 0.2;

        // Penalize deeply nested spaghetti blocks (4+ levels of indentation inside added lines)
        const addedLines = patch.split('\n').filter(l => l.startsWith('+') && !l.startsWith('+++'));
        const deepNested = addedLines.filter(l => /^\+\s{16,}/.test(l)).length;
        if (addedLines.length > 0 && deepNested / addedLines.length > 0.25) {
            score -= 0.15;
        } else if (addedLines.length > 0) {
            score += 0.2;
        }
    } else {
        // Neutral if raw patch wasn't supplied
        score += 0.2;
    }

    return Number(Math.min(1, Math.max(0, score)).toFixed(4));
}

/**
 * Evaluate Defect Rate Penalty / Reliability Score (0.0 to 1.0):
 * - 1.0 means zero post-merge defects/reverts/hotfixes linked to this PR or recent batch
 * - Decreases proportionally with post-merge bugs, hotfixes, or reverts
 */
export function evaluateDefectReliability(prData = {}) {
    const linkedBugs = Number(prData.postMergeBugs || 0);
    const hotfixCount = Number(prData.linkedHotfixes || 0);
    const wasReverted = Boolean(prData.wasReverted);

    if (wasReverted) return 0;

    const totalDefects = linkedBugs + hotfixCount;
    if (totalDefects === 0) return 1.0;

    // Each post-merge defect reduces reliability by 0.30
    return Number(Math.max(0, 1.0 - totalDefects * 0.3).toFixed(4));
}

/**
 * Compute Composite Evidence-Based Quality Score (normalized to 0–10 scale for MSTS).
 * Completely replaces hardcoded default scores and automatic merge bonuses.
 */
export function calculateEvidenceQualityScore(prData = {}) {
    const testScore = evaluateTestEvidence(prData);
    const reviewScore = evaluateReviewFindings(prData);
    const maintainabilityScore = evaluateMaintainability(prData);
    const defectScore = evaluateDefectReliability(prData);

    // Weighted composite (sums to 1.0)
    const compositeNormalized =
        testScore * 0.35 +
        reviewScore * 0.25 +
        maintainabilityScore * 0.20 +
        defectScore * 0.20;

    const qualityScore = Number((compositeNormalized * 10).toFixed(2));

    return {
        qualityScore, // 0 to 10 MSTS quality component
        normalized: Number(compositeNormalized.toFixed(4)),
        breakdown: {
            testEvidence: testScore,
            reviewFindings: reviewScore,
            maintainability: maintainabilityScore,
            defectReliability: defectScore
        }
    };
}