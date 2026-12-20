import { githubRequest, githubNextLink, GitHubApiError, isGitHubRateLimit } from './githubRequest.js';
import { logger } from './logger.js';
/**
 * GitHub Search helpers
 *
 * Paginates the GitHub search API (following `Link: rel="next"`) while
 * respecting its limits: at most 1000 results per query, primary and
 * secondary rate limits, and non-OK responses.
 */

const GITHUB_API = 'https://api.github.com';
const SEARCH_RESULT_CAP = 1000;

/**
 * True when a response is a GitHub rate-limit response, judged only by its
 * headers: x-ratelimit-remaining: 0 (primary) or retry-after (secondary).
 */
export function isRateLimited(res) {
    if (res.status !== 403 && res.status !== 429) return false;
    return isGitHubRateLimit(res);
}

/**
 * ISO timestamp of when the rate limit lifts, if the headers say so.
 */
export function rateLimitResetAt(res) {
    const retryAfter = res.headers.get('retry-after');
    if (retryAfter && !Number.isNaN(Number(retryAfter))) {
        return new Date(Date.now() + Number(retryAfter) * 1000).toISOString();
    }
    const reset = res.headers.get('x-ratelimit-reset');
    if (reset && !Number.isNaN(Number(reset))) {
        return new Date(Number(reset) * 1000).toISOString();
    }
    return null;
}

/**
 * Builds a readable error message from a non-OK GitHub response.
 */
export async function githubErrorMessage(res) {
    let detail = '';
    try {
        const body = await res.json();
        detail = body?.message || '';
    } catch {
        // body was not JSON
    }
    return `GitHub API ${res.status}${detail ? `: ${detail}` : ''}`;
}

function nextLink(res, url, seen) {
    return githubNextLink(res, url, seen);
}

/**
 * Fetches every page of a GitHub issue/PR search, up to GitHub's 1000-result cap.
 *
 * Never throws for HTTP errors: it stops paging and reports what happened, so
 * callers can return a partial result instead of crashing or returning 0.
 *
 * @returns {Promise<{ items: object[], totalCount: number, truncated: boolean,
 *   incomplete: boolean, rateLimited: boolean, resetAt: string|null, error: string|null,
 *   requests: number }>}
 */
export async function fetchAllSearchResults(query, headers, options = {}) {
    const perPage = options.perPage || 100;
    const maxResults = options.maxResults || SEARCH_RESULT_CAP;

    const result = {
        items: [],
        totalCount: 0,
        truncated: false,
        incomplete: false,
        rateLimited: false,
        resetAt: null,
        error: null,
        requests: 0
    };

    const sort = options.sort ? `&sort=${options.sort}&order=${options.order || 'desc'}` : '';
    let url = `${GITHUB_API}/search/issues?q=${encodeURIComponent(query)}&per_page=${perPage}${sort}`;

    const seen = new Set();
    while (url) {
        result.requests++;
        const res = await githubRequest(url, { headers });

        if (!res.ok) {
            if (isRateLimited(res)) {
                result.rateLimited = true;
                result.resetAt = rateLimitResetAt(res);
                result.error = 'GitHub API rate limit exceeded';
            } else {
                result.error = await githubErrorMessage(res);
            }
            break;
        }

        const data = await res.json();
        if (!data || !Number.isInteger(data.total_count) || !Array.isArray(data.items) ||
            (data.incomplete_results !== undefined && typeof data.incomplete_results !== 'boolean')) {
            throw new GitHubApiError('GITHUB_INVALID_RESPONSE', 'Invalid GitHub search response');
        }
        result.totalCount = data.total_count;
        if (data.incomplete_results) result.incomplete = true;
        result.items.push(...data.items);

        if (result.items.length >= maxResults) {
            result.items = result.items.slice(0, maxResults);
            result.truncated = result.totalCount > maxResults;
            break;
        }

        const next = nextLink(res, url, seen);
        if (!next && result.items.length < Math.min(result.totalCount, maxResults)) {
            throw new GitHubApiError('GITHUB_INCOMPLETE_RESPONSE', 'GitHub search omitted remaining results');
        }
        url = next;
    }

    if (result.truncated) {
        logger.warn('github.search.capped', { maxResults, totalCount: result.totalCount });
    }

    return result;
}

