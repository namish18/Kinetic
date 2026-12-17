/**
 * Remote IPFS persistence through the standard IPFS Pinning Service API.
 *
 * Local Helia storage remains the primary write path. Remote pinning provides
 * an additional copy when a pinning provider is configured.
 */

const GATEWAYS = [
    'https://ipfs.io/ipfs/',
    'https://dweb.link/ipfs/'
];

const REQUEST_TIMEOUT_MS = 10_000;

/**
 * Request that a remote IPFS pinning provider retain a CID.
 *
 * IPFS_PINNING_SERVICE_URL should be the provider's Pinning Service API base.
 * IPFS_PINNING_SERVICE_TOKEN must be kept private.
 */
export async function pinCID(
    cid,
    {
        endpoint = process.env.IPFS_PINNING_SERVICE_URL,
        token = process.env.IPFS_PINNING_SERVICE_TOKEN,
        fetchImpl = globalThis.fetch
    } = {}
) {
    if (!endpoint || !token) {
        return { configured: false, accepted: false, status: 'unconfigured' };
    }

    if (typeof cid !== 'string' || !cid.trim()) {
        throw new Error('A valid CID is required for remote pinning');
    }

    if (typeof fetchImpl !== 'function') {
        throw new Error('Fetch is unavailable for remote IPFS pinning');
    }

    const baseUrl = endpoint.endsWith('/') ? endpoint : `${endpoint}/`;
    const pinsUrl = new URL('pins', baseUrl);

    const response = await fetchImpl(pinsUrl, {
        method: 'POST',
        headers: {
            Authorization: `Bearer ${token}`,
            'Content-Type': 'application/json',
            Accept: 'application/json'
        },
        body: JSON.stringify({ cid }),
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS)
    });

    if (!response.ok) {
        throw new Error(`Remote IPFS pinning failed with HTTP ${response.status}`);
    }

    const result = await response.json();
    const allowedStatuses = ['queued', 'pinning', 'pinned', 'failed'];
    const status = allowedStatuses.includes(result.status)
        ? result.status
        : 'unknown';

    return {
        configured: true,
        accepted: true,
        status,
        requestId: result.requestid ?? null
    };
}

/**
 * Retrieve JSON content from public IPFS gateways.
 * Returns null when no gateway can provide the content.
 */
export async function retrieveFromGateways(
    cid,
    { fetchImpl = globalThis.fetch } = {}
) {
    if (typeof cid !== 'string' || !cid.trim()) return null;
    if (typeof fetchImpl !== 'function') return null;

    for (const gateway of GATEWAYS) {
        try {
            const response = await fetchImpl(`${gateway}${encodeURIComponent(cid)}`, {
                headers: { Accept: 'application/json' },
                signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS)
            });

            if (response.ok) {
                return await response.json();
            }
        } catch {
            // Try the next gateway.
        }
    }

    return null;
}
