# Dependency Security Scanning

Kinetic monitors its backend and frontend dependencies for known vulnerabilities, outdated packages, and lockfile drift.

## What is covered

| Target | Manifest | Lockfile |
| --- | --- | --- |
| Backend | `backend/package.json` | `backend/package-lock.json` |
| Frontend | `frontend/package.json` | `frontend/package-lock.json` |

Both production and development dependencies are included in scans. The GitHub Actions workflow and Dependabot configuration are also checked by Dependabot.

## Automated checks

### Vulnerability scan workflow

[`.github/workflows/dependency-scan.yml`](../.github/workflows/dependency-scan.yml) runs:

- On pushes and pull requests that change a dependency manifest, lockfile, scan script, or workflow configuration.
- Every Monday at 06:00 UTC, so new advisories are found even when no files change.
- Manually through **Actions → Dependency Security Scan → Run workflow**.

The workflow runs three checks:

1. **Lockfile consistency.** `npm ci --dry-run` confirms that each `package.json` and `package-lock.json` are in sync without installing packages.
2. **Dependency audit.** `scripts/dependency-audit.mjs` runs `npm audit --json` for `backend` and `frontend`.
3. **Reporting.** The scan writes a Markdown summary and a SARIF report, then uploads both as a workflow artifact.

### Severity policy

| Severity | Effect |
| --- | --- |
| Critical | Scan fails |
| High | Scan fails |
| Moderate | Reported, does not fail |
| Low / Info | Reported, does not fail |

A failed scan still publishes its summary, artifact, and SARIF results, so maintainers can see what caused the failure.

### Where to find results

- **Actions job summary:** open the workflow run and read the **Dependency & Vulnerability Scan** job summary. It shows counts per target and a table of high and critical advisories with package, dependency type, advisory link, and fix availability.
- **Workflow artifact:** download `dependency-audit-report` from the run. It contains `dependency-audit-summary.md` and `dependency-audit.sarif`.
- **Security → Code scanning alerts:** results from pushes to `main`, same-repository pull requests, and scheduled runs are uploaded to GitHub code scanning under the `npm-audit` category. Fork pull requests cannot upload SARIF because they receive a read-only token; use their job summary or artifact instead.
- **Security → Dependabot alerts:** GitHub also reports vulnerable dependencies from the manifests and lockfiles in `backend/` and `frontend/`.

### Dependabot

[`.github/dependabot.yml`](../.github/dependabot.yml) checks the backend, frontend, and GitHub Actions weekly. Minor and patch updates are grouped into one pull request per ecosystem. Major updates and security fixes stay separate so they can be reviewed for breaking changes.

Dependabot only opens pull requests. It never merges them, and maintainers must review each update and run the test suites before merging.

## Running checks locally

Run the same audit that CI runs, from the repository root:

```bash
node scripts/dependency-audit.mjs backend frontend
```

This writes `dependency-audit.sarif` and `dependency-audit-summary.md` in the current directory and exits with code `1` when a high or critical vulnerability is found.

You can audit one package alone with npm:

```bash
cd backend && npm audit --audit-level=high
cd frontend && npm audit --audit-level=high
```

To see every advisory, including moderate and low severity, omit `--audit-level`:

```bash
cd backend && npm audit
```

Check that lockfiles match their manifests:

```bash
cd backend && npm ci --ignore-scripts --dry-run --no-audit
cd frontend && npm ci --ignore-scripts --dry-run --no-audit
```

### Reading npm audit output

- **Severity:** `critical` and `high` fail the scan. `moderate`, `low`, and `info` are reported for triage.
- **Package:** the dependency name. `npm audit` also lists the vulnerable range of versions.
- **Direct vs transitive:** a direct dependency is listed in `package.json`. A transitive dependency was pulled in by another package. Transitive findings are usually fixed by updating the parent package.
- **Fix Available:** shows the version that resolves the advisory. `(major version change)` means the fix is a breaking upgrade and needs a compatibility review.
- **Advisory link:** opens the GitHub advisory with details and patched versions. If no fix is available, note the advisory and check for compensating controls or a replacement package.

## Handling findings

1. **Do not automatically upgrade or replace dependencies.** Major upgrades can break scoring, Flow, IPFS, or test code.
2. Check the advisory severity and whether the vulnerable code path is reachable.
3. Update the affected package in the smallest possible change, regenerate the lockfile with `npm install`, and run the backend and frontend checks from `.github/workflows/ci.yml`.
4. If a fix is not safe yet, record the finding in the pull request or an issue with the reason and a follow-up plan.
5. For a lockfile mismatch, run `npm install --package-lock-only --ignore-scripts` in the affected directory and commit the updated lockfile with the manifest change.

## Secrets and permissions

The scan workflow has read-only repository permissions (`contents: read`), plus `security-events: write` only for the SARIF upload step. It does not use repository secrets, does not load `.env` files, and does not install or execute package lifecycle scripts during the consistency check. `npm audit` only reads the manifests and lockfiles and sends package names and versions to the npm registry advisory service.
