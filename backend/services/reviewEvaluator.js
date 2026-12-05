const SUPERFICIAL_PATTERNS = [
    /^(?:lgtm|looks good(?: to me)?|nice|great|thanks|thank you|\+1|👍|🚀|approved|ship it|nit|nitpick)[.!\s]*$/i
];

const DEFECT_KEYWORDS = [
    /\b(?:bug|defect|crash|race condition|memory leak|null|undefined|exception|error handling|vulnerability|injection|overflow|deadlock|edge case|broken|regression|security|unhandled)\b/i
];

const IMPROVEMENT_KEYWORDS = [
    /\b(?:refactor|simplify|extract|decouple|complexity|maintainab|readab|performance|optimi[zs]e|latency|cache|index|modular|clean up|instead of|consider using|suggest|could we|should we|better to)\b/i
];


/**
 * Classify a single review comment as superficial vs substantive,
 * and score its engineering usefulness (0.0 to 1.0).
 */
export function classifyReviewComment(comment = {}) {
    const body = (comment.body || '').trim();
    if (!body) {
        return { isSubstantive: false, category: 'empty', weight: 0 };
    }

    // Filter out short/superficial reactions
    if (body.length < 15 && SUPERFICIAL_PATTERNS.some(rx => rx.test(body))) {
        return { isSubstantive: false, category: 'superficial', weight: 0 };
    }

    let weight = 0;
    let category = 'general_feedback';

    // 1. Defect / bug / security identification (highest value)
    if (DEFECT_KEYWORDS.some(rx => rx.test(body))) {
        weight += 0.55;
        category = 'defect_detection';
    }

    // 2. Actionable maintainability / architecture / performance suggestion
    if (IMPROVEMENT_KEYWORDS.some(rx => rx.test(body))) {
        weight += 0.40;
        if (category === 'general_feedback') category = 'quality_improvement';
    }

    // 3. Inline file/line anchoring or concrete code suggestion block (```suggestion)
    const isInlineCodeComment = Boolean(comment.path || comment.line || comment.position);
    const hasCodeSnippet = /```[\s\S]*?```|`[^`]+`/.test(body);

    if (isInlineCodeComment) weight += 0.15;
    if (hasCodeSnippet) weight += 0.15;

    // 4. Depth check: non-trivial explanation (> 40 chars) without spam
    if (body.length >= 40 && weight === 0) {
        weight = 0.25;
    }

    const cappedWeight = Number(Math.min(1.0, weight).toFixed(4));
    const isSubstantive = cappedWeight >= 0.25;

    return {
        isSubstantive,
        category: isSubstantive ? category : 'superficial',
        weight: isSubstantive ? cappedWeight : 0
    };
}

/**
 * Evaluate meaningful review decisions (APPROVED, CHANGES_REQUESTED, COMMENTED)
 * and whether review feedback actually led to follow-up commits / resolutions.
 */
export function evaluateReviewDecisions(reviews = [], comments = []) {
    if (reviews.length === 0 && comments.length === 0) return 0;

    let decisionScore = 0;

    for (const rev of reviews) {
        const state = (rev.state || '').toUpperCase();
        const body = (rev.body || '').trim();
        const hasSubstantiveSummary = body.length >= 30 && !SUPERFICIAL_PATTERNS.some(rx => rx.test(body));

        if (state === 'CHANGES_REQUESTED') {
            // Identifying actionable changes before merge carries strong review value
            decisionScore += 0.45 + (hasSubstantiveSummary ? 0.15 : 0);
        } else if (state === 'APPROVED') {
            // Substantive approval weighs more than a rubber-stamp approval
            decisionScore += hasSubstantiveSummary ? 0.35 : 0.15;
        } else if (state === 'COMMENTED' && hasSubstantiveSummary) {
            decisionScore += 0.25;
        }
    }

    // Bonus if review threads were constructively resolved / addressed by the author
    const resolvedThreads = comments.filter(c => c.resolved === true).length;
    if (resolvedThreads > 0) {
        decisionScore += Math.min(0.25, resolvedThreads * 0.1);
    }

    return Number(Math.min(1.0, decisionScore).toFixed(4));
}

/**
 * Compute Composite Substantive Review Score (0 to 10 scale for MSTS).
 * Uses diminishing-returns saturation so flooding 20 superficial comments
 * scores far lower than 2 high-impact defect/quality findings.
 */
export function calculateSubstantiveReviewScore(reviewData = {}) {
    const comments = reviewData.reviewComments || reviewData.comments || [];
    const reviews = reviewData.reviews || [];

    const classified = comments.map(classifyReviewComment);
    const substantiveComments = classified.filter(c => c.isSubstantive);
    const superficialCount = classified.length - substantiveComments.length;

    const defectFindings = substantiveComments.filter(c => c.category === 'defect_detection').length;
    const improvementFindings = substantiveComments.filter(c => c.category === 'quality_improvement').length;

    // Sum substantive weights with diminishing returns: 1 - exp(-k * totalWeight)
    // Prevents high-volume comment spam from inflating the score
    const totalSubstantiveWeight = substantiveComments.reduce((sum, c) => sum + c.weight, 0);
    const feedbackSubstanceScore = totalSubstantiveWeight > 0
        ? Number((1 - Math.exp(-0.65 * totalSubstantiveWeight)).toFixed(4))
        : 0;

    const decisionScore = evaluateReviewDecisions(reviews, comments);

    // Weighted composite: 65% substantive feedback value + 35% meaningful review decisions
    const compositeNormalized = feedbackSubstanceScore * 0.65 + decisionScore * 0.35;
    const reviewScore = Number((compositeNormalized * 10).toFixed(2));

    return {
        reviewScore, // 0 to 10 MSTS review component
        normalized: Number(compositeNormalized.toFixed(4)),
        breakdown: {
            totalComments: comments.length,
            substantiveCount: substantiveComments.length,
            superficialCount,
            defectFindings,
            improvementFindings,
            feedbackSubstanceScore,
            decisionScore
        }
    };
}