import { parse } from 'acorn';

const CODE_EXTENSIONS = /\.(?:[cm]?js|jsx|ts|tsx|mjs|cjs|cdc)$/i;
const LAYER_RULES = [
    [/^(?:backend\/)?(?:models|schemas|migrations)\//i, 'data'],
    [/^(?:backend\/)?(?:middleware|auth|security)\//i, 'security'],
    [/^(?:backend\/)?(?:services|core|engine|scoring)\//i, 'core'],
    [/^(?:backend\/)?(?:routes|controllers|api)\//i, 'api'],
    [/^(?:backend\/)?(?:config|infra|deployment|\.github)\//i, 'infrastructure'],
    [/^(?:frontend|client|web)\//i, 'frontend'],
    [/^(?:docs?|\.github\/ISSUE_TEMPLATE)\//i, 'documentation']
];

function clamp(value) {
    return Math.max(0, Math.min(1, value));
}

function logScale(value, ceiling) {
    return value <= 0 ? 0 : clamp(Math.log1p(value) / Math.log1p(ceiling));
}

function walkAst(node, visit, depth = 0, state = { maxDepth: 0 }) {
    if (!node || typeof node !== 'object') return state;
    if (typeof node.type === 'string') {
        visit(node, depth);
        state.maxDepth = Math.max(state.maxDepth, depth);
    }
    for (const [key, value] of Object.entries(node)) {
        if (key === 'loc' || key === 'start' || key === 'end' || key === 'comments' || key === 'tokens') continue;
        if (Array.isArray(value)) {
            for (const child of value) if (child && typeof child === 'object') walkAst(child, visit, depth + 1, state);
        } else if (value && typeof value === 'object' && typeof value.type === 'string') {
            walkAst(value, visit, depth + 1, state);
        }
    }
    return state;
}

function analyzeAst(source) {
    const ast = parse(source, {
        ecmaVersion: 'latest',
        sourceType: 'module',
        allowHashBang: true,
        allowAwaitOutsideFunction: true
    });
    const counts = {
        functions: 0, classes: 0, branches: 0, loops: 0, imports: 0,
        exports: 0, asyncConstructs: 0, errorHandling: 0, maxDepth: 0
    };
    const importedPackages = new Set();
    const exportedNames = new Set();

    const depthState = walkAst(ast, node => {
        switch (node.type) {
            case 'FunctionDeclaration':
            case 'FunctionExpression':
            case 'ArrowFunctionExpression':
                counts.functions++;
                if (node.async) counts.asyncConstructs++;
                break;
            case 'ClassDeclaration':
            case 'ClassExpression':
                counts.classes++;
                break;
            case 'IfStatement':
            case 'ConditionalExpression':
            case 'SwitchCase':
                if (node.type !== 'SwitchCase' || node.test !== null) counts.branches++;
                break;
            case 'ForStatement':
            case 'ForInStatement':
            case 'ForOfStatement':
            case 'WhileStatement':
            case 'DoWhileStatement':
                counts.loops++;
                break;
            case 'LogicalExpression':
                if (['&&', '||', '??'].includes(node.operator)) counts.branches++;
                break;
            case 'CatchClause':
            case 'ThrowStatement':
                counts.errorHandling++;
                break;
            case 'AwaitExpression':
                counts.asyncConstructs++;
                break;
            case 'ImportDeclaration':
                counts.imports++;
                if (node.source?.value) importedPackages.add(node.source.value);
                break;
            case 'ExportNamedDeclaration':
            case 'ExportDefaultDeclaration':
            case 'ExportAllDeclaration':
                counts.exports++;
                if (node.declaration?.id?.name) exportedNames.add(node.declaration.id.name);
                for (const specifier of node.specifiers || []) {
                    if (specifier.exported?.name) exportedNames.add(specifier.exported.name);
                }
                break;
        }
    });
    counts.maxDepth = depthState.maxDepth;
    return { ...counts, importedPackages: [...importedPackages], exportedNames: [...exportedNames], parser: 'acorn' };
}


function maxBraceDepth(source) {
    let depth = 0;
    let maximum = 0;
    let quote = null;
    let lineComment = false;
    let blockComment = false;
    for (let i = 0; i < source.length; i++) {
        const char = source[i];
        const next = source[i + 1];
        if (lineComment) {
            if (char === '\n') lineComment = false;
            continue;
        }
        if (blockComment) {
            if (char === '*' && next === '/') { blockComment = false; i++; }
            continue;
        }
        if (quote) {
            if (char === '\\') { i++; continue; }
            if (char === quote) quote = null;
            continue;
        }
        if (char === '/' && next === '/') { lineComment = true; i++; continue; }
        if (char === '/' && next === '*') { blockComment = true; i++; continue; }
        if (char === '"' || char === "'" || char === '`') { quote = char; continue; }
        if (char === '{') {
            depth++;
            maximum = Math.max(maximum, depth);
        } else if (char === '}') {
            depth = Math.max(0, depth - 1);
        }
    }
    return maximum;
}

function analyzeFallback(source) {
    const count = pattern => (source.match(pattern) || []).length;
    const importedPackages = new Set();
    for (const match of source.matchAll(/\bfrom\s*['"]([^'"]+)['"]|\brequire\s*\(\s*['"]([^'"]+)['"]\s*\)/g)) {
        importedPackages.add(match[1] || match[2]);
    }
    return {
        functions: count(/\bfunction\b|=>/g),
        classes: count(/\bclass\s+[A-Za-z_$]/g),
        branches: count(/\bif\s*\(|\bcase\b|\?|&&|\|\||\?\?/g),
        loops: count(/\bfor\s*\(|\bwhile\s*\(/g),
        imports: importedPackages.size,
        exports: count(/\bexport\s+(?:default\s+)?(?:async\s+)?(?:function|class|const|let|var)/g),
        asyncConstructs: count(/\basync\b|\bawait\b/g),
        errorHandling: count(/\bcatch\s*\(|\bthrow\b/g),
        maxDepth: Math.max(0, ...[...source.matchAll(/\{/g)].map((_, i) => i + 1)) > 0 ? count(/\{/g) : 0,
        importedPackages: [...importedPackages],
        exportedNames: [],
        parser: 'structural-fallback'
    };
}

function dependencyChangeCount(file) {
    const patch = file.patch || '';
    return patch.split('\n').filter(line =>
        ((line.startsWith('+') && !line.startsWith('+++')) ||
            (line.startsWith('-') && !line.startsWith('---'))) &&
        /["'][^"']+["']\s*:\s*["'][^"']+["']/.test(line)
    ).length;
}

function layerForPath(filename) {
    const normalized = String(filename || '').replace(/^\//, '');
    for (const [pattern, layer] of LAYER_RULES) if (pattern.test(normalized)) return layer;
    return 'root';
}

/**
 * Scores a PR from its changed-file metadata and source snapshots. AST metrics
 * are preferred when Acorn can parse a JavaScript file; TS/Cadence and partial
 * patches use conservative structural token analysis instead.
 */
export function analyzeContributionComplexity(files = [], { additions = 0, deletions = 0 } = {}) {
    const safeFiles = Array.isArray(files) ? files : [];
    const codeFiles = safeFiles.filter(file => CODE_EXTENSIONS.test(file.filename || ''));
    const astTotals = {
        functions: 0, classes: 0, branches: 0, loops: 0, imports: 0,
        exports: 0, asyncConstructs: 0, errorHandling: 0, maxDepth: 0
    };
    const packages = new Set();
    const internalModules = new Set();
    const exportedNames = new Set();
    let parsedFiles = 0;
    let fallbackFiles = 0;

    for (const file of codeFiles) {
        const source = typeof file.source === 'string' ? file.source : '';
        const patchSource = (file.patch || '').split('\n')
            .filter(line => line.startsWith('+') && !line.startsWith('+++'))
            .map(line => line.slice(1)).join('\n');
        const input = source || patchSource;
        if (!input.trim()) continue;

        let result;
        if (/\.(?:js|mjs|cjs)$/i.test(file.filename || '') && source) {
            try {
                result = analyzeAst(source);
                parsedFiles++;
            } catch {
                result = analyzeFallback(input);
                fallbackFiles++;
            }
        } else {
            result = analyzeFallback(input);
            fallbackFiles++;
        }

        for (const key of Object.keys(astTotals)) {
            if (key === 'maxDepth') astTotals[key] = Math.max(astTotals[key], result[key] || 0);
            else astTotals[key] += result[key] || 0;
        }
        for (const name of result.importedPackages || []) {
            if (!name) continue;
            if (name.startsWith('.') || name.startsWith('@/')) internalModules.add(name);
            else packages.add(name);
        }
        for (const name of result.exportedNames || []) exportedNames.add(name);
    }

    const dependencyFiles = safeFiles.filter(file =>
        /(^|\/)(?:package\.json|package-lock\.json|pnpm-lock\.yaml|yarn\.lock|Cargo\.toml|go\.mod|requirements\.txt|pyproject\.toml)$/i.test(file.filename || '')
    );
    const dependencyChanges = dependencyFiles.reduce((sum, file) => sum + dependencyChangeCount(file), 0);
    const layers = [...new Set(safeFiles.map(file => layerForPath(file.filename)))]
        .filter(layer => layer !== 'root' && layer !== 'documentation');
    const architecturalFiles = safeFiles.filter(file =>
        /(^|\/)(?:models?|schemas?|migrations?|middleware|config|contracts?|services?|core|engine|routes?|controllers?)(\/|\.)/i.test(file.filename || '')
    ).length;
    const structuralChanges = safeFiles.filter(file =>
        ['renamed', 'removed', 'added'].includes(file.status) ||
        /(^|\/)(?:models?|schemas?|migrations?|contracts?)(\/|\.)/i.test(file.filename || '') ||
        /index\.(?:js|ts)$/i.test(file.filename || '') ||
        (file.patch || '').split('\n').some(line =>
            (line.startsWith('+') || line.startsWith('-')) &&
            /\b(?:export|import|function|class|interface|type|schema|model|router|middleware)\b/.test(line.slice(1))
        )
    ).length;

    const astSignal = clamp(
        0.30 * logScale(astTotals.functions + astTotals.classes, 20) +
        0.30 * logScale(astTotals.branches + astTotals.loops, 30) +
        0.15 * logScale(astTotals.maxDepth, 12) +
        0.15 * logScale(astTotals.asyncConstructs + astTotals.errorHandling, 20) +
        0.10 * logScale(astTotals.exports, 20)
    );
    const dependencySignal = clamp(
        0.50 * logScale(dependencyChanges, 10) +
        0.25 * logScale(packages.size, 15) +
        0.25 * logScale(internalModules.size, 20)
    );
    const architectureSignal = clamp(
        0.55 * logScale(layers.length, 6) +
        0.45 * logScale(architecturalFiles, 10)
    );
    const structuralSignal = clamp(
        0.55 * logScale(structuralChanges, 10) +
        0.45 * logScale(safeFiles.length, 20)
    );
    const locSignal = logScale(Number(additions || 0) + Number(deletions || 0), 1000);

    // LOC is intentionally the smallest component; AST and architecture lead.
    const complexity = Number(clamp(
        0.10 * locSignal +
        0.35 * astSignal +
        0.20 * dependencySignal +
        0.20 * architectureSignal +
        0.15 * structuralSignal
    ).toFixed(4));

    return {
        complexity,
        signals: {
            loc: Number(locSignal.toFixed(4)),
            ast: Number(astSignal.toFixed(4)),
            dependencies: Number(dependencySignal.toFixed(4)),
            architecture: Number(architectureSignal.toFixed(4)),
            structural: Number(structuralSignal.toFixed(4))
        },
        ast: { ...astTotals, parsedFiles, fallbackFiles },
        dependencyCount: packages.size + dependencyChanges,
        moduleCoupling: internalModules.size,
        changedFiles: safeFiles.length,
        architecturalLayers: layers,
        analyzedAt: new Date().toISOString()
    };
}
