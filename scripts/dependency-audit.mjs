#!/usr/bin/env node
// Runs `npm audit` for each target directory and writes a readable summary,
// a SARIF report for GitHub code scanning, and sets a failing exit code when
// high or critical vulnerabilities are found.
//
// Usage: node scripts/dependency-audit.mjs [dir ...]
// Default targets: backend frontend

import { spawnSync } from 'node:child_process';
import { appendFileSync, writeFileSync } from 'node:fs';

const SEVERITIES = ['critical', 'high', 'moderate', 'low', 'info'];
const BLOCKING_SEVERITIES = new Set(['critical', 'high']);
const SARIF_LEVELS = {
  critical: 'error',
  high: 'error',
  moderate: 'warning',
  low: 'note',
  info: 'note',
};

const SARIF_PATH = 'dependency-audit.sarif';
const SUMMARY_PATH = 'dependency-audit-summary.md';

const args = process.argv.slice(2);
const targets = args.length > 0 ? args : ['backend', 'frontend'];

function runAudit(dir) {
  const options = {
    cwd: dir,
    encoding: 'utf8',
    maxBuffer: 50 * 1024 * 1024,
  };
  // npm is a shell script on POSIX and npm.cmd on Windows.
  const result = process.platform === 'win32'
    ? spawnSync('npm audit --json', { ...options, shell: true })
    : spawnSync('npm', ['audit', '--json'], options);

  const stdout = result.stdout || '';
  let report;
  try {
    report = JSON.parse(stdout);
  } catch {
    const detail = (result.stderr || stdout || result.error?.message || 'unknown error')
      .trim()
      .slice(0, 500);
    return { dir, error: `npm audit did not return JSON: ${detail}` };
  }

  if (report.error) {
    const { code, summary, message } = report.error;
    return { dir, error: `${code || 'AUDIT_ERROR'}: ${summary || message || 'npm audit failed'}` };
  }

  return { dir, report };
}

function collectFindings(target, report) {
  const findings = new Map();
  for (const [pkgName, vuln] of Object.entries(report.vulnerabilities || {})) {
    for (const via of vuln.via || []) {
      if (!via || typeof via !== 'object') continue;
      const advisoryId = String(via.source ?? via.title ?? pkgName);
      const id = `${target}:${pkgName}:${advisoryId}`;
      if (!findings.has(id)) {
        findings.set(id, {
          id,
          advisoryId,
          target,
          package: pkgName,
          title: via.title || `Vulnerability in ${pkgName}`,
          severity: via.severity || vuln.severity || 'low',
          url: via.url,
          range: vuln.range,
          fixAvailable: vuln.fixAvailable,
          direct: Boolean(vuln.isDirect),
        });
      }
    }
  }
  return [...findings.values()];
}

function describeFix(fix) {
  if (!fix) return 'No fix is available yet.';
  if (fix === true) return 'A non-breaking fix is available.';
  if (typeof fix === 'object') {
    return `Fix available in ${fix.name}@${fix.version}${fix.isSemVerMajor ? ' (major version change, review compatibility)' : ''}.`;
  }
  return 'A fix is available.';
}

function emptyCounts() {
  return Object.fromEntries(SEVERITIES.map((severity) => [severity, 0]));
}

const scans = [];
const allFindings = [];
let hasError = false;

for (const target of targets) {
  const scan = runAudit(target);
  if (scan.error) {
    hasError = true;
    scans.push({ target, error: scan.error, counts: emptyCounts(), total: 0 });
    console.error(`[${target}] scan failed: ${scan.error}`);
    continue;
  }

  const counts = emptyCounts();
  const metadataCounts = scan.report.metadata?.vulnerabilities || {};
  for (const severity of SEVERITIES) {
    counts[severity] = Number(metadataCounts[severity] || 0);
  }
  const total = Number(metadataCounts.total ?? Object.values(counts).reduce((a, b) => a + b, 0));
  const findings = collectFindings(target, scan.report);
  allFindings.push(...findings);
  scans.push({ target, counts, total });
}

// SARIF report for GitHub code scanning.
const rules = [];
const ruleIndex = new Map();
const results = [];

