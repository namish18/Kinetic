# Dependency & Vulnerability Scanning

Kinetic's backend and frontend dependencies are checked automatically so
known vulnerabilities and stale packages surface early instead of sitting
unnoticed.

## What runs, and when

| Check | Where | When |
| --- | --- | --- |
| `npm audit` (backend + frontend) | `.github/workflows/dependency-scan.yml` | Weekly (Mon 06:00 UTC), on PRs touching `package.json`/lockfiles, and manually via *Run workflow* |
| Dependabot update PRs | `.github/dependabot.yml` | Weekly, grouped per package (backend, frontend, GitHub Actions) |

The audit job fails when a **high** or **critical** vulnerability is present,
so the check goes red until the dependency is updated. Moderate and lower
findings are reported but don't block.

## Reading the results

1. Open the failing **Dependency Scan** run under the repo's *Actions* tab.
2. The **Audit summary** step lists each vulnerable package, its severity,
   and the fixed version if one exists.
3. For the full machine-readable report, download the
   `dependency-audit-backend` / `dependency-audit-frontend` artifact from the
   run summary (kept for 30 days).

## Running it locally

```sh
cd backend   # or frontend
npm install --package-lock-only --ignore-scripts   # only if no lockfile yet
npm audit                    # full report
npm audit --audit-level=high # exit non-zero only on high/critical, like CI
npm outdated                 # packages with newer versions available
```

## Fixing a finding

- Prefer updating: `npm update <package>` (or accept the Dependabot PR).
- If the fix needs a major-version bump, open an issue noting the advisory
  and the breaking change so it can be scheduled instead of silently ignored.
- Never silence a high/critical finding by lowering `--audit-level` in the
  workflow; fix or explicitly waive it in an issue.

## Note on lockfiles

Neither `backend/` nor `frontend/` commits a `package-lock.json` yet, so CI
resolves the dependency tree fresh on each run. Committing lockfiles would
make audits (and CI installs) reproducible and let Dependabot open precise
security-update PRs — worth doing as a follow-up.
