/**
 * Request identifiers and access logging (SEC-11).
 *
 * Every request gets a `requestId`, either taken from an inbound `X-Request-Id`
 * (so a trace can cross a proxy or a caller) or generated. The id is echoed back
 * in the response header, which lets a user quote it in a bug report and lets an
 * operator find the matching log line.
 *
 * The middleware also picks up the GitHub webhook delivery id when the request
 * carries one, so a delivery can be traced from receipt to payout proposal
 * without correlating timestamps.
 */

import { randomUUID } from 'crypto';
import { createLogger } from '../config/logger.js';

const INBOUND_ID = /^[A-Za-z0-9._-]{8,128}$/; // Anything else is replaced, so a header cannot inject log structure.

export function requestContext(req, res, next) {
    const inbound = req.get('x-request-id');
    const requestId = inbound && INBOUND_ID.test(inbound) ? inbound : randomUUID();

    // GitHub sends this on every webhook; carrying it here means route handlers do
    // not have to remember to add it.
    const deliveryId = req.get('x-github-delivery');
    const event = req.get('x-github-event');

    const bindings = { requestId };
    if (deliveryId) bindings.deliveryId = deliveryId;
    if (event) bindings.githubEvent = event;

    req.requestId = requestId;
    req.log = createLogger(bindings);
    res.setHeader('X-Request-Id', requestId);

    const startedAt = process.hrtime.bigint();

    res.on('finish', () => {
        const durationMs = Number(process.hrtime.bigint() - startedAt) / 1e6;
        const fields = {
            method: req.method,
            path: req.originalUrl,
            status: res.statusCode,
            durationMs: Math.round(durationMs * 10) / 10,
            ip: req.ip,
        };
        // 5xx is an operator problem, 4xx is a caller problem; keep them separable.
        if (res.statusCode >= 500) req.log.error('request failed', fields);
        else if (res.statusCode >= 400) req.log.warn('request rejected', fields);
        else req.log.info('request completed', fields);
    });

    next();
}

export default requestContext;