/**
 * Lowercased "owner/repo" from a search item's repository_url.
 */
export function repoFullNameFromUrl(repositoryUrl) {
    const match = (repositoryUrl || '').match(/\/repos\/([^/]+\/[^/]+)$/);
    return match ? match[1].toLowerCase() : null;
}

/**
 * Maps items with at most `limit` calls in flight, keeping the original order.
 */
export async function mapWithConcurrency(items, limit, fn) {
    const results = new Array(items.length);
    let next = 0;

    async function worker() {
        while (next < items.length) {
            const index = next++;
            results[index] = await fn(items[index], index);
        }
    }

    const workers = Array.from({ length: Math.min(limit, items.length) }, worker);
    await Promise.all(workers);
    return results;
}

/**
 * Fetches PR detail objects with limited concurrency, in the original order.
 * A failed request yields null; a rate-limit response stops further requests.
 */
export async function fetchPRDetails(prUrls, headers, options = {}) {
    const concurrency = options.concurrency || 4;
    const state = { requests: 0, errors: 0, rateLimited: false, resetAt: null };

    const prs = await mapWithConcurrency(prUrls, concurrency, async (url) => {
        if (state.rateLimited) return null;
        state.requests++;
        let res;
        try {
            res = await githubRequest(url, { headers });
        } catch {
            state.errors++;
            return null;
        }
        if (!res.ok) {
            if (isRateLimited(res)) {
                state.rateLimited = true;
                state.resetAt = rateLimitResetAt(res);
            } else {
                state.errors++;
            }
            return null;
        }
        const data = await res.json();
        if (!data || typeof data !== 'object' || Array.isArray(data)) { state.errors++; return null; }
        return data;
    });

    return { prs, ...state };
}

/**
 * Fetches review records (GET /repos/:o/:r/pulls/:n/reviews) for a single PR URL,
 * following rel="next" pagination across all pages.
 */
export async function fetchPRReviews(prUrl, headers, options = {}) {
    const perPage = options.perPage || 100;
    let url = `${prUrl}/reviews?per_page=${perPage}`;
    const items = [];
    let requests = 0;

    const seen = new Set();
    while (url) {
        requests++;
        let res;
        try {
            res = await githubRequest(url, { headers });
        } catch (err) {
            return {
                ok: false,
                status: null,
                rateLimited: false,
                resetAt: null,
                error: err.message || 'Network error fetching reviews',
                data: [],
                requests
            };
        }

        if (!res.ok) {
            return {
                ok: false,
                status: res.status,
                rateLimited: isRateLimited(res),
                resetAt: rateLimitResetAt(res),
                error: await githubErrorMessage(res),
                data: [],
                requests
            };
        }

        const data = await res.json();
        if (!Array.isArray(data)) throw new GitHubApiError('GITHUB_INVALID_RESPONSE', 'Invalid GitHub review response');
        items.push(...data);
        url = nextLink(res, url, seen);
    }

    return { ok: true, data: items, rateLimited: false, error: null, requests };
}

/**
 * Fetches inline review comments (GET /repos/:o/:r/pulls/:n/comments) for a single PR URL,
 * following rel="next" pagination across all pages.
 */
export async function fetchPRReviewComments(prUrl, headers, options = {}) {
    const perPage = options.perPage || 100;
    let url = `${prUrl}/comments?per_page=${perPage}`;
    const items = [];
    let requests = 0;

    const seen = new Set();
    while (url) {
        requests++;
        let res;
        try {
            res = await githubRequest(url, { headers });
        } catch (err) {
            return {
                ok: false,
                status: null,
                rateLimited: false,
                resetAt: null,
                error: err.message || 'Network error fetching review comments',
                data: [],
                requests
            };
        }

        if (!res.ok) {
            return {
                ok: false,
                status: res.status,
                rateLimited: isRateLimited(res),
                resetAt: rateLimitResetAt(res),
                error: await githubErrorMessage(res),
                data: [],
                requests
            };
        }

        const data = await res.json();
        if (!Array.isArray(data)) throw new GitHubApiError('GITHUB_INVALID_RESPONSE', 'Invalid GitHub review response');
        items.push(...data);
        url = nextLink(res, url, seen);
    }

    return { ok: true, data: items, rateLimited: false, error: null, requests };
}

