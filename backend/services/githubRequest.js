import { setTimeout as delay } from 'node:timers/promises';
import { logger } from './logger.js';

const API_ORIGIN = 'https://api.github.com';
const RAW_ORIGIN = 'https://raw.githubusercontent.com';
const TRANSIENT = new Set(['ECONNRESET', 'ETIMEDOUT', 'ECONNREFUSED', 'EAI_AGAIN']);
const RETRY_STATUS = new Set([500, 502, 503, 504]);
const recognizedRateLimits = new WeakSet();

export class GitHubApiError extends Error {
    constructor(code, message, details = {}) {
        super(message, { cause: details.cause });
        this.name = 'GitHubApiError';
        this.code = code;
        this.statusCode = details.statusCode || 502;
        this.githubStatus = details.githubStatus || null;
        this.retryable = Boolean(details.retryable);
        this.retryAfter = details.retryAfter ?? null;
        this.resetAt = details.resetAt ?? null;
        this.requestId = details.requestId ?? null;
    }
}

export function isGitHubRateLimit(response, body = null) {
    if (recognizedRateLimits.has(response)) return true;
    if (response.status === 429) return true;
    if (response.status !== 403) return false;
    return response.headers.get('x-ratelimit-remaining') === '0' ||
        Boolean(response.headers.get('retry-after')) ||
        /secondary rate limit|rate limit exceeded|abuse detection/i.test(body?.message || '');
}

export function retryWaitMs(response, now = Date.now()) {
    const after = response.headers.get('retry-after');
    let wait = null;
    if (after != null) {
        const seconds = Number(after);
        if (Number.isFinite(seconds) && seconds >= 0) wait = seconds * 1000;
        else if (/^[A-Za-z]{3}, /.test(after)) {
            const date = Date.parse(after);
            if (Number.isFinite(date)) wait = Math.max(0, date - now);
        }
    }
    if (response.headers.get('x-ratelimit-remaining') === '0') {
        const reset = Number(response.headers.get('x-ratelimit-reset'));
        if (Number.isFinite(reset) && reset > 0) wait = Math.max(wait ?? 0, Math.max(0, reset * 1000 - now));
    }
    return wait ?? 60_000;
}

function checkedUrl(input, allowRaw = false) {
    let url;
    try { url = new URL(input); } catch { throw new GitHubApiError('GITHUB_INVALID_URL', 'Invalid GitHub API URL'); }
    if (url.protocol !== 'https:' || url.username || url.password ||
        (url.origin !== API_ORIGIN && !(allowRaw && url.origin === RAW_ORIGIN))) {
        throw new GitHubApiError('GITHUB_INVALID_URL', 'Untrusted GitHub API URL');
    }
    return url.href;
}

