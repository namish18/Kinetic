/**
 * Classifies indexed GitHub pull-request contributions using metadata already
 * returned by the pull-request details and review APIs.
 *
 * Categories: documentation, tests, security, code, review, other.
 * Classification is descriptive only; it does not affect scoring.
 */
export const CONTRIBUTION_TYPES = Object.freeze({
    DOCUMENTATION: 'documentation',
    TESTS: 'tests',
    SECURITY: 'security',
    CODE: 'code',
    REVIEW: 'review',
    OTHER: 'other'
});

const SIGNALS = {
    security: /\b(security|vulnerabilit(?:y|ies)|cve|xss|csrf|injection|auth(?:entication|orization)?|permission|exploit|secret leak)\b/i,
    tests: /\b(test|tests|testing|spec|specs|coverage|regression)\b/i,
    documentation: /\b(docs?|documentation|readme|guide|tutorial|changelog)\b/i
};

function searchableMetadata(pr = {}) {
    const labels = Array.isArray(pr.labels) ? pr.labels.map(label => typeof label === 'string' ? label : label?.name || '') : [];
    return [pr.title, pr.body, ...labels].filter(Boolean).join(' ');
}

/**
 * Security takes precedence over tests, documentation, then code.
 * A PR with no useful metadata is classified as other rather than guessed.
 */
export function classifyContribution(pr = {}, reviewData = null) {
    const metadata = searchableMetadata(pr);
    const hasChanges = Number(pr.changed_files || 0) > 0 ||
        Number(pr.additions || 0) > 0 || Number(pr.deletions || 0) > 0;
    let contributionType = CONTRIBUTION_TYPES.OTHER;

    if (SIGNALS.security.test(metadata)) contributionType = CONTRIBUTION_TYPES.SECURITY;
    else if (SIGNALS.tests.test(metadata)) contributionType = CONTRIBUTION_TYPES.TESTS;
    else if (SIGNALS.documentation.test(metadata)) contributionType = CONTRIBUTION_TYPES.DOCUMENTATION;
    else if (hasChanges || metadata.trim()) contributionType = CONTRIBUTION_TYPES.CODE;

    const contributionTypes = [contributionType];
    if ((reviewData?.reviews || []).length > 0) contributionTypes.push(CONTRIBUTION_TYPES.REVIEW);

    return { contributionType, contributionTypes };
}
