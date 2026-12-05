const SHARED_ECOSYSTEM_PATH_PATTERNS = [
    /(?:^|\/)(?:sdk|core|contracts|cadence|protocols?|shared|common|packages?|api|public|interfaces?|schemas?)(?:\/|$)/i,
    /\.(?:cdc|proto|graphql|openapi\.ya?ml|swagger\.json)$/i,
    /(?:^|\/)package\.json$/i
];

/**
 * Evaluate Downstream Adoption (0.0 to 1.0):
 * - Dependent repositories consuming the modified package/contract
 * - Downstream PRs, issues, or integration references across org/ecosystem repos
 * - Fork / clone / release adoption velocity
 */
export function evaluateDownstreamAdoption(prData = {}) {
    const dependentReposCount = Number(prData.dependentReposCount || 0);
    const downstreamReferences = Number(prData.downstreamReferences || 0);
    const forkCount = Number(prData.forkCount || 0);

    // Diminishing-returns saturation so ecosystem-wide consumers scale smoothly
    const repoAdoption = dependentReposCount > 0
        ? 1 - Math.exp(-0.25 * dependentReposCount)
        : 0;

    const referenceAdoption = downstreamReferences > 0
        ? 1 - Math.exp(-0.30 * downstreamReferences)
        : 0;

    const forkSignal = forkCount > 0
        ? Math.min(1, Math.log10(forkCount + 1) / 2.5)
        : 0;

    const score = repoAdoption * 0.55 + referenceAdoption * 0.30 + forkSignal * 0.15;
    return Number(Math.min(1, Math.max(0, score)).toFixed(4));
}

/**
 * Evaluate Cross-Project Dependency Usage (0.0 to 1.0):
 * - Internal/external consumers importing the changed modules/exports
 * - Manifest/interface exports updated (`package.json`, Cadence `pub` interfaces, `export` declarations)
 */
export function evaluateDependencyUsage(prData = {}) {
    const internalConsumers = Number(prData.internalConsumers || 0);
    const externalConsumers = Number(prData.externalConsumers || 0);
    const exportedSymbolsChanged = Number(prData.exportedSymbolsChanged || 0);

    const totalConsumers = internalConsumers * 1.2 + externalConsumers * 1.0;
    const consumerScore = totalConsumers > 0
        ? 1 - Math.exp(-0.22 * totalConsumers)
        : 0;

    // Inspect modified files / patch for public exports or manifest updates
    let interfaceSignal = 0;
    if (exportedSymbolsChanged > 0) {
        interfaceSignal = Math.min(1, exportedSymbolsChanged * 0.25);
    } else if (prData.patch) {
        const exportMatches = prData.patch.match(/^\+\s*(?:export\s+(?:default\s+)?(?:function|class|const|interface|type)|access\(all\)|pub\s+)/gm);
        if (exportMatches && exportMatches.length > 0) {
            interfaceSignal = Math.min(1, exportMatches.length * 0.2);
        }
    }

    const score = consumerScore * 0.70 + interfaceSignal * 0.30;
    return Number(Math.min(1, Math.max(0, score)).toFixed(4));
}

/**
 * Evaluate Broader Ecosystem Effects (0.0 to 1.0):
 * - Critical-path reach across shared SDKs, smart contracts, public APIs, and cross-repo protocols
 * - Breaking/migration guidance or multi-project version bump impact
 */
export function evaluateEcosystemEffects(prData = {}) {
    const files = (prData.files || []).map(f => (typeof f === 'string' ? f : f.filename || ''));
    const sharedFiles = files.filter(name => SHARED_ECOSYSTEM_PATH_PATTERNS.some(rx => rx.test(name)));

    const sharedRatio = files.length > 0 ? sharedFiles.length / files.length : 0;
    const pathReachScore = sharedFiles.length > 0
        ? Math.min(1, 0.4 + sharedRatio * 0.6)
        : 0;

    const affectedProjectsCount = Number(prData.affectedProjectsCount || 0);
    const multiProjectReach = affectedProjectsCount > 0
        ? 1 - Math.exp(-0.35 * affectedProjectsCount)
        : 0;

    const touchesPublicApi = Boolean(prData.touchesPublicApi || sharedFiles.length > 0);
    const apiBonus = touchesPublicApi ? 0.2 : 0;

    const score = pathReachScore * 0.45 + multiProjectReach * 0.35 + apiBonus;
    return Number(Math.min(1, Math.max(0, score)).toFixed(4));
}

/**
 * Minor tie-breaker modifier (0.0 to 1.0) from file/commit activity.
 * Capped to at most 5% of total impact so superficial commit/file spam cannot dominate.
 */
function computeMinorActivityTieBreaker(prData = {}) {
    const changedFiles = Number(prData.changedFiles ?? (prData.files ? prData.files.length : 0));
    const commits = Number(prData.commitsCount ?? (Array.isArray(prData.commits) ? prData.commits.length : 0));
    const raw = Math.min(1, (changedFiles * 0.05 + commits * 0.05));
    return Number(raw.toFixed(4));
}

/**
 * Compute Composite Ecosystem Impact Score (normalized to 0–10 scale for MSTS).
 * Primary drivers: Downstream Adoption (40%), Dependency Usage (35%), Ecosystem Effects (20%).
 * Activity tie-breaker: Changed files & commits (5% max).
 */
export function calculateEcosystemImpactScore(prData = {}) {
    const adoptionScore = evaluateDownstreamAdoption(prData);
    const dependencyScore = evaluateDependencyUsage(prData);
    const ecosystemScore = evaluateEcosystemEffects(prData);
    const minorActivity = computeMinorActivityTieBreaker(prData);

    const compositeNormalized =
        adoptionScore * 0.40 +
        dependencyScore * 0.35 +
        ecosystemScore * 0.20 +
        minorActivity * 0.05;

    const impactScore = Number((compositeNormalized * 10).toFixed(2));

    return {
        impactScore, // 0 to 10 MSTS impact component
        normalized: Number(compositeNormalized.toFixed(4)),
        breakdown: {
            downstreamAdoption: adoptionScore,
            dependencyUsage: dependencyScore,
            ecosystemEffects: ecosystemScore,
            minorActivityTieBreaker: minorActivity
        }
    };
}