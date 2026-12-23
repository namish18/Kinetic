import { AsyncLocalStorage } from 'node:async_hooks';
import { createHash, randomUUID } from 'node:crypto';
import { STATUS_CODES } from 'node:http';
import pino from 'pino';

const context = new AsyncLocalStorage();
const UUID = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;
const TRANSACTION_ID = /^[0-9a-f]{64}$/i;
const METHODS = new Set(['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'HEAD', 'OPTIONS']);
const NUMERIC_FIELDS = [
    'statusCode', 'durationMs', 'prNumber', 'score', 'payoutAmount',
    'repositoryCount', 'newEvents', 'alreadyIndexed', 'maxResults', 'totalCount', 'port',
    'githubStatus', 'retryAttempt', 'retryDelayMs',
];

export function withLogContext(fields, callback) {
    return context.run({ ...context.getStore(), ...fields }, callback);
}

export function attachVerifiedDelivery(delivery) {
    const current = context.getStore();
    if (!current || typeof delivery !== 'string' || !delivery) return;
    current.deliveryId = UUID.test(delivery)
        ? delivery
        : 'sha256:' + createHash('sha256').update(delivery).digest('hex');
}

/**
 * Emit only explicitly permitted scalar metadata. Request bodies, headers,
 * provider errors, and arbitrary objects are never passed to the serializer.
 * Event names are fixed identifiers owned by application call sites.
 */
export function createLogger({ destination, level = process.env.LOG_LEVEL } = {}) {
    const validLevels = ['debug', 'info', 'warn', 'error', 'silent'];
    const sink = pino({
        base: null,
        level: validLevels.includes(level) ? level : 'info',
        formatters: { level: severity => ({ level: severity }) },
        timestamp: pino.stdTimeFunctions.isoTime,
    }, destination);

    function emit(severity, event, fields = {}) {
        const { requestId, deliveryId, jobId } = context.getStore() || {};
        const record = { event };
        if (UUID.test(requestId || '')) record.requestId = requestId;
        if (UUID.test(jobId || '')) record.jobId = jobId;
        if (UUID.test(deliveryId || '') || /^sha256:[0-9a-f]{64}$/.test(deliveryId || '')) {
            record.deliveryId = deliveryId;
        }
        for (const name of NUMERIC_FIELDS) {
            if (Number.isFinite(fields[name])) record[name] = fields[name];
        }
        for (const name of ['stale', 'partial']) {
            if (typeof fields[name] === 'boolean') record[name] = fields[name];
        }
        if (METHODS.has(fields.method)) record.method = fields.method;
        const flowKey = process.env.FLOW_PRIVATE_KEY?.replace(/^0x/i, '').toLowerCase();
        if (typeof fields.transactionId === 'string' && TRANSACTION_ID.test(fields.transactionId)
            && fields.transactionId.toLowerCase() !== flowKey) {
            record.transactionId = fields.transactionId;
        }
        sink[severity](record);
    }

    return {
        debug: (event, fields) => emit('debug', event, fields),
        info: (event, fields) => emit('info', event, fields),
        warn: (event, fields) => emit('warn', event, fields),
        error: (event, fields) => emit('error', event, fields),
    };
}

export const logger = createLogger();

export function requestLogger(req, res, next) {
    const requestId = randomUUID();
    const start = performance.now();
    res.set('X-Request-Id', requestId);
    return withLogContext({ requestId }, () => {
        const current = context.getStore();
        const complete = (event, severity) => context.run(current, () => {
            logger[severity](event, {
                method: req.method,
                statusCode: res.statusCode,
                durationMs: Math.round(performance.now() - start),
            });
        });
        res.once('finish', () => {
            const severity = res.statusCode >= 500 ? 'error' : res.statusCode >= 400 ? 'warn' : 'info';
            complete('http.request.completed', severity);
        });
        res.once('close', () => {
            if (!res.writableFinished) complete('http.request.aborted', 'warn');
        });
        return next();
    });
}

// Express' default error handler can print parser errors containing request
// text. Finish API errors without passing provider exceptions to that logger.
export function apiErrorHandler(error, _req, res, next) {
    if (!res.get('X-Request-Id')) return next(error);
    if (res.headersSent) {
        logger.error('http.response.interrupted');
        return res.destroy();
    }
    const candidate = error?.status ?? error?.statusCode;
    const status = Number.isInteger(candidate) && candidate >= 400 && candidate <= 599 ? candidate : 500;
    return res.status(status).type('text').send(STATUS_CODES[status] ?? 'Request failed');
}