/**
 * Fetches both reviews and review comments for a single PR URL with pagination.
 */
export async function fetchPRReviewData(prUrl, headers, options = {}) {
    const reviewsRes = await fetchPRReviews(prUrl, headers, options);
    if (reviewsRes.rateLimited) {
        return {
            ok: false,
            reviewsOk: false,
            commentsOk: false,
            reviews: [],
            comments: [],
            rateLimited: true,
            resetAt: reviewsRes.resetAt,
            error: reviewsRes.error,
            requests: reviewsRes.requests
        };
    }

    let commentsRes = { ok: true, data: [], rateLimited: false, resetAt: null, error: null, requests: 0 };
    if (options.fetchComments !== false && reviewsRes.ok) {
        commentsRes = await fetchPRReviewComments(prUrl, headers, options);
    }

    const rateLimited = Boolean(reviewsRes.rateLimited || commentsRes.rateLimited);
    const resetAt = reviewsRes.resetAt || commentsRes.resetAt || null;
    const ok = reviewsRes.ok && commentsRes.ok;

    return {
        ok,
        reviewsOk: reviewsRes.ok,
        commentsOk: commentsRes.ok,
        reviews: reviewsRes.ok ? reviewsRes.data : [],
        comments: commentsRes.ok ? commentsRes.data : [],
        rateLimited,
        resetAt,
        error: reviewsRes.error || commentsRes.error || null,
        requests: reviewsRes.requests + commentsRes.requests
    };
}

/**
 * Fetches review data (reviews and comments) for multiple PR URLs with limited concurrency
 * and rel="next" pagination across all pages.
 * Explicitly tracks per-PR endpoint success statuses so callers never overwrite
 * stored reviews on failed fetches.
 */
export async function fetchPRReviewsBatch(prUrls, headers, options = {}) {
    const concurrency = options.concurrency || 4;
    const perPage = options.perPage || 100;
    const state = { requests: 0, errors: 0, rateLimited: false, resetAt: null };

    const results = await mapWithConcurrency(prUrls, concurrency, async (url) => {
        if (state.rateLimited) return null;

        let reviewsOk = true;
        let commentsOk = true;
        let reviews = [];
        let comments = [];
        const errors = [];

        // 1. Fetch all pages of reviews
        let nextReviewsUrl = `${url}/reviews?per_page=${perPage}`;
        const seenReviews = new Set();
        while (nextReviewsUrl) {
            state.requests++;
            let res;
            try {
                res = await githubRequest(nextReviewsUrl, { headers });
            } catch (err) {
                state.errors++;
                reviewsOk = false;
                errors.push(err.message);
                break;
            }

            if (!res.ok) {
                reviewsOk = false;
                if (isRateLimited(res)) {
                    state.rateLimited = true;
                    state.resetAt = rateLimitResetAt(res);
                    return null;
                }
                state.errors++;
                errors.push(await githubErrorMessage(res));
                break;
            }

            const data = await res.json();
            if (!Array.isArray(data)) {
                reviewsOk = false;
                state.errors++;
                errors.push('Invalid GitHub review response');
                break;
            }
            reviews.push(...data);
            nextReviewsUrl = nextLink(res, nextReviewsUrl, seenReviews);
        }

        if (state.rateLimited) return null;

        // 2. Fetch all pages of comments if enabled and reviews fetch did not fail
        if (options.fetchComments !== false && reviewsOk) {
            let nextCommentsUrl = `${url}/comments?per_page=${perPage}`;
            const seenComments = new Set();
            while (nextCommentsUrl) {
                state.requests++;
                let res;
                try {
                    res = await githubRequest(nextCommentsUrl, { headers });
                } catch (err) {
                    state.errors++;
                    commentsOk = false;
                    errors.push(err.message);
                    break;
                }

                if (!res.ok) {
                    commentsOk = false;
                    if (isRateLimited(res)) {
                        state.rateLimited = true;
                        state.resetAt = rateLimitResetAt(res);
                        return null;
                    }
                    state.errors++;
                    errors.push(await githubErrorMessage(res));
                    break;
                }

                const data = await res.json();
                if (!Array.isArray(data)) {
                    commentsOk = false;
                    state.errors++;
                    errors.push('Invalid GitHub review comment response');
                    break;
                }
                comments.push(...data);
                nextCommentsUrl = nextLink(res, nextCommentsUrl, seenComments);
            }
        } else if (options.fetchComments === false) {
            commentsOk = true;
        } else {
            // reviews failed so comments were skipped
            commentsOk = false;
        }

        const ok = reviewsOk && commentsOk;
        return {
            url,
            ok,
            reviewsOk,
            commentsOk,
            reviews: reviewsOk ? reviews : [],
            comments: commentsOk ? comments : [],
            error: errors.length > 0 ? errors.join('; ') : null
        };
    });

    return { results, ...state };
}