/** Returns a native Response so existing endpoint-specific parsing remains intact. */
export async function githubRequest(input, init = {}, options = {}) {
    const url = checkedUrl(input, options.allowRaw);
    const method = (init.method || 'GET').toUpperCase();
    const safe = method === 'GET' || method === 'HEAD';
    const fetchImpl = options.fetchImpl || globalThis.fetch;
    const now = options.now || Date.now;
    const sleep = options.sleep || ((ms, signal) => delay(ms, undefined, { signal }));
    const timeoutMs = options.timeoutMs ?? 10_000;
    const budgetMs = options.budgetMs ?? 20_000;
    const maxRetries = safe ? Math.min(3, Math.max(0, options.maxRetries ?? 3)) : 0;
    const started = now();
    for (let attempt = 0; attempt <= maxRetries; attempt++) {
        if (init.signal?.aborted) throw init.signal.reason || new Error('Request aborted');
        const remaining = budgetMs - (now() - started);
        if (remaining <= 0) throw new GitHubApiError('GITHUB_TIMEOUT', 'GitHub request budget exhausted', { retryable: true });
        const controller = new AbortController();
        const abort = () => controller.abort(init.signal.reason);
        init.signal?.addEventListener('abort', abort, { once: true });
        const timer = setTimeout(() => controller.abort(new Error('GitHub request timed out')), Math.min(timeoutMs, remaining));
        try {
            let response = await fetchImpl(url, { ...init, method, redirect: 'error', signal: controller.signal });
            // Read the body while the attempt timeout and caller cancellation still apply.
            if (typeof response?.arrayBuffer === 'function') {
                const body = await response.arrayBuffer();
                response = new Response([204, 205, 304].includes(response.status) || method === 'HEAD' ? null : body, {
                    status: response.status, statusText: response.statusText, headers: response.headers
                });
            }
            if (!response || typeof response.ok !== 'boolean' || !response.headers?.get) {
                throw new GitHubApiError('GITHUB_INVALID_RESPONSE', 'Invalid GitHub response');
            }
            let rateLimited = isGitHubRateLimit(response);
            if (response.status === 403 && !rateLimited && typeof response.clone === 'function') {
                const body = await response.clone().json().catch(() => null);
                rateLimited = isGitHubRateLimit(response, body);
            }
            if (rateLimited) recognizedRateLimits.add(response);
            if (!safe || attempt === maxRetries || (!rateLimited && !RETRY_STATUS.has(response.status))) return response;
            const wait = rateLimited ? Math.max(1000, retryWaitMs(response, now())) : Math.min(8000, 1000 * 2 ** attempt + Math.floor((options.random || Math.random)() * 250));
            if (wait >= budgetMs - (now() - started)) return response;
            logger.warn('github.request.retry', { githubStatus: response.status, retryAttempt: attempt + 1, retryDelayMs: wait });
            clearTimeout(timer);
            await sleep(wait, init.signal);
        } catch (error) {
            if (init.signal?.aborted) throw error;
            if (error instanceof GitHubApiError) throw error;
            const timeout = controller.signal.aborted;
            const code = timeout ? 'GITHUB_TIMEOUT' : 'GITHUB_NETWORK_ERROR';
            const transient = timeout || TRANSIENT.has(error?.code) || TRANSIENT.has(error?.cause?.code);
            if (!safe || !transient || attempt === maxRetries) {
                throw new GitHubApiError(code, timeout ? 'GitHub request timed out' : 'Could not reach GitHub', { retryable: transient, cause: error });
            }
            const wait = Math.min(8000, 1000 * 2 ** attempt + Math.floor((options.random || Math.random)() * 250));
            if (wait >= budgetMs - (now() - started)) throw new GitHubApiError(code, 'Could not reach GitHub within the retry budget', { retryable: true, cause: error });
            logger.warn('github.request.retry', { retryAttempt: attempt + 1, retryDelayMs: wait });
            clearTimeout(timer);
            await sleep(wait, init.signal);
        } finally {
            clearTimeout(timer);
            init.signal?.removeEventListener('abort', abort);
        }
    }
}

export function githubNextLink(response, currentUrl, seen = new Set()) {
    const link = response.headers.get('link');
    if (!link) return null;
    const parts = link.split(',');
    if (parts.some(part => !/^\s*<[^>]+>\s*;/.test(part))) throw new GitHubApiError('GITHUB_PAGINATION_ERROR', 'Invalid GitHub pagination header');
    const next = parts.find(part => /;\s*rel="?next"?(?:\s*;|\s*$)/i.test(part.trim()));
    if (!next) return null;
    const match = next.match(/^\s*<([^>]+)>/);
    if (!match) throw new GitHubApiError('GITHUB_PAGINATION_ERROR', 'Invalid GitHub pagination link');
    const url = checkedUrl(new URL(match[1], currentUrl).href);
    if (new URL(url).pathname !== new URL(currentUrl).pathname) {
        throw new GitHubApiError('GITHUB_PAGINATION_ERROR', 'GitHub pagination changed endpoint');
    }
    if (seen.has(url) || url === currentUrl) throw new GitHubApiError('GITHUB_PAGINATION_ERROR', 'Repeated GitHub pagination link');
    seen.add(url);
    if (seen.size > 100) throw new GitHubApiError('GITHUB_INCOMPLETE_RESPONSE', 'GitHub pagination limit reached');
    return url;
}