for (const finding of allFindings) {
  let index = ruleIndex.get(finding.advisoryId);
  if (index === undefined) {
    const ruleId = `npm-audit-${finding.advisoryId}`;
    index = rules.length;
    ruleIndex.set(finding.advisoryId, index);
    const rule = {
      id: ruleId,
      name: 'VulnerableDependency',
      shortDescription: { text: `${finding.severity} severity vulnerability in ${finding.package}` },
      fullDescription: { text: finding.title },
      properties: {
        tags: ['security', 'dependencies'],
        severity: finding.severity,
      },
    };
    if (finding.url) rule.helpUri = finding.url;
    rules.push(rule);
  }

  results.push({
    ruleId: rules[index].id,
    ruleIndex: index,
    level: SARIF_LEVELS[finding.severity] || 'warning',
    message: {
      text: `${finding.package}: ${finding.title} (severity: ${finding.severity}${finding.range ? `, vulnerable range: ${finding.range}` : ''}${finding.direct ? ', direct dependency' : ', transitive dependency'}). ${describeFix(finding.fixAvailable)}`,
    },
    locations: [
      {
        physicalLocation: {
          artifactLocation: { uri: `${finding.target}/package-lock.json` },
          region: { startLine: 1 },
        },
      },
    ],
    properties: {
      target: finding.target,
      package: finding.package,
      severity: finding.severity,
    },
  });
}

const sarif = {
  $schema: 'https://json.schemastore.org/sarif-2.1.0.json',
  version: '2.1.0',
  runs: [
    {
      tool: {
        driver: {
          name: 'npm audit',
          informationUri: 'https://docs.npmjs.com/cli/commands/npm-audit',
          rules,
        },
      },
      results,
    },
  ],
};
writeFileSync(SARIF_PATH, `${JSON.stringify(sarif, null, 2)}\n`);

// Human-readable summary.
const lines = [];
lines.push('## Dependency Vulnerability Scan');
lines.push('');
lines.push('| Target | Critical | High | Moderate | Low | Info | Total | Status |');
lines.push('| --- | ---: | ---: | ---: | ---: | ---: | ---: | --- |');

let hasBlocking = false;
for (const scan of scans) {
  if (scan.error) {
    lines.push(`| ${scan.target} | - | - | - | - | - | - | ERROR |`);
    continue;
  }
  const blocking = scan.counts.critical + scan.counts.high > 0;
  const status = scan.error ? 'ERROR' : blocking ? 'FAIL' : 'PASS';
  lines.push(
    `| ${scan.target} | ${scan.counts.critical} | ${scan.counts.high} | ${scan.counts.moderate} | ${scan.counts.low} | ${scan.counts.info} | ${scan.total} | ${status} |`
  );
}

lines.push('');
const blockingFindings = allFindings
  .filter((finding) => BLOCKING_SEVERITIES.has(finding.severity))
  .sort((a, b) => SEVERITIES.indexOf(a.severity) - SEVERITIES.indexOf(b.severity));

if (blockingFindings.length > 0) {
  hasBlocking = true;
  const affectedPackages = scans.reduce((sum, scan) => sum + scan.counts.critical + scan.counts.high, 0);
  lines.push(`### High and critical advisories (${blockingFindings.length})`);
  lines.push('');
  lines.push(`These advisories affect ${affectedPackages} installed package${affectedPackages === 1 ? '' : 's'}. The SARIF report lists each affected package.`);
  lines.push('');
  lines.push('| Target | Severity | Package | Type | Advisory | Fix |');
  lines.push('| --- | --- | --- | --- | --- | --- |');
  for (const finding of blockingFindings) {
    const advisory = finding.url ? `[${finding.title.replaceAll('|', '\\|')}](${finding.url})` : finding.title.replaceAll('|', '\\|');
    lines.push(
      `| ${finding.target} | ${finding.severity} | \`${finding.package}\` | ${finding.direct ? 'direct' : 'transitive'} | ${advisory} | ${describeFix(finding.fixAvailable)} |`
    );
  }
  lines.push('');
  lines.push('The scan failed because high or critical vulnerabilities were found.');
} else if (!hasError) {
  lines.push('No high or critical vulnerabilities were found.');
}

const errors = scans.filter((scan) => scan.error);
if (errors.length > 0) {
  lines.push('');
  lines.push('### Scan errors');
  lines.push('');
  for (const scan of errors) {
    lines.push(`- **${scan.target}:** ${scan.error}`);
  }
}

lines.push('');
lines.push('Full results are in `dependency-audit.sarif` and in the workflow artifact.');
const summary = `${lines.join('\n')}\n`;
writeFileSync(SUMMARY_PATH, summary);

console.log(summary);
if (process.env.GITHUB_STEP_SUMMARY) {
  appendFileSync(process.env.GITHUB_STEP_SUMMARY, summary);
}

for (const scan of scans) {
  if (scan.error) {
    console.error(`::error::Dependency scan failed for ${scan.target}: ${scan.error}`);
  } else if (scan.counts.critical + scan.counts.high > 0) {
    console.error(
      `::error::${scan.target} has ${scan.counts.critical} critical and ${scan.counts.high} high severity vulnerabilities.`
    );
  }
}

process.exitCode = hasBlocking || hasError ? 1 : 0;