/**
 * Fetches changed-file metadata and source snapshots for PR complexity analysis.
 * The GitHub files endpoint supplies patches; raw snapshots give the AST parser
 * complete files rather than trying to parse incomplete unified-diff hunks.
 */
export async function fetchPRFilesBatch(prs, headers, options = {}) {
    const concurrency = options.concurrency || 3;
    const maxSourceFiles = options.maxSourceFiles || 30;
    const state = { requests: 0, errors: 0, rateLimited: false, resetAt: null };

    const results = await mapWithConcurrency(prs || [], concurrency, async pr => {
        const prUrl = pr?.url;
        if (!prUrl) return { files: [], error: 'Missing pull request URL' };

        const files = [];
        let nextFilesUrl = `${prUrl}/files?per_page=100`;
        const seenFiles = new Set();
        while (nextFilesUrl) {
            let response;
            try {
                state.requests++;
                response = await githubRequest(nextFilesUrl, { headers });
            } catch (error) {
                state.errors++;
                return { files, error: error.message || 'Could not fetch changed files' };
            }

            if (!response.ok) {
                if (isRateLimited(response)) {
                    state.rateLimited = true;
                    state.resetAt = rateLimitResetAt(response);
                } else {
                    state.errors++;
                }
                return { files, error: await githubErrorMessage(response) };
            }

            let page;
            try {
                page = await response.json();
            } catch {
                state.errors++;
                return { files, error: 'GitHub returned invalid changed-file data' };
            }
            if (!Array.isArray(page)) {
                state.errors++;
                return { files, error: 'GitHub changed-file response was not an array' };
            }
            files.push(...page);
            nextFilesUrl = nextLink(response, nextFilesUrl, seenFiles);
        }

        if (files.length >= 3000 && (!Number.isInteger(pr.changed_files) || pr.changed_files > files.length)) {
            state.errors++;
            return { files: [], error: 'GitHub changed-file list is truncated' };
        }

        const repoMatch = prUrl.match(/api\.github\.com\/repos\/([^/]+\/[^/]+)\/pulls\//);
        const repoName = pr.head?.repo?.full_name || repoMatch?.[1];
        const sha = pr.head?.sha;
        const sourceTargets = files.filter(file =>
            file.filename && !['removed'].includes(file.status) &&
            /\.(?:js|mjs|cjs)$/i.test(file.filename)
        ).slice(0, maxSourceFiles);

        await mapWithConcurrency(sourceTargets, 6, async file => {
            if (!repoName || !sha) return;
            try {
                state.requests++;
                const rawUrl = `https://raw.githubusercontent.com/${repoName}/${sha}/${file.filename.split('/').map(encodeURIComponent).join('/')}`;
                const rawResponse = await githubRequest(rawUrl, { headers: { Accept: headers.Accept || headers.accept || '*/*' } }, { allowRaw: true });
                if (rawResponse.ok) {
                    const source = await rawResponse.text();
                    if (source.length <= 1_000_000) file.source = source;
                }
            } catch {
                // The patch remains available as a conservative fallback.
            }
        });

        return { files, error: null };
    });

    return { results, ...state };
}
