const invalidPayload = res => res.status(400).json({ error: 'Invalid GitHub pull_request payload.' });

function isRecord(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function isNonEmptyString(value) {
  return typeof value === 'string' && value.trim().length > 0;
}

function isNonNegativeInteger(value) {
  return Number.isSafeInteger(value) && value >= 0;
}

/** Validate GitHub's pull_request envelope before the handler can query business data. */
export function validateGitHubPullRequest(req, res, next) {
  if (req.headers['x-github-event'] !== 'pull_request') return next();

  const payload = req.body;
  if (!isRecord(payload) || !isNonEmptyString(payload.action) ||
      !isRecord(payload.pull_request) || !isRecord(payload.repository) ||
      !isNonEmptyString(payload.repository.full_name) ||
      !/^[^/]+\/[^/]+$/.test(payload.repository.full_name) ||
      typeof payload.pull_request.merged !== 'boolean') {
    return invalidPayload(res);
  }

  // Valid opened, synchronized and closed-but-unmerged events remain acknowledged.
  if (!(payload.action === 'closed' && payload.pull_request.merged === true)) return next();

  const pr = payload.pull_request;
  if (!Number.isSafeInteger(pr.number) || pr.number <= 0 ||
      !isRecord(pr.user) || !isNonEmptyString(pr.user.login) ||
      !isRecord(pr.base) || !isNonEmptyString(pr.base.ref) ||
      !['additions', 'deletions', 'changed_files', 'commits', 'review_comments']
        .every(field => isNonNegativeInteger(pr[field])) ||
      !Array.isArray(pr.labels) ||
      !pr.labels.every(label => isRecord(label) && isNonEmptyString(label.name))) {
    return invalidPayload(res);
  }

  return next();
}

export default validateGitHubPullRequest;
